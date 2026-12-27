import type {
  AppliedChange,
  EditPlan,
  Inspection,
  ItemRef,
  PlannedOperation,
  ProofRef,
  RetainedItem,
  ResolvedPlanOptions,
  Result,
  TypedValue,
  WriteReport,
} from '../core/model.ts';
import type {Diagnostic, EditRequest, Effect} from '../core/model.ts';
import type {ApplyDraft, PlanContext} from '../core/adapter.ts';
import type {FieldDefinition, FieldId} from '../core/registry.ts';
import type {IndexedOperation} from './jpeg-edit-compile.ts';

import {canonicalJson} from '../core/canonical.ts';
import {
  coordinateToExifParts,
  parseExifCoordinate,
} from '../core/coordinate-values.ts';
import {typedValuesEqual} from '../core/planning.ts';
import {getFieldDefinition} from '../core/registry.ts';
import {errorResult, ok} from '../core/result.ts';
import {parseJpeg} from '../codecs/jpeg.ts';
import {JPEG_MARKER_APP0, JPEG_MARKER_APP1} from '../codecs/jpeg-types.ts';
import {PHOTOSHOP_APP13_HEADER} from '../codecs/iptc-photoshop.ts';
import {
  JPEG_MARKER_APP2,
  JPEG_MARKER_APP11,
  JPEG_MARKER_APP13,
  JPEG_MARKER_COM,
} from '../codecs/jpeg-types.ts';
import {collectJpegEditStructure} from './jpeg-edit-structure.ts';
import {executeJpegUnitEdits} from './jpeg-edit-compile.ts';
import {inspectJpegScoped} from './jpeg-inspect.ts';
import {planJpegEditScoped} from './jpeg-edit-plan.ts';
import {buildPreviewChildRequest} from './jpeg-edit-plan-support.ts';
import {
  MANIFEST_INVALIDATED,
  removeJpegProofStoresFromBytes,
} from './jpeg-proofs.ts';
import {verifyJpegClean} from './jpeg-clean-verify.ts';
import {MPF_HEADER} from './jpeg-mpf-carriers.ts';
import {XMP_EXTENDED_HEADER, XMP_STANDARD_HEADER} from './jpeg-xmp-carriers.ts';
import {JFXX_HEADER} from './jpeg-misc-carriers.ts';
import {startsWithBytes} from './jpeg-carrier-types.ts';

function appliedOutcome(
  outcome: PlannedOperation['outcome']
): AppliedChange['outcome'] | null {
  switch (outcome) {
    case 'add':
      return 'added';
    case 'replace':
      return 'replaced';
    case 'remove':
      return 'removed';
    case 'unchanged':
      return 'unchanged';
    case 'excluded':
      return 'excluded';
    case 'remaining':
      return 'remaining';
    case 'blocked':
      return null;
  }
}

function writtenValueMatches(
  definition: FieldDefinition,
  actual: TypedValue | null,
  requested: TypedValue | undefined
): boolean {
  if (requested === undefined) {
    return false;
  }
  if (typedValuesEqual(actual, requested)) {
    return true;
  }
  if (
    actual?.kind === 'measure' &&
    requested.kind === 'measure' &&
    actual.unit === requested.unit &&
    (actual.derived === true || requested.derived === true)
  ) {
    const scale = Math.max(
      1,
      Math.abs(actual.value),
      Math.abs(requested.value)
    );
    if (Math.abs(actual.value - requested.value) <= scale * 1e-11) {
      return true;
    }
  }
  if (
    definition.valueKind === 'coordinate' &&
    actual?.kind === 'coordinate' &&
    requested.kind === 'coordinate' &&
    actual.axis === requested.axis
  ) {
    const parts = coordinateToExifParts(requested);
    if (!parts.ok) {
      return false;
    }
    const parsed = parseExifCoordinate(
      parts.value.degrees,
      parts.value.reference,
      requested.axis
    );
    return parsed.value !== null && typedValuesEqual(actual, parsed.value);
  }
  return false;
}

function fieldSignature(view: {
  occurrences: ReadonlyArray<{
    value: TypedValue | null;
    state: string;
  }>;
}): string {
  return view.occurrences
    .map((occurrence) =>
      canonicalJson({value: occurrence.value, state: occurrence.state})
    )
    .sort()
    .join('|');
}

