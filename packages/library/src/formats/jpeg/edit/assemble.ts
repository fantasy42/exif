import type {Limits, Result} from '../../../core/contracts/model.ts';
import type {InsertEdit, MarkerEdit} from './markers.ts';
import type {JpegUnitStructure} from './structure.ts';

import {serializePhotoshopIrb} from '../../../codecs/iptc/index.ts';
import {errorResult, ok} from '../../../core/contracts/result.ts';
import {startsWithBytes} from '../../../core/primitives/bytes.ts';
import {bytesEqual, concatBytes} from '../../../core/primitives/bytes.ts';
import {MPF_HEADER} from '../carriers/mpf.ts';
import {parseJpeg} from '../container/index.ts';
import {
  JPEG_MARKER_APP2,
  MAX_JPEG_SEGMENT_PAYLOAD,
} from '../container/types.ts';
import {spliceJpeg} from '../container/write.ts';
import {setMarkerEdit} from './markers.ts';

export interface TrailingReplacement {
  oldStart: number;
  oldEnd: number;
  newBytes: Uint8Array;
}

export interface AssembleUnitInput {
  structure: JpegUnitStructure;
  markerEdits: ReadonlyMap<number, MarkerEdit>;
  inserts: ReadonlyArray<InsertEdit>;
  trailingReplacements: ReadonlyArray<TrailingReplacement>;
  resourceUpdates: ReadonlyMap<string, ReadonlyMap<number, Uint8Array>>;
  limits: Limits;
}

