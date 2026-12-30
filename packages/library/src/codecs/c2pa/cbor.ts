import type {CborValue} from '../../core/contracts/model.ts';
import type {
  DecodedCbor,
  DecodedCborSimple,
  DecodedCborTag,
} from '../cbor/index.ts';

import {isUint8Array} from '../../core/primitives/bytes.ts';

export function isCborTag(value: DecodedCbor): value is DecodedCborTag {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !isUint8Array(value) &&
    'kind' in value &&
    value.kind === 'tag'
  );
}

export function isCborSimple(value: DecodedCbor): value is DecodedCborSimple {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !isUint8Array(value) &&
    'kind' in value &&
    value.kind === 'simple'
  );
}

export function isCborMap(
  value: DecodedCbor
): value is Map<DecodedCbor, DecodedCbor> {
  return Object.prototype.toString.call(value) === '[object Map]';
}

export function getCborString(
  map: Map<DecodedCbor, DecodedCbor>,
  key: string
): string | undefined {
  const value = map.get(key);
  return typeof value === 'string' ? value : undefined;
}

export function getCborValue(
  map: Map<DecodedCbor, DecodedCbor>,
  key: string
): DecodedCbor {
  return map.get(key);
}

export function setCborField(
  target: Record<string, CborValue>,
  key: string,
  value: CborValue
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function createObject(): Record<string, CborValue> {
  return {};
}

export function toCborValue(value: DecodedCbor): CborValue {
  if (value === undefined) {
    const output = createObject();
    setCborField(output, '$undefined', true);
    return output;
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value)) {
      return value;
    }
    const output = createObject();
    setCborField(output, '$number', String(value));
    return output;
  }
  if (typeof value === 'bigint') {
    if (
      value >= BigInt(Number.MIN_SAFE_INTEGER) &&
      value <= BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      return Number(value);
    }
    const output = createObject();
    setCborField(output, '$bigint', value.toString());
    return output;
  }
  if (isUint8Array(value)) {
    return value.slice();
  }
  if (Array.isArray(value)) {
    return value.map((item) => toCborValue(item));
  }
  if (isCborTag(value)) {
    const output = createObject();
    setCborField(output, '$tag', value.tag.toString());
    setCborField(output, 'content', toCborValue(value.content));
    return output;
  }
  if (isCborSimple(value)) {
    const output = createObject();
    setCborField(output, '$simple', value.value);
    return output;
  }
  if (isCborMap(value)) {
    let stringKeys = true;
    for (const key of value.keys()) {
      if (typeof key !== 'string') {
        stringKeys = false;
        break;
      }
    }
    if (stringKeys) {
      const output = createObject();
      for (const [key, item] of value) {
        if (typeof key === 'string') {
          setCborField(output, key, toCborValue(item));
        }
      }
      return output;
    }
    const entries: Array<CborValue> = [];
    for (const [key, item] of value) {
      entries.push([toCborValue(key), toCborValue(item)]);
    }
    const output = createObject();
    setCborField(output, '$map', entries);
    return output;
  }
  return null;
}

export function asCborRecord(
  value: CborValue | undefined
): Record<string, CborValue> | undefined {
  if (
    value === undefined ||
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    isUint8Array(value)
  ) {
    return undefined;
  }
  return value;
}
