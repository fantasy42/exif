import type {EditPlan} from '../../../src/core/contracts/model.ts';

import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {describe, expect, test} from 'vite-plus/test';

import {buildTiff} from '../../../src/codecs/exif-tiff/index.ts';
import {serializePhotoshopIrb} from '../../../src/codecs/iptc/index.ts';
import {buildXmpPacket} from '../../../src/codecs/xmp/index.ts';
import {startsWithBytes} from '../../../src/core/primitives/bytes.ts';
import {sha256Hex} from '../../../src/core/primitives/sha256.ts';
import {XMP_EXTENDED_HEADER} from '../../../src/formats/jpeg/carriers/xmp.ts';
import {
  parseJpeg,
  spliceJpeg,
} from '../../../src/formats/jpeg/container/index.ts';
import {
  JPEG_MARKER_APP0,
  JPEG_MARKER_APP1,
  JPEG_MARKER_APP13,
  JPEG_MARKER_APP14,
  JPEG_MARKER_APP2,
  JPEG_MARKER_COM,
  JPEG_MARKER_SOS,
} from '../../../src/formats/jpeg/container/types.ts';
import {applyPlan, inspect, planClean} from '../../../src/index.ts';
import {FIXTURE_GENERATORS} from '../../fixtures/generators.ts';
import {buildSliceJpeg} from '../../support/jpeg/slice.ts';

const FIXTURE_DIRECTORY = join(
  import.meta.dirname,
  '..',
  '..',
  'fixtures',
  'files'
);
const encoder = new TextEncoder();
const RICH = fixture('jpeg-baseline-exif-rich.jpg');
const PLAIN = fixture('jpeg-baseline-plain.jpg');
const TRAILING = fixture('jpeg-trailing-residue.jpg');
const COMPREHENSIVE = FIXTURE_GENERATORS.jpegCarriersComprehensive!();
const MALFORMED_OPTIONAL = FIXTURE_GENERATORS.jpegMalformedOptionalFamilies!();
const MALFORMED_EXIF = FIXTURE_GENERATORS.jpegMalformedExifFamily!();

function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURE_DIRECTORY, name)));
}

function containsBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.byteLength === 0 || needle.byteLength > haystack.byteLength) {
    return false;
  }
  outer: for (
    let start = 0;
    start <= haystack.byteLength - needle.byteLength;
    start += 1
  ) {
    for (let index = 0; index < needle.byteLength; index += 1) {
      if (haystack[start + index] !== needle[index]) {
        continue outer;
      }
    }
    return true;
  }
  return false;
}

function containsText(bytes: Uint8Array, text: string): boolean {
  return containsBytes(bytes, encoder.encode(text));
}

function scanBytes(bytes: Uint8Array): Array<Uint8Array> {
  const parsed = parseJpeg(bytes);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value.scans.map((scan) => bytes.slice(scan.start, scan.end));
}

function markerPayloads(bytes: Uint8Array, marker: number): Array<Uint8Array> {
  const parsed = parseJpeg(bytes);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value.markers
    .filter((candidate) => candidate.marker === marker && candidate.hasLength)
    .map((candidate) => candidate.payload.slice());
}

