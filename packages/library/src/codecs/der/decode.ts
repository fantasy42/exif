import type {Limits, Result} from '../../core/contracts/model.ts';

import {errorResult, ok} from '../../core/contracts/result.ts';
import {DEFAULT_LIMITS} from '../../core/primitives/limits.ts';
import {
  decodeAscii,
  decodeLatin1,
  decodeUtf16,
  decodeUtf8,
} from '../../core/values/index.ts';

export type DerTagClass = 'universal' | 'application' | 'context' | 'private';

export interface DerNode {
  tagClass: DerTagClass;
  constructed: boolean;
  tagNumber: number;
  start: number;
  headerLength: number;
  contentStart: number;
  contentEnd: number;
  end: number;
  children: Array<DerNode>;
  bytes: Uint8Array;
}

const TAG_CLASSES: ReadonlyArray<DerTagClass> = [
  'universal',
  'application',
  'context',
  'private',
];

// X.690 universal types whose DER encoding is always constructed.
function isConstructedUniversalType(tagNumber: number): boolean {
  return (
    tagNumber === 8 ||
    tagNumber === 11 ||
    tagNumber === 16 ||
    tagNumber === 17 ||
    tagNumber === 29
  );
}

export const UNIVERSAL_SEQUENCE = 16;
export const UNIVERSAL_SET = 17;
export const UNIVERSAL_INTEGER = 2;
export const UNIVERSAL_OBJECT_IDENTIFIER = 6;
export const UNIVERSAL_OCTET_STRING = 4;

function readIdentifier(
  bytes: Uint8Array,
  start: number,
  end: number
): Result<{
  tagClass: DerTagClass;
  constructed: boolean;
  tagNumber: number;
  next: number;
}> {
  if (start >= end) {
    return errorResult('DER_INVALID', 'DER identifier is truncated.');
  }
  const first = bytes[start]!;
  const tagClass = TAG_CLASSES[first >>> 6]!;
  const constructed = (first & 0x20) !== 0;
  let tagNumber = first & 0x1f;
  let cursor = start + 1;
  if (tagNumber === 0x1f) {
    tagNumber = 0;
    let count = 0;
    let isFirstHighByte = true;
    while (true) {
      if (cursor >= end || count > 5) {
        return errorResult(
          'DER_INVALID',
          'DER high-tag-number identifier is malformed.'
        );
      }
      const byte = bytes[cursor]!;
      cursor += 1;
      count += 1;
      if (isFirstHighByte && byte === 0x80) {
        return errorResult(
          'DER_INVALID',
          'DER high-tag-number identifier is not minimally encoded.'
        );
      }
      isFirstHighByte = false;
      tagNumber = tagNumber * 128 + (byte & 0x7f);
      if (!Number.isSafeInteger(tagNumber)) {
        return errorResult(
          'DER_INVALID',
          'DER tag number overflows a safe integer.'
        );
      }
      if ((byte & 0x80) === 0) {
        break;
      }
    }
    if (tagNumber < 0x1f) {
      return errorResult(
        'DER_INVALID',
        'DER high-tag-number identifier encodes a tag below 31.'
      );
    }
  }
  return ok({tagClass, constructed, tagNumber, next: cursor});
}

function readLength(
  bytes: Uint8Array,
  start: number,
  end: number
): Result<{length: number; next: number}> {
  if (start >= end) {
    return errorResult('DER_INVALID', 'DER length is truncated.');
  }
  const first = bytes[start]!;
  if (first < 0x80) {
    return ok({length: first, next: start + 1});
  }
  const octets = first & 0x7f;
  if (octets === 0 || octets > 4 || start + 1 + octets > end) {
    return errorResult(
      'DER_INVALID',
      'DER long-form length is malformed or indefinite.'
    );
  }
  if (bytes[start + 1] === 0) {
    return errorResult(
      'DER_INVALID',
      'DER long-form length is not minimally encoded.'
    );
  }
  let length = 0;
  for (let index = 0; index < octets; index += 1) {
    length = length * 256 + bytes[start + 1 + index]!;
    if (!Number.isSafeInteger(length)) {
      return errorResult('DER_INVALID', 'DER length overflows a safe integer.');
    }
  }
  if (length < 128) {
    return errorResult(
      'DER_INVALID',
      'DER long-form length is not minimally encoded.'
    );
  }
  return ok({length, next: start + 1 + octets});
}

