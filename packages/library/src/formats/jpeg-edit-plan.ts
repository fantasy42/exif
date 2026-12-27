import type {
  Diagnostic,
  EditRequest,
  Effect,
  Entry,
  ItemRef,
  Occurrence,
  PlannedOperation,
  ProofInfo,
  ResolvedPlanOptions,
  Result,
} from '../core/model.ts';
import type {PlanContext, PlanDraft} from '../core/adapter.ts';
import type {IndexedOperation} from './jpeg-edit-compile.ts';

import {error} from '../core/diagnostics.ts';
import {normalizeValueInput, selectOccurrences} from '../core/planning.ts';
import {getFieldDefinition} from '../core/registry.ts';
import {errorResult, ok} from '../core/result.ts';
import {collectJpegEditStructure} from './jpeg-edit-structure.ts';
import {executeJpegUnitEdits} from './jpeg-edit-compile.ts';
import {inspectJpegScoped} from './jpeg-inspect.ts';
import {applyJpegEditScoped} from './jpeg-edit-apply.ts';
import {bytesEqual} from './jpeg-edit-support.ts';
import {
  MANIFEST_INVALIDATED,
  removeJpegProofStoresFromBytes,
} from './jpeg-proofs.ts';
import {
  buildPreviewChildRequest,
  effectiveValue,
  operationAddScope,
  valuesEquivalent,
} from './jpeg-edit-plan-support.ts';

export function planJpegEdit(
  input: Uint8Array,
  request: EditRequest,
  options: ResolvedPlanOptions,
  context: PlanContext
): Result<PlanDraft> {
  return planJpegEditScoped(input, request, options, context, '');
}

