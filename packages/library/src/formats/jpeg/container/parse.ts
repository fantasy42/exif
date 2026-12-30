import type {Limits, Result} from '../../../core/contracts/model.ts';
import type {JpegFile, JpegFrame, JpegMarker, JpegScan} from './types.ts';

import {errorResult, ok} from '../../../core/contracts/result.ts';
import {
  DEFAULT_LIMITS,
  consumeEntry,
  createBudget,
} from '../../../core/primitives/limits.ts';
import {
  JPEG_MARKER_EOI,
  JPEG_MARKER_SOF0,
  JPEG_MARKER_SOF2,
  JPEG_MARKER_SOI,
  JPEG_MARKER_SOS,
  isJpegFrameMarker,
  isJpegStandaloneMarker,
} from './types.ts';

const JPEG_XL_CONTAINER_SIGNATURE = [
  0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a,
];

function isJpegXl(bytes: Uint8Array): boolean {
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0x0a) {
    return true;
  }
  return (
    bytes.byteLength >= JPEG_XL_CONTAINER_SIGNATURE.length &&
    JPEG_XL_CONTAINER_SIGNATURE.every((byte, index) => bytes[index] === byte)
  );
}

function readUint16(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function frameMarkerName(marker: number): string {
  switch (marker) {
    case 0xc1:
      return 'SOF1 extended sequential';
    case 0xc3:
      return 'SOF3 lossless';
    case 0xc5:
      return 'SOF5 differential sequential';
    case 0xc6:
      return 'SOF6 differential progressive';
    case 0xc7:
      return 'SOF7 differential lossless';
    case 0xc9:
      return 'SOF9 arithmetic sequential';
    case 0xca:
      return 'SOF10 arithmetic progressive';
    case 0xcb:
      return 'SOF11 arithmetic lossless';
    case 0xcd:
      return 'SOF13 differential arithmetic sequential';
    case 0xce:
      return 'SOF14 differential arithmetic progressive';
    case 0xcf:
      return 'SOF15 differential arithmetic lossless';
    default:
      return `0x${marker.toString(16)}`;
  }
}

/**
 * Parses the JPEG 1 marker stream for 8-bit baseline and progressive Huffman
 * files. Accepted variants return the marker and scan ranges without copying;
 * unsupported variants and malformed containers return a Result error.
 */
export function parseJpeg(
  bytes: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<JpegFile> {
  if (bytes.byteLength > limits.maxInputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `JPEG input is ${bytes.byteLength} bytes; maxInputBytes is ${limits.maxInputBytes}.`
    );
  }
  if (isJpegXl(bytes)) {
    return errorResult(
      'UNSUPPORTED_FEATURE',
      'JPEG XL is outside the supported JPEG 1 variant boundary.'
    );
  }
  if (
    bytes.byteLength < 2 ||
    bytes[0] !== 0xff ||
    bytes[1] !== JPEG_MARKER_SOI
  ) {
    return errorResult(
      'JPEG_INVALID',
      'JPEG input must start with the SOI marker (FFD8).'
    );
  }

  const budget = createBudget(limits);
  const markers: Array<JpegMarker> = [];
  const scans: Array<JpegScan> = [];
  const consumedSoi = consumeEntry(budget);
  if (!consumedSoi.ok) {
    return consumedSoi;
  }
  markers.push({
    marker: JPEG_MARKER_SOI,
    start: 0,
    fillBytes: 1,
    codeOffset: 1,
    hasLength: false,
    payloadStart: 2,
    payloadEnd: 2,
    end: 2,
    payload: bytes.subarray(2, 2),
  });

  let cursor = 2;
  let frame: JpegFrame | undefined;
  let eoiMarkerIndex = -1;

  while (cursor < bytes.byteLength) {
    const markerStart = cursor;
    if (bytes[cursor] !== 0xff) {
      return errorResult(
        'JPEG_INVALID',
        `Expected a JPEG marker at byte ${cursor}.`
      );
    }
    while (cursor < bytes.byteLength && bytes[cursor] === 0xff) {
      cursor += 1;
    }
    if (cursor >= bytes.byteLength) {
      return errorResult(
        'JPEG_INVALID',
        'JPEG marker is truncated after its fill bytes.'
      );
    }
    const markerCode = bytes[cursor]!;
    cursor += 1;
    if (markerCode === 0x00) {
      return errorResult(
        'JPEG_INVALID',
        'A stuffed zero byte appears outside entropy-coded scan data.'
      );
    }
    const codeOffset = cursor - 1;
    const fillBytes = codeOffset - markerStart;
    const consumedMarker = consumeEntry(budget);
    if (!consumedMarker.ok) {
      return consumedMarker;
    }
    if (markerCode === JPEG_MARKER_SOI) {
      return errorResult('JPEG_INVALID', 'SOI appears more than once.');
    }
    const markerIndex = markers.length;

    if (isJpegStandaloneMarker(markerCode)) {
      markers.push({
        marker: markerCode,
        start: markerStart,
        fillBytes,
        codeOffset,
        hasLength: false,
        payloadStart: cursor,
        payloadEnd: cursor,
        end: cursor,
        payload: bytes.subarray(cursor, cursor),
      });
      if (markerCode === JPEG_MARKER_EOI) {
        eoiMarkerIndex = markerIndex;
        break;
      }
      continue;
    }

    if (cursor + 2 > bytes.byteLength) {
      return errorResult('JPEG_INVALID', 'JPEG segment length is truncated.');
    }
    const length = readUint16(bytes, cursor);
    if (length < 2) {
      return errorResult(
        'JPEG_INVALID',
        `JPEG segment length ${length} is less than 2.`
      );
    }
    const payloadStart = cursor + 2;
    const payloadEnd = cursor + length;
    if (payloadEnd > bytes.byteLength) {
      return errorResult(
        'JPEG_INVALID',
        `JPEG segment length ${length} exceeds the remaining input.`
      );
    }
    const payload = bytes.subarray(payloadStart, payloadEnd);
    markers.push({
      marker: markerCode,
      start: markerStart,
      fillBytes,
      codeOffset,
      hasLength: true,
      length,
      payloadStart,
      payloadEnd,
      end: payloadEnd,
      payload,
    });
    cursor = payloadEnd;

    if (isJpegFrameMarker(markerCode)) {
      if (markerCode !== JPEG_MARKER_SOF0 && markerCode !== JPEG_MARKER_SOF2) {
        return errorResult(
          'UNSUPPORTED_FEATURE',
          `JPEG frame marker ${frameMarkerName(markerCode)} is outside the supported SOF0/SOF2 8-bit Huffman boundary.`
        );
      }
      if (frame !== undefined) {
        return errorResult(
          'JPEG_INVALID',
          'JPEG contains more than one frame header.'
        );
      }
      if (payload.byteLength < 6 || payload[5] === 0) {
        return errorResult(
          'JPEG_INVALID',
          'SOF payload is truncated or has no components.'
        );
      }
      const componentCount = payload[5]!;
      if (payload.byteLength !== 6 + 3 * componentCount) {
        return errorResult(
          'JPEG_INVALID',
          'SOF length does not match its component count.'
        );
      }
      const precision = payload[0]!;
      if (precision !== 8) {
        return errorResult(
          'UNSUPPORTED_FEATURE',
          `JPEG sample precision ${precision} bits is outside the supported 8-bit boundary.`
        );
      }
      frame = {
        sofMarker: markerCode,
        variant: markerCode === JPEG_MARKER_SOF0 ? 'baseline' : 'progressive',
        precision: 8,
        height: readUint16(payload, 1),
        width: readUint16(payload, 3),
        componentCount,
      };
      continue;
    }

    if (markerCode === 0xcc) {
      return errorResult(
        'UNSUPPORTED_FEATURE',
        'Arithmetic-coded JPEG (DAC) is outside the supported variant boundary.'
      );
    }
    if (markerCode === 0xde) {
      return errorResult(
        'UNSUPPORTED_FEATURE',
        'Hierarchical JPEG (DHP) is outside the supported variant boundary.'
      );
    }
    if (markerCode === 0xdf) {
      return errorResult(
        'UNSUPPORTED_FEATURE',
        'Hierarchical JPEG (EXP) is outside the supported variant boundary.'
      );
    }
    if (markerCode !== JPEG_MARKER_SOS) {
      continue;
    }

    if (frame === undefined) {
      return errorResult(
        'JPEG_INVALID',
        'SOS appears before the JPEG frame header.'
      );
    }
    if (payload.byteLength < 1) {
      return errorResult('JPEG_INVALID', 'SOS payload is truncated.');
    }
    const scanComponentCount = payload[0]!;
    if (scanComponentCount < 1 || scanComponentCount > 4) {
      return errorResult(
        'JPEG_INVALID',
        'SOS component count is outside the supported 1 to 4 range.'
      );
    }
    if (payload.byteLength !== 4 + 2 * scanComponentCount) {
      return errorResult(
        'JPEG_INVALID',
        'SOS length does not match its component count.'
      );
    }

    const scanStart = payloadEnd;
    let scanCursor = payloadEnd;
    let restartMarkerCount = 0;
    let markerFound = false;
    while (scanCursor < bytes.byteLength) {
      if (bytes[scanCursor] !== 0xff) {
        scanCursor += 1;
        continue;
      }
      const markerPrefixStart = scanCursor;
      let next = scanCursor + 1;
      while (next < bytes.byteLength && bytes[next] === 0xff) {
        next += 1;
      }
      if (next >= bytes.byteLength) {
        return errorResult(
          'JPEG_INVALID',
          'JPEG scan data is truncated before its next marker.'
        );
      }
      const nextCode = bytes[next]!;
      if (nextCode === 0x00) {
        scanCursor = next + 1;
        continue;
      }
      if (nextCode >= 0xd0 && nextCode <= 0xd7) {
        restartMarkerCount += 1;
        scanCursor = next + 1;
        continue;
      }
      scanCursor = markerPrefixStart;
      markerFound = true;
      break;
    }
    if (!markerFound) {
      return errorResult(
        'JPEG_INVALID',
        'JPEG scan data is not terminated by a marker (missing EOI).'
      );
    }
    if (scanCursor === scanStart) {
      return errorResult(
        'JPEG_INVALID',
        'JPEG scan contains no entropy-coded data.'
      );
    }
    scans.push({
      sosMarkerIndex: markerIndex,
      start: scanStart,
      end: scanCursor,
      restartMarkerCount,
    });
    cursor = scanCursor;
  }

  if (eoiMarkerIndex === -1) {
    return errorResult('JPEG_INVALID', 'JPEG has no EOI marker.');
  }
  if (frame === undefined) {
    return errorResult('JPEG_INVALID', 'JPEG has no supported frame header.');
  }
  if (scans.length === 0) {
    return errorResult('JPEG_INVALID', 'JPEG has no scan.');
  }
  const eoiMarker = markers[eoiMarkerIndex]!;
  return ok({
    bytes,
    markers,
    scans,
    frame,
    eoiMarkerIndex,
    trailingStart: eoiMarker.end,
    trailing: bytes.subarray(eoiMarker.end),
  });
}
