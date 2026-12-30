import type {Limits, Result} from '../../../core/contracts/model.ts';
import type {JpegFile} from '../container/types.ts';
import type {JpegSpliceEdit} from '../container/write.ts';
import type {InsertEdit, MarkerEdit} from '../edit/markers.ts';
import type {JpegMpfCarrierEdit, JpegUnitStructure} from '../edit/structure.ts';
import type {MpfRewriteRecord} from './mpf.ts';

import {errorResult, ok} from '../../../core/contracts/result.ts';
import {startsWithBytes} from '../../../core/primitives/bytes.ts';
import {concatBytes} from '../../../core/primitives/bytes.ts';
import {MPF_HEADER} from '../carriers/mpf.ts';
import {parseJpeg} from '../container/index.ts';
import {JPEG_MARKER_APP2} from '../container/types.ts';
import {spliceJpeg} from '../container/write.ts';
import {setMarkerEdit} from '../edit/markers.ts';
import {rewriteMpfTiff} from './mpf.ts';

export interface CleanKeptImage {
  carrierMarkerIndex: number;
  recordIndex: number;
  oldStart: number;
  oldEnd: number;
  bytes: Uint8Array;
}

export interface CleanMpfCarrier {
  carrier: JpegMpfCarrierEdit;
  records: Array<MpfRewriteRecord>;
}

export interface CleanAssemblyInput {
  structure: JpegUnitStructure;
  markerEdits: ReadonlyMap<number, MarkerEdit>;
  inserts: ReadonlyArray<InsertEdit>;
  mpfCarriers: ReadonlyArray<CleanMpfCarrier>;
  keptImages: ReadonlyArray<CleanKeptImage>;
  limits: Limits;
}

function buildSpliceEdits(
  markerEdits: ReadonlyMap<number, MarkerEdit>,
  inserts: ReadonlyArray<InsertEdit>
): Array<JpegSpliceEdit> {
  const edits: Array<JpegSpliceEdit> = [];
  for (const [index, edit] of markerEdits) {
    if (edit.kind === 'remove') {
      edits.push({op: 'remove', index});
    } else {
      edits.push({op: 'replace', index, payload: edit.payload!});
    }
  }
  for (const insert of inserts) {
    edits.push({
      op: 'insert',
      beforeIndex: insert.beforeIndex,
      marker: insert.marker,
      payload: insert.payload,
    });
  }
  return edits;
}

function parseWithOutputLimits(
  bytes: Uint8Array,
  limits: Limits
): Result<JpegFile> {
  return parseJpeg(bytes, {
    ...limits,
    maxInputBytes: Math.max(limits.maxInputBytes, bytes.byteLength),
  });
}

export function assembleJpegCleanOutput(
  input: CleanAssemblyInput
): Result<Uint8Array> {
  const {
    structure,
    markerEdits: originalEdits,
    inserts,
    mpfCarriers,
    keptImages,
    limits,
  } = input;
  const markerEdits = new Map<number, MarkerEdit>(originalEdits);
  const dummyEdits = new Map<number, MarkerEdit>(markerEdits);
  for (const entry of mpfCarriers) {
    const dummy = rewriteMpfTiff(entry.carrier, entry.records, limits);
    if (!dummy.ok) {
      return dummy;
    }
    const payload = concatBytes([
      new TextEncoder().encode(MPF_HEADER),
      dummy.value,
    ]);
    const set = setMarkerEdit(dummyEdits, entry.carrier.markerIndex, {
      kind: 'replace',
      payload,
    });
    if (!set.ok) {
      return set;
    }
  }
  const firstPass = spliceJpeg(
    structure.bytes,
    buildSpliceEdits(dummyEdits, inserts),
    limits
  );
  if (!firstPass.ok) {
    return firstPass;
  }
  const baseParsed = parseWithOutputLimits(firstPass.value, limits);
  if (!baseParsed.ok) {
    return errorResult(
      'JPEG_INVALID',
      `Intermediate clean output does not parse: ${baseParsed.error.message}`
    );
  }
  const eoi = baseParsed.value.markers[baseParsed.value.eoiMarkerIndex]!;
  const baseTrimmed = firstPass.value.slice(0, eoi.end);
  const sortedImages = [...keptImages].sort(
    (left, right) => left.oldStart - right.oldStart
  );
  for (let index = 1; index < sortedImages.length; index += 1) {
    if (sortedImages[index]!.oldStart < sortedImages[index - 1]!.oldEnd) {
      return errorResult(
        'OPERATION_UNSUPPORTED',
        'MPF image ranges overlap and cannot be laid out safely.'
      );
    }
  }
  const newTrailingStart = baseTrimmed.byteLength;
  const offsets = new Map<string, number>();
  const trailingParts: Array<Uint8Array> = [];
  let cursor = 0;
  for (const image of sortedImages) {
    offsets.set(`${image.carrierMarkerIndex}:${image.recordIndex}`, cursor);
    trailingParts.push(image.bytes);
    cursor += image.bytes.byteLength;
  }
  const newTrailing = concatBytes(trailingParts);
  let finalBase: Uint8Array = baseTrimmed;
  if (mpfCarriers.length > 0) {
    const baseMpfMarkers = baseParsed.value.markers.filter(
      (marker) =>
        marker.marker === JPEG_MARKER_APP2 &&
        marker.hasLength &&
        startsWithBytes(marker.payload, MPF_HEADER)
    );
    if (baseMpfMarkers.length !== mpfCarriers.length) {
      return errorResult(
        'OPERATION_UNSUPPORTED',
        'MPF marker count changed while rebuilding the clean output.'
      );
    }
    const finalEdits = new Map<number, MarkerEdit>();
    for (let position = 0; position < mpfCarriers.length; position += 1) {
      const entry = mpfCarriers[position]!;
      const baseMarker = baseMpfMarkers[position]!;
      const markerIndex = baseParsed.value.markers.indexOf(baseMarker);
      const mpfEndianStart = baseMarker.payloadStart + MPF_HEADER.length;
      const records = entry.records.map((record) =>
        record.index === 0
          ? record
          : {
              ...record,
              start:
                newTrailingStart +
                (offsets.get(`${entry.carrier.markerIndex}:${record.index}`) ??
                  0) -
                mpfEndianStart,
            }
      );
      const tiff = rewriteMpfTiff(entry.carrier, records, limits);
      if (!tiff.ok) {
        return tiff;
      }
      const payload = concatBytes([
        new TextEncoder().encode(MPF_HEADER),
        tiff.value,
      ]);
      const set = setMarkerEdit(finalEdits, markerIndex, {
        kind: 'replace',
        payload,
      });
      if (!set.ok) {
        return set;
      }
    }
    const finalPass = spliceJpeg(
      baseTrimmed,
      buildSpliceEdits(finalEdits, []),
      limits
    );
    if (!finalPass.ok) {
      return finalPass;
    }
    finalBase = finalPass.value;
  }
  const output = concatBytes([finalBase, newTrailing]);
  if (output.byteLength > limits.maxOutputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `JPEG output is ${output.byteLength} bytes; maxOutputBytes is ${limits.maxOutputBytes}.`
    );
  }
  const growth = Math.max(0, output.byteLength - structure.bytes.byteLength);
  if (growth > limits.maxAddedMetadataBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `JPEG output adds ${growth} bytes; maxAddedMetadataBytes is ${limits.maxAddedMetadataBytes}.`
    );
  }
  return ok(output);
}
