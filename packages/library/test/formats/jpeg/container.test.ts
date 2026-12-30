import type {JpegFile} from '../../../src/formats/jpeg/container/index.ts';

import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {describe, expect, test} from 'vite-plus/test';

import {DEFAULT_LIMITS} from '../../../src/core/primitives/limits.ts';
import {
  JPEG_MARKER_APP0,
  JPEG_MARKER_APP1,
  JPEG_MARKER_APP11,
  JPEG_MARKER_COM,
  JPEG_MARKER_DHT,
  JPEG_MARKER_DQT,
  JPEG_MARKER_EOI,
  JPEG_MARKER_SOF0,
  JPEG_MARKER_SOF2,
  JPEG_MARKER_SOI,
  JPEG_MARKER_SOS,
  MAX_JPEG_SEGMENT_PAYLOAD,
  encodeJpegSegment,
  insertJpegSegment,
  parseJpeg,
  removeJpegSegment,
  removeJpegTrailingData,
  replaceJpegSegment,
  spliceJpeg,
} from '../../../src/formats/jpeg/container/index.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const FIXTURE_DIRECTORY = join(
  import.meta.dirname,
  '..',
  '..',
  'fixtures',
  'files'
);

function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURE_DIRECTORY, name)));
}

function bytes(...values: Array<number>): Uint8Array {
  return Uint8Array.from(values);
}

function concat(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const output = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    output.set(part, cursor);
    cursor += part.byteLength;
  }
  return output;
}

function segment(
  marker: number,
  payload: Uint8Array,
  fillBytes = 1
): Uint8Array {
  const encoded = encodeJpegSegment(marker, payload, fillBytes);
  if (!encoded.ok) {
    throw new Error(encoded.error.message);
  }
  return encoded.value;
}

function patternedBytes(length: number, seed: number): Uint8Array {
  return Uint8Array.from({length}, (_, index) => (seed + index * 13) & 0xff);
}

function makeSofPayload(
  precision = 8,
  width = 3,
  height = 2,
  componentCount = 1
): Uint8Array {
  const payload = new Uint8Array(6 + 3 * componentCount);
  payload[0] = precision;
  payload[1] = height >>> 8;
  payload[2] = height & 0xff;
  payload[3] = width >>> 8;
  payload[4] = width & 0xff;
  payload[5] = componentCount;
  for (let index = 0; index < componentCount; index += 1) {
    payload[6 + index * 3] = index + 1;
    payload[7 + index * 3] = 0x11;
    payload[8 + index * 3] = 0;
  }
  return payload;
}

function makeSosPayload(
  componentCount = 1,
  spectralStart = 0,
  spectralEnd = 63,
  approximation = 0
): Uint8Array {
  const payload = new Uint8Array(4 + 2 * componentCount);
  payload[0] = componentCount;
  for (let index = 0; index < componentCount; index += 1) {
    payload[1 + index * 2] = index + 1;
    payload[2 + index * 2] = 0;
  }
  payload[1 + 2 * componentCount] = spectralStart;
  payload[2 + 2 * componentCount] = spectralEnd;
  payload[3 + 2 * componentCount] = approximation;
  return payload;
}

const JFIF_PAYLOAD = bytes(
  0x4a,
  0x46,
  0x49,
  0x46,
  0,
  1,
  1,
  0,
  0,
  1,
  0,
  1,
  0,
  0
);
const DQT_SEGMENT = segment(JPEG_MARKER_DQT, patternedBytes(65, 0x11));
const DHT_SEGMENT = segment(JPEG_MARKER_DHT, patternedBytes(20, 0x22));
const BASELINE_SOF_SEGMENT = segment(
  JPEG_MARKER_SOF0,
  makeSofPayload(8, 3, 2, 1)
);
const BASELINE_SOS_SEGMENT = segment(
  JPEG_MARKER_SOS,
  makeSosPayload(1, 0, 63, 0)
);
const BASELINE_SCAN_DATA = bytes(
  0x12,
  0x34,
  0xff,
  0x00,
  0x56,
  0x9a,
  0x78,
  0xff,
  0xd0,
  0x9b
);

function buildBaseline(
  options: {
    beforeSof?: ReadonlyArray<Uint8Array>;
    beforeSos?: ReadonlyArray<Uint8Array>;
    scanData?: Uint8Array;
    trailing?: Uint8Array;
  } = {}
): Uint8Array {
  return concat([
    bytes(0xff, JPEG_MARKER_SOI),
    segment(JPEG_MARKER_APP0, JFIF_PAYLOAD),
    ...(options.beforeSof ?? []),
    DQT_SEGMENT,
    BASELINE_SOF_SEGMENT,
    DHT_SEGMENT,
    ...(options.beforeSos ?? []),
    BASELINE_SOS_SEGMENT,
    options.scanData ?? BASELINE_SCAN_DATA,
    bytes(0xff, JPEG_MARKER_EOI),
    ...(options.trailing === undefined ? [] : [options.trailing]),
  ]);
}

