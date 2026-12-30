import type {
  EditPlan,
  Inspection,
  Occurrence,
  ValueInput,
} from '../../../src/core/contracts/model.ts';
import type {FixtureLedger} from '../../support/fixture-ledger.ts';

import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {describe, expect, test} from 'vite-plus/test';

import {
  IPTC_IIM_RESOURCE_ID,
  decodeIptcText,
  parseIptcIim,
  parsePhotoshopIrb,
  serializeIptcIim,
  serializePhotoshopIrb,
} from '../../../src/codecs/iptc/index.ts';
import {
  buildXmpPacket,
  splitExtendedXmp,
} from '../../../src/codecs/xmp/index.ts';
import {
  BASELINE_IMAGE_FIELD_IDS,
  XMP_NAMESPACES,
  getFieldDefinition,
} from '../../../src/core/fields/registry.ts';
import {
  applyPlanWithAdapter,
  planEditWithAdapter,
} from '../../../src/core/planning/api.ts';
import {typedValuesEqual} from '../../../src/core/planning/plan.ts';
import {md5} from '../../../src/core/primitives/md5.ts';
import {JPEG_ADAPTER} from '../../../src/formats/jpeg/adapter.ts';
import {PHOTOSHOP_APP13_HEADER} from '../../../src/formats/jpeg/carriers/photoshop.ts';
import {
  parseJpeg,
  spliceJpeg,
} from '../../../src/formats/jpeg/container/index.ts';
import {
  JPEG_MARKER_APP1,
  JPEG_MARKER_APP13,
  JPEG_MARKER_APP2,
  JPEG_MARKER_COM,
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
import {
  buildMetadataMatrixFixture,
  matrixSample,
  xmpMatrixMappings,
} from '../../support/jpeg/write-matrix.ts';
import {
  GPS_DATE_TIME_SAMPLE,
  IPTC_DATE_SAMPLE,
  SAMPLE_VALUES,
} from '../../support/jpeg/write-samples.ts';

const FIXTURE_DIRECTORY = join(import.meta.dirname, '..', '..', 'fixtures');
const FILES = readFixtureFiles(FIXTURE_DIRECTORY);
const LEDGER = ledgerData as FixtureLedger;
const PLAIN = FILES['files/jpeg-baseline-plain.jpg']!;
const CONFLICTING = FILES['files/jpeg-baseline-conflicting-copies.jpg']!;
const PROGRESSIVE = FILES['files/jpeg-progressive-xmp-iptc-com.jpg']!;
const C2PA = FILES['files/jpeg-c2pa-ai-claim.jpg']!;
const COMPREHENSIVE = FIXTURE_GENERATORS.jpegCarriersComprehensive!();
const WRITABLE_FIELDS = BASELINE_IMAGE_FIELD_IDS.filter(
  (field) => field !== 'technical.bitsPerChannel'
);
const encoder = new TextEncoder();

function inspectOrThrow(bytes: Uint8Array, label: string): Inspection {
  const result = inspectJpeg(bytes);
  if (!result.ok) {
    throw new Error(`${label}: ${result.error.message}`);
  }
  return result.value;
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

function xmpOccurrencesForMapping(
  inspection: Inspection,
  field: string,
  mapping: {namespace: string; localName: string}
): Array<Occurrence> {
  const baseKey = `xmp:${mapping.namespace}|${mapping.localName}`;
  const entryKeys = new Map(
    inspection.entries.map((entry) => [entry.id, entry.key])
  );
  return fieldOccurrences(inspection, field).filter((occurrence) =>
    occurrence.entries.some((id) => {
      const key = entryKeys.get(id);
      return key === baseKey || key?.startsWith(`${baseKey}[`);
    })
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

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.byteLength === right.byteLength &&
    left.every((byte, index) => byte === right[index])
  );
}

function md5HexUpper(bytes: Uint8Array): string {
  return Array.from(md5(bytes), (byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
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

function homeOf(scope: string): 'xmp' | 'iptc' | 'com' | null {
  if (
    /(?:^|\/)jpeg:app1:xmp:\d+$/u.test(scope) ||
    /(?:^|\/)jpeg:app1:xmp-extended:\d+$/u.test(scope) ||
    /(?:^|\/)jpeg:app13:photoshop:\d+\/xmp\/\d+$/u.test(scope)
  ) {
    return 'xmp';
  }
  if (/(?:^|\/)jpeg:app13:photoshop:\d+\/iptc\/\d+$/u.test(scope)) {
    return 'iptc';
  }
  if (/(?:^|\/)jpeg:com:\d+$/u.test(scope)) {
    return 'com';
  }
  return null;
}

function sampleFor(field: string, home: 'xmp' | 'iptc' | 'com'): ValueInput {
  if (field === 'date.created' && home === 'iptc') {
    return IPTC_DATE_SAMPLE;
  }
  if (field === 'exposure.sceneType' && home === 'xmp') {
    return {kind: 'code', scheme: 'exif.sceneType', code: '1'};
  }
  return SAMPLE_VALUES[field]!;
}

function appMarkers(
  bytes: Uint8Array,
  marker: number,
  prefix?: string
): Array<{payload: Uint8Array}> {
  const parsed = parseJpeg(bytes);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value.markers
    .filter(
      (candidate) =>
        candidate.marker === marker &&
        candidate.hasLength &&
        (prefix === undefined || candidate.payload[0] === prefix.charCodeAt(0))
    )
    .map((candidate) => ({payload: candidate.payload}));
}

function xmpStandardPayload(packet: Uint8Array): Uint8Array {
  return concat([encoder.encode('http://ns.adobe.com/xap/1.0/\0'), packet]);
}

function extendedPayload(
  guid: string,
  totalLength: number,
  offset: number,
  data: Uint8Array
): Uint8Array {
  const total = new Uint8Array(4);
  new DataView(total.buffer).setUint32(0, totalLength, false);
  const position = new Uint8Array(4);
  new DataView(position.buffer).setUint32(0, offset, false);
  return concat([
    encoder.encode('http://ns.adobe.com/xmp/extension/\0'),
    encoder.encode(guid),
    total,
    position,
    data,
  ]);
}

function photoshopPayload(
  resources: ReadonlyArray<{id: number; name: string; data: Uint8Array}>
): Uint8Array {
  const irb = serializePhotoshopIrb(resources);
  if (!irb.ok) {
    throw new Error(irb.error.message);
  }
  return concat([encoder.encode(PHOTOSHOP_APP13_HEADER), irb.value]);
}

function photoshopResources(bytes: Uint8Array): Array<{
  id: number;
  data: Uint8Array;
}> {
  const parsed = parseJpeg(bytes);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  const marker = parsed.value.markers.find(
    (candidate) =>
      candidate.marker === JPEG_MARKER_APP13 &&
      candidate.hasLength &&
      candidate.payload.byteLength >= PHOTOSHOP_APP13_HEADER.length
  );
  if (!marker) {
    throw new Error('No Photoshop APP13 marker found.');
  }
  const body = marker.payload.subarray(PHOTOSHOP_APP13_HEADER.length);
  const irb = parsePhotoshopIrb(body);
  if (!irb.ok) {
    throw new Error(irb.error.message);
  }
  return irb.value.map((resource) => ({
    id: resource.id,
    data: resource.data.slice(),
  }));
}

describe('JPEG XMP, IPTC, and COM writes across the registry', () => {
  test('the fixture ledger still verifies', () => {
    expect(verifyFixtureLedger(LEDGER, FIXTURE_GENERATORS, FILES)).toEqual([]);
  });

  const corpus = [
    {
      label: 'comprehensive',
      bytes: COMPREHENSIVE,
      inspection: inspectOrThrow(COMPREHENSIVE, 'comprehensive fixture'),
    },
    {
      label: 'conflicting',
      bytes: CONFLICTING,
      inspection: inspectOrThrow(CONFLICTING, 'conflicting fixture'),
    },
  ] as const;
  for (const fixture of corpus) {
    for (const field of WRITABLE_FIELDS) {
      const occurrences = fieldOccurrences(fixture.inspection, field).filter(
        (occurrence) => homeOf(occurrence.scope) !== null
      );
      for (const occurrence of occurrences) {
        const home = homeOf(occurrence.scope)!;
        test(`writes ${field} in ${fixture.label} ${occurrence.scope}`, async () => {
          const value = sampleFor(field, home);
          const plan = await planJpeg(fixture.bytes, [
            {
              op: 'set',
              field,
              value,
              targets: {mode: 'only', occurrences: [occurrence.id]},
            },
          ]);
          expect(plan.applicable).toBe(true);
          const operation = plan.operations.find(
            (candidate) => candidate.occurrence === occurrence.id
          );
          expect(operation?.outcome).toBe(
            operation?.value !== undefined &&
              typedValuesEqual(occurrence.value, operation.value)
              ? 'unchanged'
              : 'replace'
          );
          expect(operation?.field).toBe(field);
          const applied = await applyJpeg(fixture.bytes, plan);
          const after = inspectOrThrow(applied.output, `${field} replaced`);
          const actual = fieldOccurrences(after, field).find(
            (candidate) => candidate.id === occurrence.id
          );
          expect(actual).toBeDefined();
          expect(
            typedValuesEqual(actual?.value, operation?.value),
            `${field} in ${occurrence.scope}`
          ).toBe(true);
          assertOtherFieldsUnchanged(fixture.inspection, after, field);
        });

        test(`removes ${field} from ${fixture.label} ${occurrence.scope}`, async () => {
          const plan = await planJpeg(fixture.bytes, [
            {
              op: 'delete',
              field,
              targets: {mode: 'only', occurrences: [occurrence.id]},
            },
          ]);
          expect(plan.applicable).toBe(true);
          expect(
            plan.operations.find(
              (candidate) => candidate.occurrence === occurrence.id
            )
          ).toMatchObject({outcome: 'remove', field});
          const applied = await applyJpeg(fixture.bytes, plan);
          const after = inspectOrThrow(applied.output, `${field} removed`);
          if (home === 'com') {
            expect(
              fieldOccurrences(after, field).some(
                (candidate) =>
                  candidate.state === occurrence.state &&
                  typedValuesEqual(candidate.value, occurrence.value)
              )
            ).toBe(false);
          } else {
            expect(
              fieldOccurrences(after, field).find(
                (candidate) => candidate.id === occurrence.id
              )
            ).toBeUndefined();
          }
          assertOtherFieldsUnchanged(fixture.inspection, after, field);
        });
      }
    }
  }

  test('edits XMP homes for fields absent from the corpus packet', async () => {
    const fields = ['lens.model', 'lens.make', 'camera.serialNumber'] as const;
    const properties = fields.map((field) => {
      const definition = getFieldDefinition(field)!;
      const mapping = definition.xmp![0]!;
      const text =
        field === 'lens.model'
          ? 'Initial Lens Model'
          : field === 'lens.make'
            ? 'Initial Lens Make'
            : 'Initial Body Serial';
      return {
        prefix:
          mapping.namespace === 'http://cipa.jp/exif/1.0/' ? 'exifEX' : 'tiff',
        namespaceUri: mapping.namespace,
        localName: mapping.localName,
        kind: 'simple' as const,
        text,
      };
    });
    const packet = buildXmpPacket(properties);
    if (!packet.ok) {
      throw new Error(packet.error.message);
    }
    const input = jpegWithSegments(PLAIN, [
      {marker: JPEG_MARKER_APP1, payload: xmpStandardPayload(packet.value)},
    ]);
    const before = inspectOrThrow(input, 'synthetic XMP fields');
    for (const field of fields) {
      const occurrence = fieldOccurrences(before, field)[0]!;
      const plan = await planJpeg(input, [
        {
          op: 'set',
          field,
          value: SAMPLE_VALUES[field]!,
          targets: {mode: 'only', occurrences: [occurrence.id]},
        },
      ]);
      expect(plan.applicable).toBe(true);
      const applied = await applyJpeg(input, plan);
      const after = inspectOrThrow(applied.output, `${field} set`);
      const actual = fieldOccurrences(after, field).find(
        (candidate) => candidate.id === occurrence.id
      );
      expect(actual?.value).toEqual({
        kind: 'text',
        text: SAMPLE_VALUES[field],
      });
      const remove = await planJpeg(input, [
        {
          op: 'delete',
          field,
          targets: {mode: 'only', occurrences: [occurrence.id]},
        },
      ]);
      expect(remove.applicable).toBe(true);
      const removed = await applyJpeg(input, remove);
      const afterRemove = inspectOrThrow(removed.output, `${field} removed`);
      expect(fieldOccurrences(afterRemove, field)).toEqual([]);
    }
  });
});

describe('XMP language alternatives, containers, and additions', () => {
  const inspection = inspectOrThrow(COMPREHENSIVE, 'comprehensive XMP');

  test('preserves language tags when replacing a plain string', async () => {
    const descriptions = fieldOccurrences(inspection, 'description').filter(
      (occurrence) => occurrence.scope.includes('xmp-extended')
    );
    const french = descriptions.find(
      (occurrence) =>
        occurrence.value?.kind === 'text' && occurrence.value.lang === 'fr'
    )!;
    const fallback = descriptions.find(
      (occurrence) =>
        occurrence.value?.kind === 'text' &&
        occurrence.value.lang === 'x-default'
    )!;
    const plan = await planJpeg(COMPREHENSIVE, [
      {
        op: 'set',
        field: 'description',
        value: 'Nouvelle description',
        targets: {mode: 'only', occurrences: [french.id]},
      },
    ]);
    expect(plan.applicable).toBe(true);
    const operation = plan.operations.find(
      (candidate) => candidate.occurrence === french.id
    )!;
    expect(operation.value).toEqual({
      kind: 'text',
      text: 'Nouvelle description',
      lang: 'fr',
    });
    const applied = await applyJpeg(COMPREHENSIVE, plan);
    const after = inspectOrThrow(applied.output, 'language replace');
    const updated = fieldOccurrences(after, 'description').find(
      (candidate) => candidate.id === french.id
    )!;
    expect(updated.value).toEqual({
      kind: 'text',
      text: 'Nouvelle description',
      lang: 'fr',
    });
    expect(
      fieldOccurrences(after, 'description').find(
        (candidate) => candidate.id === fallback.id
      )?.value
    ).toEqual(fallback.value);
  });

  test('rejects a conflicting explicit language and deletes only one language', async () => {
    const descriptions = fieldOccurrences(inspection, 'description').filter(
      (occurrence) => occurrence.scope.includes('xmp-extended')
    );
    const french = descriptions.find(
      (occurrence) =>
        occurrence.value?.kind === 'text' && occurrence.value.lang === 'fr'
    )!;
    const fallback = descriptions.find(
      (occurrence) =>
        occurrence.value?.kind === 'text' &&
        occurrence.value.lang === 'x-default'
    )!;
    const blocked = await planJpeg(COMPREHENSIVE, [
      {
        op: 'set',
        field: 'description',
        value: {kind: 'text', text: 'Mauvaise langue', lang: 'de'},
        targets: {mode: 'only', occurrences: [french.id]},
      },
    ]);
    expect(blocked.applicable).toBe(false);
    expect(blocked.blockers[0]?.code).toBe('VALUE_NOT_REPRESENTABLE');
    const remove = await planJpeg(COMPREHENSIVE, [
      {
        op: 'delete',
        field: 'description',
        targets: {mode: 'only', occurrences: [french.id]},
      },
    ]);
    expect(remove.applicable).toBe(true);
    const applied = await applyJpeg(COMPREHENSIVE, remove);
    const after = inspectOrThrow(applied.output, 'language delete');
    expect(
      fieldOccurrences(after, 'description').find(
        (candidate) => candidate.id === french.id
      )
    ).toBeUndefined();
    expect(
      fieldOccurrences(after, 'description').find(
        (candidate) => candidate.id === fallback.id
      )?.value
    ).toEqual(fallback.value);
  });

  test('deletes every language item of an XMP text field and leaves no stale token', async () => {
    const plan = await planJpeg(COMPREHENSIVE, [
      {op: 'delete', field: 'description'},
    ]);
    expect(plan.applicable).toBe(true);
    expect(
      plan.operations.every((operation) => operation.outcome === 'remove')
    ).toBe(true);
    expect(plan.effects).toEqual([]);
    const applied = await applyJpeg(COMPREHENSIVE, plan);
    const after = inspectOrThrow(applied.output, 'multi-language delete');
    expect(fieldOccurrences(after, 'description')).toEqual([]);
    for (const token of [
      'Extended description',
      'Description francaise',
      'PS XMP description',
      'PS EXIF description',
      'PS Caption',
    ]) {
      expect(
        indexOfSequence(applied.output, encoder.encode(token)),
        token
      ).toBe(-1);
    }
  });

  test('deletes duplicate same-name XMP properties without leaving a copy', async () => {
    const packet = encoder.encode(
      [
        '<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>',
        '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
        '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
        '<rdf:Description rdf:about="" xmlns:tiff="http://ns.adobe.com/tiff/1.0/">',
        '<tiff:Make>Duplicate One</tiff:Make>',
        '<tiff:Make>Duplicate Two</tiff:Make>',
        '</rdf:Description>',
        '</rdf:RDF>',
        '</x:xmpmeta>',
        '<?xpacket end="w"?>',
      ].join('')
    );
    const input = jpegWithSegments(PLAIN, [
      {marker: JPEG_MARKER_APP1, payload: xmpStandardPayload(packet)},
    ]);
    const before = inspectOrThrow(input, 'duplicate XMP properties');
    expect(fieldOccurrences(before, 'camera.make')).toHaveLength(2);
    const remove = await planJpeg(input, [
      {op: 'delete', field: 'camera.make'},
    ]);
    expect(remove.applicable).toBe(true);
    expect(
      remove.operations.every((operation) => operation.outcome === 'remove')
    ).toBe(true);
    const applied = await applyJpeg(input, remove);
    const after = inspectOrThrow(
      applied.output,
      'duplicate XMP properties removed'
    );
    expect(fieldOccurrences(after, 'camera.make')).toEqual([]);
    for (const token of ['Duplicate One', 'Duplicate Two']) {
      expect(
        indexOfSequence(applied.output, encoder.encode(token)),
        token
      ).toBe(-1);
    }
  });

  test('replaces and removes an XMP text-list and a Flash struct', async () => {
    const authorOccurrence = fieldOccurrences(inspection, 'author').find(
      (occurrence) => occurrence.scope.includes('xmp-extended')
    )!;
    const authorPlan = await planJpeg(COMPREHENSIVE, [
      {
        op: 'set',
        field: 'author',
        value: ['Author One', 'Author Two', 'Author Three'],
        targets: {mode: 'only', occurrences: [authorOccurrence.id]},
      },
    ]);
    expect(authorPlan.applicable).toBe(true);
    const authorApplied = await applyJpeg(COMPREHENSIVE, authorPlan);
    const authorAfter = inspectOrThrow(authorApplied.output, 'author list');
    expect(
      fieldOccurrences(authorAfter, 'author').find(
        (candidate) => candidate.id === authorOccurrence.id
      )?.value
    ).toEqual({
      kind: 'text-list',
      items: [
        {kind: 'text', text: 'Author One'},
        {kind: 'text', text: 'Author Two'},
        {kind: 'text', text: 'Author Three'},
      ],
    });
    const flashOccurrence = fieldOccurrences(inspection, 'exposure.flash').find(
      (occurrence) => occurrence.scope.includes('xmp-extended')
    )!;
    const flashPlan = await planJpeg(COMPREHENSIVE, [
      {
        op: 'set',
        field: 'exposure.flash',
        value: SAMPLE_VALUES['exposure.flash']!,
        targets: {mode: 'only', occurrences: [flashOccurrence.id]},
      },
    ]);
    expect(flashPlan.applicable).toBe(true);
    const flashApplied = await applyJpeg(COMPREHENSIVE, flashPlan);
    const flashAfter = inspectOrThrow(flashApplied.output, 'flash struct');
    expect(
      fieldOccurrences(flashAfter, 'exposure.flash').find(
        (candidate) => candidate.id === flashOccurrence.id
      )?.value
    ).toEqual(SAMPLE_VALUES['exposure.flash']);
  });

  test('adds gps.dateTime to a new or existing standard XMP packet', async () => {
    const plainPlan = await planJpeg(PLAIN, [
      {op: 'set', field: 'gps.dateTime', value: GPS_DATE_TIME_SAMPLE},
    ]);
    expect(plainPlan.applicable).toBe(true);
    expect(plainPlan.operations[0]).toMatchObject({
      outcome: 'add',
      scope: 'jpeg:app1:xmp:1',
    });
    const plainApplied = await applyJpeg(PLAIN, plainPlan);
    const plainAfter = inspectOrThrow(plainApplied.output, 'xmp add');
    expect(fieldOccurrences(plainAfter, 'gps.dateTime')).toHaveLength(1);
    expect(
      fieldOccurrences(plainAfter, 'gps.dateTime')[0]?.value
    ).toMatchObject(GPS_DATE_TIME_SAMPLE);
    const plainMarkers = parseJpeg(plainApplied.output);
    if (!plainMarkers.ok) {
      throw new Error(plainMarkers.error.message);
    }
    expect(
      plainMarkers.value.markers.filter(
        (marker) => marker.marker === JPEG_MARKER_APP1
      )
    ).toHaveLength(1);
    expect(
      plainMarkers.value.markers.some(
        (marker) => marker.marker === JPEG_MARKER_APP13
      )
    ).toBe(false);
    const progressiveBefore = inspectOrThrow(PROGRESSIVE, 'progressive');
    expect(fieldOccurrences(progressiveBefore, 'gps.dateTime')).toEqual([]);
    const progressivePlan = await planJpeg(PROGRESSIVE, [
      {op: 'set', field: 'gps.dateTime', value: GPS_DATE_TIME_SAMPLE},
    ]);
    expect(progressivePlan.operations[0]).toMatchObject({outcome: 'add'});
    const progressiveApplied = await applyJpeg(PROGRESSIVE, progressivePlan);
    const progressiveAfter = inspectOrThrow(
      progressiveApplied.output,
      'existing xmp add'
    );
    expect(fieldOccurrences(progressiveAfter, 'gps.dateTime')).toHaveLength(1);
    const xmpMarkers = appMarkers(
      progressiveApplied.output,
      JPEG_MARKER_APP1,
      'h'
    );
    expect(xmpMarkers).toHaveLength(1);
  });

  test('keeps absent fields in their registry default EXIF home', async () => {
    const plan = await planJpeg(PLAIN, [
      {op: 'set', field: 'camera.make', value: 'Only EXIF'},
      {op: 'set', field: 'description', value: 'Only EXIF text'},
      {op: 'set', field: 'author', value: ['Only EXIF author']},
      {op: 'set', field: 'comment', value: 'Only EXIF comment'},
    ]);
    expect(plan.applicable).toBe(true);
    const applied = await applyJpeg(PLAIN, plan);
    const parsed = parseJpeg(applied.output);
    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }
    expect(
      parsed.value.markers.filter((marker) => marker.marker === JPEG_MARKER_COM)
    ).toEqual([]);
    expect(
      parsed.value.markers.some((marker) => marker.marker === JPEG_MARKER_APP13)
    ).toBe(false);
    expect(
      parsed.value.markers.filter(
        (marker) => marker.marker === JPEG_MARKER_APP1
      )
    ).toHaveLength(1);
  });

  test('adds an absent EXIF field to a new EXIF carrier beside existing XMP and IPTC', async () => {
    const beforeParsed = parseJpeg(PROGRESSIVE);
    if (!beforeParsed.ok) {
      throw new Error(beforeParsed.error.message);
    }
    const beforeXmp = beforeParsed.value.markers
      .filter(
        (marker) =>
          marker.marker === JPEG_MARKER_APP1 &&
          new TextDecoder().decode(marker.payload.subarray(0, 29)) ===
            'http://ns.adobe.com/xap/1.0/\u0000'
      )
      .map((marker) => marker.payload.slice());
    const beforeApp13 = beforeParsed.value.markers
      .filter((marker) => marker.marker === JPEG_MARKER_APP13)
      .map((marker) => marker.payload.slice());
    const plan = await planJpeg(PROGRESSIVE, [
      {op: 'set', field: 'lens.model', value: 'Added Lens Model'},
    ]);
    expect(plan.applicable).toBe(true);
    expect(plan.operations[0]).toMatchObject({
      outcome: 'add',
      scope: 'jpeg:app1:exif:1/exif',
    });
    const applied = await applyJpeg(PROGRESSIVE, plan);
    const afterParsed = parseJpeg(applied.output);
    if (!afterParsed.ok) {
      throw new Error(afterParsed.error.message);
    }
    const afterXmp = afterParsed.value.markers
      .filter(
        (marker) =>
          marker.marker === JPEG_MARKER_APP1 &&
          new TextDecoder().decode(marker.payload.subarray(0, 29)) ===
            'http://ns.adobe.com/xap/1.0/\u0000'
      )
      .map((marker) => marker.payload);
    expect(afterXmp).toHaveLength(beforeXmp.length);
    for (let index = 0; index < beforeXmp.length; index += 1) {
      expect(bytesEqual(afterXmp[index]!, beforeXmp[index]!)).toBe(true);
    }
    const afterApp13 = afterParsed.value.markers
      .filter((marker) => marker.marker === JPEG_MARKER_APP13)
      .map((marker) => marker.payload);
    expect(afterApp13).toHaveLength(beforeApp13.length);
    for (let index = 0; index < beforeApp13.length; index += 1) {
      expect(bytesEqual(afterApp13[index]!, beforeApp13[index]!)).toBe(true);
    }
    expect(
      afterParsed.value.markers.filter(
        (marker) =>
          marker.marker === JPEG_MARKER_APP1 &&
          new TextDecoder().decode(marker.payload.subarray(0, 6)) ===
            'Exif\u0000\u0000'
      )
    ).toHaveLength(1);
    const after = inspectOrThrow(applied.output, 'new EXIF carrier');
    expect(
      fieldOccurrences(after, 'lens.model').some(
        (occurrence) =>
          occurrence.scope.startsWith('jpeg:app1:exif:1/') &&
          occurrence.value?.kind === 'text' &&
          occurrence.value.text === 'Added Lens Model'
      )
    ).toBe(true);
  });

  test('preserves untouched XMP packet bytes and attribute-form properties', async () => {
    const packet = encoder.encode(
      [
        '<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>',
        '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
        '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
        '<rdf:Description rdf:about="" xmlns:tiff="http://ns.adobe.com/tiff/1.0/" xmlns:custom="http://example.com/custom/" tiff:Make="Attribute Camera" custom:Keep="keep-value">',
        '<!-- keep comment -->',
        '<custom:Unknown>keep unknown</custom:Unknown>',
        '</rdf:Description>',
        '</rdf:RDF>',
        '</x:xmpmeta>',
        '<?xpacket end="w"?>',
      ].join('')
    );
    const input = jpegWithSegments(PLAIN, [
      {marker: JPEG_MARKER_APP1, payload: xmpStandardPayload(packet)},
    ]);
    const before = inspectOrThrow(input, 'attribute-form XMP');
    const occurrence = fieldOccurrences(before, 'camera.make')[0]!;
    expect(occurrence.value).toEqual({
      kind: 'text',
      text: 'Attribute Camera',
    });
    const plan = await planJpeg(input, [
      {
        op: 'set',
        field: 'camera.make',
        value: 'Attribute Updated',
        targets: {mode: 'only', occurrences: [occurrence.id]},
      },
    ]);
    expect(plan.applicable).toBe(true);
    const applied = await applyJpeg(input, plan);
    const after = inspectOrThrow(applied.output, 'attribute-form updated');
    expect(fieldOccurrences(after, 'camera.make')[0]?.value).toEqual({
      kind: 'text',
      text: 'Attribute Updated',
    });
    const marker = appMarkers(applied.output, JPEG_MARKER_APP1, 'h')[0]!;
    const updatedPacket = new TextDecoder().decode(marker.payload.subarray(29));
    expect(updatedPacket).toContain('tiff:Make="Attribute Updated"');
    expect(updatedPacket).toContain('custom:Keep="keep-value"');
    expect(updatedPacket).toContain('<!-- keep comment -->');
    expect(updatedPacket).toContain(
      '<custom:Unknown>keep unknown</custom:Unknown>'
    );
    expect(updatedPacket).not.toContain('Attribute Camera');
    const remove = await planJpeg(input, [
      {
        op: 'delete',
        field: 'camera.make',
        targets: {mode: 'only', occurrences: [occurrence.id]},
      },
    ]);
    expect(remove.applicable).toBe(true);
    const removed = await applyJpeg(input, remove);
    const removedMarker = appMarkers(removed.output, JPEG_MARKER_APP1, 'h')[0]!;
    const removedPacket = new TextDecoder().decode(
      removedMarker.payload.subarray(29)
    );
    expect(removedPacket).not.toContain('tiff:Make');
    expect(removedPacket).toContain('custom:Keep="keep-value"');
    expect(removedPacket).toContain('<!-- keep comment -->');
  });
});

describe('XMP size boundaries and extended chunks', () => {
  test('accepts a 65502-byte standard packet and rejects 65503', async () => {
    const packet = buildXmpPacket([
      {
        prefix: 'tiff',
        namespaceUri: 'http://ns.adobe.com/tiff/1.0/',
        localName: 'Make',
        kind: 'simple',
        text: 'Seed',
      },
    ]);
    if (!packet.ok) {
      throw new Error(packet.error.message);
    }
    const input = jpegWithSegments(PLAIN, [
      {marker: JPEG_MARKER_APP1, payload: xmpStandardPayload(packet.value)},
    ]);
    const before = inspectOrThrow(input, 'standard XMP boundary');
    const occurrence = fieldOccurrences(before, 'camera.make')[0]!;
    const lengthAtLimit = 65_502 - (packet.value.byteLength - 'Seed'.length);
    const okPlan = await planJpeg(input, [
      {
        op: 'set',
        field: 'camera.make',
        value: 'A'.repeat(lengthAtLimit),
        targets: {mode: 'only', occurrences: [occurrence.id]},
      },
    ]);
    expect(okPlan.applicable).toBe(true);
    const applied = await applyJpeg(input, okPlan);
    const parsed = parseJpeg(applied.output);
    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }
    const marker = parsed.value.markers.find(
      (candidate) =>
        candidate.marker === JPEG_MARKER_APP1 &&
        candidate.hasLength &&
        new TextDecoder().decode(candidate.payload.subarray(0, 29)) ===
          'http://ns.adobe.com/xap/1.0/\u0000'
    )!;
    expect(marker.payload.byteLength - 29).toBe(65_502);
    const tooBig = await planJpeg(input, [
      {
        op: 'set',
        field: 'camera.make',
        value: 'A'.repeat(lengthAtLimit + 1),
        targets: {mode: 'only', occurrences: [occurrence.id]},
      },
    ]);
    expect(tooBig.applicable).toBe(false);
    expect(tooBig.blockers.map((blocker) => blocker.code)).toContain(
      'METADATA_TOO_LARGE'
    );
  });

  test('rewrites extended chunks at the 65458/65459 boundary with the rebuilt GUID reference', async () => {
    const extended = buildXmpPacket([
      {
        prefix: 'tiff',
        namespaceUri: 'http://ns.adobe.com/tiff/1.0/',
        localName: 'Make',
        kind: 'simple',
        text: 'Seed',
      },
    ]);
    if (!extended.ok) {
      throw new Error(extended.error.message);
    }
    const initialGuid = md5HexUpper(extended.value);
    const standard = buildXmpPacket([
      {
        prefix: 'tiff',
        namespaceUri: 'http://ns.adobe.com/tiff/1.0/',
        localName: 'Model',
        kind: 'simple',
        text: 'Main Packet',
      },
      {
        prefix: 'xmpNote',
        namespaceUri: 'http://ns.adobe.com/xmp/note/',
        localName: 'HasExtendedXMP',
        kind: 'simple',
        text: initialGuid,
      },
    ]);
    if (!standard.ok) {
      throw new Error(standard.error.message);
    }
    const chunks = splitExtendedXmp(initialGuid, extended.value, 65_458);
    if (!chunks.ok) {
      throw new Error(chunks.error.message);
    }
    const payloads = chunks.value.map((chunk) =>
      extendedPayload(chunk.guid, chunk.totalLength, chunk.offset, chunk.data)
    );
    const input = jpegWithSegments(PLAIN, [
      {marker: JPEG_MARKER_APP1, payload: xmpStandardPayload(standard.value)},
      ...payloads.map((payload) => ({
        marker: JPEG_MARKER_APP1,
        payload,
      })),
    ]);
    const before = inspectOrThrow(input, 'extended boundary');
    const occurrence = fieldOccurrences(before, 'camera.make').find(
      (candidate) => candidate.scope.includes('xmp-extended')
    )!;
    const lengthAtLimit = 65_458 - (extended.value.byteLength - 'Seed'.length);
    for (const [targetLength, expectedChunks] of [
      [65_458, 1],
      [65_459, 2],
    ] as const) {
      const valueLength = lengthAtLimit + (targetLength - 65_458);
      const plan = await planJpeg(input, [
        {
          op: 'set',
          field: 'camera.make',
          value: 'B'.repeat(valueLength),
          targets: {mode: 'only', occurrences: [occurrence.id]},
        },
      ]);
      expect(plan.applicable, `${targetLength}`).toBe(true);
      const applied = await applyJpeg(input, plan);
      const after = inspectOrThrow(applied.output, `${targetLength}`);
      const edited = fieldOccurrences(after, 'camera.make').find(
        (candidate) => candidate.id === occurrence.id
      )!;
      expect(
        edited.value?.kind === 'text' ? edited.value.text.length : -1
      ).toBe(valueLength);
      const parsed = parseJpeg(applied.output);
      if (!parsed.ok) {
        throw new Error(parsed.error.message);
      }
      const standardPayloads = parsed.value.markers.filter(
        (marker) =>
          marker.marker === JPEG_MARKER_APP1 &&
          marker.hasLength &&
          new TextDecoder().decode(marker.payload.subarray(0, 29)) ===
            'http://ns.adobe.com/xap/1.0/\u0000'
      );
      expect(standardPayloads).toHaveLength(1);
      const extendedMarkers = parsed.value.markers.filter(
        (marker) =>
          marker.marker === JPEG_MARKER_APP1 &&
          marker.hasLength &&
          new TextDecoder().decode(marker.payload.subarray(0, 35)) ===
            'http://ns.adobe.com/xmp/extension/\u0000'
      );
      expect(extendedMarkers).toHaveLength(expectedChunks);
      const headers = extendedMarkers.map((marker) => {
        const payload = marker.payload;
        const guidBytes = payload.subarray(35, 67);
        const view = new DataView(payload.buffer, payload.byteOffset + 67, 8);
        return {
          guid: new TextDecoder().decode(guidBytes),
          total: view.getUint32(0, false),
          offset: view.getUint32(4, false),
          dataLength: payload.byteLength - 75,
          data: payload.subarray(75),
        };
      });
      const assembled = concat(
        headers
          .slice()
          .sort((left, right) => left.offset - right.offset)
          .map((header) => header.data)
      );
      const newGuid = md5HexUpper(assembled);
      expect(newGuid).not.toBe(initialGuid);
      for (const header of headers) {
        expect(header.guid).toBe(newGuid);
        expect(header.total).toBe(targetLength);
      }
      expect(headers.map((header) => header.offset)).toEqual(
        expectedChunks === 1 ? [0] : [0, 65_458]
      );
      expect(headers.map((header) => header.dataLength)).toEqual(
        expectedChunks === 1 ? [65_458] : [65_458, 1]
      );
      const standardText = new TextDecoder().decode(
        standardPayloads[0]!.payload.subarray(29)
      );
      expect(standardText).toContain(newGuid);
      expect(standardText).not.toContain(initialGuid);
      expect(standardText).toContain('<tiff:Model>Main Packet</tiff:Model>');
    }
  });

  test('applies a standard packet edit and its rebuilt extended GUID reference together', async () => {
    const extended = buildXmpPacket([
      {
        prefix: 'tiff',
        namespaceUri: 'http://ns.adobe.com/tiff/1.0/',
        localName: 'Make',
        kind: 'simple',
        text: 'Extended Make',
      },
    ]);
    if (!extended.ok) {
      throw new Error(extended.error.message);
    }
    const initialGuid = md5HexUpper(extended.value);
    const standard = buildXmpPacket([
      {
        prefix: 'tiff',
        namespaceUri: 'http://ns.adobe.com/tiff/1.0/',
        localName: 'Model',
        kind: 'simple',
        text: 'Main Packet',
      },
      {
        prefix: 'xmpNote',
        namespaceUri: 'http://ns.adobe.com/xmp/note/',
        localName: 'HasExtendedXMP',
        kind: 'simple',
        text: initialGuid,
      },
    ]);
    if (!standard.ok) {
      throw new Error(standard.error.message);
    }
    const chunks = splitExtendedXmp(initialGuid, extended.value, 65_458);
    if (!chunks.ok) {
      throw new Error(chunks.error.message);
    }
    const input = jpegWithSegments(PLAIN, [
      {marker: JPEG_MARKER_APP1, payload: xmpStandardPayload(standard.value)},
      ...chunks.value.map((chunk) => ({
        marker: JPEG_MARKER_APP1,
        payload: extendedPayload(
          chunk.guid,
          chunk.totalLength,
          chunk.offset,
          chunk.data
        ),
      })),
    ]);
    const before = inspectOrThrow(input, 'extended and standard edits');
    const make = fieldOccurrences(before, 'camera.make').find((candidate) =>
      candidate.scope.includes('xmp-extended')
    )!;
    const model = fieldOccurrences(before, 'camera.model').find((candidate) =>
      candidate.scope.includes('jpeg:app1:xmp:1')
    )!;
    const plan = await planJpeg(input, [
      {
        op: 'set',
        field: 'camera.make',
        value: 'Edited Extended Make',
        targets: {mode: 'only', occurrences: [make.id]},
      },
      {
        op: 'set',
        field: 'camera.model',
        value: 'Edited Main Model',
        targets: {mode: 'only', occurrences: [model.id]},
      },
    ]);
    expect(plan.applicable).toBe(true);
    expect(plan.operations.map((operation) => operation.outcome)).toEqual([
      'replace',
      'replace',
    ]);
    const applied = await applyJpeg(input, plan);
    const after = inspectOrThrow(
      applied.output,
      'extended and standard applied'
    );
    expect(
      fieldOccurrences(after, 'camera.make').find(
        (candidate) => candidate.id === make.id
      )?.value
    ).toEqual({kind: 'text', text: 'Edited Extended Make'});
    expect(
      fieldOccurrences(after, 'camera.model').find(
        (candidate) => candidate.id === model.id
      )?.value
    ).toEqual({kind: 'text', text: 'Edited Main Model'});
    const parsed = parseJpeg(applied.output);
    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }
    const standardPayload = parsed.value.markers.find(
      (marker) =>
        marker.marker === JPEG_MARKER_APP1 &&
        marker.hasLength &&
        new TextDecoder().decode(marker.payload.subarray(0, 29)) ===
          'http://ns.adobe.com/xap/1.0/\u0000'
    )!.payload;
    const extendedMarkers = parsed.value.markers.filter(
      (marker) =>
        marker.marker === JPEG_MARKER_APP1 &&
        marker.hasLength &&
        new TextDecoder().decode(marker.payload.subarray(0, 35)) ===
          'http://ns.adobe.com/xmp/extension/\u0000'
    );
    const assembled = concat(
      extendedMarkers.map((marker) => marker.payload.subarray(75))
    );
    const newGuid = md5HexUpper(assembled);
    const standardText = new TextDecoder().decode(standardPayload.subarray(29));
    expect(standardText).toContain(newGuid);
    expect(standardText).toContain(
      '<tiff:Model>Edited Main Model</tiff:Model>'
    );
  });
});

describe('IPTC, Photoshop APP13, and COM boundaries', () => {
  test('computes standard MD5 for the IPTC digest', () => {
    const long = Uint8Array.from({length: 256}, (_, index) => index);
    for (const bytes of [
      new Uint8Array(0),
      encoder.encode('abc'),
      encoder.encode('The quick brown fox jumps over the lazy dog'),
      long,
    ]) {
      const expected = new Uint8Array(createHash('md5').update(bytes).digest());
      expect(md5(bytes)).toEqual(expected);
    }
  });

  test('recomputes the IPTC digest, adds a UTF-8 declaration, and preserves resources', async () => {
    const inspection = inspectOrThrow(COMPREHENSIVE, 'comprehensive IPTC');
    const occurrence = fieldOccurrences(inspection, 'description').find(
      (candidate) => candidate.scope.includes('/iptc/')
    )!;
    const beforeResources = photoshopResources(COMPREHENSIVE);
    const customBefore = beforeResources.find(
      (resource) => resource.id === 0x12_34
    )!.data;
    const plan = await planJpeg(COMPREHENSIVE, [
      {
        op: 'set',
        field: 'description',
        value: 'Café 日本 caption',
        targets: {mode: 'only', occurrences: [occurrence.id]},
      },
    ]);
    expect(plan.applicable).toBe(true);
    const applied = await applyJpeg(COMPREHENSIVE, plan);
    const afterInspection = inspectOrThrow(applied.output, 'iptc utf8');
    const updated = fieldOccurrences(afterInspection, 'description').find(
      (candidate) => candidate.id === occurrence.id
    );
    expect(updated?.value).toEqual({kind: 'text', text: 'Café 日本 caption'});
    const resources = photoshopResources(applied.output);
    expect(resources.map((resource) => resource.id)).toEqual(
      beforeResources.map((resource) => resource.id)
    );
    expect(resources.find((resource) => resource.id === 0x12_34)?.data).toEqual(
      customBefore
    );
    const iptc = resources.find(
      (resource) => resource.id === IPTC_IIM_RESOURCE_ID
    )!;
    const datasets = parseIptcIim(iptc.data);
    if (!datasets.ok) {
      throw new Error(datasets.error.message);
    }
    const declaration = datasets.value.find(
      (dataset) => dataset.record === 1 && dataset.dataset === 90
    );
    expect(declaration?.data).toEqual(Uint8Array.of(0x1b, 0x25, 0x47));
    const caption = datasets.value.find(
      (dataset) => dataset.record === 2 && dataset.dataset === 120
    )!;
    const decoded = decodeIptcText(datasets.value, caption.data);
    expect(decoded.ok && decoded.value.text).toBe('Café 日本 caption');
    const digest = resources.find((resource) => resource.id === 0x04_25)!;
    expect(digest.data).toEqual(md5(iptc.data));
  });

  test('adds a charset declaration only when written bytes need UTF-8', async () => {
    const ascii = serializeIptcIim([
      {record: 2, dataset: 120, data: encoder.encode('ASCII caption')},
    ]);
    if (!ascii.ok) {
      throw new Error(ascii.error.message);
    }
    const input = jpegWithSegments(PLAIN, [
      {
        marker: JPEG_MARKER_APP13,
        payload: photoshopPayload([
          {id: IPTC_IIM_RESOURCE_ID, name: '', data: ascii.value},
        ]),
      },
    ]);
    const before = inspectOrThrow(input, 'ascii IPTC');
    const occurrence = fieldOccurrences(before, 'description').find(
      (candidate) => candidate.scope.includes('/iptc/')
    )!;
    const asciiPlan = await planJpeg(input, [
      {
        op: 'set',
        field: 'description',
        value: 'Plain ASCII replacement',
        targets: {mode: 'only', occurrences: [occurrence.id]},
      },
    ]);
    expect(asciiPlan.applicable).toBe(true);
    const asciiApplied = await applyJpeg(input, asciiPlan);
    const asciiResources = photoshopResources(asciiApplied.output);
    const asciiIptc = asciiResources.find(
      (resource) => resource.id === IPTC_IIM_RESOURCE_ID
    )!;
    const asciiDatasets = parseIptcIim(asciiIptc.data);
    if (!asciiDatasets.ok) {
      throw new Error(asciiDatasets.error.message);
    }
    expect(
      asciiDatasets.value.some(
        (dataset) => dataset.record === 1 && dataset.dataset === 90
      )
    ).toBe(false);
    const utf8Plan = await planJpeg(input, [
      {
        op: 'set',
        field: 'description',
        value: 'Café caption',
        targets: {mode: 'only', occurrences: [occurrence.id]},
      },
    ]);
    expect(utf8Plan.applicable).toBe(true);
    const utf8Applied = await applyJpeg(input, utf8Plan);
    const utf8Resources = photoshopResources(utf8Applied.output);
    const utf8Iptc = utf8Resources.find(
      (resource) => resource.id === IPTC_IIM_RESOURCE_ID
    )!;
    const utf8Datasets = parseIptcIim(utf8Iptc.data);
    if (!utf8Datasets.ok) {
      throw new Error(utf8Datasets.error.message);
    }
    expect(
      utf8Datasets.value.find(
        (dataset) => dataset.record === 1 && dataset.dataset === 90
      )?.data
    ).toEqual(Uint8Array.of(0x1b, 0x25, 0x47));
    const declarationIndex = utf8Datasets.value.findIndex(
      (dataset) => dataset.record === 1 && dataset.dataset === 90
    );
    const captionIndex = utf8Datasets.value.findIndex(
      (dataset) => dataset.record === 2 && dataset.dataset === 120
    );
    expect(declarationIndex).toBeGreaterThanOrEqual(0);
    expect(declarationIndex).toBeLessThan(captionIndex);
    const after = inspectOrThrow(utf8Applied.output, 'utf8 IPTC');
    expect(
      fieldOccurrences(after, 'description').find(
        (candidate) => candidate.id === occurrence.id
      )?.value
    ).toEqual({kind: 'text', text: 'Café caption'});
  });

  test('moves an existing UTF-8 declaration before record 2 text', async () => {
    const iptc = serializeIptcIim([
      {record: 2, dataset: 120, data: encoder.encode('Café caption')},
      {record: 1, dataset: 90, data: Uint8Array.of(0x1b, 0x25, 0x47)},
    ]);
    if (!iptc.ok) {
      throw new Error(iptc.error.message);
    }
    const input = jpegWithSegments(PLAIN, [
      {
        marker: JPEG_MARKER_APP13,
        payload: photoshopPayload([
          {id: IPTC_IIM_RESOURCE_ID, name: '', data: iptc.value},
        ]),
      },
    ]);
    const before = inspectOrThrow(input, 'misordered UTF-8 declaration');
    const occurrence = fieldOccurrences(before, 'description').find(
      (candidate) => candidate.scope.includes('/iptc/')
    )!;
    expect(occurrence.value).toEqual({kind: 'text', text: 'Café caption'});
    const plan = await planJpeg(input, [
      {
        op: 'set',
        field: 'description',
        value: 'Plain replacement',
        targets: {mode: 'only', occurrences: [occurrence.id]},
      },
    ]);
    expect(plan.applicable).toBe(true);
    const applied = await applyJpeg(input, plan);
    const resources = photoshopResources(applied.output);
    const updated = resources.find(
      (resource) => resource.id === IPTC_IIM_RESOURCE_ID
    )!;
    const datasets = parseIptcIim(updated.data);
    if (!datasets.ok) {
      throw new Error(datasets.error.message);
    }
    expect(
      datasets.value.filter(
        (dataset) => dataset.record === 1 && dataset.dataset === 90
      )
    ).toHaveLength(1);
    const declarationIndex = datasets.value.findIndex(
      (dataset) => dataset.record === 1 && dataset.dataset === 90
    );
    const captionIndex = datasets.value.findIndex(
      (dataset) => dataset.record === 2 && dataset.dataset === 120
    );
    expect(declarationIndex).toBeGreaterThanOrEqual(0);
    expect(declarationIndex).toBeLessThan(captionIndex);
  });

  test('blocks IPTC text writes under an unsupported charset but allows deletion', async () => {
    const iptc = serializeIptcIim([
      {
        record: 1,
        dataset: 90,
        data: Uint8Array.of(0x1b, 0x2d, 0x41),
      },
      {record: 2, dataset: 120, data: encoder.encode('Caption')},
    ]);
    if (!iptc.ok) {
      throw new Error(iptc.error.message);
    }
    const input = jpegWithSegments(PLAIN, [
      {
        marker: JPEG_MARKER_APP13,
        payload: photoshopPayload([
          {id: IPTC_IIM_RESOURCE_ID, name: '', data: iptc.value},
        ]),
      },
    ]);
    const before = inspectOrThrow(input, 'unsupported IPTC charset');
    const occurrence = fieldOccurrences(before, 'description').find(
      (candidate) => candidate.scope.includes('/iptc/')
    )!;
    const blocked = await planJpeg(input, [
      {
        op: 'set',
        field: 'description',
        value: 'Café',
        targets: {mode: 'only', occurrences: [occurrence.id]},
      },
    ]);
    expect(blocked.applicable).toBe(false);
    expect(blocked.blockers.map((blocker) => blocker.code)).toContain(
      'TEXT_ENCODING_INVALID'
    );
    const remove = await planJpeg(input, [
      {
        op: 'delete',
        field: 'description',
        targets: {mode: 'only', occurrences: [occurrence.id]},
      },
    ]);
    expect(remove.applicable).toBe(true);
    const applied = await applyJpeg(input, remove);
    const after = inspectOrThrow(applied.output, 'unsupported charset delete');
    expect(fieldOccurrences(after, 'description')).toEqual([]);
  });

  test('rejects IPTC dates with fractional seconds as unrepresentable', async () => {
    const inspection = inspectOrThrow(COMPREHENSIVE, 'iptc date failure');
    const occurrence = fieldOccurrences(inspection, 'date.created').find(
      (candidate) => candidate.scope.includes('/iptc/')
    )!;
    const plan = await planJpeg(COMPREHENSIVE, [
      {
        op: 'set',
        field: 'date.created',
        value: SAMPLE_VALUES['date.created']!,
        targets: {mode: 'only', occurrences: [occurrence.id]},
      },
    ]);
    expect(plan.applicable).toBe(false);
    expect(plan.blockers.map((blocker) => blocker.code)).toContain(
      'VALUE_NOT_REPRESENTABLE'
    );
  });

  test('edits and deletes repeated COM occurrences and rejects non-ASCII or lang text', async () => {
    const inspection = inspectOrThrow(COMPREHENSIVE, 'repeated COM');
    const coms = fieldOccurrences(inspection, 'comment').filter((occurrence) =>
      occurrence.scope.startsWith('jpeg:com:')
    );
    expect(coms).toHaveLength(3);
    const first = coms[0]!;
    const remove = await planJpeg(COMPREHENSIVE, [
      {
        op: 'delete',
        field: 'comment',
        targets: {mode: 'only', occurrences: [first.id]},
      },
    ]);
    expect(remove.applicable).toBe(true);
    expect(remove.effects).toMatchObject([
      {
        code: 'COPY_REMAINS',
        requiresAcknowledgement: true,
        targets: coms.slice(1).map((occurrence) => occurrence.id),
      },
    ]);
    const applied = await applyJpeg(COMPREHENSIVE, remove);
    const after = inspectOrThrow(applied.output, 'COM delete');
    const remaining = fieldOccurrences(after, 'comment');
    expect(remaining).toHaveLength(2);
    expect(remaining[0]?.value).toEqual({
      kind: 'text',
      text: 'COM two',
    });
    expect(remaining[1]?.state).toBe('invalid');
    const missingAck = await applyPlanWithAdapter(
      COMPREHENSIVE,
      remove,
      undefined,
      JPEG_ADAPTER
    );
    expect(missingAck).toMatchObject({
      ok: false,
      error: {code: 'ACKNOWLEDGEMENT_REQUIRED'},
    });
    const setAll = await planJpeg(COMPREHENSIVE, [
      {op: 'set', field: 'comment', value: 'ASCII COM replacement'},
    ]);
    expect(setAll.applicable).toBe(true);
    const setAllApplied = await applyJpeg(COMPREHENSIVE, setAll);
    const setAllAfter = inspectOrThrow(setAllApplied.output, 'COM set all');
    expect(
      fieldOccurrences(setAllAfter, 'comment').every(
        (occurrence) =>
          occurrence.value?.kind === 'text' &&
          occurrence.value.text === 'ASCII COM replacement'
      )
    ).toBe(true);
    const nonAscii = await planJpeg(COMPREHENSIVE, [
      {
        op: 'set',
        field: 'comment',
        value: 'Café COM',
        targets: {mode: 'only', occurrences: [first.id]},
      },
    ]);
    expect(nonAscii.applicable).toBe(false);
    expect(nonAscii.blockers.map((blocker) => blocker.code)).toContain(
      'VALUE_NOT_REPRESENTABLE'
    );
    const langText = await planJpeg(COMPREHENSIVE, [
      {
        op: 'set',
        field: 'comment',
        value: {kind: 'text', text: 'COM text', lang: 'en'},
        targets: {mode: 'only', occurrences: [first.id]},
      },
    ]);
    expect(langText.applicable).toBe(false);
    const clearComs = await planJpeg(COMPREHENSIVE, [
      {op: 'delete', field: 'comment'},
    ]);
    expect(clearComs.applicable).toBe(true);
    const cleared = await applyJpeg(COMPREHENSIVE, clearComs);
    const parsed = parseJpeg(cleared.output);
    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }
    expect(
      parsed.value.markers.filter((marker) => marker.marker === JPEG_MARKER_COM)
    ).toEqual([]);
  });

  test('preserves every ICC chunk through unrelated metadata edits', async () => {
    const parsed = parseJpeg(CONFLICTING);
    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }
    const icc = parsed.value.markers.find(
      (marker) =>
        marker.marker === JPEG_MARKER_APP2 &&
        marker.hasLength &&
        new TextDecoder().decode(marker.payload.subarray(0, 12)) ===
          'ICC_PROFILE\u0000'
    )!;
    const profile = icc.payload.subarray(14);
    const midpoint = Math.floor(profile.length / 2);
    const chunkOne = concat([
      encoder.encode('ICC_PROFILE\0'),
      Uint8Array.of(1, 2),
      profile.subarray(0, midpoint),
    ]);
    const chunkTwo = concat([
      encoder.encode('ICC_PROFILE\0'),
      Uint8Array.of(2, 2),
      profile.subarray(midpoint),
    ]);
    const input = jpegWithSegments(PLAIN, [
      {marker: JPEG_MARKER_APP2, payload: chunkOne},
      {marker: JPEG_MARKER_APP2, payload: chunkTwo},
    ]);
    const before = inspectOrThrow(input, 'multi-chunk ICC');
    const plan = await planJpeg(input, [
      {op: 'set', field: 'camera.make', value: 'ICC Safe Edit'},
      {op: 'set', field: 'description', value: 'ICC Safe Description'},
    ]);
    expect(plan.applicable).toBe(true);
    const applied = await applyJpeg(input, plan);
    const beforeIcc = appMarkers(input, JPEG_MARKER_APP2).filter((marker) =>
      bytesEqual(
        marker.payload.subarray(0, 12),
        encoder.encode('ICC_PROFILE\0')
      )
    );
    const afterIcc = appMarkers(applied.output, JPEG_MARKER_APP2).filter(
      (marker) =>
        bytesEqual(
          marker.payload.subarray(0, 12),
          encoder.encode('ICC_PROFILE\0')
        )
    );
    expect(afterIcc).toHaveLength(2);
    for (let index = 0; index < 2; index += 1) {
      expect(
        bytesEqual(afterIcc[index]!.payload, beforeIcc[index]!.payload)
      ).toBe(true);
    }
    const after = inspectOrThrow(applied.output, 'multi-chunk ICC');
    expect(fieldOccurrences(after, 'camera.make')[0]?.value).toEqual({
      kind: 'text',
      text: 'ICC Safe Edit',
    });
    expect(
      before.diagnostics.some((diagnostic) => diagnostic.code === 'ICC_INVALID')
    ).toBe(false);
  });
});

