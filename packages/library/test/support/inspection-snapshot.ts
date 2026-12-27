import type {JsonValue} from '../../src/core/model.ts';

import {isUint8Array} from '../../src/core/bytes.ts';
import {base64} from '../../src/core/canonical.ts';
import {isUnknownRecord} from '../../src/core/unknown.ts';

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

export function serializeInspectionSnapshot(value: unknown): string {
  return `${JSON.stringify(normalizeSnapshotValue(value), null, 2)}\n`;
}
