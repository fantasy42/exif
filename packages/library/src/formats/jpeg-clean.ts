import type {ApplyDraft, PlanContext, PlanDraft} from '../core/adapter.ts';
import type {
  Diagnostic,
  EditPlan,
  Effect,
  ItemRef,
  PlannedOperation,
  ProofRef,
  ResolvedPlanOptions,
  Result,
  RetainedItem,
} from '../core/model.ts';
import type {
  CleanFacts,
  CleanSession,
  CleanUnit,
  CleanUnitResult,
} from './jpeg-clean-context.ts';

import {error} from '../core/diagnostics.ts';
import {makeEntryId} from '../core/ids.ts';
import {errorResult, ok} from '../core/result.ts';
import {assembleJpegCleanOutput} from './jpeg-clean-assemble.ts';
import {
  jpegCleanReason,
  uniqueProofs,
  uniqueStrings,
} from './jpeg-clean-context.ts';
import {cleanExifCarriers} from './jpeg-clean-exif-carriers.ts';
import {cleanRemainingMarkers} from './jpeg-clean-markers.ts';
import {cleanMpfCarriers} from './jpeg-clean-mpf-section.ts';
import {cleanPhotoshopCarriers} from './jpeg-clean-photoshop.ts';
import {cleanXmpCarriers} from './jpeg-clean-xmp-section.ts';
import {collectJpegEditStructure} from './jpeg-edit-structure.ts';
import {setMarkerEdit} from './jpeg-edit-support.ts';
import {inspectJpegUnit} from './jpeg-inspect.ts';
import {MANIFEST_INVALIDATED, collectJpegProofStores} from './jpeg-proofs.ts';