function rootFields(inspection: Inspection) {
  return inspection.subjects[0]?.fields ?? [];
}

function findOccurrenceById(
  inspection: Inspection,
  id: string
):
  | Inspection['subjects'][number]['fields'][number]['occurrences'][number]
  | undefined {
  for (const view of rootFields(inspection)) {
    const found = view.occurrences.find((occurrence) => occurrence.id === id);
    if (found) {
      return found;
    }
  }
  return undefined;
}

function findAddedOccurrence(
  inspection: Inspection,
  operation: PlannedOperation
):
  | Inspection['subjects'][number]['fields'][number]['occurrences'][number]
  | undefined {
  if (operation.field === undefined || operation.value === undefined) {
    return undefined;
  }
  const definition = getFieldDefinition(operation.field);
  if (!definition) {
    return undefined;
  }
  const view = rootFields(inspection).find(
    (candidate) => candidate.field === operation.field
  );
  if (!view) {
    return undefined;
  }
  const matching = view.occurrences.filter((occurrence) =>
    writtenValueMatches(definition, occurrence.value, operation.value)
  );
  return (
    matching.find(
      (occurrence) =>
        operation.scope === undefined || occurrence.scope === operation.scope
    ) ?? matching[0]
  );
}

export function applyJpegEdit(
  input: Uint8Array,
  plan: EditPlan,
  context: PlanContext
): Result<ApplyDraft> {
  return applyJpegEditScoped(input, plan, context, '');
}

export interface JpegApplyPlan {
  request: EditRequest | null;
  options: ResolvedPlanOptions;
  operations: ReadonlyArray<PlannedOperation>;
  plannedRemoved: ReadonlyArray<ItemRef>;
  plannedRetained: ReadonlyArray<RetainedItem>;
  effects: ReadonlyArray<Effect>;
  diagnostics: ReadonlyArray<Diagnostic>;
}

