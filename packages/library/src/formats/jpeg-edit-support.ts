import type {JpegFile} from '../codecs/jpeg-types.ts';
import type {Entry, Inspection, Occurrence, Result} from '../core/model.ts';

import {JPEG_MARKER_APP0, JPEG_MARKER_APP1} from '../codecs/jpeg-types.ts';
import {errorResult, ok} from '../core/result.ts';
import {XMP_EXTENDED_HEADER} from './jpeg-xmp-carriers.ts';
import {startsWithBytes} from './jpeg-carrier-types.ts';

export interface MarkerEdit {
  kind: 'replace' | 'remove';
  payload?: Uint8Array;
}

export interface InsertEdit {
  beforeIndex: number;
  marker: number;
  payload: Uint8Array;
}

export function concatBytes(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const output = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    output.set(part, cursor);
    cursor += part.byteLength;
  }
  return output;
}

export function asciiBytes(value: string): Uint8Array {
  const output = new Uint8Array(value.length);
  for (let index = 0; index < value.length; index += 1) {
    output[index] = value.charCodeAt(index) & 0xff;
  }
  return output;
}

export function uint32(value: number): Uint8Array {
  const output = new Uint8Array(4);
  new DataView(output.buffer).setUint32(0, value, false);
  return output;
}

export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) {
    return false;
  }
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

export function rootOccurrenceMap(
  inspection: Inspection
): Map<string, Occurrence> {
  const map = new Map<string, Occurrence>();
  for (const field of inspection.subjects[0]?.fields ?? []) {
    for (const occurrence of field.occurrences) {
      map.set(occurrence.id, occurrence);
    }
  }
  return map;
}

export function entryMap(inspection: Inspection): Map<string, Entry> {
  const map = new Map<string, Entry>();
  for (const entry of inspection.entries) {
    map.set(entry.id, entry);
  }
  return map;
}

export function setMarkerEdit(
  edits: Map<number, MarkerEdit>,
  index: number,
  edit: MarkerEdit
): Result<void> {
  if (edits.has(index)) {
    return errorResult(
      'JPEG_SPLICE_INVALID',
      `JPEG marker ${index} has more than one edit.`
    );
  }
  edits.set(index, edit);
  return ok(undefined);
}

export function setResourceUpdate(
  updates: Map<string, Map<number, Uint8Array>>,
  photoshopScope: string,
  resourceIndex: number,
  data: Uint8Array
): void {
  const scopeMap = updates.get(photoshopScope) ?? new Map<number, Uint8Array>();
  scopeMap.set(resourceIndex, data);
  updates.set(photoshopScope, scopeMap);
}

export function newExifInsertIndex(jpeg: JpegFile): number {
  let index = 1;
  const first = jpeg.markers[index];
  if (
    first &&
    first.marker === JPEG_MARKER_APP0 &&
    first.hasLength &&
    startsWithBytes(first.payload, 'JFIF\u0000')
  ) {
    index += 1;
  }
  return index;
}

export function newXmpInsertIndex(jpeg: JpegFile): number {
  let index = 1;
  const first = jpeg.markers[index];
  if (
    first &&
    first.marker === JPEG_MARKER_APP0 &&
    first.hasLength &&
    startsWithBytes(first.payload, 'JFIF\u0000')
  ) {
    index += 1;
  }
  const candidate = jpeg.markers[index];
  if (
    candidate &&
    candidate.marker === JPEG_MARKER_APP1 &&
    candidate.hasLength &&
    startsWithBytes(candidate.payload, 'Exif\u0000\u0000')
  ) {
    index += 1;
  }
  return index;
}

export function extendedChunkPayload(
  guid: string,
  totalLength: number,
  offset: number,
  data: Uint8Array
): Uint8Array {
  return concatBytes([
    asciiBytes(XMP_EXTENDED_HEADER),
    asciiBytes(guid),
    uint32(totalLength),
    uint32(offset),
    data,
  ]);
}
