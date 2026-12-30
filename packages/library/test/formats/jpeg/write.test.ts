import type {
  EditPlan,
  Inspection,
  Occurrence,
  TemporalValue,
  ValueInput,
} from '../../../src/core/contracts/model.ts';
import type {FixtureLedger} from '../../support/fixture-ledger.ts';

import {join} from 'node:path';
import {describe, expect, test} from 'vite-plus/test';

import {
  buildTiff,
  decodeTiffEntryValue,
  encodeTiffAscii,
  encodeTiffNumbers,
  encodeTiffRationals,
  parseTiff,
} from '../../../src/codecs/exif-tiff/index.ts';
import {BASELINE_IMAGE_FIELD_IDS} from '../../../src/core/fields/registry.ts';
import {
  applyPlanWithAdapter,
  planEditWithAdapter,
} from '../../../src/core/planning/api.ts';
import {typedValuesEqual} from '../../../src/core/planning/plan.ts';
import {sha256Hex} from '../../../src/core/primitives/sha256.ts';
import {JPEG_ADAPTER} from '../../../src/formats/jpeg/adapter.ts';
import {
  parseJpeg,
  spliceJpeg,
} from '../../../src/formats/jpeg/container/index.ts';
import {
  JPEG_MARKER_APP1,
  JPEG_MARKER_APP2,
  JPEG_MARKER_SOS,
} from '../../../src/formats/jpeg/container/types.ts';
import {inspectJpeg} from '../../../src/formats/jpeg/inspect/jpeg.ts';
import {inspect, planClean, planEdit} from '../../../src/index.ts';
import {FIXTURE_GENERATORS} from '../../fixtures/generators.ts';
import ledgerData from '../../fixtures/ledger.json' with {type: 'json'};
import {
  readFixtureFiles,
  verifyFixtureLedger,
} from '../../support/fixture-ledger.ts';

const FIXTURE_DIRECTORY = join(import.meta.dirname, '..', '..', 'fixtures');
const FILES = readFixtureFiles(FIXTURE_DIRECTORY);
const LEDGER = ledgerData as FixtureLedger;
const RICH = FILES['files/jpeg-baseline-exif-rich.jpg']!;
const PLAIN = FILES['files/jpeg-baseline-plain.jpg']!;
const C2PA = FILES['files/jpeg-c2pa-ai-claim.jpg']!;
const MALFORMED_EXIF = FIXTURE_GENERATORS.jpegMalformedExifFamily!();
const WRITABLE_FIELDS = BASELINE_IMAGE_FIELD_IDS.filter(
  (field) => field !== 'technical.bitsPerChannel'
);

const SAMPLE_VALUES: Record<string, ValueInput> = {
  'gps.latitude': 37.7749,
  'gps.longitude': 139.6917,
  'gps.altitude': 123.5,
  'gps.date': {
    kind: 'temporal',
    includesDate: true,
    includesTime: false,
    year: 2025,
    month: 2,
    day: 3,
    zone: 'defined-utc',
    utcOffsetMinutes: 0,
    precision: 'day',
  },
  'gps.time': {
    kind: 'temporal',
    includesDate: false,
    includesTime: true,
    hour: 11,
    minute: 22,
    second: 33,
    zone: 'defined-utc',
    utcOffsetMinutes: 0,
    precision: 'second',
  },
  'camera.make': 'Replacement Camera Co',
  'camera.model': 'Replacement Model X',
  'camera.software': 'Replacement Software 2.0',
  'lens.model': 'Replacement Lens 50mm',
  'lens.make': 'Replacement Optics',
  'camera.serialNumber': 'REPLACEMENT-77',
  'exposure.shutterSpeed': 0.125,
  'exposure.aperture': 4,
  'exposure.iso': 400,
  'lens.focalLength': 50,
  'lens.focalLength35mm': 75,
  'exposure.flash': {
    kind: 'flash',
    fired: true,
    mode: 'on',
    redEye: false,
    returnDetected: null,
  },
  'exposure.whiteBalance': {
    kind: 'code',
    scheme: 'exif.whiteBalance',
    code: '1',
  },
  'exposure.meteringMode': {
    kind: 'code',
    scheme: 'exif.meteringMode',
    code: '3',
  },
  'exposure.mode': {kind: 'code', scheme: 'exif.exposureMode', code: '2'},
  'exposure.digitalZoom': 2,
  'exposure.contrast': {kind: 'code', scheme: 'exif.contrast', code: '2'},
  'exposure.saturation': {
    kind: 'code',
    scheme: 'exif.saturation',
    code: '1',
  },
  'exposure.sharpness': {
    kind: 'code',
    scheme: 'exif.sharpness',
    code: '2',
  },
  'exposure.sceneType': {
    kind: 'code',
    scheme: 'exif.sceneType',
    code: '2',
  },
  'date.taken': {
    kind: 'temporal',
    includesDate: true,
    includesTime: true,
    year: 2025,
    month: 2,
    day: 3,
    hour: 4,
    minute: 5,
    second: 6,
    fractionalSecond: '123',
    zone: 'stated',
    utcOffsetMinutes: 120,
    precision: 'subsecond',
  },
  'date.created': {
    kind: 'temporal',
    includesDate: true,
    includesTime: true,
    year: 2025,
    month: 2,
    day: 3,
    hour: 4,
    minute: 5,
    second: 6,
    fractionalSecond: '45',
    zone: 'stated',
    utcOffsetMinutes: -300,
    precision: 'subsecond',
  },
  'date.modified': {
    kind: 'temporal',
    includesDate: true,
    includesTime: true,
    year: 2025,
    month: 2,
    day: 3,
    hour: 4,
    minute: 5,
    second: 6,
    zone: 'floating',
    utcOffsetMinutes: null,
    precision: 'second',
  },
  description: 'Replacement description text',
  author: ['Replacement Author'],
  copyright: 'Replacement copyright notice',
  comment: 'Replacement comment text',
  'technical.colorSpace': {
    kind: 'code',
    scheme: 'exif.colorSpace',
    code: '2',
  },
  'technical.orientation': {
    kind: 'code',
    scheme: 'exif.orientation',
    code: '1',
  },
  'technical.xResolution': 150,
  'technical.yResolution': 200,
};

function inspectOrThrow(bytes: Uint8Array, label: string): Inspection {
  const result = inspectJpeg(bytes);
  if (!result.ok) {
    throw new Error(`${label}: ${result.error.message}`);
  }
  return result.value;
}

const RICH_INSPECTION = inspectOrThrow(RICH, 'rich fixture');
const PLAIN_INSPECTION = inspectOrThrow(PLAIN, 'plain fixture');

function ascii(text: string): Uint8Array {
  const encoded = encodeTiffAscii(text);
  if (!encoded.ok) {
    throw new Error(encoded.error.message);
  }
  return encoded.value;
}

function numbers(
  type: number,
  values: ReadonlyArray<number>,
  little = true
): Uint8Array {
  const encoded = encodeTiffNumbers(type, values, little ? 'little' : 'big');
  if (!encoded.ok) {
    throw new Error(encoded.error.message);
  }
  return encoded.value;
}

function rationals(
  values: ReadonlyArray<readonly [number, number]>,
  little = true,
  signed = false
): Uint8Array {
  const encoded = encodeTiffRationals(
    values.map(([numerator, denominator]) => ({numerator, denominator})),
    signed,
    little ? 'little' : 'big'
  );
  if (!encoded.ok) {
    throw new Error(encoded.error.message);
  }
  return encoded.value;
}

