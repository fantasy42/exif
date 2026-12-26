import {DEFAULT_LIMITS} from '../core/limits.ts';
import {errorResult, ok} from '../core/result.ts';
import type {
  CertificateInfo,
  Diagnostic,
  Limits,
  Result,
  TemporalValue,
} from '../core/model.ts';
import {
  decodeAscii,
  decodeLatin1,
  decodeUtf16,
  decodeUtf8,
} from '../core/values.ts';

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

const UNIVERSAL_SEQUENCE = 16;
const UNIVERSAL_SET = 17;
const UNIVERSAL_INTEGER = 2;
const UNIVERSAL_OBJECT_IDENTIFIER = 6;
const UNIVERSAL_OCTET_STRING = 4;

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
  const first = bytes[0]!;
  const firstArc = first < 40 ? 0 : first < 80 ? 1 : 2;
  const secondArc = first - firstArc * 40;
  const arcs: Array<string> = [String(firstArc), String(secondArc)];
  let current = 0;
  let inArc = false;
  for (let index = 1; index < bytes.byteLength; index += 1) {
    const byte = bytes[index]!;
    current = current * 128 + (byte & 0x7f);
    if (!Number.isSafeInteger(current)) {
      return errorResult(
        'DER_INVALID',
        'OBJECT IDENTIFIER arc overflows a safe integer.'
      );
    }
    inArc = true;
    if ((byte & 0x80) === 0) {
      arcs.push(String(current));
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

function decodeOidNode(node: DerNode): Result<string> {
  return decodeDerOid(node);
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
      const oid = decodeOidNode(attribute.children[0]!);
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

function parseUtcTime(text: string): Result<TemporalValue> {
  const match =
    /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?(Z|[+-]\d{4})$/.exec(text);
  if (!match) {
    return errorResult('DER_TIME_INVALID', 'UTCTime is malformed.');
  }
  const yearPart = Number(match[1]);
  const year = yearPart >= 50 ? 1900 + yearPart : 2000 + yearPart;
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const offsetText = match[7]!;
  let offset = 0;
  const zone: TemporalValue['zone'] = 'stated';
  if (offsetText !== 'Z') {
    const sign = offsetText[0] === '-' ? -1 : 1;
    offset =
      sign *
      (Number(offsetText.slice(1, 3)) * 60 + Number(offsetText.slice(3, 5)));
  }
  return ok({
    kind: 'temporal',
    includesDate: true,
    includesTime: true,
    year,
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second,
    zone,
    utcOffsetMinutes: offset,
    precision: 'second',
  });
}

function parseGeneralizedTime(text: string): Result<TemporalValue> {
  const match =
    /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?(?:\.(\d+))?(Z|[+-]\d{4})?$/.exec(
      text
    );
  if (!match) {
    return errorResult('DER_TIME_INVALID', 'GeneralizedTime is malformed.');
  }
  const fractional = match[7];
  const offsetText = match[8];
  let zone: TemporalValue['zone'] = 'floating';
  let utcOffsetMinutes: number | null = null;
  if (offsetText !== undefined) {
    zone = 'stated';
    if (offsetText === 'Z') {
      utcOffsetMinutes = 0;
    } else {
      const sign = offsetText[0] === '-' ? -1 : 1;
      utcOffsetMinutes =
        sign *
        (Number(offsetText.slice(1, 3)) * 60 + Number(offsetText.slice(3, 5)));
    }
  }
  return ok({
    kind: 'temporal',
    includesDate: true,
    includesTime: true,
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    ...(match[6] === undefined ? null : {second: Number(match[6])}),
    ...(fractional === undefined ? null : {fractionalSecond: fractional}),
    zone,
    utcOffsetMinutes,
    precision: fractional ? 'subsecond' : 'second',
  });
}

function parseDerTime(node: DerNode): Result<TemporalValue> {
  if (
    node.tagClass !== 'universal' ||
    node.constructed ||
    (node.tagNumber !== 23 && node.tagNumber !== 24)
  ) {
    return errorResult(
      'DER_TIME_INVALID',
      'X.509 Time is neither UTCTime nor GeneralizedTime.'
    );
  }
  const decoded = decodeAscii(node.bytes.subarray(node.headerLength));
  if (!decoded.ok) {
    return decoded;
  }
  return node.tagNumber === 23
    ? parseUtcTime(decoded.value)
    : parseGeneralizedTime(decoded.value);
}

function parseAlgorithm(node: DerNode): Result<string> {
  if (
    node.tagClass !== 'universal' ||
    node.tagNumber !== UNIVERSAL_SEQUENCE ||
    node.children.length < 1
  ) {
    return errorResult('DER_INVALID', 'AlgorithmIdentifier is not a SEQUENCE.');
  }
  const oid = decodeOidNode(node.children[0]!);
  return oid.ok ? ok(derOidName(oid.value)) : oid;
}

function parseSan(node: DerNode): Result<Array<string>> {
  const names: Array<string> = [];
  if (
    node.tagClass !== 'universal' ||
    node.tagNumber !== UNIVERSAL_SEQUENCE ||
    !node.constructed
  ) {
    return errorResult('DER_INVALID', 'SubjectAltName is not a SEQUENCE.');
  }
  for (const name of node.children) {
    if (name.tagClass !== 'context') {
      continue;
    }
    switch (name.tagNumber) {
      case 1:
      case 2:
      case 6: {
        const value = decodeAscii(name.bytes.subarray(name.headerLength));
        if (!value.ok) {
          return value;
        }
        names.push(value.value);
        break;
      }
      case 7: {
        const address = name.bytes.subarray(name.headerLength);
        if (address.byteLength === 4) {
          names.push(Array.from(address).join('.'));
        } else if (address.byteLength === 16) {
          const groups: Array<string> = [];
          for (let index = 0; index < 16; index += 2) {
            groups.push(
              ((address[index]! << 8) | address[index + 1]!).toString(16)
            );
          }
          names.push(groups.join(':'));
        } else {
          names.push(
            Array.from(address, (byte) =>
              byte.toString(16).padStart(2, '0')
            ).join(':')
          );
        }
        break;
      }
      case 8: {
        const oid = decodeDerOid({
          ...name,
          tagNumber: UNIVERSAL_OBJECT_IDENTIFIER,
          tagClass: 'universal',
          constructed: false,
        });
        if (oid.ok) {
          names.push(oid.value);
        }
        break;
      }
      default:
        break;
    }
  }
  return ok(names);
}

function parseExtensions(
  explicit: DerNode
): Result<Array<{oid: string; critical: boolean; value: DerNode}>> {
  if (
    explicit.tagClass !== 'context' ||
    explicit.tagNumber !== 3 ||
    explicit.children.length !== 1
  ) {
    return errorResult(
      'DER_INVALID',
      'Certificate extensions wrapper is malformed.'
    );
  }
  const sequence = explicit.children[0]!;
  if (
    sequence.tagNumber !== UNIVERSAL_SEQUENCE ||
    sequence.tagClass !== 'universal'
  ) {
    return errorResult(
      'DER_INVALID',
      'Certificate extensions are not a SEQUENCE.'
    );
  }
  const extensions: Array<{oid: string; critical: boolean; value: DerNode}> =
    [];
  for (const extension of sequence.children) {
    if (extension.children.length < 2) {
      return errorResult(
        'DER_INVALID',
        'An X.509 extension has too few fields.'
      );
    }
    const oidNode = extension.children[0]!;
    const oid = decodeOidNode(oidNode);
    if (!oid.ok) {
      return oid;
    }
    let cursor = 1;
    let critical = false;
    if (extension.children[cursor]?.tagNumber === 1) {
      const booleanContent = extension.children[cursor]!.bytes.subarray(
        extension.children[cursor]!.headerLength
      );
      critical = booleanContent.some((byte) => byte !== 0);
      cursor += 1;
    }
    const valueNode = extension.children[cursor];
    if (!valueNode || valueNode.tagNumber !== UNIVERSAL_OCTET_STRING) {
      return errorResult(
        'DER_INVALID',
        'X.509 extension value is not an OCTET STRING.'
      );
    }
    const inner = parseDer(valueNode.bytes.subarray(valueNode.headerLength));
    if (!inner.ok || inner.value.length !== 1) {
      return errorResult(
        'DER_INVALID',
        'X.509 extension OCTET STRING does not contain one DER value.'
      );
    }
    extensions.push({oid: oid.value, critical, value: inner.value[0]!});
  }
  return ok(extensions);
}

function integerHex(node: DerNode): Result<string> {
  if (
    node.tagClass !== 'universal' ||
    node.tagNumber !== UNIVERSAL_INTEGER ||
    node.constructed
  ) {
    return errorResult('DER_INVALID', 'DER node is not an INTEGER.');
  }
  const bytes = node.bytes.subarray(node.headerLength);
  let start = 0;
  while (start < bytes.byteLength - 1 && bytes[start] === 0) {
    start += 1;
  }
  return ok(
    Array.from(bytes.subarray(start), (byte) =>
      byte.toString(16).padStart(2, '0')
    ).join('')
  );
}

/**
 * Reads one X.509 certificate without building or validating a chain. The
 * serial number is lower-case hexadecimal of the DER integer content with
 * redundant leading 0x00 bytes removed; the DER remains authoritative.
 */
export function parseX509Certificate(
  bytes: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<CertificateInfo> {
  const parsed = parseDer(bytes, limits);
  if (!parsed.ok) {
    return parsed;
  }
  if (
    parsed.value.length !== 1 ||
    parsed.value[0]!.tagClass !== 'universal' ||
    parsed.value[0]!.tagNumber !== UNIVERSAL_SEQUENCE ||
    parsed.value[0]!.children.length < 3
  ) {
    return errorResult(
      'CERTIFICATE_INVALID',
      'X.509 Certificate is not a three-part SEQUENCE.'
    );
  }
  const certificate = parsed.value[0]!;
  const tbs = certificate.children[0]!;
  if (tbs.tagNumber !== UNIVERSAL_SEQUENCE || tbs.tagClass !== 'universal') {
    return errorResult(
      'CERTIFICATE_INVALID',
      'TBSCertificate is not a SEQUENCE.'
    );
  }
  const fields = tbs.children;
  let cursor = 0;
  if (fields[0]?.tagClass === 'context' && fields[0]?.tagNumber === 0) {
    cursor += 1;
  }
  const serialNode = fields[cursor];
  cursor += 1;
  const signatureAlgorithm = fields[cursor];
  cursor += 1;
  const issuerNode = fields[cursor];
  cursor += 1;
  const validityNode = fields[cursor];
  cursor += 1;
  const subjectNode = fields[cursor];
  cursor += 1;
  const spkiNode = fields[cursor];
  cursor += 1;
  const diagnostics: Array<Diagnostic> = [];
  let serialNumber: string | undefined;
  if (serialNode) {
    const serial = integerHex(serialNode);
    if (serial.ok) {
      serialNumber = serial.value;
    } else {
      diagnostics.push({
        code: serial.error.code,
        severity: 'warning',
        message: serial.error.message,
      });
    }
  }
  let issuer: string | undefined;
  if (issuerNode) {
    const parsedIssuer = formatDerName(issuerNode);
    if (parsedIssuer.ok) {
      issuer = parsedIssuer.value;
    } else {
      diagnostics.push({
        code: parsedIssuer.error.code,
        severity: 'warning',
        message: parsedIssuer.error.message,
      });
    }
  }
  let subject: string | undefined;
  if (subjectNode) {
    const parsedSubject = formatDerName(subjectNode);
    if (parsedSubject.ok) {
      subject = parsedSubject.value;
    } else {
      diagnostics.push({
        code: parsedSubject.error.code,
        severity: 'warning',
        message: parsedSubject.error.message,
      });
    }
  }
  let notBefore: TemporalValue | undefined;
  let notAfter: TemporalValue | undefined;
  if (validityNode && validityNode.children.length >= 2) {
    const before = parseDerTime(validityNode.children[0]!);
    if (before.ok) {
      notBefore = before.value;
    } else {
      diagnostics.push({
        code: before.error.code,
        severity: 'warning',
        message: before.error.message,
      });
    }
    const after = parseDerTime(validityNode.children[1]!);
    if (after.ok) {
      notAfter = after.value;
    } else {
      diagnostics.push({
        code: after.error.code,
        severity: 'warning',
        message: after.error.message,
      });
    }
  }
  let publicKeyAlgorithm: string | undefined;
  if (spkiNode && spkiNode.children.length >= 1) {
    const algorithm = parseAlgorithm(spkiNode.children[0]!);
    if (algorithm.ok) {
      publicKeyAlgorithm = algorithm.value;
    } else {
      diagnostics.push({
        code: algorithm.error.code,
        severity: 'warning',
        message: algorithm.error.message,
      });
    }
  }
  let subjectAltName: Array<string> | undefined;
  const extensionWrapper = fields
    .slice(cursor)
    .find((field) => field.tagClass === 'context' && field.tagNumber === 3);
  if (extensionWrapper) {
    const extensions = parseExtensions(extensionWrapper);
    if (extensions.ok) {
      const san = extensions.value.find(
        (extension) => extension.oid === '2.5.29.17'
      );
      if (san) {
        const names = parseSan(san.value);
        if (names.ok) {
          subjectAltName = names.value;
        } else {
          diagnostics.push({
            code: names.error.code,
            severity: 'warning',
            message: names.error.message,
          });
        }
      }
    } else {
      diagnostics.push({
        code: extensions.error.code,
        severity: 'warning',
        message: extensions.error.message,
      });
    }
  }
  // Read the outer signature algorithm as a fallback for the public key summary.
  if (!publicKeyAlgorithm && signatureAlgorithm) {
    const algorithm = parseAlgorithm(signatureAlgorithm);
    if (algorithm.ok) {
      publicKeyAlgorithm = algorithm.value;
    }
  }
  return ok({
    der: bytes.slice(),
    ...(serialNumber === undefined ? null : {serialNumber}),
    ...(issuer === undefined ? null : {issuer}),
    ...(subject === undefined ? null : {subject}),
    ...(notBefore === undefined ? null : {notBefore}),
    ...(notAfter === undefined ? null : {notAfter}),
    ...(subjectAltName === undefined ? null : {subjectAltName}),
    ...(publicKeyAlgorithm === undefined ? null : {publicKeyAlgorithm}),
    diagnostics,
  });
}
