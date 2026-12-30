import type {Limits, Result} from '../../core/contracts/model.ts';
import type {LimitBudget} from '../../core/primitives/limits.ts';

import {errorResult, ok} from '../../core/contracts/result.ts';
import {
  DEFAULT_LIMITS,
  consumeCollectionItem,
  consumeDecodedBytes,
  consumeStringCodeUnits,
  createBudget,
} from '../../core/primitives/limits.ts';

export interface DecodedCborTag {
  kind: 'tag';
  tag: bigint;
  content: DecodedCbor;
}

export interface DecodedCborSimple {
  kind: 'simple';
  value: number;
}

export type DecodedCbor =
  | undefined
  | null
  | boolean
  | number
  | bigint
  | string
  | Uint8Array
  | Array<DecodedCbor>
  | Map<DecodedCbor, DecodedCbor>
  | DecodedCborTag
  | DecodedCborSimple;

type CborDecodeErrorCode = 'CBOR_INVALID' | 'LIMIT_EXCEEDED';

class CborDecodeError extends Error {
  readonly code: CborDecodeErrorCode;

  constructor(code: CborDecodeErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

function invalid(message: string): never {
  throw new CborDecodeError('CBOR_INVALID', message);
}

function consumeLimit(result: Result<void>): void {
  if (!result.ok) {
    throw new CborDecodeError(
      result.error.code === 'LIMIT_EXCEEDED'
        ? 'LIMIT_EXCEEDED'
        : 'CBOR_INVALID',
      result.error.message
    );
  }
}

interface CborArgument {
  value: bigint | undefined;
  next: number;
}

function readArgument(
  bytes: Uint8Array,
  offset: number,
  info: number
): CborArgument {
  if (info < 24) {
    return {value: BigInt(info), next: offset};
  }
  if (info === 31) {
    return {value: undefined, next: offset};
  }
  if (info > 27) {
    invalid('CBOR additional information is reserved.');
  }
  const size = 1 << (info - 24);
  if (offset + size > bytes.length) {
    invalid('CBOR argument is truncated.');
  }
  let value = 0n;
  for (let index = 0; index < size; index += 1) {
    value = (value << 8n) | BigInt(bytes[offset + index]!);
  }
  return {value, next: offset + size};
}

function decodeUtf8(bytes: Uint8Array, start: number, end: number): string {
  try {
    return new TextDecoder('utf-8', {fatal: true}).decode(
      bytes.subarray(start, end)
    );
  } catch {
    return invalid('CBOR text string is not valid UTF-8.');
  }
}

function decodeIndefiniteByteString(
  bytes: Uint8Array,
  start: number,
  budget: LimitBudget
): {value: Uint8Array; next: number} {
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  let cursor = start;
  while (true) {
    if (cursor >= bytes.length) {
      invalid('CBOR indefinite byte string is truncated.');
    }
    if (bytes[cursor] === 0xff) {
      cursor += 1;
      break;
    }
    const initial = bytes[cursor]!;
    cursor += 1;
    if (initial >>> 5 !== 2) {
      invalid('CBOR indefinite byte string contains a non-byte-string chunk.');
    }
    const info = initial & 0x1f;
    if (info === 31) {
      invalid('CBOR indefinite byte string contains an indefinite chunk.');
    }
    const argument = readArgument(bytes, cursor, info);
    cursor = argument.next;
    if (argument.value! > BigInt(Number.MAX_SAFE_INTEGER)) {
      invalid('CBOR byte-string chunk length is out of range.');
    }
    const length = Number(argument.value);
    if (length > bytes.length - cursor) {
      invalid('CBOR byte-string chunk is truncated.');
    }
    chunks.push(bytes.subarray(cursor, cursor + length));
    cursor += length;
    total += length;
  }
  consumeLimit(consumeDecodedBytes(budget, total, true));
  const value = new Uint8Array(total);
  let position = 0;
  for (const chunk of chunks) {
    value.set(chunk, position);
    position += chunk.length;
  }
  return {value, next: cursor};
}

function decodeIndefiniteTextString(
  bytes: Uint8Array,
  start: number,
  budget: LimitBudget
): {value: string; next: number} {
  const parts: Array<string> = [];
  let cursor = start;
  while (true) {
    if (cursor >= bytes.length) {
      invalid('CBOR indefinite text string is truncated.');
    }
    if (bytes[cursor] === 0xff) {
      cursor += 1;
      break;
    }
    const initial = bytes[cursor]!;
    cursor += 1;
    if (initial >>> 5 !== 3) {
      invalid('CBOR indefinite text string contains a non-text-string chunk.');
    }
    const info = initial & 0x1f;
    if (info === 31) {
      invalid('CBOR indefinite text string contains an indefinite chunk.');
    }
    const argument = readArgument(bytes, cursor, info);
    cursor = argument.next;
    if (argument.value! > BigInt(Number.MAX_SAFE_INTEGER)) {
      invalid('CBOR text-string chunk length is out of range.');
    }
    const length = Number(argument.value);
    if (length > bytes.length - cursor) {
      invalid('CBOR text-string chunk is truncated.');
    }
    parts.push(decodeUtf8(bytes, cursor, cursor + length));
    cursor += length;
  }
  const value = parts.join('');
  consumeLimit(consumeStringCodeUnits(budget, value));
  return {value, next: cursor};
}

function decodeHalfFloat(bits: number): number {
  const sign = (bits & 0x80_00) !== 0 ? -1 : 1;
  const exponent = (bits >>> 10) & 0x1f;
  const fraction = bits & 0x03_ff;
  let value: number;
  if (exponent === 0) {
    value = fraction === 0 ? 0 : 2 ** -14 * (fraction / 1024);
  } else if (exponent === 31) {
    value = fraction === 0 ? Infinity : Number.NaN;
  } else {
    value = 2 ** (exponent - 15) * (1 + fraction / 1024);
  }
  return sign * value;
}

interface ArrayFrame {
  kind: 'array';
  items: Array<DecodedCbor>;
  remaining: number;
}

interface MapFrame {
  kind: 'map';
  entries: Map<DecodedCbor, DecodedCbor>;
  remaining: number;
  hasKey: boolean;
  key: DecodedCbor;
}

interface TagFrame {
  kind: 'tag';
  tag: bigint;
}

type Frame = ArrayFrame | MapFrame | TagFrame;

function decodeCborValue(
  bytes: Uint8Array,
  limits: Limits,
  budget: LimitBudget
): DecodedCbor {
  const stack: Array<Frame> = [];
  let cursor = 0;
  let hasValue = false;
  let value: DecodedCbor = undefined;
  let hasRoot = false;
  let root: DecodedCbor = undefined;

  while (!hasRoot) {
    if (!hasValue) {
      if (cursor >= bytes.length) {
        invalid('CBOR item is truncated.');
      }
      if (bytes[cursor] === 0xff) {
        cursor += 1;
        const frame = stack.at(-1);
        if (
          frame === undefined ||
          frame.kind === 'tag' ||
          frame.remaining !== -1
        ) {
          invalid('CBOR break is not valid here.');
        }
        if (frame.kind === 'map' && frame.hasKey) {
          invalid('CBOR map has a key without a value.');
        }
        stack.pop();
        value = frame.kind === 'array' ? frame.items : frame.entries;
        hasValue = true;
        continue;
      }
      if (stack.length > limits.maxTreeDepth) {
        throw new CborDecodeError(
          'LIMIT_EXCEEDED',
          'CBOR tree depth exceeds maxTreeDepth.'
        );
      }
      const initial = bytes[cursor]!;
      cursor += 1;
      const major = initial >>> 5;
      const info = initial & 0x1f;

      if (major === 0 || major === 1) {
        const argument = readArgument(bytes, cursor, info);
        if (argument.value === undefined) {
          invalid('CBOR integer cannot be indefinite.');
        }
        cursor = argument.next;
        if (major === 0) {
          value =
            argument.value <= BigInt(Number.MAX_SAFE_INTEGER)
              ? Number(argument.value)
              : argument.value;
        } else {
          const negative = -1n - argument.value;
          value =
            negative >= BigInt(Number.MIN_SAFE_INTEGER)
              ? Number(negative)
              : negative;
        }
        hasValue = true;
      } else if (major === 2) {
        if (info === 31) {
          const decoded = decodeIndefiniteByteString(bytes, cursor, budget);
          value = decoded.value;
          cursor = decoded.next;
        } else {
          const argument = readArgument(bytes, cursor, info);
          cursor = argument.next;
          if (argument.value! > BigInt(bytes.length - cursor)) {
            invalid('CBOR byte string is truncated.');
          }
          const length = Number(argument.value);
          consumeLimit(consumeDecodedBytes(budget, length, true));
          value = bytes.slice(cursor, cursor + length);
          cursor += length;
        }
        hasValue = true;
      } else if (major === 3) {
        if (info === 31) {
          const decoded = decodeIndefiniteTextString(bytes, cursor, budget);
          value = decoded.value;
          cursor = decoded.next;
        } else {
          const argument = readArgument(bytes, cursor, info);
          cursor = argument.next;
          if (argument.value! > BigInt(bytes.length - cursor)) {
            invalid('CBOR text string is truncated.');
          }
          const length = Number(argument.value);
          const text = decodeUtf8(bytes, cursor, cursor + length);
          consumeLimit(consumeStringCodeUnits(budget, text));
          value = text;
          cursor += length;
        }
        hasValue = true;
      } else if (major === 4) {
        const argument = readArgument(bytes, cursor, info);
        cursor = argument.next;
        if (argument.value === undefined) {
          stack.push({
            kind: 'array',
            items: [],
            remaining: -1,
          });
          continue;
        }
        if (argument.value > BigInt(bytes.length - cursor)) {
          invalid('CBOR array is truncated.');
        }
        const count = Number(argument.value);
        consumeLimit(consumeCollectionItem(budget, count));
        if (count === 0) {
          value = [];
          hasValue = true;
        } else {
          stack.push({kind: 'array', items: [], remaining: count});
          continue;
        }
      } else if (major === 5) {
        const argument = readArgument(bytes, cursor, info);
        cursor = argument.next;
        if (argument.value === undefined) {
          stack.push({
            kind: 'map',
            entries: new Map(),
            remaining: -1,
            hasKey: false,
            key: undefined,
          });
          continue;
        }
        if (argument.value * 2n > BigInt(bytes.length - cursor)) {
          invalid('CBOR map is truncated.');
        }
        const count = Number(argument.value);
        consumeLimit(consumeCollectionItem(budget, count * 2));
        if (count === 0) {
          value = new Map();
          hasValue = true;
        } else {
          stack.push({
            kind: 'map',
            entries: new Map(),
            remaining: count,
            hasKey: false,
            key: undefined,
          });
          continue;
        }
      } else if (major === 6) {
        const argument = readArgument(bytes, cursor, info);
        if (argument.value === undefined) {
          invalid('CBOR tag cannot be indefinite.');
        }
        cursor = argument.next;
        stack.push({kind: 'tag', tag: argument.value});
        continue;
      } else if (info < 20) {
        value = {kind: 'simple', value: info};
        hasValue = true;
      } else if (info === 20) {
        value = false;
        hasValue = true;
      } else if (info === 21) {
        value = true;
        hasValue = true;
      } else if (info === 22) {
        value = null;
        hasValue = true;
      } else if (info === 23) {
        value = undefined;
        hasValue = true;
      } else if (info === 24) {
        if (cursor >= bytes.length) {
          invalid('CBOR simple value is truncated.');
        }
        const simple = bytes[cursor]!;
        cursor += 1;
        if (simple < 32) {
          invalid('CBOR simple value uses a reserved encoding.');
        }
        value = {kind: 'simple', value: simple};
        hasValue = true;
      } else if (info === 25 || info === 26 || info === 27) {
        const size = info === 25 ? 2 : info === 26 ? 4 : 8;
        if (cursor + size > bytes.length) {
          invalid('CBOR floating-point value is truncated.');
        }
        const view = new DataView(
          bytes.buffer,
          bytes.byteOffset,
          bytes.byteLength
        );
        if (info === 25) {
          value = decodeHalfFloat(view.getUint16(cursor, false));
        } else if (info === 26) {
          value = view.getFloat32(cursor, false);
        } else {
          value = view.getFloat64(cursor, false);
        }
        cursor += size;
        hasValue = true;
      } else {
        invalid('CBOR additional information is reserved.');
      }
    }

    while (hasValue) {
      const frame = stack.at(-1);
      if (frame === undefined) {
        root = value;
        hasRoot = true;
        hasValue = false;
        break;
      }
      if (frame.kind === 'tag') {
        stack.pop();
        value = {kind: 'tag', tag: frame.tag, content: value};
        continue;
      }
      if (frame.kind === 'array') {
        if (frame.remaining === -1) {
          consumeLimit(consumeCollectionItem(budget, 1));
        }
        frame.items.push(value);
        hasValue = false;
        if (frame.remaining > 0) {
          frame.remaining -= 1;
          if (frame.remaining === 0) {
            stack.pop();
            value = frame.items;
            hasValue = true;
          }
        }
        break;
      }
      if (!frame.hasKey) {
        if (frame.remaining === -1) {
          consumeLimit(consumeCollectionItem(budget, 1));
        }
        frame.key = value;
        frame.hasKey = true;
        hasValue = false;
        break;
      }
      if (frame.remaining === -1) {
        consumeLimit(consumeCollectionItem(budget, 1));
      }
      if (frame.entries.has(frame.key)) {
        invalid('CBOR map contains a duplicate key.');
      }
      frame.entries.set(frame.key, value);
      frame.key = undefined;
      frame.hasKey = false;
      hasValue = false;
      if (frame.remaining > 0) {
        frame.remaining -= 1;
        if (frame.remaining === 0) {
          stack.pop();
          value = frame.entries;
          hasValue = true;
        }
      }
      break;
    }
  }

  if (cursor !== bytes.length) {
    invalid('CBOR has trailing data.');
  }
  return root;
}

export function decodeCborWithBudget(
  bytes: Uint8Array,
  limits: Limits,
  budget: LimitBudget
): Result<DecodedCbor> {
  if (bytes.byteLength > limits.maxInputBytes) {
    return errorResult('LIMIT_EXCEEDED', 'CBOR input exceeds maxInputBytes.');
  }
  try {
    return ok(decodeCborValue(bytes, limits, budget));
  } catch (error) {
    if (error instanceof CborDecodeError) {
      return errorResult(error.code, error.message);
    }
    return errorResult(
      'CBOR_INVALID',
      'CBOR item is malformed or uses an unsupported value.'
    );
  }
}

/**
 * Strictly decodes one CBOR item. Definite and indefinite lengths are accepted.
 * Maps are returned as Map so non-string keys are not lost or coerced; tags and
 * unassigned simple values keep their numbers and content.
 */
export function decodeCbor(
  bytes: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<DecodedCbor> {
  return decodeCborWithBudget(bytes, limits, createBudget(limits));
}