export function planJpegEditScoped(
  input: Uint8Array,
  request: EditRequest,
  options: ResolvedPlanOptions,
  context: PlanContext,
  scopePrefix: string,
  handleProofs = true
): Result<PlanDraft> {
  void context;
  const limits = options.limits;
  if (input.byteLength > limits.maxInputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `Input is ${input.byteLength} bytes; maxInputBytes is ${limits.maxInputBytes}.`
    );
  }
  const structure = collectJpegEditStructure(input, scopePrefix, limits);
  if (!structure.ok) {
    return errorResult(structure.error.code, structure.error.message);
  }
  const inspected = inspectJpegScoped(input, scopePrefix, {
    limits,
    diagnosticsLevel: options.diagnosticsLevel,
  });
  if (!inspected.ok) {
    return errorResult(inspected.error.code, inspected.error.message);
  }
  const inspection = inspected.value;
  const rootSubject = inspection.subjects[0];
  if (!rootSubject) {
    return errorResult('JPEG_INVALID', 'Inspection has no root subject.');
  }
  const operations: Array<PlannedOperation> = [];
  const blockers: Array<Diagnostic> = [];
  const diagnostics: Array<Diagnostic> = [];
  const occurrenceMap = new Map<string, Occurrence>();
  for (const field of rootSubject.fields) {
    for (const occurrence of field.occurrences) {
      occurrenceMap.set(occurrence.id, occurrence);
    }
  }
  const slotForOccurrence = (occurrence: Occurrence): string | undefined =>
    structure.value.previewSlots.find((slot) =>
      occurrence.scope.startsWith(`${slot.id}/`)
    )?.id;
  const slotForScope = (scope: string): string | undefined =>
    structure.value.previewSlots.find((slot) => scope.startsWith(`${slot.id}/`))
      ?.id;
  interface ProofTarget {
    id: string;
    subject: string;
    scope: string;
    proof?: ProofInfo;
    entry?: Entry;
  }
  const proofTargets: Array<ProofTarget> = handleProofs
    ? [
        ...inspection.proofs
          .filter((proof) => proof.kind === 'c2pa-store')
          .map((proof) => ({
            id: proof.id,
            subject: proof.subject,
            scope: proof.scope,
            proof,
          })),
        ...inspection.entries
          .filter(
            (entry) =>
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
            entry,
          })),
      ]
    : [];
  const explicitProofRemovals: Array<{
    changeIndex: number;
    target: ProofTarget;
  }> = [];

  request.changes.forEach((change, changeIndex) => {
    if (change.op === 'remove') {
      const target = proofTargets.find(
        (candidate) => candidate.id === change.target.id
      );
      if (change.target.kind !== 'c2pa-store' || !target) {
        blockers.push(
          error(
            'TARGET_INVALID',
            `Proof "${change.target.id}" does not exist for this JPEG.`
          )
        );
        return;
      }
      if (target.subject !== 'root') {
        blockers.push(
          error(
            'OPERATION_UNSUPPORTED',
            `Proof ${target.id} belongs to an embedded subject and cannot be removed directly.`
          )
        );
        return;
      }
      operations.push({
        change: changeIndex,
        op: 'remove',
        outcome: 'remove',
        subject: target.subject,
        proof: target.id,
        scope: target.scope,
      });
      explicitProofRemovals.push({changeIndex, target});
      return;
    }
    const definition = getFieldDefinition(change.field);
    if (!definition) {
      blockers.push(
        error(
          'OPERATION_UNSUPPORTED',
          `Field ${change.field} is not in the field registry.`
        )
      );
      return;
    }
    const subject = change.subject ?? 'root';
    if (subject !== 'root') {
      const known = inspection.subjects.some(
        (candidate) => candidate.id === subject
      );
      blockers.push(
        known
          ? error(
              'OPERATION_UNSUPPORTED',
              `Subject ${subject} is not editable in this build.`
            )
          : error('SUBJECT_UNKNOWN', `Subject ${subject} does not exist.`)
      );
      return;
    }
    const view = rootSubject.fields.find(
      (candidate) => candidate.field === change.field
    ) ?? {
      field: change.field,
      valueKind: definition.valueKind,
      occurrences: [] as Array<Occurrence>,
      disagreement: false,
    };
    const selection = selectOccurrences(view, change.targets ?? {mode: 'all'});
    if (!selection.ok) {
      blockers.push(error(selection.error.code, selection.error.message));
      return;
    }
    const {selected, excluded} = selection.value;
    if (change.op === 'set') {
      const normalized = normalizeValueInput(definition, change.value);
      if (!normalized.ok) {
        blockers.push(error(normalized.error.code, normalized.error.message));
        return;
      }
      const typed = normalized.value;
      if (view.occurrences.length === 0) {
        if ((change.targets ?? {mode: 'all'}).mode === 'only') {
          blockers.push(
            error(
              'TARGET_INVALID',
              `The selected occurrence does not exist for ${change.field}.`
            )
          );
          return;
        }
        if (definition.id === 'technical.bitsPerChannel') {
          blockers.push(
            error(
              'STRUCTURAL_READ_ONLY',
              'Structural bits-per-channel values are read-only.'
            )
          );
          return;
        }
        const home = operationAddScope(
          definition,
          structure.value,
          scopePrefix
        );
        if (!home.ok) {
          blockers.push(error(home.error.code, home.error.message));
          return;
        }
        operations.push({
          change: changeIndex,
          op: 'set',
          outcome: 'add',
          subject,
          field: change.field,
          scope: home.value,
          value: typed,
        });
        return;
      }
      for (const occurrence of selected) {
        if (
          !occurrence.editable ||
          definition.id === 'technical.bitsPerChannel'
        ) {
          const reason =
            definition.id === 'technical.bitsPerChannel'
              ? 'STRUCTURAL_READ_ONLY'
              : 'OCCURRENCE_READ_ONLY';
          operations.push({
            change: changeIndex,
            op: 'set',
            outcome: 'blocked',
            subject,
            field: change.field,
            occurrence: occurrence.id,
            scope: occurrence.scope,
            value: typed,
            reason,
          });
          blockers.push(
            error(reason, `Occurrence ${occurrence.id} cannot be replaced.`)
          );
          continue;
        }
        const effective = effectiveValue(definition, occurrence, typed);
        if (!effective.ok) {
          operations.push({
            change: changeIndex,
            op: 'set',
            outcome: 'blocked',
            subject,
            field: change.field,
            occurrence: occurrence.id,
            scope: occurrence.scope,
            value: typed,
            reason: effective.error.code,
          });
          blockers.push(
            error(
              effective.error.code,
              `${occurrence.id}: ${effective.error.message}`
            )
          );
          continue;
        }
        operations.push({
          change: changeIndex,
          op: 'set',
          outcome: valuesEquivalent(
            definition,
            occurrence.value,
            effective.value
          )
            ? 'unchanged'
            : 'replace',
          subject,
          field: change.field,
          occurrence: occurrence.id,
          scope: occurrence.scope,
          value: effective.value,
        });
      }
      for (const occurrence of excluded) {
        operations.push({
          change: changeIndex,
          op: 'set',
          outcome: 'excluded',
          subject,
          field: change.field,
          occurrence: occurrence.id,
          scope: occurrence.scope,
          reason: 'EXCLUDED_BY_REQUEST',
        });
      }
    } else {
      for (const occurrence of selected) {
        if (
          !occurrence.deletable ||
          definition.id === 'technical.bitsPerChannel'
        ) {
          const reason =
            definition.id === 'technical.bitsPerChannel'
              ? 'STRUCTURAL_READ_ONLY'
              : 'OCCURRENCE_READ_ONLY';
          operations.push({
            change: changeIndex,
            op: 'delete',
            outcome: 'remaining',
            subject,
            field: change.field,
            occurrence: occurrence.id,
            scope: occurrence.scope,
            reason,
          });
          continue;
        }
        operations.push({
          change: changeIndex,
          op: 'delete',
          outcome: 'remove',
          subject,
          field: change.field,
          occurrence: occurrence.id,
          scope: occurrence.scope,
        });
      }
      for (const occurrence of excluded) {
        operations.push({
          change: changeIndex,
          op: 'delete',
          outcome: 'excluded',
          subject,
          field: change.field,
          occurrence: occurrence.id,
          scope: occurrence.scope,
          reason: 'EXCLUDED_BY_REQUEST',
        });
      }
    }
  });

  const childWrites = new Map<
    string,
    {plan: PlanDraft; input: Uint8Array; request: EditRequest}
  >();
  for (const slot of structure.value.previewSlots) {
    const slotOperations = operations.filter((operation) => {
      if (operation.outcome !== 'replace' && operation.outcome !== 'remove') {
        return false;
      }
      const occurrence =
        operation.occurrence === undefined
          ? undefined
          : occurrenceMap.get(operation.occurrence);
      return (
        occurrence !== undefined && slotForOccurrence(occurrence) === slot.id
      );
    });
    if (slotOperations.length === 0) {
      continue;
    }
    const childRequest = buildPreviewChildRequest(
      request,
      slotOperations,
      slot.id,
      occurrenceMap
    );
    if (childRequest.changes.length === 0) {
      continue;
    }
    const childPlan = planJpegEditScoped(
      slot.bytes,
      childRequest,
      options,
      context,
      `${slot.id}/`,
      false
    );
    if (!childPlan.ok) {
      for (const operation of slotOperations) {
        if (operation.op === 'delete') {
          operation.outcome = 'remaining';
          operation.reason = childPlan.error.code;
        } else {
          operation.outcome = 'blocked';
          operation.reason = childPlan.error.code;
          blockers.push(error(childPlan.error.code, childPlan.error.message));
        }
      }
      continue;
    }
    if (childPlan.value.blockers.length > 0) {
      const code = childPlan.value.blockers[0]?.code ?? 'OPERATION_UNSUPPORTED';
      const message =
        childPlan.value.blockers[0]?.message ?? 'The preview edit is blocked.';
      for (const operation of slotOperations) {
        if (operation.op === 'delete') {
          operation.outcome = 'remaining';
          operation.reason = code;
        } else {
          operation.outcome = 'blocked';
          operation.reason = code;
          blockers.push(error(code, message));
        }
      }
      continue;
    }
    for (const operation of slotOperations) {
      const childOperation = childPlan.value.operations.find(
        (candidate) =>
          candidate.occurrence === operation.occurrence &&
          candidate.field === operation.field &&
          candidate.op === operation.op
      );
      if (!childOperation) {
        if (operation.op === 'delete') {
          operation.outcome = 'remaining';
          operation.reason = 'OPERATION_UNSUPPORTED';
        } else {
          operation.outcome = 'blocked';
          operation.reason = 'OPERATION_UNSUPPORTED';
          blockers.push(
            error(
              'OPERATION_UNSUPPORTED',
              `Preview occurrence ${operation.occurrence} has no writable home.`
            )
          );
        }
        continue;
      }
      if (operation.op === 'set') {
        if (childOperation.outcome === 'replace') {
          continue;
        }
        if (childOperation.outcome === 'unchanged') {
          operation.outcome = 'unchanged';
          continue;
        }
        const reason = childOperation.reason ?? 'OPERATION_UNSUPPORTED';
        operation.outcome = 'blocked';
        operation.reason = reason;
        blockers.push(
          error(
            reason,
            `Preview occurrence ${operation.occurrence} cannot be written.`
          )
        );
      } else if (childOperation.outcome === 'remove') {
        continue;
      } else {
        operation.outcome = 'remaining';
        operation.reason = childOperation.reason ?? 'OPERATION_UNSUPPORTED';
      }
    }
    const stillWrites = slotOperations.some(
      (operation) =>
        operation.outcome === 'replace' || operation.outcome === 'remove'
    );
    if (stillWrites) {
      childWrites.set(slot.id, {
        plan: childPlan.value,
        input: slot.bytes,
        request: childRequest,
      });
    }
  }

  const previewReplacements = new Map<string, Uint8Array>();
  for (const [slotId, child] of childWrites) {
    const applied = applyJpegEditScoped(
      child.input,
      {
        request: child.request,
        options,
        operations: child.plan.operations,
        plannedRemoved: child.plan.plannedRemoved,
        plannedRetained: child.plan.plannedRetained,
        effects: child.plan.effects,
        diagnostics: child.plan.diagnostics,
      },
      {
        limits,
        diagnosticsLevel: options.diagnosticsLevel,
        keepInvalidatedProofs: options.keepInvalidatedProofs,
      },
      `${slotId}/`
    );
    if (!applied.ok) {
      if (blockers.length === 0) {
        blockers.push(error(applied.error.code, applied.error.message));
      }
      for (const operation of operations) {
        if (operation.outcome !== 'replace' && operation.outcome !== 'remove') {
          continue;
        }
        const occurrence =
          operation.occurrence === undefined
            ? undefined
            : occurrenceMap.get(operation.occurrence);
        if (occurrence && slotForOccurrence(occurrence) === slotId) {
          operation.outcome = 'blocked';
          operation.reason = applied.error.code;
        }
      }
      continue;
    }
    previewReplacements.set(slotId, applied.value.output);
  }

  const collectDirectWrites = (
    includeProofs: boolean
  ): Array<IndexedOperation> => {
    const directWrites: Array<IndexedOperation> = [];
    operations.forEach((operation, index) => {
      if (
        operation.outcome !== 'add' &&
        operation.outcome !== 'replace' &&
        operation.outcome !== 'remove'
      ) {
        return;
      }
      if (operation.occurrence !== undefined) {
        const occurrence = occurrenceMap.get(operation.occurrence);
        if (occurrence && slotForOccurrence(occurrence) !== undefined) {
          return;
        }
      }
      if (operation.proof !== undefined) {
        if (!includeProofs) {
          return;
        }
        if (slotForScope(operation.scope ?? '') !== undefined) {
          return;
        }
      }
      directWrites.push({index, operation});
    });
    return directWrites;
  };
  const pushBlocker = (diagnostic: Diagnostic): void => {
    if (
      !blockers.some(
        (candidate) =>
          candidate.code === diagnostic.code &&
          candidate.message === diagnostic.message
      )
    ) {
      blockers.push(diagnostic);
    }
  };
  const applyOperationErrors = (errors: Map<number, Diagnostic>): void => {
    for (const [opIndex, diagnostic] of errors) {
      const operation = operations[opIndex];
      if (!operation) {
        continue;
      }
      if (operation.proof !== undefined) {
        operation.outcome = 'blocked';
        operation.reason = diagnostic.code;
        pushBlocker({...diagnostic, severity: 'error'});
        continue;
      }
      if (operation.op === 'delete' && operation.outcome === 'remove') {
        operation.outcome = 'remaining';
        operation.reason = diagnostic.code;
      } else {
        operation.outcome = 'blocked';
        operation.reason = diagnostic.code;
        pushBlocker({...diagnostic, severity: 'error'});
      }
    }
  };

  let fieldOutput: Uint8Array | undefined;
  const initialDirectWrites = collectDirectWrites(false);
  if (initialDirectWrites.length > 0 || previewReplacements.size > 0) {
    const executed = executeJpegUnitEdits({
      structure: structure.value,
      inspection,
      operations: initialDirectWrites,
      previewReplacements,
      limits,
    });
    if (!executed.ok) {
      pushBlocker(error(executed.error.code, executed.error.message));
      for (const operation of operations) {
        if (
          operation.outcome === 'add' ||
          operation.outcome === 'replace' ||
          operation.outcome === 'remove'
        ) {
          operation.outcome = 'blocked';
          operation.reason = executed.error.code;
        }
      }
    } else {
      applyOperationErrors(executed.value.operationErrors);
      fieldOutput = executed.value.output;
    }
  }

  const proofEffects: Array<Effect> = [];
  const proofRemovedItems: Array<ItemRef> = [];
  if (handleProofs) {
    const explicitById = new Map(
      explicitProofRemovals.map((entry) => [entry.target.id, entry])
    );
    const previewExplicitSlots = new Set<string>();
    for (const entry of explicitProofRemovals) {
      const slotId = slotForScope(entry.target.scope);
      if (slotId !== undefined) {
        previewExplicitSlots.add(slotId);
      }
      proofRemovedItems.push({
        id: entry.target.id,
        kind: 'c2pa-store',
        label: 'C2PA manifest store',
        subject: entry.target.subject,
        scope: entry.target.scope,
        reason: 'removed by request',
      });
    }
    const fieldChangedRoot =
      fieldOutput !== undefined && !bytesEqual(fieldOutput, input);
    const changedSlots = new Set<string>();
    for (const slot of structure.value.previewSlots) {
      const replacement = previewReplacements.get(slot.id);
      if (replacement && !bytesEqual(replacement, slot.bytes)) {
        changedSlots.add(slot.id);
      }
    }
    const fieldWriteChanges = [
      ...new Set(
        operations.flatMap((operation) =>
          operation.proof === undefined &&
          operation.op !== 'remove' &&
          (operation.outcome === 'add' ||
            operation.outcome === 'replace' ||
            operation.outcome === 'remove')
            ? [operation.change]
            : []
        )
      ),
    ].sort((left, right) => left - right);
    const slotChangeIndex = (slotId: string): number | undefined => {
      for (const operation of operations) {
        if (
          operation.proof !== undefined ||
          operation.op === 'remove' ||
          operation.op === 'clean' ||
          (operation.outcome !== 'add' &&
            operation.outcome !== 'replace' &&
            operation.outcome !== 'remove')
        ) {
          continue;
        }
        if (operation.occurrence !== undefined) {
          const occurrence = occurrenceMap.get(operation.occurrence);
          if (occurrence && slotForOccurrence(occurrence) === slotId) {
            return operation.change;
          }
        }
      }
      const explicit = explicitProofRemovals.find(
        (entry) => slotForScope(entry.target.scope) === slotId
      );
      return explicit?.changeIndex;
    };
    const rootAffected = fieldChangedRoot || explicitProofRemovals.length > 0;
    const invalidatedIds: Array<string> = [];
    let invalidatedRemovedCount = 0;
    let invalidatedKeptCount = 0;
    for (const target of proofTargets) {
      if (target.subject !== 'root') {
        continue;
      }
      if (explicitById.has(target.id)) {
        continue;
      }
      const slotId = slotForScope(target.scope);
      const affected =
        slotId === undefined
          ? rootAffected
          : changedSlots.has(slotId) || previewExplicitSlots.has(slotId);
      if (!affected) {
        continue;
      }
      invalidatedIds.push(target.id);
      if (options.keepInvalidatedProofs || !fieldChangedRoot) {
        invalidatedKeptCount += 1;
        continue;
      }
      invalidatedRemovedCount += 1;
      let causingChange =
        slotId === undefined ? undefined : slotChangeIndex(slotId);
      if (causingChange === undefined) {
        causingChange =
          fieldWriteChanges[0] ?? explicitProofRemovals[0]?.changeIndex ?? 0;
      }
      operations.push({
        change: causingChange,
        op: 'remove',
        outcome: 'remove',
        subject: target.subject,
        proof: target.id,
        scope: target.scope,
        reason: MANIFEST_INVALIDATED,
      });
      proofRemovedItems.push({
        id: target.id,
        kind: 'c2pa-store',
        label: 'C2PA manifest store',
        subject: target.subject,
        scope: target.scope,
        reason: 'invalidated by this change',
      });
    }
    if (invalidatedIds.length > 0) {
      proofEffects.push({
        code: MANIFEST_INVALIDATED,
        message:
          invalidatedRemovedCount === 0
            ? `${invalidatedIds.length} C2PA manifest store${invalidatedIds.length === 1 ? '' : 's'} will be invalidated and kept unchanged.`
            : invalidatedKeptCount === 0
              ? `${invalidatedIds.length} C2PA manifest store${invalidatedIds.length === 1 ? '' : 's'} will be invalidated and removed.`
              : `${invalidatedIds.length} C2PA manifest store${invalidatedIds.length === 1 ? '' : 's'} will be invalidated; ${invalidatedRemovedCount} removed and ${invalidatedKeptCount} kept unchanged.`,
        requiresAcknowledgement: true,
        targets: invalidatedIds,
      });
    }
    for (const slot of structure.value.previewSlots) {
      const scopes = new Set<string>();
      for (const operation of operations) {
        if (
          operation.op === 'remove' &&
          operation.outcome === 'remove' &&
          operation.proof !== undefined &&
          slotForScope(operation.scope ?? '') === slot.id &&
          operation.scope !== undefined
        ) {
          scopes.add(operation.scope);
        }
      }
      if (scopes.size === 0) {
        continue;
      }
      const base = previewReplacements.get(slot.id) ?? slot.bytes;
      const removed = removeJpegProofStoresFromBytes(
        base,
        `${slot.id}/`,
        scopes,
        limits
      );
      if (!removed.ok) {
        pushBlocker(error(removed.error.code, removed.error.message));
        for (const operation of operations) {
          if (
            operation.proof !== undefined &&
            scopes.has(operation.scope ?? '')
          ) {
            operation.outcome = 'blocked';
            operation.reason = removed.error.code;
          }
        }
        continue;
      }
      previewReplacements.set(slot.id, removed.value);
    }
  }

  const directWrites = collectDirectWrites(true);
  let output: Uint8Array | undefined;
  if (directWrites.length > 0 || previewReplacements.size > 0) {
    const executed = executeJpegUnitEdits({
      structure: structure.value,
      inspection,
      operations: directWrites,
      previewReplacements,
      limits,
    });
    if (!executed.ok) {
      pushBlocker(error(executed.error.code, executed.error.message));
      for (const operation of operations) {
        if (
          operation.outcome === 'add' ||
          operation.outcome === 'replace' ||
          operation.outcome === 'remove'
        ) {
          operation.outcome = 'blocked';
          operation.reason = executed.error.code;
        }
      }
    } else {
      applyOperationErrors(executed.value.operationErrors);
      output = executed.value.output;
    }
  }

  const effects: Array<Effect> = [];
  request.changes.forEach((change, changeIndex) => {
    if (change.op === 'remove') {
      return;
    }
    const leftover = operations.flatMap((operation) =>
      operation.change === changeIndex &&
      (operation.outcome === 'remaining' || operation.outcome === 'excluded') &&
      operation.occurrence !== undefined
        ? [operation.occurrence]
        : []
    );
    if (leftover.length > 0) {
      effects.push({
        code: 'COPY_REMAINS',
        message: `Change ${changeIndex} leaves ${leftover.length} ${change.field} occurrence${leftover.length === 1 ? '' : 's'} unchanged.`,
        requiresAcknowledgement: true,
        targets: leftover,
      });
    }
    if (change.field === 'technical.orientation') {
      const changed = operations.some(
        (operation) =>
          operation.change === changeIndex &&
          (operation.outcome === 'add' ||
            operation.outcome === 'replace' ||
            operation.outcome === 'remove')
      );
      if (changed) {
        const targets = operations.flatMap((operation) =>
          operation.change === changeIndex && operation.occurrence !== undefined
            ? [operation.occurrence]
            : []
        );
        effects.push({
          code: 'INTERPRETATION_CHANGED',
          message:
            'Changing or removing orientation changes how the image is displayed.',
          requiresAcknowledgement: false,
          targets,
        });
      }
    }
  });
  effects.push(...proofEffects);

  const occurrenceRemoved: Array<ItemRef> = operations
    .filter(
      (operation) => operation.op === 'delete' && operation.outcome === 'remove'
    )
    .flatMap((operation) =>
      operation.occurrence === undefined
        ? []
        : [
            {
              id: operation.occurrence,
              kind: 'occurrence',
              label: operation.field,
              subject: operation.subject,
              scope: operation.scope,
              reason: 'deleted by request',
            },
          ]
    );
  const plannedRemoved: Array<ItemRef> = [
    ...occurrenceRemoved,
    ...proofRemovedItems,
  ];
  void diagnostics;
  const projectedOutputBytes =
    output !== undefined && blockers.length === 0
      ? output.byteLength
      : undefined;
  return ok({
    operations,
    plannedRemoved,
    plannedRetained: [],
    effects,
    diagnostics,
    blockers,
    ...(projectedOutputBytes === undefined ? null : {projectedOutputBytes}),
    ...(projectedOutputBytes === undefined
      ? null
      : {
          addedMetadataBytes: Math.max(
            0,
            projectedOutputBytes - input.byteLength
          ),
        }),
  });
}
