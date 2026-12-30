import type {Inspection, Result} from '../../../src/core/contracts/model.ts';
import type {FixtureLedger} from '../../support/fixture-ledger.ts';

import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {describe, expect, test} from 'vite-plus/test';

import {
  buildTiff,
  encodeTiffAscii,
  encodeTiffRationals,
  parseTiff,
} from '../../../src/codecs/exif-tiff/index.ts';
import {buildXmpPacket} from '../../../src/codecs/xmp/index.ts';
import {BASELINE_IMAGE_FIELD_IDS} from '../../../src/core/fields/registry.ts';
import {DEFAULT_LIMITS} from '../../../src/core/primitives/limits.ts';
import {sha256Hex} from '../../../src/core/primitives/sha256.ts';
import {
  parseJpeg,
  spliceJpeg,
} from '../../../src/formats/jpeg/container/index.ts';
import {inspectJpeg} from '../../../src/formats/jpeg/inspect/jpeg.ts';
import {inspect, planClean, planEdit} from '../../../src/index.ts';
import {FIXTURE_GENERATORS} from '../../fixtures/generators.ts';
import ledgerData from '../../fixtures/ledger.json' with {type: 'json'};
import {
  readFixtureFiles,
  verifyFixtureLedger,
} from '../../support/fixture-ledger.ts';
import {canonicalInspectionSnapshot} from '../../support/inspection-snapshot.ts';

const FIXTURE_DIRECTORY = join(import.meta.dirname, '..', '..', 'fixtures');
const SNAPSHOT_DIRECTORY = join(FIXTURE_DIRECTORY, 'snapshots');
const LEDGER = ledgerData as FixtureLedger;
const FILES = readFixtureFiles(FIXTURE_DIRECTORY);
const SNAPSHOT_IDS = [
  'jpeg-baseline-plain',
  'jpeg-baseline-exif-rich',
  'jpeg-progressive-xmp-iptc-com',
  'jpeg-baseline-conflicting-copies',
  'jpeg-camera-canon-eos-600d',
  'jpeg-phone-iphone-7-plus',
  'jpeg-imagemagick-photo',
  'jpeg-trailing-residue',
  'jpeg-carriers-comprehensive',
  'jpeg-malformed-exif-family',
  'jpeg-malformed-optional-families',
] as const;

const XMP_HEADER = new TextEncoder().encode('http://ns.adobe.com/xap/1.0/\0');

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

type XmpSegmentContent =
  | {kind: 'simple'; text: string}
  | {kind: 'alt'; items: Array<{text: string; lang?: string}>};

function xmpSegment(
  prefix: string,
  namespaceUri: string,
  localName: string,
  content: XmpSegmentContent
): Uint8Array {
  const packet = buildXmpPacket([
    content.kind === 'simple'
      ? {
          prefix,
          namespaceUri,
          localName,
          kind: content.kind,
          text: content.text,
        }
      : {
          prefix,
          namespaceUri,
          localName,
          kind: content.kind,
          items: content.items,
        },
  ]);
  if (!packet.ok) {
    throw new Error(packet.error.message);
  }
  return concat([XMP_HEADER, packet.value]);
}

function isXmpExtendedScope(scope: string | undefined): boolean {
  return scope?.includes('xmp-extended:') ?? false;
}

function jpegWithSegments(
  segments: ReadonlyArray<{marker: number; payload: Uint8Array}>,
  baseId = 'jpeg-baseline-plain'
): Uint8Array {
  const base = fixtureBytes(baseId);
  const parsed = parseJpeg(base);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  const sosIndex = parsed.value.markers.findIndex(
    (marker) => marker.marker === 0xda
  );
  const spliced = spliceJpeg(
    base,
    segments.map((segment) => ({
      op: 'insert' as const,
      beforeIndex: sosIndex,
      marker: segment.marker,
      payload: segment.payload,
    }))
  );
  if (!spliced.ok) {
    throw new Error(spliced.error.message);
  }
  return spliced.value;
}

function fixtureBytes(id: string): Uint8Array {
  const record = LEDGER.fixtures.find((candidate) => candidate.id === id);
  if (!record) {
    throw new Error(`Fixture ${id} is missing from the ledger.`);
  }
  if (record.generator !== undefined) {
    const generator = FIXTURE_GENERATORS[record.generator];
    if (!generator) {
      throw new Error(`Fixture ${id} has no generator ${record.generator}.`);
    }
    return generator();
  }
  if (record.path === undefined) {
    throw new Error(`Fixture ${id} has no source.`);
  }
  const bytes = FILES[record.path];
  if (!bytes) {
    throw new Error(`Fixture ${id} has no file ${record.path}.`);
  }
  return bytes;
}

function inspectFixture(id: string): Result<Inspection> {
  return inspectJpeg(fixtureBytes(id));
}

function tiffAscii(text: string): Uint8Array {
  const encoded = encodeTiffAscii(text);
  if (!encoded.ok) {
    throw new Error(encoded.error.message);
  }
  return encoded.value;
}

function tiffRationals(
  values: ReadonlyArray<readonly [number, number]>
): Uint8Array {
  const encoded = encodeTiffRationals(
    values.map(([numerator, denominator]) => ({numerator, denominator})),
    false,
    'little'
  );
  if (!encoded.ok) {
    throw new Error(encoded.error.message);
  }
  return encoded.value;
}

function fieldView(inspection: Inspection, field: string) {
  return inspection.subjects[0]?.fields.find(
    (candidate) => candidate.field === field
  );
}