function tiffBytes(builder: Parameters<typeof buildTiff>[0], little = true) {
  const built = buildTiff(builder, {byteOrder: little ? 'little' : 'big'});
  if (!built.ok) {
    throw new Error(built.error.message);
  }
  return built.value;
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

function jpegWithSegments(
  base: Uint8Array,
  segments: ReadonlyArray<{marker: number; payload: Uint8Array}>
): Uint8Array {
  const parsed = parseJpeg(base);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  const sosIndex = parsed.value.markers.findIndex(
    (marker) => marker.marker === JPEG_MARKER_SOS
  );
  const spliced = spliceJpeg(
    base,
    segments.map((item) => ({
      op: 'insert' as const,
      beforeIndex: sosIndex,
      marker: item.marker,
      payload: item.payload,
    }))
  );
  if (!spliced.ok) {
    throw new Error(spliced.error.message);
  }
  return spliced.value;
}

function jpegWithExif(tiff: Uint8Array, base = PLAIN): Uint8Array {
  return jpegWithSegments(base, [
    {
      marker: JPEG_MARKER_APP1,
      payload: concat([new TextEncoder().encode('Exif\u0000\u0000'), tiff]),
    },
  ]);
}

function primaryOccurrences(
  inspection: Inspection,
  field: string
): Array<Occurrence> {
  return (
    inspection.subjects[0]?.fields
      .find((view) => view.field === field)
      ?.occurrences.filter((occurrence) =>
        /^jpeg:app1:exif:\d+\/(ifd0|exif|gps)$/u.test(occurrence.scope)
      ) ?? []
  );
}

function fieldOccurrences(
  inspection: Inspection,
  field: string
): Array<Occurrence> {
  return (
    inspection.subjects[0]?.fields.find((view) => view.field === field)
      ?.occurrences ?? []
  );
}

function fieldSignature(inspection: Inspection, field: string): string {
  return fieldOccurrences(inspection, field)
    .map((occurrence) =>
      JSON.stringify({value: occurrence.value, state: occurrence.state})
    )
    .sort()
    .join('|');
}

function acknowledgementCodes(plan: EditPlan): Array<string> {
  return [
    ...new Set(
      plan.effects
        .filter((effect) => effect.requiresAcknowledgement)
        .map((effect) => effect.code)
    ),
  ];
}

async function planJpeg(
  input: Uint8Array,
  changes: Parameters<typeof planEditWithAdapter>[1]['changes'],
  options?: Parameters<typeof planEditWithAdapter>[2]
) {
  const planned = await planEditWithAdapter(
    input,
    {changes},
    options,
    JPEG_ADAPTER
  );
  if (!planned.ok) {
    throw new Error(
      `plan failed: ${planned.error.code} ${planned.error.message}`
    );
  }
  return planned.value;
}

async function applyJpeg(input: Uint8Array, plan: EditPlan) {
  const acknowledged = acknowledgementCodes(plan);
  const applied = await applyPlanWithAdapter(
    input,
    plan,
    acknowledged.length === 0 ? undefined : {acknowledged},
    JPEG_ADAPTER
  );
  if (!applied.ok) {
    throw new Error(
      `apply failed: ${applied.error.code} ${applied.error.message}`
    );
  }
  return applied.value;
}

function rootExifSegmentCount(bytes: Uint8Array): number {
  const parsed = parseJpeg(bytes);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value.markers.filter(
    (marker) =>
      marker.marker === JPEG_MARKER_APP1 &&
      marker.hasLength &&
      new TextDecoder().decode(marker.payload.slice(0, 6)) ===
        'Exif\u0000\u0000'
  ).length;
}

function stripRootExif(bytes: Uint8Array): Uint8Array {
  const parsed = parseJpeg(bytes);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  const parts: Array<Uint8Array> = [];
  let cursor = 0;
  for (const marker of parsed.value.markers) {
    if (
      marker.marker === JPEG_MARKER_APP1 &&
      marker.hasLength &&
      new TextDecoder().decode(marker.payload.slice(0, 6)) ===
        'Exif\u0000\u0000'
    ) {
      parts.push(bytes.subarray(cursor, marker.start));
      cursor = marker.end;
    }
  }
  parts.push(bytes.subarray(cursor));
  return concat(parts);
}

function indexOfSequence(haystack: Uint8Array, needle: Uint8Array): number {
  if (needle.length === 0) {
    return 0;
  }
  for (let start = 0; start <= haystack.length - needle.length; start += 1) {
    let matches = true;
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return start;
    }
  }
  return -1;
}

function exifTiffAfterEdit(output: Uint8Array, ordinal = 1): Uint8Array {
  const parsed = parseJpeg(output);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  const matches = parsed.value.markers.filter(
    (marker) =>
      marker.marker === JPEG_MARKER_APP1 &&
      marker.hasLength &&
      new TextDecoder().decode(marker.payload.slice(0, 6)) ===
        'Exif\u0000\u0000'
  );
  const marker = matches[ordinal - 1];
  if (!marker) {
    throw new Error(`EXIF segment ${ordinal} not found.`);
  }
  return marker.payload.slice(6);
}

function assertOtherFieldsUnchanged(
  before: Inspection,
  after: Inspection,
  changedField: string
): void {
  const fields = new Set<string>();
  for (const view of before.subjects[0]!.fields) {
    fields.add(view.field);
  }
  for (const view of after.subjects[0]!.fields) {
    fields.add(view.field);
  }
  for (const field of fields) {
    if (field === changedField || field === 'technical.bitsPerChannel') {
      continue;
    }
    expect(fieldSignature(after, field), field).toBe(
      fieldSignature(before, field)
    );
  }
}

