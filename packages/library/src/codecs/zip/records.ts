import type {Limits, Result} from '../../core/contracts/model.ts';

import {errorResult, ok} from '../../core/contracts/result.ts';
import {decodeUtf8} from '../../core/values/index.ts';

export const EOCD_SIGNATURE = 0x06_05_4b_50;
export const ZIP64_EOCD_SIGNATURE = 0x06_06_4b_50;
export const ZIP64_LOCATOR_SIGNATURE = 0x07_06_4b_50;
export const CENTRAL_SIGNATURE = 0x02_01_4b_50;
export const LOCAL_SIGNATURE = 0x04_03_4b_50;
export const DATA_DESCRIPTOR_SIGNATURE = 0x08_07_4b_50;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xed_b8_83_20 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xff_ff_ff_ff;
  for (const byte of data) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xff_ff_ff_ff) >>> 0;
}

const CP437_HIGH =
  '\u00c7\u00fc\u00e9\u00e2\u00e4\u00e0\u00e5\u00e7\u00ea\u00eb\u00e8\u00ef\u00ee\u00ec\u00c4\u00c5' +
  '\u00c9\u00e6\u00c6\u00f4\u00f6\u00f2\u00fb\u00f9\u00ff\u00d6\u00dc\u00a2\u00a3\u00a5\u20a7\u0192' +
  '\u00e1\u00ed\u00f3\u00fa\u00f1\u00d1\u00aa\u00ba\u00bf\u2310\u00ac\u00bd\u00bc\u00a1\u00ab\u00bb' +
  '\u2591\u2592\u2593\u2502\u2524\u2561\u2562\u2556\u2555\u2563\u2551\u2557\u255d\u255c\u255b\u2510' +
  '\u2514\u2534\u252c\u251c\u2500\u253c\u255e\u255f\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u2567' +
  '\u2568\u2564\u2565\u2559\u2558\u2552\u2553\u256b\u256a\u2518\u250c\u2588\u2584\u258c\u2590\u2580' +
  '\u03b1\u00df\u0393\u03c0\u03a3\u03c3\u00b5\u03c4\u03a6\u0398\u03a9\u03b4\u221e\u03c6\u03b5\u2229' +
  '\u2261\u00b1\u2265\u2264\u2320\u2321\u00f7\u2248\u00b0\u2219\u00b7\u221a\u207f\u00b2\u25a0\u00a0';

export const EXTRA_ZIP64 = 0x00_01;
export const EXTRA_UNICODE_PATH = 0x70_75;

export interface ZipEntry {
  name: string;
  rawName: Uint8Array;
  flags: number;
  method: number;
  versionMadeBy: number;
  versionNeeded: number;
  lastModTime: number;
  lastModDate: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  dataOffset: number;
  dataEnd: number;
  recordEnd: number;
  centralDirectoryOffset: number;
  centralHeaderBytes: Uint8Array;
  centralExtra: Uint8Array;
  comment: Uint8Array;
  localExtra: Uint8Array;
  encrypted: boolean;
  usesDataDescriptor: boolean;
  usesZip64: boolean;
}

export interface ZipArchive {
  bytes: Uint8Array;
  entries: Array<ZipEntry>;
  comment: Uint8Array;
  centralDirectoryOffset: number;
  centralDirectorySize: number;
  eocdOffset: number;
  usesZip64: boolean;
  diagnostics: Array<{code: string; severity: 'warning'; message: string}>;
}

export function readU32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

export function readU64(view: DataView, offset: number): Result<number> {
  const low = view.getUint32(offset, true);
  const high = view.getUint32(offset + 4, true);
  const value = high * 0x1_00_00_00_00 + low;
  return Number.isSafeInteger(value)
    ? ok(value)
    : errorResult(
        'ZIP_INVALID',
        'ZIP64 64-bit value exceeds the safe integer range.'
      );
}

export function decodeName(rawName: Uint8Array, flags: number): Result<string> {
  if ((flags & 0x08_00) !== 0) {
    const decoded = decodeUtf8(rawName);
    return decoded.ok
      ? decoded
      : errorResult('ZIP_NAME_INVALID', decoded.error.message);
  }
  let name = '';
  for (const byte of rawName) {
    name += byte < 0x80 ? String.fromCharCode(byte) : CP437_HIGH[byte - 0x80]!;
  }
  return ok(name);
}

export function extraFields(
  extra: Uint8Array
): Array<{id: number; data: Uint8Array}> {
  const fields: Array<{id: number; data: Uint8Array}> = [];
  let cursor = 0;
  while (cursor + 4 <= extra.byteLength) {
    const id = extra[cursor]! | (extra[cursor + 1]! << 8);
    const size = extra[cursor + 2]! | (extra[cursor + 3]! << 8);
    cursor += 4;
    if (cursor + size > extra.byteLength) {
      break;
    }
    fields.push({id, data: extra.subarray(cursor, cursor + size)});
    cursor += size;
  }
  return fields;
}

