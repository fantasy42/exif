import type {
  Diagnostic,
  Effect,
  Entry,
  ItemRef,
  Occurrence,
  PlannedOperation,
  ProofInfo,
  ResolvedPlanOptions,
} from '../../../core/contracts/model.ts';
import type {JpegUnitStructure} from './structure.ts';

import {error} from '../../../core/contracts/diagnostics.ts';
import {bytesEqual} from '../../../core/primitives/bytes.ts';
import {
  MANIFEST_INVALIDATED,
  removeJpegProofStoresFromBytes,
} from '../carriers/proofs.ts';

export interface JpegProofTarget {
  id: string;
  subject: string;
  scope: string;
  proof?: ProofInfo;
  entry?: Entry;
}

export interface JpegProofRemoval {
  changeIndex: number;
  target: JpegProofTarget;
}

export interface JpegProofPlanInput {
  handleProofs: boolean;
  proofTargets: ReadonlyArray<JpegProofTarget>;
  explicitProofRemovals: ReadonlyArray<JpegProofRemoval>;
  operations: Array<PlannedOperation>;
  occurrenceMap: ReadonlyMap<string, Occurrence>;
  structure: JpegUnitStructure;
  originalInput: Uint8Array;
  fieldOutput: Uint8Array | undefined;
  previewReplacements: Map<string, Uint8Array>;
  options: ResolvedPlanOptions;
  limits: ResolvedPlanOptions['limits'];
  slotForOccurrence: (occurrence: Occurrence) => string | undefined;
  slotForScope: (scope: string) => string | undefined;
  pushBlocker: (diagnostic: Diagnostic) => void;
}

export interface JpegProofPlanResult {
  proofEffects: Array<Effect>;
  proofRemovedItems: Array<ItemRef>;
}

export function planJpegProofs(input: JpegProofPlanInput): JpegProofPlanResult {
  const proofEffects: Array<Effect> = [];
  const proofRemovedItems: Array<ItemRef> = [];
  if (!input.handleProofs) {
    return {proofEffects, proofRemovedItems};
  }
  const {
    proofTargets,
    explicitProofRemovals,
    operations,
    occurrenceMap,
    structure,
    originalInput,
    fieldOutput,
    previewReplacements,
    options,
    limits,
    slotForOccurrence,
    slotForScope,
    pushBlocker,
  } = input;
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
    fieldOutput !== undefined && !bytesEqual(fieldOutput, originalInput);
  const changedSlots = new Set<string>();
  for (const slot of structure.previewSlots) {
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
  for (const slot of structure.previewSlots) {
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
  return {proofEffects, proofRemovedItems};
}