describe('JPEG EXIF targeted writes across the baseline registry', () => {
  test('the fixture ledger still verifies', () => {
    expect(verifyFixtureLedger(LEDGER, FIXTURE_GENERATORS, FILES)).toEqual([]);
  });

  for (const field of WRITABLE_FIELDS) {
    test(`adds ${field} to a plain JPEG`, async () => {
      const value = SAMPLE_VALUES[field]!;
      const digest = sha256Hex(PLAIN);
      const plan = await planJpeg(PLAIN, [{op: 'set', field, value}]);
      expect(plan.applicable).toBe(true);
      expect(plan.blockers).toEqual([]);
      expect(plan.operations).toHaveLength(1);
      expect(plan.operations[0]).toMatchObject({
        op: 'set',
        outcome: 'add',
        field,
        subject: 'root',
      });
      expect(plan.operations[0]!.scope).toMatch(
        /^jpeg:app1:exif:1\/(ifd0|exif|gps)$/u
      );
      const applied = await applyJpeg(PLAIN, plan);
      expect(sha256Hex(PLAIN)).toBe(digest);
      expect(applied.output).not.toBe(PLAIN);
      const after = inspectOrThrow(applied.output, field);
      const occurrences = fieldOccurrences(after, field);
      expect(occurrences, field).toHaveLength(1);
      expect(
        typedValuesEqual(occurrences[0]!.value, plan.operations[0]!.value),
        field
      ).toBe(true);
      expect(
        after.resources.some((resource) => resource.id.includes('preview'))
      ).toBe(false);
      assertOtherFieldsUnchanged(PLAIN_INSPECTION, after, field);
      expect(rootExifSegmentCount(applied.output)).toBe(1);
    });

    test(`replaces ${field} in its EXIF home`, async () => {
      const value = SAMPLE_VALUES[field]!;
      const primary = primaryOccurrences(RICH_INSPECTION, field);
      expect(primary.length, field).toBeGreaterThan(0);
      const ids = primary.map((occurrence) => occurrence.id);
      const beforeSignature = fieldSignature(RICH_INSPECTION, field);
      const oldEntryBytes = primary.flatMap((occurrence) => {
        const entry = RICH_INSPECTION.entries.find(
          (candidate) => candidate.id === occurrence.entries[0]
        );
        return entry === undefined ||
          entry.raw.bytes === undefined ||
          (entry.raw.type !== 'exif.ascii' &&
            entry.raw.type !== 'exif.UNDEFINED')
          ? []
          : [entry.raw.bytes.slice()];
      });
      const digest = sha256Hex(RICH);
      const plan = await planJpeg(RICH, [
        {op: 'set', field, value, targets: {mode: 'only', occurrences: ids}},
      ]);
      expect(plan.applicable).toBe(true);
      expect(plan.blockers).toEqual([]);
      for (const operation of plan.operations) {
        if (operation.field !== field) {
          continue;
        }
        if (
          operation.occurrence !== undefined &&
          ids.includes(operation.occurrence)
        ) {
          expect(operation.outcome, field).toBe('replace');
        } else {
          expect(operation.outcome, field).toBe('excluded');
          expect(operation.reason).toBe('EXCLUDED_BY_REQUEST');
        }
      }
      const applied = await applyJpeg(RICH, plan);
      expect(sha256Hex(RICH)).toBe(digest);
      const after = inspectOrThrow(applied.output, field);
      const afterField = fieldOccurrences(after, field);
      expect(fieldSignature(after, field)).not.toBe(beforeSignature);
      for (const id of ids) {
        const occurrence = afterField.find((candidate) => candidate.id === id);
        expect(occurrence, `${field} ${id}`).toBeDefined();
        expect(
          typedValuesEqual(
            occurrence?.value,
            plan.operations.find((operation) => operation.occurrence === id)
              ?.value
          ),
          field
        ).toBe(true);
      }
      assertOtherFieldsUnchanged(RICH_INSPECTION, after, field);
      expect(stripRootExif(applied.output)).toEqual(stripRootExif(RICH));
      expect(rootExifSegmentCount(applied.output)).toBe(1);
      for (const oldBytes of oldEntryBytes) {
        if (oldBytes.byteLength >= 8 && oldBytes.some((byte) => byte !== 0)) {
          expect(
            indexOfSequence(applied.output, oldBytes),
            `${field} old entry bytes`
          ).toBe(-1);
        }
      }
      void value;
    });

    test(`deletes ${field} from its EXIF home`, async () => {
      const primary = primaryOccurrences(RICH_INSPECTION, field);
      expect(primary.length, field).toBeGreaterThan(0);
      const ids = primary.map((occurrence) => occurrence.id);
      const plan = await planJpeg(RICH, [
        {op: 'delete', field, targets: {mode: 'only', occurrences: ids}},
      ]);
      expect(plan.applicable).toBe(true);
      expect(plan.blockers).toEqual([]);
      for (const operation of plan.operations) {
        if (operation.field !== field || operation.occurrence === undefined) {
          continue;
        }
        if (ids.includes(operation.occurrence)) {
          expect(operation.outcome, field).toBe('remove');
        } else {
          expect(operation.outcome, field).toBe('excluded');
        }
      }
      const applied = await applyJpeg(RICH, plan);
      const after = inspectOrThrow(applied.output, field);
      for (const id of ids) {
        expect(
          fieldOccurrences(after, field).some(
            (occurrence) => occurrence.id === id
          ),
          `${field} ${id} should be gone`
        ).toBe(false);
      }
      assertOtherFieldsUnchanged(RICH_INSPECTION, after, field);
      expect(stripRootExif(applied.output)).toEqual(stripRootExif(RICH));
      expect(rootExifSegmentCount(applied.output)).toBe(1);
    });

    test(`reports an unchanged ${field} request`, async () => {
      const primary = primaryOccurrences(RICH_INSPECTION, field);
      expect(primary.length, field).toBeGreaterThan(0);
      const ids = primary.map((occurrence) => occurrence.id);
      const current = primary[0]!.value;
      expect(current, field).not.toBeNull();
      if (current === null) {
        throw new Error(`${field} has no current value.`);
      }
      const plan = await planJpeg(RICH, [
        {
          op: 'set',
          field,
          value: current,
          targets: {mode: 'only', occurrences: ids},
        },
      ]);
      expect(plan.applicable).toBe(true);
      expect(plan.blockers).toEqual([]);
      const primaryOperations = plan.operations.filter(
        (operation) =>
          operation.field === field &&
          operation.occurrence !== undefined &&
          ids.includes(operation.occurrence)
      );
      expect(primaryOperations).toHaveLength(ids.length);
      for (const operation of primaryOperations) {
        expect(operation.outcome, field).toBe('unchanged');
      }
      const applied = await applyJpeg(RICH, plan);
      expect(applied.output).toEqual(RICH);
      expect(
        applied.report.applied.some(
          (change) => change.field === field && change.outcome === 'unchanged'
        )
      ).toBe(true);
    });
  }

  test('removing the only EXIF field removes an otherwise empty EXIF carrier', async () => {
    const tiff = tiffBytes({
      entries: [{tag: 0x01_0f, type: 2, valueBytes: ascii('Only Camera')}],
    });
    const input = jpegWithExif(tiff);
    const plan = await planJpeg(input, [{op: 'delete', field: 'camera.make'}]);
    expect(plan.applicable).toBe(true);
    const applied = await applyJpeg(input, plan);
    expect(rootExifSegmentCount(applied.output)).toBe(0);
    expect(stripRootExif(applied.output)).toEqual(stripRootExif(input));
    const after = inspectOrThrow(applied.output, 'empty carrier');
    expect(fieldOccurrences(after, 'camera.make')).toEqual([]);
  });

  test('reports every excluded occurrence and requires COPY_REMAINS for each field', async () => {
    for (const field of WRITABLE_FIELDS) {
      const occurrences = fieldOccurrences(RICH_INSPECTION, field);
      const ids = occurrences.map((occurrence) => occurrence.id);
      const setPlan = await planJpeg(RICH, [
        {
          op: 'set',
          field,
          value: SAMPLE_VALUES[field]!,
          targets: {mode: 'allExcept', exclude: ids},
        },
      ]);
      expect(setPlan.applicable, field).toBe(true);
      expect(setPlan.blockers, field).toEqual([]);
      expect(
        setPlan.operations.every(
          (operation) =>
            operation.field === field &&
            operation.outcome === 'excluded' &&
            operation.reason === 'EXCLUDED_BY_REQUEST'
        ),
        field
      ).toBe(true);
      expect(setPlan.effects, field).toMatchObject([
        {
          code: 'COPY_REMAINS',
          requiresAcknowledgement: true,
          targets: ids,
        },
      ]);
      const setApplied = await applyJpeg(RICH, setPlan);
      expect(setApplied.output, field).toEqual(RICH);
      expect(
        setApplied.report.applied.every(
          (change) => change.field === field && change.outcome === 'excluded'
        ),
        field
      ).toBe(true);
      const deletePlan = await planJpeg(RICH, [
        {
          op: 'delete',
          field,
          targets: {mode: 'allExcept', exclude: ids},
        },
      ]);
      expect(deletePlan.applicable, field).toBe(true);
      expect(
        deletePlan.operations.every(
          (operation) =>
            operation.field === field &&
            operation.outcome === 'excluded' &&
            operation.reason === 'EXCLUDED_BY_REQUEST'
        ),
        field
      ).toBe(true);
      expect(deletePlan.effects, field).toMatchObject([
        {
          code: 'COPY_REMAINS',
          requiresAcknowledgement: true,
          targets: ids,
        },
      ]);
      const deleteApplied = await applyJpeg(RICH, deletePlan);
      expect(deleteApplied.output, field).toEqual(RICH);
      expect(deleteApplied.report.removed, field).toEqual([]);
    }
  });
});

