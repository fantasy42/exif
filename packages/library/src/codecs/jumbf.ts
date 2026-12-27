import type {LimitBudget} from '../core/limits.ts';
import type {Limits, Result} from '../core/model.ts';
export type {DecodedCbor, DecodedCborSimple, DecodedCborTag} from './cbor.ts';
import type {DecodedCbor, DecodedCborTag} from './cbor.ts';

import {isUint8Array} from '../core/bytes.ts';
import {DEFAULT_LIMITS, createBudget} from '../core/limits.ts';
import {errorResult, ok} from '../core/result.ts';
import {decodeCborWithBudget} from './cbor.ts';
export {decodeCbor} from './cbor.ts';

function isDecodedMap(value: unknown): value is Map<DecodedCbor, DecodedCbor> {
  return Object.prototype.toString.call(value) === '[object Map]';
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
  ['6332756d-0011-0010-8000-00aa00389b71', 'c2um'],
  ['6332636d-0011-0010-8000-00aa00389b71', 'c2cm'],
  ['63326d64-0011-0010-8000-00aa00389b71', 'c2md'],
  ['6332636c-0011-0010-8000-00aa00389b71', 'c2cl'],
  ['63326373-0011-0010-8000-00aa00389b71', 'c2cs'],
  ['63326173-0011-0010-8000-00aa00389b71', 'c2as'],
]);

