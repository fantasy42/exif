import {decode as cborgDecode, Tokenizer} from 'cborg';
import {isUint8Array} from '../core/bytes.ts';
import {
  DEFAULT_LIMITS,
  createBudget,
  consumeDecodedBytes,
} from '../core/limits.ts';
import {errorResult, ok} from '../core/result.ts';
import type {Limits, Result} from '../core/model.ts';

export type DecodedCbor =
  | undefined
  | null
  | boolean
  | number
  | bigint
  | string
  | Uint8Array
  | Array<DecodedCbor>
  | Map<DecodedCbor, DecodedCbor>;

function isDecodedMap(value: unknown): value is Map<DecodedCbor, DecodedCbor> {
  return Object.prototype.toString.call(value) === '[object Map]';
}

function isDecodedCbor(value: unknown): value is DecodedCbor {
  const stack: Array<unknown> = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (
      current === undefined ||
      current === null ||
      typeof current === 'boolean' ||
      typeof current === 'number' ||
      typeof current === 'bigint' ||
      typeof current === 'string' ||
      isUint8Array(current)
    ) {
      continue;
    }
    if (Array.isArray(current)) {
      for (const child of current) {
        stack.push(child);
      }
      continue;
    }
    if (isDecodedMap(current)) {
      for (const [key, child] of current) {
        stack.push(key, child);
      }
      continue;
    }
    return false;
  }
  return true;
}

function validateCborValue(root: DecodedCbor, limits: Limits): Result<void> {
  const budget = createBudget(limits);
  const stack: Array<{value: DecodedCbor; depth: number}> = [
    {value: root, depth: 0},
  ];
  let items = 0;
  while (stack.length > 0) {
    const item = stack.pop()!;
    if (item.depth > limits.maxTreeDepth) {
      return errorResult(
        'LIMIT_EXCEEDED',
        'CBOR tree depth exceeds maxTreeDepth.'
      );
    }
    const value = item.value;
    if (typeof value === 'string') {
      if (value.length > limits.maxStringCodeUnits) {
        return errorResult(
          'LIMIT_EXCEEDED',
          'A CBOR string exceeds maxStringCodeUnits.'
        );
      }
    } else if (isUint8Array(value)) {
      const bytes = consumeDecodedBytes(budget, value.byteLength, true);
      if (!bytes.ok) {
        return bytes;
      }
    } else if (Array.isArray(value)) {
      items += value.length;
      if (items > limits.maxCollectionItems) {
        return errorResult(
          'LIMIT_EXCEEDED',
          'CBOR collection items exceed maxCollectionItems.'
        );
      }
      for (const child of value) {
        stack.push({value: child, depth: item.depth + 1});
      }
    } else if (isDecodedMap(value)) {
      items += value.size * 2;
      if (items > limits.maxCollectionItems) {
        return errorResult(
          'LIMIT_EXCEEDED',
          'CBOR collection items exceed maxCollectionItems.'
        );
      }
      for (const [key, child] of value) {
        stack.push(
          {value: key, depth: item.depth + 1},
          {value: child, depth: item.depth + 1}
        );
      }
    }
  }
  return ok(undefined);
}

/**
 * Strictly decodes one CBOR item. Definite and indefinite lengths are accepted.
 * Maps are returned as Map so non-string keys are not lost or coerced; the
 * caller may map string-keyed maps to CborValue for public convenience views.
 */