export function findEocd(bytes: Uint8Array): number | null {
  const minimum = Math.max(0, bytes.byteLength - 65_557);
  for (let offset = bytes.byteLength - 22; offset >= minimum; offset -= 1) {
    if (offset + 22 > bytes.byteLength) {
      continue;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(offset, true) !== EOCD_SIGNATURE) {
      continue;
    }
    const commentLength = view.getUint16(offset + 20, true);
    if (offset + 22 + commentLength === bytes.byteLength) {
      return offset;
    }
  }
  return null;
}

export interface EndRecord {
  entries: number;
  centralSize: number;
  centralOffset: number;
  comment: Uint8Array;
  usesZip64: boolean;
}

export function readEndRecord(
  bytes: Uint8Array,
  eocdOffset: number,
  limits: Limits
): Result<EndRecord> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const disk = view.getUint16(eocdOffset + 4, true);
  const centralDisk = view.getUint16(eocdOffset + 6, true);
  let entriesDisk = view.getUint16(eocdOffset + 8, true);
  let entriesTotal = view.getUint16(eocdOffset + 10, true);
  let centralSize = view.getUint32(eocdOffset + 12, true);
  let centralOffset = view.getUint32(eocdOffset + 16, true);
  const commentLength = view.getUint16(eocdOffset + 20, true);
  let usesZip64 = false;
  if (
    entriesTotal === 0xff_ff ||
    entriesDisk === 0xff_ff ||
    centralSize === 0xff_ff_ff_ff ||
    centralOffset === 0xff_ff_ff_ff
  ) {
    usesZip64 = true;
    const locatorOffset = eocdOffset - 20;
    if (locatorOffset < 0) {
      return errorResult(
        'ZIP_INVALID',
        'ZIP64 locator is missing before the EOCD.'
      );
    }
    if (view.getUint32(locatorOffset, true) !== ZIP64_LOCATOR_SIGNATURE) {
      return errorResult('ZIP_INVALID', 'ZIP64 locator signature is missing.');
    }
    const zip64Disk = view.getUint32(locatorOffset + 4, true);
    const diskCount = view.getUint32(locatorOffset + 8, true);
    const zip64Offset = readU64(view, locatorOffset + 12);
    if (!zip64Offset.ok) {
      return zip64Offset;
    }
    if (zip64Disk !== 0 || diskCount !== 1) {
      return errorResult(
        'UNSUPPORTED_FEATURE',
        'Multi-disk ZIP archives are outside the supported variant.'
      );
    }
    if (
      zip64Offset.value + 56 > bytes.byteLength ||
      view.getUint32(zip64Offset.value, true) !== ZIP64_EOCD_SIGNATURE
    ) {
      return errorResult(
        'ZIP_INVALID',
        'ZIP64 EOCD record is missing or out of bounds.'
      );
    }
    const zip64DiskNumber = view.getUint32(zip64Offset.value + 16, true);
    const zip64CentralDisk = view.getUint32(zip64Offset.value + 20, true);
    const diskEntries = readU64(view, zip64Offset.value + 24);
    const totalEntries = readU64(view, zip64Offset.value + 32);
    const size = readU64(view, zip64Offset.value + 40);
    const offset = readU64(view, zip64Offset.value + 48);
    if (!diskEntries.ok || !totalEntries.ok || !size.ok || !offset.ok) {
      return errorResult('ZIP_INVALID', 'ZIP64 EOCD fields are malformed.');
    }
    if (
      zip64DiskNumber !== 0 ||
      zip64CentralDisk !== 0 ||
      diskEntries.value !== totalEntries.value
    ) {
      return errorResult(
        'UNSUPPORTED_FEATURE',
        'Multi-disk ZIP archives are outside the supported variant.'
      );
    }
    entriesDisk = totalEntries.value;
    entriesTotal = totalEntries.value;
    centralSize = size.value;
    centralOffset = offset.value;
  }
  if (disk !== 0 || centralDisk !== 0 || entriesDisk !== entriesTotal) {
    return errorResult(
      'UNSUPPORTED_FEATURE',
      'Multi-disk ZIP archives are outside the supported variant.'
    );
  }
  if (entriesTotal > limits.maxContainerEntries) {
    return errorResult(
      'LIMIT_EXCEEDED',
      'ZIP entry count exceeds maxContainerEntries.'
    );
  }
  if (
    centralOffset + centralSize > eocdOffset ||
    centralOffset + centralSize > bytes.byteLength
  ) {
    return errorResult(
      'ZIP_INVALID',
      'ZIP central directory is out of bounds.'
    );
  }
  return ok({
    entries: entriesTotal,
    centralSize,
    centralOffset,
    comment: bytes.subarray(eocdOffset + 22, eocdOffset + 22 + commentLength),
    usesZip64,
  });
}