function isCborTag(value: DecodedCbor): value is DecodedCborTag {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'kind' in value &&
    value.kind === 'tag'
  );
}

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
  if ((toggles & 0x02) !== 0) {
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
  if ((toggles & 0x04) !== 0) {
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
  if ((toggles & 0x08) !== 0) {
    if (cursor + 32 > payload.byteLength) {
      return errorResult(
        'JUMBF_INVALID',
        'JUMBF signature field is truncated.'
      );
    }
    signature = payload.slice(cursor, cursor + 32);
  }
  // Private extension data remains part of the opaque payload.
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
  [-65_535]: 'RS1',
  [-65_534]: 'A128CTR',
  [-65_533]: 'A192CTR',
  [-65_532]: 'A256CTR',
  [-65_531]: 'A128CBC',
  [-65_530]: 'A192CBC',
  [-65_529]: 'A256CBC',
  [-268]: 'ESB512',
  [-267]: 'ESB384',
  [-266]: 'ESB320',
  [-265]: 'ESB256',
  [-264]: 'KT256',
  [-263]: 'KT128',
  [-262]: 'TurboSHAKE256',
  [-261]: 'TurboSHAKE128',
  [-260]: 'WalnutDSA',
  [-259]: 'RS512',
  [-258]: 'RS384',
  [-257]: 'RS256',
  [-53]: 'Ed448',
  [-52]: 'ESP512',
  [-51]: 'ESP384',
  [-50]: 'ML-DSA-87',
  [-49]: 'ML-DSA-65',
  [-48]: 'ML-DSA-44',
  [-47]: 'ES256K',
  [-46]: 'HSS-LMS',
  [-45]: 'SHAKE256',
  [-44]: 'SHA-512',
  [-43]: 'SHA-384',
  [-42]: 'RSAES-OAEP w/ SHA-512',
  [-41]: 'RSAES-OAEP w/ SHA-256',
  [-40]: 'RSAES-OAEP w/ RFC 8017 default parameters',
  [-39]: 'PS512',
  [-38]: 'PS384',
  [-37]: 'PS256',
  [-36]: 'ES512',
  [-35]: 'ES384',
  [-34]: 'ECDH-SS + A256KW',
  [-33]: 'ECDH-SS + A192KW',
  [-32]: 'ECDH-SS + A128KW',
  [-31]: 'ECDH-ES + A256KW',
  [-30]: 'ECDH-ES + A192KW',
  [-29]: 'ECDH-ES + A128KW',
  [-28]: 'ECDH-SS + HKDF-512',
  [-27]: 'ECDH-SS + HKDF-256',
  [-26]: 'ECDH-ES + HKDF-512',
  [-25]: 'ECDH-ES + HKDF-256',
  [-19]: 'Ed25519',
  [-18]: 'SHAKE128',
  [-17]: 'SHA-512/256',
  [-16]: 'SHA-256',
  [-15]: 'SHA-256/64',
  [-14]: 'SHA-1',
  [-13]: 'direct+HKDF-AES-256',
  [-12]: 'direct+HKDF-AES-128',
  [-11]: 'direct+HKDF-SHA-512',
  [-10]: 'direct+HKDF-SHA-256',
  [-9]: 'ESP256',
  [-8]: 'EdDSA',
  [-7]: 'ES256',
  [-6]: 'direct',
  [-5]: 'A256KW',
  [-4]: 'A192KW',
  [-3]: 'A128KW',
  [1]: 'A128GCM',
  [2]: 'A192GCM',
  [3]: 'A256GCM',
  [4]: 'HMAC 256/64',
  [5]: 'HMAC 256/256',
  [6]: 'HMAC 384/384',
  [7]: 'HMAC 512/512',
  [10]: 'AES-CCM-16-64-128',
  [11]: 'AES-CCM-16-64-256',
  [12]: 'AES-CCM-64-64-128',
  [13]: 'AES-CCM-64-64-256',
  [14]: 'AES-MAC 128/64',
  [15]: 'AES-MAC 256/64',
  [24]: 'ChaCha20/Poly1305',
  [25]: 'AES-MAC 128/128',
  [26]: 'AES-MAC 256/128',
  [30]: 'AES-CCM-16-128-128',
  [31]: 'AES-CCM-16-128-256',
  [32]: 'AES-CCM-64-128-128',
  [33]: 'AES-CCM-64-128-256',
  [34]: 'IV-GENERATION',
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

function parseProtectedHeader(
  bytes: DecodedCbor,
  limits: Limits,
  budget: LimitBudget
): Result<CoseHeader> {
  if (!isUint8Array(bytes)) {
    return errorResult(
      'COSE_INVALID',
      'COSE protected header must be a byte string.'
    );
  }
  if (bytes.byteLength === 0) {
    return ok({raw: new Map()});
  }
  const decoded = decodeCborWithBudget(bytes, limits, budget);
  if (!decoded.ok) {
    if (decoded.error.code === 'LIMIT_EXCEEDED') {
      return decoded;
    }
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
  limits: Limits = DEFAULT_LIMITS,
  suppliedBudget?: LimitBudget
): Result<CoseSign1> {
  const budget = suppliedBudget ?? createBudget(limits);
  const decoded = decodeCborWithBudget(bytes, limits, budget);
  if (!decoded.ok) {
    return decoded.error.code === 'LIMIT_EXCEEDED'
      ? decoded
      : errorResult('COSE_INVALID', decoded.error.message);
  }
  const value = isCborTag(decoded.value)
    ? decoded.value.tag === 18n
      ? decoded.value.content
      : undefined
    : decoded.value;
  if (!Array.isArray(value) || value.length !== 4) {
    return errorResult(
      'COSE_INVALID',
      'COSE_Sign1 must be a four-element CBOR array.'
    );
  }
  const protectedHeader = parseProtectedHeader(value[0], limits, budget);
  if (!protectedHeader.ok) {
    return protectedHeader;
  }
  const unprotectedHeader = headerFromCbor(value[1]);
  if (!unprotectedHeader.ok) {
    return unprotectedHeader;
  }
  const payloadValue = value[2];
  const signature = asBytes(value[3], 'signature');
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
  limits: Limits = DEFAULT_LIMITS,
  suppliedBudget?: LimitBudget
): Result<CoseSign> {
  const budget = suppliedBudget ?? createBudget(limits);
  const decoded = decodeCborWithBudget(bytes, limits, budget);
  if (!decoded.ok) {
    return decoded.error.code === 'LIMIT_EXCEEDED'
      ? decoded
      : errorResult('COSE_INVALID', decoded.error.message);
  }
  if (!Array.isArray(decoded.value) || decoded.value.length !== 4) {
    return errorResult(
      'COSE_INVALID',
      'COSE_Sign must be a four-element CBOR array.'
    );
  }
  const protectedHeader = parseProtectedHeader(
    decoded.value[0],
    limits,
    budget
  );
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
    const signatureProtected = parseProtectedHeader(item[0], limits, budget);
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
