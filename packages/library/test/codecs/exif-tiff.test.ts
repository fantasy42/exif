import type {
  TiffBuildIfd,
  TiffEntry,
  TiffGraph,
} from '../../src/codecs/exif-tiff/index.ts';

import {describe, expect, test} from 'vite-plus/test';

import {
  TIFF_POINTER_TAGS,
  buildTiff,
  decodeTiffCoordinate,
  decodeTiffEntryValue,
  decodeTiffExifDateTime,
  decodeTiffGpsAltitude,
  decodeTiffGpsDate,
  decodeTiffGpsTime,
  decodeTiffIntegers,
  decodeTiffResolution,
  editTiffEntries,
  editTiffGraph,
  encodeTiffAscii,
  encodeTiffCoordinate,
  encodeTiffExifDateTime,
  encodeTiffGpsAltitude,
  encodeTiffGpsDate,
  encodeTiffGpsTime,
  encodeTiffNumbers,
  encodeTiffRationals,
  encodeTiffResolution,
  parseTiff,
} from '../../src/codecs/exif-tiff/index.ts';
import {FIELD_REGISTRY} from '../../src/core/fields/registry.ts';
import {DEFAULT_LIMITS} from '../../src/core/primitives/limits.ts';

function ascii(value: string): Uint8Array {
  const encoded = encodeTiffAscii(value);
  if (!encoded.ok) {
    throw new Error(encoded.error.message);
  }
  return encoded.value;
}

function numbers(
  type: number,
  values: Array<number>,
  little = true
): Uint8Array {
  const encoded = encodeTiffNumbers(type, values, little ? 'little' : 'big');
  if (!encoded.ok) {
    throw new Error(encoded.error.message);
  }
  return encoded.value;
}

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (
    let start = 0;
    start <= haystack.length - needle.length;
    start += 1
  ) {
    for (let index = 0; index < needle.length; index += 1) {
      if (haystack[start + index] !== needle[index]) {
        continue outer;
      }
    }
    return start;
  }
  return -1;
}

function findEntry(graph: TiffGraph, ifdOffset: number, tag: number) {
  return graph.byOffset
    .get(ifdOffset)
    ?.entries.find((entry) => entry.tag === tag);
}

function mappedEntries(
  graph: TiffGraph,
  fieldId: keyof typeof FIELD_REGISTRY
): Array<{role: 'value' | 'companion'; tag: number; entry: TiffEntry}> {
  const definition = FIELD_REGISTRY[fieldId];
  if (!definition) {
    return [];
  }
  const result: Array<{
    role: 'value' | 'companion';
    tag: number;
    entry: TiffEntry;
  }> = [];
  for (const mapping of definition.exif ?? []) {
    const ifd = graph.ifds.find((candidate) => {
      if (mapping.ifd === 'ifd0') {
        return candidate.role === 'ifd0';
      }
      if (mapping.ifd === 'ifd1') {
        return candidate.role === 'next' && candidate.chainIndex === 1;
      }
      return candidate.role === mapping.ifd;
    });
    const entry = ifd?.entries.find(
      (candidate) => candidate.tag === mapping.tag
    );
    if (entry) {
      result.push({role: mapping.role, tag: mapping.tag, entry});
    }
  }
  return result;
}

function mappedEntry(
  graph: TiffGraph,
  fieldId: keyof typeof FIELD_REGISTRY,
  tag: number
): TiffEntry | undefined {
  return mappedEntries(graph, fieldId).find((item) => item.tag === tag)?.entry;
}

function isZeroed(bytes: Uint8Array): boolean {
  return bytes.every((byte) => byte === 0);
}

function gpsRationals(): Uint8Array {
  const encoded = encodeTiffRationals(
    [
      {numerator: 48, denominator: 1},
      {numerator: 30, denominator: 1},
      {numerator: 0, denominator: 1},
    ],
    false
  );
  if (!encoded.ok) {
    throw new Error(encoded.error.message);
  }
  return encoded.value;
}

function encodedRationals(
  values: Array<{numerator: number; denominator: number}>,
  little = true
): Uint8Array {
  const encoded = encodeTiffRationals(values, false, little ? 'little' : 'big');
  if (!encoded.ok) {
    throw new Error(encoded.error.message);
  }
  return encoded.value;
}

function overlayFixture() {
  const built = buildTiff({
    entries: [
      {tag: 0x01_0f, type: 2, valueBytes: ascii('OldCameraToken')},
      {tag: 0x01_12, type: 3, valueBytes: numbers(3, [6])},
      {tag: 0x01_0e, type: 2, valueBytes: ascii('UnrelatedToken')},
    ],
  });
  if (!built.ok) {
    throw new Error(built.error.message);
  }
  const graph = parseTiff(built.value);
  if (!graph.ok) {
    throw new Error(graph.error.message);
  }
  return {bytes: built.value, graph: graph.value};
}

function subIfdPointerArray(count: number): Uint8Array {
  const built = buildTiff({
    entries: [],
    children: [{tag: 330, ifd: {entries: []}}],
  });
  if (!built.ok) {
    throw new Error(built.error.message);
  }
  const parsed = parseTiff(built.value);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  const root = parsed.value.ifds.find((ifd) => ifd.role === 'ifd0')!;
  const pointer = root.entries.find((entry) => entry.tag === 330)!;
  const entryOffset = pointer.directoryOffset + 2 + pointer.index * 12;
  const childOffset = new DataView(
    built.value.buffer,
    built.value.byteOffset,
    built.value.byteLength
  ).getUint32(entryOffset + 8, true);
  const arrayOffset = built.value.length + (built.value.length % 2);
  const bytes = new Uint8Array(arrayOffset + count * 4);
  bytes.set(built.value);
  const view = new DataView(bytes.buffer);
  view.setUint32(entryOffset + 4, count, true);
  view.setUint32(entryOffset + 8, arrayOffset, true);
  for (let index = 0; index < count; index += 1) {
    view.setUint32(arrayOffset + index * 4, childOffset, true);
  }
  return bytes;
}

function valueTags(count: number): Array<number> {
  const tags: Array<number> = [];
  for (let tag = 0x10_00; tags.length < count; tag += 1) {
    if (!TIFF_POINTER_TAGS.has(tag)) {
      tags.push(tag);
    }
  }
  return tags;
}

