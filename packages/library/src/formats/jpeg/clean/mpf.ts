import type {
  TiffBuildIfd,
  TiffGraph,
  TiffIfd,
} from '../../../codecs/exif-tiff/index.ts';
import type {Limits, Result} from '../../../core/contracts/model.ts';
import type {JpegMpfCarrierEdit} from '../edit/structure.ts';

import {
  buildTiff,
  decodeTiffEntryValue,
  encodeTiffNumbers,
} from '../../../codecs/exif-tiff/index.ts';
import {errorResult, ok} from '../../../core/contracts/result.ts';

export interface MpfRewriteRecord {
  index: number;
  length: number;
  start: number;
  dependent1: number;
  dependent2: number;
  attribute: number;
}

function decodeMpfEntryBytes(carrier: JpegMpfCarrierEdit): Result<Uint8Array> {
  const decoded = decodeTiffEntryValue(carrier.entry, carrier.graph.byteOrder);
  if (!decoded.ok) {
    return decoded;
  }
  if (decoded.value.kind === 'bytes') {
    return ok(decoded.value.bytes);
  }
  if (decoded.value.kind === 'integers') {
    return ok(Uint8Array.from(decoded.value.values));
  }
  return errorResult('MPF_INVALID', 'MPF MPEntry is not bytes or integers.');
}

export function readMpfRecords(
  carrier: JpegMpfCarrierEdit
): Result<Array<MpfRewriteRecord>> {
  const bytes = decodeMpfEntryBytes(carrier);
  if (!bytes.ok) {
    return bytes;
  }
  if (bytes.value.byteLength % 16 !== 0) {
    return errorResult(
      'MPF_INVALID',
      'MPF MPEntry length is not a multiple of 16.'
    );
  }
  const little = carrier.graph.byteOrder === 'little';
  const view = new DataView(
    bytes.value.buffer,
    bytes.value.byteOffset,
    bytes.value.byteLength
  );
  const records: Array<MpfRewriteRecord> = [];
  for (let index = 0; index < bytes.value.byteLength / 16; index += 1) {
    const offset = index * 16;
    records.push({
      index,
      attribute: view.getUint32(offset, little),
      length: view.getUint32(offset + 4, little),
      start: view.getUint32(offset + 8, little),
      dependent1: view.getUint16(offset + 12, little),
      dependent2: view.getUint16(offset + 14, little),
    });
  }
  return ok(records);
}

function buildIfd(
  graph: TiffGraph,
  ifd: TiffIfd,
  owner: TiffIfd,
  count: number,
  entryBytes: Uint8Array,
  visited: Set<number>
): Result<TiffBuildIfd> {
  if (visited.has(ifd.offset)) {
    return errorResult('MPF_INVALID', 'MPF IFD chain contains a cycle.');
  }
  visited.add(ifd.offset);
  const entries: Array<{
    tag: number;
    type: number;
    valueBytes: Uint8Array;
  }> = [];
  let hasCount = false;
  for (const entry of ifd.entries) {
    if (!entry.typeKnown || entry.valueBytes === null) {
      return errorResult(
        'MPF_INVALID',
        `MPF tag 0x${entry.tag.toString(16)} has an unknown field type.`
      );
    }
    if (entry.tag === 0xb0_02) {
      entries.push({
        tag: entry.tag,
        type: entry.type,
        valueBytes: entryBytes,
      });
      continue;
    }
    if (entry.tag === 0xb0_01) {
      const encoded = encodeTiffNumbers(4, [count], graph.byteOrder);
      if (!encoded.ok) {
        return encoded;
      }
      hasCount = true;
      entries.push({tag: entry.tag, type: 4, valueBytes: encoded.value});
      continue;
    }
    entries.push({
      tag: entry.tag,
      type: entry.type,
      valueBytes: entry.valueBytes.slice(),
    });
  }
  if (ifd === owner && !hasCount) {
    const encoded = encodeTiffNumbers(4, [count], graph.byteOrder);
    if (!encoded.ok) {
      return encoded;
    }
    entries.push({tag: 0xb0_01, type: 4, valueBytes: encoded.value});
  }
  let next: TiffBuildIfd | undefined;
  if (ifd.nextOffset !== 0) {
    const nextIfd = graph.byOffset.get(ifd.nextOffset);
    if (!nextIfd) {
      return errorResult('MPF_INVALID', 'MPF next-IFD pointer is dangling.');
    }
    const builtNext = buildIfd(
      graph,
      nextIfd,
      owner,
      count,
      entryBytes,
      visited
    );
    if (!builtNext.ok) {
      return builtNext;
    }
    next = builtNext.value;
  }
  return ok({entries, ...(next === undefined ? null : {next})});
}

export function rewriteMpfTiff(
  carrier: JpegMpfCarrierEdit,
  kept: ReadonlyArray<MpfRewriteRecord>,
  limits: Limits
): Result<Uint8Array> {
  const entryBytes = decodeMpfEntryBytes(carrier);
  if (!entryBytes.ok) {
    return entryBytes;
  }
  const little = carrier.graph.byteOrder === 'little';
  const newEntryBytes = new Uint8Array(kept.length * 16);
  const view = new DataView(newEntryBytes.buffer);
  kept.forEach((record, position) => {
    const offset = position * 16;
    view.setUint32(offset, record.attribute, little);
    view.setUint32(offset + 4, record.length, little);
    view.setUint32(offset + 8, record.start, little);
    view.setUint16(offset + 12, record.dependent1, little);
    view.setUint16(offset + 14, record.dependent2, little);
  });
  const owner = carrier.graph.ifds.find((ifd) =>
    ifd.entries.some((entry) => entry === carrier.entry)
  );
  if (!owner) {
    return errorResult('MPF_INVALID', 'MPF MPEntry owner IFD is missing.');
  }
  const firstIfd = carrier.graph.byOffset.get(carrier.graph.firstIfdOffset);
  if (!firstIfd) {
    return errorResult('MPF_INVALID', 'MPF first IFD is missing.');
  }
  const built = buildIfd(
    carrier.graph,
    firstIfd,
    owner,
    kept.length,
    newEntryBytes,
    new Set()
  );
  if (!built.ok) {
    return built;
  }
  return buildTiff(built.value, {
    byteOrder: carrier.graph.byteOrder,
    limits,
  });
}