describe('JPEG same-subject copies and previews', () => {
  test('edits an IFD1 thumbnail copy without touching the primary copy', async () => {
    const inspection = inspectOrThrow(CONFLICTING, 'conflicting thumbnail');
    const makes = fieldOccurrences(inspection, 'camera.make');
    const thumbnail = makes.find((occurrence) =>
      occurrence.scope.includes('/preview/ifd1/')
    )!;
    const primary = makes.find(
      (occurrence) => occurrence.scope === 'jpeg:app1:exif:1/ifd0'
    )!;
    const thumbnailBefore = inspection.resources.find((resource) =>
      resource.id.endsWith('/preview/ifd1')
    )!.preview!;
    const plan = await planJpeg(CONFLICTING, [
      {
        op: 'set',
        field: 'camera.make',
        value: 'Thumbnail Edited',
        targets: {mode: 'only', occurrences: [thumbnail.id]},
      },
    ]);
    expect(plan.applicable).toBe(true);
    const applied = await applyJpeg(CONFLICTING, plan);
    const after = inspectOrThrow(applied.output, 'thumbnail edit');
    expect(
      fieldOccurrences(after, 'camera.make').find(
        (candidate) => candidate.id === thumbnail.id
      )?.value
    ).toEqual({kind: 'text', text: 'Thumbnail Edited'});
    expect(
      fieldOccurrences(after, 'camera.make').find(
        (candidate) => candidate.id === primary.id
      )?.value
    ).toEqual(primary.value);
    expect(
      indexOfSequence(applied.output, encoder.encode('Conflict Thumb Cam'))
    ).toBe(-1);
    const thumbnailAfter = after.resources.find((resource) =>
      resource.id.endsWith('/preview/ifd1')
    )!.preview!;
    const beforeParsed = parseJpeg(thumbnailBefore);
    const afterParsed = parseJpeg(thumbnailAfter);
    if (!beforeParsed.ok || !afterParsed.ok) {
      throw new Error('Thumbnail JPEG did not parse.');
    }
    expect(afterParsed.value.scans.length).toBe(
      beforeParsed.value.scans.length
    );
    for (let index = 0; index < beforeParsed.value.scans.length; index += 1) {
      const beforeScan = beforeParsed.value.scans[index]!;
      const afterScan = afterParsed.value.scans[index]!;
      expect(
        bytesEqual(
          thumbnailBefore.subarray(beforeScan.start, beforeScan.end),
          thumbnailAfter.subarray(afterScan.start, afterScan.end)
        )
      ).toBe(true);
    }
    const structuralCodes = new Set([0xc0, 0xc2, 0xc4, 0xda, 0xdb, 0xdd]);
    const beforeTables = beforeParsed.value.markers
      .filter(
        (marker) => structuralCodes.has(marker.marker) && marker.hasLength
      )
      .map((marker) => marker.payload.slice());
    const afterTables = afterParsed.value.markers
      .filter(
        (marker) => structuralCodes.has(marker.marker) && marker.hasLength
      )
      .map((marker) => marker.payload.slice());
    expect(afterTables).toHaveLength(beforeTables.length);
    for (let index = 0; index < beforeTables.length; index += 1) {
      expect(bytesEqual(beforeTables[index]!, afterTables[index]!)).toBe(true);
    }
  });

  test('edits and deletes IFD1-direct resolution copies without touching IFD0 or the preview JPEG', async () => {
    const inspection = inspectOrThrow(CONFLICTING, 'IFD1 direct copy');
    const resolutions = fieldOccurrences(inspection, 'technical.xResolution');
    const ifd1 = resolutions.find(
      (occurrence) => occurrence.scope === 'jpeg:app1:exif:1/ifd1'
    )!;
    const ifd0 = resolutions.find(
      (occurrence) => occurrence.scope === 'jpeg:app1:exif:1/ifd0'
    )!;
    const preview = resolutions.find((occurrence) =>
      occurrence.scope.includes('/preview/ifd1/')
    )!;
    const plan = await planJpeg(CONFLICTING, [
      {
        op: 'set',
        field: 'technical.xResolution',
        value: 144,
        targets: {mode: 'only', occurrences: [ifd1.id]},
      },
    ]);
    expect(plan.applicable).toBe(true);
    const applied = await applyJpeg(CONFLICTING, plan);
    const after = inspectOrThrow(applied.output, 'IFD1 resolution set');
    expect(
      fieldOccurrences(after, 'technical.xResolution').find(
        (candidate) => candidate.id === ifd1.id
      )?.value
    ).toMatchObject({kind: 'measure', value: 144, unit: 'px/in'});
    expect(
      fieldOccurrences(after, 'technical.xResolution').find(
        (candidate) => candidate.id === ifd0.id
      )?.value
    ).toEqual(ifd0.value);
    expect(
      fieldOccurrences(after, 'technical.xResolution').find(
        (candidate) => candidate.id === preview.id
      )?.value
    ).toEqual(preview.value);
    assertOtherFieldsUnchanged(inspection, after, 'technical.xResolution');
    const remove = await planJpeg(CONFLICTING, [
      {
        op: 'delete',
        field: 'technical.xResolution',
        targets: {mode: 'only', occurrences: [ifd1.id]},
      },
    ]);
    expect(remove.applicable).toBe(true);
    const removed = await applyJpeg(CONFLICTING, remove);
    const removedInspection = inspectOrThrow(
      removed.output,
      'IFD1 resolution removed'
    );
    expect(
      fieldOccurrences(removedInspection, 'technical.xResolution').find(
        (candidate) => candidate.scope === 'jpeg:app1:exif:1/ifd1'
      )
    ).toBeUndefined();
    expect(
      fieldOccurrences(removedInspection, 'technical.xResolution').some(
        (candidate) => candidate.scope === 'jpeg:app1:exif:1/ifd0'
      )
    ).toBe(true);
    expect(
      fieldOccurrences(removedInspection, 'technical.xResolution').some(
        (candidate) => candidate.scope.includes('/preview/ifd1/')
      )
    ).toBe(true);
  });

  test('deletes every same-subject copy across EXIF, XMP, IPTC, COM and preview metadata', async () => {
    const plan = await planJpeg(CONFLICTING, [
      {op: 'delete', field: 'description'},
      {op: 'delete', field: 'author'},
      {op: 'delete', field: 'copyright'},
      {op: 'delete', field: 'comment'},
    ]);
    expect(plan.applicable).toBe(true);
    expect(plan.effects).toEqual([]);
    const applied = await applyJpeg(CONFLICTING, plan);
    const after = inspectOrThrow(applied.output, 'all copies deleted');
    for (const field of ['description', 'author', 'copyright', 'comment']) {
      expect(fieldOccurrences(after, field), field).toEqual([]);
    }
    const staleTokens = [
      'EXIF description',
      'IPTC caption',
      'XMP description',
      'EXIF Author',
      'IPTC Author',
      'XMP Author',
      'EXIF copyright',
      'IPTC copyright',
      'XMP copyright',
      'EXIF comment',
      'Thumb comment',
      'XMP comment',
      'COM comment',
    ];
    for (const token of staleTokens) {
      expect(
        indexOfSequence(applied.output, encoder.encode(token)),
        token
      ).toBe(-1);
    }
  });

  test('edits every same-subject make copy including previews and preserves functional auxiliary bytes', async () => {
    const inspection = inspectOrThrow(COMPREHENSIVE, 'comprehensive copies');
    const makes = fieldOccurrences(inspection, 'camera.make');
    expect(makes).toHaveLength(6);
    const auxiliaryBefore = inspection.resources
      .filter((resource) => resource.kind === 'embedded-image')
      .map((resource) => ({
        id: resource.id,
        preview: resource.preview?.slice(),
      }));
    expect(auxiliaryBefore.length).toBeGreaterThan(0);
    const plan = await planJpeg(COMPREHENSIVE, [
      {op: 'set', field: 'camera.make', value: 'Every Copy Camera'},
    ]);
    expect(plan.applicable).toBe(true);
    expect(plan.operations).toHaveLength(6);
    const applied = await applyJpeg(COMPREHENSIVE, plan);
    const after = inspectOrThrow(applied.output, 'all copies edited');
    expect(
      fieldOccurrences(after, 'camera.make').every(
        (occurrence) =>
          occurrence.value?.kind === 'text' &&
          occurrence.value.text === 'Every Copy Camera'
      )
    ).toBe(true);
    for (const token of [
      'JFXX Cam',
      'MPF Preview Cam',
      'PS Thumb Cam',
      'PS EXIF Make',
      'PS XMP Make',
      'Extended XMP Make',
    ]) {
      expect(
        indexOfSequence(applied.output, encoder.encode(token)),
        token
      ).toBe(-1);
    }
    const auxiliaryAfter = after.resources
      .filter((resource) => resource.kind === 'embedded-image')
      .map((resource) => ({
        id: resource.id,
        preview: resource.preview?.slice(),
      }));
    expect(auxiliaryAfter.map((resource) => resource.id)).toEqual(
      auxiliaryBefore.map((resource) => resource.id)
    );
    for (let index = 0; index < auxiliaryBefore.length; index += 1) {
      expect(
        bytesEqual(
          auxiliaryBefore[index]!.preview!,
          auxiliaryAfter[index]!.preview!
        )
      ).toBe(true);
    }
  });

  test('leaves an excluded preview copy unchanged with COPY_REMAINS', async () => {
    const inspection = inspectOrThrow(COMPREHENSIVE, 'allExcept preview');
    const makes = fieldOccurrences(inspection, 'camera.make');
    const mpfCopy = makes.find((occurrence) =>
      occurrence.scope.startsWith('jpeg:app2:mpf:')
    )!;
    const plan = await planJpeg(COMPREHENSIVE, [
      {
        op: 'set',
        field: 'camera.make',
        value: 'Except MPF Camera',
        targets: {mode: 'allExcept', exclude: [mpfCopy.id]},
      },
    ]);
    expect(plan.applicable).toBe(true);
    expect(
      plan.operations.find((operation) => operation.occurrence === mpfCopy.id)
    ).toMatchObject({outcome: 'excluded', reason: 'EXCLUDED_BY_REQUEST'});
    expect(plan.effects).toMatchObject([
      {
        code: 'COPY_REMAINS',
        requiresAcknowledgement: true,
        targets: [mpfCopy.id],
      },
    ]);
    const applied = await applyJpeg(COMPREHENSIVE, plan);
    const after = inspectOrThrow(applied.output, 'except MPF');
    expect(
      fieldOccurrences(after, 'camera.make').find(
        (candidate) => candidate.id === mpfCopy.id
      )?.value
    ).toEqual(mpfCopy.value);
    expect(
      fieldOccurrences(after, 'camera.make')
        .filter((candidate) => candidate.id !== mpfCopy.id)
        .every(
          (occurrence) =>
            occurrence.value?.kind === 'text' &&
            occurrence.value.text === 'Except MPF Camera'
        )
    ).toBe(true);
  });

  test('deletes every same-subject make copy and keeps the MPF auxiliary intact', async () => {
    const inspection = inspectOrThrow(COMPREHENSIVE, 'delete all make copies');
    const auxiliaryBefore = inspection.resources
      .filter((resource) => resource.kind === 'embedded-image')
      .map((resource) => resource.preview!.slice());
    const plan = await planJpeg(COMPREHENSIVE, [
      {op: 'delete', field: 'camera.make'},
    ]);
    expect(plan.applicable).toBe(true);
    expect(plan.operations).toHaveLength(6);
    expect(
      plan.operations.every((operation) => operation.outcome === 'remove')
    ).toBe(true);
    const applied = await applyJpeg(COMPREHENSIVE, plan);
    const after = inspectOrThrow(applied.output, 'make copies deleted');
    expect(fieldOccurrences(after, 'camera.make')).toEqual([]);
    for (const token of [
      'JFXX Cam',
      'MPF Preview Cam',
      'PS Thumb Cam',
      'PS EXIF Make',
      'PS XMP Make',
      'Extended XMP Make',
    ]) {
      expect(
        indexOfSequence(applied.output, encoder.encode(token)),
        token
      ).toBe(-1);
    }
    const auxiliaryAfter = after.resources
      .filter((resource) => resource.kind === 'embedded-image')
      .map((resource) => resource.preview!.slice());
    expect(auxiliaryAfter).toHaveLength(auxiliaryBefore.length);
    for (let index = 0; index < auxiliaryBefore.length; index += 1) {
      expect(bytesEqual(auxiliaryBefore[index]!, auxiliaryAfter[index]!)).toBe(
        true
      );
    }
  });
});