interface DerParseState {
  limits: Limits;
  count: number;
}

function parseDerElement(
  bytes: Uint8Array,
  start: number,
  end: number,
  depth: number,
  state: DerParseState
): Result<DerNode> {
  if (depth > state.limits.maxTreeDepth) {
    return errorResult('LIMIT_EXCEEDED', 'DER nesting exceeds maxTreeDepth.');
  }
  state.count += 1;
  if (state.count > state.limits.maxContainerEntries) {
    return errorResult(
      'LIMIT_EXCEEDED',
      'DER node count exceeds maxContainerEntries.'
    );
  }
  const identifier = readIdentifier(bytes, start, end);
  if (!identifier.ok) {
    return identifier;
  }
  if (
    identifier.value.tagClass === 'universal' &&
    identifier.value.constructed !==
      isConstructedUniversalType(identifier.value.tagNumber)
  ) {
    return errorResult(
      'DER_INVALID',
      'DER universal type has a mismatched constructed bit.'
    );
  }
  const length = readLength(bytes, identifier.value.next, end);
  if (!length.ok) {
    return length;
  }
  const contentStart = length.value.next;
  const contentEnd = contentStart + length.value.length;
  if (contentEnd > end) {
    return errorResult(
      'DER_INVALID',
      'DER element content exceeds its parent bounds.'
    );
  }
  const node: DerNode = {
    tagClass: identifier.value.tagClass,
    constructed: identifier.value.constructed,
    tagNumber: identifier.value.tagNumber,
    start,
    headerLength: contentStart - start,
    contentStart,
    contentEnd,
    end: contentEnd,
    children: [],
    bytes: bytes.subarray(start, contentEnd),
  };
  if (node.constructed) {
    let cursor = contentStart;
    while (cursor < contentEnd) {
      const child = parseDerElement(
        bytes,
        cursor,
        contentEnd,
        depth + 1,
        state
      );
      if (!child.ok) {
        return child;
      }
      node.children.push(child.value);
      cursor = child.value.end;
    }
    if (cursor !== contentEnd) {
      return errorResult(
        'DER_INVALID',
        'DER constructed children do not cover the content.'
      );
    }
  }
  return ok(node);
}