function cleanJpegUnit(
  bytes: Uint8Array,
  unit: CleanUnit,
  options: ResolvedPlanOptions,
  depthLimit: number
): Result<CleanUnitResult> {
  const {limits} = options;
  if (bytes.byteLength > limits.maxInputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `Input is ${bytes.byteLength} bytes; maxInputBytes is ${limits.maxInputBytes}.`
    );
  }
  if (unit.depth > limits.maxTreeDepth) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `JPEG nesting depth ${unit.depth} exceeds maxTreeDepth (${limits.maxTreeDepth}).`
    );
  }
  if (depthLimit < 0) {
    return errorResult(
      'LIMIT_EXCEEDED',
      'JPEG clean depth budget is exhausted.'
    );
  }
  const parsed = collectJpegEditStructure(bytes, unit.scopePrefix, limits);
  if (!parsed.ok) {
    return parsed;
  }
  const inspected = inspectJpegUnit(
    bytes,
    {
      subjectId: unit.subjectId,
      kind: unit.kind,
      label: unit.label,
      depth: unit.depth,
      scopePrefix: unit.scopePrefix,
    },
    {limits, diagnosticsLevel: options.diagnosticsLevel}
  );
  if (!inspected.ok) {
    return inspected;
  }
  const structure = parsed.value;
  const inspection = inspected.value;
  const rootSubject = inspection.subjects[0];
  if (!rootSubject) {
    return errorResult('JPEG_INVALID', 'Inspection has no subject.');
  }
  const subjectId = unit.subjectId;
  const strip = options.stripInterpretation === true;
  const removed: Array<ItemRef> = [];
  const removedKeys = new Set<string>();
  const addRemoved = (item: ItemRef): void => {
    const key = `${item.kind}\u0000${item.id}`;
    if (removedKeys.has(key)) {
      return;
    }
    removedKeys.add(key);
    removed.push(item);
  };
  const retained: Array<RetainedItem> = [];
  const retainedKeys = new Set<string>();
  const addRetained = (item: RetainedItem): void => {
    const key = `${item.kind}\u0000${item.id}`;
    if (retainedKeys.has(key)) {
      return;
    }
    retainedKeys.add(key);
    retained.push(item);
  };
  const diagnostics: Array<Diagnostic> = [];
  const blockers: Array<Diagnostic> = [];
  const facts: CleanFacts = {
    interpretationTargets: [],
    residueTargets: [],
    invalidatedRemoved: [],
    invalidatedKept: [],
  };
  const markerEdits = new Map<number, Parameters<typeof setMarkerEdit>[2]>();
  const previewResourceIds = inspection.resources
    .filter(
      (resource) =>
        resource.kind === 'preview' && resource.subject === subjectId
    )
    .map((resource) => resource.id);
  const orientationOccurrences = (scope: string) => {
    const view = rootSubject.fields.find(
      (field) => field.field === 'technical.orientation'
    );
    return (
      view?.occurrences.filter((occurrence) => occurrence.scope === scope) ?? []
    );
  };
  const session: CleanSession = {
    unit,
    options,
    limits,
    structure,
    inspection,
    subjectId,
    rootSubject,
    strip,
    facts,
    removed,
    retained,
    diagnostics,
    blockers,
    markerEdits,
    inserts: [],
    keptImages: [],
    cleanMpfCarriers: [],
    previewResourceIds,
    keptProofMarkers: new Set(),
    handledProofMarkers: new Set(),
    addRemoved,
    addRetained,
    addMarkerEdit: (index, edit) => setMarkerEdit(markerEdits, index, edit),
    syntheticId: (scope, kind) =>
      makeEntryId(subjectId, scope, 'container', `clean:${kind}`),
    entriesInScope: (scope) =>
      inspection.entries.filter(
        (entry) =>
          entry.subject === subjectId &&
          (entry.scope === scope || entry.scope.startsWith(`${scope}/`))
      ),
    orientationOccurrences,
    cleanChild: (childBytes, childUnit, childOptions, childDepthLimit) =>
      cleanJpegUnit(childBytes, childUnit, childOptions, childDepthLimit),
  };

  const isUnderPreview = (scope: string): boolean =>
    previewResourceIds.some(
      (resourceId) => scope === resourceId || scope.startsWith(`${resourceId}/`)
    );
  for (const resource of inspection.resources) {
    if (resource.kind === 'preview' && resource.subject === subjectId) {
      addRemoved({
        id: resource.id,
        kind: 'preview',
        label: resource.label,
        subject: resource.subject,
        scope: resource.id,
        reason: 'preview removed',
      });
    }
  }
  for (const entry of inspection.entries) {
    if (entry.subject !== subjectId || isUnderPreview(entry.scope)) {
      continue;
    }
    if (entry.key === 'container:trailing') {
      facts.residueTargets.push(entry.id);
      addRemoved({
        id: entry.id,
        kind: 'residue',
        label: 'Unreferenced trailing data',
        subject: entry.subject,
        scope: entry.scope,
        reason: 'residue removed',
      });
    }
    if (entry.key.startsWith('container:SOF')) {
      addRetained({
        id: entry.id,
        kind: 'structure',
        label: 'JPEG frame and bit depth',
        subject: entry.subject,
        scope: entry.scope,
        reason: 'rendering',
      });
    }
    if (entry.key === 'container:APP14/transform') {
      addRetained({
        id: entry.id,
        kind: 'app14',
        label: 'Adobe APP14 transform',
        subject: entry.subject,
        scope: entry.scope,
        reason: 'rendering',
      });
    }
    if (entry.key === 'container:APP14') {
      addRetained({
        id: entry.id,
        kind: 'app14',
        label: 'Adobe APP14 marker',
        subject: entry.subject,
        scope: entry.scope,
        reason: 'rendering',
        detail: 'Malformed APP14 payload is kept unchanged.',
      });
    }
    if (
      entry.role === 'structure' &&
      entry.key.startsWith('container:marker:')
    ) {
      addRetained({
        id: entry.id,
        kind: 'structure',
        label: `Unknown JPEG marker 0x${entry.key.split(':').at(-1) ?? ''}`,
        subject: entry.subject,
        scope: entry.scope,
        reason: 'unknown',
        detail: 'Unknown structural marker kept unchanged.',
      });
    }
  }
  addRetained({
    id: makeEntryId(
      subjectId,
      `${unit.scopePrefix}jpeg:structure`,
      'container',
      'clean:structure'
    ),
    kind: 'structure',
    label: 'JPEG frame, quantization/Huffman tables and scan data',
    subject: subjectId,
    scope: `${unit.scopePrefix}jpeg:structure`,
    reason: 'rendering',
  });
  const iccEntries = inspection.entries.filter(
    (entry) =>
      entry.subject === subjectId &&
      entry.family === 'icc' &&
      !isUnderPreview(entry.scope)
  );
  if (iccEntries.length > 0) {
    for (const entry of iccEntries) {
      if (strip) {
        facts.interpretationTargets.push(entry.id);
        addRemoved({
          id: entry.id,
          kind: 'icc',
          label: 'ICC color profile',
          subject: entry.subject,
          scope: entry.scope,
          reason: 'interpretation removed',
        });
      } else {
        addRetained({
          id: entry.id,
          kind: 'icc',
          label: 'ICC color profile',
          subject: entry.subject,
          scope: entry.scope,
          reason: 'interpretation',
          detail: 'Color interpretation is kept by default.',
        });
      }
    }
  }

  const proofTargets: Array<{
    id: string;
    subject: string;
    scope: string;
  }> = [
    ...inspection.proofs
      .filter(
        (proof) => proof.kind === 'c2pa-store' && proof.subject === subjectId
      )
      .map((proof) => ({
        id: proof.id,
        subject: proof.subject,
        scope: proof.scope,
      })),
    ...inspection.entries
      .filter(
        (entry) =>
          entry.subject === subjectId &&
          entry.family === 'c2pa' &&
          entry.key === 'c2pa:store' &&
          !inspection.proofs.some(
            (proof) =>
              proof.scope === entry.scope && proof.subject === entry.subject
          )
      )
      .map((entry) => ({
        id: entry.id,
        subject: entry.subject,
        scope: entry.scope,
      })),
  ];
  const previewSlotIds = structure.previewSlots.map((slot) => slot.id);
  const proofSlotFor = (scope: string): string | undefined =>
    previewSlotIds.find((slotId) => scope.startsWith(`${slotId}/`));
  const stores = collectJpegProofStores(
    structure.jpeg,
    structure.scopePrefix,
    limits
  );
  for (const target of proofTargets) {
    const proofRef: ProofRef = {
      id: target.id,
      kind: 'c2pa-store',
      subject: target.subject,
      scope: target.scope,
    };
    if (proofSlotFor(target.scope) !== undefined) {
      addRemoved({
        id: target.id,
        kind: 'c2pa-store',
        label: 'C2PA manifest store inside a removed preview',
        subject: target.subject,
        scope: target.scope,
        reason: 'proof removed with its preview',
      });
      facts.invalidatedRemoved.push(proofRef);
      continue;
    }
    const store = stores.find((candidate) => candidate.scope === target.scope);
    if (!store) {
      blockers.push(
        error(
          'OPERATION_UNSUPPORTED',
          `C2PA manifest store ${target.scope} has no APP11 carrier.`
        )
      );
      continue;
    }
    for (const markerIndex of store.store.markerIndexes) {
      session.handledProofMarkers.add(markerIndex);
      if (options.keepInvalidatedProofs) {
        session.keptProofMarkers.add(markerIndex);
      }
    }
    if (options.keepInvalidatedProofs) {
      facts.invalidatedKept.push(proofRef);
      continue;
    }
    for (const markerIndex of store.store.markerIndexes) {
      const set = session.addMarkerEdit(markerIndex, {kind: 'remove'});
      if (!set.ok) {
        return set;
      }
    }
    addRemoved({
      id: target.id,
      kind: 'c2pa-store',
      label: 'C2PA manifest store',
      subject: target.subject,
      scope: target.scope,
      reason: 'proof removed',
    });
    facts.invalidatedRemoved.push(proofRef);
  }

  for (const section of [
    cleanExifCarriers,
    cleanPhotoshopCarriers,
    cleanXmpCarriers,
    cleanMpfCarriers,
    cleanRemainingMarkers,
  ]) {
    const sectionResult = section(session);
    if (!sectionResult.ok) {
      return sectionResult;
    }
  }

  if (blockers.length > 0) {
    return ok({
      operations: [],
      plannedRemoved: removed,
      plannedRetained: retained,
      effects: [],
      diagnostics,
      blockers,
      invalidated: uniqueProofs([
        ...facts.invalidatedRemoved,
        ...facts.invalidatedKept,
      ]),
      facts,
    });
  }
  const assembled = assembleJpegCleanOutput({
    structure,
    markerEdits,
    inserts: session.inserts,
    mpfCarriers: session.cleanMpfCarriers,
    keptImages: session.keptImages,
    limits,
  });
  if (!assembled.ok) {
    return assembled;
  }
  const operations: Array<PlannedOperation> = removed.map((item) => ({
    change: 0,
    op: 'clean',
    outcome: 'remove',
    subject: item.subject ?? subjectId,
    ...(item.kind === 'c2pa-store' ? {proof: item.id} : null),
    ...(item.scope === undefined ? null : {scope: item.scope}),
    reason: jpegCleanReason(item.kind),
  }));
  const effects: Array<Effect> = [];
  const interpretationTargets = uniqueStrings(facts.interpretationTargets);
  if (interpretationTargets.length > 0) {
    effects.push({
      code: 'INTERPRETATION_CHANGED',
      message:
        'Stripping interpretation metadata removes orientation, color profiles or other appearance controls; pixels are not transformed and the image may display differently.',
      requiresAcknowledgement: true,
      targets: interpretationTargets,
    });
  }
  const residueTargets = uniqueStrings(facts.residueTargets);
  if (residueTargets.length > 0) {
    effects.push({
      code: 'RESIDUE_REMOVED',
      message: `${residueTargets.length} unexplained trailing data item${residueTargets.length === 1 ? '' : 's'} will be removed from the JPEG stream.`,
      requiresAcknowledgement: true,
      targets: residueTargets,
    });
  }
  const invalidatedRemoved = uniqueProofs(facts.invalidatedRemoved);
  const invalidatedKept = uniqueProofs(facts.invalidatedKept);
  const invalidated = uniqueProofs([...invalidatedRemoved, ...invalidatedKept]);
  if (invalidated.length > 0) {
    effects.push({
      code: MANIFEST_INVALIDATED,
      message:
        invalidatedRemoved.length > 0 && invalidatedKept.length > 0
          ? `${invalidated.length} C2PA manifest store${invalidated.length === 1 ? '' : 's'} will be invalidated; ${invalidatedRemoved.length} removed and ${invalidatedKept.length} kept unchanged.`
          : invalidatedKept.length > 0
            ? `${invalidated.length} C2PA manifest store${invalidated.length === 1 ? '' : 's'} will be invalidated and kept unchanged.`
            : `${invalidated.length} C2PA manifest store${invalidated.length === 1 ? '' : 's'} will be invalidated and removed.`,
      requiresAcknowledgement: true,
      targets: invalidated.map((proof) => proof.id),
    });
  }
  return ok({
    output: assembled.value,
    operations,
    plannedRemoved: removed,
    plannedRetained: retained,
    effects,
    diagnostics,
    blockers,
    invalidated,
    facts,
  });
}