export function decodeCbor(
  bytes: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<DecodedCbor> {
  if (bytes.byteLength > limits.maxInputBytes) {
    return errorResult('LIMIT_EXCEEDED', 'CBOR input exceeds maxInputBytes.');
  }
  let tokenLimitExceeded = false;
  let tokenCount = 0;
  try {
    const tokenizer = new Tokenizer(bytes, {
      allowIndefinite: true,
      allowUndefined: true,
      allowBigInt: true,
      allowNaN: true,
      allowInfinity: true,
      strict: true,
      rejectDuplicateMapKeys: true,
      rejectInvalidUtf8: true,
      useMaps: true,
    });
    const boundedTokenizer = {
      done: () => tokenizer.done(),
      pos: () => tokenizer.pos(),
      next: () => {
        tokenCount += 1;
        if (tokenCount > limits.maxCollectionItems) {
          tokenLimitExceeded = true;
          throw new Error('CBOR token limit exceeded');
        }
        return tokenizer.next();
      },
    };
    const decoded: unknown = cborgDecode(bytes, {
      allowIndefinite: true,
      allowUndefined: true,
      allowBigInt: true,
      allowNaN: true,
      allowInfinity: true,
      strict: true,
      rejectDuplicateMapKeys: true,
      rejectInvalidUtf8: true,
      useMaps: true,
      tokenizer: boundedTokenizer,
    });
    if (tokenLimitExceeded) {
      return errorResult(
        'LIMIT_EXCEEDED',
        'CBOR token count exceeds maxCollectionItems.'
      );
    }
    if (!isDecodedCbor(decoded)) {
      return errorResult(
        'CBOR_INVALID',
        'CBOR decoded to a value outside the supported data model.'
      );
    }
    const validated = validateCborValue(decoded, limits);
    if (!validated.ok) {
      return validated;
    }
    return ok(decoded);
  } catch {
    return tokenLimitExceeded
      ? errorResult(
          'LIMIT_EXCEEDED',
          'CBOR token count exceeds maxCollectionItems.'
        )
      : errorResult(
          'CBOR_INVALID',
          'CBOR item is malformed or uses an unsupported value.'
        );
  }
}

export interface JumbfDescription {
  uuid: string;
  uuidBytes: Uint8Array;
  toggles: number;
  label?: string;
  id?: number;
  signature?: Uint8Array;
}

export interface JumbfBox {
  type: string;
  offset: number;
  length: number;
  headerLength: number;
  description?: JumbfDescription;
  payload?: Uint8Array;
  children?: Array<JumbfBox>;
}

const C2PA_UUIDS = new Map<string, string>([
  ['63327061-0011-0010-8000-00aa00389b71', 'c2pa'],
  ['63326d61-0011-0010-8000-00aa00389b71', 'c2ma'],
  ['6332636c-0011-0010-8000-00aa00389b71', 'c2cl'],
  ['63326173-0011-0010-8000-00aa00389b71', 'c2as'],
]);

function uuidFromBytes(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function jumbfUuidName(uuid: string): string | undefined {
  return C2PA_UUIDS.get(uuid.toLowerCase());
}

function parseDescription(payload: Uint8Array): Result<JumbfDescription> {
  if (payload.byteLength < 17) {
    return errorResult(
      'JUMBF_INVALID',
      'JUMBF description box is shorter than UUID and toggles.'
    );
  }
  const uuidBytes = payload.slice(0, 16);
  const uuid = uuidFromBytes(uuidBytes);
  const toggles = payload[16]!;
  let cursor = 17;
  let label: string | undefined;
  let id: number | undefined;
  let signature: Uint8Array | undefined;
  if ((toggles & 0x01) !== 0) {
    const terminator = payload.indexOf(0, cursor);
    if (terminator === -1) {
      return errorResult('JUMBF_INVALID', 'JUMBF label is not NUL-terminated.');
    }
    const labelBytes = payload.subarray(cursor, terminator);
    let decoded: string;
    try {
      decoded = new TextDecoder('utf-8', {fatal: true}).decode(labelBytes);
    } catch {
      return errorResult('JUMBF_INVALID', 'JUMBF label is not valid UTF-8.');
    }
    label = decoded;
    cursor = terminator + 1;
  }
  if ((toggles & 0x02) !== 0) {
    if (cursor + 4 > payload.byteLength) {
      return errorResult('JUMBF_INVALID', 'JUMBF id field is truncated.');
    }
    id =
      payload[cursor]! * 0x1_00_00_00 +
      payload[cursor + 1]! * 0x1_00_00 +
      payload[cursor + 2]! * 0x1_00 +
      payload[cursor + 3]!;
    cursor += 4;
  }
  if ((toggles & 0x04) !== 0) {
    if (cursor + 32 > payload.byteLength) {
      return errorResult(
        'JUMBF_INVALID',
        'JUMBF signature field is truncated.'
      );
    }
    signature = payload.slice(cursor, cursor + 32);
  }
  if ((toggles & 0x08) !== 0) {
    // Private extension data remains part of the opaque payload.
  }
  return ok({
    uuid,
    uuidBytes: uuidBytes.slice(),
    toggles,
    ...(label === undefined ? null : {label}),
    ...(id === undefined ? null : {id}),
    ...(signature === undefined ? null : {signature}),
  });
}

interface ParseState {
  limits: Limits;
  entries: number;
}

function parseBoxes(
  bytes: Uint8Array,
  start: number,
  end: number,
  depth: number,
  state: ParseState
): Result<Array<JumbfBox>> {
  if (depth > state.limits.maxTreeDepth) {
    return errorResult(
      'LIMIT_EXCEEDED',
      'JUMBF box depth exceeds maxTreeDepth.'
    );
  }
  const boxes: Array<JumbfBox> = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let cursor = start;
  while (cursor < end) {
    if (cursor + 8 > end) {
      return errorResult('JUMBF_INVALID', 'JUMBF box header is truncated.');
    }
    let length = view.getUint32(cursor, false);
    let headerLength = 8;
    if (length === 1) {
      if (cursor + 16 > end) {
        return errorResult(
          'JUMBF_INVALID',
          'JUMBF 64-bit box length is truncated.'
        );
      }
      const high = view.getUint32(cursor + 8, false);
      const low = view.getUint32(cursor + 12, false);
      const bigLength = high * 0x1_00_00_00_00 + low;
      if (!Number.isSafeInteger(bigLength)) {
        return errorResult(
          'JUMBF_INVALID',
          'JUMBF 64-bit box length exceeds safe integer range.'
        );
      }
      length = bigLength;
      headerLength = 16;
    } else if (length === 0) {
      length = end - cursor;
    }
    if (length < headerLength || cursor + length > end) {
      return errorResult('JUMBF_INVALID', 'JUMBF box length is out of bounds.');
    }
    const type = String.fromCharCode(
      bytes[cursor + 4]!,
      bytes[cursor + 5]!,
      bytes[cursor + 6]!,
      bytes[cursor + 7]!
    );
    if (!/^[\u0020-\u007e]{4}$/.test(type)) {
      return errorResult(
        'JUMBF_INVALID',
        'JUMBF box type is not four printable ASCII bytes.'
      );
    }
    const payloadStart = cursor + headerLength;
    const boxEnd = cursor + length;
    state.entries += 1;
    if (state.entries > state.limits.maxContainerEntries) {
      return errorResult(
        'LIMIT_EXCEEDED',
        'JUMBF box count exceeds maxContainerEntries.'
      );
    }
    const payload = bytes.subarray(payloadStart, boxEnd);
    const box: JumbfBox = {
      type,
      offset: cursor,
      length,
      headerLength,
      payload,
    };
    if (type === 'jumd') {
      const description = parseDescription(payload);
      if (!description.ok) {
        return description;
      }
      box.description = description.value;
      box.payload = undefined;
    } else if (type === 'jumb') {
      const children = parseBoxes(
        bytes,
        payloadStart,
        boxEnd,
        depth + 1,
        state
      );
      if (!children.ok) {
        return children;
      }
      box.children = children.value;
      box.payload = undefined;
    }
    boxes.push(box);
    cursor = boxEnd;
  }
  return ok(boxes);
}

export function parseJumbf(
  bytes: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<Array<JumbfBox>> {
  if (bytes.byteLength > limits.maxInputBytes) {
    return errorResult('LIMIT_EXCEEDED', 'JUMBF input exceeds maxInputBytes.');
  }
  return parseBoxes(bytes, 0, bytes.byteLength, 0, {limits, entries: 0});
}

export function findJumbfDescription(
  box: JumbfBox
): JumbfDescription | undefined {
  const description = box.children?.find((child) => child.type === 'jumd');
  return description?.description;
}

export interface CoseHeader {
  raw: DecodedCbor;
  algorithm?: number | string;
  critical?: Array<number>;
  contentType?: number | string;
  keyId?: Uint8Array;
  iv?: Uint8Array;
  partialIv?: Uint8Array;
  x5chain?: Array<Uint8Array>;
}

export interface CoseSignature {
  protectedHeader: CoseHeader;
  unprotectedHeader: CoseHeader;
  signature: Uint8Array;
}

export interface CoseSign1 {
  protectedHeader: CoseHeader;
  unprotectedHeader: CoseHeader;
  payload: Uint8Array | null;
  signature: Uint8Array;
}

export interface CoseSign {
  protectedHeader: CoseHeader;
  unprotectedHeader: CoseHeader;
  payload: Uint8Array | null;
  signatures: Array<CoseSignature>;
}

const COSE_ALGORITHM_NAMES: Readonly<Record<number, string>> = {
  [-7]: 'ES256',
  [-35]: 'ES384',
  [-36]: 'ES512',
  [-37]: 'PS256',
  [-38]: 'PS384',
  [-39]: 'PS512',
  [-257]: 'RS256',
  [-258]: 'RS384',
  [-259]: 'RS512',
  [-16]: 'SHA-256',
  [-17]: 'SHA-384',
  [-18]: 'SHA-512',
};

export function coseAlgorithmName(algorithm: number | string): string {
  return typeof algorithm === 'number'
    ? (COSE_ALGORITHM_NAMES[algorithm] ?? `cose-alg-${algorithm}`)
    : algorithm;
}

function mapGet(value: DecodedCbor, key: number): DecodedCbor {
  if (isDecodedMap(value)) {
    return value.get(key);
  }
  return undefined;
}

function headerFromCbor(value: DecodedCbor): Result<CoseHeader> {
  if (!isDecodedMap(value)) {
    return errorResult('COSE_INVALID', 'COSE header is not a CBOR map.');
  }
  let x5chain: Array<Uint8Array> | undefined;
  const chainValue = mapGet(value, 33);
  if (isUint8Array(chainValue)) {
    x5chain = [chainValue];
  } else if (Array.isArray(chainValue) && chainValue.every(isUint8Array)) {
    x5chain = chainValue.map((certificate) => certificate.slice());
  }
  const algorithmValue = mapGet(value, 1);
  const contentTypeValue = mapGet(value, 3);
  const criticalValue = mapGet(value, 2);
  const keyIdValue = mapGet(value, 4);
  const ivValue = mapGet(value, 5);
  const partialIvValue = mapGet(value, 6);
  return ok({
    raw: value,
    ...(typeof algorithmValue === 'number' || typeof algorithmValue === 'string'
      ? {algorithm: algorithmValue}
      : null),
    ...(typeof contentTypeValue === 'number' ||
    typeof contentTypeValue === 'string'
      ? {contentType: contentTypeValue}
      : null),
    ...(Array.isArray(criticalValue) &&
    criticalValue.every((item) => typeof item === 'number')
      ? {critical: criticalValue}
      : null),
    ...(isUint8Array(keyIdValue) ? {keyId: keyIdValue.slice()} : null),
    ...(isUint8Array(ivValue) ? {iv: ivValue.slice()} : null),
    ...(isUint8Array(partialIvValue)
      ? {partialIv: partialIvValue.slice()}
      : null),
    ...(x5chain === undefined ? null : {x5chain}),
  });
}

function parseProtectedHeader(bytes: DecodedCbor): Result<CoseHeader> {
  if (!isUint8Array(bytes)) {
    return errorResult(
      'COSE_INVALID',
      'COSE protected header must be a byte string.'
    );
  }
  if (bytes.byteLength === 0) {
    return ok({raw: new Map()});
  }
  const decoded = decodeCbor(bytes);
  if (!decoded.ok) {
    return errorResult(
      'COSE_INVALID',
      `COSE protected header does not decode: ${decoded.error.message}`
    );
  }
  return headerFromCbor(decoded.value);
}

function asBytes(value: DecodedCbor, field: string): Result<Uint8Array> {
  return isUint8Array(value)
    ? ok(value.slice())
    : errorResult('COSE_INVALID', `COSE ${field} must be a byte string.`);
}

export function parseCoseSign1(
  bytes: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<CoseSign1> {
  const decoded = decodeCbor(bytes, limits);
  if (!decoded.ok) {
    return errorResult('COSE_INVALID', decoded.error.message);
  }
  if (!Array.isArray(decoded.value) || decoded.value.length !== 4) {
    return errorResult(
      'COSE_INVALID',
      'COSE_Sign1 must be a four-element CBOR array.'
    );
  }
  const protectedHeader = parseProtectedHeader(decoded.value[0]);
  if (!protectedHeader.ok) {
    return protectedHeader;
  }
  const unprotectedHeader = headerFromCbor(decoded.value[1]);
  if (!unprotectedHeader.ok) {
    return unprotectedHeader;
  }
  const payloadValue = decoded.value[2];
  const signature = asBytes(decoded.value[3], 'signature');
  if (!signature.ok) {
    return signature;
  }
  let payload: Uint8Array | null = null;
  if (payloadValue !== null) {
    const parsedPayload = asBytes(payloadValue, 'payload');
    if (!parsedPayload.ok) {
      return parsedPayload;
    }
    payload = parsedPayload.value;
  }
  return ok({
    protectedHeader: protectedHeader.value,
    unprotectedHeader: unprotectedHeader.value,
    payload,
    signature: signature.value,
  });
}

export function parseCoseSign(
  bytes: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<CoseSign> {
  const decoded = decodeCbor(bytes, limits);
  if (!decoded.ok) {
    return errorResult('COSE_INVALID', decoded.error.message);
  }
  if (!Array.isArray(decoded.value) || decoded.value.length !== 4) {
    return errorResult(
      'COSE_INVALID',
      'COSE_Sign must be a four-element CBOR array.'
    );
  }
  const protectedHeader = parseProtectedHeader(decoded.value[0]);
  if (!protectedHeader.ok) {
    return protectedHeader;
  }
  const unprotectedHeader = headerFromCbor(decoded.value[1]);
  if (!unprotectedHeader.ok) {
    return unprotectedHeader;
  }
  const payloadValue = decoded.value[2];
  let payload: Uint8Array | null = null;
  if (payloadValue !== null) {
    const parsedPayload = asBytes(payloadValue, 'payload');
    if (!parsedPayload.ok) {
      return parsedPayload;
    }
    payload = parsedPayload.value;
  }
  if (!Array.isArray(decoded.value[3])) {
    return errorResult(
      'COSE_INVALID',
      'COSE_Sign signatures must be an array.'
    );
  }
  const signatures: Array<CoseSignature> = [];
  for (const item of decoded.value[3]) {
    if (!Array.isArray(item) || item.length !== 3) {
      return errorResult(
        'COSE_INVALID',
        'COSE signature structure must have three elements.'
      );
    }
    const signatureProtected = parseProtectedHeader(item[0]);
    if (!signatureProtected.ok) {
      return signatureProtected;
    }
    const signatureUnprotected = headerFromCbor(item[1]);
    if (!signatureUnprotected.ok) {
      return signatureUnprotected;
    }
    const signature = asBytes(item[2], 'signature');
    if (!signature.ok) {
      return signature;
    }
    signatures.push({
      protectedHeader: signatureProtected.value,
      unprotectedHeader: signatureUnprotected.value,
      signature: signature.value,
    });
  }
  return ok({
    protectedHeader: protectedHeader.value,
    unprotectedHeader: unprotectedHeader.value,
    payload,
    signatures,
  });
}

export function coseCertificates(
  sign1: CoseSign1 | CoseSign | CoseSignature
): Array<Uint8Array> {
  return (
    sign1.protectedHeader.x5chain ??
    sign1.unprotectedHeader.x5chain ??
    []
  ).map((certificate) => certificate.slice());
}