function buildProgressive(): Uint8Array {
  return concat([
    bytes(0xff, JPEG_MARKER_SOI),
    segment(JPEG_MARKER_APP0, JFIF_PAYLOAD),
    segment(JPEG_MARKER_APP1, bytes(0x45, 0x78, 0x69, 0x66, 0, 0, 1, 2, 3)),
    DQT_SEGMENT,
    segment(JPEG_MARKER_SOF2, makeSofPayload(8, 4, 4, 1)),
    DHT_SEGMENT,
    segment(JPEG_MARKER_SOS, makeSosPayload(1, 0, 0, 0)),
    bytes(0xaa, 0xff, 0x00, 0xbb, 0xff, 0xd0, 0xcc),
    DHT_SEGMENT,
    segment(JPEG_MARKER_SOS, makeSosPayload(1, 1, 63, 0)),
    bytes(0xdd, 0xff, 0xd1, 0xee),
    bytes(0xff, JPEG_MARKER_EOI),
  ]);
}

function markerIndex(
  structure: JpegFile,
  marker: number,
  occurrence = 0
): number {
  let seen = 0;
  for (let index = 0; index < structure.markers.length; index += 1) {
    if (structure.markers[index]!.marker === marker) {
      if (seen === occurrence) {
        return index;
      }
      seen += 1;
    }
  }
  throw new Error(`Marker 0x${marker.toString(16)} not found.`);
}

function parseOk(input: Uint8Array): JpegFile {
  const parsed = parseJpeg(input);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value;
}

function expectErrorCode(
  result: {ok: boolean; error?: {code: string}},
  code: string,
  label: string
): void {
  if (result.ok) {
    throw new Error(`${label} was accepted unexpectedly.`);
  }
  expect(result.error?.code, label).toBe(code);
}

