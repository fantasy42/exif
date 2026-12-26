import {isUint8Array} from './bytes.ts';
import {isUnknownRecord} from './unknown.ts';

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function base64(bytes: Uint8Array): string {
  let result = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    result += BASE64_ALPHABET[a >>> 2]!;
    result += BASE64_ALPHABET[((a & 3) << 4) | ((b ?? 0) >>> 4)]!;
    result +=
      b === undefined
        ? '='
        : BASE64_ALPHABET[((b & 15) << 2) | ((c ?? 0) >>> 6)]!;
    result += c === undefined ? '=' : BASE64_ALPHABET[c & 63]!;
  }
  return result;
}

function canonicalValue(value: unknown, seen: Set<object>): string {
  if (value === null) {
    return 'null';
  }
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) {
        throw new TypeError('Canonical serialization requires finite numbers.');
      }
      return JSON.stringify(value);
    case 'string':
      return JSON.stringify(value);
    case 'undefined':
      return 'null';
    case 'bigint':
    case 'function':
    case 'symbol':
      throw new TypeError(
        `Canonical serialization does not support ${typeof value}.`
      );
    case 'object':
      break;
  }

  if (isUint8Array(value)) {
    return `{"$bytes":"${base64(value)}"}`;
  }
  if (seen.has(value)) {
    throw new TypeError('Canonical serialization does not support cycles.');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => canonicalValue(item, seen)).join(',')}]`;
    }
    if (!isUnknownRecord(value)) {
      throw new TypeError('Canonical serialization requires a plain object.');
    }
    const record = value;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys
      .map(
        (key) => `${JSON.stringify(key)}:${canonicalValue(record[key], seen)}`
      )
      .join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * Canonical JSON for plan identity. Object keys are sorted by UTF-16 code unit;
 * arrays keep their order. `Uint8Array` values are represented as
 * `{"$bytes":"<base64>"}`; object properties whose value is `undefined` are
 * omitted, matching JSON object serialization.
 */
export function canonicalJson(value: unknown): string {
  return canonicalValue(value, new Set());
}
