import type {Limits, Result} from '../core/model.ts';

import {DEFAULT_LIMITS} from '../core/limits.ts';
import {errorResult, ok} from '../core/result.ts';
import {parseJpeg} from './jpeg-parse.ts';
import {MAX_JPEG_SEGMENT_PAYLOAD, isJpegLengthMarker} from './jpeg-types.ts';

export type JpegSpliceEdit =
  | {op: 'replace'; index: number; payload: Uint8Array}
  | {op: 'remove'; index: number}
  | {
      op: 'insert';
      beforeIndex: number;
      marker: number;
      payload: Uint8Array;
      fillBytes?: number;
    };

interface NormalizedInsert {
  marker: number;
  payload: Uint8Array;
  fillBytes: number;
}

/**
 * Encodes a length-bearing JPEG marker segment. `fillBytes` is the number of
 * leading 0xFF bytes before the marker code, including the required marker
 * prefix.
 */
export function encodeJpegSegment(
  marker: number,
  payload: Uint8Array,
  fillBytes = 1
): Result<Uint8Array> {
  if (!isJpegLengthMarker(marker)) {
    return errorResult(
      'JPEG_SPLICE_INVALID',
      `Marker 0x${marker.toString(16)} is not a length-bearing JPEG marker.`
    );
  }
  if (!Number.isSafeInteger(fillBytes) || fillBytes < 1) {
    return errorResult(
      'JPEG_SPLICE_INVALID',
      'JPEG fill byte count must be a positive safe integer.'
    );
  }
  if (payload.byteLength > MAX_JPEG_SEGMENT_PAYLOAD) {
    return errorResult(
      'METADATA_TOO_LARGE',
      `JPEG segment payload is ${payload.byteLength} bytes; the marker limit is ${MAX_JPEG_SEGMENT_PAYLOAD}.`
    );
  }
  const total = fillBytes + 3 + payload.byteLength;
  if (!Number.isSafeInteger(total)) {
    return errorResult(
      'JPEG_SPLICE_INVALID',
      'JPEG encoded segment size overflows a safe integer.'
    );
  }
  const segment = new Uint8Array(total);
  segment.fill(0xff, 0, fillBytes);
  segment[fillBytes] = marker;
  const length = payload.byteLength + 2;
  segment[fillBytes + 1] = length >>> 8;
  segment[fillBytes + 2] = length & 0xff;
  segment.set(payload, fillBytes + 3);
  return ok(segment);
}

function validateMarkerIndex(index: number, markerCount: number): Result<void> {
  if (!Number.isInteger(index) || index < 0 || index >= markerCount) {
    return errorResult(
      'JPEG_SPLICE_INVALID',
      `JPEG marker index ${index} is out of range.`
    );
  }
  return ok(undefined);
}

function isSafePositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/**
 * Applies replace, remove and insert edits to the original marker indices and
 * returns new bytes. Untouched markers, scan data, tables and trailing bytes
 * are copied byte-for-byte; the output is re-parsed before it is returned.
 */