function derivedMeasure(value: number) {
  return {kind: 'measure', unit: 's', derived: true, value};
}

function storedMeasure(value: number) {
  return {
    kind: 'measure',
    unit: 's',
    exact: {numerator: 1, denominator: 80},
    value,
  };
}

describe('JPEG inspection', () => {
  test('every fixture record verifies before snapshots run', () => {
    expect(verifyFixtureLedger(LEDGER, FIXTURE_GENERATORS, FILES)).toEqual([]);
  });

  test('reports runtime capabilities for all image fields', () => {
    const inspected = inspectFixture('jpeg-baseline-plain');
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) {
      return;
    }
    const capabilities = inspected.value.capabilities;
    expect(capabilities.operations).toEqual({edit: true, clean: true});
    for (const field of BASELINE_IMAGE_FIELD_IDS) {
      expect(capabilities.fields[field]?.read, field).toBe(true);
    }
    expect(capabilities.fields['technical.bitsPerChannel']).toEqual({
      read: true,
      add: false,
      edit: false,
      delete: false,
      reason: 'STRUCTURAL_READ_ONLY',
    });
    expect(capabilities.fields['camera.make']).toEqual({
      read: true,
      add: true,
      edit: true,
      delete: true,
    });
  });

  for (const id of SNAPSHOT_IDS) {
    test(`matches the reviewed inspection snapshot for ${id}`, () => {
      const inspected = inspectFixture(id);
      expect(inspected.ok, id).toBe(true);
      if (!inspected.ok) {
        return;
      }
      const actual = canonicalInspectionSnapshot(inspected.value);
      const expected = canonicalInspectionSnapshot(
        JSON.parse(readFileSync(join(SNAPSHOT_DIRECTORY, `${id}.json`), 'utf8'))
      );
      expect(actual).toEqual(expected);
    });
  }

  test('tolerates runtime float variation only in derived snapshot measures', () => {
    expect(
      canonicalInspectionSnapshot(derivedMeasure(0.012048522073499537))
    ).toEqual(
      canonicalInspectionSnapshot(derivedMeasure(0.012048522073499539))
    );
    expect(
      canonicalInspectionSnapshot(derivedMeasure(0.012048522073499537))
    ).not.toEqual(canonicalInspectionSnapshot(derivedMeasure(0.0120485221)));
    expect(canonicalInspectionSnapshot(storedMeasure(0.0125))).not.toEqual(
      canonicalInspectionSnapshot(storedMeasure(0.0125001))
    );
  });

  test('reports fatal errors only for a broken mandatory JPEG structure', () => {
    const truncated = inspectFixture('jpeg-malformed-truncated-exif');
    expect(truncated.ok).toBe(false);
    if (!truncated.ok) {
      expect(truncated.error.code).toBe('JPEG_INVALID');
    }
    const malformedExif = inspectFixture('jpeg-malformed-exif-family');
    expect(malformedExif.ok).toBe(true);
    if (!malformedExif.ok) {
      return;
    }
    const exifEntry = malformedExif.value.entries.find(
      (entry) => entry.key === 'exif:block'
    );
    expect(exifEntry?.valueState).toBe('invalid');
    expect(exifEntry?.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(
      ['TIFF_INVALID']
    );
    expect(fieldView(malformedExif.value, 'camera.make')).toBeUndefined();
    expect(fieldView(malformedExif.value, 'comment')?.occurrences).toHaveLength(
      1
    );
    expect(
      malformedExif.value.entries.some((entry) => entry.family === 'icc')
    ).toBe(true);
  });

  test('keeps other families readable when optional families fail', () => {
    const inspected = inspectFixture('jpeg-malformed-optional-families');
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) {
      return;
    }
    expect(fieldView(inspected.value, 'camera.make')?.occurrences).toHaveLength(
      1
    );
    expect(fieldView(inspected.value, 'comment')?.occurrences).toHaveLength(2);
    for (const code of [
      'XML_NAMESPACE_UNDECLARED',
      'IPTC_IIM_INVALID',
      'XMP_EXTENDED_INVALID',
    ]) {
      expect(
        inspected.value.entries.some((entry) =>
          entry.diagnostics.some((diagnostic) => diagnostic.code === code)
        ),
        code
      ).toBe(true);
    }
  });

  test('reads all baseline fields from EXIF, XMP, IPTC, COM and structural homes', () => {
    const rich = inspectFixture('jpeg-baseline-exif-rich');
    expect(rich.ok).toBe(true);
    if (!rich.ok) {
      return;
    }
    const richFields = new Set(
      rich.value.subjects[0]?.fields.map((field) => field.field)
    );
    const exifBaseline = BASELINE_IMAGE_FIELD_IDS.filter(
      (field) => field !== 'technical.bitsPerChannel'
    );
    for (const field of exifBaseline) {
      expect(richFields.has(field), field).toBe(true);
    }
    expect(richFields.has('technical.bitsPerChannel')).toBe(true);

    const comprehensive = inspectFixture('jpeg-carriers-comprehensive');
    expect(comprehensive.ok).toBe(true);
    if (!comprehensive.ok) {
      return;
    }
    const root = comprehensive.value.subjects[0]!;
    const byField = new Map(root.fields.map((field) => [field.field, field]));
    expect(byField.get('author')?.occurrences[0]?.value).toEqual({
      kind: 'text-list',
      items: [
        {kind: 'text', text: 'PS Author One'},
        {kind: 'text', text: 'PS Author Two'},
      ],
    });
    expect(
      byField
        .get('gps.latitude')
        ?.occurrences.some((occurrence) => isXmpExtendedScope(occurrence.scope))
    ).toBe(true);
    expect(
      byField
        .get('exposure.flash')
        ?.occurrences.find((occurrence) => isXmpExtendedScope(occurrence.scope))
        ?.value
    ).toEqual({
      kind: 'flash',
      fired: true,
      mode: 'auto',
      redEye: false,
      returnDetected: true,
    });
    expect(
      byField.get('comment')?.occurrences.map((occurrence) => occurrence.state)
    ).toEqual(['known', 'known', 'invalid']);
    expect(comprehensive.value.subjects[1]?.kind).toBe('embedded-image');
    expect(
      comprehensive.value.resources.some(
        (resource) => resource.kind === 'embedded-image'
      )
    ).toBe(true);
  });

  test('reads little-endian MPF preview and functional auxiliary records', () => {
    const comprehensive = inspectFixture('jpeg-carriers-comprehensive');
    expect(comprehensive.ok).toBe(true);
    if (!comprehensive.ok) {
      return;
    }
    const mpfEntries = comprehensive.value.entries.filter(
      (entry) => entry.key === 'container:MPF/MPEntry'
    );
    expect(mpfEntries.map((entry) => entry.raw.data)).toMatchObject([
      {type: 0x03_00_00, length: 0, start: 0},
      {type: 0x01_00_01, typeLabel: 'Large Thumbnail (VGA equivalent)'},
      {type: 0x05_00_00, typeLabel: 'Gain Map Image'},
    ]);
    expect(
      comprehensive.value.diagnostics.some(
        (diagnostic) => diagnostic.code === 'MPF_IMAGE_INVALID'
      )
    ).toBe(false);
    expect(
      comprehensive.value.subjects.some(
        (subject) =>
          subject.id === 'jpeg:app2:mpf:1/mpf-image/2' &&
          subject.kind === 'embedded-image'
      )
    ).toBe(true);
    const trailing = comprehensive.value.entries.filter(
      (entry) => entry.key === 'container:trailing'
    );
    expect(trailing).toHaveLength(1);
    expect(trailing[0]?.raw.data).toEqual({length: 17});
  });

  test('reports both MPF tags when a malformed second IFD repeats a tag', () => {
    const mpfVersion = Uint8Array.of(0x30, 0x31, 0x30, 0x30);
    const mpfTiff = buildTiff({
      entries: [{tag: 0xb0_00, type: 7, valueBytes: mpfVersion}],
      next: {
        entries: [{tag: 0xb0_00, type: 7, valueBytes: mpfVersion}],
      },
    });
    if (!mpfTiff.ok) {
      throw new Error(mpfTiff.error.message);
    }
    const bytes = jpegWithSegments(
      [
        {
          marker: 0xe2,
          payload: concat([new TextEncoder().encode('MPF\0'), mpfTiff.value]),
        },
      ],
      'jpeg-baseline-exif-rich'
    );
    const inspected = inspectJpeg(bytes);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) {
      return;
    }
    const repeated = inspected.value.entries.filter(
      (entry) => entry.key === 'container:MPF/0xB000'
    );
    expect(repeated).toHaveLength(2);
    expect(new Set(repeated.map((entry) => entry.id)).size).toBe(2);
    expect(fieldView(inspected.value, 'camera.make')?.occurrences).toHaveLength(
      1
    );
  });

  test('keeps multiple SubIFDs with duplicate tags distinct', () => {
    const tiff = buildTiff({
      entries: [{tag: 0x01_0f, type: 2, valueBytes: tiffAscii('SubIFD Cam')}],
      children: [
        {
          tag: 330,
          ifd: {
            entries: [
              {tag: 0x01_0e, type: 2, valueBytes: tiffAscii('First child')},
            ],
          },
        },
        {
          tag: 330,
          ifd: {
            entries: [
              {tag: 0x01_0e, type: 2, valueBytes: tiffAscii('Second child')},
            ],
          },
        },
      ],
    });
    if (!tiff.ok) {
      throw new Error(tiff.error.message);
    }
    const inspected = inspectJpeg(
      jpegWithSegments([
        {
          marker: 0xe1,
          payload: concat([new TextEncoder().encode('Exif\0\0'), tiff.value]),
        },
      ])
    );
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) {
      return;
    }
    const subIfdEntries = inspected.value.entries.filter((entry) =>
      entry.key.startsWith('exif:SubIFD')
    );
    expect(subIfdEntries).toHaveLength(2);
    expect(new Set(subIfdEntries.map((entry) => entry.id)).size).toBe(2);
    expect(new Set(subIfdEntries.map((entry) => entry.scope)).size).toBe(2);
    expect(new Set(subIfdEntries.map((entry) => entry.raw.data))).toEqual(
      new Set(['First child', 'Second child'])
    );
    expect(fieldView(inspected.value, 'camera.make')?.occurrences).toHaveLength(
      1
    );
  });

  test('keeps multiple Exif and GPS IFDs with duplicate tags distinct', () => {
    const dateTaken = [
      {tag: 0x90_03, type: 2, valueBytes: tiffAscii('2024:01:02 03:04:05')},
    ];
    const tiff = buildTiff({
      entries: [
        {tag: 0x01_0f, type: 2, valueBytes: tiffAscii('Multi IFD Cam')},
      ],
      children: [
        {tag: 0x87_69, ifd: {entries: dateTaken}},
        {
          tag: 0x88_25,
          ifd: {
            entries: [{tag: 0x00_01, type: 2, valueBytes: tiffAscii('N')}],
          },
        },
      ],
      next: {
        entries: [],
        children: [
          {tag: 0x87_69, ifd: {entries: dateTaken}},
          {
            tag: 0x88_25,
            ifd: {
              entries: [{tag: 0x00_01, type: 2, valueBytes: tiffAscii('N')}],
            },
          },
        ],
      },
    });
    if (!tiff.ok) {
      throw new Error(tiff.error.message);
    }
    const inspected = inspectJpeg(
      jpegWithSegments([
        {
          marker: 0xe1,
          payload: concat([new TextEncoder().encode('Exif\0\0'), tiff.value]),
        },
      ])
    );
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) {
      return;
    }
    const exifEntries = inspected.value.entries.filter((entry) =>
      entry.key.startsWith('exif:ExifIFD')
    );
    expect(exifEntries).toHaveLength(2);
    expect(new Set(exifEntries.map((entry) => entry.id)).size).toBe(2);
    const gpsEntries = inspected.value.entries.filter((entry) =>
      entry.key.startsWith('exif:GPS')
    );
    expect(gpsEntries).toHaveLength(2);
    expect(new Set(gpsEntries.map((entry) => entry.id)).size).toBe(2);
    const dateViews = fieldView(inspected.value, 'date.taken')?.occurrences;
    expect(dateViews).toHaveLength(2);
    expect(new Set(dateViews?.map((occurrence) => occurrence.id)).size).toBe(2);
    expect(fieldView(inspected.value, 'camera.make')?.occurrences).toHaveLength(
      1
    );
  });

  test('does not apply an EXIF date offset from another IFD block', () => {
    const tiff = buildTiff({
      entries: [
        {
          tag: 0x01_32,
          type: 2,
          valueBytes: tiffAscii('2024:01:02 03:04:05'),
        },
      ],
      next: {
        entries: [],
        children: [
          {
            tag: 0x87_69,
            ifd: {
              entries: [
                {tag: 0x90_10, type: 2, valueBytes: tiffAscii('+05:00')},
                {tag: 0x92_90, type: 2, valueBytes: tiffAscii('123')},
              ],
            },
          },
        ],
      },
    });
    if (!tiff.ok) {
      throw new Error(tiff.error.message);
    }
    const inspected = inspectJpeg(
      jpegWithSegments([
        {
          marker: 0xe1,
          payload: concat([new TextEncoder().encode('Exif\0\0'), tiff.value]),
        },
      ])
    );
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) {
      return;
    }
    const modified = fieldView(inspected.value, 'date.modified')
      ?.occurrences[0];
    expect(modified?.state).toBe('incomplete');
    expect(modified?.entries).toHaveLength(1);
    expect(modified?.value).toMatchObject({
      kind: 'temporal',
      zone: 'floating',
      utcOffsetMinutes: null,
      precision: 'second',
    });
    expect(modified?.value?.kind).toBe('temporal');
    if (modified?.value?.kind === 'temporal') {
      expect(modified.value.fractionalSecond).toBeUndefined();
    }
    expect(
      inspected.value.diagnostics.some(
        (diagnostic) => diagnostic.code === 'EXIF_OFFSET_MISSING'
      )
    ).toBe(true);
  });

  test('treats duplicate EXIF companions inside one IFD as ambiguous', () => {
    const tiff = buildTiff({
      entries: [
        {
          tag: 0x01_32,
          type: 2,
          valueBytes: tiffAscii('2024:01:02 03:04:05'),
        },
      ],
      children: [
        {
          tag: 0x87_69,
          ifd: {
            entries: [
              {tag: 0x90_10, type: 2, valueBytes: tiffAscii('+01:00')},
              {tag: 0x92_90, type: 2, valueBytes: tiffAscii('111')},
              {tag: 0x9f_01, type: 2, valueBytes: tiffAscii('+05:00')},
              {tag: 0x9f_02, type: 2, valueBytes: tiffAscii('222')},
            ],
          },
        },
        {
          tag: 0x88_25,
          ifd: {
            entries: [
              {
                tag: 0x00_02,
                type: 5,
                valueBytes: tiffRationals([
                  [48, 1],
                  [0, 1],
                  [0, 1],
                ]),
              },
              {tag: 0x00_01, type: 2, valueBytes: tiffAscii('N')},
              {tag: 0x9f_03, type: 2, valueBytes: tiffAscii('S')},
            ],
          },
        },
      ],
    });
    if (!tiff.ok) {
      throw new Error(tiff.error.message);
    }
    const patched = tiff.value.slice();
    const graph = parseTiff(patched);
    if (!graph.ok) {
      throw new Error(graph.error.message);
    }
    const view = new DataView(
      patched.buffer,
      patched.byteOffset,
      patched.byteLength
    );
    for (const ifd of graph.value.ifds) {
      for (const entry of ifd.entries) {
        const replacement =
          entry.tag === 0x9f_01
            ? 0x90_10
            : entry.tag === 0x9f_02
              ? 0x92_90
              : entry.tag === 0x9f_03
                ? 0x00_01
                : undefined;
        if (replacement !== undefined) {
          view.setUint16(ifd.offset + 2 + entry.index * 12, replacement, true);
        }
      }
    }
    const inspected = inspectJpeg(
      jpegWithSegments([
        {
          marker: 0xe1,
          payload: concat([new TextEncoder().encode('Exif\0\0'), patched]),
        },
      ])
    );
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) {
      return;
    }
    const modified = fieldView(inspected.value, 'date.modified')
      ?.occurrences[0];
    expect(modified?.state).toBe('incomplete');
    expect(modified?.entries).toHaveLength(1);
    expect(modified?.value).toMatchObject({
      kind: 'temporal',
      year: 2024,
      month: 1,
      day: 2,
      hour: 3,
      minute: 4,
      second: 5,
      zone: 'floating',
      utcOffsetMinutes: null,
      precision: 'second',
    });
    if (modified?.value?.kind === 'temporal') {
      expect(modified.value.fractionalSecond).toBeUndefined();
    }
    const dateEntry = inspected.value.entries.find(
      (entry) => entry.key === 'exif:IFD0/0x0132'
    );
    expect(dateEntry?.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(
      expect.arrayContaining([
        'EXIF_COMPANION_AMBIGUOUS',
        'EXIF_OFFSET_MISSING',
      ])
    );
    const latitude = fieldView(inspected.value, 'gps.latitude')?.occurrences[0];
    expect(latitude?.state).toBe('incomplete');
    expect(latitude?.value).toBeNull();
    expect(latitude?.entries).toHaveLength(1);
    const latitudeEntry = inspected.value.entries.find(
      (entry) => entry.key === 'exif:GPS/0x0002'
    );
    expect(
      latitudeEntry?.diagnostics.map((diagnostic) => diagnostic.code)
    ).toEqual(
      expect.arrayContaining([
        'EXIF_COMPANION_AMBIGUOUS',
        'COORDINATE_COMPANION_MISSING',
      ])
    );
  });

  test('reports IFD1 preview tags as root field occurrences with local companions', () => {
    const tiff = buildTiff({
      entries: [
        {tag: 0x01_0f, type: 2, valueBytes: tiffAscii('Root Cam')},
        {tag: 0x01_1a, type: 5, valueBytes: tiffRationals([[100, 1]])},
        {tag: 0x01_28, type: 3, valueBytes: Uint8Array.of(3, 0)},
      ],
      next: {
        entries: [
          {tag: 0x01_0f, type: 2, valueBytes: tiffAscii('Thumb Cam')},
          {tag: 0x01_1a, type: 5, valueBytes: tiffRationals([[72, 1]])},
          {tag: 0x01_28, type: 3, valueBytes: Uint8Array.of(2, 0)},
        ],
      },
    });
    if (!tiff.ok) {
      throw new Error(tiff.error.message);
    }
    const inspected = inspectJpeg(
      jpegWithSegments([
        {
          marker: 0xe1,
          payload: concat([new TextEncoder().encode('Exif\0\0'), tiff.value]),
        },
      ])
    );
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) {
      return;
    }
    const make = fieldView(inspected.value, 'camera.make');
    expect(
      make?.occurrences.map((occurrence) => ({
        scope: occurrence.scope,
        text: occurrence.value?.kind === 'text' ? occurrence.value.text : null,
      }))
    ).toEqual([
      {scope: 'jpeg:app1:exif:1/ifd0', text: 'Root Cam'},
      {scope: 'jpeg:app1:exif:1/ifd1', text: 'Thumb Cam'},
    ]);
    expect(make?.disagreement).toBe(true);
    const resolution = fieldView(
      inspected.value,
      'technical.xResolution'
    )?.occurrences;
    expect(resolution).toHaveLength(2);
    const ifd0Resolution = resolution?.find((occurrence) =>
      occurrence.scope.endsWith('/ifd0')
    );
    const ifd1Resolution = resolution?.find((occurrence) =>
      occurrence.scope.endsWith('/ifd1')
    );
    expect(ifd0Resolution?.value).toMatchObject({
      kind: 'measure',
      unit: 'px/in',
      value: 254,
      derived: true,
    });
    expect(ifd1Resolution?.value).toMatchObject({
      kind: 'measure',
      unit: 'px/in',
      value: 72,
    });
    const entriesById = new Map(
      inspected.value.entries.map((entry) => [entry.id, entry])
    );
    const ifd0Unit = inspected.value.entries.find(
      (entry) => entry.key === 'exif:IFD0/0x0128'
    );
    const ifd1Unit = inspected.value.entries.find(
      (entry) => entry.key === 'exif:IFD1/0x0128'
    );
    expect(
      ifd0Resolution?.entries.map((id) => entriesById.get(id)?.key)
    ).toEqual(expect.arrayContaining(['exif:IFD0/0x011A', 'exif:IFD0/0x0128']));
    expect(
      ifd1Resolution?.entries.map((id) => entriesById.get(id)?.key)
    ).toEqual(expect.arrayContaining(['exif:IFD1/0x011A', 'exif:IFD1/0x0128']));
    expect(ifd0Resolution?.entries).not.toContain(ifd1Unit?.id);
    expect(ifd1Resolution?.entries).not.toContain(ifd0Unit?.id);
    const ifd1Make = inspected.value.entries.find(
      (entry) => entry.key === 'exif:IFD1/0x010F'
    );
    expect(ifd1Make?.editable).toBe(true);
    expect(ifd1Make?.deletable).toBe(true);
  });

  test('decodes standard rational GPS time and keeps missing-offset state honest', () => {
    const rich = inspectFixture('jpeg-baseline-exif-rich');
    expect(rich.ok).toBe(true);
    if (!rich.ok) {
      return;
    }
    const gpsTime = fieldView(rich.value, 'gps.time')?.occurrences[0]?.value;
    expect(gpsTime).toEqual({
      kind: 'temporal',
      includesDate: false,
      includesTime: true,
      hour: 14,
      minute: 25,
      second: 51,
      zone: 'defined-utc',
      utcOffsetMinutes: 0,
      precision: 'second',
    });
    const conflicting = inspectFixture('jpeg-baseline-conflicting-copies');
    expect(conflicting.ok).toBe(true);
    if (!conflicting.ok) {
      return;
    }
    const taken = fieldView(conflicting.value, 'date.taken')?.occurrences[0];
    expect(taken?.state).toBe('incomplete');
    expect(taken?.value).toMatchObject({
      kind: 'temporal',
      zone: 'floating',
      utcOffsetMinutes: null,
      precision: 'second',
    });
    expect(
      conflicting.value.diagnostics.some(
        (diagnostic) => diagnostic.code === 'EXIF_OFFSET_MISSING'
      )
    ).toBe(true);
  });

  test('reads XMP through a trailing NUL terminator and keeps floating time', () => {
    const phone = inspectFixture('jpeg-phone-iphone-7-plus');
    expect(phone.ok).toBe(true);
    if (!phone.ok) {
      return;
    }
    const software = fieldView(phone.value, 'camera.software');
    expect(
      software?.occurrences.some(
        (occurrence) =>
          occurrence.scope === 'jpeg:app1:xmp:1' &&
          occurrence.value?.kind === 'text' &&
          occurrence.value.text === 'Photos 4.0'
      )
    ).toBe(true);
    expect(
      phone.value.diagnostics.some(
        (diagnostic) => diagnostic.code === 'XML_INVALID'
      )
    ).toBe(false);
    const created = fieldView(phone.value, 'date.created');
    expect(
      created?.occurrences.some(
        (occurrence) =>
          occurrence.scope.startsWith('jpeg:app1:xmp:') &&
          occurrence.value?.kind === 'temporal' &&
          occurrence.value.zone === 'floating' &&
          occurrence.value.utcOffsetMinutes === null
      )
    ).toBe(true);
  });

  test('keeps XMP language alternatives separate from default-bucket disagreement', () => {
    const xmpOnly = jpegWithSegments([
      {
        marker: 0xe1,
        payload: xmpSegment(
          'dc',
          'http://purl.org/dc/elements/1.1/',
          'description',
          {
            kind: 'alt',
            items: [
              {text: 'Default text', lang: 'x-default'},
              {text: 'Texte francais', lang: 'fr'},
            ],
          }
        ),
      },
    ]);
    const xmpInspection = inspectJpeg(xmpOnly);
    expect(xmpInspection.ok).toBe(true);
    if (xmpInspection.ok) {
      const description = fieldView(xmpInspection.value, 'description');
      expect(description?.occurrences).toHaveLength(2);
      expect(description?.disagreement).toBe(false);
      expect(
        description?.occurrences.map((occurrence) =>
          occurrence.value?.kind === 'text' ? occurrence.value.lang : null
        )
      ).toEqual(['x-default', 'fr']);
    }
    const exifTiff = buildTiff({
      entries: [
        {
          tag: 0x01_0e,
          type: 2,
          valueBytes: (() => {
            const encoded = encodeTiffAscii('EXIF text');
            if (!encoded.ok) {
              throw new Error(encoded.error.message);
            }
            return encoded.value;
          })(),
        },
      ],
    });
    if (!exifTiff.ok) {
      throw new Error(exifTiff.error.message);
    }
    const both = jpegWithSegments([
      {
        marker: 0xe1,
        payload: concat([new TextEncoder().encode('Exif\0\0'), exifTiff.value]),
      },
      {
        marker: 0xe1,
        payload: xmpSegment(
          'dc',
          'http://purl.org/dc/elements/1.1/',
          'description',
          {
            kind: 'alt',
            items: [
              {text: 'Default text', lang: 'x-default'},
              {text: 'Texte francais', lang: 'fr'},
            ],
          }
        ),
      },
    ]);
    const bothInspection = inspectJpeg(both);
    expect(bothInspection.ok).toBe(true);
    if (bothInspection.ok) {
      expect(fieldView(bothInspection.value, 'description')?.disagreement).toBe(
        true
      );
    }
  });

  test('keeps unknown numeric codes symbolic and rejects nonstandard XMP code strings', () => {
    const unknownCode = jpegWithSegments([
      {
        marker: 0xe1,
        payload: xmpSegment(
          'tiff',
          'http://ns.adobe.com/tiff/1.0/',
          'Orientation',
          {kind: 'simple', text: '99'}
        ),
      },
    ]);
    const knownInspection = inspectJpeg(unknownCode);
    expect(knownInspection.ok).toBe(true);
    if (knownInspection.ok) {
      expect(
        fieldView(knownInspection.value, 'technical.orientation')
          ?.occurrences[0]?.value
      ).toEqual({kind: 'code', scheme: 'exif.orientation', code: '99'});
    }
    const invalidCode = jpegWithSegments([
      {
        marker: 0xe1,
        payload: xmpSegment(
          'exif',
          'http://ns.adobe.com/exif/1.0/',
          'WhiteBalance',
          {kind: 'simple', text: 'sideways'}
        ),
      },
    ]);
    const invalidInspection = inspectJpeg(invalidCode);
    expect(invalidInspection.ok).toBe(true);
    if (invalidInspection.ok) {
      const occurrence = fieldView(
        invalidInspection.value,
        'exposure.whiteBalance'
      )?.occurrences[0];
      expect(occurrence?.state).toBe('invalid');
      expect(occurrence?.value).toBeNull();
      expect(
        invalidInspection.value.entries.some((entry) =>
          entry.diagnostics.some(
            (diagnostic) => diagnostic.code === 'VALUE_INVALID'
          )
        )
      ).toBe(true);
    }
  });

  test('populates a read-only C2PA proof from the JUMBF store', () => {
    const inspected = inspectFixture('jpeg-c2pa-ai-claim');
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) {
      return;
    }
    expect(inspected.value.proofs).toHaveLength(1);
    const proof = inspected.value.proofs[0]!;
    expect(proof.kind).toBe('c2pa-store');
    expect(proof.format).toBe('c2pa');
    expect(proof.verification).toBe('not-performed');
    expect(proof.signer).toContain('Verification Test Signer');
    expect(proof.certificates).toHaveLength(1);
    expect(proof.certificates[0]?.der.byteLength).toBe(491);
    expect(proof.claims).toHaveLength(1);
    expect(proof.claims[0]?.decoded).toMatchObject({active: true});
    expect(
      proof.resources.some(
        (resource) =>
          resource.kind === 'preview' &&
          resource.mediaType === 'image/jpeg' &&
          resource.preview?.byteLength === resource.byteLength
      )
    ).toBe(true);
    expect('valid' in proof).toBe(false);
    const c2paEntries = inspected.value.entries.filter(
      (entry) => entry.family === 'c2pa'
    );
    expect(c2paEntries).toHaveLength(1);
    expect(c2paEntries[0]?.key).toBe('c2pa:store');
    expect(c2paEntries[0]?.role).toBe('provenance');
    expect(c2paEntries[0]?.editable).toBe(false);
    expect(c2paEntries[0]?.raw.bytes?.byteLength).toBeGreaterThan(100_000);
  });

  test('exposes the registered JPEG inspection through the public entry', async () => {
    const bytes = fixtureBytes('jpeg-baseline-exif-rich');
    const digest = sha256Hex(bytes);
    const inspected = inspectJpeg(bytes);
    expect(inspected.ok).toBe(true);
    expect(sha256Hex(bytes)).toBe(digest);
    const publicInspection = await inspect(bytes);
    expect(publicInspection.ok).toBe(true);
    if (publicInspection.ok && inspected.ok) {
      expect(publicInspection.value.format.id).toBe('jpeg');
      expect(publicInspection.value.capabilities).toEqual(
        inspected.value.capabilities
      );
      expect(publicInspection.value.entries).toEqual(inspected.value.entries);
    }
    expect(sha256Hex(bytes)).toBe(digest);
    const edit = await planEdit(bytes, {changes: []});
    expect(edit.ok).toBe(true);
    const clean = await planClean(bytes);
    expect(clean.ok).toBe(true);
  });

  test('reads a progressive restart-coded fixture with DRI and RST markers', () => {
    const bytes = fixtureBytes('jpeg-restart-progressive');
    const parsed = parseJpeg(bytes);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(
      parsed.value.markers.filter((marker) => marker.marker === 0xdd)
    ).toHaveLength(1);
    expect(parsed.value.scans).toHaveLength(10);
    expect(
      parsed.value.scans.every((scan) => scan.restartMarkerCount > 0)
    ).toBe(true);
    expect(
      parsed.value.markers.filter((marker) => marker.marker === 0xc2)
    ).toHaveLength(1);
    const inspected = inspectJpeg(bytes);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) {
      return;
    }
    const fields = inspected.value.subjects[0]!.fields;
    expect(
      fields.find((field) => field.field === 'camera.make')?.occurrences
    ).toMatchObject([{value: {kind: 'text', text: 'Restart Camera Co.'}}]);
    expect(
      fields.find((field) => field.field === 'comment')?.occurrences
    ).toMatchObject([{value: {kind: 'text', text: 'Restart scan comment'}}]);
    expect(
      fields.find((field) => field.field === 'description')?.occurrences
    ).toMatchObject([
      {value: {kind: 'text', text: 'Restart progressive description'}},
    ]);
  });

  test('reassembles a two-chunk ICC profile into one profile entry', () => {
    const bytes = fixtureBytes('jpeg-multi-chunk-icc');
    const parsed = parseJpeg(bytes);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const chunks = parsed.value.markers.filter(
      (marker) =>
        marker.marker === 0xe2 &&
        marker.hasLength &&
        new TextDecoder().decode(marker.payload.subarray(0, 12)) ===
          'ICC_PROFILE\0'
    );
    expect(chunks).toHaveLength(2);
    expect(chunks.map((chunk) => chunk.payload[12])).toEqual([1, 2]);
    expect(chunks.map((chunk) => chunk.payload[13])).toEqual([2, 2]);
    const inspected = inspectJpeg(bytes);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) {
      return;
    }
    const profiles = inspected.value.entries.filter(
      (entry) => entry.key === 'icc:profile'
    );
    expect(profiles).toHaveLength(1);
    expect(profiles[0]?.scope).toBe('jpeg:app2:icc:1');
    expect(profiles[0]?.role).toBe('interpretation');
    expect(profiles[0]?.raw.bytes?.byteLength).toBe(588);
  });

  test('reports invalid and unknown values with state, diagnostics and raw entries', () => {
    const inspected = inspectFixture('jpeg-invalid-unknown-values');
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) {
      return;
    }
    const inspection = inspected.value;
    const entries = new Map(
      inspection.entries.map((entry) => [entry.key, entry])
    );
    expect(entries.get('exif:IFD0/0xC123')?.raw.text).toBe(
      'Unknown private tag token'
    );
    expect(
      entries.get('xmp:http://ns.adobe.com/xap/1.0/|UnknownCustomProperty')?.raw
        .data
    ).toBe('Unknown XMP token');
    expect(entries.get('iptc:2:199')?.raw.data).toEqual({
      record: 2,
      dataset: 199,
    });
    expect(new TextDecoder().decode(entries.get('iptc:2:199')?.raw.bytes)).toBe(
      'UNKNOWN-IPTC-DATASET'
    );
    const fields = inspection.subjects[0]!.fields;
    const whiteBalance = fields.find(
      (field) => field.field === 'exposure.whiteBalance'
    );
    expect(
      whiteBalance?.occurrences.find((occurrence) =>
        occurrence.scope.includes('xmp')
      )
    ).toMatchObject({state: 'invalid', value: null});
    expect(
      fields.find((field) => field.field === 'date.modified')?.occurrences
    ).toMatchObject([{state: 'invalid', value: null}]);
    expect(
      fields.find((field) => field.field === 'gps.latitude')?.occurrences
    ).toMatchObject([{state: 'incomplete', value: null}]);
    expect(
      fields.find((field) => field.field === 'technical.orientation')
        ?.occurrences
    ).toMatchObject([{state: 'known', value: {kind: 'code', code: '99'}}]);
    const diagnosticCodes = new Set(
      inspection.entries.flatMap((entry) =>
        entry.diagnostics.map((diagnostic) => diagnostic.code)
      )
    );
    expect(diagnosticCodes.has('EXIF_DATE_INVALID')).toBe(true);
    expect(diagnosticCodes.has('COORDINATE_COMPANION_MISSING')).toBe(true);
    expect(diagnosticCodes.has('VALUE_INVALID')).toBe(true);
  });

  test('keeps adversarial optional carriers bounded and readable', () => {
    const bytes = fixtureBytes('jpeg-adversarial-structures');
    const inspected = inspectJpeg(bytes);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) {
      return;
    }
    expect(inspected.value.proofs).toEqual([]);
    expect(
      inspected.value.subjects[0]!.fields.map((field) => field.field)
    ).toEqual(['technical.bitsPerChannel']);
    const entryKeys = inspected.value.entries.map((entry) => entry.key);
    expect(entryKeys).toContain('exif:block');
    expect(entryKeys).toContain('xmp:packet');
    expect(entryKeys).toContain('container:APP11');
    const diagnosticCodes = new Set(
      inspected.value.entries.flatMap((entry) =>
        entry.diagnostics.map((diagnostic) => diagnostic.code)
      )
    );
    expect(diagnosticCodes.has('TIFF_INVALID')).toBe(true);
    expect(diagnosticCodes.has('XML_DTD_FORBIDDEN')).toBe(true);
    expect(sha256Hex(bytes)).toBe(
      sha256Hex(fixtureBytes('jpeg-adversarial-structures'))
    );
  });

  test('reads every baseline field and copy through the field matrix fixture', () => {
    const inspected = inspectFixture('jpeg-field-matrix');
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) {
      return;
    }
    const fields = inspected.value.subjects[0]!.fields;
    const fieldIds = new Set(fields.map((field) => field.field));
    for (const fieldId of BASELINE_IMAGE_FIELD_IDS) {
      if (fieldId === 'gps.date' || fieldId === 'gps.time') {
        continue;
      }
      expect(fieldIds.has(fieldId), fieldId).toBe(true);
    }
    const occurrences = fields.flatMap((field) => field.occurrences);
    expect(
      occurrences.some((occurrence) =>
        occurrence.scope.includes('jpeg:app0:jfxx:1/preview/jpeg:app1:xmp:1')
      )
    ).toBe(true);
    expect(
      fields
        .find((field) => field.field === 'camera.make')
        ?.occurrences.map((occurrence) => occurrence.scope)
    ).toEqual(['jpeg:app0:jfxx:1/preview/jpeg:app1:xmp:1', 'jpeg:app1:xmp:1']);
    expect(
      fields
        .find((field) => field.field === 'comment')
        ?.occurrences.map((occurrence) => occurrence.scope)
    ).toEqual([
      'jpeg:app0:jfxx:1/preview/jpeg:app1:xmp:1',
      'jpeg:app0:jfxx:1/preview/jpeg:com:1',
      'jpeg:app1:xmp:1',
    ]);
    expect(
      fields
        .find((field) => field.field === 'description')
        ?.occurrences.map((occurrence) => occurrence.scope)
    ).toEqual([
      'jpeg:app0:jfxx:1/preview/jpeg:app1:xmp:1',
      'jpeg:app0:jfxx:1/preview/jpeg:app13:photoshop:1/iptc/0',
      'jpeg:app1:xmp:1',
    ]);
  });

  test('propagates supported-variant rejection as a fatal result', () => {
    const result = inspectJpeg(Uint8Array.of(0xff, 0x0a, 0));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('UNSUPPORTED_FEATURE');
    }
  });

  test('enforces input and container limits before reporting', () => {
    const bytes = fixtureBytes('jpeg-baseline-exif-rich');
    expect(inspectJpeg(bytes, {limits: {maxInputBytes: 10}}).ok).toBe(false);
    const limitedOptions = {
      limits: {...DEFAULT_LIMITS, maxContainerEntries: 3},
    };
    const limited = inspectJpeg(bytes, limitedOptions);
    expect(limited.ok).toBe(false);
    if (!limited.ok) {
      expect(limited.error.code).toBe('LIMIT_EXCEEDED');
    }
  });
});
