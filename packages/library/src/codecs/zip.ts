import {deflateSync, Inflate} from 'fflate/browser';
import {DEFAULT_LIMITS} from '../core/limits.ts';
import {errorResult, ok} from '../core/result.ts';
import type {Limits, Result} from '../core/model.ts';
import {decodeUtf8, encodeUtf8} from '../core/values.ts';

const EOCD_SIGNATURE = 0x06_05_4b_50;
const ZIP64_EOCD_SIGNATURE = 0x06_06_4b_50;
const ZIP64_LOCATOR_SIGNATURE = 0x07_06_4b_50;
const CENTRAL_SIGNATURE = 0x02_01_4b_50;
const LOCAL_SIGNATURE = 0x04_03_4b_50;
const DATA_DESCRIPTOR_SIGNATURE = 0x08_07_4b_50;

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

const EXTRA_ZIP64 = 0x00_01;
const EXTRA_UNICODE_PATH = 0x70_75;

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

function readU32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

function readU64(view: DataView, offset: number): Result<number> {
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

function decodeName(rawName: Uint8Array, flags: number): Result<string> {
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

function extraFields(extra: Uint8Array): Array<{id: number; data: Uint8Array}> {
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

function findEocd(bytes: Uint8Array): number | null {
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

interface EndRecord {
  entries: number;
  centralSize: number;
  centralOffset: number;
  comment: Uint8Array;
  usesZip64: boolean;
}

function readEndRecord(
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

export function parseZip(
  bytes: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<ZipArchive> {
  if (bytes.byteLength > limits.maxInputBytes) {
    return errorResult('LIMIT_EXCEEDED', 'ZIP input exceeds maxInputBytes.');
  }
  const eocdOffset = findEocd(bytes);
  if (eocdOffset === null) {
    return errorResult(
      'ZIP_INVALID',
      'ZIP end-of-central-directory record was not found.'
    );
  }
  const end = readEndRecord(bytes, eocdOffset, limits);
  if (!end.ok) {
    return end;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries: Array<ZipEntry> = [];
  let cursor = end.value.centralOffset;
  const centralEnd = end.value.centralOffset + end.value.centralSize;
  const dataRanges: Array<{start: number; end: number; name: string}> = [];
  for (let index = 0; index < end.value.entries; index += 1) {
    const start = cursor;
    if (
      cursor + 46 > centralEnd ||
      readU32(view, cursor) !== CENTRAL_SIGNATURE
    ) {
      return errorResult(
        'ZIP_INVALID',
        'ZIP central directory entry is missing or truncated.'
      );
    }
    const versionMadeBy = view.getUint16(cursor + 4, true);
    const versionNeeded = view.getUint16(cursor + 6, true);
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const lastModTime = view.getUint16(cursor + 12, true);
    const lastModDate = view.getUint16(cursor + 14, true);
    const entryCrc = readU32(view, cursor + 16);
    let compressedSize = readU32(view, cursor + 20);
    let uncompressedSize = readU32(view, cursor + 24);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    let diskStart = view.getUint16(cursor + 34, true);
    const internalAttributes = view.getUint16(cursor + 36, true);
    const externalAttributes = readU32(view, cursor + 38);
    let localHeaderOffset = readU32(view, cursor + 42);
    const variableEnd = cursor + 46 + nameLength + extraLength + commentLength;
    if (variableEnd > centralEnd) {
      return errorResult(
        'ZIP_INVALID',
        'ZIP central directory variable fields exceed the directory.'
      );
    }
    const rawName = bytes.subarray(cursor + 46, cursor + 46 + nameLength);
    const centralExtra = bytes.subarray(
      cursor + 46 + nameLength,
      cursor + 46 + nameLength + extraLength
    );
    const comment = bytes.subarray(
      cursor + 46 + nameLength + extraLength,
      variableEnd
    );
    let usesZip64 = false;
    const extras = extraFields(centralExtra);
    const zip64 = extras.find((field) => field.id === EXTRA_ZIP64);
    if (zip64) {
      usesZip64 = true;
      let zcursor = 0;
      const zip64View = new DataView(
        zip64.data.buffer,
        zip64.data.byteOffset,
        zip64.data.byteLength
      );
      const read64 = (): Result<number> => {
        if (zcursor + 8 > zip64.data.byteLength) {
          return errorResult('ZIP_INVALID', 'ZIP64 extra field is truncated.');
        }
        const value = readU64(
          new DataView(zip64.data.buffer, zip64.data.byteOffset + zcursor, 8),
          0
        );
        zcursor += 8;
        return value;
      };
      if (uncompressedSize === 0xff_ff_ff_ff) {
        const value = read64();
        if (!value.ok) {
          return value;
        }
        uncompressedSize = value.value;
        usesZip64 = true;
      }
      if (compressedSize === 0xff_ff_ff_ff) {
        const value = read64();
        if (!value.ok) {
          return value;
        }
        compressedSize = value.value;
        usesZip64 = true;
      }
      if (localHeaderOffset === 0xff_ff_ff_ff) {
        const value = read64();
        if (!value.ok) {
          return value;
        }
        localHeaderOffset = value.value;
        usesZip64 = true;
      }
      if (diskStart === 0xff_ff) {
        if (zcursor + 4 > zip64.data.byteLength) {
          return errorResult(
            'ZIP_INVALID',
            'ZIP64 disk-start field is truncated.'
          );
        }
        diskStart = zip64View.getUint32(zcursor, true);
        zcursor += 4;
        usesZip64 = true;
      }
    }
    if (diskStart !== 0) {
      return errorResult(
        'UNSUPPORTED_FEATURE',
        'Multi-disk ZIP archives are outside the supported variant.'
      );
    }
    const decodedName = decodeName(rawName, flags);
    if (!decodedName.ok) {
      return decodedName;
    }
    const unicodePath = extras.find((field) => field.id === EXTRA_UNICODE_PATH);
    if (unicodePath) {
      if (unicodePath.data.byteLength < 5 || unicodePath.data[0] !== 1) {
        return errorResult(
          'ZIP_NAME_AMBIGUOUS',
          'ZIP Unicode-path extra field is malformed.'
        );
      }
      const expectedCrc = new DataView(
        unicodePath.data.buffer,
        unicodePath.data.byteOffset + 1,
        4
      ).getUint32(0, true);
      if (expectedCrc !== crc32(rawName)) {
        return errorResult(
          'ZIP_NAME_AMBIGUOUS',
          'ZIP Unicode-path extra field CRC does not match the item name.'
        );
      }
      const alternate = decodeUtf8(unicodePath.data.subarray(5));
      if (!alternate.ok || alternate.value !== decodedName.value) {
        return errorResult(
          'ZIP_NAME_AMBIGUOUS',
          'ZIP Unicode-path extra field conflicts with the item name.'
        );
      }
    }
    if (localHeaderOffset + 30 > bytes.byteLength) {
      return errorResult(
        'ZIP_INVALID',
        'ZIP local header offset is out of bounds.'
      );
    }
    if (readU32(view, localHeaderOffset) !== LOCAL_SIGNATURE) {
      return errorResult(
        'ZIP_INVALID',
        'ZIP local header signature is missing.'
      );
    }
    const localFlags = view.getUint16(localHeaderOffset + 6, true);
    const localMethod = view.getUint16(localHeaderOffset + 8, true);
    const localNameLength = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLength = view.getUint16(localHeaderOffset + 28, true);
    if (
      localNameLength !== nameLength ||
      localMethod !== method ||
      localFlags !== flags
    ) {
      return errorResult(
        'ZIP_INVALID',
        'ZIP local header and central directory disagree.'
      );
    }
    if (
      localHeaderOffset + 30 + localNameLength + localExtraLength >
      bytes.byteLength
    ) {
      return errorResult(
        'ZIP_INVALID',
        'ZIP local header variable fields are truncated.'
      );
    }
    if (
      !bytes
        .subarray(
          localHeaderOffset + 30,
          localHeaderOffset + 30 + localNameLength
        )
        .every((byte, nameIndex) => byte === rawName[nameIndex])
    ) {
      return errorResult('ZIP_INVALID', 'ZIP local and central names differ.');
    }
    const localExtra = bytes.subarray(
      localHeaderOffset + 30 + localNameLength,
      localHeaderOffset + 30 + localNameLength + localExtraLength
    );
    const dataOffset =
      localHeaderOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataOffset + compressedSize;
    if (dataEnd > bytes.byteLength || dataEnd > end.value.centralOffset) {
      return errorResult(
        'ZIP_INVALID',
        'ZIP entry data is out of bounds or overlaps the central directory.'
      );
    }
    let recordEnd = dataEnd;
    const usesDataDescriptor = (flags & 0x00_08) !== 0;
    if (usesDataDescriptor) {
      let descriptorCursor = dataEnd;
      let descriptorSignature = false;
      if (
        descriptorCursor + 4 <= bytes.byteLength &&
        readU32(view, descriptorCursor) === DATA_DESCRIPTOR_SIGNATURE
      ) {
        descriptorSignature = true;
        descriptorCursor += 4;
      }
      const descriptorSize = usesZip64 ? 20 : 12;
      if (descriptorCursor + descriptorSize > bytes.byteLength) {
        return errorResult('ZIP_INVALID', 'ZIP data descriptor is truncated.');
      }
      const descriptorCrc = readU32(view, descriptorCursor);
      let descriptorCompressed: number;
      let descriptorUncompressed: number;
      if (usesZip64) {
        const compressed = readU64(view, descriptorCursor + 4);
        const uncompressed = readU64(view, descriptorCursor + 12);
        if (!compressed.ok || !uncompressed.ok) {
          return errorResult(
            'ZIP_INVALID',
            'ZIP64 data descriptor is malformed.'
          );
        }
        descriptorCompressed = compressed.value;
        descriptorUncompressed = uncompressed.value;
      } else {
        descriptorCompressed = readU32(view, descriptorCursor + 4);
        descriptorUncompressed = readU32(view, descriptorCursor + 8);
      }
      if (
        descriptorCrc !== entryCrc ||
        descriptorCompressed !== compressedSize ||
        descriptorUncompressed !== uncompressedSize
      ) {
        return errorResult(
          'ZIP_INVALID',
          'ZIP data descriptor disagrees with the central directory.'
        );
      }
      recordEnd = descriptorCursor + descriptorSize;
      void descriptorSignature;
    } else {
      if (
        view.getUint32(localHeaderOffset + 14, true) !== entryCrc ||
        readU32(view, localHeaderOffset + 18) !== compressedSize ||
        readU32(view, localHeaderOffset + 22) !== uncompressedSize
      ) {
        return errorResult(
          'ZIP_INVALID',
          'ZIP local sizes or CRC disagree with the central directory.'
        );
      }
    }
    if (compressedSize > limits.maxSingleDecodedValueBytes) {
      return errorResult(
        'LIMIT_EXCEEDED',
        'ZIP entry compressed size exceeds maxSingleDecodedValueBytes.'
      );
    }
    dataRanges.push({
      start: localHeaderOffset,
      end: recordEnd,
      name: decodedName.value,
    });
    entries.push({
      name: decodedName.value,
      rawName,
      flags,
      method,
      versionMadeBy,
      versionNeeded,
      lastModTime,
      lastModDate,
      crc32: entryCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      dataOffset,
      dataEnd,
      recordEnd,
      centralDirectoryOffset: start,
      centralHeaderBytes: bytes.subarray(start, start + 46),
      centralExtra,
      comment,
      localExtra,
      encrypted: (flags & 0x00_01) !== 0,
      usesDataDescriptor,
      usesZip64,
    });
    cursor = variableEnd;
    void internalAttributes;
    void externalAttributes;
  }
  if (cursor !== centralEnd) {
    return errorResult(
      'ZIP_INVALID',
      'ZIP central directory has trailing or uncounted bytes.'
    );
  }
  dataRanges.sort((left, right) => left.start - right.start);
  for (let index = 0; index < dataRanges.length - 1; index += 1) {
    if (dataRanges[index + 1]!.start < dataRanges[index]!.end) {
      return errorResult('ZIP_INVALID', 'ZIP entry records overlap.');
    }
  }
  return ok({
    bytes,
    entries,
    comment: end.value.comment,
    centralDirectoryOffset: end.value.centralOffset,
    centralDirectorySize: end.value.centralSize,
    eocdOffset,
    usesZip64: end.value.usesZip64 || entries.some((entry) => entry.usesZip64),
    diagnostics: [],
  });
}

export function readZipEntry(
  archive: ZipArchive,
  entry: ZipEntry,
  limits: Limits = DEFAULT_LIMITS
): Result<Uint8Array> {
  if (entry.encrypted) {
    return errorResult(
      'UNSUPPORTED_FEATURE',
      'Encrypted ZIP entries are outside the supported variant.'
    );
  }
  if (entry.uncompressedSize > limits.maxSingleDecodedValueBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      'ZIP entry uncompressed size exceeds maxSingleDecodedValueBytes.'
    );
  }
  const compressed = archive.bytes.subarray(entry.dataOffset, entry.dataEnd);
  let data: Uint8Array;
  if (entry.method === 0) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      return errorResult(
        'ZIP_INVALID',
        'Stored ZIP entry has unequal compressed and uncompressed sizes.'
      );
    }
    data = compressed.slice();
  } else if (entry.method === 8) {
    try {
      const chunks: Array<Uint8Array> = [];
      let total = 0;
      const inflater = new Inflate((chunk) => {
        total += chunk.byteLength;
        if (
          total > limits.maxSingleDecodedValueBytes ||
          total > entry.uncompressedSize
        ) {
          throw new Error('ZIP inflate limit');
        }
        chunks.push(chunk);
      });
      inflater.push(compressed, true);
      if (total !== entry.uncompressedSize) {
        return errorResult(
          'ZIP_INVALID',
          'ZIP deflate output size disagrees with the central directory.'
        );
      }
      data = new Uint8Array(total);
      let cursor = 0;
      for (const chunk of chunks) {
        data.set(chunk, cursor);
        cursor += chunk.byteLength;
      }
    } catch {
      return errorResult(
        'ZIP_INVALID',
        'ZIP deflate data is corrupt or exceeds its declared size.'
      );
    }
  } else {
    return errorResult(
      'UNSUPPORTED_FEATURE',
      `ZIP compression method ${entry.method} is not supported.`
    );
  }
  if (crc32(data) !== entry.crc32) {
    return errorResult(
      'ZIP_INVALID',
      'ZIP entry CRC32 does not match its data.'
    );
  }
  return ok(data);
}

export function rewriteZipEntries(
  archive: ZipArchive,
  replacements: ReadonlyMap<string, Uint8Array>,
  limits: Limits = DEFAULT_LIMITS
): Result<Uint8Array> {
  if (archive.usesZip64) {
    return errorResult(
      'UNSUPPORTED_FEATURE',
      'Rewriting a ZIP64 archive is not supported in this helper.'
    );
  }
  const byName = new Map(archive.entries.map((entry) => [entry.name, entry]));
  for (const name of replacements.keys()) {
    if (!byName.has(name)) {
      return errorResult(
        'ZIP_EDIT_INVALID',
        `ZIP entry "${name}" does not exist.`
      );
    }
  }
  const localOrder = [...archive.entries].sort(
    (left, right) => left.localHeaderOffset - right.localHeaderOffset
  );
  if (archive.entries.length > 0xff_ff) {
    return errorResult(
      'UNSUPPORTED_FEATURE',
      'Writing ZIP64 entry counts is not supported in this helper.'
    );
  }
  const outputChunks: Array<Uint8Array> = [];
  const newOffsets = new Map<ZipEntry, number>();
  let outputLength = 0;
  let sourceCursor = 0;
  const append = (chunk: Uint8Array): void => {
    outputChunks.push(chunk);
    outputLength += chunk.byteLength;
    if (outputLength > limits.maxOutputBytes) {
      throw new Error('ZIP output limit');
    }
  };
  try {
    for (const entry of localOrder) {
      if (entry.localHeaderOffset > sourceCursor) {
        append(archive.bytes.slice(sourceCursor, entry.localHeaderOffset));
        sourceCursor = entry.localHeaderOffset;
      }
      newOffsets.set(entry, outputLength);
      const replacement = replacements.get(entry.name);
      if (replacement === undefined) {
        append(archive.bytes.slice(entry.localHeaderOffset, entry.recordEnd));
        sourceCursor = entry.recordEnd;
        continue;
      }
      if (entry.encrypted) {
        return errorResult(
          'UNSUPPORTED_FEATURE',
          'Cannot rewrite an encrypted ZIP entry.'
        );
      }
      if (entry.method !== 0 && entry.method !== 8) {
        return errorResult(
          'UNSUPPORTED_FEATURE',
          `Cannot recompress ZIP entry with method ${entry.method}.`
        );
      }
      const compressed =
        entry.method === 0
          ? replacement.slice()
          : deflateSync(replacement, {level: 6});
      const flags = entry.flags & ~0x00_08;
      if (
        compressed.byteLength > 0xff_ff_ff_ff ||
        replacement.byteLength > 0xff_ff_ff_ff
      ) {
        return errorResult(
          'UNSUPPORTED_FEATURE',
          'Changing a ZIP64-sized entry is not supported.'
        );
      }
      const localHeader = new Uint8Array(
        30 + entry.rawName.byteLength + entry.localExtra.byteLength
      );
      const lview = new DataView(localHeader.buffer);
      lview.setUint32(0, LOCAL_SIGNATURE, true);
      lview.setUint16(4, entry.versionNeeded, true);
      lview.setUint16(6, flags, true);
      lview.setUint16(8, entry.method, true);
      lview.setUint16(10, entry.lastModTime, true);
      lview.setUint16(12, entry.lastModDate, true);
      lview.setUint32(14, crc32(replacement), true);
      lview.setUint32(18, compressed.byteLength, true);
      lview.setUint32(22, replacement.byteLength, true);
      lview.setUint16(26, entry.rawName.byteLength, true);
      lview.setUint16(28, entry.localExtra.byteLength, true);
      localHeader.set(entry.rawName, 30);
      localHeader.set(entry.localExtra, 30 + entry.rawName.byteLength);
      append(localHeader);
      append(compressed);
      sourceCursor = entry.recordEnd;
    }
    if (sourceCursor < archive.centralDirectoryOffset) {
      append(archive.bytes.slice(sourceCursor, archive.centralDirectoryOffset));
    }
  } catch {
    return errorResult('LIMIT_EXCEEDED', 'ZIP output exceeds maxOutputBytes.');
  }
  const centralOffset = outputLength;
  for (const entry of archive.entries) {
    const header = entry.centralHeaderBytes.slice();
    const view = new DataView(header.buffer);
    const localOffset = newOffsets.get(entry)!;
    if (localOffset > 0xff_ff_ff_ff) {
      return errorResult(
        'UNSUPPORTED_FEATURE',
        'ZIP64 local-header offsets are not written by this helper.'
      );
    }
    view.setUint32(42, localOffset, true);
    const replacement = replacements.get(entry.name);
    if (replacement !== undefined) {
      const compressed =
        entry.method === 0
          ? replacement.byteLength
          : deflateSync(replacement, {level: 6}).byteLength;
      if (
        compressed > 0xff_ff_ff_ff ||
        replacement.byteLength > 0xff_ff_ff_ff
      ) {
        return errorResult(
          'UNSUPPORTED_FEATURE',
          'ZIP64 sizes are not written by this helper.'
        );
      }
      view.setUint16(8, entry.flags & ~0x00_08, true);
      view.setUint32(16, crc32(replacement), true);
      view.setUint32(20, compressed, true);
      view.setUint32(24, replacement.byteLength, true);
    }
    append(header);
    append(entry.rawName);
    append(entry.centralExtra);
    append(entry.comment);
  }
  const centralSize = outputLength - centralOffset;
  if (centralOffset > 0xff_ff_ff_ff || centralSize > 0xff_ff_ff_ff) {
    return errorResult(
      'UNSUPPORTED_FEATURE',
      'ZIP64 central directory offsets are not written by this helper.'
    );
  }
  const eocd = new Uint8Array(22);
  const view = new DataView(eocd.buffer);
  view.setUint32(0, EOCD_SIGNATURE, true);
  view.setUint16(4, 0, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, archive.entries.length, true);
  view.setUint16(10, archive.entries.length, true);
  view.setUint32(12, centralSize, true);
  view.setUint32(16, centralOffset, true);
  view.setUint16(20, archive.comment.byteLength, true);
  append(eocd);
  append(archive.comment);
  if (outputLength > limits.maxOutputBytes) {
    return errorResult('LIMIT_EXCEEDED', 'ZIP output exceeds maxOutputBytes.');
  }
  const output = new Uint8Array(outputLength);
  let cursor = 0;
  for (const chunk of outputChunks) {
    output.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return ok(output);
}

export interface ZipBuildEntry {
  name: string;
  data: Uint8Array;
  method?: 'stored' | 'deflate';
}

export function buildZip(
  entries: ReadonlyArray<ZipBuildEntry>,
  limits: Limits = DEFAULT_LIMITS
): Result<Uint8Array> {
  if (entries.length > 0xff_ff) {
    return errorResult(
      'UNSUPPORTED_FEATURE',
      'Building ZIP64 entry counts is not supported in this helper.'
    );
  }
  const localChunks: Array<Uint8Array> = [];
  const centralChunks: Array<Uint8Array> = [];
  let localLength = 0;
  const appendLocal = (chunk: Uint8Array): void => {
    localChunks.push(chunk);
    localLength += chunk.byteLength;
  };
  for (const entry of entries) {
    const rawName = encodeUtf8(entry.name);
    if (rawName.byteLength > 0xff_ff) {
      return errorResult('ZIP_INVALID', 'ZIP entry name is too long.');
    }
    const useDeflate = entry.method !== 'stored';
    const method = useDeflate ? 8 : 0;
    const compressed = useDeflate
      ? deflateSync(entry.data, {level: 6})
      : entry.data.slice();
    if (
      compressed.byteLength > 0xff_ff_ff_ff ||
      entry.data.byteLength > 0xff_ff_ff_ff ||
      localLength > 0xff_ff_ff_ff
    ) {
      return errorResult(
        'UNSUPPORTED_FEATURE',
        'Building a ZIP64-sized entry is not supported.'
      );
    }
    const flags = 0x08_00;
    const local = new Uint8Array(30 + rawName.byteLength);
    const lview = new DataView(local.buffer);
    lview.setUint32(0, LOCAL_SIGNATURE, true);
    lview.setUint16(4, 20, true);
    lview.setUint16(6, flags, true);
    lview.setUint16(8, method, true);
    lview.setUint16(10, 0, true);
    lview.setUint16(12, 0x00_21, true);
    lview.setUint32(14, crc32(entry.data), true);
    lview.setUint32(18, compressed.byteLength, true);
    lview.setUint32(22, entry.data.byteLength, true);
    lview.setUint16(26, rawName.byteLength, true);
    lview.setUint16(28, 0, true);
    local.set(rawName, 30);
    const offset = localLength;
    appendLocal(local);
    appendLocal(compressed);
    const central = new Uint8Array(46 + rawName.byteLength);
    const cview = new DataView(central.buffer);
    cview.setUint32(0, CENTRAL_SIGNATURE, true);
    cview.setUint16(4, 20, true);
    cview.setUint16(6, 20, true);
    cview.setUint16(8, flags, true);
    cview.setUint16(10, method, true);
    cview.setUint16(12, 0, true);
    cview.setUint16(14, 0x00_21, true);
    cview.setUint32(16, crc32(entry.data), true);
    cview.setUint32(20, compressed.byteLength, true);
    cview.setUint32(24, entry.data.byteLength, true);
    cview.setUint16(28, rawName.byteLength, true);
    cview.setUint16(30, 0, true);
    cview.setUint16(32, 0, true);
    cview.setUint16(34, 0, true);
    cview.setUint16(36, 0, true);
    cview.setUint32(38, 0, true);
    cview.setUint32(42, offset, true);
    central.set(rawName, 46);
    centralChunks.push(central);
  }
  let centralSize = 0;
  for (const chunk of centralChunks) {
    centralSize += chunk.byteLength;
  }
  if (centralSize > 0xff_ff_ff_ff || localLength > 0xff_ff_ff_ff) {
    return errorResult(
      'UNSUPPORTED_FEATURE',
      'Building a ZIP64-sized archive is not supported.'
    );
  }
  const eocd = new Uint8Array(22);
  const view = new DataView(eocd.buffer);
  view.setUint32(0, EOCD_SIGNATURE, true);
  view.setUint16(4, 0, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, entries.length, true);
  view.setUint16(10, entries.length, true);
  view.setUint32(12, centralSize, true);
  view.setUint32(16, localLength, true);
  view.setUint16(20, 0, true);
  const total = localLength + centralSize + 22;
  if (total > limits.maxOutputBytes) {
    return errorResult('LIMIT_EXCEEDED', 'Built ZIP exceeds maxOutputBytes.');
  }
  const output = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of [...localChunks, ...centralChunks, eocd]) {
    output.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return ok(output);
}