export function planJpegClean(
  input: Uint8Array,
  options: ResolvedPlanOptions,
  context: PlanContext
): Result<PlanDraft> {
  void context;
  const compiled = cleanJpegUnit(
    input,
    {
      subjectId: 'root',
      kind: 'root',
      label: 'JPEG image',
      depth: 0,
      scopePrefix: '',
    },
    options,
    options.limits.maxTreeDepth
  );
  if (!compiled.ok) {
    return compiled;
  }
  const result = compiled.value;
  return ok({
    operations: result.operations,
    plannedRemoved: result.plannedRemoved,
    plannedRetained: result.plannedRetained,
    effects: result.effects,
    diagnostics: result.diagnostics,
    blockers: result.blockers,
    ...(result.output === undefined || result.blockers.length > 0
      ? null
      : {
          projectedOutputBytes: result.output.byteLength,
          addedMetadataBytes: Math.max(
            0,
            result.output.byteLength - input.byteLength
          ),
        }),
  });
}

export function applyJpegClean(
  input: Uint8Array,
  plan: EditPlan,
  context: PlanContext
): Result<ApplyDraft> {
  const compiled = cleanJpegUnit(
    input,
    {
      subjectId: 'root',
      kind: 'root',
      label: 'JPEG image',
      depth: 0,
      scopePrefix: '',
    },
    {
      limits: context.limits,
      diagnosticsLevel: context.diagnosticsLevel,
      keepInvalidatedProofs: context.keepInvalidatedProofs,
      stripInterpretation: plan.options.stripInterpretation,
      revisionPolicy: plan.options.revisionPolicy,
    },
    context.limits.maxTreeDepth
  );
  if (!compiled.ok) {
    return compiled;
  }
  const result = compiled.value;
  if (result.blockers.length > 0 || result.output === undefined) {
    const blocker = result.blockers[0];
    return errorResult(
      blocker?.code ?? 'OPERATION_UNSUPPORTED',
      blocker?.message ?? 'The clean plan is blocked.'
    );
  }
  return ok({
    output: result.output,
    report: {
      applied: [],
      remaining: [],
      removed: result.plannedRemoved.map((item) => ({...item})),
      retained: result.plannedRetained.map((item) => ({...item})),
      invalidated: result.invalidated.map((proof) => ({...proof})),
      diagnostics: [...result.diagnostics],
    },
  });
}
