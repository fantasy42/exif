import type {Result} from '../../core/contracts/model.ts';
import type {TiffByteOrder, TiffEntry, TiffIfd} from './types.ts';

import {errorResult, ok} from '../../core/contracts/result.ts';
import {TIFF_TYPE_SIZES} from './types.ts';

export interface ByteRange {
  start: number;
  end: number;
}

export interface PreparedEntry {
  tag: number;
  type: number;
  count: number;
  inline: boolean;
  valueOffset: number;
  rawEntry?: Uint8Array;
  valueBytes?: Uint8Array;
  oldExternalRange?: ByteRange;
}

export interface PreparedIfd {
  old?: TiffIfd;
  newOffset: number;
  entries: Array<PreparedEntry>;
  nextOffset: number;
  created?: {parentOldOffset: number; pointerTag: number};
}

export function bytesEqual(
  left: Uint8Array | null | undefined,
  right: Uint8Array | null | undefined
): boolean {
  if (left === null || left === undefined) {
    return right === null || right === undefined;
  }
  if (right === null || right === undefined || left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

export function indexEntriesByTag(
  entries: ReadonlyArray<TiffEntry>
): Map<number, TiffEntry> {
  const byTag = new Map<number, TiffEntry>();
  for (const entry of entries) {
    if (!byTag.has(entry.tag)) {
      byTag.set(entry.tag, entry);
    }
  }
  return byTag;
}

export function directoryEntryBytes(
  bytes: Uint8Array,
  ifdOffset: number,
  index: number
): Uint8Array {
  const start = ifdOffset + 2 + index * 12;
  return bytes.subarray(start, start + 12);
}

export function entryRawBytes(
  tag: number,
  type: number,
  count: number,
  valueField: Uint8Array,
  byteOrder: TiffByteOrder
): Uint8Array {
  const little = byteOrder === 'little';
  const result = new Uint8Array(12);
  const view = new DataView(result.buffer);
  view.setUint16(0, tag, little);
  view.setUint16(2, type, little);
  view.setUint32(4, count, little);
  result.set(valueField.subarray(0, 4), 8);
  return result;
}

export function encodeEntryValue(
  type: number,
  valueBytes: Uint8Array
): Result<{count: number; inline: boolean}> {
  const size = TIFF_TYPE_SIZES[type];
  if (size === undefined) {
    return errorResult(
      'TIFF_TYPE_UNKNOWN',
      `TIFF field type ${type} is unknown.`
    );
  }
  if (valueBytes.length % size !== 0) {
    return errorResult(
      'TIFF_VALUE_INVALID',
      'Value length is not a multiple of the TIFF field type size.'
    );
  }
  return ok({count: valueBytes.length / size, inline: valueBytes.length <= 4});
}
