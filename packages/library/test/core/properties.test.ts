import type {TiffDecodedValue} from '../../src/codecs/exif-tiff/index.ts';
import type {JpegSpliceEdit} from '../../src/formats/jpeg/container/index.ts';

import {createHash} from 'node:crypto';
import {describe, expect, test} from 'vite-plus/test';

import {
  buildTiff,
  decodeTiffEntryValue,
  encodeTiffAscii,
  encodeTiffNumbers,
  encodeTiffRationals,
  parseTiff,
} from '../../src/codecs/exif-tiff/index.ts';
import {
  buildZip,
  parseZip,
  readZipEntry,
  rewriteZipEntries,
} from '../../src/codecs/zip/index.ts';
import {sha256Hex} from '../../src/core/primitives/sha256.ts';
import {
  decodeExifUserComment,
  decodeLatin1,
  decodePdfDocEncoding,
  decodeUtf16,
  decodeUtf8,
  encodeExifUserComment,
  encodePdfDocEncoding,
  encodeUtf16,
  encodeUtf8,
  formatExifDateTime,
  formatExifOffset,
  formatGpsDate,
  formatGpsTime,
  formatIsoTemporal,
  parseExifDateTime,
  parseGpsDate,
  parseGpsTime,
  parseIsoTemporal,
  rational,
  temporalValuesEqual,
} from '../../src/core/values/index.ts';
import {
  JPEG_MARKER_APP1,
  JPEG_MARKER_COM,
  JPEG_MARKER_DHT,
  JPEG_MARKER_DQT,
  JPEG_MARKER_EOI,
  JPEG_MARKER_SOF0,
  JPEG_MARKER_SOF2,
  JPEG_MARKER_SOI,
  JPEG_MARKER_SOS,
  encodeJpegSegment,
  parseJpeg,
  spliceJpeg,
} from '../../src/formats/jpeg/container/index.ts';

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d_2b_79_f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randomInt(rand: () => number, max: number): number {
  return Math.floor(rand() * max);
}

function randomBytes(rand: () => number, length: number): Uint8Array {
  const output = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    output[index] = randomInt(rand, 256);
  }
  return output;
}

function concatBytes(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const output = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    output.set(part, cursor);
    cursor += part.byteLength;
  }
  return output;
}

