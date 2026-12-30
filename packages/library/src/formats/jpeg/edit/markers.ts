import type {Result} from '../../../core/contracts/model.ts';
import type {JpegFile} from '../container/types.ts';

import {errorResult, ok} from '../../../core/contracts/result.ts';
import {startsWithBytes} from '../../../core/primitives/bytes.ts';
import {JPEG_MARKER_APP0, JPEG_MARKER_APP1} from '../container/types.ts';

export interface MarkerEdit {
  kind: 'replace' | 'remove';
  payload?: Uint8Array;
}

export interface InsertEdit {
  beforeIndex: number;
  marker: number;
  payload: Uint8Array;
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