describe('JPEG EXIF write boundaries, creation and preservation', () => {
  test('creates one EXIF APP1 after JFIF when no carrier exists', async () => {
    const plan = await planJpeg(PLAIN, [
      {op: 'set', field: 'camera.make', value: 'Created Camera'},
    ]);
    expect(plan.operations[0]).toMatchObject({
      outcome: 'add',
      scope: 'jpeg:app1:exif:1/ifd0',
    });
    const applied = await applyJpeg(PLAIN, plan);
    expect(rootExifSegmentCount(applied.output)).toBe(1);
    const parsed = parseJpeg(applied.output);
    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }
    const markers = parsed.value.markers;
    expect(markers[0]!.marker).toBe(0xd8);
    expect(markers[1]!.marker).toBe(0xe0);
    expect(new TextDecoder().decode(markers[1]!.payload.slice(0, 5))).toBe(
      'JFIF\u0000'
    );
    expect(markers[2]!.marker).toBe(0xe1);
    expect(new TextDecoder().decode(markers[2]!.payload.slice(0, 6))).toBe(
      'Exif\u0000\u0000'
    );
    const after = inspectOrThrow(applied.output, 'created carrier');
    const occurrence = fieldOccurrences(after, 'camera.make')[0];
    expect(occurrence?.id).toBe(applied.report.applied[0]?.occurrence);
    expect(occurrence?.value).toEqual({
      kind: 'text',
      text: 'Created Camera',
    });
  });

  test('adds a missing ExifIFD and GPS IFD without a second APP1', async () => {
    const baseTiff = tiffBytes({
      entries: [{tag: 0x01_0f, type: 2, valueBytes: ascii('Base Camera')}],
    });
    const input = jpegWithExif(baseTiff);
    const plan = await planJpeg(input, [
      {op: 'set', field: 'camera.model', value: 'Added Model'},
      {op: 'set', field: 'date.taken', value: SAMPLE_VALUES['date.taken']!},
      {op: 'set', field: 'gps.latitude', value: 48.8583},
    ]);
    expect(plan.applicable).toBe(true);
    expect(plan.operations.map((operation) => operation.scope)).toEqual([
      'jpeg:app1:exif:1/ifd0',
      'jpeg:app1:exif:1/exif',
      'jpeg:app1:exif:1/gps',
    ]);
    const applied = await applyJpeg(input, plan);
    expect(rootExifSegmentCount(applied.output)).toBe(1);
    const after = inspectOrThrow(applied.output, 'added IFDs');
    expect(fieldOccurrences(after, 'camera.make')[0]?.value).toEqual({
      kind: 'text',
      text: 'Base Camera',
    });
    expect(fieldOccurrences(after, 'camera.model')[0]?.value).toEqual({
      kind: 'text',
      text: 'Added Model',
    });
    expect(fieldOccurrences(after, 'gps.latitude')[0]?.value).toEqual({
      kind: 'coordinate',
      axis: 'latitude',
      degrees: 48.8583,
    });
    expect(fieldOccurrences(after, 'date.taken')[0]?.state).toBe('known');
  });

  test('edits a big-endian EXIF graph without changing its byte order', async () => {
    const tiff = tiffBytes(
      {entries: [{tag: 0x01_0f, type: 2, valueBytes: ascii('Big Endian Cam')}]},
      false
    );
    const input = jpegWithExif(tiff);
    const plan = await planJpeg(input, [
      {op: 'set', field: 'camera.make', value: 'Big Endian New'},
    ]);
    const applied = await applyJpeg(input, plan);
    const outputTiff = exifTiffAfterEdit(applied.output);
    expect(Array.from(outputTiff.subarray(0, 2))).toEqual([0x4d, 0x4d]);
    const after = inspectOrThrow(applied.output, 'big endian');
    expect(fieldOccurrences(after, 'camera.make')[0]?.value).toEqual({
      kind: 'text',
      text: 'Big Endian New',
    });
  });

  test('enforces the 65533-byte EXIF APP1 boundary', async () => {
    const atLimit = await planJpeg(PLAIN, [
      {
        op: 'set',
        field: 'camera.software',
        value: 'A'.repeat(65_499),
      },
    ]);
    expect(atLimit.applicable).toBe(true);
    const applied = await applyJpeg(PLAIN, atLimit);
    expect(rootExifSegmentCount(applied.output)).toBe(1);
    const inspected = inspectOrThrow(applied.output, 'boundary');
    expect(
      fieldOccurrences(inspected, 'camera.software')[0]?.value
    ).toMatchObject({kind: 'text'});
    const overLimit = await planJpeg(PLAIN, [
      {
        op: 'set',
        field: 'camera.software',
        value: 'A'.repeat(65_500),
      },
    ]);
    expect(overLimit.applicable).toBe(false);
    expect(overLimit.blockers.map((blocker) => blocker.code)).toContain(
      'METADATA_TOO_LARGE'
    );
    expect(overLimit.operations[0]).toMatchObject({
      outcome: 'blocked',
      reason: 'METADATA_TOO_LARGE',
    });
    const blocked = await applyPlanWithAdapter(
      PLAIN,
      overLimit,
      undefined,
      JPEG_ADAPTER
    );
    expect(blocked).toMatchObject({ok: false, error: {code: 'PLAN_BLOCKED'}});

    const replacementOverflow = await planJpeg(RICH, [
      {op: 'set', field: 'camera.make', value: 'B'.repeat(65_000)},
    ]);
    expect(replacementOverflow.applicable).toBe(false);
    expect(
      replacementOverflow.blockers.map((blocker) => blocker.code)
    ).toContain('METADATA_TOO_LARGE');
    const richAfterBlocked = inspectOrThrow(RICH, 'unchanged rich');
    expect(fieldOccurrences(richAfterBlocked, 'camera.make')[0]?.value).toEqual(
      {
        kind: 'text',
        text: 'Library Camera Co.',
      }
    );
  });

  test('blocks a write when output or added-byte limits would be exceeded', async () => {
    const growth = await planJpeg(
      RICH,
      [{op: 'set', field: 'camera.make', value: 'Limit Camera'}],
      {limits: {maxAddedMetadataBytes: 1}}
    );
    expect(growth.applicable).toBe(false);
    expect(growth.blockers.map((blocker) => blocker.code)).toContain(
      'LIMIT_EXCEEDED'
    );
    const outputLimit = await planJpeg(
      RICH,
      [{op: 'set', field: 'camera.make', value: 'Limit Camera'}],
      {limits: {maxOutputBytes: RICH.byteLength}}
    );
    expect(outputLimit.applicable).toBe(false);
    expect(outputLimit.blockers.map((blocker) => blocker.code)).toContain(
      'LIMIT_EXCEEDED'
    );
    const manyOperations = await planJpeg(
      RICH,
      [{op: 'delete', field: 'technical.bitsPerChannel'}],
      {limits: {maxPlanOperations: 1}}
    );
    expect(manyOperations.applicable).toBe(false);
    expect(manyOperations.blockers.map((blocker) => blocker.code)).toContain(
      'LIMIT_EXCEEDED'
    );
  });

  test('keeps scan, table, unrelated segment and thumbnail bytes exact', async () => {
    const before = RICH_INSPECTION;
    const plan = await planJpeg(RICH, [
      {op: 'set', field: 'camera.make', value: 'Segment Safe Camera'},
    ]);
    const applied = await applyJpeg(RICH, plan);
    expect(stripRootExif(applied.output)).toEqual(stripRootExif(RICH));
    const after = inspectOrThrow(applied.output, 'segment safe');
    const beforePreview = before.resources
      .filter((resource) => resource.kind === 'preview')
      .map((resource) => resource.preview ?? new Uint8Array())
      .map((bytes) => sha256Hex(bytes));
    const afterPreview = after.resources
      .filter((resource) => resource.kind === 'preview')
      .map((resource) => resource.preview ?? new Uint8Array())
      .map((bytes) => sha256Hex(bytes));
    expect(afterPreview).toEqual(beforePreview);
    const beforeTiff = exifTiffAfterEdit(RICH);
    const afterTiff = exifTiffAfterEdit(applied.output);
    const beforeGraph = parseTiff(beforeTiff);
    const afterGraph = parseTiff(afterTiff);
    expect(beforeGraph.ok && afterGraph.ok).toBe(true);
    if (beforeGraph.ok && afterGraph.ok) {
      for (const ifd of beforeGraph.value.ifds) {
        for (const entry of ifd.entries) {
          if (entry.tag === 0x01_0f) {
            continue;
          }
          if (entry.typeKnown && entry.valueBytes !== null) {
            const same = afterGraph.value.ifds.some((candidate) =>
              candidate.entries.some(
                (other) =>
                  other.tag === entry.tag &&
                  other.type === entry.type &&
                  other.valueBytes !== null &&
                  other.valueBytes.length === entry.valueBytes!.length &&
                  other.valueBytes.every(
                    (byte, index) => byte === entry.valueBytes![index]
                  )
              )
            );
            expect(same, `tag 0x${entry.tag.toString(16)}`).toBe(true);
          }
        }
      }
    }
  });

  test('leaves no unique old EXIF values anywhere in the output', async () => {
    const fields = [
      'camera.make',
      'camera.model',
      'camera.software',
      'lens.model',
      'lens.make',
      'camera.serialNumber',
      'description',
      'author',
      'copyright',
      'comment',
      'date.taken',
      'date.created',
      'date.modified',
    ];
    const oldTextTokens = [
      'Library Camera Co.',
      'LC-2000 Pro',
      'Fixture Tool 1.0',
      'LC 35mm f/2.8',
      'Lens Maker',
      'SN-0001',
      'A synthetic verification image',
      'Fixture Author',
      'Copyright 2024 Library Test',
      'Rich synthetic comment',
      '2024:12:26 14:25:51',
      '2024:12:26 14:25:52',
      '2024:12:26 16:25:51',
    ];
    const changes = fields.map((field) => {
      const ids = primaryOccurrences(RICH_INSPECTION, field).map(
        (occurrence) => occurrence.id
      );
      return {
        op: 'set' as const,
        field,
        value: SAMPLE_VALUES[field]!,
        targets: {mode: 'only' as const, occurrences: ids},
      };
    });
    const plan = await planJpeg(RICH, changes);
    expect(plan.applicable).toBe(true);
    const applied = await applyJpeg(RICH, plan);
    const text = new TextDecoder('latin1').decode(applied.output);
    for (const token of oldTextTokens) {
      expect(text.includes(token), token).toBe(false);
    }
    const altitudePlan = await planJpeg(RICH, [
      {op: 'set', field: 'gps.altitude', value: 123.5},
    ]);
    const altitudeApplied = await applyJpeg(RICH, altitudePlan);
    expect(indexOfSequence(altitudeApplied.output, rationals([[71, 2]]))).toBe(
      -1
    );
  });

  test('updates both EXIF encodings of shutter speed and blocks untranslatable APEX', async () => {
    const tiff = tiffBytes({
      entries: [],
      children: [
        {
          tag: 0x87_69,
          ifd: {
            entries: [
              {tag: 0x82_9a, type: 5, valueBytes: rationals([[1, 8]])},
              {
                tag: 0x92_01,
                type: 10,
                valueBytes: rationals([[3, 1]], true, true),
              },
            ],
          },
        },
      ],
    });
    const input = jpegWithExif(tiff);
    const inspection = inspectOrThrow(input, 'apex fixture');
    const occurrences = fieldOccurrences(inspection, 'exposure.shutterSpeed');
    expect(occurrences).toHaveLength(2);
    const plan = await planJpeg(input, [
      {op: 'set', field: 'exposure.shutterSpeed', value: 0.25},
    ]);
    expect(plan.applicable).toBe(true);
    expect(plan.operations.map((operation) => operation.outcome)).toEqual([
      'replace',
      'replace',
    ]);
    const applied = await applyJpeg(input, plan);
    const after = inspectOrThrow(applied.output, 'apex updated');
    for (const occurrence of fieldOccurrences(after, 'exposure.shutterSpeed')) {
      expect(occurrence.value).toMatchObject({
        kind: 'measure',
        unit: 's',
        value: 0.25,
      });
    }
    const fractional = await planJpeg(applied.output, [
      {op: 'set', field: 'exposure.shutterSpeed', value: 0.008},
    ]);
    expect(fractional.applicable).toBe(true);
    const fractionalApplied = await applyJpeg(applied.output, fractional);
    for (const occurrence of fieldOccurrences(
      inspectOrThrow(fractionalApplied.output, 'fractional shutter'),
      'exposure.shutterSpeed'
    )) {
      if (occurrence.value?.kind !== 'measure') {
        throw new Error('Shutter speed is not a measure.');
      }
      expect(occurrence.value.value).toBeCloseTo(0.008, 12);
    }
    const untranslatable = await planJpeg(fractionalApplied.output, [
      {op: 'set', field: 'exposure.shutterSpeed', value: 2.5e-10},
    ]);
    expect(untranslatable.applicable).toBe(false);
    expect(untranslatable.blockers.map((blocker) => blocker.code)).toContain(
      'VALUE_NOT_REPRESENTABLE'
    );
    const oneEncoding = await planJpeg(fractionalApplied.output, [
      {
        op: 'set',
        field: 'exposure.shutterSpeed',
        value: 2.5e-10,
        targets: {mode: 'only', occurrences: [occurrences[0]!.id]},
      },
    ]);
    expect(oneEncoding.applicable).toBe(true);
    expect(oneEncoding.effects).toMatchObject([
      {code: 'COPY_REMAINS', requiresAcknowledgement: true},
    ]);
  });

  test('updates FNumber and ApertureValue together and blocks an untranslatable APEX', async () => {
    const tiff = tiffBytes({
      entries: [],
      children: [
        {
          tag: 0x87_69,
          ifd: {
            entries: [
              {tag: 0x82_9d, type: 5, valueBytes: rationals([[4, 1]])},
              {tag: 0x92_02, type: 5, valueBytes: rationals([[4, 1]])},
            ],
          },
        },
      ],
    });
    const input = jpegWithExif(tiff);
    const inspection = inspectOrThrow(input, 'aperture fixture');
    const occurrences = fieldOccurrences(inspection, 'exposure.aperture');
    expect(occurrences).toHaveLength(2);
    const plan = await planJpeg(input, [
      {op: 'set', field: 'exposure.aperture', value: 8},
    ]);
    expect(plan.applicable).toBe(true);
    expect(plan.operations.map((operation) => operation.outcome)).toEqual([
      'replace',
      'replace',
    ]);
    const applied = await applyJpeg(input, plan);
    for (const occurrence of fieldOccurrences(
      inspectOrThrow(applied.output, 'aperture updated'),
      'exposure.aperture'
    )) {
      expect(occurrence.value).toMatchObject({
        kind: 'measure',
        unit: 'f-number',
        value: 8,
      });
    }
    const fractional = await planJpeg(applied.output, [
      {op: 'set', field: 'exposure.aperture', value: 5.6},
    ]);
    expect(fractional.applicable).toBe(true);
    const fractionalApplied = await applyJpeg(applied.output, fractional);
    for (const occurrence of fieldOccurrences(
      inspectOrThrow(fractionalApplied.output, 'fractional aperture'),
      'exposure.aperture'
    )) {
      if (occurrence.value?.kind !== 'measure') {
        throw new Error('Aperture is not a measure.');
      }
      expect(occurrence.value.value).toBeCloseTo(5.6, 12);
    }
    const inexact = await planJpeg(fractionalApplied.output, [
      {op: 'set', field: 'exposure.aperture', value: 4_000_000_000},
    ]);
    expect(inexact.applicable).toBe(false);
    expect(inexact.blockers.map((blocker) => blocker.code)).toContain(
      'VALUE_NOT_REPRESENTABLE'
    );
    const primaryOnly = await planJpeg(fractionalApplied.output, [
      {
        op: 'set',
        field: 'exposure.aperture',
        value: 4_000_000_000,
        targets: {mode: 'only', occurrences: [occurrences[0]!.id]},
      },
    ]);
    expect(primaryOnly.applicable).toBe(true);
    expect(primaryOnly.effects).toMatchObject([
      {code: 'COPY_REMAINS', requiresAcknowledgement: true},
    ]);
  });

  test('writes GPS time as standard RATIONAL triples and repairs legacy ASCII', async () => {
    const tiff = tiffBytes({
      entries: [],
      children: [
        {
          tag: 0x88_25,
          ifd: {
            entries: [{tag: 0x00_07, type: 2, valueBytes: ascii('14:25:51.5')}],
          },
        },
      ],
    });
    const input = jpegWithExif(tiff);
    const value: TemporalValue = {
      kind: 'temporal',
      includesDate: false,
      includesTime: true,
      hour: 12,
      minute: 34,
      second: 56,
      fractionalSecond: '25',
      zone: 'defined-utc',
      utcOffsetMinutes: 0,
      precision: 'subsecond',
    };
    const plan = await planJpeg(input, [{op: 'set', field: 'gps.time', value}]);
    expect(plan.applicable).toBe(true);
    const applied = await applyJpeg(input, plan);
    const tiffAfter = exifTiffAfterEdit(applied.output);
    const graph = parseTiff(tiffAfter);
    expect(graph.ok).toBe(true);
    if (graph.ok) {
      const gps = graph.value.ifds.find((ifd) => ifd.role === 'gps')!;
      const entry = gps.entries.find((candidate) => candidate.tag === 0x00_07)!;
      expect(entry.type).toBe(5);
      expect(entry.count).toBe(3);
    }
    const after = inspectOrThrow(applied.output, 'gps time');
    expect(fieldOccurrences(after, 'gps.time')[0]?.value).toEqual(value);
    const trailingZero = await planJpeg(applied.output, [
      {
        op: 'set',
        field: 'gps.time',
        value: {
          ...value,
          fractionalSecond: '50',
        },
      },
    ]);
    expect(trailingZero.applicable).toBe(false);
    expect(trailingZero.blockers.map((blocker) => blocker.code)).toContain(
      'VALUE_NOT_REPRESENTABLE'
    );
  });

  test('preserves a shared ResolutionUnit and removes it with the last resolution', async () => {
    const tiff = tiffBytes({
      entries: [
        {tag: 0x01_0f, type: 2, valueBytes: ascii('Resolution Cam')},
        {tag: 0x01_1a, type: 5, valueBytes: rationals([[100, 1]])},
        {tag: 0x01_1b, type: 5, valueBytes: rationals([[50, 1]])},
        {tag: 0x01_28, type: 3, valueBytes: numbers(3, [3])},
      ],
    });
    const input = jpegWithExif(tiff);
    const inspection = inspectOrThrow(input, 'resolution fixture');
    expect(
      fieldOccurrences(inspection, 'technical.xResolution')[0]?.value
    ).toEqual({
      kind: 'measure',
      unit: 'px/in',
      value: 254,
      exact: {numerator: 254, denominator: 1},
      derived: true,
    });
    const plan = await planJpeg(input, [
      {op: 'set', field: 'technical.xResolution', value: 300},
    ]);
    expect(plan.applicable).toBe(true);
    const applied = await applyJpeg(input, plan);
    const after = inspectOrThrow(applied.output, 'resolution updated');
    expect(
      fieldOccurrences(after, 'technical.xResolution')[0]?.value
    ).toMatchObject({
      kind: 'measure',
      unit: 'px/in',
      value: 300,
    });
    expect(
      fieldOccurrences(after, 'technical.yResolution')[0]?.value
    ).toMatchObject({
      kind: 'measure',
      unit: 'px/in',
      value: 127,
    });
    const graph = parseTiff(exifTiffAfterEdit(applied.output));
    expect(graph.ok).toBe(true);
    if (graph.ok) {
      const ifd0 = graph.value.ifds.find((ifd) => ifd.role === 'ifd0')!;
      const unit = ifd0.entries.find((entry) => entry.tag === 0x01_28)!;
      expect(decodeTiffEntryValue(unit, graph.value.byteOrder)).toEqual({
        ok: true,
        value: {kind: 'integers', values: [3]},
      });
    }
    const deleteOne = await planJpeg(applied.output, [
      {op: 'delete', field: 'technical.xResolution'},
    ]);
    const afterDeleteOne = await applyJpeg(applied.output, deleteOne);
    const graphAfterOne = parseTiff(exifTiffAfterEdit(afterDeleteOne.output));
    expect(graphAfterOne.ok).toBe(true);
    if (graphAfterOne.ok) {
      const ifd0 = graphAfterOne.value.ifds.find((ifd) => ifd.role === 'ifd0')!;
      expect(ifd0.entries.some((entry) => entry.tag === 0x01_1a)).toBe(false);
      expect(ifd0.entries.some((entry) => entry.tag === 0x01_28)).toBe(true);
    }
    const deleteBoth = await planJpeg(afterDeleteOne.output, [
      {op: 'delete', field: 'technical.yResolution'},
    ]);
    const afterDeleteBoth = await applyJpeg(afterDeleteOne.output, deleteBoth);
    const finalGraph = parseTiff(exifTiffAfterEdit(afterDeleteBoth.output));
    expect(finalGraph.ok).toBe(true);
    if (finalGraph.ok) {
      const ifd0 = finalGraph.value.ifds.find((ifd) => ifd.role === 'ifd0')!;
      expect(ifd0.entries.some((entry) => entry.tag === 0x01_28)).toBe(false);
    }
    const invalidTiff = tiffBytes({
      entries: [
        {tag: 0x01_1a, type: 5, valueBytes: rationals([[100, 1]])},
        {tag: 0x01_1b, type: 5, valueBytes: rationals([[50, 1]])},
        {tag: 0x01_28, type: 3, valueBytes: numbers(3, [4])},
      ],
    });
    const invalidInput = jpegWithExif(invalidTiff);
    const blocked = await planJpeg(invalidInput, [
      {op: 'set', field: 'technical.xResolution', value: 300},
    ]);
    expect(blocked.applicable).toBe(false);
    expect(blocked.blockers.map((blocker) => blocker.code)).toContain(
      'VALUE_NOT_REPRESENTABLE'
    );
    const repairableTiff = tiffBytes({
      entries: [
        {tag: 0x01_1a, type: 5, valueBytes: rationals([[100, 1]])},
        {tag: 0x01_28, type: 3, valueBytes: numbers(3, [4])},
      ],
    });
    const repairable = await planJpeg(jpegWithExif(repairableTiff), [
      {op: 'set', field: 'technical.xResolution', value: 300},
    ]);
    expect(repairable.applicable).toBe(true);
    const repaired = await applyJpeg(jpegWithExif(repairableTiff), repairable);
    expect(
      fieldOccurrences(
        inspectOrThrow(repaired.output, 'repaired'),
        'technical.xResolution'
      )[0]?.value
    ).toMatchObject({kind: 'measure', value: 300, unit: 'px/in'});
  });
});