describe('EXIF/TIFF graph reader', () => {
  test('parses IFD0, Exif, GPS, SubIFD and next-IFD roles', () => {
    const built = buildTiff(
      {
        entries: [
          {tag: 0x01_0f, type: 2, valueBytes: ascii('Camera')},
          {tag: 0x01_12, type: 3, valueBytes: numbers(3, [6])},
        ],
        children: [
          {
            tag: 0x87_69,
            ifd: {
              entries: [
                {
                  tag: 0x90_03,
                  type: 2,
                  valueBytes: ascii('2024:12:26 14:25:51'),
                },
                {tag: 0x92_09, type: 3, valueBytes: numbers(3, [0x1f])},
              ],
              children: [
                {
                  tag: 0xa0_05,
                  ifd: {
                    entries: [
                      {tag: 0x00_01, type: 2, valueBytes: ascii('R98')},
                    ],
                  },
                },
              ],
            },
          },
          {
            tag: 0x88_25,
            ifd: {
              entries: [
                {tag: 0x00_01, type: 2, valueBytes: ascii('N')},
                {
                  tag: 0x00_02,
                  type: 5,
                  valueBytes: gpsRationals(),
                },
              ],
            },
          },
          {
            tag: 330,
            ifd: {
              entries: [{tag: 0x01_00, type: 4, valueBytes: numbers(4, [100])}],
            },
          },
        ],
        next: {
          entries: [
            {tag: 0x01_0e, type: 2, valueBytes: ascii('Thumbnail description')},
          ],
        },
      },
      {byteOrder: 'little'}
    );
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const graph = parseTiff(built.value);
    expect(graph.ok).toBe(true);
    if (!graph.ok) {
      return;
    }
    expect(graph.value.diagnostics).toEqual([]);
    expect(graph.value.ifds.map((ifd) => ifd.role).sort()).toEqual(
      ['exif', 'gps', 'ifd0', 'interop', 'next', 'subifd'].sort()
    );
    const ifd0 = graph.value.ifds.find((ifd) => ifd.role === 'ifd0')!;
    const make = ifd0.entries.find((entry) => entry.tag === 0x01_0f)!;
    expect(decodeTiffEntryValue(make, graph.value.byteOrder)).toEqual({
      ok: true,
      value: {kind: 'ascii', text: 'Camera'},
    });
    expect(
      decodeTiffIntegers(
        ifd0.entries.find((entry) => entry.tag === 0x01_12)!,
        graph.value.byteOrder
      )
    ).toEqual({
      ok: true,
      value: [6],
    });
    const gps = graph.value.ifds.find((ifd) => ifd.role === 'gps')!;
    const latitude = gps.entries.find((entry) => entry.tag === 0x00_02)!;
    expect(decodeTiffEntryValue(latitude, graph.value.byteOrder)).toEqual({
      ok: true,
      value: {
        kind: 'rationals',
        values: [
          {numerator: 48, denominator: 1},
          {numerator: 30, denominator: 1},
          {numerator: 0, denominator: 1},
        ],
      },
    });
  });

  test('builds and parses big-endian graphs', () => {
    expect(numbers(3, [8], false)).toEqual(Uint8Array.of(0, 8));
    expect(numbers(3, [8], true)).toEqual(Uint8Array.of(8, 0));
    const built = buildTiff(
      {
        entries: [
          {tag: 0x01_0f, type: 2, valueBytes: ascii('BigEndianCamera')},
          {tag: 0x01_12, type: 3, valueBytes: numbers(3, [8], false)},
        ],
      },
      {byteOrder: 'big'}
    );
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const graph = parseTiff(built.value);
    expect(graph.ok && graph.value.byteOrder).toBe('big');
    if (graph.ok) {
      const make = graph.value.ifds[0]!.entries.find(
        (entry) => entry.tag === 0x01_0f
      )!;
      expect(decodeTiffEntryValue(make, 'big')).toEqual({
        ok: true,
        value: {kind: 'ascii', text: 'BigEndianCamera'},
      });
      const orientation = graph.value.ifds[0]!.entries.find(
        (entry) => entry.tag === 0x01_12
      )!;
      expect(decodeTiffIntegers(orientation, 'big')).toEqual({
        ok: true,
        value: [8],
      });
      const orientationOffset =
        orientation.directoryOffset + 2 + orientation.index * 12 + 8;
      expect(
        graph.value.bytes.subarray(orientationOffset, orientationOffset + 2)
      ).toEqual(Uint8Array.of(0, 8));
    }
  });

  test('assigns distinct chain indexes to SubIFD children under one pointer', () => {
    const built = buildTiff({
      entries: [{tag: 0x01_00, type: 4, valueBytes: numbers(4, [1])}],
      children: [
        {tag: 330, ifd: {entries: []}},
        {tag: 330, ifd: {entries: []}},
      ],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseTiff(built.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const subIfds = parsed.value.ifds.filter((ifd) => ifd.role === 'subifd');
    expect(subIfds.map((ifd) => ifd.chainIndex)).toEqual([0, 1]);
  });

  test('builds deterministic compact graphs in either byte order', () => {
    for (const byteOrder of ['little', 'big'] as const) {
      const root: TiffBuildIfd = {
        entries: [
          {
            tag: 0x01_12,
            type: 3,
            valueBytes: numbers(3, [6], byteOrder === 'little'),
          },
          {tag: 0x01_0f, type: 2, valueBytes: ascii('CompactCamera')},
        ],
      };
      const first = buildTiff(root, {byteOrder});
      const second = buildTiff(root, {byteOrder});
      expect(first.ok && second.ok).toBe(true);
      if (!first.ok || !second.ok) {
        return;
      }
      expect(first.value).toEqual(second.value);
      expect(first.value.length).toBe(
        8 + (2 + 2 * 12 + 4) + ascii('CompactCamera').length
      );
      const parsed = parseTiff(first.value);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.value.firstIfdOffset).toBe(8);
        expect(parsed.value.ifds).toHaveLength(1);
        expect(
          decodeTiffIntegers(
            parsed.value.ifds[0]!.entries.find(
              (entry) => entry.tag === 0x01_12
            )!,
            byteOrder
          )
        ).toEqual({ok: true, value: [6]});
        expect(
          decodeTiffEntryValue(
            parsed.value.ifds[0]!.entries.find(
              (entry) => entry.tag === 0x01_0f
            )!,
            byteOrder
          )
        ).toEqual({ok: true, value: {kind: 'ascii', text: 'CompactCamera'}});
      }
    }
  });

  test('rejects BigTIFF, truncated and misaligned graphs', () => {
    const big = new Uint8Array(16);
    big.set([0x49, 0x49, 43, 0, 8, 0, 0, 0]);
    expect(parseTiff(big)).toMatchObject({
      ok: false,
      error: {code: 'UNSUPPORTED_FEATURE'},
    });
    expect(parseTiff(new Uint8Array([0x49, 0x49, 42])).ok).toBe(false);
    const built = buildTiff({
      entries: [{tag: 0x01_0f, type: 2, valueBytes: ascii('LongEnoughValue')}],
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      const misaligned = built.value.slice();
      const view = new DataView(misaligned.buffer);
      const offset = view.getUint32(8 + 2 + 8, true);
      view.setUint32(8 + 2 + 8, offset + 1, true);
      expect(parseTiff(misaligned)).toMatchObject({
        ok: false,
        error: {code: 'TIFF_INVALID'},
      });
    }
  });

  test('records an unknown field type as a diagnostic instead of guessing', () => {
    const bytes = new Uint8Array(8 + 2 + 12 + 4 + 12);
    const view = new DataView(bytes.buffer);
    bytes.set([0x49, 0x49, 42, 0, 8, 0, 0, 0]);
    view.setUint16(8, 1, true);
    view.setUint16(10, 0x12_34, true);
    view.setUint16(12, 0x99, true);
    view.setUint32(14, 0, true);
    const parsed = parseTiff(bytes);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.diagnostics.map((item) => item.code)).toContain(
        'TIFF_TYPE_UNKNOWN'
      );
      expect(parsed.value.ifds[0]!.entries[0]!.typeKnown).toBe(false);
      expect(
        decodeTiffEntryValue(parsed.value.ifds[0]!.entries[0]!, 'little').ok
      ).toBe(false);
    }
  });

  test('rejects IFD graph cycles through next and pointer links', () => {
    const built = buildTiff({
      entries: [{tag: 0x01_0f, type: 2, valueBytes: ascii('CycleCamera')}],
      children: [
        {
          tag: 0x87_69,
          ifd: {
            entries: [
              {
                tag: 0x90_03,
                type: 2,
                valueBytes: ascii('2024:12:26 14:25:51'),
              },
            ],
          },
        },
      ],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseTiff(built.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const root = parsed.value.ifds.find((ifd) => ifd.role === 'ifd0')!;
    const nextSelf = built.value.slice();
    new DataView(nextSelf.buffer).setUint32(
      root.offset + 2 + root.entries.length * 12,
      root.offset,
      true
    );
    expect(parseTiff(nextSelf)).toMatchObject({
      ok: false,
      error: {code: 'TIFF_INVALID'},
    });
    const pointerCycle = built.value.slice();
    const pointerEntry = root.entries.find((entry) => entry.tag === 0x87_69)!;
    new DataView(pointerCycle.buffer).setUint32(
      pointerEntry.directoryOffset + 2 + pointerEntry.index * 12 + 8,
      root.offset,
      true
    );
    expect(parseTiff(pointerCycle)).toMatchObject({
      ok: false,
      error: {code: 'TIFF_INVALID'},
    });
  });

  test('rejects overlapping and identical external value ranges', () => {
    const built = buildTiff({
      entries: [
        {tag: 0x01_0f, type: 2, valueBytes: ascii('CameraMake01')},
        {tag: 0x01_10, type: 2, valueBytes: ascii('CameraMake02')},
      ],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseTiff(built.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const root = parsed.value.ifds[0]!;
    const first = root.entries.find((entry) => entry.tag === 0x01_0f)!;
    const second = root.entries.find((entry) => entry.tag === 0x01_10)!;
    expect(first.inline).toBe(false);
    expect(second.inline).toBe(false);
    const withSecondOffset = (offset: number) => {
      const bytes = built.value.slice();
      new DataView(bytes.buffer).setUint32(
        second.directoryOffset + 2 + second.index * 12 + 8,
        offset,
        true
      );
      return parseTiff(bytes);
    };
    expect(withSecondOffset(first.valueOffset! + 2)).toMatchObject({
      ok: false,
      error: {code: 'TIFF_INVALID'},
    });
    expect(withSecondOffset(first.valueOffset!)).toMatchObject({
      ok: false,
      error: {code: 'TIFF_INVALID'},
    });
  });

  test('rejects out-of-range values and absurd counts', () => {
    const built = buildTiff({
      entries: [{tag: 0x01_0f, type: 2, valueBytes: ascii('OutOfRangeCamera')}],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseTiff(built.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const entry = parsed.value.ifds[0]!.entries[0]!;
    const entryOffset = entry.directoryOffset + 2 + entry.index * 12;
    const outOfRange = built.value.slice();
    new DataView(outOfRange.buffer).setUint32(
      entryOffset + 8,
      outOfRange.length + 2,
      true
    );
    expect(parseTiff(outOfRange)).toMatchObject({
      ok: false,
      error: {code: 'TIFF_INVALID'},
    });
    const absurdCount = built.value.slice();
    new DataView(absurdCount.buffer).setUint32(
      entryOffset + 4,
      0xff_ff_ff_ff,
      true
    );
    expect(parseTiff(absurdCount)).toMatchObject({
      ok: false,
      error: {code: 'LIMIT_EXCEEDED'},
    });
    const absurdIfd = built.value.slice();
    new DataView(absurdIfd.buffer).setUint16(8, 0xff_ff, true);
    expect(parseTiff(absurdIfd).ok).toBe(false);
  });

  test('enforces cumulative decoded-byte and container-entry budgets', () => {
    const built = buildTiff({
      entries: [
        {tag: 0x01_0f, type: 2, valueBytes: ascii('0123456789')},
        {tag: 0x01_10, type: 2, valueBytes: ascii('abcdefghij')},
      ],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    expect(
      parseTiff(built.value, {
        ...DEFAULT_LIMITS,
        maxDecodedMetadataBytes: 22,
      }).ok
    ).toBe(true);
    expect(
      parseTiff(built.value, {
        ...DEFAULT_LIMITS,
        maxDecodedMetadataBytes: 21,
      })
    ).toMatchObject({
      ok: false,
      error: {code: 'LIMIT_EXCEEDED'},
    });
    expect(
      parseTiff(built.value, {
        ...DEFAULT_LIMITS,
        maxSingleDecodedValueBytes: 10,
      })
    ).toMatchObject({
      ok: false,
      error: {code: 'LIMIT_EXCEEDED'},
    });
    expect(
      parseTiff(built.value, {
        ...DEFAULT_LIMITS,
        maxContainerEntries: 2,
      })
    ).toMatchObject({
      ok: false,
      error: {code: 'LIMIT_EXCEEDED'},
    });
    expect(
      parseTiff(built.value, {
        ...DEFAULT_LIMITS,
        maxContainerEntries: 3,
      }).ok
    ).toBe(true);
  });

  test('parses a SubIFD pointer array larger than the spread argument limit', () => {
    const count = 150_000;
    const parsed = parseTiff(subIfdPointerArray(count));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.value.ifds).toHaveLength(2);
    expect(parsed.value.sharedOffsets.size).toBe(1);
    expect(parsed.value.diagnostics).toHaveLength(count - 1);
    expect(parsed.value.diagnostics[0]!.code).toBe('TIFF_SHARED_IFD');
    expect(parsed.value.diagnostics.at(-1)!.code).toBe('TIFF_SHARED_IFD');
  });

  test('charges maxContainerEntries for repeated SubIFD pointer references', () => {
    const count = 10;
    const bytes = subIfdPointerArray(count);
    expect(
      parseTiff(bytes, {
        ...DEFAULT_LIMITS,
        maxContainerEntries: count + 1,
      })
    ).toMatchObject({
      ok: false,
      error: {code: 'LIMIT_EXCEEDED'},
    });
    expect(
      parseTiff(bytes, {
        ...DEFAULT_LIMITS,
        maxContainerEntries: count + 2,
      }).ok
    ).toBe(true);
  });
});

describe('EXIF/TIFF companion field rules', () => {
  test('decodes and encodes EXIF date subsecond and offset companions across IFDs', () => {
    const built = buildTiff({
      entries: [
        {tag: 0x01_32, type: 2, valueBytes: ascii('2024:02:29 23:59:58')},
      ],
      children: [
        {
          tag: 0x87_69,
          ifd: {
            entries: [
              {tag: 0x92_90, type: 2, valueBytes: ascii('123')},
              {tag: 0x90_10, type: 2, valueBytes: ascii('+02:30')},
            ],
          },
        },
      ],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseTiff(built.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const graph = parsed.value;
    const date = mappedEntry(graph, 'date.modified', 0x01_32)!;
    const subsecond = mappedEntry(graph, 'date.modified', 0x92_90)!;
    const offset = mappedEntry(graph, 'date.modified', 0x90_10)!;
    const decoded = decodeTiffExifDateTime(date, graph.byteOrder, {
      subsecond,
      offset,
    });
    expect(decoded).toEqual({
      value: {
        kind: 'temporal',
        includesDate: true,
        includesTime: true,
        year: 2024,
        month: 2,
        day: 29,
        hour: 23,
        minute: 59,
        second: 58,
        fractionalSecond: '123',
        zone: 'stated',
        utcOffsetMinutes: 150,
        precision: 'subsecond',
      },
      state: 'known',
      diagnostics: [],
    });
    expect(encodeTiffExifDateTime(decoded.value!)).toEqual({
      ok: true,
      value: {
        date: ascii('2024:02:29 23:59:58'),
        subsecond: ascii('123'),
        offset: ascii('+02:30'),
      },
    });
  });

  test('keeps EXIF dates incomplete when the offset companion is missing or invalid', () => {
    const built = buildTiff({
      entries: [],
      children: [
        {
          tag: 0x87_69,
          ifd: {
            entries: [
              {
                tag: 0x90_03,
                type: 2,
                valueBytes: ascii('2024:12:26 14:25:51'),
              },
              {tag: 0x92_91, type: 2, valueBytes: ascii('5')},
            ],
          },
        },
      ],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseTiff(built.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const graph = parsed.value;
    const missing = decodeTiffExifDateTime(
      mappedEntry(graph, 'date.taken', 0x90_03)!,
      graph.byteOrder,
      {subsecond: mappedEntry(graph, 'date.taken', 0x92_91)}
    );
    expect(missing.state).toBe('incomplete');
    expect(missing.value).toMatchObject({
      year: 2024,
      month: 12,
      day: 26,
      hour: 14,
      minute: 25,
      second: 51,
      fractionalSecond: '5',
      zone: 'floating',
      utcOffsetMinutes: null,
    });
    expect(missing.diagnostics.map((item) => item.code)).toContain(
      'EXIF_OFFSET_MISSING'
    );

    const invalidBuilt = buildTiff({
      entries: [],
      children: [
        {
          tag: 0x87_69,
          ifd: {
            entries: [
              {
                tag: 0x90_03,
                type: 2,
                valueBytes: ascii('2024:12:26 14:25:51'),
              },
              {tag: 0x90_11, type: 2, valueBytes: ascii('not-an-offset')},
            ],
          },
        },
      ],
    });
    expect(invalidBuilt.ok).toBe(true);
    if (!invalidBuilt.ok) {
      return;
    }
    const invalidParsed = parseTiff(invalidBuilt.value);
    expect(invalidParsed.ok).toBe(true);
    if (!invalidParsed.ok) {
      return;
    }
    const invalidGraph = invalidParsed.value;
    const invalid = decodeTiffExifDateTime(
      mappedEntry(invalidGraph, 'date.taken', 0x90_03)!,
      invalidGraph.byteOrder,
      {offset: mappedEntry(invalidGraph, 'date.taken', 0x90_11)}
    );
    expect(invalid.state).toBe('incomplete');
    expect(invalid.value).toMatchObject({
      year: 2024,
      month: 12,
      day: 26,
      hour: 14,
      minute: 25,
      second: 51,
      zone: 'unknown',
      utcOffsetMinutes: null,
    });
    expect(invalid.diagnostics.map((item) => item.code)).toContain(
      'EXIF_OFFSET_INVALID'
    );
  });

  test('decodes and encodes GPS date and time as defined UTC', () => {
    const built = buildTiff({
      entries: [],
      children: [
        {
          tag: 0x88_25,
          ifd: {
            entries: [
              {tag: 0x00_1d, type: 2, valueBytes: ascii('2024:12:26')},
              {tag: 0x00_07, type: 2, valueBytes: ascii('14:25:51.500')},
            ],
          },
        },
      ],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseTiff(built.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const graph = parsed.value;
    const date = decodeTiffGpsDate(
      mappedEntry(graph, 'gps.date', 0x00_1d)!,
      graph.byteOrder
    );
    expect(date).toEqual({
      value: {
        kind: 'temporal',
        includesDate: true,
        includesTime: false,
        year: 2024,
        month: 12,
        day: 26,
        zone: 'defined-utc',
        utcOffsetMinutes: 0,
        precision: 'day',
      },
      state: 'known',
      diagnostics: [],
    });
    const time = decodeTiffGpsTime(
      mappedEntry(graph, 'gps.time', 0x00_07)!,
      graph.byteOrder
    );
    expect(time).toEqual({
      value: {
        kind: 'temporal',
        includesDate: false,
        includesTime: true,
        hour: 14,
        minute: 25,
        second: 51,
        fractionalSecond: '500',
        zone: 'defined-utc',
        utcOffsetMinutes: 0,
        precision: 'subsecond',
      },
      state: 'known',
      diagnostics: [],
    });
    expect(encodeTiffGpsDate(date.value!)).toEqual({
      ok: true,
      value: ascii('2024:12:26'),
    });
    expect(encodeTiffGpsTime(time.value!)).toMatchObject({
      ok: false,
      error: {code: 'VALUE_NOT_REPRESENTABLE'},
    });
    const rationalSeconds = encodeTiffRationals(
      [
        {numerator: 14, denominator: 1},
        {numerator: 25, denominator: 1},
        {numerator: 103, denominator: 2},
      ],
      false,
      'little'
    );
    expect(rationalSeconds.ok).toBe(true);
    if (rationalSeconds.ok) {
      expect(
        encodeTiffGpsTime({...time.value!, fractionalSecond: '5'}, 'little')
      ).toEqual({ok: true, value: rationalSeconds.value});
    }
  });

  test('decodes rational GPS time without rounding inexact seconds', () => {
    const exact = encodeTiffRationals(
      [
        {numerator: 14, denominator: 1},
        {numerator: 25, denominator: 1},
        {numerator: 103, denominator: 2},
      ],
      false,
      'little'
    );
    if (!exact.ok) {
      throw new Error(exact.error.message);
    }
    const built = buildTiff({
      entries: [],
      children: [
        {
          tag: 0x88_25,
          ifd: {entries: [{tag: 0x00_07, type: 5, valueBytes: exact.value}]},
        },
      ],
    });
    if (!built.ok) {
      throw new Error(built.error.message);
    }
    const parsed = parseTiff(built.value);
    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }
    const time = decodeTiffGpsTime(
      mappedEntry(parsed.value, 'gps.time', 0x00_07)!,
      parsed.value.byteOrder
    );
    expect(time.value).toMatchObject({
      hour: 14,
      minute: 25,
      second: 51,
      fractionalSecond: '5',
      zone: 'defined-utc',
      precision: 'subsecond',
    });

    const inexact = encodeTiffRationals(
      [
        {numerator: 14, denominator: 1},
        {numerator: 25, denominator: 1},
        {numerator: 1, denominator: 3},
      ],
      false,
      'little'
    );
    if (!inexact.ok) {
      throw new Error(inexact.error.message);
    }
    const inexactBuilt = buildTiff({
      entries: [],
      children: [
        {
          tag: 0x88_25,
          ifd: {
            entries: [{tag: 0x00_07, type: 5, valueBytes: inexact.value}],
          },
        },
      ],
    });
    if (!inexactBuilt.ok) {
      throw new Error(inexactBuilt.error.message);
    }
    const inexactParsed = parseTiff(inexactBuilt.value);
    if (!inexactParsed.ok) {
      throw new Error(inexactParsed.error.message);
    }
    const badTime = decodeTiffGpsTime(
      mappedEntry(inexactParsed.value, 'gps.time', 0x00_07)!,
      inexactParsed.value.byteOrder
    );
    expect(badTime.value).toBeNull();
    expect(badTime.state).toBe('invalid');
    expect(badTime.diagnostics.map((item) => item.code)).toContain(
      'GPS_TIME_INVALID'
    );
  });

  test('decodes and encodes GPS coordinate references and altitude sign', () => {
    const built = buildTiff({
      entries: [],
      children: [
        {
          tag: 0x88_25,
          ifd: {
            entries: [
              {tag: 0x00_01, type: 2, valueBytes: ascii('S')},
              {tag: 0x00_02, type: 5, valueBytes: gpsRationals()},
              {tag: 0x00_03, type: 2, valueBytes: ascii('W')},
              {
                tag: 0x00_04,
                type: 5,
                valueBytes: encodedRationals([
                  {numerator: 122, denominator: 1},
                  {numerator: 15, denominator: 1},
                  {numerator: 0, denominator: 1},
                ]),
              },
              {tag: 0x00_05, type: 1, valueBytes: numbers(1, [0])},
              {
                tag: 0x00_06,
                type: 5,
                valueBytes: encodedRationals([
                  {numerator: 100, denominator: 1},
                ]),
              },
            ],
          },
        },
      ],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseTiff(built.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const graph = parsed.value;
    const latitude = decodeTiffCoordinate(
      mappedEntry(graph, 'gps.latitude', 0x00_02)!,
      'latitude',
      graph.byteOrder,
      mappedEntry(graph, 'gps.latitude', 0x00_01)
    );
    expect(latitude).toEqual({
      value: {kind: 'coordinate', axis: 'latitude', degrees: -48.5},
      state: 'known',
      diagnostics: [],
    });
    const longitude = decodeTiffCoordinate(
      mappedEntry(graph, 'gps.longitude', 0x00_04)!,
      'longitude',
      graph.byteOrder,
      mappedEntry(graph, 'gps.longitude', 0x00_03)
    );
    expect(longitude).toEqual({
      value: {kind: 'coordinate', axis: 'longitude', degrees: -122.25},
      state: 'known',
      diagnostics: [],
    });
    const altitude = decodeTiffGpsAltitude(
      mappedEntry(graph, 'gps.altitude', 0x00_06)!,
      graph.byteOrder,
      mappedEntry(graph, 'gps.altitude', 0x00_05)
    );
    expect(altitude).toEqual({
      value: {
        kind: 'measure',
        value: 100,
        unit: 'm',
        exact: {numerator: 100, denominator: 1},
      },
      state: 'known',
      diagnostics: [],
    });
    const encodedCoordinate = encodeTiffCoordinate(latitude.value!);
    expect(encodedCoordinate.ok).toBe(true);
    if (encodedCoordinate.ok) {
      expect(encodedCoordinate.value.reference).toEqual(ascii('S'));
      const rebuilt = buildTiff({
        entries: [],
        children: [
          {
            tag: 0x88_25,
            ifd: {
              entries: [
                {
                  tag: 0x00_01,
                  type: 2,
                  valueBytes: encodedCoordinate.value.reference,
                },
                {
                  tag: 0x00_02,
                  type: 5,
                  valueBytes: encodedCoordinate.value.degrees,
                },
              ],
            },
          },
        ],
      });
      expect(rebuilt.ok).toBe(true);
      if (rebuilt.ok) {
        const rebuiltParsed = parseTiff(rebuilt.value);
        expect(rebuiltParsed.ok).toBe(true);
        if (rebuiltParsed.ok) {
          expect(
            decodeTiffCoordinate(
              mappedEntry(rebuiltParsed.value, 'gps.latitude', 0x00_02)!,
              'latitude',
              rebuiltParsed.value.byteOrder,
              mappedEntry(rebuiltParsed.value, 'gps.latitude', 0x00_01)
            )
          ).toEqual(latitude);
        }
      }
    }
    const encodedAltitude = encodeTiffGpsAltitude({
      kind: 'measure',
      value: -12.5,
      unit: 'm',
    });
    expect(encodedAltitude.ok).toBe(true);
    if (encodedAltitude.ok) {
      expect(encodedAltitude.value.reference).toEqual(numbers(1, [1]));
      expect(encodedAltitude.value.altitude).toEqual(
        encodedRationals([{numerator: 25, denominator: 2}])
      );
      const rebuilt = buildTiff({
        entries: [],
        children: [
          {
            tag: 0x88_25,
            ifd: {
              entries: [
                {
                  tag: 0x00_05,
                  type: 1,
                  valueBytes: encodedAltitude.value.reference,
                },
                {
                  tag: 0x00_06,
                  type: 5,
                  valueBytes: encodedAltitude.value.altitude,
                },
              ],
            },
          },
        ],
      });
      expect(rebuilt.ok).toBe(true);
      if (rebuilt.ok) {
        const rebuiltParsed = parseTiff(rebuilt.value);
        expect(rebuiltParsed.ok).toBe(true);
        if (rebuiltParsed.ok) {
          expect(
            decodeTiffGpsAltitude(
              mappedEntry(rebuiltParsed.value, 'gps.altitude', 0x00_06)!,
              rebuiltParsed.value.byteOrder,
              mappedEntry(rebuiltParsed.value, 'gps.altitude', 0x00_05)
            )
          ).toEqual({
            value: {
              kind: 'measure',
              value: -12.5,
              unit: 'm',
              exact: {numerator: -25, denominator: 2},
            },
            state: 'known',
            diagnostics: [],
          });
        }
      }
    }
    const missingReference = decodeTiffCoordinate(
      mappedEntry(graph, 'gps.latitude', 0x00_02)!,
      'latitude',
      graph.byteOrder
    );
    expect(missingReference).toMatchObject({
      value: null,
      state: 'incomplete',
    });
    expect(missingReference.diagnostics.map((item) => item.code)).toContain(
      'COORDINATE_COMPANION_MISSING'
    );
  });

  test('decodes default and centimetre resolution units and encodes exact px/in values', () => {
    const built = buildTiff({
      entries: [
        {
          tag: 0x01_1a,
          type: 5,
          valueBytes: encodedRationals([{numerator: 300, denominator: 1}]),
        },
      ],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseTiff(built.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const graph = parsed.value;
    expect(
      decodeTiffResolution(
        mappedEntry(graph, 'technical.xResolution', 0x01_1a)!,
        graph.byteOrder
      )
    ).toEqual({
      value: {
        kind: 'measure',
        value: 300,
        unit: 'px/in',
        exact: {numerator: 300, denominator: 1},
      },
      state: 'known',
      diagnostics: [],
    });

    const centimetres = buildTiff({
      entries: [
        {
          tag: 0x01_1a,
          type: 5,
          valueBytes: encodedRationals([{numerator: 300, denominator: 1}]),
        },
        {tag: 0x01_28, type: 3, valueBytes: numbers(3, [3])},
      ],
    });
    expect(centimetres.ok).toBe(true);
    if (!centimetres.ok) {
      return;
    }
    const centimetreParsed = parseTiff(centimetres.value);
    expect(centimetreParsed.ok).toBe(true);
    if (!centimetreParsed.ok) {
      return;
    }
    const converted = decodeTiffResolution(
      mappedEntry(centimetreParsed.value, 'technical.xResolution', 0x01_1a)!,
      centimetreParsed.value.byteOrder,
      mappedEntry(centimetreParsed.value, 'technical.xResolution', 0x01_28)
    );
    expect(converted).toEqual({
      value: {
        kind: 'measure',
        value: 762,
        unit: 'px/in',
        exact: {numerator: 762, denominator: 1},
        derived: true,
      },
      state: 'known',
      diagnostics: [],
    });

    const noUnit = buildTiff({
      entries: [
        {
          tag: 0x01_1a,
          type: 5,
          valueBytes: encodedRationals([{numerator: 72, denominator: 1}]),
        },
        {tag: 0x01_28, type: 3, valueBytes: numbers(3, [1])},
      ],
    });
    expect(noUnit.ok).toBe(true);
    if (!noUnit.ok) {
      return;
    }
    const noUnitParsed = parseTiff(noUnit.value);
    expect(noUnitParsed.ok).toBe(true);
    if (noUnitParsed.ok) {
      const invalidUnit = decodeTiffResolution(
        mappedEntry(noUnitParsed.value, 'technical.xResolution', 0x01_1a)!,
        noUnitParsed.value.byteOrder,
        mappedEntry(noUnitParsed.value, 'technical.xResolution', 0x01_28)
      );
      expect(invalidUnit).toMatchObject({value: null, state: 'invalid'});
      expect(invalidUnit.diagnostics.map((item) => item.code)).toContain(
        'RESOLUTION_UNIT_INVALID'
      );
    }

    const encoded = encodeTiffResolution(converted.value!, 'little', 3);
    expect(encoded.ok).toBe(true);
    if (encoded.ok) {
      expect(encoded.value.resolution).toEqual(
        encodedRationals([{numerator: 300, denominator: 1}])
      );
      expect(encoded.value.unit).toEqual(numbers(3, [3]));
      const big = encodeTiffResolution(converted.value!, 'big', 3);
      expect(big.ok).toBe(true);
      if (big.ok) {
        const rebuilt = buildTiff(
          {
            entries: [
              {tag: 0x01_1a, type: 5, valueBytes: big.value.resolution},
              {tag: 0x01_28, type: 3, valueBytes: big.value.unit},
            ],
          },
          {byteOrder: 'big'}
        );
        expect(rebuilt.ok).toBe(true);
        if (rebuilt.ok) {
          const rebuiltParsed = parseTiff(rebuilt.value);
          expect(rebuiltParsed.ok).toBe(true);
          if (rebuiltParsed.ok) {
            expect(
              decodeTiffResolution(
                mappedEntry(
                  rebuiltParsed.value,
                  'technical.xResolution',
                  0x01_1a
                )!,
                rebuiltParsed.value.byteOrder,
                mappedEntry(
                  rebuiltParsed.value,
                  'technical.xResolution',
                  0x01_28
                )
              )
            ).toEqual(converted);
          }
        }
      }
    }
  });
});

describe('EXIF/TIFF offset-preserving overlay', () => {
  test('replaces one long value, preserves unrelated bytes and zeros the old value', () => {
    const {bytes, graph} = overlayFixture();
    const ifd0 = graph.ifds[0]!;
    const edited = editTiffEntries(graph, [
      {
        ifdOffset: ifd0.offset,
        tag: 0x01_0f,
        valueBytes: ascii('NewCameraToken'),
      },
    ]);
    expect(edited.ok).toBe(true);
    if (!edited.ok) {
      return;
    }
    const after = parseTiff(edited.value);
    expect(after.ok).toBe(true);
    if (!after.ok) {
      return;
    }
    const newMake = findEntry(
      after.value,
      after.value.firstIfdOffset,
      0x01_0f
    )!;
    expect(decodeTiffEntryValue(newMake, after.value.byteOrder)).toEqual({
      ok: true,
      value: {kind: 'ascii', text: 'NewCameraToken'},
    });
    const orientation = findEntry(
      after.value,
      after.value.firstIfdOffset,
      0x01_12
    )!;
    expect(decodeTiffIntegers(orientation, after.value.byteOrder)).toEqual({
      ok: true,
      value: [6],
    });
    expect(
      decodeTiffEntryValue(
        findEntry(after.value, after.value.firstIfdOffset, 0x01_0e)!,
        after.value.byteOrder
      )
    ).toEqual({ok: true, value: {kind: 'ascii', text: 'UnrelatedToken'}});
    expect(indexOfBytes(edited.value, ascii('OldCameraToken'))).toBe(-1);
    expect(indexOfBytes(edited.value, ascii('UnrelatedToken'))).toBeGreaterThan(
      -1
    );
    expect(bytes.length).toBeGreaterThan(0);
  });

  test('deletes a value and its old external bytes without moving opaque tags', () => {
    const {graph} = overlayFixture();
    const ifd0 = graph.ifds[0]!;
    const edited = editTiffEntries(graph, [
      {ifdOffset: ifd0.offset, tag: 0x01_0f, valueBytes: null},
    ]);
    expect(edited.ok).toBe(true);
    if (!edited.ok) {
      return;
    }
    expect(indexOfBytes(edited.value, ascii('OldCameraToken'))).toBe(-1);
    const after = parseTiff(edited.value);
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(
        findEntry(after.value, after.value.firstIfdOffset, 0x01_0f)
      ).toBeUndefined();
      expect(
        decodeTiffEntryValue(
          findEntry(after.value, after.value.firstIfdOffset, 0x01_0e)!,
          after.value.byteOrder
        )
      ).toEqual({ok: true, value: {kind: 'ascii', text: 'UnrelatedToken'}});
    }
  });

  test('adds a tag into an existing IFD and rejects structural edits', () => {
    const {graph} = overlayFixture();
    const ifd0 = graph.ifds[0]!;
    const added = editTiffEntries(graph, [
      {
        ifdOffset: ifd0.offset,
        tag: 0x01_31,
        type: 2,
        valueBytes: ascii('Software'),
      },
    ]);
    expect(added.ok).toBe(true);
    if (added.ok) {
      const after = parseTiff(added.value);
      expect(after.ok).toBe(true);
      if (after.ok) {
        expect(
          decodeTiffEntryValue(
            findEntry(after.value, after.value.firstIfdOffset, 0x01_31)!,
            after.value.byteOrder
          )
        ).toEqual({ok: true, value: {kind: 'ascii', text: 'Software'}});
      }
    }
    const structural = editTiffEntries(graph, [
      {ifdOffset: ifd0.offset, tag: 0x87_69, valueBytes: null},
    ]);
    expect(structural).toMatchObject({
      ok: false,
      error: {code: 'OPERATION_UNSUPPORTED'},
    });
  });

  test('adds and removes child IFDs and allows explicit type changes', () => {
    const built = buildTiff({
      entries: [{tag: 0x01_0f, type: 2, valueBytes: ascii('ParentCamera')}],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseTiff(built.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const root = parsed.value.ifds[0]!;
    const added = editTiffGraph(parsed.value, [], {
      additions: [
        {
          parentIfdOffset: root.offset,
          pointerTag: 0x87_69,
          entries: [
            {
              tag: 0x90_03,
              type: 2,
              valueBytes: ascii('2025:01:02 03:04:05'),
            },
          ],
        },
      ],
    });
    expect(added.ok).toBe(true);
    if (!added.ok) {
      return;
    }
    const addedGraph = parseTiff(added.value);
    expect(addedGraph.ok).toBe(true);
    if (addedGraph.ok) {
      const exif = addedGraph.value.ifds.find((ifd) => ifd.role === 'exif');
      expect(exif).toBeDefined();
      expect(exif?.parentOffset).not.toBeUndefined();
      expect(
        decodeTiffEntryValue(
          exif!.entries.find((entry) => entry.tag === 0x90_03)!,
          addedGraph.value.byteOrder
        )
      ).toEqual({
        ok: true,
        value: {kind: 'ascii', text: '2025:01:02 03:04:05'},
      });
      const rootAfter = addedGraph.value.ifds.find(
        (ifd) => ifd.role === 'ifd0'
      )!;
      expect(rootAfter.entries.some((entry) => entry.tag === 0x87_69)).toBe(
        true
      );
      const emptyBuilt = buildTiff({
        entries: [{tag: 0x01_0f, type: 2, valueBytes: ascii('ParentCamera')}],
        children: [{tag: 0x87_69, ifd: {entries: []}}],
      });
      expect(emptyBuilt.ok).toBe(true);
      if (!emptyBuilt.ok) {
        return;
      }
      const emptyGraph = parseTiff(emptyBuilt.value);
      expect(emptyGraph.ok).toBe(true);
      if (emptyGraph.ok) {
        const emptyRoot = emptyGraph.value.ifds.find(
          (ifd) => ifd.role === 'ifd0'
        )!;
        const emptyExif = emptyGraph.value.ifds.find(
          (ifd) => ifd.role === 'exif'
        )!;
        const removed = editTiffGraph(emptyGraph.value, [], {
          removals: [
            {
              ifdOffset: emptyExif.offset,
              parentIfdOffset: emptyRoot.offset,
              pointerTag: 0x87_69,
            },
          ],
        });
        expect(removed.ok).toBe(true);
        if (removed.ok) {
          const afterRemove = parseTiff(removed.value);
          expect(afterRemove.ok).toBe(true);
          if (afterRemove.ok) {
            expect(
              afterRemove.value.ifds.some((ifd) => ifd.role === 'exif')
            ).toBe(false);
            expect(
              afterRemove.value.ifds[0]!.entries.some(
                (entry) => entry.tag === 0x87_69
              )
            ).toBe(false);
          }
        }
      }
    }
    const bigEndian = buildTiff(
      {
        entries: [{tag: 0x01_0f, type: 2, valueBytes: ascii('Type Camera')}],
      },
      {byteOrder: 'big'}
    );
    expect(bigEndian.ok).toBe(true);
    if (!bigEndian.ok) {
      return;
    }
    const typeParsed = parseTiff(bigEndian.value);
    expect(typeParsed.ok).toBe(true);
    if (!typeParsed.ok) {
      return;
    }
    const typeRoot = typeParsed.value.ifds[0]!;
    const rejected = editTiffEntries(typeParsed.value, [
      {
        ifdOffset: typeRoot.offset,
        tag: 0x01_0f,
        type: 3,
        valueBytes: numbers(3, [7], false),
      },
    ]);
    expect(rejected).toMatchObject({
      ok: false,
      error: {code: 'TIFF_EDIT_INVALID'},
    });
    const changedType = editTiffEntries(typeParsed.value, [
      {
        ifdOffset: typeRoot.offset,
        tag: 0x01_0f,
        type: 3,
        valueBytes: numbers(3, [7], false),
        allowTypeChange: true,
      },
    ]);
    expect(changedType.ok).toBe(true);
    if (changedType.ok) {
      const changedGraph = parseTiff(changedType.value);
      expect(changedGraph.ok).toBe(true);
      if (changedGraph.ok) {
        const entry = changedGraph.value.ifds[0]!.entries.find(
          (candidate) => candidate.tag === 0x01_0f
        )!;
        expect(entry.type).toBe(3);
        expect(
          decodeTiffEntryValue(entry, changedGraph.value.byteOrder)
        ).toEqual({ok: true, value: {kind: 'integers', values: [7]}});
      }
    }
  });

  test('copies an unknown field type while editing another tag and blocks editing the opaque entry', () => {
    const {graph} = overlayFixture();
    const ifd0 = graph.ifds[0]!;
    const unknownEntry = ifd0.entries.find((entry) => entry.tag === 0x01_12)!;
    const rawDirectory = graph.bytes.slice();
    const entryOffset =
      unknownEntry.directoryOffset + 2 + unknownEntry.index * 12;
    new DataView(rawDirectory.buffer).setUint16(
      entryOffset + 2,
      0x99,
      graph.byteOrder === 'little'
    );
    const mutated = parseTiff(rawDirectory);
    expect(mutated.ok).toBe(true);
    if (!mutated.ok) {
      return;
    }
    expect(
      mutated.value.ifds[0]!.entries.find((entry) => entry.tag === 0x01_12)!
        .typeKnown
    ).toBe(false);
    const edited = editTiffEntries(mutated.value, [
      {
        ifdOffset: mutated.value.firstIfdOffset,
        tag: 0x01_0f,
        valueBytes: ascii('ChangedCamera'),
      },
    ]);
    expect(edited.ok).toBe(true);
    if (edited.ok) {
      const after = parseTiff(edited.value);
      expect(after.ok).toBe(true);
      if (after.ok) {
        const preserved = after.value.ifds[0]!.entries.find(
          (entry) => entry.tag === 0x01_12
        )!;
        expect(preserved.type).toBe(0x99);
        expect(preserved.typeKnown).toBe(false);
        expect(
          after.value.bytes.subarray(
            preserved.directoryOffset + 2 + preserved.index * 12 + 8,
            preserved.directoryOffset + 2 + preserved.index * 12 + 12
          )
        ).toEqual(rawDirectory.subarray(entryOffset + 8, entryOffset + 12));
      }
    }
    const blocked = editTiffEntries(mutated.value, [
      {ifdOffset: mutated.value.firstIfdOffset, tag: 0x01_12, valueBytes: null},
    ]);
    expect(blocked).toMatchObject({
      ok: false,
      error: {code: 'OPERATION_UNSUPPORTED'},
    });
  });

  test('keeps shared pointers and blocks rewriting a shared IFD', () => {
    const built = buildTiff({
      entries: [],
      children: [
        {
          tag: 330,
          ifd: {
            entries: [
              {tag: 0x01_0e, type: 2, valueBytes: ascii('SharedChildValue')},
            ],
          },
        },
        {
          tag: 330,
          ifd: {
            entries: [
              {tag: 0x01_0e, type: 2, valueBytes: ascii('SharedChildValue')},
            ],
          },
        },
      ],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseTiff(built.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const root = parsed.value.ifds.find((ifd) => ifd.role === 'ifd0')!;
    const pointerEntry = root.entries.find((entry) => entry.tag === 330)!;
    expect(pointerEntry.valueOffset).not.toBeNull();
    const sharedBytes = built.value.slice();
    const sharedView = new DataView(sharedBytes.buffer);
    const firstChildOffset = sharedView.getUint32(
      pointerEntry.valueOffset!,
      true
    );
    const secondChildOffset = sharedView.getUint32(
      pointerEntry.valueOffset! + 4,
      true
    );
    expect(secondChildOffset).not.toBe(firstChildOffset);
    sharedView.setUint32(pointerEntry.valueOffset! + 4, firstChildOffset, true);
    const shared = parseTiff(sharedBytes);
    expect(shared.ok).toBe(true);
    if (!shared.ok) {
      return;
    }
    expect(shared.value.sharedOffsets.has(firstChildOffset)).toBe(true);
    expect(shared.value.diagnostics.map((item) => item.code)).toContain(
      'TIFF_SHARED_IFD'
    );
    const blocked = editTiffEntries(shared.value, [
      {
        ifdOffset: firstChildOffset,
        tag: 0x01_0e,
        valueBytes: ascii('ChangedChild'),
      },
    ]);
    expect(blocked).toMatchObject({
      ok: false,
      error: {code: 'OPERATION_UNSUPPORTED'},
    });
    const rootEdited = editTiffEntries(shared.value, [
      {
        ifdOffset: shared.value.firstIfdOffset,
        tag: 0x01_31,
        type: 2,
        valueBytes: ascii('Software'),
      },
    ]);
    expect(rootEdited.ok).toBe(true);
    if (!rootEdited.ok) {
      return;
    }
    const after = parseTiff(rootEdited.value);
    expect(after.ok).toBe(true);
    if (!after.ok) {
      return;
    }
    expect(after.value.sharedOffsets.has(firstChildOffset)).toBe(true);
    const afterRoot = after.value.ifds.find((ifd) => ifd.role === 'ifd0')!;
    const pointerAfter = afterRoot.entries.find((entry) => entry.tag === 330)!;
    expect(decodeTiffIntegers(pointerAfter, after.value.byteOrder)).toEqual({
      ok: true,
      value: [firstChildOffset, firstChildOffset],
    });
    const child = after.value.byOffset.get(firstChildOffset)!;
    expect(
      decodeTiffEntryValue(
        child.entries.find((entry) => entry.tag === 0x01_0e)!,
        after.value.byteOrder
      )
    ).toEqual({ok: true, value: {kind: 'ascii', text: 'SharedChildValue'}});
  });

  test('keeps an external opaque value at its original offset while editing another tag', () => {
    const opaque = new Uint8Array(24);
    for (let index = 0; index < opaque.length; index += 1) {
      opaque[index] = index + 1;
    }
    const built = buildTiff({
      entries: [
        {tag: 0x01_0f, type: 2, valueBytes: ascii('CameraMake')},
        {tag: 0xea_1c, type: 7, valueBytes: opaque},
      ],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseTiff(built.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const before = parsed.value.ifds[0]!.entries.find(
      (entry) => entry.tag === 0xea_1c
    )!;
    expect(before.inline).toBe(false);
    expect(before.valueOffset).not.toBeNull();
    const edited = editTiffEntries(parsed.value, [
      {
        ifdOffset: parsed.value.firstIfdOffset,
        tag: 0x01_0f,
        valueBytes: ascii('ChangedCamera'),
      },
    ]);
    expect(edited.ok).toBe(true);
    if (!edited.ok) {
      return;
    }
    const after = parseTiff(edited.value);
    expect(after.ok).toBe(true);
    if (!after.ok) {
      return;
    }
    const preserved = after.value.ifds[0]!.entries.find(
      (entry) => entry.tag === 0xea_1c
    )!;
    expect(preserved.valueOffset).toBe(before.valueOffset);
    expect(preserved.valueBytes).toEqual(opaque);
    expect(
      edited.value.subarray(
        preserved.valueOffset!,
        preserved.valueOffset! + preserved.valueByteLength!
      )
    ).toEqual(opaque);
  });

  test('honours a caller-raised depth limit when editing the deepest IFD', () => {
    let leaf: TiffBuildIfd = {
      entries: [{tag: 0x01_0f, type: 2, valueBytes: ascii('DeepCamera')}],
    };
    for (let level = 0; level < 65; level += 1) {
      leaf = {
        entries: [],
        children: [{tag: 0x87_69, ifd: leaf}],
      };
    }
    const raised = {...DEFAULT_LIMITS, maxTreeDepth: 100};
    const built = buildTiff(leaf, {limits: raised});
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    expect(parseTiff(built.value).ok).toBe(false);
    const parsed = parseTiff(built.value, raised);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const deepest = parsed.value.ifds.find((ifd) => ifd.depth === 65)!;
    expect(deepest).toBeDefined();
    const edits = [
      {
        ifdOffset: deepest.offset,
        tag: 0x01_0f,
        valueBytes: ascii('ChangedDeepCamera'),
      },
    ];
    expect(editTiffEntries(parsed.value, edits)).toMatchObject({
      ok: false,
      error: {code: 'TIFF_WRITE_INVALID'},
    });
    const edited = editTiffEntries(parsed.value, edits, raised);
    expect(edited.ok).toBe(true);
    if (!edited.ok) {
      return;
    }
    const after = parseTiff(edited.value, raised);
    expect(after.ok).toBe(true);
    if (!after.ok) {
      return;
    }
    const changed = after.value.ifds.find((ifd) => ifd.depth === 65)!;
    expect(
      decodeTiffEntryValue(
        changed.entries.find((entry) => entry.tag === 0x01_0f)!,
        after.value.byteOrder
      )
    ).toEqual({ok: true, value: {kind: 'ascii', text: 'ChangedDeepCamera'}});
  });

  test('rewrites moved IFDs, clears old ranges and keeps every unrelated value', () => {
    const built = buildTiff({
      entries: [
        {tag: 0x01_0f, type: 2, valueBytes: ascii('CameraMaker')},
        {tag: 0x01_10, type: 2, valueBytes: ascii('CameraModel')},
        {tag: 0x01_12, type: 3, valueBytes: numbers(3, [6])},
      ],
      children: [
        {
          tag: 0x87_69,
          ifd: {
            entries: [
              {tag: 0x92_86, type: 7, valueBytes: ascii('KeepExifToken')},
              {
                tag: 0x90_03,
                type: 2,
                valueBytes: ascii('2024:12:26 14:25:51'),
              },
            ],
          },
        },
        {
          tag: 0x88_25,
          ifd: {
            entries: [
              {tag: 0x00_01, type: 2, valueBytes: ascii('N')},
              {tag: 0x00_02, type: 5, valueBytes: gpsRationals()},
            ],
          },
        },
      ],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseTiff(built.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const before = parsed.value;
    const root = before.ifds.find((ifd) => ifd.role === 'ifd0')!;
    const exif = before.ifds.find((ifd) => ifd.role === 'exif')!;
    const gps = before.ifds.find((ifd) => ifd.role === 'gps')!;
    const oldMake = root.entries.find((entry) => entry.tag === 0x01_0f)!;
    const oldDate = exif.entries.find((entry) => entry.tag === 0x90_03)!;
    const oldComment = exif.entries.find((entry) => entry.tag === 0x92_86)!;
    const edited = editTiffEntries(before, [
      {
        ifdOffset: root.offset,
        tag: 0x01_0f,
        valueBytes: ascii('ReplacementMakeToken'),
      },
      {
        ifdOffset: exif.offset,
        tag: 0x90_03,
        valueBytes: ascii('2025:01:02 03:04:05'),
      },
    ]);
    expect(edited.ok).toBe(true);
    if (!edited.ok) {
      return;
    }
    expect(
      isZeroed(
        edited.value.subarray(root.offset, root.offset + root.directoryLength)
      )
    ).toBe(true);
    expect(
      isZeroed(
        edited.value.subarray(exif.offset, exif.offset + exif.directoryLength)
      )
    ).toBe(true);
    expect(
      isZeroed(
        edited.value.subarray(
          oldMake.valueOffset!,
          oldMake.valueOffset! + oldMake.valueByteLength!
        )
      )
    ).toBe(true);
    expect(
      isZeroed(
        edited.value.subarray(
          oldDate.valueOffset!,
          oldDate.valueOffset! + oldDate.valueByteLength!
        )
      )
    ).toBe(true);
    expect(indexOfBytes(edited.value, ascii('CameraMaker'))).toBe(-1);
    expect(indexOfBytes(edited.value, ascii('2024:12:26 14:25:51'))).toBe(-1);
    const after = parseTiff(edited.value);
    expect(after.ok).toBe(true);
    if (!after.ok) {
      return;
    }
    expect(after.value.diagnostics).toEqual([]);
    expect(after.value.firstIfdOffset).not.toBe(root.offset);
    const afterRoot = after.value.ifds.find((ifd) => ifd.role === 'ifd0')!;
    const afterExif = after.value.ifds.find((ifd) => ifd.role === 'exif')!;
    const afterGps = after.value.ifds.find((ifd) => ifd.role === 'gps')!;
    expect(afterRoot.offset).not.toBe(root.offset);
    expect(afterExif.offset).not.toBe(exif.offset);
    expect(afterGps.offset).toBe(gps.offset);
    expect(
      decodeTiffEntryValue(
        afterRoot.entries.find((entry) => entry.tag === 0x01_0f)!,
        after.value.byteOrder
      )
    ).toEqual({ok: true, value: {kind: 'ascii', text: 'ReplacementMakeToken'}});
    expect(
      decodeTiffEntryValue(
        afterExif.entries.find((entry) => entry.tag === 0x90_03)!,
        after.value.byteOrder
      )
    ).toEqual({ok: true, value: {kind: 'ascii', text: '2025:01:02 03:04:05'}});
    const pointerNames = new Map([
      [0x87_69, afterExif.offset],
      [0x88_25, afterGps.offset],
    ]);
    for (const [beforeIfd, afterIfd] of [
      [root, afterRoot],
      [exif, afterExif],
      [gps, afterGps],
    ] as const) {
      for (const beforeEntry of beforeIfd.entries) {
        const afterEntry = afterIfd.entries.find(
          (entry) => entry.tag === beforeEntry.tag
        )!;
        if (pointerNames.has(beforeEntry.tag)) {
          expect(decodeTiffIntegers(afterEntry, after.value.byteOrder)).toEqual(
            {
              ok: true,
              value: [pointerNames.get(beforeEntry.tag)!],
            }
          );
          continue;
        }
        if (
          (beforeIfd === root && beforeEntry.tag === 0x01_0f) ||
          (beforeIfd === exif && beforeEntry.tag === 0x90_03)
        ) {
          continue;
        }
        expect(afterEntry.type).toBe(beforeEntry.type);
        expect(afterEntry.count).toBe(beforeEntry.count);
        expect(afterEntry.inline).toBe(beforeEntry.inline);
        expect(afterEntry.valueBytes).toEqual(beforeEntry.valueBytes);
        if (!beforeEntry.inline) {
          expect(afterEntry.valueOffset).toBe(beforeEntry.valueOffset);
        }
      }
    }
    expect(
      afterExif.entries.find((entry) => entry.tag === 0x92_86)!.valueBytes
    ).toEqual(oldComment.valueBytes);
  });

  test('edits more changed external values than a call-argument spread can hold', () => {
    const entries = valueTags(100).map((tag) => ({
      tag,
      type: 2,
      valueBytes: ascii(`Value${tag}`),
    }));
    let chain: TiffBuildIfd = {entries};
    for (let index = 1; index < 1320; index += 1) {
      chain = {entries, next: chain};
    }
    const built = buildTiff(chain);
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseTiff(built.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const replacement = ascii('Replacement');
    const edits = parsed.value.ifds.flatMap((ifd) =>
      ifd.entries.map((entry) => ({
        ifdOffset: ifd.offset,
        tag: entry.tag,
        valueBytes: replacement,
      }))
    );
    expect(edits.length).toBe(132_000);
    const edited = editTiffEntries(parsed.value, edits);
    expect(edited.ok).toBe(true);
    if (!edited.ok) {
      return;
    }
    const after = parseTiff(edited.value);
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(after.value.ifds).toHaveLength(1320);
    }
  });

  test('edits one entry in a 60,000-entry IFD within the linear work budget', () => {
    const tags = valueTags(60_000);
    const built = buildTiff({
      entries: tags.map((tag) => ({
        tag,
        type: 2,
        valueBytes: ascii(`Value${tag}`),
      })),
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseTiff(built.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const started = performance.now();
    const edited = editTiffEntries(parsed.value, [
      {
        ifdOffset: parsed.value.firstIfdOffset,
        tag: tags[0]!,
        valueBytes: ascii('ChangedValue'),
      },
    ]);
    const elapsed = performance.now() - started;
    expect(edited.ok).toBe(true);
    expect(elapsed).toBeLessThan(1500);
  });

  test('edits every entry of a 20,000-entry IFD within the linear work budget', () => {
    const tags = valueTags(20_000);
    const built = buildTiff({
      entries: tags.map((tag) => ({
        tag,
        type: 2,
        valueBytes: ascii(`Value${tag}`),
      })),
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseTiff(built.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const replacement = ascii('Replacement');
    const edits = parsed.value.ifds[0]!.entries.map((entry) => ({
      ifdOffset: parsed.value.firstIfdOffset,
      tag: entry.tag,
      valueBytes: replacement,
    }));
    const started = performance.now();
    const edited = editTiffEntries(parsed.value, edits);
    const elapsed = performance.now() - started;
    expect(edited.ok).toBe(true);
    expect(elapsed).toBeLessThan(1500);
  });
});