function uint32Little(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function mpfRecord(
  typeCode: number,
  length: number,
  start: number
): Uint8Array {
  const record = new Uint8Array(16);
  const view = new DataView(record.buffer);
  view.setUint32(0, typeCode, true);
  view.setUint32(4, length, true);
  view.setUint32(8, start, true);
  return record;
}

function extendedXmpChunk(
  guid: string,
  totalLength: number,
  offset: number,
  data: Uint8Array
): Uint8Array {
  const header = new Uint8Array([
    ...encoder.encode(XMP_EXTENDED_HEADER),
    ...encoder.encode(guid),
  ]);
  const lengths = new Uint8Array(8);
  const view = new DataView(lengths.buffer);
  view.setUint32(0, totalLength, false);
  view.setUint32(4, offset, false);
  return new Uint8Array([...header, ...lengths, ...data]);
}

function xmpOrientationPacket(): Uint8Array {
  const packet = buildXmpPacket([
    {
      prefix: 'tiff',
      namespaceUri: 'http://ns.adobe.com/tiff/1.0/',
      localName: 'Orientation',
      kind: 'simple',
      text: '6',
    },
  ]);
  if (!packet.ok) {
    throw new Error(packet.error.message);
  }
  return packet.value;
}

function mpfEntryType(entry: {raw: {data: unknown}}): number | undefined {
  const data = entry.raw.data;
  if (data === null || typeof data !== 'object' || !('type' in data)) {
    return undefined;
  }
  return typeof data.type === 'number' ? data.type : undefined;
}

function mpfPreviewOnlyFixture(): Uint8Array {
  const preview = buildSliceJpeg({make: 'Only Preview'});
  const buildPayload = (start: number): Uint8Array => {
    const tiff = buildTiff(
      {
        entries: [
          {
            tag: 0xb0_00,
            type: 7,
            valueBytes: encoder.encode('0100'),
          },
          {tag: 0xb0_01, type: 4, valueBytes: uint32Little(2)},
          {
            tag: 0xb0_02,
            type: 7,
            valueBytes: new Uint8Array([
              ...mpfRecord(0x03_00_00, 0, 0),
              ...mpfRecord(0x01_00_01, preview.byteLength, start),
            ]),
          },
        ],
      },
      {byteOrder: 'little'}
    );
    if (!tiff.ok) {
      throw new Error(tiff.error.message);
    }
    return new Uint8Array([...encoder.encode('MPF\u0000'), ...tiff.value]);
  };
  const parsed = parseJpeg(PLAIN);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  const sos = parsed.value.markers.findIndex(
    (marker) => marker.marker === JPEG_MARKER_SOS
  );
  const firstPass = spliceJpeg(PLAIN, [
    {
      op: 'insert',
      beforeIndex: sos,
      marker: JPEG_MARKER_APP2,
      payload: buildPayload(0),
    },
  ]);
  if (!firstPass.ok) {
    throw new Error(firstPass.error.message);
  }
  const firstParsed = parseJpeg(firstPass.value);
  if (!firstParsed.ok) {
    throw new Error(firstParsed.error.message);
  }
  const mpfMarkerIndex = firstParsed.value.markers.findIndex(
    (marker) =>
      marker.marker === JPEG_MARKER_APP2 &&
      marker.hasLength &&
      startsWithBytes(marker.payload, 'MPF\u0000')
  );
  const mpfMarker = firstParsed.value.markers[mpfMarkerIndex]!;
  const start = firstPass.value.byteLength - (mpfMarker.payloadStart + 4);
  const secondPass = spliceJpeg(firstPass.value, [
    {op: 'replace', index: mpfMarkerIndex, payload: buildPayload(start)},
  ]);
  if (!secondPass.ok) {
    throw new Error(secondPass.error.message);
  }
  const output = new Uint8Array(
    secondPass.value.byteLength + preview.byteLength
  );
  output.set(secondPass.value);
  output.set(preview, secondPass.value.byteLength);
  return output;
}

function mpfAuxiliaryTrailingFixture(): Uint8Array {
  const auxiliaryBase = buildSliceJpeg({make: 'MPF Aux Cam', orientation: 8});
  const tail = encoder.encode('AUXILIARY-TAIL-TOKEN');
  const auxiliary = new Uint8Array(auxiliaryBase.byteLength + tail.byteLength);
  auxiliary.set(auxiliaryBase);
  auxiliary.set(tail, auxiliaryBase.byteLength);
  const buildPayload = (start: number): Uint8Array => {
    const tiff = buildTiff(
      {
        entries: [
          {
            tag: 0xb0_00,
            type: 7,
            valueBytes: encoder.encode('0100'),
          },
          {tag: 0xb0_01, type: 4, valueBytes: uint32Little(2)},
          {
            tag: 0xb0_02,
            type: 7,
            valueBytes: new Uint8Array([
              ...mpfRecord(0x03_00_00, 0, 0),
              ...mpfRecord(0x05_00_00, auxiliary.byteLength, start),
            ]),
          },
        ],
      },
      {byteOrder: 'little'}
    );
    if (!tiff.ok) {
      throw new Error(tiff.error.message);
    }
    return new Uint8Array([...encoder.encode('MPF\u0000'), ...tiff.value]);
  };
  const parsed = parseJpeg(PLAIN);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  const sos = parsed.value.markers.findIndex(
    (marker) => marker.marker === JPEG_MARKER_SOS
  );
  const firstPass = spliceJpeg(PLAIN, [
    {
      op: 'insert',
      beforeIndex: sos,
      marker: JPEG_MARKER_APP2,
      payload: buildPayload(0),
    },
  ]);
  if (!firstPass.ok) {
    throw new Error(firstPass.error.message);
  }
  const firstParsed = parseJpeg(firstPass.value);
  if (!firstParsed.ok) {
    throw new Error(firstParsed.error.message);
  }
  const mpfMarkerIndex = firstParsed.value.markers.findIndex(
    (marker) =>
      marker.marker === JPEG_MARKER_APP2 &&
      marker.hasLength &&
      startsWithBytes(marker.payload, 'MPF\u0000')
  );
  const mpfMarker = firstParsed.value.markers[mpfMarkerIndex]!;
  const start = firstPass.value.byteLength - (mpfMarker.payloadStart + 4);
  const secondPass = spliceJpeg(firstPass.value, [
    {op: 'replace', index: mpfMarkerIndex, payload: buildPayload(start)},
  ]);
  if (!secondPass.ok) {
    throw new Error(secondPass.error.message);
  }
  const output = new Uint8Array(
    secondPass.value.byteLength + auxiliary.byteLength
  );
  output.set(secondPass.value);
  output.set(auxiliary, secondPass.value.byteLength);
  return output;
}

function mpfInvalidPreviewFixture(): Uint8Array {
  const auxiliary = buildSliceJpeg({make: 'MPF Aux Cam'});
  const buildPayload = (start: number): Uint8Array => {
    const tiff = buildTiff(
      {
        entries: [
          {
            tag: 0xb0_00,
            type: 7,
            valueBytes: encoder.encode('0100'),
          },
          {tag: 0xb0_01, type: 4, valueBytes: uint32Little(3)},
          {
            tag: 0xb0_02,
            type: 7,
            valueBytes: new Uint8Array([
              ...mpfRecord(0x03_00_00, 0, 0),
              ...mpfRecord(0x05_00_00, auxiliary.byteLength, start),
              ...mpfRecord(0x01_00_01, 10, 999_999),
            ]),
          },
        ],
      },
      {byteOrder: 'little'}
    );
    if (!tiff.ok) {
      throw new Error(tiff.error.message);
    }
    return new Uint8Array([...encoder.encode('MPF\u0000'), ...tiff.value]);
  };
  const parsed = parseJpeg(PLAIN);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  const sos = parsed.value.markers.findIndex(
    (marker) => marker.marker === JPEG_MARKER_SOS
  );
  const firstPass = spliceJpeg(PLAIN, [
    {
      op: 'insert',
      beforeIndex: sos,
      marker: JPEG_MARKER_APP2,
      payload: buildPayload(0),
    },
  ]);
  if (!firstPass.ok) {
    throw new Error(firstPass.error.message);
  }
  const firstParsed = parseJpeg(firstPass.value);
  if (!firstParsed.ok) {
    throw new Error(firstParsed.error.message);
  }
  const mpfMarkerIndex = firstParsed.value.markers.findIndex(
    (marker) =>
      marker.marker === JPEG_MARKER_APP2 &&
      marker.hasLength &&
      startsWithBytes(marker.payload, 'MPF\u0000')
  );
  const mpfMarker = firstParsed.value.markers[mpfMarkerIndex]!;
  const start = firstPass.value.byteLength - (mpfMarker.payloadStart + 4);
  const secondPass = spliceJpeg(firstPass.value, [
    {op: 'replace', index: mpfMarkerIndex, payload: buildPayload(start)},
  ]);
  if (!secondPass.ok) {
    throw new Error(secondPass.error.message);
  }
  const output = new Uint8Array(
    secondPass.value.byteLength + auxiliary.byteLength
  );
  output.set(secondPass.value);
  output.set(auxiliary, secondPass.value.byteLength);
  return output;
}

function acknowledged(plan: EditPlan): Array<string> {
  return [
    ...new Set(
      plan.effects
        .filter((effect) => effect.requiresAcknowledgement)
        .map((effect) => effect.code)
    ),
  ];
}

async function applyPlanWithAcks(
  input: Uint8Array,
  plan: EditPlan
): Promise<Uint8Array> {
  const acks = acknowledged(plan);
  const applied = await applyPlan(
    input,
    plan,
    acks.length === 0 ? undefined : {acknowledged: acks}
  );
  if (!applied.ok) {
    throw new Error(`${applied.error.code} ${applied.error.message}`);
  }
  return applied.value.output;
}

describe('JPEG clean', () => {
  test('cleans metadata, previews and comments while retaining orientation and ICC', async () => {
    const plan = await planClean(RICH);
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.value.applicable).toBe(true);
    expect(plan.value.effects).toEqual([]);
    expect(
      plan.value.operations.every((operation) => operation.op === 'clean')
    ).toBe(true);
    expect(plan.value.plannedRemoved).toEqual(
      expect.arrayContaining([
        expect.objectContaining({kind: 'exif'}),
        expect.objectContaining({kind: 'metadata'}),
        expect.objectContaining({kind: 'preview'}),
      ])
    );
    expect(plan.value.plannedRetained).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'orientation',
          reason: 'interpretation',
        }),
        expect.objectContaining({kind: 'icc', reason: 'interpretation'}),
        expect.objectContaining({kind: 'jfif', reason: 'rendering'}),
      ])
    );
    const digest = sha256Hex(RICH);
    const output = await applyPlanWithAcks(RICH, plan.value);
    expect(output).not.toBe(RICH);
    expect(sha256Hex(RICH)).toBe(digest);
    const inspected = await inspect(output);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) {
      return;
    }
    expect(inspected.value.resources).toEqual([]);
    expect(inspected.value.proofs).toEqual([]);
    const orientation = inspected.value.subjects[0]?.fields.find(
      (field) => field.field === 'technical.orientation'
    );
    expect(orientation?.occurrences[0]?.value).toMatchObject({
      kind: 'code',
      code: '6',
      scheme: 'exif.orientation',
    });
    expect(
      inspected.value.subjects[0]?.fields.some(
        (field) => field.field === 'camera.make'
      )
    ).toBe(false);
    expect(
      inspected.value.entries.some(
        (entry) => entry.family === 'icc' && entry.role === 'interpretation'
      )
    ).toBe(true);
    expect(
      inspected.value.entries.some((entry) => entry.family === 'xmp')
    ).toBe(false);
    for (const token of [
      'Library Camera Co.',
      'LC-2000 Pro',
      'Rich synthetic comment',
      'Fixture Author',
      'Copyright 2024 Library Test',
    ]) {
      expect(containsText(output, token), token).toBe(false);
    }
    expect(scanBytes(output)).toEqual(scanBytes(RICH));
    const jfif = markerPayloads(output, JPEG_MARKER_APP0)[0]!;
    expect(jfif.byteLength).toBe(14);
    expect(jfif[7]).toBe(0);
    expect(new DataView(jfif.buffer).getUint16(8, false)).toBe(1);
    expect(new DataView(jfif.buffer).getUint16(10, false)).toBe(1);
    expect(jfif[12]).toBe(0);
    expect(jfif[13]).toBe(0);
    expect(markerPayloads(output, JPEG_MARKER_APP0)[0]!.subarray(0, 7)).toEqual(
      markerPayloads(RICH, JPEG_MARKER_APP0)[0]!.subarray(0, 7)
    );
    const again = await planClean(RICH);
    expect(again.ok).toBe(true);
    if (again.ok) {
      expect(again.value.planDigest).toBe(plan.value.planDigest);
    }
    const secondPlan = await planClean(output);
    expect(secondPlan).toMatchObject({ok: true, value: {applicable: true}});
    if (secondPlan.ok) {
      expect(await applyPlanWithAcks(output, secondPlan.value)).toEqual(output);
    }
  });

  test('stripInterpretation requires acknowledgement and removes orientation and ICC', async () => {
    const plan = await planClean(RICH, {stripInterpretation: true});
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.value.applicable).toBe(true);
    expect(plan.value.effects).toEqual([
      expect.objectContaining({
        code: 'INTERPRETATION_CHANGED',
        requiresAcknowledgement: true,
      }),
    ]);
    expect(
      plan.value.plannedRetained.some(
        (item) => item.kind === 'jfif' && item.reason === 'rendering'
      )
    ).toBe(true);
    expect(
      plan.value.plannedRetained.some(
        (item) => item.reason === 'interpretation'
      )
    ).toBe(false);
    expect(plan.value.effects[0]?.targets?.length).toBeGreaterThanOrEqual(2);
    const missing = await applyPlan(RICH, plan.value);
    expect(missing).toMatchObject({
      ok: false,
      error: {code: 'ACKNOWLEDGEMENT_REQUIRED'},
    });
    const output = await applyPlanWithAcks(RICH, plan.value);
    const inspected = await inspect(output);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) {
      return;
    }
    expect(
      inspected.value.entries.some((entry) => entry.role === 'interpretation')
    ).toBe(false);
    expect(
      inspected.value.entries.some((entry) => entry.family === 'icc')
    ).toBe(false);
    expect(
      inspected.value.subjects[0]?.fields.some(
        (field) => field.field === 'technical.orientation'
      )
    ).toBe(false);
    expect(
      inspected.value.subjects[0]?.fields.some(
        (field) => field.field === 'technical.bitsPerChannel'
      )
    ).toBe(true);
    expect(markerPayloads(output, JPEG_MARKER_APP0).length).toBe(1);
    expect(scanBytes(output)).toEqual(scanBytes(RICH));
  });

  test('cleans the comprehensive fixture, keeping the functional MPF auxiliary', async () => {
    const plan = await planClean(COMPREHENSIVE);
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.value.applicable).toBe(true);
    expect(plan.value.plannedRemoved).toEqual(
      expect.arrayContaining([
        expect.objectContaining({kind: 'preview'}),
        expect.objectContaining({kind: 'residue'}),
        expect.objectContaining({kind: 'iptc'}),
        expect.objectContaining({kind: 'xmp'}),
        expect.objectContaining({kind: 'metadata'}),
      ])
    );
    expect(plan.value.plannedRetained).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'orientation',
          reason: 'interpretation',
        }),
        expect.objectContaining({kind: 'app14', reason: 'rendering'}),
        expect.objectContaining({kind: 'embedded-image', reason: 'rendering'}),
      ])
    );
    const output = await applyPlanWithAcks(COMPREHENSIVE, plan.value);
    const inspected = await inspect(output);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) {
      return;
    }
    expect(inspected.value.proofs).toEqual([]);
    expect(
      inspected.value.resources.filter(
        (resource) => resource.kind === 'preview'
      )
    ).toEqual([]);
    expect(
      inspected.value.resources.filter(
        (resource) => resource.kind === 'embedded-image'
      )
    ).toHaveLength(1);
    expect(
      inspected.value.entries.some(
        (entry) => entry.key === 'container:trailing'
      )
    ).toBe(false);
    expect(
      inspected.value.entries.filter(
        (entry) => entry.key === 'container:MPF/MPEntry'
      )
    ).toHaveLength(2);
    expect(inspected.value.subjects.length).toBe(2);
    expect(
      inspected.value.subjects[1]?.fields.some(
        (field) => field.field === 'technical.orientation'
      )
    ).toBe(true);
    for (const token of [
      'Standard XMP Model',
      'Extended XMP Make',
      'PS EXIF Make',
      'PS EXIF description',
      'PS XMP Make',
      'PS XMP description',
      'PS Author One',
      'PS Caption',
      'COM one',
      'VENDOR APP3',
      'custom resource',
      'UNREFERENCED-TAIL',
      'MPF Preview Cam',
      'MPF Aux Cam',
    ]) {
      expect(containsText(output, token), token).toBe(false);
    }
    expect(scanBytes(output)).toEqual(scanBytes(COMPREHENSIVE));
    expect(markerPayloads(output, 0xee)).toEqual(
      markerPayloads(COMPREHENSIVE, 0xee)
    );
    const secondPlan = await planClean(output);
    expect(secondPlan).toMatchObject({ok: true, value: {applicable: true}});
    if (secondPlan.ok) {
      expect(await applyPlanWithAcks(output, secondPlan.value)).toEqual(output);
    }
  });

  test('stripInterpretation removes appearance controls from every retained carrier', async () => {
    const plan = await planClean(COMPREHENSIVE, {stripInterpretation: true});
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.value.effects.map((effect) => effect.code).sort()).toEqual([
      'INTERPRETATION_CHANGED',
      'RESIDUE_REMOVED',
    ]);
    const output = await applyPlanWithAcks(COMPREHENSIVE, plan.value);
    const inspected = await inspect(output);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) {
      return;
    }
    expect(
      inspected.value.entries.some((entry) => entry.role === 'interpretation')
    ).toBe(false);
    expect(
      inspected.value.subjects.some((subject) =>
        subject.fields.some((field) => field.field === 'technical.orientation')
      )
    ).toBe(false);
    expect(markerPayloads(output, JPEG_MARKER_APP1)).toEqual([]);
    expect(markerPayloads(output, 0xed)).toEqual([]);
    expect(
      inspected.value.resources.filter(
        (resource) => resource.kind === 'embedded-image'
      )
    ).toHaveLength(1);
    expect(scanBytes(output)).toEqual(scanBytes(COMPREHENSIVE));
  });

  test('removes a stale trailing JPEG generation', async () => {
    const plan = await planClean(TRAILING);
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.value.effects).toEqual([
      expect.objectContaining({
        code: 'RESIDUE_REMOVED',
        requiresAcknowledgement: true,
      }),
    ]);
    const missing = await applyPlan(TRAILING, plan.value);
    expect(missing).toMatchObject({
      ok: false,
      error: {code: 'ACKNOWLEDGEMENT_REQUIRED'},
    });
    const output = await applyPlanWithAcks(TRAILING, plan.value);
    expect(containsText(output, 'STALE-GENERATION-TOKEN')).toBe(false);
    expect(containsText(output, 'Old Generation Camera')).toBe(false);
    expect(output.byteLength).toBeLessThan(TRAILING.byteLength);
    expect(scanBytes(output)).toEqual(scanBytes(TRAILING));
    const inspected = await inspect(output);
    expect(inspected.ok).toBe(true);
    if (inspected.ok) {
      expect(
        inspected.value.entries.some(
          (entry) => entry.key === 'container:trailing'
        )
      ).toBe(false);
    }
  });

  test('requires acknowledgement for trailing data inside a functional MPF auxiliary', async () => {
    const input = mpfAuxiliaryTrailingFixture();
    const inspection = await inspect(input);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) {
      return;
    }
    const trailingEntries = inspection.value.entries.filter(
      (entry) => entry.key === 'container:trailing'
    );
    expect(trailingEntries).toHaveLength(1);
    expect(trailingEntries[0]?.subject).not.toBe('root');
    const plan = await planClean(input);
    expect(plan).toMatchObject({ok: true, value: {applicable: true}});
    if (!plan.ok) {
      return;
    }
    expect(plan.value.effects).toEqual([
      expect.objectContaining({
        code: 'RESIDUE_REMOVED',
        requiresAcknowledgement: true,
      }),
    ]);
    expect(plan.value.plannedRemoved).toContainEqual(
      expect.objectContaining({
        id: trailingEntries[0]?.id,
        kind: 'residue',
      })
    );
    const missing = await applyPlan(input, plan.value);
    expect(missing).toMatchObject({
      ok: false,
      error: {code: 'ACKNOWLEDGEMENT_REQUIRED'},
    });
    const output = await applyPlanWithAcks(input, plan.value);
    expect(containsText(output, 'AUXILIARY-TAIL-TOKEN')).toBe(false);
    expect(containsText(output, 'MPF Aux Cam')).toBe(false);
    expect(scanBytes(output)).toEqual(scanBytes(PLAIN));
    const inspected = await inspect(output);
    expect(inspected.ok).toBe(true);
    if (inspected.ok) {
      expect(
        inspected.value.entries.some(
          (entry) => entry.key === 'container:trailing'
        )
      ).toBe(false);
      expect(
        inspected.value.resources.filter(
          (resource) => resource.kind === 'embedded-image'
        )
      ).toHaveLength(1);
    }
  });

  test('removes malformed optional carriers and cleans their valid siblings', async () => {
    const optional = await planClean(MALFORMED_OPTIONAL);
    expect(optional).toMatchObject({ok: true, value: {applicable: true}});
    if (optional.ok) {
      const output = await applyPlanWithAcks(
        MALFORMED_OPTIONAL,
        optional.value
      );
      const inspected = await inspect(output);
      expect(inspected.ok).toBe(true);
      if (inspected.ok) {
        expect(
          inspected.value.entries.some((entry) => entry.family === 'xmp')
        ).toBe(false);
        expect(
          inspected.value.entries.some((entry) =>
            entry.key.startsWith('photoshop:')
          )
        ).toBe(false);
        expect(
          inspected.value.subjects[0]?.fields.some(
            (field) => field.field === 'technical.orientation'
          )
        ).toBe(true);
        expect(
          inspected.value.entries.some(
            (entry) => entry.family === 'icc' && entry.role === 'interpretation'
          )
        ).toBe(true);
      }
      expect(scanBytes(output)).toEqual(scanBytes(MALFORMED_OPTIONAL));
    }
    const exif = await planClean(MALFORMED_EXIF);
    expect(exif).toMatchObject({ok: true, value: {applicable: true}});
    if (exif.ok) {
      const output = await applyPlanWithAcks(MALFORMED_EXIF, exif.value);
      const inspected = await inspect(output);
      expect(inspected.ok).toBe(true);
      if (inspected.ok) {
        expect(
          inspected.value.entries.filter((entry) => entry.family === 'exif')
        ).toEqual([]);
      }
      expect(scanBytes(output)).toEqual(scanBytes(MALFORMED_EXIF));
    }
  });

  test('reports malformed JFXX and Photoshop thumbnail carriers removed by clean', async () => {
    const parsed = parseJpeg(PLAIN);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const sos = parsed.value.markers.findIndex(
      (marker) => marker.marker === JPEG_MARKER_SOS
    );
    const irb = serializePhotoshopIrb([
      {
        id: 0x04_0c,
        name: '',
        data: Uint8Array.of(1, 2, 3, 4),
      },
    ]);
    expect(irb.ok).toBe(true);
    if (!irb.ok) {
      return;
    }
    const photoshopPayload = new Uint8Array([
      ...encoder.encode('Photoshop 3.0\u0000'),
      ...irb.value,
    ]);
    const inserted = spliceJpeg(PLAIN, [
      {
        op: 'insert',
        beforeIndex: sos,
        marker: JPEG_MARKER_APP0,
        payload: encoder.encode('JFXX\u0000'),
      },
      {
        op: 'insert',
        beforeIndex: sos,
        marker: JPEG_MARKER_APP0,
        payload: encoder.encode('JFXX\u0000\u0010'),
      },
      {
        op: 'insert',
        beforeIndex: sos,
        marker: JPEG_MARKER_APP13,
        payload: photoshopPayload,
      },
    ]);
    expect(inserted.ok).toBe(true);
    if (!inserted.ok) {
      return;
    }
    const inspection = await inspect(inserted.value);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) {
      return;
    }
    const jfxxEntries = inspection.value.entries.filter((entry) =>
      entry.key.startsWith('container:JFXX')
    );
    expect(jfxxEntries).toHaveLength(2);
    const thumbnailEntry = inspection.value.entries.find(
      (entry) => entry.key === 'photoshop:0x040c'
    );
    expect(thumbnailEntry).toBeDefined();
    expect(
      inspection.value.resources.filter(
        (resource) => resource.kind === 'preview'
      )
    ).toEqual([]);
    const plan = await planClean(inserted.value);
    expect(plan).toMatchObject({ok: true, value: {applicable: true}});
    if (!plan.ok) {
      return;
    }
    for (const entry of [...jfxxEntries, thumbnailEntry]) {
      expect(plan.value.plannedRemoved).toContainEqual(
        expect.objectContaining({id: entry?.id})
      );
    }
    const output = await applyPlanWithAcks(inserted.value, plan.value);
    const after = await inspect(output);
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(
        after.value.entries.some(
          (entry) =>
            entry.key.startsWith('container:JFXX') ||
            entry.key === 'photoshop:0x040c'
        )
      ).toBe(false);
    }
  });

  test('resets JFIF resolution and drops a JFIF thumbnail', async () => {
    const app0 = markerPayloads(PLAIN, JPEG_MARKER_APP0)[0]!;
    const payload = new Uint8Array(app0.byteLength + 3);
    payload.set(app0);
    payload[7] = 1;
    const view = new DataView(payload.buffer);
    view.setUint16(8, 300, false);
    view.setUint16(10, 300, false);
    payload[12] = 1;
    payload[13] = 1;
    payload.set([0x11, 0x22, 0x33], app0.byteLength);
    const parsed = parseJpeg(PLAIN);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const app0Index = parsed.value.markers.findIndex(
      (marker) => marker.marker === JPEG_MARKER_APP0
    );
    const replaced = spliceJpeg(PLAIN, [
      {op: 'replace', index: app0Index, payload},
    ]);
    expect(replaced.ok).toBe(true);
    if (!replaced.ok) {
      return;
    }
    const plan = await planClean(replaced.value);
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.value.plannedRemoved).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: 'JFIF resolution and thumbnail metadata',
        }),
        expect.objectContaining({kind: 'preview'}),
      ])
    );
    expect(plan.value.plannedRetained).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'jfif',
          reason: 'rendering',
        }),
      ])
    );
    const output = await applyPlanWithAcks(replaced.value, plan.value);
    const cleanedApp0 = markerPayloads(output, JPEG_MARKER_APP0)[0]!;
    expect(cleanedApp0.byteLength).toBe(14);
    expect(cleanedApp0[7]).toBe(0);
    expect(new DataView(cleanedApp0.buffer).getUint16(8, false)).toBe(1);
    expect(new DataView(cleanedApp0.buffer).getUint16(10, false)).toBe(1);
    expect(cleanedApp0[12]).toBe(0);
    expect(cleanedApp0[13]).toBe(0);
    expect(cleanedApp0.subarray(0, 7)).toEqual(app0.subarray(0, 7));
    const inspected = await inspect(output);
    expect(inspected.ok).toBe(true);
    if (inspected.ok) {
      expect(
        inspected.value.resources.filter(
          (resource) => resource.kind === 'preview'
        )
      ).toEqual([]);
    }
  });

  test('keeps unknown structural markers and blocks a malformed MPF index', async () => {
    const parsed = parseJpeg(PLAIN);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const sos = parsed.value.markers.findIndex(
      (marker) => marker.marker === JPEG_MARKER_SOS
    );
    const unknown = spliceJpeg(PLAIN, [
      {
        op: 'insert',
        beforeIndex: sos,
        marker: 0x02,
        payload: Uint8Array.of(1, 2, 3),
      },
    ]);
    expect(unknown.ok).toBe(true);
    if (!unknown.ok) {
      return;
    }
    const plan = await planClean(unknown.value);
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.value.applicable).toBe(true);
    expect(plan.value.plannedRetained).toEqual(
      expect.arrayContaining([
        expect.objectContaining({kind: 'structure', reason: 'unknown'}),
      ])
    );
    const output = await applyPlanWithAcks(unknown.value, plan.value);
    const retained = markerPayloads(output, 0x02);
    expect(retained).toEqual([Uint8Array.of(1, 2, 3)]);
    const malformedMpf = spliceJpeg(PLAIN, [
      {
        op: 'insert',
        beforeIndex: sos,
        marker: JPEG_MARKER_APP2,
        payload: encoder.encode(
          'MPF\u0000II\u002a\u0000\u0008\u0000\u0000\u0000'
        ),
      },
    ]);
    expect(malformedMpf.ok).toBe(true);
    if (!malformedMpf.ok) {
      return;
    }
    const blocked = await planClean(malformedMpf.value);
    expect(blocked).toMatchObject({
      ok: true,
      value: {applicable: false},
    });
    if (blocked.ok) {
      expect(blocked.value.blockers.map((blocker) => blocker.code)).toContain(
        'OPERATION_UNSUPPORTED'
      );
    }
  });

  test('creates a standard XMP reference when only extended orientation remains', async () => {
    const parsed = parseJpeg(COMPREHENSIVE);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const standardIndex = parsed.value.markers.findIndex(
      (marker) =>
        marker.marker === JPEG_MARKER_APP1 &&
        marker.hasLength &&
        startsWithBytes(
          marker.payload,
          encoder.encode('http://ns.adobe.com/xap/1.0/\u0000')
        )
    );
    expect(standardIndex).toBeGreaterThanOrEqual(0);
    const withoutStandard = spliceJpeg(COMPREHENSIVE, [
      {op: 'remove', index: standardIndex},
    ]);
    expect(withoutStandard.ok).toBe(true);
    if (!withoutStandard.ok) {
      return;
    }
    const plan = await planClean(withoutStandard.value);
    expect(plan).toMatchObject({ok: true, value: {applicable: true}});
    if (!plan.ok) {
      return;
    }
    expect(plan.value.plannedRetained).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: 'XMP standard packet (extended XMP reference)',
        }),
      ])
    );
    const output = await applyPlanWithAcks(withoutStandard.value, plan.value);
    const standardPayloads = markerPayloads(output, JPEG_MARKER_APP1).filter(
      (payload) =>
        startsWithBytes(
          payload,
          encoder.encode('http://ns.adobe.com/xap/1.0/\u0000')
        )
    );
    expect(standardPayloads).toHaveLength(1);
    expect(containsText(standardPayloads[0]!, 'HasExtendedXMP')).toBe(true);
    const inspected = await inspect(output);
    expect(inspected.ok).toBe(true);
    if (inspected.ok) {
      expect(
        inspected.value.subjects[0]?.fields.some(
          (field) => field.field === 'technical.orientation'
        )
      ).toBe(true);
    }
  });

  test('removes an MPF index when only preview images remain', async () => {
    const input = mpfPreviewOnlyFixture();
    const inspection = await inspect(input);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) {
      return;
    }
    expect(
      inspection.value.resources.some((resource) => resource.kind === 'preview')
    ).toBe(true);
    const plan = await planClean(input);
    expect(plan).toMatchObject({ok: true, value: {applicable: true}});
    if (!plan.ok) {
      return;
    }
    expect(plan.value.plannedRemoved).toEqual(
      expect.arrayContaining([
        expect.objectContaining({kind: 'preview'}),
        expect.objectContaining({
          kind: 'mpf',
          label: 'MPF index with no remaining auxiliary images',
        }),
      ])
    );
    expect(
      plan.value.plannedRetained.some((item) => item.kind === 'embedded-image')
    ).toBe(false);
    const output = await applyPlanWithAcks(input, plan.value);
    expect(containsText(output, 'Only Preview')).toBe(false);
    const outputParsed = parseJpeg(output);
    expect(outputParsed.ok).toBe(true);
    if (outputParsed.ok) {
      expect(
        outputParsed.value.markers.some(
          (marker) =>
            marker.marker === JPEG_MARKER_APP2 &&
            marker.hasLength &&
            startsWithBytes(marker.payload, 'MPF\u0000')
        )
      ).toBe(false);
    }
    const after = await inspect(output);
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(after.value.resources).toEqual([]);
    }
    expect(scanBytes(output)).toEqual(scanBytes(PLAIN));
  });

  test('reports an extended XMP group that fails reassembly when clean removes it', async () => {
    const parsed = parseJpeg(PLAIN);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const sos = parsed.value.markers.findIndex(
      (marker) => marker.marker === JPEG_MARKER_SOS
    );
    const chunk = extendedXmpChunk(
      '00112233445566778899AABBCCDDEEFF',
      20,
      0,
      encoder.encode('0123456789')
    );
    const inserted = spliceJpeg(PLAIN, [
      {
        op: 'insert',
        beforeIndex: sos,
        marker: JPEG_MARKER_APP1,
        payload: chunk,
      },
    ]);
    expect(inserted.ok).toBe(true);
    if (!inserted.ok) {
      return;
    }
    const inspection = await inspect(inserted.value);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) {
      return;
    }
    const extendedEntry = inspection.value.entries.find(
      (entry) => entry.key === 'xmp:extended'
    );
    expect(extendedEntry).toBeDefined();
    expect(extendedEntry?.scope).toBe('jpeg:app1:xmp-extended:1');
    const plan = await planClean(inserted.value);
    expect(plan).toMatchObject({ok: true, value: {applicable: true}});
    if (!plan.ok) {
      return;
    }
    expect(plan.value.plannedRemoved).toContainEqual(
      expect.objectContaining({id: extendedEntry?.id, kind: 'xmp'})
    );
    const output = await applyPlanWithAcks(inserted.value, plan.value);
    const after = await inspect(output);
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(after.value.entries.some((entry) => entry.family === 'xmp')).toBe(
        false
      );
    }
  });

  test('reports a malformed MPF preview record removed by clean', async () => {
    const input = mpfInvalidPreviewFixture();
    const inspection = await inspect(input);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) {
      return;
    }
    const mpfEntries = inspection.value.entries.filter(
      (entry) => entry.key === 'container:MPF/MPEntry'
    );
    expect(mpfEntries).toHaveLength(3);
    const invalidPreview = mpfEntries.find(
      (entry) => mpfEntryType(entry) === 0x01_00_01
    );
    expect(invalidPreview).toBeDefined();
    expect(
      inspection.value.resources.filter(
        (resource) => resource.kind === 'preview'
      )
    ).toEqual([]);
    expect(
      inspection.value.resources.filter(
        (resource) => resource.kind === 'embedded-image'
      )
    ).toHaveLength(1);
    const plan = await planClean(input);
    expect(plan).toMatchObject({ok: true, value: {applicable: true}});
    if (!plan.ok) {
      return;
    }
    expect(plan.value.effects).toEqual([]);
    expect(plan.value.plannedRemoved).toContainEqual(
      expect.objectContaining({
        id: invalidPreview?.id,
        kind: 'preview',
      })
    );
    const output = await applyPlanWithAcks(input, plan.value);
    const inspected = await inspect(output);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) {
      return;
    }
    expect(
      inspected.value.entries.filter(
        (entry) => entry.key === 'container:MPF/MPEntry'
      )
    ).toHaveLength(2);
    expect(
      inspected.value.entries.some(
        (entry) => mpfEntryType(entry) === 0x01_00_01
      )
    ).toBe(false);
    expect(
      inspected.value.resources.filter(
        (resource) => resource.kind === 'embedded-image'
      )
    ).toHaveLength(1);
    expect(scanBytes(output)).toEqual(scanBytes(PLAIN));
  });

  test('reports every identical COM entry removed by clean', async () => {
    const parsed = parseJpeg(PLAIN);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const sos = parsed.value.markers.findIndex(
      (marker) => marker.marker === JPEG_MARKER_SOS
    );
    const comment = encoder.encode('SAME COMMENT');
    const inserted = spliceJpeg(PLAIN, [
      {
        op: 'insert',
        beforeIndex: sos,
        marker: JPEG_MARKER_COM,
        payload: comment,
      },
      {
        op: 'insert',
        beforeIndex: sos,
        marker: JPEG_MARKER_COM,
        payload: comment,
      },
    ]);
    expect(inserted.ok).toBe(true);
    if (!inserted.ok) {
      return;
    }
    const inspection = await inspect(inserted.value);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) {
      return;
    }
    const comments = inspection.value.entries.filter(
      (entry) => entry.key === 'container:COM'
    );
    expect(comments.map((entry) => entry.scope)).toEqual([
      'jpeg:com:1',
      'jpeg:com:2',
    ]);
    const plan = await planClean(inserted.value);
    expect(plan).toMatchObject({ok: true, value: {applicable: true}});
    if (!plan.ok) {
      return;
    }
    for (const entry of comments) {
      expect(plan.value.plannedRemoved).toContainEqual(
        expect.objectContaining({id: entry.id, kind: 'metadata'})
      );
    }
    const output = await applyPlanWithAcks(inserted.value, plan.value);
    expect(containsText(output, 'SAME COMMENT')).toBe(false);
    const after = await inspect(output);
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(
        after.value.entries.some((entry) => entry.key === 'container:COM')
      ).toBe(false);
    }
  });

  test('reports an empty Photoshop APP13 carrier removed by clean', async () => {
    const parsed = parseJpeg(PLAIN);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const sos = parsed.value.markers.findIndex(
      (marker) => marker.marker === JPEG_MARKER_SOS
    );
    const inserted = spliceJpeg(PLAIN, [
      {
        op: 'insert',
        beforeIndex: sos,
        marker: JPEG_MARKER_APP13,
        payload: encoder.encode('Photoshop 3.0\u0000'),
      },
    ]);
    expect(inserted.ok).toBe(true);
    if (!inserted.ok) {
      return;
    }
    const inspection = await inspect(inserted.value);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) {
      return;
    }
    expect(
      inspection.value.entries.some(
        (entry) => entry.scope === 'jpeg:app13:photoshop:1'
      )
    ).toBe(false);
    const plan = await planClean(inserted.value);
    expect(plan).toMatchObject({ok: true, value: {applicable: true}});
    if (!plan.ok) {
      return;
    }
    expect(plan.value.plannedRemoved).toContainEqual(
      expect.objectContaining({
        kind: 'metadata',
        label: 'Photoshop APP13 block',
        scope: 'jpeg:app13:photoshop:1',
      })
    );
    const output = await applyPlanWithAcks(inserted.value, plan.value);
    expect(markerPayloads(output, JPEG_MARKER_APP13)).toEqual([]);
  });

  test('reports each duplicate JFIF APP0 marker under its own scope', async () => {
    const app0 = markerPayloads(PLAIN, JPEG_MARKER_APP0)[0]!;
    const second = new Uint8Array(14);
    second.set(app0.subarray(0, 14));
    second[7] = 1;
    const view = new DataView(second.buffer);
    view.setUint16(8, 72, false);
    view.setUint16(10, 72, false);
    const parsed = parseJpeg(PLAIN);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const sos = parsed.value.markers.findIndex(
      (marker) => marker.marker === JPEG_MARKER_SOS
    );
    const inserted = spliceJpeg(PLAIN, [
      {
        op: 'insert',
        beforeIndex: sos,
        marker: JPEG_MARKER_APP0,
        payload: second,
      },
    ]);
    expect(inserted.ok).toBe(true);
    if (!inserted.ok) {
      return;
    }
    const inspection = await inspect(inserted.value);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) {
      return;
    }
    const versionEntries = inspection.value.entries.filter(
      (entry) => entry.key === 'container:JFIF/version'
    );
    expect(versionEntries.map((entry) => entry.scope)).toEqual([
      'jpeg:app0:jfif:1',
      'jpeg:app0:jfif:2',
    ]);
    const plan = await planClean(inserted.value);
    expect(plan).toMatchObject({ok: true, value: {applicable: true}});
    if (!plan.ok) {
      return;
    }
    for (const entry of versionEntries) {
      expect(plan.value.plannedRetained).toContainEqual(
        expect.objectContaining({
          id: entry.id,
          kind: 'jfif',
          reason: 'rendering',
        })
      );
    }
    expect(
      plan.value.plannedRemoved
        .filter(
          (item) => item.label === 'JFIF resolution and thumbnail metadata'
        )
        .map((item) => item.scope)
    ).toEqual(['jpeg:app0:jfif:1', 'jpeg:app0:jfif:2']);
    const output = await applyPlanWithAcks(inserted.value, plan.value);
    const jfifs = markerPayloads(output, JPEG_MARKER_APP0).filter((payload) =>
      startsWithBytes(payload, encoder.encode('JFIF\u0000'))
    );
    expect(jfifs).toHaveLength(2);
    for (const payload of jfifs) {
      const payloadView = new DataView(
        payload.buffer,
        payload.byteOffset,
        payload.byteLength
      );
      expect(payload.byteLength).toBe(14);
      expect(payload[7]).toBe(0);
      expect(payloadView.getUint16(8, false)).toBe(1);
      expect(payloadView.getUint16(10, false)).toBe(1);
    }
  });

  test('reports a retained malformed APP14 marker', async () => {
    const parsed = parseJpeg(PLAIN);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const sos = parsed.value.markers.findIndex(
      (marker) => marker.marker === JPEG_MARKER_SOS
    );
    const payload = encoder.encode('NotAdobe');
    const inserted = spliceJpeg(PLAIN, [
      {
        op: 'insert',
        beforeIndex: sos,
        marker: JPEG_MARKER_APP14,
        payload,
      },
    ]);
    expect(inserted.ok).toBe(true);
    if (!inserted.ok) {
      return;
    }
    const inspection = await inspect(inserted.value);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) {
      return;
    }
    const entry = inspection.value.entries.find(
      (candidate) => candidate.key === 'container:APP14'
    );
    expect(entry).toBeDefined();
    const plan = await planClean(inserted.value);
    expect(plan).toMatchObject({ok: true, value: {applicable: true}});
    if (!plan.ok) {
      return;
    }
    expect(plan.value.plannedRetained).toContainEqual(
      expect.objectContaining({
        id: entry?.id,
        kind: 'app14',
        reason: 'rendering',
      })
    );
    const output = await applyPlanWithAcks(inserted.value, plan.value);
    expect(markerPayloads(output, JPEG_MARKER_APP14)).toEqual([payload]);
  });

  test('acknowledges stripping extended-XMP-only orientation', async () => {
    const packet = xmpOrientationPacket();
    const chunk = extendedXmpChunk(
      '00112233445566778899AABBCCDDEEFF',
      packet.byteLength,
      0,
      packet
    );
    const parsed = parseJpeg(PLAIN);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const sos = parsed.value.markers.findIndex(
      (marker) => marker.marker === JPEG_MARKER_SOS
    );
    const inserted = spliceJpeg(PLAIN, [
      {
        op: 'insert',
        beforeIndex: sos,
        marker: JPEG_MARKER_APP1,
        payload: chunk,
      },
    ]);
    expect(inserted.ok).toBe(true);
    if (!inserted.ok) {
      return;
    }
    const inspection = await inspect(inserted.value);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) {
      return;
    }
    const orientation = inspection.value.subjects[0]?.fields.find(
      (field) => field.field === 'technical.orientation'
    )?.occurrences[0];
    expect(orientation?.scope).toBe('jpeg:app1:xmp-extended:1');
    const plan = await planClean(inserted.value, {stripInterpretation: true});
    expect(plan).toMatchObject({ok: true, value: {applicable: true}});
    if (!plan.ok) {
      return;
    }
    expect(plan.value.effects).toEqual([
      expect.objectContaining({
        code: 'INTERPRETATION_CHANGED',
        requiresAcknowledgement: true,
      }),
    ]);
    expect(plan.value.plannedRemoved).toContainEqual(
      expect.objectContaining({id: orientation?.id, kind: 'orientation'})
    );
    const missing = await applyPlan(inserted.value, plan.value);
    expect(missing).toMatchObject({
      ok: false,
      error: {code: 'ACKNOWLEDGEMENT_REQUIRED'},
    });
    const output = await applyPlanWithAcks(inserted.value, plan.value);
    const after = await inspect(output);
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(
        after.value.subjects[0]?.fields.some(
          (field) => field.field === 'technical.orientation'
        )
      ).toBe(false);
    }
    expect(scanBytes(output)).toEqual(scanBytes(PLAIN));
  });

  test('keeps extended-XMP orientation scope after an earlier failed group', async () => {
    const packet = xmpOrientationPacket();
    const failedChunk = extendedXmpChunk(
      '00112233445566778899AABBCCDDEEFF',
      20,
      0,
      encoder.encode('0123456789')
    );
    const orientationChunk = extendedXmpChunk(
      'FFEEDDCCBBAA99887766554433221100',
      packet.byteLength,
      0,
      packet
    );
    const parsed = parseJpeg(PLAIN);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const sos = parsed.value.markers.findIndex(
      (marker) => marker.marker === JPEG_MARKER_SOS
    );
    const inserted = spliceJpeg(PLAIN, [
      {
        op: 'insert',
        beforeIndex: sos,
        marker: JPEG_MARKER_APP1,
        payload: failedChunk,
      },
      {
        op: 'insert',
        beforeIndex: sos,
        marker: JPEG_MARKER_APP1,
        payload: orientationChunk,
      },
    ]);
    expect(inserted.ok).toBe(true);
    if (!inserted.ok) {
      return;
    }
    const inspection = await inspect(inserted.value);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) {
      return;
    }
    const failedEntry = inspection.value.entries.find(
      (entry) =>
        entry.key === 'xmp:extended' &&
        entry.scope === 'jpeg:app1:xmp-extended:1'
    );
    expect(failedEntry).toBeDefined();
    const orientation = inspection.value.subjects[0]?.fields.find(
      (field) => field.field === 'technical.orientation'
    )?.occurrences[0];
    expect(orientation?.scope).toBe('jpeg:app1:xmp-extended:2');
    const plan = await planClean(inserted.value);
    expect(plan).toMatchObject({ok: true, value: {applicable: true}});
    if (!plan.ok) {
      return;
    }
    expect(plan.value.plannedRemoved).toContainEqual(
      expect.objectContaining({id: failedEntry?.id, kind: 'xmp'})
    );
    expect(plan.value.plannedRetained).toContainEqual(
      expect.objectContaining({
        id: orientation?.id,
        kind: 'orientation',
        reason: 'interpretation',
      })
    );
    const stripPlan = await planClean(inserted.value, {
      stripInterpretation: true,
    });
    expect(stripPlan).toMatchObject({ok: true, value: {applicable: true}});
    if (!stripPlan.ok) {
      return;
    }
    expect(stripPlan.value.plannedRemoved).toContainEqual(
      expect.objectContaining({id: orientation?.id, kind: 'orientation'})
    );
    expect(stripPlan.value.effects).toEqual([
      expect.objectContaining({
        code: 'INTERPRETATION_CHANGED',
        requiresAcknowledgement: true,
      }),
    ]);
    const output = await applyPlanWithAcks(inserted.value, stripPlan.value);
    expect(scanBytes(output)).toEqual(scanBytes(PLAIN));
  });
});