export function spliceJpeg(
  input: Uint8Array,
  edits: ReadonlyArray<JpegSpliceEdit>,
  limits: Limits = DEFAULT_LIMITS
): Result<Uint8Array> {
  if (edits.length > limits.maxPlanOperations) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `JPEG splice has ${edits.length} edits; maxPlanOperations is ${limits.maxPlanOperations}.`
    );
  }
  const parsed = parseJpeg(input, limits);
  if (!parsed.ok) {
    return parsed;
  }
  const structure = parsed.value;
  const markers = structure.markers;
  const replaceByIndex = new Map<number, Uint8Array>();
  const removeIndexes = new Set<number>();
  const insertsByBefore = new Map<number, Array<NormalizedInsert>>();
  let insertCount = 0;
  let addedBytes = 0;
  let outputLength = input.byteLength;

  for (const edit of edits) {
    if (edit.op === 'replace') {
      const indexCheck = validateMarkerIndex(edit.index, markers.length);
      if (!indexCheck.ok) {
        return indexCheck;
      }
      const marker = markers[edit.index]!;
      if (!marker.hasLength) {
        return errorResult(
          'JPEG_SPLICE_INVALID',
          `JPEG marker index ${edit.index} is a standalone marker and cannot be replaced.`
        );
      }
      if (removeIndexes.has(edit.index) || replaceByIndex.has(edit.index)) {
        return errorResult(
          'JPEG_SPLICE_INVALID',
          `JPEG marker index ${edit.index} has more than one edit.`
        );
      }
      if (edit.payload.byteLength > MAX_JPEG_SEGMENT_PAYLOAD) {
        return errorResult(
          'METADATA_TOO_LARGE',
          `JPEG segment payload is ${edit.payload.byteLength} bytes; the marker limit is ${MAX_JPEG_SEGMENT_PAYLOAD}.`
        );
      }
      const newSize = marker.fillBytes + 3 + edit.payload.byteLength;
      addedBytes += newSize;
      outputLength += newSize - (marker.end - marker.start);
      replaceByIndex.set(edit.index, edit.payload);
    } else if (edit.op === 'remove') {
      const indexCheck = validateMarkerIndex(edit.index, markers.length);
      if (!indexCheck.ok) {
        return indexCheck;
      }
      const marker = markers[edit.index]!;
      if (!marker.hasLength) {
        return errorResult(
          'JPEG_SPLICE_INVALID',
          `JPEG marker index ${edit.index} is a standalone marker and cannot be removed.`
        );
      }
      if (removeIndexes.has(edit.index) || replaceByIndex.has(edit.index)) {
        return errorResult(
          'JPEG_SPLICE_INVALID',
          `JPEG marker index ${edit.index} has more than one edit.`
        );
      }
      removeIndexes.add(edit.index);
      outputLength -= marker.end - marker.start;
    } else if (edit.op === 'insert') {
      if (
        !Number.isInteger(edit.beforeIndex) ||
        edit.beforeIndex <= 0 ||
        edit.beforeIndex >= markers.length
      ) {
        return errorResult(
          'JPEG_SPLICE_INVALID',
          `JPEG insertion position ${edit.beforeIndex} must be after SOI and no later than EOI.`
        );
      }
      if (!isJpegLengthMarker(edit.marker)) {
        return errorResult(
          'JPEG_SPLICE_INVALID',
          `Marker 0x${edit.marker.toString(16)} is not a length-bearing JPEG marker.`
        );
      }
      if (edit.payload.byteLength > MAX_JPEG_SEGMENT_PAYLOAD) {
        return errorResult(
          'METADATA_TOO_LARGE',
          `JPEG segment payload is ${edit.payload.byteLength} bytes; the marker limit is ${MAX_JPEG_SEGMENT_PAYLOAD}.`
        );
      }
      const fillBytes = edit.fillBytes ?? 1;
      if (!isSafePositiveInteger(fillBytes)) {
        return errorResult(
          'JPEG_SPLICE_INVALID',
          'JPEG fill byte count must be a positive safe integer.'
        );
      }
      const newSize = fillBytes + 3 + edit.payload.byteLength;
      if (!Number.isSafeInteger(newSize)) {
        return errorResult(
          'LIMIT_EXCEEDED',
          'JPEG inserted segment size overflows a safe integer.'
        );
      }
      const inserts = insertsByBefore.get(edit.beforeIndex) ?? [];
      inserts.push({
        marker: edit.marker,
        payload: edit.payload,
        fillBytes,
      });
      insertsByBefore.set(edit.beforeIndex, inserts);
      insertCount += 1;
      addedBytes += newSize;
      outputLength += newSize;
    }
    if (
      !Number.isSafeInteger(addedBytes) ||
      !Number.isSafeInteger(outputLength)
    ) {
      return errorResult(
        'LIMIT_EXCEEDED',
        'JPEG splice byte counts overflow a safe integer.'
      );
    }
  }

  if (outputLength < 0) {
    return errorResult(
      'JPEG_SPLICE_INVALID',
      'JPEG splice output size is negative.'
    );
  }
  if (outputLength > limits.maxOutputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `JPEG output would be ${outputLength} bytes; maxOutputBytes is ${limits.maxOutputBytes}.`
    );
  }
  if (addedBytes > limits.maxAddedMetadataBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `JPEG splice adds ${addedBytes} bytes; maxAddedMetadataBytes is ${limits.maxAddedMetadataBytes}.`
    );
  }
  const outputMarkerCount = markers.length - removeIndexes.size + insertCount;
  if (outputMarkerCount > limits.maxContainerEntries) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `JPEG output markers would be ${outputMarkerCount}; maxContainerEntries is ${limits.maxContainerEntries}.`
    );
  }

  const parts: Array<Uint8Array> = [];
  for (let markerIndex = 0; markerIndex < markers.length; markerIndex += 1) {
    const marker = markers[markerIndex]!;
    const inserts = insertsByBefore.get(markerIndex);
    if (inserts) {
      for (const insert of inserts) {
        const encoded = encodeJpegSegment(
          insert.marker,
          insert.payload,
          insert.fillBytes
        );
        if (!encoded.ok) {
          return encoded;
        }
        parts.push(encoded.value);
      }
    }
    if (!removeIndexes.has(markerIndex)) {
      const replacement = replaceByIndex.get(markerIndex);
      if (replacement !== undefined) {
        const encoded = encodeJpegSegment(
          marker.marker,
          replacement,
          marker.fillBytes
        );
        if (!encoded.ok) {
          return encoded;
        }
        parts.push(encoded.value);
      } else {
        parts.push(input.subarray(marker.start, marker.end));
      }
    }
    if (markerIndex < markers.length - 1) {
      const nextMarker = markers[markerIndex + 1]!;
      parts.push(input.subarray(marker.end, nextMarker.start));
    } else {
      parts.push(input.subarray(marker.end, input.byteLength));
    }
  }

  const actualLength = parts.reduce(
    (total, part) => total + part.byteLength,
    0
  );
  if (actualLength !== outputLength) {
    return errorResult(
      'JPEG_SPLICE_INVALID',
      'JPEG splice output length does not match its planned size.'
    );
  }
  const output = new Uint8Array(outputLength);
  let writeOffset = 0;
  for (const part of parts) {
    output.set(part, writeOffset);
    writeOffset += part.byteLength;
  }

  const verificationLimits: Limits = {
    ...limits,
    maxInputBytes: Math.max(limits.maxInputBytes, output.byteLength),
  };
  const verified = parseJpeg(output, verificationLimits);
  if (!verified.ok) {
    return verified;
  }
  return ok(output);
}

export function replaceJpegSegment(
  input: Uint8Array,
  index: number,
  payload: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<Uint8Array> {
  return spliceJpeg(input, [{op: 'replace', index, payload}], limits);
}

export function insertJpegSegment(
  input: Uint8Array,
  beforeIndex: number,
  marker: number,
  payload: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<Uint8Array> {
  return spliceJpeg(
    input,
    [{op: 'insert', beforeIndex, marker, payload}],
    limits
  );
}

export function removeJpegSegment(
  input: Uint8Array,
  index: number,
  limits: Limits = DEFAULT_LIMITS
): Result<Uint8Array> {
  return spliceJpeg(input, [{op: 'remove', index}], limits);
}

export function removeJpegTrailingData(
  input: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<Uint8Array> {
  const parsed = parseJpeg(input, limits);
  if (!parsed.ok) {
    return parsed;
  }
  const eoiMarker = parsed.value.markers[parsed.value.eoiMarkerIndex]!;
  return ok(input.slice(0, eoiMarker.end));
}