describe('JPEG container parsing', () => {
  test('parses baseline markers, fill bytes, TEM, repeated segments and trailing bytes', () => {
    const scanData = bytes(
      0x12,
      0x34,
      0xff,
      0x00,
      0x56,
      0xac,
      0x78,
      0xff,
      0xd0,
      0x9a
    );
    const trailing = bytes(0xde, 0xad, 0xbe, 0xef);
    const input = concat([
      bytes(0xff, JPEG_MARKER_SOI),
      segment(JPEG_MARKER_APP0, JFIF_PAYLOAD),
      bytes(0xff, 0xff, 0x01),
      segment(0xe3, bytes(1, 2, 3), 3),
      segment(JPEG_MARKER_COM, encoder.encode('first comment')),
      segment(JPEG_MARKER_COM, encoder.encode('second comment')),
      segment(JPEG_MARKER_APP1, bytes(0x45, 0x78, 0x69, 0x66, 0, 0, 9, 9)),
      segment(0xbf, bytes(9, 8, 7)),
      DQT_SEGMENT,
      segment(JPEG_MARKER_SOF0, makeSofPayload(8, 3, 2, 1), 2),
      DHT_SEGMENT,
      BASELINE_SOS_SEGMENT,
      scanData,
      bytes(0xff, JPEG_MARKER_EOI),
      trailing,
    ]);
    const structure = parseOk(input);
    expect(structure.bytes).toBe(input);
    expect(structure.frame).toEqual({
      sofMarker: JPEG_MARKER_SOF0,
      variant: 'baseline',
      precision: 8,
      width: 3,
      height: 2,
      componentCount: 1,
    });
    expect(markerIndex(structure, JPEG_MARKER_SOI)).toBe(0);
    expect(
      structure.markers[markerIndex(structure, JPEG_MARKER_COM, 0)]!.payload
    ).toEqual(encoder.encode('first comment'));
    expect(
      structure.markers[markerIndex(structure, JPEG_MARKER_COM, 1)]!.payload
    ).toEqual(encoder.encode('second comment'));
    const unknown = structure.markers.find((marker) => marker.marker === 0xe3)!;
    expect(unknown.payload).toEqual(bytes(1, 2, 3));
    expect(unknown.fillBytes).toBe(3);
    const reserved = structure.markers.find(
      (marker) => marker.marker === 0xbf
    )!;
    expect(reserved.payload).toEqual(bytes(9, 8, 7));
    const tem = structure.markers.find((marker) => marker.marker === 0x01)!;
    expect(tem.hasLength).toBe(false);
    expect(tem.fillBytes).toBe(2);
    expect(tem.payload.byteLength).toBe(0);
    expect(
      structure.markers[markerIndex(structure, JPEG_MARKER_SOF0)]!.fillBytes
    ).toBe(2);
    expect(structure.scans).toHaveLength(1);
    expect(structure.scans[0]!.restartMarkerCount).toBe(1);
    expect(structure.scans[0]!.start).toBeGreaterThan(0);
    expect(structure.scans[0]!.end).toBeGreaterThan(structure.scans[0]!.start);
    expect(
      input.subarray(structure.scans[0]!.start, structure.scans[0]!.end)
    ).toEqual(scanData);
    expect(structure.trailing).toEqual(trailing);
    expect(structure.trailingStart).toBe(
      structure.markers[structure.eoiMarkerIndex]!.end
    );
  });

  test('parses progressive multi-scan layouts with tables between scans', () => {
    const input = buildProgressive();
    const structure = parseOk(input);
    expect(structure.frame.variant).toBe('progressive');
    expect(structure.frame.sofMarker).toBe(JPEG_MARKER_SOF2);
    expect(structure.scans).toHaveLength(2);
    const firstScan = structure.scans[0]!;
    const secondScan = structure.scans[1]!;
    expect(firstScan.end).toBeGreaterThan(firstScan.start);
    expect(secondScan.end).toBeGreaterThan(secondScan.start);
    expect(input.subarray(firstScan.start, firstScan.end)).toEqual(
      bytes(0xaa, 0xff, 0x00, 0xbb, 0xff, 0xd0, 0xcc)
    );
    expect(input.subarray(secondScan.start, secondScan.end)).toEqual(
      bytes(0xdd, 0xff, 0xd1, 0xee)
    );
    expect(firstScan.restartMarkerCount).toBe(1);
    expect(secondScan.restartMarkerCount).toBe(1);
    const sosIndexes = structure.markers
      .map((marker, index) => ({marker, index}))
      .filter((item) => item.marker.marker === JPEG_MARKER_SOS)
      .map((item) => item.index);
    expect(sosIndexes).toEqual([
      firstScan.sosMarkerIndex,
      secondScan.sosMarkerIndex,
    ]);
    const between = structure.markers.slice(sosIndexes[0]! + 1, sosIndexes[1]);
    expect(between.map((marker) => marker.marker)).toContain(JPEG_MARKER_DHT);
  });

  test('parses committed baseline, progressive, C2PA and trailing-residue fixtures', () => {
    const baseline = parseJpeg(readFixture('jpeg-baseline-plain.jpg'));
    expect(baseline.ok).toBe(true);
    if (baseline.ok) {
      expect(baseline.value.frame.variant).toBe('baseline');
      expect(baseline.value.trailing.byteLength).toBe(0);
    }
    const progressive = parseJpeg(
      readFixture('jpeg-progressive-xmp-iptc-com.jpg')
    );
    expect(progressive.ok).toBe(true);
    if (progressive.ok) {
      expect(progressive.value.frame.variant).toBe('progressive');
      expect(progressive.value.scans.length).toBeGreaterThan(1);
    }
    const signed = parseJpeg(readFixture('jpeg-c2pa-capture-signed.jpg'));
    expect(signed.ok).toBe(true);
    if (signed.ok) {
      expect(
        signed.value.markers.filter(
          (marker) => marker.marker === JPEG_MARKER_APP11
        ).length
      ).toBeGreaterThan(1);
      expect(signed.value.trailing.byteLength).toBe(0);
    }
    const trailing = parseJpeg(readFixture('jpeg-trailing-residue.jpg'));
    expect(trailing.ok).toBe(true);
    if (trailing.ok) {
      expect(trailing.value.trailing.byteLength).toBeGreaterThan(0);
      expect(trailing.value.trailing[0]).toBe(0xff);
      expect(trailing.value.trailing[1]).toBe(JPEG_MARKER_SOI);
    }
    const malformed = parseJpeg(
      readFixture('jpeg-malformed-truncated-exif.jpg')
    );
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.error.code).toBe('JPEG_INVALID');
    }
  });

  test('rejects unsupported variants with UNSUPPORTED_FEATURE', () => {
    const unsupportedSofMarkers = [
      0xc1, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
    ];
    for (const sofMarker of unsupportedSofMarkers) {
      const input = concat([
        bytes(0xff, JPEG_MARKER_SOI),
        DQT_SEGMENT,
        segment(sofMarker, makeSofPayload(8, 3, 2, 1)),
        DHT_SEGMENT,
        BASELINE_SOS_SEGMENT,
        BASELINE_SCAN_DATA,
        bytes(0xff, JPEG_MARKER_EOI),
      ]);
      const result = parseJpeg(input);
      expect(result.ok, `SOF 0x${sofMarker.toString(16)}`).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('UNSUPPORTED_FEATURE');
      }
    }
    for (const sofMarker of [JPEG_MARKER_SOF0, JPEG_MARKER_SOF2]) {
      const input = concat([
        bytes(0xff, JPEG_MARKER_SOI),
        DQT_SEGMENT,
        segment(sofMarker, makeSofPayload(12, 3, 2, 1)),
        DHT_SEGMENT,
        BASELINE_SOS_SEGMENT,
        BASELINE_SCAN_DATA,
        bytes(0xff, JPEG_MARKER_EOI),
      ]);
      const result = parseJpeg(input);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('UNSUPPORTED_FEATURE');
      }
    }
    for (const [marker, payload] of [
      [0xcc, bytes(0)],
      [0xde, bytes(0, 0, 0, 0)],
      [0xdf, bytes(0)],
    ] as const) {
      const input = buildBaseline({
        beforeSos: [segment(marker, payload)],
      });
      const result = parseJpeg(input);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('UNSUPPORTED_FEATURE');
      }
    }
    const jpegXlCodestream = bytes(0xff, 0x0a, 0x00, 0x01);
    const codestreamResult = parseJpeg(jpegXlCodestream);
    expect(codestreamResult.ok).toBe(false);
    if (!codestreamResult.ok) {
      expect(codestreamResult.error.code).toBe('UNSUPPORTED_FEATURE');
    }
    const jpegXlContainer = concat([
      bytes(
        0x00,
        0x00,
        0x00,
        0x0c,
        0x4a,
        0x58,
        0x4c,
        0x20,
        0x0d,
        0x0a,
        0x87,
        0x0a
      ),
      bytes(1, 2, 3),
    ]);
    const containerResult = parseJpeg(jpegXlContainer);
    expect(containerResult.ok).toBe(false);
    if (!containerResult.ok) {
      expect(containerResult.error.code).toBe('UNSUPPORTED_FEATURE');
    }
  });

  test('rejects truncated and malformed marker streams without throwing', () => {
    const baseline = buildBaseline();
    const cases: Array<{label: string; input: Uint8Array}> = [
      {label: 'empty input', input: bytes()},
      {label: 'one byte', input: bytes(0xff)},
      {label: 'SOI only', input: bytes(0xff, JPEG_MARKER_SOI)},
      {
        label: 'length below two',
        input: concat([
          bytes(0xff, JPEG_MARKER_SOI),
          bytes(0xff, JPEG_MARKER_APP1, 0x00, 0x01),
        ]),
      },
      {
        label: 'length zero',
        input: concat([
          bytes(0xff, JPEG_MARKER_SOI),
          bytes(0xff, JPEG_MARKER_APP1, 0x00, 0x00),
        ]),
      },
      {
        label: 'length beyond input',
        input: concat([
          bytes(0xff, JPEG_MARKER_SOI),
          bytes(0xff, JPEG_MARKER_APP1, 0x00, 0x20, 0x01),
        ]),
      },
      {
        label: 'truncated marker after fill',
        input: concat([bytes(0xff, JPEG_MARKER_SOI), bytes(0xff, 0xff)]),
      },
      {
        label: 'non-marker byte between segments',
        input: concat([
          bytes(0xff, JPEG_MARKER_SOI),
          bytes(0x00, 0xff, JPEG_MARKER_EOI),
        ]),
      },
      {
        label: 'stuffed zero outside scan',
        input: concat([
          bytes(0xff, JPEG_MARKER_SOI),
          bytes(0xff, 0x00, 0xff, JPEG_MARKER_EOI),
        ]),
      },
      {
        label: 'duplicate SOI',
        input: concat([
          bytes(0xff, JPEG_MARKER_SOI),
          bytes(0xff, JPEG_MARKER_SOI, 0xff, JPEG_MARKER_EOI),
        ]),
      },
      {
        label: 'truncated scan before EOI',
        input: baseline.slice(0, baseline.length - 1),
      },
      {
        label: 'truncated inside a segment',
        input: baseline.slice(0, 7),
      },
      {
        label: 'SOF length mismatch',
        input: concat([
          bytes(0xff, JPEG_MARKER_SOI),
          segment(JPEG_MARKER_SOF0, bytes(8, 0, 2, 0, 3, 1)),
          bytes(0xff, JPEG_MARKER_EOI),
        ]),
      },
      {
        label: 'SOS length mismatch',
        input: concat([
          bytes(0xff, JPEG_MARKER_SOI),
          DQT_SEGMENT,
          BASELINE_SOF_SEGMENT,
          DHT_SEGMENT,
          segment(JPEG_MARKER_SOS, bytes(1, 1, 0, 0, 63)),
          BASELINE_SCAN_DATA,
          bytes(0xff, JPEG_MARKER_EOI),
        ]),
      },
      {
        label: 'SOS before SOF',
        input: concat([
          bytes(0xff, JPEG_MARKER_SOI),
          DQT_SEGMENT,
          DHT_SEGMENT,
          BASELINE_SOS_SEGMENT,
          BASELINE_SCAN_DATA,
          bytes(0xff, JPEG_MARKER_EOI),
        ]),
      },
      {
        label: 'duplicate frame header',
        input: concat([
          bytes(0xff, JPEG_MARKER_SOI),
          DQT_SEGMENT,
          BASELINE_SOF_SEGMENT,
          BASELINE_SOF_SEGMENT,
          DHT_SEGMENT,
          BASELINE_SOS_SEGMENT,
          BASELINE_SCAN_DATA,
          bytes(0xff, JPEG_MARKER_EOI),
        ]),
      },
      {
        label: 'empty scan data',
        input: concat([
          bytes(0xff, JPEG_MARKER_SOI),
          DQT_SEGMENT,
          BASELINE_SOF_SEGMENT,
          DHT_SEGMENT,
          BASELINE_SOS_SEGMENT,
          bytes(0xff, JPEG_MARKER_EOI),
        ]),
      },
      {
        label: 'missing frame header',
        input: concat([
          bytes(0xff, JPEG_MARKER_SOI),
          DQT_SEGMENT,
          DHT_SEGMENT,
          bytes(0xff, JPEG_MARKER_EOI),
        ]),
      },
    ];
    for (const {label, input} of cases) {
      const result = parseJpeg(input);
      expectErrorCode(result, 'JPEG_INVALID', label);
    }
  });

  test('enforces parser and splice limits', () => {
    const input = buildBaseline();
    const inputLimit = parseJpeg(input, {
      ...DEFAULT_LIMITS,
      maxInputBytes: input.byteLength - 1,
    });
    expectErrorCode(inputLimit, 'LIMIT_EXCEEDED', 'input limit');
    const entryLimit = parseJpeg(input, {
      ...DEFAULT_LIMITS,
      maxContainerEntries: 3,
    });
    expectErrorCode(entryLimit, 'LIMIT_EXCEEDED', 'entry limit');

    const structure = parseOk(input);
    const liveMarkerCount = structure.markers.length;
    const limitInput = parseJpeg(input, {
      ...DEFAULT_LIMITS,
      maxContainerEntries: liveMarkerCount,
    });
    expect(limitInput.ok).toBe(true);
    const added = insertJpegSegment(
      input,
      structure.eoiMarkerIndex,
      JPEG_MARKER_APP1,
      bytes(1, 2, 3, 4, 5, 6, 7, 8),
      {...DEFAULT_LIMITS, maxContainerEntries: liveMarkerCount}
    );
    expectErrorCode(added, 'LIMIT_EXCEEDED', 'output entry limit');
    const outputLimit = insertJpegSegment(
      input,
      structure.eoiMarkerIndex,
      JPEG_MARKER_APP1,
      bytes(1, 2, 3, 4, 5, 6, 7, 8),
      {...DEFAULT_LIMITS, maxOutputBytes: input.byteLength}
    );
    expectErrorCode(outputLimit, 'LIMIT_EXCEEDED', 'output size limit');
    const addedLimit = insertJpegSegment(
      input,
      structure.eoiMarkerIndex,
      JPEG_MARKER_APP1,
      bytes(1, 2, 3, 4, 5, 6, 7, 8),
      {...DEFAULT_LIMITS, maxAddedMetadataBytes: 10}
    );
    expectErrorCode(addedLimit, 'LIMIT_EXCEEDED', 'added metadata limit');
    const operationLimit = spliceJpeg(
      input,
      [
        {
          op: 'insert',
          beforeIndex: structure.eoiMarkerIndex,
          marker: JPEG_MARKER_APP1,
          payload: bytes(1),
        },
        {
          op: 'insert',
          beforeIndex: structure.eoiMarkerIndex,
          marker: JPEG_MARKER_APP1,
          payload: bytes(2),
        },
      ],
      {...DEFAULT_LIMITS, maxPlanOperations: 1}
    );
    expectErrorCode(operationLimit, 'LIMIT_EXCEEDED', 'operation limit');
    const longInput = buildBaseline({
      beforeSof: [
        segment(
          JPEG_MARKER_APP1,
          Uint8Array.from({length: 20}, (_, index) => index)
        ),
      ],
    });
    const longStructure = parseOk(longInput);
    const app1Index = markerIndex(longStructure, JPEG_MARKER_APP1);
    const replaced = replaceJpegSegment(
      longInput,
      app1Index,
      Uint8Array.from({length: 21}, (_, index) => index),
      {...DEFAULT_LIMITS, maxAddedMetadataBytes: 1}
    );
    expect(replaced.ok).toBe(true);
  });
});