function jpegSegment(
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

function randomJpegScanData(rand: () => number): Uint8Array {
  const output: Array<number> = [];
  const length = 1 + randomInt(rand, 40);
  for (let index = 0; index < length; index += 1) {
    const roll = randomInt(rand, 10);
    if (roll === 0) {
      output.push(0xff, 0x00);
    } else if (roll === 1) {
      output.push(0xff, 0xd0 + randomInt(rand, 8));
    } else {
      output.push(randomInt(rand, 0xff));
    }
  }
  return Uint8Array.from(output);
}

describe('seeded property checks', () => {
  test('pure SHA-256 agrees with Node crypto on random byte lengths', () => {
    const rand = mulberry32(0x5_1a);
    for (let index = 0; index < 80; index += 1) {
      const bytes = new Uint8Array(randomInt(rand, 400));
      for (let byte = 0; byte < bytes.length; byte += 1) {
        bytes[byte] = randomInt(rand, 256);
      }
      const expected = createHash('sha256').update(bytes).digest('hex');
      expect(sha256Hex(bytes)).toBe(expected);
    }
  });

  test('UTF-8, UTF-16LE, UTF-16BE and PDFDocEncoding scalar round-trips', () => {
    const rand = mulberry32(0x77);
    const pdfChars = 'ABCxyz09•€éñ' + 'ıŁŒŠŸŽ';
    for (let index = 0; index < 80; index += 1) {
      let text = '';
      for (let count = 0; count < randomInt(rand, 20); count += 1) {
        const codePoint =
          randomInt(rand, 4) === 0
            ? 0x1_00_00 + randomInt(rand, 0x20_00)
            : 0x20 + randomInt(rand, 0x4_00);
        text += String.fromCodePoint(codePoint);
      }
      expect(decodeUtf8(encodeUtf8(text))).toEqual({ok: true, value: text});
      expect(decodeUtf16(encodeUtf16(text, true), true)).toEqual({
        ok: true,
        value: text,
      });
      expect(decodeUtf16(encodeUtf16(text, false), false)).toEqual({
        ok: true,
        value: text,
      });
      let pdfText = '';
      for (let count = 0; count < randomInt(rand, 16); count += 1) {
        pdfText += pdfChars[randomInt(rand, pdfChars.length)]!;
      }
      const encoded = encodePdfDocEncoding(pdfText);
      expect(encoded.ok && decodePdfDocEncoding(encoded.value)).toEqual({
        ok: true,
        value: pdfText,
      });
    }
    for (let byte = 0; byte < 256; byte += 1) {
      const defined =
        byte === 0x09 ||
        byte === 0x0a ||
        byte === 0x0d ||
        (byte >= 0x18 && byte <= 0x1f) ||
        (byte >= 0x20 && byte <= 0x7e) ||
        (byte >= 0x80 && byte <= 0x9e) ||
        byte === 0xa0 ||
        (byte >= 0xa1 && byte <= 0xff && byte !== 0xad);
      const decoded = decodePdfDocEncoding(Uint8Array.of(byte));
      expect(decoded.ok).toBe(defined);
      if (decoded.ok) {
        expect(encodePdfDocEncoding(decoded.value)).toEqual({
          ok: true,
          value: Uint8Array.of(byte),
        });
      }
    }
    const allBytes = Uint8Array.from({length: 256}, (_, byte) => byte);
    const latin1 = decodeLatin1(allBytes);
    expect(latin1.length).toBe(256);
    for (let index = 0; index < 256; index += 1) {
      expect(latin1.charCodeAt(index)).toBe(index);
    }
    for (let index = 0; index < 60; index += 1) {
      let comment = '';
      const nonAscii = randomInt(rand, 2) === 0;
      const length = 1 + randomInt(rand, 12);
      for (let count = 0; count < length; count += 1) {
        comment += String.fromCodePoint(
          nonAscii
            ? 0x80 + randomInt(rand, 0x7f_00)
            : 0x20 + randomInt(rand, 0x5f)
        );
      }
      const byteOrder = index % 2 === 0 ? 'little' : 'big';
      const encodedComment = encodeExifUserComment(comment, byteOrder);
      expect(encodedComment.ok).toBe(true);
      if (encodedComment.ok) {
        expect(decodeExifUserComment(encodedComment.value, byteOrder)).toEqual({
          ok: true,
          value: {kind: 'text', text: comment},
        });
      }
    }
  });

  test('ISO temporal value text round-trips without host timezone data', () => {
    const rand = mulberry32(0x1a_2b);
    for (let index = 0; index < 120; index += 1) {
      const year = 1900 + randomInt(rand, 200);
      const month = 1 + randomInt(rand, 12);
      const day = 1 + randomInt(rand, 28);
      const hour = randomInt(rand, 24);
      const minute = randomInt(rand, 60);
      const second = randomInt(rand, 60);
      const fraction =
        randomInt(rand, 2) === 0
          ? ''
          : `.${String(randomInt(rand, 1_000_000)).padStart(6, '0')}`;
      const zone = ['', 'Z', '+05:30', '-08:00'][randomInt(rand, 4)]!;
      const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}${fraction}${zone}`;
      const parsed = parseIsoTemporal(iso);
      expect(parsed.state).toBe('known');
      if (parsed.value) {
        expect(temporalValuesEqual(parsed.value, parsed.value)).toBe(true);
        expect(formatIsoTemporal(parsed.value)).toBe(iso);
      }
    }
    for (let index = 0; index < 100; index += 1) {
      const year = 1 + randomInt(rand, 9999);
      const month = 1 + randomInt(rand, 12);
      const day = 1 + randomInt(rand, 28);
      const hour = randomInt(rand, 24);
      const minute = randomInt(rand, 60);
      const second = randomInt(rand, 60);
      const offsetMinutes = randomInt(rand, 2879) - 1439;
      const offset = formatExifOffset(offsetMinutes);
      expect(offset).not.toBeNull();
      const dateText = `${String(year).padStart(4, '0')}:${String(month).padStart(2, '0')}:${String(day).padStart(2, '0')} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;
      const subsecond =
        randomInt(rand, 2) === 0
          ? ''
          : String(randomInt(rand, 1_000_000)).padStart(6, '0');
      const exif = parseExifDateTime(dateText, {
        offset,
        ...(subsecond === '' ? null : {subsecond}),
      });
      expect(exif.state).toBe('known');
      if (exif.value) {
        expect(exif.value.zone).toBe('stated');
        expect(exif.value.utcOffsetMinutes).toBe(offsetMinutes);
        expect(exif.value.precision).toBe(
          subsecond === '' ? 'second' : 'subsecond'
        );
        expect(formatExifDateTime(exif.value)).toBe(dateText);
        expect(formatExifOffset(exif.value.utcOffsetMinutes!)).toBe(offset);
      }
      const gpsDateText = `${String(year).padStart(4, '0')}:${String(month).padStart(2, '0')}:${String(day).padStart(2, '0')}`;
      const gpsDate = parseGpsDate(gpsDateText);
      expect(gpsDate.state).toBe('known');
      if (gpsDate.value) {
        expect(gpsDate.value.zone).toBe('defined-utc');
        expect(gpsDate.value.utcOffsetMinutes).toBe(0);
        expect(formatGpsDate(gpsDate.value)).toBe(gpsDateText);
      }
      const fraction =
        randomInt(rand, 2) === 0
          ? ''
          : `.${String(randomInt(rand, 1_000_000)).padStart(6, '0')}`;
      const gpsTimeText = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}${fraction}`;
      const gpsTime = parseGpsTime(gpsTimeText);
      expect(gpsTime.state).toBe('known');
      if (gpsTime.value) {
        expect(gpsTime.value.zone).toBe('defined-utc');
        expect(gpsTime.value.utcOffsetMinutes).toBe(0);
        expect(formatGpsTime(gpsTime.value)).toBe(gpsTimeText);
      }
    }
  });

  test('random TIFF graphs build, parse and keep their values', () => {
    const rand = mulberry32(0x7a_11);
    for (let iteration = 0; iteration < 40; iteration += 1) {
      const byteOrder =
        iteration % 2 === 0 ? ('little' as const) : ('big' as const);
      const entries: Array<{
        tag: number;
        type: number;
        valueBytes: Uint8Array;
      }> = [];
      const expectedValues: Array<TiffDecodedValue> = [];
      for (let index = 0; index < 8; index += 1) {
        const tag = 0x10_00 + index;
        const kind = randomInt(rand, 4);
        if (kind === 0) {
          const text = `Value-${iteration}-${index}-${randomInt(rand, 1000)}`;
          const encoded = encodeTiffAscii(text);
          if (!encoded.ok) {
            throw new Error(encoded.error.message);
          }
          entries.push({tag, type: 2, valueBytes: encoded.value});
          expectedValues.push({kind: 'ascii', text});
        } else if (kind === 1) {
          const values = Array.from({length: 1 + randomInt(rand, 4)}, () =>
            randomInt(rand, 0xff_ff)
          );
          const encoded = encodeTiffNumbers(3, values, byteOrder);
          if (!encoded.ok) {
            throw new Error(encoded.error.message);
          }
          entries.push({tag, type: 3, valueBytes: encoded.value});
          expectedValues.push({kind: 'integers', values});
        } else if (kind === 2) {
          const values = Array.from({length: 1 + randomInt(rand, 4)}, () =>
            randomInt(rand, 0xff_ff_ff_ff)
          );
          const encoded = encodeTiffNumbers(4, values, byteOrder);
          if (!encoded.ok) {
            throw new Error(encoded.error.message);
          }
          entries.push({tag, type: 4, valueBytes: encoded.value});
          expectedValues.push({kind: 'integers', values});
        } else {
          const denominator = 1 + randomInt(rand, 1000);
          const numerator = randomInt(rand, 100_000);
          const encoded = encodeTiffRationals(
            [{numerator, denominator}],
            false,
            byteOrder
          );
          if (!encoded.ok) {
            throw new Error(encoded.error.message);
          }
          entries.push({tag, type: 5, valueBytes: encoded.value});
          expectedValues.push({
            kind: 'rationals',
            values: [{numerator, denominator}],
          });
        }
      }
      const built = buildTiff({entries}, {byteOrder});
      expect(built.ok).toBe(true);
      if (!built.ok) {
        continue;
      }
      const parsed = parseTiff(built.value);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) {
        continue;
      }
      const ifd0 = parsed.value.ifds[0]!;
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index]!;
        const parsedEntry = ifd0.entries.find(
          (candidate) => candidate.tag === entry.tag
        )!;
        expect(decodeTiffEntryValue(parsedEntry, byteOrder)).toEqual({
          ok: true,
          value: expectedValues[index],
        });
      }
    }
  });

  test('random ZIP archives build, read and rewrite one entry without corrupting others', () => {
    const rand = mulberry32(0x2b);
    for (let iteration = 0; iteration < 30; iteration += 1) {
      const entries = Array.from(
        {length: 1 + randomInt(rand, 6)},
        (_, index) => {
          const data = new Uint8Array(randomInt(rand, 200));
          for (let byte = 0; byte < data.length; byte += 1) {
            data[byte] = randomInt(rand, 256);
          }
          return {
            name: `dir/file-${iteration}-${index}.bin`,
            data,
            method:
              randomInt(rand, 2) === 0
                ? ('stored' as const)
                : ('deflate' as const),
          };
        }
      );
      const built = buildZip(entries);
      expect(built.ok).toBe(true);
      if (!built.ok) {
        continue;
      }
      const parsed = parseZip(built.value);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) {
        continue;
      }
      for (const entry of parsed.value.entries) {
        const data = readZipEntry(parsed.value, entry);
        expect(data.ok).toBe(true);
        if (data.ok) {
          expect(data.value).toEqual(
            entries.find((candidate) => candidate.name === entry.name)!.data
          );
        }
      }
      const target = entries[randomInt(rand, entries.length)]!;
      const replacement = new Uint8Array(randomInt(rand, 300));
      for (let byte = 0; byte < replacement.length; byte += 1) {
        replacement[byte] = randomInt(rand, 256);
      }
      const rewritten = rewriteZipEntries(
        parsed.value,
        new Map([[target.name, replacement]])
      );
      expect(rewritten.ok).toBe(true);
      if (!rewritten.ok) {
        continue;
      }
      const again = parseZip(rewritten.value);
      expect(again.ok).toBe(true);
      if (again.ok) {
        for (const entry of again.value.entries) {
          const data = readZipEntry(again.value, entry);
          expect(data.ok).toBe(true);
          if (data.ok) {
            expect(data.value).toEqual(
              entry.name === target.name
                ? replacement
                : entries.find((candidate) => candidate.name === entry.name)!
                    .data
            );
          }
        }
      }
    }
  });

  test('rational normalization stays reduced and round-trips sign', () => {
    const rand = mulberry32(0x99);
    for (let index = 0; index < 100; index += 1) {
      const numerator = randomInt(rand, 2000) - 1000;
      const denominator =
        (randomInt(rand, 1999) + 1) * (randomInt(rand, 2) === 0 ? 1 : -1);
      if (numerator === 0) {
        continue;
      }
      const reduced = rational(numerator, denominator);
      expect(reduced).not.toBeNull();
      if (reduced) {
        expect(reduced.denominator).toBeGreaterThan(0);
        expect(Math.sign(reduced.numerator)).toBe(
          Math.sign(numerator * denominator)
        );
        let left = Math.abs(reduced.numerator);
        let right = reduced.denominator;
        while (right !== 0) {
          const remainder = left % right;
          left = right;
          right = remainder;
        }
        expect(left).toBe(1);
        const again = rational(reduced.numerator, reduced.denominator);
        expect(again).toEqual(reduced);
      }
    }
  });

  test('random JPEG containers parse or fail safely and splicing preserves scans and tables', () => {
    const rand = mulberry32(0x4a_50);
    for (let iteration = 0; iteration < 200; iteration += 1) {
      const input = randomBytes(rand, randomInt(rand, 80));
      if (randomInt(rand, 2) === 0 && input.byteLength >= 2) {
        input[0] = 0xff;
        input[1] = JPEG_MARKER_SOI;
      }
      const parsed = parseJpeg(input);
      if (parsed.ok) {
        const noop = spliceJpeg(input, []);
        expect(noop.ok).toBe(true);
        if (noop.ok) {
          expect(noop.value).toEqual(input);
        }
      }
    }

    for (let iteration = 0; iteration < 60; iteration += 1) {
      const progressive = randomInt(rand, 2) === 0;
      const metadataSegments: Array<{
        marker: number;
        payload: Uint8Array;
        fillBytes: number;
      }> = [];
      const metadataCount = randomInt(rand, 5);
      for (let index = 0; index < metadataCount; index += 1) {
        metadataSegments.push({
          marker: [0xe1, 0xe2, 0xe3, 0xed, 0xfe][randomInt(rand, 5)]!,
          payload: randomBytes(rand, randomInt(rand, 40)),
          fillBytes: 1 + randomInt(rand, 3),
        });
      }
      const firstScanData = randomJpegScanData(rand);
      const secondScanData = randomJpegScanData(rand);
      const trailing = randomBytes(
        rand,
        randomInt(rand, 3) === 0 ? randomInt(rand, 8) : 0
      );
      const sofPayload = Uint8Array.of(8, 0, 2, 0, 3, 1, 1, 0x11, 0);
      const parts: Array<Uint8Array> = [
        Uint8Array.of(0xff, JPEG_MARKER_SOI),
        ...metadataSegments.map((entry) =>
          jpegSegment(entry.marker, entry.payload, entry.fillBytes)
        ),
        jpegSegment(JPEG_MARKER_DQT, Uint8Array.of(0, 1, 2)),
        jpegSegment(
          progressive ? JPEG_MARKER_SOF2 : JPEG_MARKER_SOF0,
          sofPayload
        ),
        jpegSegment(JPEG_MARKER_DHT, Uint8Array.of(0, 1, 2)),
        jpegSegment(JPEG_MARKER_SOS, Uint8Array.of(1, 1, 0, 0, 63, 0)),
        firstScanData,
      ];
      if (progressive) {
        parts.push(
          jpegSegment(JPEG_MARKER_DHT, Uint8Array.of(3, 4, 5)),
          jpegSegment(JPEG_MARKER_SOS, Uint8Array.of(1, 1, 0, 1, 63, 0)),
          secondScanData
        );
      }
      parts.push(Uint8Array.of(0xff, JPEG_MARKER_EOI), trailing);
      const input = concatBytes(parts);
      const parsed = parseJpeg(input);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) {
        continue;
      }
      const structure = parsed.value;
      expect(structure.frame.variant).toBe(
        progressive ? 'progressive' : 'baseline'
      );
      const scansBefore = structure.scans.map((scan) =>
        input.slice(scan.start, scan.end)
      );
      const expectedScans = progressive
        ? [firstScanData, secondScanData]
        : [firstScanData];
      expect(scansBefore).toEqual(expectedScans);
      expect(structure.trailing).toEqual(trailing);
      const tableSegmentsBefore = structure.markers
        .filter(
          (marker) =>
            marker.marker === JPEG_MARKER_DQT ||
            marker.marker === JPEG_MARKER_DHT ||
            marker.marker === JPEG_MARKER_SOF0 ||
            marker.marker === JPEG_MARKER_SOF2
        )
        .map((marker) => ({
          marker: marker.marker,
          payload: marker.payload.slice(),
        }));
      const metadataMarkers = structure.markers
        .map((marker, index) => ({marker, index}))
        .filter(
          (item) =>
            item.marker.hasLength &&
            (item.marker.marker === JPEG_MARKER_COM ||
              (item.marker.marker >= 0xe0 && item.marker.marker <= 0xef))
        );
      const edits: Array<JpegSpliceEdit> = [];
      let replacedIndex: number | undefined;
      if (metadataMarkers.length > 0) {
        const target =
          metadataMarkers[randomInt(rand, metadataMarkers.length)]!;
        replacedIndex = target.index;
        edits.push({
          op: 'replace',
          index: target.index,
          payload: randomBytes(rand, randomInt(rand, 30)),
        });
      }
      const insertedPayload = randomBytes(rand, randomInt(rand, 30));
      edits.push({
        op: 'insert',
        beforeIndex: structure.eoiMarkerIndex,
        marker: JPEG_MARKER_COM,
        payload: insertedPayload,
      });
      if (replacedIndex === undefined && metadataMarkers.length === 0) {
        edits.push({
          op: 'insert',
          beforeIndex: structure.eoiMarkerIndex,
          marker: JPEG_MARKER_APP1,
          payload: randomBytes(rand, randomInt(rand, 10)),
        });
      }
      const spliced = spliceJpeg(input, edits);
      expect(spliced.ok).toBe(true);
      if (!spliced.ok) {
        continue;
      }
      const after = parseJpeg(spliced.value);
      expect(after.ok).toBe(true);
      if (!after.ok) {
        continue;
      }
      const scansAfter = after.value.scans.map((scan) =>
        spliced.value.slice(scan.start, scan.end)
      );
      expect(scansAfter).toEqual(scansBefore);
      expect(after.value.trailing).toEqual(trailing);
      const tableSegmentsAfter = after.value.markers
        .filter(
          (marker) =>
            marker.marker === JPEG_MARKER_DQT ||
            marker.marker === JPEG_MARKER_DHT ||
            marker.marker === JPEG_MARKER_SOF0 ||
            marker.marker === JPEG_MARKER_SOF2
        )
        .map((marker) => ({
          marker: marker.marker,
          payload: marker.payload,
        }));
      expect(tableSegmentsAfter).toEqual(tableSegmentsBefore);
      expect(
        after.value.markers.some(
          (marker) =>
            marker.marker === JPEG_MARKER_COM &&
            marker.payload.every(
              (byte, index) => byte === insertedPayload[index]
            ) &&
            marker.payload.byteLength === insertedPayload.byteLength
        )
      ).toBe(true);
    }
  });
});
