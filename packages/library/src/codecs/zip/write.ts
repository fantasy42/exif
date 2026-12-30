import type {Limits, Result} from '../../core/contracts/model.ts';
import type {ZipArchive, ZipEntry} from './records.ts';

import {deflateSync} from 'fflate/browser';

import {errorResult, ok} from '../../core/contracts/result.ts';
import {DEFAULT_LIMITS} from '../../core/primitives/limits.ts';
import {decodeLatin1, encodeUtf8} from '../../core/values/index.ts';
import {
  CENTRAL_SIGNATURE,
  EOCD_SIGNATURE,
  LOCAL_SIGNATURE,
  crc32,
} from './records.ts';

class ZipOutputLimitError extends Error {}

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
  if (
    new Set(archive.entries.map((entry) => entry.name)).size !==
    archive.entries.length
  ) {
    return errorResult('ZIP_INVALID', 'ZIP entry names must be unique.');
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
  if (archive.entries.length >= 0xff_ff) {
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
      throw new ZipOutputLimitError('ZIP output exceeds maxOutputBytes.');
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
  } catch (error) {
    if (!(error instanceof ZipOutputLimitError)) {
      throw error;
    }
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
  if (entries.length >= 0xff_ff) {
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
  const seenNames = new Set<string>();
  for (const entry of entries) {
    const rawName = encodeUtf8(entry.name);
    if (rawName.byteLength > 0xff_ff) {
      return errorResult('ZIP_INVALID', 'ZIP entry name is too long.');
    }
    const nameKey = decodeLatin1(rawName);
    if (seenNames.has(nameKey)) {
      return errorResult('ZIP_INVALID', 'ZIP entry names must be unique.');
    }
    seenNames.add(nameKey);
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
