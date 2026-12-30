import type {JsonValue} from '../../src/core/contracts/model.ts';

import {isUint8Array} from '../../src/core/primitives/bytes.ts';
import {base64} from '../../src/core/primitives/canonical.ts';
import {isUnknownRecord} from '../../src/core/primitives/unknown.ts';

const DERIVED_MEASURE_DIGITS = 12;

function normalizeSnapshotValue(value: unknown): JsonValue {
  if (isUint8Array(value)) {
    return {$bytes: base64(value)};
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeSnapshotValue(item));
  }
  if (isUnknownRecord(value)) {
    const output: {[key: string]: JsonValue} = {};
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item !== undefined) {
        output[key] = normalizeSnapshotValue(item);
      }
    }
    return output;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new TypeError('Snapshot contains a non-finite number.');
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    typeof value === 'number'
  ) {
    return value;
  }
  return null;
}

function canonicalizeDerivedMeasures(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeDerivedMeasures(item));
  }
  if (isUnknownRecord(value)) {
    const output: {[key: string]: JsonValue} = {};
    for (const key of Object.keys(value)) {
      const item = value[key];
      if (item !== undefined) {
        output[key] = canonicalizeDerivedMeasures(item);
      }
    }
    if (
      value.kind === 'measure' &&
      value.derived === true &&
      typeof value.value === 'number'
    ) {
      output.value = Number(value.value.toPrecision(DERIVED_MEASURE_DIGITS));
    }
    return output;
  }
  return value;
}

export function serializeInspectionSnapshot(value: unknown): string {
  return `${JSON.stringify(normalizeSnapshotValue(value), null, 2)}\n`;
}

export function canonicalInspectionSnapshot(value: unknown): JsonValue {
  return canonicalizeDerivedMeasures(normalizeSnapshotValue(value));
}