export function applyJpegEditScoped(
  input: Uint8Array,
  plan: JpegApplyPlan,
  context: PlanContext,
  scopePrefix: string
): Result<ApplyDraft> {
  const limits = context.limits;
  const structure = collectJpegEditStructure(input, scopePrefix, limits);
  if (!structure.ok) {
    return errorResult(structure.error.code, structure.error.message);
  }
  const inspected = inspectJpegScoped(input, scopePrefix, {
    limits,
    diagnosticsLevel: context.diagnosticsLevel,
  });
  if (!inspected.ok) {
    return errorResult(inspected.error.code, inspected.error.message);
  }
  const inspection = inspected.value;
  const occurrences = new Map<
    string,
    Inspection['subjects'][number]['fields'][number]['occurrences'][number]
  >();
  for (const field of rootFields(inspection)) {
    for (const occurrence of field.occurrences) {
      occurrences.set(occurrence.id, occurrence);
    }
  }
  const previewReplacements = new Map<string, Uint8Array>();
  for (const slot of structure.value.previewSlots) {
    const slotProofRemovals = plan.operations.filter(
      (operation) =>
        operation.op === 'remove' &&
        operation.outcome === 'remove' &&
        operation.proof !== undefined &&
        operation.scope !== undefined &&
        operation.scope.startsWith(`${slot.id}/`)
    );
    const slotOperations = plan.operations.filter((operation) => {
      if (operation.outcome !== 'replace' && operation.outcome !== 'remove') {
        return false;
      }
      const occurrence =
        operation.occurrence === undefined
          ? undefined
          : occurrences.get(operation.occurrence);
      return (
        occurrence !== undefined && occurrence.scope.startsWith(`${slot.id}/`)
      );
    });
    if (slotOperations.length === 0 && slotProofRemovals.length === 0) {
      continue;
    }
    let slotBytes = slot.bytes;
    if (slotOperations.length > 0 && plan.request !== null) {
      const childRequest = buildPreviewChildRequest(
        plan.request,
        slotOperations,
        slot.id,
        occurrences
      );
      if (childRequest.changes.length === 0) {
        slotBytes = slot.bytes;
      } else {
        const childPlan = planJpegEditScoped(
          slot.bytes,
          childRequest,
          plan.options,
          context,
          `${slot.id}/`,
          false
        );
        if (!childPlan.ok) {
          return errorResult(childPlan.error.code, childPlan.error.message);
        }
        if (childPlan.value.blockers.length > 0) {
          const blocker = childPlan.value.blockers[0];
          return errorResult(
            blocker?.code ?? 'OPERATION_UNSUPPORTED',
            blocker?.message ?? 'The preview edit is blocked.'
          );
        }
        const childApplied = applyJpegEditScoped(
          slot.bytes,
          {
            request: childRequest,
            options: plan.options,
            operations: childPlan.value.operations,
            plannedRemoved: childPlan.value.plannedRemoved,
            plannedRetained: childPlan.value.plannedRetained,
            effects: childPlan.value.effects,
            diagnostics: childPlan.value.diagnostics,
          },
          context,
          `${slot.id}/`
        );
        if (!childApplied.ok) {
          return childApplied;
        }
        slotBytes = childApplied.value.output;
      }
    }
    if (slotProofRemovals.length > 0) {
      const scopes = new Set(
        slotProofRemovals.flatMap((operation) =>
          operation.scope === undefined ? [] : [operation.scope]
        )
      );
      const removed = removeJpegProofStoresFromBytes(
        slotBytes,
        `${slot.id}/`,
        scopes,
        limits
      );
      if (!removed.ok) {
        return removed;
      }
      slotBytes = removed.value;
      previewReplacements.set(slot.id, slotBytes);
    } else if (slotOperations.length > 0) {
      previewReplacements.set(slot.id, slotBytes);
    }
  }
  const directWrites: Array<IndexedOperation> = [];
  plan.operations.forEach((operation, index) => {
    if (
      operation.outcome !== 'add' &&
      operation.outcome !== 'replace' &&
      operation.outcome !== 'remove'
    ) {
      return;
    }
    if (operation.occurrence !== undefined) {
      const occurrence = occurrences.get(operation.occurrence);
      if (
        occurrence &&
        structure.value.previewSlots.some((slot) =>
          occurrence.scope.startsWith(`${slot.id}/`)
        )
      ) {
        return;
      }
    }
    if (operation.proof !== undefined) {
      if (
        operation.scope !== undefined &&
        structure.value.previewSlots.some((slot) =>
          operation.scope!.startsWith(`${slot.id}/`)
        )
      ) {
        return;
      }
    }
    directWrites.push({index, operation});
  });
  const executed = executeJpegUnitEdits({
    structure: structure.value,
    inspection,
    operations: directWrites,
    previewReplacements,
    limits,
  });
  if (!executed.ok) {
    return executed;
  }
  if (executed.value.operationErrors.size > 0) {
    const [index, diagnostic] = [...executed.value.operationErrors][0]!;
    return errorResult(
      diagnostic.code,
      `Operation ${String(index)} no longer compiles: ${diagnostic.message}`
    );
  }
  const output = executed.value.output;
  const afterInspection = inspectJpegScoped(output, scopePrefix, {
    limits,
    diagnosticsLevel: context.diagnosticsLevel,
  });
  if (!afterInspection.ok) {
    return errorResult(
      'OUTPUT_INVALID',
      `Output does not re-inspect: ${afterInspection.error.message}`
    );
  }
  const invalidatedById = new Map<string, ProofRef>();
  for (const effect of plan.effects) {
    if (effect.code !== MANIFEST_INVALIDATED) {
      continue;
    }
    for (const id of effect.targets ?? []) {
      const proof = inspection.proofs.find((candidate) => candidate.id === id);
      if (proof) {
        invalidatedById.set(id, {
          id: proof.id,
          kind: proof.kind,
          subject: proof.subject,
          scope: proof.scope,
        });
        continue;
      }
      const entry = inspection.entries.find(
        (candidate) => candidate.id === id && candidate.family === 'c2pa'
      );
      if (entry) {
        invalidatedById.set(id, {
          id: entry.id,
          kind: 'c2pa-store',
          subject: entry.subject,
          scope: entry.scope,
        });
      }
    }
  }
  const report: WriteReport = {
    applied: plan.operations.flatMap((operation) => {
      const outcome = appliedOutcome(operation.outcome);
      if (outcome === null) {
        return [];
      }
      const occurrence =
        operation.op === 'set' && operation.outcome === 'add'
          ? findAddedOccurrence(afterInspection.value, operation)?.id
          : operation.occurrence;
      return [
        {
          change: operation.change,
          op: operation.op,
          outcome,
          subject: operation.subject,
          ...(operation.field === undefined ? null : {field: operation.field}),
          ...(occurrence === undefined ? null : {occurrence}),
          ...(operation.value === undefined ? null : {value: operation.value}),
        },
      ];
    }),
    remaining: plan.operations
      .filter(
        (operation) =>
          operation.outcome === 'remaining' || operation.outcome === 'excluded'
      )
      .flatMap((operation) =>
        operation.field && operation.occurrence
          ? [
              {
                id: operation.occurrence,
                subject: operation.subject,
                field: operation.field,
                scope: operation.scope ?? '',
                ...(operation.reason === undefined
                  ? null
                  : {reason: operation.reason}),
              },
            ]
          : []
      ),
    removed: plan.plannedRemoved.map((item) => ({...item})),
    retained: plan.plannedRetained.map((item) => ({...item})),
    invalidated: [...invalidatedById.values()],
    diagnostics: [...plan.diagnostics],
  };
  return ok({output, report});
}

