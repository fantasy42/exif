import type {Bytes, Limits, Result} from '../contracts/model.ts';

import {error} from '../contracts/diagnostics.ts';
import {ok} from '../contracts/result.ts';

export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  maxInputBytes: 536_870_912,
  maxDecodedMetadataBytes: 134_217_728,
  maxSingleDecodedValueBytes: 67_108_864,
  maxContainerEntries: 200_000,
  maxTreeDepth: 64,
  maxXmlDepth: 256,
  maxCollectionItems: 1_000_000,
  maxStringCodeUnits: 8_000_000,
  maxC2paManifests: 256,
  maxPdfRevisions: 10_000,
  maxOutputBytes: 786_432_000,
  maxAddedMetadataBytes: 134_217_728,
  maxPlanOperations: 250_000,
});

const LIMIT_KEYS: ReadonlyArray<keyof Limits> = [
  'maxInputBytes',
  'maxDecodedMetadataBytes',
  'maxSingleDecodedValueBytes',
  'maxContainerEntries',
  'maxTreeDepth',
  'maxXmlDepth',
  'maxCollectionItems',
  'maxStringCodeUnits',
  'maxC2paManifests',
  'maxPdfRevisions',
  'maxOutputBytes',
  'maxAddedMetadataBytes',
  'maxPlanOperations',
];

export function resolveLimits(partial?: Partial<Limits>): Result<Limits> {
  const resolved: Limits = {...DEFAULT_LIMITS};
  if (partial === undefined) {
    return ok(resolved);
  }
  if (typeof partial !== 'object' || partial === null) {
    return {
      ok: false,
      error: error(
        'INVALID_LIMIT',
        'Limits must be an object containing positive integer budgets.'
      ),
    };
  }
  for (const key of LIMIT_KEYS) {
    const supplied = partial[key];
    if (supplied === undefined) {
      continue;
    }
    if (
      typeof supplied !== 'number' ||
      !Number.isSafeInteger(supplied) ||
      supplied <= 0
    ) {
      return {
        ok: false,
        error: error(
          'INVALID_LIMIT',
          `Limit "${key}" must be a positive safe integer.`
        ),
      };
    }
    resolved[key] = supplied;
  }
  return ok(resolved);
}

export function checkInputBytes(
  bytes: Bytes,
  limits: Limits
): Result<Uint8Array> {
  if (bytes.byteLength > limits.maxInputBytes) {
    return {
      ok: false,
      error: error(
        'LIMIT_EXCEEDED',
        `Input is ${bytes.byteLength} bytes; maxInputBytes is ${limits.maxInputBytes}.`
      ),
    };
  }
  return ok(bytes);
}

export interface LimitBudget {
  readonly limits: Limits;
  decodedBytes: number;
  entries: number;
  collectionItems: number;
  stringCodeUnits: number;
}

export function createBudget(limits: Limits): LimitBudget {
  return {
    limits,
    decodedBytes: 0,
    entries: 0,
    collectionItems: 0,
    stringCodeUnits: 0,
  };
}

export function consumeDecodedBytes(
  budget: LimitBudget,
  bytes: number,
  single = false
): Result<void> {
  if (
    !Number.isSafeInteger(bytes) ||
    bytes < 0 ||
    (single && bytes > budget.limits.maxSingleDecodedValueBytes)
  ) {
    return {
      ok: false,
      error: error(
        'LIMIT_EXCEEDED',
        single
          ? `A decoded value is ${bytes} bytes; maxSingleDecodedValueBytes is ${budget.limits.maxSingleDecodedValueBytes}.`
          : 'Decoded byte count is invalid.'
      ),
    };
  }
  if (budget.decodedBytes + bytes > budget.limits.maxDecodedMetadataBytes) {
    return {
      ok: false,
      error: error(
        'LIMIT_EXCEEDED',
        `Decoded metadata exceeds maxDecodedMetadataBytes (${budget.limits.maxDecodedMetadataBytes}).`
      ),
    };
  }
  budget.decodedBytes += bytes;
  return ok(undefined);
}

export function consumeEntry(budget: LimitBudget): Result<void> {
  if (budget.entries + 1 > budget.limits.maxContainerEntries) {
    return {
      ok: false,
      error: error(
        'LIMIT_EXCEEDED',
        `Container entries exceed maxContainerEntries (${budget.limits.maxContainerEntries}).`
      ),
    };
  }
  budget.entries += 1;
  return ok(undefined);
}

export function consumeCollectionItem(
  budget: LimitBudget,
  count = 1
): Result<void> {
  if (budget.collectionItems + count > budget.limits.maxCollectionItems) {
    return {
      ok: false,
      error: error(
        'LIMIT_EXCEEDED',
        `Collection items exceed maxCollectionItems (${budget.limits.maxCollectionItems}).`
      ),
    };
  }
  budget.collectionItems += count;
  return ok(undefined);
}

export function consumeStringCodeUnits(
  budget: LimitBudget,
  text: string
): Result<void> {
  if (budget.stringCodeUnits + text.length > budget.limits.maxStringCodeUnits) {
    return {
      ok: false,
      error: error(
        'LIMIT_EXCEEDED',
        `Decoded text exceeds maxStringCodeUnits (${budget.limits.maxStringCodeUnits}).`
      ),
    };
  }
  budget.stringCodeUnits += text.length;
  return ok(undefined);
}

export function checkTreeDepth(depth: number, limits: Limits): Result<void> {
  if (depth > limits.maxTreeDepth) {
    return {
      ok: false,
      error: error(
        'LIMIT_EXCEEDED',
        `Tree depth ${depth} exceeds maxTreeDepth (${limits.maxTreeDepth}).`
      ),
    };
  }
  return ok(undefined);
}