export function assembleJpegUnitOutput(
  input: AssembleUnitInput
): Result<Uint8Array> {
  const {
    structure,
    markerEdits: originalMarkerEdits,
    inserts,
    trailingReplacements,
    resourceUpdates,
    limits,
  } = input;
  const markerEdits = new Map<number, MarkerEdit>(originalMarkerEdits);
  for (const carrier of structure.photoshops) {
    const updates = resourceUpdates.get(carrier.scope);
    if (!updates || updates.size === 0) {
      continue;
    }
    const parts: Array<Uint8Array> = [];
    for (const [resourceIndex, resource] of carrier.resources.entries()) {
      const update = updates.get(resourceIndex);
      if (update === undefined || bytesEqual(update, resource.data)) {
        parts.push(resource.rawSpan);
        continue;
      }
      const serialized = serializePhotoshopIrb([
        {id: resource.id, name: resource.name, data: update},
      ]);
      if (!serialized.ok) {
        return serialized;
      }
      parts.push(serialized.value);
    }
    const body = concatBytes(parts);
    const payload = concatBytes([carrier.header, body]);
    if (payload.byteLength > MAX_JPEG_SEGMENT_PAYLOAD) {
      return errorResult(
        'METADATA_TOO_LARGE',
        `Photoshop APP13 payload is ${payload.byteLength} bytes; the JPEG limit is ${MAX_JPEG_SEGMENT_PAYLOAD}.`
      );
    }
    const set = setMarkerEdit(markerEdits, carrier.markerIndex, {
      kind: 'replace',
      payload,
    });
    if (!set.ok) {
      return set;
    }
  }
  if (
    markerEdits.size === 0 &&
    inserts.length === 0 &&
    trailingReplacements.length === 0
  ) {
    return ok(structure.bytes.slice());
  }
  if (structure.hasMpf && structure.mpfCarriers.length === 0) {
    return errorResult(
      'OPERATION_UNSUPPORTED',
      'The file has an MPF index that cannot be updated safely.'
    );
  }
  const buildSpliceEdits = (
    extra: ReadonlyMap<number, MarkerEdit>
  ): Array<
    | {op: 'replace'; index: number; payload: Uint8Array}
    | {op: 'remove'; index: number}
    | {
        op: 'insert';
        beforeIndex: number;
        marker: number;
        payload: Uint8Array;
      }
  > => {
    const edits: Array<
      | {op: 'replace'; index: number; payload: Uint8Array}
      | {op: 'remove'; index: number}
      | {
          op: 'insert';
          beforeIndex: number;
          marker: number;
          payload: Uint8Array;
        }
    > = [];
    const merged = new Map<number, MarkerEdit>(markerEdits);
    for (const [index, edit] of extra) {
      merged.set(index, edit);
    }
    for (const [index, edit] of merged) {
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
  };
  const oldTrailing = structure.bytes.subarray(structure.jpeg.trailingStart);
  const oldTrailingLength = oldTrailing.byteLength;
  const sortedTrailing = [...trailingReplacements].sort(
    (left, right) => left.oldStart - right.oldStart
  );
  for (let index = 1; index < sortedTrailing.length; index += 1) {
    if (sortedTrailing[index]!.oldStart < sortedTrailing[index - 1]!.oldEnd) {
      return errorResult(
        'JPEG_SPLICE_INVALID',
        'Trailing metadata replacements overlap.'
      );
    }
  }
  const trailingParts: Array<Uint8Array> = [];
  let cursor = structure.jpeg.trailingStart;
  for (const replacement of sortedTrailing) {
    if (
      replacement.oldStart < cursor ||
      replacement.oldEnd > structure.bytes.byteLength
    ) {
      return errorResult(
        'JPEG_SPLICE_INVALID',
        'Trailing metadata replacement is outside the trailing data.'
      );
    }
    trailingParts.push(
      structure.bytes.subarray(cursor, replacement.oldStart),
      replacement.newBytes
    );
    cursor = replacement.oldEnd;
  }
  trailingParts.push(structure.bytes.subarray(cursor));
  const newTrailing = concatBytes(trailingParts);
  const firstPass = spliceJpeg(
    structure.bytes,
    buildSpliceEdits(new Map()),
    limits
  );
  if (!firstPass.ok) {
    return firstPass;
  }
  const finalBaseLength = firstPass.value.byteLength - oldTrailingLength;
  const newTrailingStart = finalBaseLength;
  const extraMpfEdits = new Map<number, MarkerEdit>();
  if (structure.mpfCarriers.length > 0) {
    const parsedBase = parseJpeg(firstPass.value, {
      ...limits,
      maxInputBytes: Math.max(limits.maxInputBytes, firstPass.value.byteLength),
    });
    if (!parsedBase.ok) {
      return errorResult(
        'JPEG_INVALID',
        `Intermediate JPEG does not parse: ${parsedBase.error.message}`
      );
    }
    const baseMpfMarkers = parsedBase.value.markers.filter(
      (marker) =>
        marker.marker === JPEG_MARKER_APP2 &&
        marker.hasLength &&
        startsWithBytes(marker.payload, MPF_HEADER)
    );
    if (baseMpfMarkers.length !== structure.mpfCarriers.length) {
      return errorResult(
        'OPERATION_UNSUPPORTED',
        'MPF marker count changed while updating offsets.'
      );
    }
    const transformTrailingOffset = (absolute: number): number | null => {
      const relative = absolute - structure.jpeg.trailingStart;
      if (relative < 0 || relative > oldTrailingLength) {
        return null;
      }
      let mapped = relative;
      for (const replacement of sortedTrailing) {
        const oldStart = replacement.oldStart - structure.jpeg.trailingStart;
        const oldEnd = replacement.oldEnd - structure.jpeg.trailingStart;
        if (relative > oldStart && relative < oldEnd) {
          return null;
        }
        if (relative >= oldEnd) {
          mapped += replacement.newBytes.byteLength - (oldEnd - oldStart);
        }
      }
      return mapped;
    };
    for (const [mpfIndex, carrier] of structure.mpfCarriers.entries()) {
      const baseMarker = baseMpfMarkers[mpfIndex]!;
      const newMpEndianStart = baseMarker.payloadStart + MPF_HEADER.length;
      const tiffBytes = carrier.tiffBytes.slice();
      const view = new DataView(tiffBytes.buffer);
      const little = carrier.graph.byteOrder === 'little';
      const record0 = carrier.records[0];
      if (record0 && (record0.start !== 0 || record0.length !== 0)) {
        return errorResult(
          'OPERATION_UNSUPPORTED',
          'MPF primary record carries explicit offsets that cannot be updated.'
        );
      }
      for (const record of carrier.records) {
        if (record.index === 0 || record.absoluteStart < 0) {
          continue;
        }
        const mappedStart = transformTrailingOffset(record.absoluteStart);
        const mappedEnd = transformTrailingOffset(record.absoluteEnd);
        if (mappedStart === null || mappedEnd === null) {
          return errorResult(
            'OPERATION_UNSUPPORTED',
            'MPF image range cannot be mapped after the layout change.'
          );
        }
        const newLength = mappedEnd - mappedStart;
        const newStartRelative =
          newTrailingStart + mappedStart - newMpEndianStart;
        if (
          newStartRelative < 0 ||
          newStartRelative > 0xff_ff_ff_ff ||
          newLength < 0 ||
          newLength > 0xff_ff_ff_ff
        ) {
          return errorResult(
            'METADATA_TOO_LARGE',
            'Updated MPF image offset exceeds the 32-bit MP Entry range.'
          );
        }
        const recordOffset = record.index * 16;
        if (
          carrier.entry.valueOffset === null ||
          recordOffset + 16 > carrier.tiffBytes.byteLength
        ) {
          return errorResult(
            'MPF_INVALID',
            'MPF MPEntry value is not addressable in place.'
          );
        }
        const valueOffset = carrier.entry.valueOffset + recordOffset;
        view.setUint32(valueOffset + 4, newLength, little);
        view.setUint32(valueOffset + 8, newStartRelative, little);
      }
      const originalPayload =
        structure.jpeg.markers[carrier.markerIndex]!.payload;
      const payload = concatBytes([
        originalPayload.slice(0, MPF_HEADER.length),
        tiffBytes,
      ]);
      extraMpfEdits.set(carrier.markerIndex, {kind: 'replace', payload});
    }
  }
  const finalBase = spliceJpeg(
    structure.bytes,
    buildSpliceEdits(extraMpfEdits),
    limits
  );
  if (!finalBase.ok) {
    return finalBase;
  }
  const trimmedBaseLength = finalBase.value.byteLength - oldTrailingLength;
  const output = concatBytes([
    finalBase.value.subarray(0, trimmedBaseLength),
    newTrailing,
  ]);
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