interface ProtectedMarker {
  marker: number;
  payload: Uint8Array;
}

function isEditableLengthMarker(
  marker: {
    marker: number;
    hasLength: boolean;
    payload: Uint8Array;
  },
  allowProofStores = false
): boolean {
  if (!marker.hasLength) {
    return false;
  }
  if (marker.marker === JPEG_MARKER_APP11 && allowProofStores) {
    return true;
  }
  if (marker.marker === JPEG_MARKER_APP0) {
    return startsWithBytes(marker.payload, JFXX_HEADER);
  }
  if (marker.marker === JPEG_MARKER_APP1) {
    return (
      startsWithBytes(marker.payload, 'Exif\u0000\u0000') ||
      startsWithBytes(marker.payload, XMP_STANDARD_HEADER) ||
      startsWithBytes(marker.payload, XMP_EXTENDED_HEADER)
    );
  }
  if (marker.marker === JPEG_MARKER_APP2) {
    return startsWithBytes(marker.payload, MPF_HEADER);
  }
  if (marker.marker === JPEG_MARKER_APP13) {
    return startsWithBytes(marker.payload, PHOTOSHOP_APP13_HEADER);
  }
  return marker.marker === JPEG_MARKER_COM;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) {
    return false;
  }
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

function protectedMarkers(
  markers: ReadonlyArray<{
    marker: number;
    hasLength: boolean;
    payload: Uint8Array;
  }>,
  allowProofStores = false
): Array<ProtectedMarker> {
  return markers.flatMap((marker) =>
    isEditableLengthMarker(marker, allowProofStores)
      ? []
      : [
          {
            marker: marker.marker,
            payload: marker.hasLength
              ? marker.payload.slice()
              : new Uint8Array(0),
          },
        ]
  );
}