describe('JPEG write selection, remaining copies and failures', () => {
  test('default set updates every copy while allExcept leaves the excluded copy acknowledged', async () => {
    const comment = RICH_INSPECTION.subjects[0]!.fields.find(
      (view) => view.field === 'comment'
    )!;
    const exifOccurrence = comment.occurrences.find((occurrence) =>
      occurrence.scope.startsWith('jpeg:app1:exif:')
    )!;
    const comOccurrence = comment.occurrences.find((occurrence) =>
      occurrence.scope.startsWith('jpeg:com:')
    )!;
    const all = await planJpeg(RICH, [
      {op: 'set', field: 'comment', value: 'Targeted comment'},
    ]);
    expect(all.applicable).toBe(true);
    expect(
      all.operations.find(
        (operation) => operation.occurrence === comOccurrence.id
      )
    ).toMatchObject({outcome: 'replace'});
    const appliedAll = await applyJpeg(RICH, all);
    const afterAll = inspectOrThrow(appliedAll.output, 'comment all');
    expect(fieldOccurrences(afterAll, 'comment')).toMatchObject([
      {
        scope: 'jpeg:app1:exif:1/exif',
        value: {kind: 'text', text: 'Targeted comment'},
      },
      {scope: 'jpeg:com:1', value: {kind: 'text', text: 'Targeted comment'}},
    ]);
    const targeted = await planJpeg(RICH, [
      {
        op: 'set',
        field: 'comment',
        value: 'Targeted comment',
        targets: {mode: 'allExcept', exclude: [comOccurrence.id]},
      },
    ]);
    expect(targeted.applicable).toBe(true);
    expect(
      targeted.operations.find(
        (operation) => operation.occurrence === exifOccurrence.id
      )
    ).toMatchObject({outcome: 'replace'});
    expect(
      targeted.operations.find(
        (operation) => operation.occurrence === comOccurrence.id
      )
    ).toMatchObject({outcome: 'excluded', reason: 'EXCLUDED_BY_REQUEST'});
    expect(targeted.effects).toMatchObject([
      {code: 'COPY_REMAINS', requiresAcknowledgement: true},
    ]);
    const missingAck = await applyPlanWithAdapter(
      RICH,
      targeted,
      undefined,
      JPEG_ADAPTER
    );
    expect(missingAck).toMatchObject({
      ok: false,
      error: {code: 'ACKNOWLEDGEMENT_REQUIRED'},
    });
    const applied = await applyJpeg(RICH, targeted);
    const after = inspectOrThrow(applied.output, 'comment targeted');
    const afterComment = fieldOccurrences(after, 'comment');
    expect(
      afterComment.find((occurrence) => occurrence.id === exifOccurrence.id)
        ?.value
    ).toEqual({kind: 'text', text: 'Targeted comment'});
    expect(
      afterComment.find((occurrence) => occurrence.id === comOccurrence.id)
        ?.value
    ).toEqual({kind: 'text', text: 'Primary COM comment'});
    expect(applied.report.remaining).toMatchObject([
      {id: comOccurrence.id, reason: 'EXCLUDED_BY_REQUEST'},
    ]);
  });

  test('deleting a field removes every selected copy and leaves excluded copies with COPY_REMAINS', async () => {
    const plan = await planJpeg(RICH, [{op: 'delete', field: 'comment'}]);
    expect(plan.applicable).toBe(true);
    expect(
      plan.operations.every((operation) => operation.outcome === 'remove')
    ).toBe(true);
    expect(plan.effects).toEqual([]);
    const applied = await applyJpeg(RICH, plan);
    const after = inspectOrThrow(applied.output, 'comment deleted');
    expect(fieldOccurrences(after, 'comment')).toEqual([]);
    expect(applied.report.removed).toHaveLength(2);
    const comOccurrence = RICH_INSPECTION.subjects[0]!.fields.find(
      (view) => view.field === 'comment'
    )!.occurrences.find((occurrence) =>
      occurrence.scope.startsWith('jpeg:com:')
    )!;
    const targeted = await planJpeg(RICH, [
      {
        op: 'delete',
        field: 'comment',
        targets: {mode: 'allExcept', exclude: [comOccurrence.id]},
      },
    ]);
    expect(targeted.applicable).toBe(true);
    expect(
      targeted.operations.find(
        (operation) => operation.occurrence === comOccurrence.id
      )
    ).toMatchObject({outcome: 'excluded', reason: 'EXCLUDED_BY_REQUEST'});
    expect(targeted.effects).toMatchObject([
      {
        code: 'COPY_REMAINS',
        requiresAcknowledgement: true,
        targets: [comOccurrence.id],
      },
    ]);
    const appliedTargeted = await applyJpeg(RICH, targeted);
    const afterTargeted = inspectOrThrow(
      appliedTargeted.output,
      'comment partly deleted'
    );
    expect(fieldOccurrences(afterTargeted, 'comment')).toMatchObject([
      {scope: 'jpeg:com:1', value: {kind: 'text', text: 'Primary COM comment'}},
    ]);
    expect(appliedTargeted.report.remaining).toMatchObject([
      {id: comOccurrence.id, reason: 'EXCLUDED_BY_REQUEST'},
    ]);
  });

  test('technical.bitsPerChannel is read-only for set and remains on delete', async () => {
    const bits = fieldOccurrences(RICH_INSPECTION, 'technical.bitsPerChannel');
    const setPlan = await planJpeg(RICH, [
      {op: 'set', field: 'technical.bitsPerChannel', value: [8, 8, 8]},
    ]);
    expect(setPlan.applicable).toBe(false);
    expect(
      setPlan.operations.every(
        (operation) =>
          operation.outcome === 'blocked' &&
          operation.reason === 'STRUCTURAL_READ_ONLY'
      )
    ).toBe(true);
    const deletePlan = await planJpeg(RICH, [
      {op: 'delete', field: 'technical.bitsPerChannel'},
    ]);
    expect(deletePlan.applicable).toBe(true);
    expect(
      deletePlan.operations.every(
        (operation) =>
          operation.outcome === 'remaining' &&
          operation.reason === 'STRUCTURAL_READ_ONLY'
      )
    ).toBe(true);
    expect(deletePlan.effects).toMatchObject([
      {
        code: 'COPY_REMAINS',
        requiresAcknowledgement: true,
        targets: bits.map((occurrence) => occurrence.id),
      },
    ]);
    const applied = await applyJpeg(RICH, deletePlan);
    expect(applied.output).toEqual(RICH);
  });

  test('reports INTERPRETATION_CHANGED for orientation without extra acknowledgement', async () => {
    const plan = await planJpeg(RICH, [
      {
        op: 'set',
        field: 'technical.orientation',
        value: SAMPLE_VALUES['technical.orientation']!,
      },
    ]);
    expect(plan.applicable).toBe(true);
    expect(plan.effects).toMatchObject([
      {code: 'INTERPRETATION_CHANGED', requiresAcknowledgement: false},
    ]);
    const applied = await applyPlanWithAdapter(
      RICH,
      plan,
      undefined,
      JPEG_ADAPTER
    );
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      throw new Error(applied.error.message);
    }
    expect(
      fieldOccurrences(
        inspectOrThrow(applied.value.output, 'orientation'),
        'technical.orientation'
      )[0]?.value
    ).toMatchObject({kind: 'code', code: '1'});
  });

  test('rejects invalid target ids and unknown subjects', async () => {
    const targetInvalid = await planJpeg(RICH, [
      {
        op: 'set',
        field: 'camera.make',
        value: 'Nope',
        targets: {mode: 'only', occurrences: ['occ_does_not_exist']},
      },
    ]);
    expect(targetInvalid.applicable).toBe(false);
    expect(targetInvalid.blockers[0]?.code).toBe('TARGET_INVALID');
    const unknownSubject = await planJpeg(RICH, [
      {
        op: 'set',
        field: 'camera.make',
        value: 'Nope',
        subject: 'not-a-subject',
      },
    ]);
    expect(unknownSubject.applicable).toBe(false);
    expect(unknownSubject.blockers[0]?.code).toBe('SUBJECT_UNKNOWN');
    const nonRoot = RICH_INSPECTION.subjects.find(
      (subject) => subject.id !== 'root'
    );
    if (nonRoot) {
      const embedded = await planJpeg(RICH, [
        {
          op: 'set',
          field: 'camera.make',
          value: 'Nope',
          subject: nonRoot.id,
        },
      ]);
      expect(embedded.applicable).toBe(false);
      expect(embedded.blockers[0]?.code).toBe('OPERATION_UNSUPPORTED');
    }
  });

  test('fails closed on a malformed carrier, truncated JPEG and duplicate tags', async () => {
    const malformedAdd = await planJpeg(MALFORMED_EXIF, [
      {op: 'set', field: 'camera.make', value: 'Added'},
    ]);
    expect(malformedAdd.applicable).toBe(false);
    expect(malformedAdd.blockers[0]?.code).toBe('TIFF_INVALID');
    const truncated = await planEditWithAdapter(
      Uint8Array.of(0xff, 0xd8, 0xff),
      {changes: [{op: 'set', field: 'camera.make', value: 'X'}]},
      undefined,
      JPEG_ADAPTER
    );
    expect(truncated).toMatchObject({
      ok: false,
      error: {code: 'JPEG_INVALID'},
    });
    const built = buildTiff({
      entries: [
        {tag: 0x01_0f, type: 2, valueBytes: ascii('Duplicate A')},
        {tag: 0x01_10, type: 2, valueBytes: ascii('Duplicate B')},
      ],
    });
    if (!built.ok) {
      throw new Error(built.error.message);
    }
    const patched = built.value.slice();
    const graph = parseTiff(patched);
    if (!graph.ok) {
      throw new Error(graph.error.message);
    }
    const second = graph.value.ifds[0]!.entries[1]!;
    new DataView(patched.buffer).setUint16(
      second.directoryOffset + 2 + second.index * 12,
      0x01_0f,
      true
    );
    const duplicateInput = jpegWithExif(patched);
    const duplicateInspection = inspectOrThrow(duplicateInput, 'duplicate');
    expect(fieldOccurrences(duplicateInspection, 'camera.make')).toHaveLength(
      2
    );
    const duplicateSet = await planJpeg(duplicateInput, [
      {op: 'set', field: 'camera.make', value: 'Fixed'},
    ]);
    expect(duplicateSet.applicable).toBe(false);
    expect(
      duplicateSet.operations.every(
        (operation) => operation.outcome === 'blocked'
      )
    ).toBe(true);
    const duplicateDelete = await planJpeg(duplicateInput, [
      {op: 'delete', field: 'camera.make'},
    ]);
    expect(duplicateDelete.applicable).toBe(true);
    expect(
      duplicateDelete.operations.every(
        (operation) => operation.outcome === 'remaining'
      )
    ).toBe(true);
    expect(duplicateDelete.effects).toMatchObject([
      {code: 'COPY_REMAINS', requiresAcknowledgement: true},
    ]);
  });

  test('rejects an ambiguous EXIF companion for set and delete', async () => {
    const built = buildTiff({
      entries: [
        {
          tag: 0x01_32,
          type: 2,
          valueBytes: ascii('2024:01:02 03:04:05'),
        },
      ],
      children: [
        {
          tag: 0x87_69,
          ifd: {
            entries: [
              {tag: 0x90_10, type: 2, valueBytes: ascii('+01:00')},
              {tag: 0x90_11, type: 2, valueBytes: ascii('+05:00')},
            ],
          },
        },
      ],
    });
    if (!built.ok) {
      throw new Error(built.error.message);
    }
    const patched = built.value.slice();
    const graph = parseTiff(patched);
    if (!graph.ok) {
      throw new Error(graph.error.message);
    }
    const exif = graph.value.ifds.find((ifd) => ifd.role === 'exif')!;
    const second = exif.entries.find((entry) => entry.tag === 0x90_11)!;
    new DataView(patched.buffer).setUint16(
      second.directoryOffset + 2 + second.index * 12,
      0x90_10,
      true
    );
    const input = jpegWithExif(patched);
    const inspection = inspectOrThrow(input, 'ambiguous companion');
    expect(fieldOccurrences(inspection, 'date.modified')[0]?.state).toBe(
      'incomplete'
    );
    const setPlan = await planJpeg(input, [
      {
        op: 'set',
        field: 'date.modified',
        value: SAMPLE_VALUES['date.modified']!,
      },
    ]);
    expect(setPlan.applicable).toBe(false);
    expect(setPlan.blockers[0]?.code).toBe('EXIF_COMPANION_AMBIGUOUS');
    const deletePlan = await planJpeg(input, [
      {op: 'delete', field: 'date.modified'},
    ]);
    expect(deletePlan.applicable).toBe(true);
    expect(deletePlan.operations[0]).toMatchObject({
      outcome: 'remaining',
      reason: 'EXIF_COMPANION_AMBIGUOUS',
    });
    expect(deletePlan.effects).toMatchObject([
      {code: 'COPY_REMAINS', requiresAcknowledgement: true},
    ]);
    const applied = await applyJpeg(input, deletePlan);
    expect(applied.output).toEqual(input);
  });

  test('plans C2PA invalidation and blocks EXIF edits after an MPF index', async () => {
    const proof = await planJpeg(C2PA, [
      {op: 'set', field: 'camera.make', value: 'Signed Edit'},
    ]);
    expect(proof.applicable).toBe(true);
    expect(proof.effects).toMatchObject([
      {code: 'MANIFEST_INVALIDATED', requiresAcknowledgement: true},
    ]);
    expect(proof.plannedRemoved).toContainEqual(
      expect.objectContaining({kind: 'c2pa-store'})
    );
    const mpfTiff = tiffBytes({entries: []});
    const exifTiff = tiffBytes({
      entries: [{tag: 0x01_0f, type: 2, valueBytes: ascii('After MPF')}],
    });
    const input = jpegWithSegments(PLAIN, [
      {
        marker: JPEG_MARKER_APP2,
        payload: concat([new TextEncoder().encode('MPF\u0000'), mpfTiff]),
      },
      {
        marker: JPEG_MARKER_APP1,
        payload: concat([
          new TextEncoder().encode('Exif\u0000\u0000'),
          exifTiff,
        ]),
      },
    ]);
    const afterMpf = await planJpeg(input, [
      {op: 'set', field: 'camera.make', value: 'After MPF Edit'},
    ]);
    expect(afterMpf.applicable).toBe(false);
    expect(afterMpf.blockers.map((blocker) => blocker.code)).toContain(
      'OPERATION_UNSUPPORTED'
    );
  });

  test('exposes JPEG inspect, edit and clean through the public entries', async () => {
    const bytes = RICH;
    await expect(inspect(bytes)).resolves.toMatchObject({ok: true});
    await expect(
      planEdit(bytes, {
        changes: [{op: 'set', field: 'camera.make', value: 'X'}],
      })
    ).resolves.toMatchObject({ok: true, value: {applicable: true}});
    await expect(planClean(bytes)).resolves.toMatchObject({
      ok: true,
      value: {applicable: true},
    });
  });

  test('re-plans on apply and refuses stale or tampered plans', async () => {
    const plan = await planJpeg(RICH, [
      {op: 'set', field: 'camera.make', value: 'Planned Camera'},
    ]);
    const tampered = structuredClone(plan);
    tampered.operations[0]!.value = {kind: 'text', text: 'Tampered Camera'};
    await expect(
      applyPlanWithAdapter(RICH, tampered, undefined, JPEG_ADAPTER)
    ).resolves.toMatchObject({ok: false, error: {code: 'PLAN_STALE'}});
    const different = jpegWithExif(
      tiffBytes({
        entries: [{tag: 0x01_0f, type: 2, valueBytes: ascii('Other Camera')}],
      })
    );
    await expect(
      applyPlanWithAdapter(different, plan, undefined, JPEG_ADAPTER)
    ).resolves.toMatchObject({ok: false, error: {code: 'PLAN_STALE'}});
  });
});