describe('JPEG splicing', () => {
  test('replaces, inserts and removes segments without changing scans or tables', () => {
    const input = buildBaseline({
      beforeSof: [
        segment(JPEG_MARKER_APP1, bytes(1, 2, 3)),
        segment(JPEG_MARKER_COM, encoder.encode('remove me')),
      ],
      beforeSos: [segment(JPEG_MARKER_APP1, bytes(4, 5, 6))],
      trailing: bytes(0xfa, 0xce),
    });
    const inputCopy = input.slice();
    const original = parseOk(input);
    const exifIndex = markerIndex(original, JPEG_MARKER_APP1, 0);
    const commentIndex = markerIndex(original, JPEG_MARKER_COM);
    const sosIndex = markerIndex(original, JPEG_MARKER_SOS);
    const dqtIndex = markerIndex(original, JPEG_MARKER_DQT);
    const dhtIndex = markerIndex(original, JPEG_MARKER_DHT);
    const sofIndex = markerIndex(original, JPEG_MARKER_SOF0);
    const dqtBefore = original.markers[dqtIndex]!.payload.slice();
    const dhtBefore = original.markers[dhtIndex]!.payload.slice();
    const sofBefore = original.markers[sofIndex]!.payload.slice();
    const sosBefore = original.markers[sosIndex]!.payload.slice();
    const scanBefore = input.slice(
      original.scans[0]!.start,
      original.scans[0]!.end
    );
    const trailingBefore = original.trailing.slice();

    const result = spliceJpeg(input, [
      {op: 'replace', index: exifIndex, payload: bytes(7, 8, 9, 10)},
      {op: 'remove', index: commentIndex},
      {
        op: 'insert',
        beforeIndex: sosIndex,
        marker: JPEG_MARKER_APP1,
        payload: encoder.encode('inserted first'),
      },
      {
        op: 'insert',
        beforeIndex: sosIndex,
        marker: 0xe3,
        payload: bytes(0xaa, 0xbb),
        fillBytes: 2,
      },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const output = result.value;
    expect(output).not.toBe(input);
    expect(input).toEqual(inputCopy);
    const structure = parseOk(output);
    expect(structure.trailing).toEqual(trailingBefore);
    expect(structure.scans).toHaveLength(original.scans.length);
    const scanAfter = output.slice(
      structure.scans[0]!.start,
      structure.scans[0]!.end
    );
    expect(scanAfter).toEqual(scanBefore);
    expect(structure.scans[0]!.restartMarkerCount).toBe(
      original.scans[0]!.restartMarkerCount
    );
    const outputDqt =
      structure.markers[markerIndex(structure, JPEG_MARKER_DQT)]!;
    const outputDht =
      structure.markers[markerIndex(structure, JPEG_MARKER_DHT)]!;
    const outputSof =
      structure.markers[markerIndex(structure, JPEG_MARKER_SOF0)]!;
    const outputSos =
      structure.markers[markerIndex(structure, JPEG_MARKER_SOS)]!;
    expect(outputDqt.payload).toEqual(dqtBefore);
    expect(outputDht.payload).toEqual(dhtBefore);
    expect(outputSof.payload).toEqual(sofBefore);
    expect(outputSos.payload).toEqual(sosBefore);
    expect(
      structure.markers.some(
        (marker) =>
          marker.marker === JPEG_MARKER_COM &&
          decoder.decode(marker.payload) === 'remove me'
      )
    ).toBe(false);
    const firstApp1Index = markerIndex(structure, JPEG_MARKER_APP1, 0);
    expect(structure.markers[firstApp1Index]!.payload).toEqual(
      bytes(7, 8, 9, 10)
    );
    const inserted = structure.markers.filter(
      (marker) =>
        marker.marker === 0xe3 ||
        (marker.marker === JPEG_MARKER_APP1 &&
          decoder.decode(marker.payload) === 'inserted first')
    );
    expect(inserted).toHaveLength(2);
    const insertPositions = structure.markers
      .map((marker, index) => ({marker, index}))
      .filter((item) =>
        inserted.some((candidate) => candidate.start === item.marker.start)
      );
    const originalSosIndex = markerIndex(structure, JPEG_MARKER_SOS);
    for (const item of insertPositions) {
      expect(item.index).toBeLessThan(originalSosIndex);
    }
    expect(structure.markers[insertPositions[0]!.index]!.payload).toEqual(
      encoder.encode('inserted first')
    );
    expect(structure.markers[insertPositions[1]!.index]!.payload).toEqual(
      bytes(0xaa, 0xbb)
    );
    expect(structure.markers[insertPositions[1]!.index]!.fillBytes).toBe(2);
  });

  test('splices a committed progressive fixture without changing scans or tables', () => {
    const input = readFixture('jpeg-progressive-xmp-iptc-com.jpg');
    const original = parseOk(input);
    const app1Index = markerIndex(original, JPEG_MARKER_APP1);
    const scansBefore = original.scans.map((scan) =>
      input.slice(scan.start, scan.end)
    );
    const untouchedBefore = original.markers
      .filter((_, index) => index !== app1Index)
      .map((marker) => ({
        marker: marker.marker,
        fillBytes: marker.fillBytes,
        payload: marker.payload.slice(),
      }));
    const replacement = encoder.encode(
      'http://ns.adobe.com/xap/1.0/\u0000<x:xmpmeta/>'
    );
    const result = replaceJpegSegment(input, app1Index, replacement);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const structure = parseOk(result.value);
    expect(
      structure.markers[markerIndex(structure, JPEG_MARKER_APP1)]!.payload
    ).toEqual(replacement);
    expect(
      structure.markers
        .filter(
          (_, index) => index !== markerIndex(structure, JPEG_MARKER_APP1)
        )
        .map((marker) => ({
          marker: marker.marker,
          fillBytes: marker.fillBytes,
          payload: marker.payload,
        }))
    ).toEqual(untouchedBefore);
    expect(
      structure.scans.map((scan) => result.value.slice(scan.start, scan.end))
    ).toEqual(scansBefore);
  });

  test('splices progressive multi-scan files and inserts between scans', () => {
    const input = buildProgressive();
    const original = parseOk(input);
    const app1Index = markerIndex(original, JPEG_MARKER_APP1);
    const secondSosIndex = original.scans[1]!.sosMarkerIndex;
    const scansBefore = original.scans.map((scan) =>
      input.slice(scan.start, scan.end)
    );
    const tableIndexes = original.markers
      .map((marker, index) => ({marker, index}))
      .filter(
        (item) =>
          item.marker.marker === JPEG_MARKER_DQT ||
          item.marker.marker === JPEG_MARKER_DHT ||
          item.marker.marker === JPEG_MARKER_SOF2
      );
    const tablesBefore = tableIndexes.map((item) =>
      item.marker.payload.slice()
    );
    const result = spliceJpeg(input, [
      {op: 'replace', index: app1Index, payload: bytes(0xfe, 0xed)},
      {
        op: 'insert',
        beforeIndex: secondSosIndex,
        marker: JPEG_MARKER_COM,
        payload: encoder.encode('between scans'),
      },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const structure = parseOk(result.value);
    expect(structure.scans).toHaveLength(original.scans.length);
    for (let index = 0; index < scansBefore.length; index += 1) {
      const scan = structure.scans[index]!;
      expect(result.value.slice(scan.start, scan.end)).toEqual(
        scansBefore[index]
      );
    }
    const tablesAfter = structure.markers
      .filter(
        (marker) =>
          marker.marker === JPEG_MARKER_DQT ||
          marker.marker === JPEG_MARKER_DHT ||
          marker.marker === JPEG_MARKER_SOF2
      )
      .map((marker) => marker.payload);
    expect(tablesAfter).toEqual(tablesBefore);
    const commentIndex = markerIndex(structure, JPEG_MARKER_COM);
    expect(structure.markers[commentIndex]!.payload).toEqual(
      encoder.encode('between scans')
    );
    expect(commentIndex).toBeLessThan(structure.scans[1]!.sosMarkerIndex);
    expect(commentIndex).toBeGreaterThan(structure.scans[0]!.sosMarkerIndex);
  });

  test('provides single replace, insert and remove wrappers', () => {
    const input = buildBaseline({
      beforeSof: [segment(JPEG_MARKER_APP1, bytes(1, 2, 3))],
    });
    const original = parseOk(input);
    const app1Index = markerIndex(original, JPEG_MARKER_APP1);
    const replaced = replaceJpegSegment(input, app1Index, bytes(4, 5));
    expect(replaced.ok).toBe(true);
    if (replaced.ok) {
      const structure = parseOk(replaced.value);
      expect(
        structure.markers[markerIndex(structure, JPEG_MARKER_APP1)]!.payload
      ).toEqual(bytes(4, 5));
    }
    const inserted = insertJpegSegment(
      input,
      original.eoiMarkerIndex,
      JPEG_MARKER_COM,
      encoder.encode('inserted')
    );
    expect(inserted.ok).toBe(true);
    if (inserted.ok) {
      const structure = parseOk(inserted.value);
      expect(
        structure.markers[markerIndex(structure, JPEG_MARKER_COM)]!.payload
      ).toEqual(encoder.encode('inserted'));
    }
    const removed = removeJpegSegment(input, app1Index);
    expect(removed.ok).toBe(true);
    if (removed.ok) {
      const structure = parseOk(removed.value);
      expect(
        structure.markers.some((marker) => marker.marker === JPEG_MARKER_APP1)
      ).toBe(false);
    }
  });

  test('removes trailing data without changing the live JPEG bytes', () => {
    const trailing = bytes(0xff, JPEG_MARKER_SOI, 1, 2, 3);
    const input = buildBaseline({trailing});
    const original = parseOk(input);
    const eoi = original.markers[original.eoiMarkerIndex]!;
    const stripped = removeJpegTrailingData(input);
    expect(stripped.ok).toBe(true);
    if (!stripped.ok) {
      return;
    }
    expect(stripped.value).toEqual(input.slice(0, eoi.end));
    expect(stripped.value).not.toBe(input);
    const again = parseOk(stripped.value);
    expect(again.trailing.byteLength).toBe(0);
    const idempotent = removeJpegTrailingData(stripped.value);
    expect(idempotent.ok).toBe(true);
    if (idempotent.ok) {
      expect(idempotent.value).toEqual(stripped.value);
      expect(idempotent.value).not.toBe(stripped.value);
    }
  });

  test('rejects invalid splice edits, marker sizes and invalid output order', () => {
    const input = buildBaseline({
      beforeSof: [segment(JPEG_MARKER_APP1, bytes(1, 2, 3))],
    });
    const original = parseOk(input);
    const app1Index = markerIndex(original, JPEG_MARKER_APP1);
    const soIndex = markerIndex(original, JPEG_MARKER_SOF0);
    const sosIndex = markerIndex(original, JPEG_MARKER_SOS);

    expectErrorCode(
      replaceJpegSegment(input, original.markers.length, bytes(1)),
      'JPEG_SPLICE_INVALID',
      'replace out of range'
    );
    expectErrorCode(
      replaceJpegSegment(input, -1, bytes(1)),
      'JPEG_SPLICE_INVALID',
      'replace negative index'
    );
    expectErrorCode(
      replaceJpegSegment(input, 0, bytes(1)),
      'JPEG_SPLICE_INVALID',
      'replace SOI'
    );
    expectErrorCode(
      replaceJpegSegment(input, original.eoiMarkerIndex, bytes(1)),
      'JPEG_SPLICE_INVALID',
      'replace EOI'
    );
    expectErrorCode(
      removeJpegSegment(input, 0),
      'JPEG_SPLICE_INVALID',
      'remove SOI'
    );
    expectErrorCode(
      removeJpegSegment(input, original.eoiMarkerIndex),
      'JPEG_SPLICE_INVALID',
      'remove EOI'
    );
    expectErrorCode(
      insertJpegSegment(input, 0, JPEG_MARKER_APP1, bytes(1)),
      'JPEG_SPLICE_INVALID',
      'insert before SOI'
    );
    expectErrorCode(
      insertJpegSegment(
        input,
        original.markers.length,
        JPEG_MARKER_APP1,
        bytes(1)
      ),
      'JPEG_SPLICE_INVALID',
      'insert after EOI'
    );
    expectErrorCode(
      insertJpegSegment(input, 1, JPEG_MARKER_SOI, bytes(1)),
      'JPEG_SPLICE_INVALID',
      'insert SOI marker'
    );
    expectErrorCode(
      insertJpegSegment(input, 1, 0x01, bytes(1)),
      'JPEG_SPLICE_INVALID',
      'insert TEM marker'
    );
    expectErrorCode(
      insertJpegSegment(input, 1, 0xd0, bytes(1)),
      'JPEG_SPLICE_INVALID',
      'insert RST marker'
    );
    expectErrorCode(
      spliceJpeg(input, [
        {op: 'replace', index: app1Index, payload: bytes(1)},
        {op: 'remove', index: app1Index},
      ]),
      'JPEG_SPLICE_INVALID',
      'conflicting edits'
    );
    expectErrorCode(
      spliceJpeg(input, [
        {op: 'remove', index: app1Index},
        {op: 'remove', index: app1Index},
      ]),
      'JPEG_SPLICE_INVALID',
      'duplicate remove'
    );
    const oversized = new Uint8Array(MAX_JPEG_SEGMENT_PAYLOAD + 1);
    expectErrorCode(
      insertJpegSegment(input, 1, JPEG_MARKER_APP1, oversized),
      'METADATA_TOO_LARGE',
      'insert oversized payload'
    );
    expectErrorCode(
      replaceJpegSegment(input, app1Index, oversized),
      'METADATA_TOO_LARGE',
      'replace oversized payload'
    );
    expectErrorCode(
      encodeJpegSegment(JPEG_MARKER_APP1, oversized),
      'METADATA_TOO_LARGE',
      'encode oversized payload'
    );
    expectErrorCode(
      encodeJpegSegment(JPEG_MARKER_APP1, bytes(1), 0),
      'JPEG_SPLICE_INVALID',
      'encode zero fill bytes'
    );
    expectErrorCode(
      encodeJpegSegment(0xff, bytes(1)),
      'JPEG_SPLICE_INVALID',
      'encode 0xFF marker'
    );
    expectErrorCode(
      encodeJpegSegment(0x00, bytes(1)),
      'JPEG_SPLICE_INVALID',
      'encode 0x00 marker'
    );

    const removeSof = removeJpegSegment(input, soIndex);
    expectErrorCode(removeSof, 'JPEG_INVALID', 'remove frame header');
    const removeSos = removeJpegSegment(input, sosIndex);
    expectErrorCode(removeSos, 'JPEG_INVALID', 'remove scan header');
    const duplicateFrame = insertJpegSegment(
      input,
      soIndex,
      JPEG_MARKER_SOF0,
      makeSofPayload(8, 3, 2, 1)
    );
    expectErrorCode(duplicateFrame, 'JPEG_INVALID', 'duplicate frame header');
    const twelveBitFrame = replaceJpegSegment(
      input,
      soIndex,
      makeSofPayload(12, 3, 2, 1)
    );
    expectErrorCode(
      twelveBitFrame,
      'UNSUPPORTED_FEATURE',
      'replace with 12-bit frame'
    );
    const badSos = replaceJpegSegment(input, sosIndex, bytes(1, 1, 0, 0, 63));
    expectErrorCode(badSos, 'JPEG_INVALID', 'replace with bad SOS length');
    const emptySos = insertJpegSegment(
      input,
      original.eoiMarkerIndex,
      JPEG_MARKER_SOS,
      makeSosPayload(1, 0, 63, 0)
    );
    expectErrorCode(emptySos, 'JPEG_INVALID', 'insert empty scan');
  });

  test('encodes marker segments with big-endian length and fill prefixes', () => {
    const payload = bytes(0x10, 0x20, 0x30);
    const encoded = encodeJpegSegment(JPEG_MARKER_APP1, payload, 3);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) {
      return;
    }
    expect(encoded.value).toEqual(
      bytes(
        0xff,
        0xff,
        0xff,
        JPEG_MARKER_APP1,
        0x00,
        payload.byteLength + 2,
        ...payload
      )
    );
  });
});
