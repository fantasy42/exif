import type {Result} from '../../core/contracts/model.ts';

import {errorResult, ok} from '../../core/contracts/result.ts';
import {decodeUtf8} from '../../core/values/index.ts';

const UTF8_ENCODER = new TextEncoder();
const ASCII_HEX = '0123456789ABCDEF';

function percentEncodeByte(byte: number): string {
  return `%${ASCII_HEX[byte >>> 4]}${ASCII_HEX[byte & 0x0f]}`;
}

export function parsePercentSegment(
  segment: string,
  allowRawNonAscii = false
): Result<string> {
  const bytes: Array<number> = [];
  for (let index = 0; index < segment.length; index += 1) {
    const code = segment.charCodeAt(index);
    if (code > 0x7f && !allowRawNonAscii) {
      return errorResult(
        'OPC_PART_NAME_INVALID',
        'A ZIP item name contains a non-ASCII character; it must be percent-encoded.'
      );
    }
    if (code > 0x7f) {
      const codePoint = segment.codePointAt(index)!;
      for (const byte of UTF8_ENCODER.encode(String.fromCodePoint(codePoint))) {
        bytes.push(byte);
      }
      if (codePoint > 0xff_ff) {
        index += 1;
      }
      continue;
    }
    if (segment[index] === '%') {
      if (index + 2 >= segment.length) {
        return errorResult(
          'OPC_PART_NAME_INVALID',
          'A percent escape is truncated.'
        );
      }
      const hex = segment.slice(index + 1, index + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
        return errorResult(
          'OPC_PART_NAME_INVALID',
          'A percent escape is malformed.'
        );
      }
      bytes.push(Number.parseInt(hex, 16));
      index += 2;
    } else {
      bytes.push(code);
    }
  }
  const decoded = decodeUtf8(Uint8Array.from(bytes));
  if (!decoded.ok) {
    return errorResult(
      'OPC_PART_NAME_INVALID',
      'Percent-decoded part-name bytes are not valid UTF-8.'
    );
  }
  if (decoded.value.includes('/') || decoded.value.includes('\\')) {
    return errorResult(
      'OPC_PART_NAME_INVALID',
      'An encoded slash or backslash is not allowed inside a part-name segment.'
    );
  }
  return ok(decoded.value);
}

export function mapLogicalPartNameToZipName(
  logicalPartName: string
): Result<string> {
  if (
    !logicalPartName.startsWith('/') ||
    logicalPartName.includes('?') ||
    logicalPartName.includes('#') ||
    logicalPartName.includes('\\') ||
    logicalPartName.includes('\u0000')
  ) {
    return errorResult(
      'OPC_PART_NAME_INVALID',
      'A logical part name must start with "/" and contain no query, fragment, backslash or NUL.'
    );
  }
  const segments = logicalPartName.slice(1).split('/');
  if (segments.some((segment) => segment.length === 0)) {
    return errorResult(
      'OPC_PART_NAME_INVALID',
      'A logical part name cannot contain an empty segment.'
    );
  }
  const encodedSegments: Array<string> = [];
  for (const segment of segments) {
    const decoded = parsePercentSegment(segment, true);
    if (!decoded.ok) {
      return decoded;
    }
    if (
      segment === '.' ||
      segment === '..' ||
      decoded.value === '.' ||
      decoded.value === '..'
    ) {
      return errorResult(
        'OPC_PART_NAME_INVALID',
        'A logical part name cannot contain dot segments.'
      );
    }
    let encoded = '';
    for (const character of segment) {
      const codePoint = character.codePointAt(0)!;
      if (codePoint <= 0x7f) {
        encoded += character;
      } else {
        for (const byte of UTF8_ENCODER.encode(character)) {
          encoded += percentEncodeByte(byte);
        }
      }
    }
    encodedSegments.push(encoded);
  }
  const result = encodedSegments.join('/');
  for (let index = 0; index < result.length; index += 1) {
    if (result.charCodeAt(index) > 0x7f) {
      return errorResult(
        'OPC_PART_NAME_INVALID',
        'Mapped ZIP item name is not ASCII.'
      );
    }
  }
  return ok(result);
}