describe('JPEG metadata homes generated from the registry', () => {
  const MATRIX = buildMetadataMatrixFixture(PLAIN);
  const matrixInspection = inspectOrThrow(MATRIX, 'registry matrix');
  const integerXmpMeasures = new Set([
    `${XMP_NAMESPACES.exif}|FocalLengthIn35mmFilm`,
    `${XMP_NAMESPACES.exifEX}|PhotographicSensitivity`,
    `${XMP_NAMESPACES.exif}|ISOSpeedRatings`,
  ]);

  for (const {definition, mapping} of xmpMatrixMappings()) {
    test(`replaces and removes ${definition.id} ${mapping.localName} in root and preview XMP`, async () => {
      const occurrences = xmpOccurrencesForMapping(
        matrixInspection,
        definition.id,
        mapping
      );
      expect(occurrences).toHaveLength(2);
      for (const occurrence of occurrences) {
        const plan = await planJpeg(MATRIX, [
          {
            op: 'set',
            field: definition.id,
            value: matrixSample(definition.id, 'xmp'),
            targets: {mode: 'only', occurrences: [occurrence.id]},
          },
        ]);
        expect(plan.applicable).toBe(true);
        const operation = plan.operations.find(
          (candidate) => candidate.occurrence === occurrence.id
        );
        expect(operation?.outcome).toBe('replace');
        expect(operation?.field).toBe(definition.id);
        const applied = await applyJpeg(MATRIX, plan);
        const after = inspectOrThrow(
          applied.output,
          `${definition.id} ${mapping.localName} replace`
        );
        const actual = fieldOccurrences(after, definition.id).find(
          (candidate) => candidate.id === occurrence.id
        );
        expect(actual).toBeDefined();
        expect(typedValuesEqual(actual?.value, operation?.value)).toBe(true);
        for (const other of occurrences) {
          if (other.id === occurrence.id) {
            continue;
          }
          expect(
            fieldOccurrences(after, definition.id).find(
              (candidate) => candidate.id === other.id
            )?.value
          ).toEqual(other.value);
        }
        if (definition.valueKind === 'measure') {
          const key = `${mapping.namespace}|${mapping.localName}`;
          const baseKey = `xmp:${mapping.namespace}|${mapping.localName}`;
          const entries = after.entries.filter(
            (entry) =>
              entry.key === baseKey || entry.key.startsWith(`${baseKey}[`)
          );
          expect(entries.length).toBeGreaterThan(0);
          for (const entry of entries) {
            const text = entry.raw.text;
            expect(text).toBeDefined();
            if (integerXmpMeasures.has(key)) {
              expect(text).toMatch(/^-?\d+$/u);
            } else {
              expect(text).toMatch(/^-?\d+\/\d+$/u);
            }
          }
        }
        if (definition.valueKind === 'code') {
          expect(operation?.value?.kind).toBe('code');
          if (operation?.value?.kind === 'code') {
            const entriesById = new Map(
              after.entries.map((entry) => [entry.id, entry])
            );
            const entries = (actual?.entries ?? []).map((id) =>
              entriesById.get(id)
            );
            expect(entries.length).toBeGreaterThan(0);
            for (const entry of entries) {
              const text = entry?.raw.text;
              expect(text).toBe(operation.value.code);
              expect(text).toMatch(/^\d+$/u);
            }
          }
        }
      }
      const remove = await planJpeg(MATRIX, [
        {
          op: 'delete',
          field: definition.id,
          targets: {
            mode: 'only',
            occurrences: occurrences.map((occurrence) => occurrence.id),
          },
        },
      ]);
      expect(remove.applicable).toBe(true);
      for (const occurrence of occurrences) {
        expect(
          remove.operations.find(
            (candidate) => candidate.occurrence === occurrence.id
          )
        ).toMatchObject({outcome: 'remove', field: definition.id});
      }
      const removed = await applyJpeg(MATRIX, remove);
      const afterRemove = inspectOrThrow(
        removed.output,
        `${definition.id} ${mapping.localName} remove`
      );
      expect(
        xmpOccurrencesForMapping(afterRemove, definition.id, mapping)
      ).toEqual([]);
    });
  }

  for (const field of WRITABLE_FIELDS) {
    const definition = getFieldDefinition(field)!;
    if ((definition.iptc?.length ?? 0) === 0) {
      continue;
    }
    test(`replaces and removes ${field} in preview IPTC`, async () => {
      const occurrences = fieldOccurrences(matrixInspection, field).filter(
        (occurrence) => homeOf(occurrence.scope) === 'iptc'
      );
      expect(occurrences).toHaveLength(1);
      const occurrence = occurrences[0]!;
      const plan = await planJpeg(MATRIX, [
        {
          op: 'set',
          field,
          value: matrixSample(field, 'iptc'),
          targets: {mode: 'only', occurrences: [occurrence.id]},
        },
      ]);
      expect(plan.applicable).toBe(true);
      const operation = plan.operations.find(
        (candidate) => candidate.occurrence === occurrence.id
      );
      expect(operation?.outcome).toBe('replace');
      const applied = await applyJpeg(MATRIX, plan);
      const after = inspectOrThrow(applied.output, `${field} preview IPTC`);
      const actual = fieldOccurrences(after, field).find(
        (candidate) => candidate.id === occurrence.id
      );
      expect(typedValuesEqual(actual?.value, operation?.value)).toBe(true);
      const remove = await planJpeg(MATRIX, [
        {
          op: 'delete',
          field,
          targets: {mode: 'only', occurrences: [occurrence.id]},
        },
      ]);
      expect(remove.applicable).toBe(true);
      expect(
        remove.operations.find(
          (candidate) => candidate.occurrence === occurrence.id
        )
      ).toMatchObject({outcome: 'remove', field});
      const removed = await applyJpeg(MATRIX, remove);
      const afterRemove = inspectOrThrow(
        removed.output,
        `${field} preview IPTC removed`
      );
      expect(
        fieldOccurrences(afterRemove, field).some(
          (candidate) => candidate.id === occurrence.id
        )
      ).toBe(false);
    });
  }

  test('replaces and removes the preview COM comment', async () => {
    const occurrences = fieldOccurrences(matrixInspection, 'comment').filter(
      (occurrence) => homeOf(occurrence.scope) === 'com'
    );
    expect(occurrences).toHaveLength(1);
    const occurrence = occurrences[0]!;
    const plan = await planJpeg(MATRIX, [
      {
        op: 'set',
        field: 'comment',
        value: matrixSample('comment', 'com'),
        targets: {mode: 'only', occurrences: [occurrence.id]},
      },
    ]);
    expect(plan.applicable).toBe(true);
    const operation = plan.operations.find(
      (candidate) => candidate.occurrence === occurrence.id
    );
    expect(operation?.outcome).toBe('replace');
    const applied = await applyJpeg(MATRIX, plan);
    const after = inspectOrThrow(applied.output, 'preview COM replaced');
    expect(
      typedValuesEqual(
        fieldOccurrences(after, 'comment').find(
          (candidate) => candidate.id === occurrence.id
        )?.value,
        operation?.value
      )
    ).toBe(true);
    const remove = await planJpeg(MATRIX, [
      {
        op: 'delete',
        field: 'comment',
        targets: {mode: 'only', occurrences: [occurrence.id]},
      },
    ]);
    expect(remove.applicable).toBe(true);
    const removed = await applyJpeg(MATRIX, remove);
    const afterRemove = inspectOrThrow(removed.output, 'preview COM removed');
    expect(
      fieldOccurrences(afterRemove, 'comment').some(
        (candidate) => candidate.id === occurrence.id
      )
    ).toBe(false);
  });

  test('writes and deletes every XMP copy of camera.make across root and preview', async () => {
    const occurrences = fieldOccurrences(
      matrixInspection,
      'camera.make'
    ).filter((occurrence) => homeOf(occurrence.scope) === 'xmp');
    expect(occurrences).toHaveLength(2);
    const plan = await planJpeg(MATRIX, [
      {op: 'set', field: 'camera.make', value: 'Every Matrix Camera'},
    ]);
    expect(plan.applicable).toBe(true);
    const selected = plan.operations.filter((operation) =>
      occurrences.some((candidate) => candidate.id === operation.occurrence)
    );
    expect(selected).toHaveLength(2);
    expect(selected.every((operation) => operation.outcome === 'replace')).toBe(
      true
    );
    const applied = await applyJpeg(MATRIX, plan);
    const after = inspectOrThrow(applied.output, 'all matrix makes written');
    for (const occurrence of occurrences) {
      expect(
        fieldOccurrences(after, 'camera.make').find(
          (candidate) => candidate.id === occurrence.id
        )?.value
      ).toEqual({kind: 'text', text: 'Every Matrix Camera'});
    }
    expect(
      indexOfSequence(applied.output, encoder.encode('Initial Matrix Make'))
    ).toBe(-1);
    const remove = await planJpeg(MATRIX, [
      {op: 'delete', field: 'camera.make'},
    ]);
    expect(remove.applicable).toBe(true);
    const removed = await applyJpeg(MATRIX, remove);
    const afterRemove = inspectOrThrow(
      removed.output,
      'all matrix makes deleted'
    );
    expect(fieldOccurrences(afterRemove, 'camera.make')).toEqual([]);
  });

  test('rejects fractional values for integer-typed XMP measures', async () => {
    const cases = [
      {
        field: 'lens.focalLength35mm',
        mapping: {
          namespace: XMP_NAMESPACES.exif,
          localName: 'FocalLengthIn35mmFilm',
        },
        value: 105.5,
      },
      {
        field: 'exposure.iso',
        mapping: {
          namespace: XMP_NAMESPACES.exifEX,
          localName: 'PhotographicSensitivity',
        },
        value: 401.5,
      },
      {
        field: 'exposure.iso',
        mapping: {
          namespace: XMP_NAMESPACES.exif,
          localName: 'ISOSpeedRatings',
        },
        value: 401.5,
      },
    ];
    for (const {field, mapping, value} of cases) {
      const occurrences = xmpOccurrencesForMapping(
        matrixInspection,
        field,
        mapping
      );
      expect(occurrences.length).toBeGreaterThan(0);
      const plan = await planJpeg(MATRIX, [
        {
          op: 'set',
          field,
          value,
          targets: {mode: 'only', occurrences: [occurrences[0]!.id]},
        },
      ]);
      expect(plan.applicable).toBe(false);
      expect(plan.blockers.map((blocker) => blocker.code)).toContain(
        'VALUE_NOT_REPRESENTABLE'
      );
    }
  });
});

