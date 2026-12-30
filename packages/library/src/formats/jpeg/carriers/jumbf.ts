import type {JumbfBox} from '../../../codecs/jumbf/index.ts';
import type {Diagnostic, Limits} from '../../../core/contracts/model.ts';
import type {JpegFile} from '../container/types.ts';

import {
  findJumbfDescription,
  jumbfUuidName,
  parseJumbf,
} from '../../../codecs/jumbf/index.ts';
import {error} from '../../../core/contracts/diagnostics.ts';
import {concatBytes, startsWithBytes} from '../../../core/primitives/bytes.ts';

export interface JpegJumbfStore {
  markerIndexes: Array<number>;
  boxBytes: Uint8Array;
  boxType: string;
  c2pa: boolean;
  boxes?: Array<JumbfBox>;
  uuid?: string;
  label?: string;
  error?: Diagnostic;
}

function readUint32BigEndian(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! * 0x1_00_00_00 +
    bytes[offset + 1]! * 0x1_00_00 +
    bytes[offset + 2]! * 0x1_00 +
    bytes[offset + 3]!
  );
}

function readUint64BigEndian(bytes: Uint8Array, offset: number): number | null {
  const high = readUint32BigEndian(bytes, offset);
  const low = readUint32BigEndian(bytes, offset + 4);
  const value = high * 0x1_00_00_00_00 + low;
  return Number.isSafeInteger(value) ? value : null;
}

interface JumbfSegmentInfo {
  markerIndex: number;
  sequence: number;
  boxLength: number | null;
  headerLength: number;
  boxType: string;
  data: Uint8Array;
}

function parseJumbfSegment(
  markerIndex: number,
  payload: Uint8Array
): JumbfSegmentInfo | null {
  if (!startsWithBytes(payload, 'JP') || payload.byteLength < 16) {
    return null;
  }
  const sequence = readUint32BigEndian(payload, 4);
  const length32 = readUint32BigEndian(payload, 8);
  let headerLength = 8;
  let boxLength: number | null = length32;
  if (length32 === 1) {
    if (payload.byteLength < 24) {
      return null;
    }
    boxLength = readUint64BigEndian(payload, 16);
    headerLength = 16;
  }
  const boxType = String.fromCharCode(
    payload[12]!,
    payload[13]!,
    payload[14]!,
    payload[15]!
  );
  const dataStart = 8 + headerLength;
  if (payload.byteLength < dataStart) {
    return null;
  }
  return {
    markerIndex,
    sequence,
    boxLength,
    headerLength,
    boxType,
    data: payload.subarray(dataStart),
  };
}

export function collectJpegJumbfStores(
  jpeg: JpegFile,
  limits: Limits
): Array<JpegJumbfStore> {
  const stores: Array<JpegJumbfStore> = [];
  const markers = jpeg.markers;
  let markerIndex = 0;
  while (markerIndex < markers.length) {
    const marker = markers[markerIndex]!;
    if (marker.marker !== 0xeb || !marker.hasLength) {
      markerIndex += 1;
      continue;
    }
    const first = parseJumbfSegment(markerIndex, marker.payload);
    if (!first) {
      markerIndex += 1;
      continue;
    }
    const group: Array<JumbfSegmentInfo> = [first];
    if (
      first.boxLength !== null &&
      first.boxLength !== 1 &&
      markers[markerIndex + 1]?.marker === 0xeb
    ) {
      let nextIndex = markerIndex + 1;
      while (nextIndex < markers.length) {
        const nextMarker = markers[nextIndex]!;
        if (nextMarker.marker !== 0xeb || !nextMarker.hasLength) {
          break;
        }
        const next = parseJumbfSegment(nextIndex, nextMarker.payload);
        if (
          !next ||
          next.boxType !== first.boxType ||
          next.headerLength !== first.headerLength ||
          next.boxLength !== first.boxLength
        ) {
          break;
        }
        group.push(next);
        nextIndex += 1;
      }
    }
    const markerIndexes = group.map((segment) => segment.markerIndex);
    const malformed = (diagnostic: Diagnostic): JpegJumbfStore => ({
      markerIndexes,
      boxBytes: concatBytes(
        group.map((segment) => markers[segment.markerIndex]!.payload.slice(8))
      ),
      boxType: first.boxType,
      c2pa: false,
      error: diagnostic,
    });
    if (first.boxLength === null) {
      stores.push(
        malformed(
          error(
            'JUMBF_INVALID',
            'JUMBF 64-bit box length exceeds safe integers.'
          )
        )
      );
      markerIndex = group.at(-1)!.markerIndex + 1;
      continue;
    }
    let sequencesOk = true;
    const expected = group.length > 0 ? group[0]!.sequence : 0;
    if (expected !== 0 && expected !== 1) {
      sequencesOk = false;
    }
    group.forEach((segment, index) => {
      if (segment.sequence !== expected + index) {
        sequencesOk = false;
      }
    });
    const chunks = group.map((segment) => segment.data);
    const boxHeader = markers[first.markerIndex]!.payload.subarray(
      8,
      8 + first.headerLength
    );
    const boxBytes = concatBytes([boxHeader, ...chunks]);
    if (!sequencesOk || boxBytes.byteLength !== first.boxLength) {
      stores.push(
        malformed(
          error(
            'JUMBF_INVALID',
            'APP11 JUMBF segments are out of sequence, incomplete or the wrong length.'
          )
        )
      );
      markerIndex = group.at(-1)!.markerIndex + 1;
      continue;
    }
    const parsed = parseJumbf(boxBytes, limits);
    if (!parsed.ok) {
      stores.push(
        malformed(
          parsed.error.code === 'LIMIT_EXCEEDED'
            ? parsed.error
            : error('JUMBF_INVALID', parsed.error.message)
        )
      );
      markerIndex = group.at(-1)!.markerIndex + 1;
      continue;
    }
    const top = parsed.value[0];
    const description = top ? findJumbfDescription(top) : undefined;
    const uuidName = description ? jumbfUuidName(description.uuid) : undefined;
    const c2pa =
      parsed.value.length === 1 &&
      top?.type === 'jumb' &&
      uuidName === 'c2pa' &&
      description?.label === 'c2pa';
    stores.push({
      markerIndexes,
      boxBytes,
      boxType: first.boxType,
      c2pa,
      boxes: parsed.value,
      ...(description?.uuid === undefined ? null : {uuid: description.uuid}),
      ...(description?.label === undefined ? null : {label: description.label}),
    });
    markerIndex = group.at(-1)!.markerIndex + 1;
  }
  return stores;
}
