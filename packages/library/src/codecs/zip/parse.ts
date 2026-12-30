import type {Limits, Result} from '../../core/contracts/model.ts';
import type {ZipArchive, ZipEntry} from './records.ts';

import {Inflate} from 'fflate/browser';

import {errorResult, ok} from '../../core/contracts/result.ts';
import {
  DEFAULT_LIMITS,
  consumeDecodedBytes,
  consumeStringCodeUnits,
  createBudget,
} from '../../core/primitives/limits.ts';
import {decodeUtf8} from '../../core/values/index.ts';
import {
  CENTRAL_SIGNATURE,
  DATA_DESCRIPTOR_SIGNATURE,
  EXTRA_UNICODE_PATH,
  EXTRA_ZIP64,
  LOCAL_SIGNATURE,
  crc32,
  decodeName,
  extraFields,
  findEocd,
  readEndRecord,
  readU32,
  readU64,
} from './records.ts';

export function parseZip(
  bytes: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<ZipArchive> {
  const budget = createBudget(limits);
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
  const seenNames = new Set<string>();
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
    const consumedName = consumeStringCodeUnits(budget, decodedName.value);
    if (!consumedName.ok) {
      return consumedName;
    }
    if (seenNames.has(decodedName.value)) {
      return errorResult('ZIP_INVALID', 'ZIP entry names must be unique.');
    }
    seenNames.add(decodedName.value);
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
    if (recordEnd > end.value.centralOffset) {
      return errorResult(
        'ZIP_INVALID',
        'ZIP entry record overlaps the central directory.'
      );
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
  const budget = createBudget(limits);
  const consumedDecoded = consumeDecodedBytes(
    budget,
    entry.uncompressedSize,
    true
  );
  if (!consumedDecoded.ok) {
    return consumedDecoded;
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
