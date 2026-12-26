import {describe, expect, test} from 'vite-plus/test';
import {
  buildTiff,
  decodeTiffEntryValue,
  decodeTiffIntegers,
  editTiffEntries,
  encodeTiffAscii,
  encodeTiffNumbers,
  encodeTiffRationals,
  parseTiff,
} from '../../src/codecs/exif-tiff.ts';
import type {TiffGraph} from '../../src/codecs/exif-tiff.ts';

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
      ['exif', 'gps', 'ifd0', 'next', 'subifd'].sort()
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

  test('copies an unknown field type as an opaque entry while editing another tag', () => {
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
  });
});
