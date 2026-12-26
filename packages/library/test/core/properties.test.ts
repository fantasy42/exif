import {createHash} from 'node:crypto';
import {describe, expect, test} from 'vite-plus/test';
import {sha256Hex} from '../../src/core/sha256.ts';
import {
  decodePdfDocEncoding,
  decodeUtf16,
  decodeUtf8,
  encodePdfDocEncoding,
  encodeUtf16,
  encodeUtf8,
  formatIsoTemporal,
  parseIsoTemporal,
  rational,
  temporalValuesEqual,
} from '../../src/core/values.ts';
import {
  TIFF_TYPE_SIZES,
  buildTiff,
  decodeTiffEntryValue,
  encodeTiffAscii,
  encodeTiffNumbers,
  encodeTiffRationals,
  parseTiff,
} from '../../src/codecs/exif-tiff.ts';
import type {TiffEntry} from '../../src/codecs/exif-tiff.ts';
import {
  buildZip,
  parseZip,
  readZipEntry,
  rewriteZipEntries,
} from '../../src/codecs/zip.ts';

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
        } else if (kind === 1) {
          const values = Array.from({length: 1 + randomInt(rand, 4)}, () =>
            randomInt(rand, 0xff_ff)
          );
          const encoded = encodeTiffNumbers(3, values, byteOrder);
          if (!encoded.ok) {
            throw new Error(encoded.error.message);
          }
          entries.push({tag, type: 3, valueBytes: encoded.value});
        } else if (kind === 2) {
          const values = Array.from({length: 1 + randomInt(rand, 4)}, () =>
            randomInt(rand, 0xff_ff_ff_ff)
          );
          const encoded = encodeTiffNumbers(4, values, byteOrder);
          if (!encoded.ok) {
            throw new Error(encoded.error.message);
          }
          entries.push({tag, type: 4, valueBytes: encoded.value});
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
      for (const entry of entries) {
        const parsedEntry = ifd0.entries.find(
          (candidate) => candidate.tag === entry.tag
        )!;
        const sourceEntry: TiffEntry = {
          tag: entry.tag,
          type: entry.type,
          count: entry.valueBytes.length / TIFF_TYPE_SIZES[entry.type]!,
          directoryOffset: 0,
          index: 0,
          typeKnown: true,
          inline: true,
          valueOffset: 0,
          valueBytes: entry.valueBytes,
          valueByteLength: entry.valueBytes.length,
        };
        expect(decodeTiffEntryValue(parsedEntry, byteOrder)).toEqual(
          decodeTiffEntryValue(sourceEntry, byteOrder)
        );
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
      const denominator = randomInt(rand, 1999) + 1;
      if (numerator === 0) {
        continue;
      }
      const reduced = rational(numerator, denominator);
      expect(reduced).not.toBeNull();
      if (reduced) {
        expect(reduced.denominator).toBeGreaterThan(0);
        expect(Math.sign(reduced.numerator)).toBe(Math.sign(numerator));
        const again = rational(reduced.numerator, reduced.denominator);
        expect(again).toEqual(reduced);
      }
    }
  });
});
