import type {
  CertificateInfo,
  Diagnostic,
  Limits,
  Result,
  TemporalValue,
} from '../core/model.ts';
import type {DerNode} from './der.ts';

import {DEFAULT_LIMITS} from '../core/limits.ts';
import {errorResult, ok} from '../core/result.ts';
import {decodeAscii} from '../core/values.ts';

import {
  UNIVERSAL_INTEGER,
  UNIVERSAL_OBJECT_IDENTIFIER,
  UNIVERSAL_OCTET_STRING,
  UNIVERSAL_SEQUENCE,
  decodeDerOid,
  derOidName,
  formatDerName,
  parseDer,
} from './der.ts';

export type {DerNode, DerTagClass} from './der.ts';
export {decodeDerOid, derOidName, formatDerName, parseDer} from './der.ts';

function parseUtcOffset(text: string): number | null {
  const hours = Number(text.slice(1, 3));
  const minutes = Number(text.slice(3, 5));
  if (hours > 23 || minutes > 59) {
    return null;
  }
  return (text[0] === '-' ? -1 : 1) * (hours * 60 + minutes);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return isLeapYear ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function validateDateTime(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number | undefined
): string | null {
  if (month < 1 || month > 12) {
    return 'time month is out of range.';
  }
  if (day < 1 || day > daysInMonth(year, month)) {
    return 'time day is out of range.';
  }
  if (hour > 23) {
    return 'time hour is out of range.';
  }
  if (minute > 59) {
    return 'time minute is out of range.';
  }
  if (second !== undefined && second > 59) {
    return 'time second is out of range.';
  }
  return null;
}

function parseUtcTime(text: string): Result<TemporalValue> {
  const match =
    /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?(Z|[+-]\d{4})$/.exec(text);
  if (!match) {
    return errorResult('DER_TIME_INVALID', 'UTCTime is malformed.');
  }
  const yearPart = Number(match[1]);
  const year = yearPart >= 50 ? 1900 + yearPart : 2000 + yearPart;
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? undefined : Number(match[6]);
  const invalidTime = validateDateTime(year, month, day, hour, minute, second);
  if (invalidTime !== null) {
    return errorResult('DER_TIME_INVALID', `UTCTime ${invalidTime}`);
  }
  const offsetText = match[7]!;
  let offset = 0;
  if (offsetText !== 'Z') {
    const parsedOffset = parseUtcOffset(offsetText);
    if (parsedOffset === null) {
      return errorResult('DER_TIME_INVALID', 'UTCTime offset is out of range.');
    }
    offset = parsedOffset;
  }
  return ok({
    kind: 'temporal',
    includesDate: true,
    includesTime: true,
    year,
    month,
    day,
    hour,
    minute,
    ...(second === undefined ? null : {second}),
    zone: 'stated',
    utcOffsetMinutes: offset,
    precision: second === undefined ? 'minute' : 'second',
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
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? undefined : Number(match[6]);
  const fractional = match[7];
  if (fractional !== undefined && second === undefined) {
    return errorResult(
      'DER_TIME_INVALID',
      'GeneralizedTime fractional seconds require seconds.'
    );
  }
  const invalidTime = validateDateTime(year, month, day, hour, minute, second);
  if (invalidTime !== null) {
    return errorResult('DER_TIME_INVALID', `GeneralizedTime ${invalidTime}`);
  }
  const offsetText = match[8];
  let zone: TemporalValue['zone'] = 'floating';
  let utcOffsetMinutes: number | null = null;
  if (offsetText !== undefined) {
    zone = 'stated';
    if (offsetText === 'Z') {
      utcOffsetMinutes = 0;
    } else {
      const parsedOffset = parseUtcOffset(offsetText);
      if (parsedOffset === null) {
        return errorResult(
          'DER_TIME_INVALID',
          'GeneralizedTime offset is out of range.'
        );
      }
      utcOffsetMinutes = parsedOffset;
    }
  }
  return ok({
    kind: 'temporal',
    includesDate: true,
    includesTime: true,
    year,
    month,
    day,
    hour,
    minute,
    ...(second === undefined ? null : {second}),
    ...(fractional === undefined ? null : {fractionalSecond: fractional}),
    zone,
    utcOffsetMinutes,
    precision:
      fractional !== undefined
        ? 'subsecond'
        : second === undefined
          ? 'minute'
          : 'second',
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
    !node.constructed ||
    node.children.length < 1
  ) {
    return errorResult('DER_INVALID', 'AlgorithmIdentifier is not a SEQUENCE.');
  }
  const oid = decodeDerOid(node.children[0]!);
  return oid.ok ? ok(derOidName(oid.value)) : oid;
}

function isBitString(node: DerNode): boolean {
  if (
    node.tagClass !== 'universal' ||
    node.tagNumber !== 3 ||
    node.constructed
  ) {
    return false;
  }
  const content = node.bytes.subarray(node.headerLength);
  if (content.byteLength === 0) {
    return false;
  }
  const unusedBits = content[0]!;
  return unusedBits <= 7 && (content.byteLength > 1 || unusedBits === 0);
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
    sequence.tagClass !== 'universal' ||
    !sequence.constructed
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
    const oid = decodeDerOid(oidNode);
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
  if (bytes.byteLength === 0) {
    return errorResult('DER_INVALID', 'DER INTEGER has no content.');
  }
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
  const diagnostics: Array<Diagnostic> = [];
  const addErrorDiagnostic = (error: Diagnostic): void => {
    diagnostics.push({
      code: error.code,
      severity: 'warning',
      message: error.message,
    });
  };
  const addStructureDiagnostic = (message: string): void => {
    diagnostics.push({
      code: 'CERTIFICATE_INVALID',
      severity: 'warning',
      message,
    });
  };
  const outerSignatureAlgorithm = parseAlgorithm(certificate.children[1]!);
  if (!outerSignatureAlgorithm.ok) {
    addErrorDiagnostic(outerSignatureAlgorithm.error);
  }
  if (!isBitString(certificate.children[2]!)) {
    addStructureDiagnostic('Certificate signatureValue is not a BIT STRING.');
  }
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
  let serialNumber: string | undefined;
  if (!serialNode) {
    addStructureDiagnostic('TBSCertificate is missing serialNumber.');
  } else {
    const serial = integerHex(serialNode);
    if (serial.ok) {
      serialNumber = serial.value;
    } else {
      addErrorDiagnostic(serial.error);
    }
  }
  if (!signatureAlgorithm) {
    addStructureDiagnostic(
      'TBSCertificate is missing its signature algorithm.'
    );
  } else {
    const signature = parseAlgorithm(signatureAlgorithm);
    if (!signature.ok) {
      addErrorDiagnostic(signature.error);
    }
  }
  let issuer: string | undefined;
  if (!issuerNode) {
    addStructureDiagnostic('TBSCertificate is missing issuer.');
  } else {
    const parsedIssuer = formatDerName(issuerNode);
    if (parsedIssuer.ok) {
      issuer = parsedIssuer.value;
    } else {
      addErrorDiagnostic(parsedIssuer.error);
    }
  }
  let subject: string | undefined;
  if (!subjectNode) {
    addStructureDiagnostic('TBSCertificate is missing subject.');
  } else {
    const parsedSubject = formatDerName(subjectNode);
    if (parsedSubject.ok) {
      subject = parsedSubject.value;
    } else {
      addErrorDiagnostic(parsedSubject.error);
    }
  }
  let notBefore: TemporalValue | undefined;
  let notAfter: TemporalValue | undefined;
  if (!validityNode) {
    addStructureDiagnostic('TBSCertificate is missing validity.');
  } else if (
    validityNode.tagClass !== 'universal' ||
    validityNode.tagNumber !== UNIVERSAL_SEQUENCE ||
    !validityNode.constructed ||
    validityNode.children.length < 2
  ) {
    addStructureDiagnostic(
      'TBSCertificate validity is not a SEQUENCE with two times.'
    );
  } else {
    const before = parseDerTime(validityNode.children[0]!);
    if (before.ok) {
      notBefore = before.value;
    } else {
      addErrorDiagnostic(before.error);
    }
    const after = parseDerTime(validityNode.children[1]!);
    if (after.ok) {
      notAfter = after.value;
    } else {
      addErrorDiagnostic(after.error);
    }
  }
  let publicKeyAlgorithm: string | undefined;
  if (!spkiNode) {
    addStructureDiagnostic('TBSCertificate is missing subjectPublicKeyInfo.');
  } else if (
    spkiNode.tagClass !== 'universal' ||
    spkiNode.tagNumber !== UNIVERSAL_SEQUENCE ||
    !spkiNode.constructed ||
    spkiNode.children.length < 1
  ) {
    addStructureDiagnostic(
      'subjectPublicKeyInfo is not a SEQUENCE with an algorithm.'
    );
  } else {
    const algorithm = parseAlgorithm(spkiNode.children[0]!);
    if (algorithm.ok) {
      publicKeyAlgorithm = algorithm.value;
    } else {
      addErrorDiagnostic(algorithm.error);
    }
    const subjectPublicKey = spkiNode.children[1];
    if (!subjectPublicKey) {
      addStructureDiagnostic(
        'subjectPublicKeyInfo is missing subjectPublicKey.'
      );
    } else if (!isBitString(subjectPublicKey)) {
      addStructureDiagnostic(
        'subjectPublicKeyInfo subjectPublicKey is not a BIT STRING.'
      );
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
          addErrorDiagnostic(names.error);
        }
      }
    } else {
      addErrorDiagnostic(extensions.error);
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