export function verifyJpegEdit(
  input: Uint8Array,
  output: Uint8Array,
  plan: EditPlan,
  context: PlanContext
): Result<void> {
  if (plan.kind === 'clean') {
    return verifyJpegClean(input, output, plan, context);
  }
  const beforeParsed = parseJpeg(input, context.limits);
  const afterParsed = parseJpeg(output, {
    ...context.limits,
    maxInputBytes: Math.max(context.limits.maxInputBytes, output.byteLength),
  });
  if (!afterParsed.ok) {
    return errorResult(
      'OUTPUT_INVALID',
      `Output does not re-parse as JPEG: ${afterParsed.error.message}`
    );
  }
  if (!beforeParsed.ok) {
    return errorResult(
      'OUTPUT_INVALID',
      `Input does not parse as JPEG: ${beforeParsed.error.message}`
    );
  }
  const allowProofStores = plan.operations.some(
    (operation) =>
      operation.proof !== undefined && operation.outcome === 'remove'
  );
  const beforeProtected = protectedMarkers(
    beforeParsed.value.markers,
    allowProofStores
  );
  const afterProtected = protectedMarkers(
    afterParsed.value.markers,
    allowProofStores
  );
  if (beforeProtected.length !== afterProtected.length) {
    return errorResult(
      'OUTPUT_INVALID',
      'Protected JPEG markers changed in count.'
    );
  }
  for (let index = 0; index < beforeProtected.length; index += 1) {
    const beforeMarker = beforeProtected[index]!;
    const afterMarker = afterProtected[index]!;
    if (
      beforeMarker.marker !== afterMarker.marker ||
      !bytesEqual(beforeMarker.payload, afterMarker.payload)
    ) {
      return errorResult(
        'OUTPUT_INVALID',
        `Protected JPEG marker 0x${beforeMarker.marker.toString(16)} changed.`
      );
    }
  }
  if (beforeParsed.value.scans.length !== afterParsed.value.scans.length) {
    return errorResult('OUTPUT_INVALID', 'JPEG scan count changed.');
  }
  for (let index = 0; index < beforeParsed.value.scans.length; index += 1) {
    const beforeScan = beforeParsed.value.scans[index]!;
    const afterScan = afterParsed.value.scans[index]!;
    if (
      beforeScan.restartMarkerCount !== afterScan.restartMarkerCount ||
      !bytesEqual(
        input.subarray(beforeScan.start, beforeScan.end),
        output.subarray(afterScan.start, afterScan.end)
      )
    ) {
      return errorResult('OUTPUT_INVALID', 'JPEG scan bytes changed.');
    }
  }
  const beforeStructure = collectJpegEditStructure(input, '', context.limits);
  const afterStructure = collectJpegEditStructure(output, '', {
    ...context.limits,
    maxInputBytes: Math.max(context.limits.maxInputBytes, output.byteLength),
  });
  if (!beforeStructure.ok || !afterStructure.ok) {
    return errorResult('OUTPUT_INVALID', 'MPF structure cannot be compared.');
  }
  if (
    beforeStructure.value.mpfCarriers.length !==
    afterStructure.value.mpfCarriers.length
  ) {
    return errorResult('OUTPUT_INVALID', 'MPF carrier count changed.');
  }
  for (
    let carrierIndex = 0;
    carrierIndex < beforeStructure.value.mpfCarriers.length;
    carrierIndex += 1
  ) {
    const beforeCarrier = beforeStructure.value.mpfCarriers[carrierIndex]!;
    const afterCarrier = afterStructure.value.mpfCarriers[carrierIndex]!;
    if (beforeCarrier.records.length !== afterCarrier.records.length) {
      return errorResult('OUTPUT_INVALID', 'MPF record count changed.');
    }
    for (
      let recordIndex = 0;
      recordIndex < beforeCarrier.records.length;
      recordIndex += 1
    ) {
      const beforeRecord = beforeCarrier.records[recordIndex]!;
      const afterRecord = afterCarrier.records[recordIndex]!;
      const isPreview = (beforeRecord.typeCode & 0x0f_00_00) === 0x01_00_00;
      if (isPreview || beforeRecord.absoluteStart < 0) {
        continue;
      }
      if (
        afterRecord.absoluteStart < 0 ||
        beforeRecord.length !== afterRecord.length ||
        !bytesEqual(
          input.subarray(beforeRecord.absoluteStart, beforeRecord.absoluteEnd),
          output.subarray(afterRecord.absoluteStart, afterRecord.absoluteEnd)
        )
      ) {
        return errorResult(
          'OUTPUT_INVALID',
          'A functional MPF auxiliary image changed.'
        );
      }
    }
  }
  const beforeInspection = inspectJpegScoped(input, '', {
    limits: context.limits,
  });
  const afterInspection = inspectJpegScoped(output, '', {
    limits: {
      ...context.limits,
      maxInputBytes: Math.max(context.limits.maxInputBytes, output.byteLength),
    },
  });
  if (!beforeInspection.ok || !afterInspection.ok) {
    return errorResult(
      'OUTPUT_INVALID',
      'Input or output cannot be re-inspected.'
    );
  }
  const beforeFields = new Map<
    FieldId,
    Inspection['subjects'][number]['fields'][number]
  >();
  for (const field of rootFields(beforeInspection.value)) {
    beforeFields.set(field.field, field);
  }
  const afterFields = new Map<
    FieldId,
    Inspection['subjects'][number]['fields'][number]
  >();
  for (const field of rootFields(afterInspection.value)) {
    afterFields.set(field.field, field);
  }
  const changedFields = new Set<FieldId>();
  for (const operation of plan.operations) {
    if (operation.proof !== undefined) {
      continue;
    }
    if (operation.op === 'clean') {
      continue;
    }
    if (operation.field === undefined) {
      return errorResult('OUTPUT_INVALID', 'A planned operation has no field.');
    }
    changedFields.add(operation.field);
    const definition = getFieldDefinition(operation.field);
    if (!definition) {
      return errorResult(
        'OUTPUT_INVALID',
        `Planned field ${operation.field} is not in the registry.`
      );
    }
    if (operation.outcome === 'add') {
      const actual = findAddedOccurrence(afterInspection.value, operation);
      if (
        !actual ||
        !writtenValueMatches(definition, actual.value, operation.value)
      ) {
        return errorResult(
          'OUTPUT_INVALID',
          `Added ${operation.field} does not re-inspect with its value.`
        );
      }
      continue;
    }
    const occurrenceId = operation.occurrence;
    if (occurrenceId === undefined) {
      continue;
    }
    if (operation.outcome === 'replace' || operation.outcome === 'unchanged') {
      const actual = findOccurrenceById(afterInspection.value, occurrenceId);
      if (
        !actual ||
        !writtenValueMatches(definition, actual.value, operation.value)
      ) {
        return errorResult(
          'OUTPUT_INVALID',
          `${operation.field} occurrence ${occurrenceId} does not re-inspect with its planned value.`
        );
      }
      continue;
    }
    if (operation.outcome === 'remove') {
      const afterOccurrence = findOccurrenceById(
        afterInspection.value,
        occurrenceId
      );
      if (afterOccurrence) {
        const beforeOccurrence = findOccurrenceById(
          beforeInspection.value,
          occurrenceId
        );
        if (
          !beforeOccurrence ||
          (typedValuesEqual(beforeOccurrence.value, afterOccurrence.value) &&
            beforeOccurrence.state === afterOccurrence.state)
        ) {
          return errorResult(
            'OUTPUT_INVALID',
            `Removed ${operation.field} occurrence ${occurrenceId} is still present.`
          );
        }
      }
      continue;
    }
    if (operation.outcome === 'excluded' || operation.outcome === 'remaining') {
      const before = findOccurrenceById(beforeInspection.value, occurrenceId);
      const after = findOccurrenceById(afterInspection.value, occurrenceId);
      if (!before) {
        continue;
      }
      if (
        after &&
        typedValuesEqual(before.value, after.value) &&
        before.state === after.state
      ) {
        continue;
      }
      const view = afterFields.get(operation.field);
      const matched = view?.occurrences.some(
        (occurrence) =>
          typedValuesEqual(before.value, occurrence.value) &&
          before.state === occurrence.state
      );
      if (!matched) {
        return errorResult(
          'OUTPUT_INVALID',
          `Left-behind ${operation.field} occurrence ${occurrenceId} changed or disappeared.`
        );
      }
    }
  }
  const removedProofCount = plan.operations.filter(
    (operation) =>
      operation.proof !== undefined && operation.outcome === 'remove'
  ).length;
  const beforeProofStores = beforeInspection.value.entries.filter(
    (entry) => entry.family === 'c2pa' && entry.key === 'c2pa:store'
  ).length;
  const afterProofStores = afterInspection.value.entries.filter(
    (entry) => entry.family === 'c2pa' && entry.key === 'c2pa:store'
  ).length;
  if (beforeProofStores - afterProofStores !== removedProofCount) {
    return errorResult(
      'OUTPUT_INVALID',
      `Removed ${removedProofCount} proof store(s) but the C2PA store count changed by ${beforeProofStores - afterProofStores}.`
    );
  }
  for (const [field, before] of beforeFields) {
    if (changedFields.has(field)) {
      continue;
    }
    const after = afterFields.get(field);
    if (!after || fieldSignature(before) !== fieldSignature(after)) {
      return errorResult('OUTPUT_INVALID', `Unrelated field ${field} changed.`);
    }
  }
  for (const field of afterFields.keys()) {
    if (!beforeFields.has(field) && !changedFields.has(field)) {
      return errorResult(
        'OUTPUT_INVALID',
        `Unrelated field ${field} appeared.`
      );
    }
  }
  return ok(undefined);
}