export function parseDer(
  bytes: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<Array<DerNode>> {
  if (bytes.byteLength > limits.maxInputBytes) {
    return errorResult('LIMIT_EXCEEDED', 'DER input exceeds maxInputBytes.');
  }
  const nodes: Array<DerNode> = [];
  const state: DerParseState = {limits, count: 0};
  let cursor = 0;
  while (cursor < bytes.byteLength) {
    const parsed = parseDerElement(bytes, cursor, bytes.byteLength, 0, state);
    if (!parsed.ok) {
      return parsed;
    }
    nodes.push(parsed.value);
    cursor = parsed.value.end;
  }
  return ok(nodes);
}

export function decodeDerOid(node: DerNode): Result<string> {
  if (
    node.tagClass !== 'universal' ||
    node.tagNumber !== UNIVERSAL_OBJECT_IDENTIFIER ||
    node.constructed
  ) {
    return errorResult('DER_INVALID', 'DER node is not an OBJECT IDENTIFIER.');
  }
  const bytes = node.bytes.subarray(node.headerLength);
  if (bytes.byteLength === 0) {
    return errorResult('DER_INVALID', 'OBJECT IDENTIFIER is empty.');
  }
  const values: Array<number> = [];
  let current = 0;
  let inArc = false;
  for (const byte of bytes) {
    if (!inArc && byte === 0x80) {
      return errorResult(
        'DER_INVALID',
        'OBJECT IDENTIFIER subidentifier is not minimally encoded.'
      );
    }
    current = current * 128 + (byte & 0x7f);
    if (!Number.isSafeInteger(current)) {
      return errorResult(
        'DER_INVALID',
        'OBJECT IDENTIFIER arc overflows a safe integer.'
      );
    }
    inArc = true;
    if ((byte & 0x80) === 0) {
      values.push(current);
      current = 0;
      inArc = false;
    }
  }
  if (inArc) {
    return errorResult(
      'DER_INVALID',
      'OBJECT IDENTIFIER ends in a continued arc.'
    );
  }
  const firstValue = values[0]!;
  const firstArc = firstValue < 40 ? 0 : firstValue < 80 ? 1 : 2;
  const secondArc = firstValue - firstArc * 40;
  const arcs: Array<string> = [
    String(firstArc),
    String(secondArc),
    ...values.slice(1).map(String),
  ];
  return ok(arcs.join('.'));
}

const OID_NAMES: Readonly<Record<string, string>> = {
  '1.2.840.113549.1.1.1': 'rsaEncryption',
  '1.2.840.113549.1.1.5': 'sha1WithRSAEncryption',
  '1.2.840.113549.1.1.10': 'RSASSA-PSS',
  '1.2.840.113549.1.1.11': 'sha256WithRSAEncryption',
  '1.2.840.113549.1.1.12': 'sha384WithRSAEncryption',
  '1.2.840.113549.1.1.13': 'sha512WithRSAEncryption',
  '1.2.840.10045.2.1': 'id-ecPublicKey',
  '1.2.840.10045.4.3.2': 'ecdsa-with-SHA256',
  '1.2.840.10045.4.3.3': 'ecdsa-with-SHA384',
  '1.2.840.10045.4.3.4': 'ecdsa-with-SHA512',
  '1.3.101.112': 'Ed25519',
  '1.3.101.113': 'Ed448',
  '2.5.4.3': 'CN',
  '2.5.4.5': 'serialNumber',
  '2.5.4.6': 'C',
  '2.5.4.7': 'L',
  '2.5.4.8': 'ST',
  '2.5.4.10': 'O',
  '2.5.4.11': 'OU',
  '2.5.4.12': 'title',
  '2.5.4.42': 'givenName',
  '2.5.4.43': 'initials',
  '1.2.840.113549.1.9.1': 'emailAddress',
};

export function derOidName(oid: string): string {
  return OID_NAMES[oid] ?? oid;
}

function decodeDirectoryString(node: DerNode): Result<string> {
  if (node.tagClass !== 'universal' || node.constructed) {
    return errorResult(
      'DER_INVALID',
      'Directory string is not a primitive universal string.'
    );
  }
  const content = node.bytes.subarray(node.headerLength);
  switch (node.tagNumber) {
    case 12:
      return decodeUtf8(content);
    case 18:
    case 19:
    case 22:
    case 26:
      return decodeAscii(content);
    case 20:
      return ok(decodeLatin1(content));
    case 30:
      return decodeUtf16(content, false);
    case 28: {
      if (content.byteLength % 4 !== 0) {
        return errorResult(
          'DER_INVALID',
          'UniversalString length is not a multiple of four.'
        );
      }
      let text = '';
      const view = new DataView(
        content.buffer,
        content.byteOffset,
        content.byteLength
      );
      for (let index = 0; index < content.byteLength; index += 4) {
        const codePoint = view.getUint32(index, false);
        if (codePoint > 0x10_ff_ff) {
          return errorResult(
            'DER_INVALID',
            'UniversalString code point is out of range.'
          );
        }
        text += String.fromCodePoint(codePoint);
      }
      return ok(text);
    }
    default:
      return errorResult(
        'DER_INVALID',
        `DER string tag ${node.tagNumber} is not a supported directory string.`
      );
  }
}

export function formatDerName(node: DerNode): Result<string> {
  if (
    node.tagClass !== 'universal' ||
    node.tagNumber !== UNIVERSAL_SEQUENCE ||
    !node.constructed
  ) {
    return errorResult('DER_INVALID', 'X.509 Name is not a SEQUENCE.');
  }
  const parts: Array<string> = [];
  for (const rdn of node.children) {
    if (
      rdn.tagClass !== 'universal' ||
      rdn.tagNumber !== UNIVERSAL_SET ||
      !rdn.constructed
    ) {
      return errorResult('DER_INVALID', 'X.509 RDN is not a SET.');
    }
    for (const attribute of rdn.children) {
      if (
        attribute.tagClass !== 'universal' ||
        attribute.tagNumber !== UNIVERSAL_SEQUENCE ||
        attribute.children.length !== 2
      ) {
        return errorResult(
          'DER_INVALID',
          'X.509 name attribute is not a two-element SEQUENCE.'
        );
      }
      const oid = decodeDerOid(attribute.children[0]!);
      if (!oid.ok) {
        return oid;
      }
      const value = decodeDirectoryString(attribute.children[1]!);
      if (!value.ok) {
        return value;
      }
      parts.push(`${derOidName(oid.value)}=${value.value}`);
    }
  }
  return ok(parts.join(', '));
}