describe('JPEG write failure modes and public surface', () => {
  test('plans C2PA invalidation for proof-bearing edits', async () => {
    const plan = await planJpeg(C2PA, [
      {op: 'set', field: 'copyright', value: 'Signed Edit'},
    ]);
    expect(plan.applicable).toBe(true);
    expect(plan.effects).toMatchObject([
      {code: 'MANIFEST_INVALIDATED', requiresAcknowledgement: true},
    ]);
    expect(plan.plannedRemoved).toContainEqual(
      expect.objectContaining({kind: 'c2pa-store'})
    );
  });

  test('rejects unrepresentable XMP codes and time zones', async () => {
    const inspection = inspectOrThrow(COMPREHENSIVE, 'xmp failures');
    const colorOccurrence = fieldOccurrences(
      inspection,
      'technical.colorSpace'
    ).find((occurrence) => occurrence.scope.includes('xmp-extended'))!;
    const codePlan = await planJpeg(COMPREHENSIVE, [
      {
        op: 'set',
        field: 'technical.colorSpace',
        value: {kind: 'code', scheme: 'exif.colorSpace', code: '99'},
        targets: {mode: 'only', occurrences: [colorOccurrence.id]},
      },
    ]);
    expect(codePlan.applicable).toBe(false);
    expect(codePlan.blockers.map((blocker) => blocker.code)).toContain(
      'VALUE_NOT_REPRESENTABLE'
    );
    const dateOccurrence = fieldOccurrences(inspection, 'date.modified').find(
      (occurrence) => occurrence.scope.includes('xmp-extended')
    )!;
    const datePlan = await planJpeg(COMPREHENSIVE, [
      {
        op: 'set',
        field: 'date.modified',
        value: {
          kind: 'temporal',
          includesDate: true,
          includesTime: true,
          year: 2025,
          month: 2,
          day: 3,
          hour: 4,
          minute: 5,
          second: 6,
          zone: 'defined-utc',
          utcOffsetMinutes: 0,
          precision: 'second',
        },
        targets: {mode: 'only', occurrences: [dateOccurrence.id]},
      },
    ]);
    expect(datePlan.applicable).toBe(false);
    expect(datePlan.blockers.map((blocker) => blocker.code)).toContain(
      'VALUE_NOT_REPRESENTABLE'
    );
  });

  test('exposes JPEG inspect, edit and clean through the public entries', async () => {
    const inspected = await inspect(COMPREHENSIVE);
    expect(inspected).toMatchObject({ok: true});
    const edit = await planEdit(COMPREHENSIVE, {
      changes: [{op: 'set', field: 'camera.make', value: 'X'}],
    });
    expect(edit).toMatchObject({
      ok: true,
      value: {applicable: true},
    });
    const clean = await planClean(COMPREHENSIVE);
    expect(clean).toMatchObject({
      ok: true,
      value: {applicable: true},
    });
  });
});