export function mapZipNameToLogicalPartName(zipName: string): Result<string> {
  if (
    zipName.length === 0 ||
    zipName.startsWith('/') ||
    zipName.includes('\\') ||
    zipName.includes('\u0000')
  ) {
    return errorResult(
      'OPC_PART_NAME_INVALID',
      'ZIP item name is not a relative URI item name.'
    );
  }
  const segments = zipName.split('/');
  if (segments.some((segment) => segment.length === 0)) {
    return errorResult(
      'OPC_PART_NAME_INVALID',
      'ZIP item name contains an empty segment.'
    );
  }
  const decodedSegments: Array<string> = [];
  for (const segment of segments) {
    const decoded = parsePercentSegment(segment);
    if (!decoded.ok) {
      return decoded;
    }
    if (
      segment === '.' ||
      segment === '..' ||
      decoded.value === '.' ||
      decoded.value === '..'
    ) {
      return errorResult(
        'OPC_PART_NAME_INVALID',
        'ZIP item name contains a dot segment.'
      );
    }
    decodedSegments.push(decoded.value);
  }
  return ok(`/${decodedSegments.join('/')}`);
}

/**
 * Unicode full case folding matches upper-then-lower expansion except for
 * dotless i and Cherokee casing, which are mapped explicitly.
 */
export function foldOpcCase(value: string): string {
  let folded = '';
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint === 0x01_31) {
      folded += character;
    } else if (codePoint >= 0x13_a0 && codePoint <= 0x13_f5) {
      folded += character;
    } else if (codePoint >= 0x13_f8 && codePoint <= 0x13_fd) {
      folded += String.fromCodePoint(codePoint - 8);
    } else if (codePoint >= 0xab_70 && codePoint <= 0xab_bf) {
      folded += String.fromCodePoint(codePoint - 0x97_d0);
    } else {
      folded += character
        .toUpperCase()
        .toLowerCase()
        .toUpperCase()
        .toLowerCase();
    }
  }
  return folded;
}

function collisionKeys(partName: string): Array<string> {
  const bases = new Set<string>([partName]);
  const mapped = mapLogicalPartNameToZipName(partName);
  if (mapped.ok) {
    bases.add(mapped.value);
    const decoded = mapZipNameToLogicalPartName(mapped.value);
    if (decoded.ok) {
      bases.add(decoded.value);
    }
  }
  const keys = new Set<string>();
  for (const base of bases) {
    const folded = foldOpcCase(base);
    keys.add(folded);
    keys.add(folded.normalize('NFC'));
    keys.add(folded.normalize('NFD'));
    keys.add(foldOpcCase(base.normalize('NFC')));
    keys.add(foldOpcCase(base.normalize('NFD')));
  }
  return [...keys];
}

function slashPrefixes(key: string): Array<string> {
  const prefixes: Array<string> = [];
  for (
    let index = key.indexOf('/');
    index !== -1;
    index = key.indexOf('/', index + 1)
  ) {
    if (index > 0) {
      prefixes.push(key.slice(0, index));
    }
  }
  return prefixes;
}

export function checkOpcPartNames(
  partNames: ReadonlyArray<string>
): Result<void> {
  const owners = new Map<string, string>();
  const descendantOwners = new Map<string, string>();
  for (const partName of partNames) {
    const mapped = mapLogicalPartNameToZipName(partName);
    if (!mapped.ok) {
      return mapped;
    }
    const keys = new Set(collisionKeys(partName));
    for (const key of keys) {
      const existing =
        owners.get(key) ??
        descendantOwners.get(key) ??
        slashPrefixes(key)
          .map((prefix) => owners.get(prefix))
          .find((owner) => owner !== undefined);
      if (existing !== undefined) {
        return errorResult(
          'OPC_PART_NAME_COLLISION',
          `OPC part names "${existing}" and "${partName}" collide after case folding, normalization, derivation or ZIP mapping.`
        );
      }
    }
    for (const key of keys) {
      owners.set(key, partName);
      for (const prefix of slashPrefixes(key)) {
        if (!descendantOwners.has(prefix)) {
          descendantOwners.set(prefix, partName);
        }
      }
    }
  }
  return ok(undefined);
}

/**
 * Maps logical part names to ZIP item names for a write after rejecting any
 * equivalence, derivation or mapping collision between parts.
 */
export function mapOpcPartNamesToZipNames(
  logicalPartNames: ReadonlyArray<string>
): Result<Array<string>> {
  const checked = checkOpcPartNames(logicalPartNames);
  if (!checked.ok) {
    return checked;
  }
  const zipNames: Array<string> = [];
  for (const logicalPartName of logicalPartNames) {
    const mapped = mapLogicalPartNameToZipName(logicalPartName);
    if (!mapped.ok) {
      return mapped;
    }
    zipNames.push(mapped.value);
  }
  return ok(zipNames);
}
