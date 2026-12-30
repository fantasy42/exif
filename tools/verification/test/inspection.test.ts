import type {
  Entry,
  Inspection,
  Occurrence,
} from '../../../packages/library/src/core/contracts/model.ts';
import type {FieldId} from '../../../packages/library/src/core/fields/registry.ts';
import type {ExifToolRead} from '../src/readers.ts';

import {mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {describe, expect, test} from 'vite-plus/test';

import {isUnknownRecord} from '../../../packages/library/src/core/primitives/unknown.ts';
import {parseJpeg} from '../../../packages/library/src/formats/jpeg/container/index.ts';
import {inspectJpeg} from '../../../packages/library/src/formats/jpeg/inspect/jpeg.ts';
import {REPOSITORY_ROOT, loadFixtures} from '../src/fixtures.ts';
import {PINNED_TOOLS} from '../src/pins.ts';
import {readWithExifToolNumeric} from '../src/readers.ts';

const loaded = loadFixtures();
const byId = new Map(
  loaded.fixtures.map((fixture) => [fixture.record.id, fixture])
);

function fixture(id: string) {
  const found = byId.get(id);
  if (!found) {
    throw new Error(`Fixture ${id} is missing.`);
  }
  return found;
}

function inspectFixture(id: string): Inspection {
  const result = inspectJpeg(fixture(id).bytes);
  if (!result.ok) {
    throw new Error(`Fixture ${id} failed inspection: ${result.error.message}`);
  }
  return result.value;
}

function fieldOccurrences(
  inspection: Inspection,
  field: string
): Array<Occurrence> {
  return (
    inspection.subjects[0]?.fields.find(
      (candidate) => candidate.field === field
    )?.occurrences ?? []
  );
}

function occurrenceWithEntryKey(
  inspection: Inspection,
  field: FieldId,
  entryKey: string,
  entries = new Map(inspection.entries.map((entry) => [entry.id, entry]))
): Occurrence | undefined {
  return fieldOccurrences(inspection, field).find((occurrence) =>
    occurrence.entries.some((entryId) => {
      const key: string = entries.get(entryId)?.key ?? '';
      return key === entryKey || key.startsWith(`${entryKey}[`);
    })
  );
}

function entryMap(inspection: Inspection): Map<string, Entry> {
  return new Map(inspection.entries.map((entry) => [entry.id, entry]));
}

interface MpfRecordData {
  type: number;
  format: number;
  flags: number;
  length: number;
  start: number;
}

function mpfRecords(inspection: Inspection): Array<MpfRecordData> {
  const records: Array<MpfRecordData> = [];
  for (const entry of inspection.entries) {
    if (
      entry.key !== 'container:MPF/MPEntry' ||
      entry.raw.type !== 'jpeg.mpf.entry'
    ) {
      continue;
    }
    const data = entry.raw.data;
    if (
      !isUnknownRecord(data) ||
      typeof data.type !== 'number' ||
      typeof data.format !== 'number' ||
      typeof data.flags !== 'number' ||
      typeof data.length !== 'number' ||
      typeof data.start !== 'number'
    ) {
      throw new Error('MPF entry has unexpected raw data.');
    }
    records.push({
      type: data.type,
      format: data.format,
      flags: data.flags,
      length: data.length,
      start: data.start,
    });
  }
  return records;
}

function tagString(read: ExifToolRead, key: string): string {
  const value = read.tags[key];
  if (typeof value !== 'string') {
    throw new Error(`ExifTool tag ${key} is not a string: ${String(value)}`);
  }
  return value;
}

function tagNumber(read: ExifToolRead, key: string): number {
  const value = read.tags[key];
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value);
    if (Number.isFinite(number)) {
      return number;
    }
  }
  throw new Error(`ExifTool tag ${key} is not numeric: ${String(value)}`);
}

function textOf(occurrence: Occurrence | undefined): string {
  if (occurrence?.value?.kind === 'text') {
    return occurrence.value.text;
  }
  if (occurrence?.value?.kind === 'text-list') {
    return occurrence.value.items.map((item) => item.text).join('\n');
  }
  throw new Error('Expected a text occurrence.');
}

function measureOf(occurrence: Occurrence | undefined): number {
  if (occurrence?.value?.kind !== 'measure') {
    throw new Error('Expected a measure occurrence.');
  }
  return occurrence.value.value;
}

function codeOf(occurrence: Occurrence | undefined): string {
  if (occurrence?.value?.kind !== 'code') {
    throw new Error('Expected a code occurrence.');
  }
  return occurrence.value.code;
}

function expectClose(actual: number, expected: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(
    Math.max(1e-9, Math.abs(expected) * 1e-6)
  );
}

function expectDateParts(
  occurrence: Occurrence | undefined,
  text: string
): void {
  if (occurrence?.value?.kind !== 'temporal') {
    throw new Error('Expected a temporal occurrence.');
  }
  const value = occurrence.value;
  const match =
    /^(\d{4})[:-](\d{2})[:-](\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2}))?/.exec(text);
  if (!match) {
    throw new Error(`Unrecognised ExifTool date ${text}`);
  }
  expect(value.year).toBe(Number(match[1]));
  expect(value.month).toBe(Number(match[2]));
  expect(value.day).toBe(Number(match[3]));
  if (match[4] !== undefined) {
    expect(value.includesTime).toBe(true);
    expect(value.hour).toBe(Number(match[4]));
    expect(value.minute).toBe(Number(match[5]));
    expect(value.second).toBe(Number(match[6]));
  }
}

function expectTimeParts(
  occurrence: Occurrence | undefined,
  text: string
): void {
  if (occurrence?.value?.kind !== 'temporal') {
    throw new Error('Expected a temporal occurrence.');
  }
  const match = /^(\d{2}):(\d{2}):(\d{2})/.exec(text);
  if (!match) {
    throw new Error(`Unrecognised ExifTool time ${text}`);
  }
  expect(occurrence.value.includesTime).toBe(true);
  expect(occurrence.value.hour).toBe(Number(match[1]));
  expect(occurrence.value.minute).toBe(Number(match[2]));
  expect(occurrence.value.second).toBe(Number(match[3]));
}

interface Spec {
  field: FieldId;
  key: string;
  tag: string;
  kind: 'text' | 'list' | 'code' | 'measure' | 'date' | 'flash' | 'coord';
}

function compareFields(
  inspection: Inspection,
  read: ExifToolRead,
  specs: ReadonlyArray<Spec>
): void {
  const entries = entryMap(inspection);
  for (const spec of specs) {
    const occurrence = occurrenceWithEntryKey(
      inspection,
      spec.field,
      spec.key,
      entries
    );
    if (spec.kind === 'text') {
      expect(textOf(occurrence), spec.field).toBe(tagString(read, spec.tag));
    } else if (spec.kind === 'list') {
      if (occurrence?.value?.kind !== 'text-list') {
        throw new Error(`Expected a text list for ${spec.field}.`);
      }
      expect(occurrence.value.items[0]?.text, spec.field).toBe(
        tagString(read, spec.tag)
      );
    } else if (spec.kind === 'code') {
      expect(codeOf(occurrence), spec.field).toBe(
        String(Math.trunc(tagNumber(read, spec.tag)))
      );
    } else if (spec.kind === 'measure') {
      expectClose(measureOf(occurrence), tagNumber(read, spec.tag));
    } else if (spec.kind === 'date') {
      expectDateParts(occurrence, tagString(read, spec.tag));
    } else if (spec.kind === 'flash') {
      if (occurrence?.value?.kind !== 'flash') {
        throw new Error('Expected a flash occurrence.');
      }
      const code = tagNumber(read, spec.tag);
      expect(occurrence.value.fired).toBe((code & 1) === 1);
      const returnBits = (code >> 1) & 3;
      expect(occurrence.value.returnDetected).toBe(
        returnBits === 2 ? false : returnBits === 3 ? true : null
      );
      const modeBits = (code >> 3) & 3;
      expect(occurrence.value.mode).toBe(
        modeBits === 0
          ? 'unknown'
          : modeBits === 1
            ? 'on'
            : modeBits === 2
              ? 'off'
              : 'auto'
      );
      expect(occurrence.value.redEye).toBe((code & 0x40) !== 0);
    } else if (spec.kind === 'coord') {
      if (occurrence?.value?.kind !== 'coordinate') {
        throw new Error('Expected a coordinate occurrence.');
      }
      expectClose(occurrence.value.degrees, tagNumber(read, spec.tag));
    }
  }
}

function expectStructuralBits(
  inspection: Inspection,
  read: ExifToolRead,
  entryKey: string
): void {
  const occurrence = occurrenceWithEntryKey(
    inspection,
    'technical.bitsPerChannel',
    entryKey
  );
  if (occurrence?.value?.kind !== 'integer-list') {
    throw new Error('Expected the structural bits-per-channel occurrence.');
  }
  const bits = tagNumber(read, 'File:BitsPerSample');
  const components = tagNumber(read, 'File:ColorComponents');
  expect(occurrence.value.values).toEqual(
    Array.from({length: components}, () => bits)
  );
}

function expectIptcDateCreated(
  inspection: Inspection,
  read: ExifToolRead
): void {
  const occurrence = occurrenceWithEntryKey(
    inspection,
    'date.created',
    'iptc:2:55'
  );
  expectDateParts(occurrence, tagString(read, 'IPTC:DateCreated'));
  expectTimeParts(occurrence, tagString(read, 'IPTC:TimeCreated'));
  if (occurrence?.value?.kind === 'temporal') {
    expect(occurrence.value.zone).toBe('floating');
    expect(occurrence.value.utcOffsetMinutes).toBeNull();
  }
}

describe('JPEG inspection against ExifTool', () => {
  test('agrees on the rich synthetic EXIF, GPS and COM fixture', async () => {
    const read = await readWithExifToolNumeric(
      fixture('jpeg-baseline-exif-rich').filePath!
    );
    expect(read.version).toBe(PINNED_TOOLS.exiftool);
    const inspection = inspectFixture('jpeg-baseline-exif-rich');
    compareFields(inspection, read, [
      {
        field: 'camera.make',
        key: 'exif:IFD0/0x010F',
        tag: 'IFD0:Make',
        kind: 'text',
      },
      {
        field: 'camera.model',
        key: 'exif:IFD0/0x0110',
        tag: 'IFD0:Model',
        kind: 'text',
      },
      {
        field: 'camera.software',
        key: 'exif:IFD0/0x0131',
        tag: 'IFD0:Software',
        kind: 'text',
      },
      {
        field: 'lens.model',
        key: 'exif:ExifIFD/0xA434',
        tag: 'ExifIFD:LensModel',
        kind: 'text',
      },
      {
        field: 'lens.make',
        key: 'exif:ExifIFD/0xA433',
        tag: 'ExifIFD:LensMake',
        kind: 'text',
      },
      {
        field: 'camera.serialNumber',
        key: 'exif:ExifIFD/0xA431',
        tag: 'ExifIFD:SerialNumber',
        kind: 'text',
      },
      {
        field: 'exposure.shutterSpeed',
        key: 'exif:ExifIFD/0x829A',
        tag: 'ExifIFD:ExposureTime',
        kind: 'measure',
      },
      {
        field: 'exposure.aperture',
        key: 'exif:ExifIFD/0x829D',
        tag: 'ExifIFD:FNumber',
        kind: 'measure',
      },
      {
        field: 'exposure.iso',
        key: 'exif:ExifIFD/0x8827',
        tag: 'ExifIFD:ISO',
        kind: 'measure',
      },
      {
        field: 'lens.focalLength',
        key: 'exif:ExifIFD/0x920A',
        tag: 'ExifIFD:FocalLength',
        kind: 'measure',
      },
      {
        field: 'lens.focalLength35mm',
        key: 'exif:ExifIFD/0xA405',
        tag: 'ExifIFD:FocalLengthIn35mmFormat',
        kind: 'measure',
      },
      {
        field: 'exposure.flash',
        key: 'exif:ExifIFD/0x9209',
        tag: 'ExifIFD:Flash',
        kind: 'flash',
      },
      {
        field: 'exposure.whiteBalance',
        key: 'exif:ExifIFD/0xA403',
        tag: 'ExifIFD:WhiteBalance',
        kind: 'code',
      },
      {
        field: 'exposure.meteringMode',
        key: 'exif:ExifIFD/0x9207',
        tag: 'ExifIFD:MeteringMode',
        kind: 'code',
      },
      {
        field: 'exposure.mode',
        key: 'exif:ExifIFD/0xA402',
        tag: 'ExifIFD:ExposureMode',
        kind: 'code',
      },
      {
        field: 'exposure.digitalZoom',
        key: 'exif:ExifIFD/0xA404',
        tag: 'ExifIFD:DigitalZoomRatio',
        kind: 'measure',
      },
      {
        field: 'exposure.contrast',
        key: 'exif:ExifIFD/0xA408',
        tag: 'ExifIFD:Contrast',
        kind: 'code',
      },
      {
        field: 'exposure.saturation',
        key: 'exif:ExifIFD/0xA409',
        tag: 'ExifIFD:Saturation',
        kind: 'code',
      },
      {
        field: 'exposure.sharpness',
        key: 'exif:ExifIFD/0xA40A',
        tag: 'ExifIFD:Sharpness',
        kind: 'code',
      },
      {
        field: 'exposure.sceneType',
        key: 'exif:ExifIFD/0xA301',
        tag: 'ExifIFD:SceneType',
        kind: 'code',
      },
      {
        field: 'date.taken',
        key: 'exif:ExifIFD/0x9003',
        tag: 'ExifIFD:DateTimeOriginal',
        kind: 'date',
      },
      {
        field: 'date.created',
        key: 'exif:ExifIFD/0x9004',
        tag: 'ExifIFD:CreateDate',
        kind: 'date',
      },
      {
        field: 'date.modified',
        key: 'exif:IFD0/0x0132',
        tag: 'IFD0:ModifyDate',
        kind: 'date',
      },
      {
        field: 'description',
        key: 'exif:IFD0/0x010E',
        tag: 'IFD0:ImageDescription',
        kind: 'text',
      },
      {
        field: 'author',
        key: 'exif:IFD0/0x013B',
        tag: 'IFD0:Artist',
        kind: 'list',
      },
      {
        field: 'copyright',
        key: 'exif:IFD0/0x8298',
        tag: 'IFD0:Copyright',
        kind: 'text',
      },
      {
        field: 'comment',
        key: 'exif:ExifIFD/0x9286',
        tag: 'ExifIFD:UserComment',
        kind: 'text',
      },
      {
        field: 'comment',
        key: 'container:COM',
        tag: 'File:Comment',
        kind: 'text',
      },
      {
        field: 'technical.colorSpace',
        key: 'exif:ExifIFD/0xA001',
        tag: 'ExifIFD:ColorSpace',
        kind: 'code',
      },
      {
        field: 'technical.orientation',
        key: 'exif:IFD0/0x0112',
        tag: 'IFD0:Orientation',
        kind: 'code',
      },
      {
        field: 'technical.xResolution',
        key: 'exif:IFD0/0x011A',
        tag: 'IFD0:XResolution',
        kind: 'measure',
      },
      {
        field: 'technical.yResolution',
        key: 'exif:IFD0/0x011B',
        tag: 'IFD0:YResolution',
        kind: 'measure',
      },
      {
        field: 'technical.xResolution',
        key: 'exif:IFD1/0x011A',
        tag: 'IFD1:XResolution',
        kind: 'measure',
      },
      {
        field: 'technical.yResolution',
        key: 'exif:IFD1/0x011B',
        tag: 'IFD1:YResolution',
        kind: 'measure',
      },
      {
        field: 'lens.serialNumber',
        key: 'exif:ExifIFD/0xA435',
        tag: 'ExifIFD:LensSerialNumber',
        kind: 'text',
      },
      {
        field: 'exposure.exposureProgram',
        key: 'exif:ExifIFD/0x8822',
        tag: 'ExifIFD:ExposureProgram',
        kind: 'code',
      },
      {
        field: 'exposure.sceneCaptureType',
        key: 'exif:ExifIFD/0xA406',
        tag: 'ExifIFD:SceneCaptureType',
        kind: 'code',
      },
      {
        field: 'gps.latitude',
        key: 'exif:GPS/0x0002',
        tag: 'GPS:GPSLatitude',
        kind: 'coord',
      },
      {
        field: 'gps.longitude',
        key: 'exif:GPS/0x0004',
        tag: 'GPS:GPSLongitude',
        kind: 'coord',
      },
      {
        field: 'gps.altitude',
        key: 'exif:GPS/0x0006',
        tag: 'GPS:GPSAltitude',
        kind: 'measure',
      },
    ]);
    expectDateParts(
      occurrenceWithEntryKey(inspection, 'gps.date', 'exif:GPS/0x001D'),
      tagString(read, 'GPS:GPSDateStamp')
    );
    expectTimeParts(
      occurrenceWithEntryKey(inspection, 'gps.time', 'exif:GPS/0x0007'),
      tagString(read, 'GPS:GPSTimeStamp')
    );
    expectStructuralBits(inspection, read, 'container:SOF0/precision');
  });

  test('agrees on the realistic Canon camera EXIF and XMP fields', async () => {
    const read = await readWithExifToolNumeric(
      fixture('jpeg-camera-canon-eos-600d').filePath!
    );
    const inspection = inspectFixture('jpeg-camera-canon-eos-600d');
    compareFields(inspection, read, [
      {
        field: 'camera.make',
        key: 'exif:IFD0/0x010F',
        tag: 'IFD0:Make',
        kind: 'text',
      },
      {
        field: 'camera.model',
        key: 'exif:IFD0/0x0110',
        tag: 'IFD0:Model',
        kind: 'text',
      },
      {
        field: 'camera.software',
        key: 'exif:IFD0/0x0131',
        tag: 'IFD0:Software',
        kind: 'text',
      },
      {
        field: 'camera.software',
        key: 'xmp:http://ns.adobe.com/tiff/1.0/|Software',
        tag: 'XMP-tiff:Software',
        kind: 'text',
      },
      {
        field: 'camera.software',
        key: 'xmp:http://ns.adobe.com/xap/1.0/|CreatorTool',
        tag: 'XMP-xmp:CreatorTool',
        kind: 'text',
      },
      {
        field: 'lens.model',
        key: 'exif:ExifIFD/0xA434',
        tag: 'ExifIFD:LensModel',
        kind: 'text',
      },
      {
        field: 'camera.serialNumber',
        key: 'exif:ExifIFD/0xA431',
        tag: 'ExifIFD:SerialNumber',
        kind: 'text',
      },
      {
        field: 'lens.serialNumber',
        key: 'exif:ExifIFD/0xA435',
        tag: 'ExifIFD:LensSerialNumber',
        kind: 'text',
      },
      {
        field: 'exposure.shutterSpeed',
        key: 'exif:ExifIFD/0x829A',
        tag: 'ExifIFD:ExposureTime',
        kind: 'measure',
      },
      {
        field: 'exposure.shutterSpeed',
        key: 'exif:ExifIFD/0x9201',
        tag: 'ExifIFD:ShutterSpeedValue',
        kind: 'measure',
      },
      {
        field: 'exposure.aperture',
        key: 'exif:ExifIFD/0x829D',
        tag: 'ExifIFD:FNumber',
        kind: 'measure',
      },
      {
        field: 'exposure.aperture',
        key: 'exif:ExifIFD/0x9202',
        tag: 'ExifIFD:ApertureValue',
        kind: 'measure',
      },
      {
        field: 'exposure.iso',
        key: 'exif:ExifIFD/0x8827',
        tag: 'ExifIFD:ISO',
        kind: 'measure',
      },
      {
        field: 'lens.focalLength',
        key: 'exif:ExifIFD/0x920A',
        tag: 'ExifIFD:FocalLength',
        kind: 'measure',
      },
      {
        field: 'exposure.flash',
        key: 'exif:ExifIFD/0x9209',
        tag: 'ExifIFD:Flash',
        kind: 'flash',
      },
      {
        field: 'exposure.whiteBalance',
        key: 'exif:ExifIFD/0xA403',
        tag: 'ExifIFD:WhiteBalance',
        kind: 'code',
      },
      {
        field: 'exposure.meteringMode',
        key: 'exif:ExifIFD/0x9207',
        tag: 'ExifIFD:MeteringMode',
        kind: 'code',
      },
      {
        field: 'exposure.mode',
        key: 'exif:ExifIFD/0xA402',
        tag: 'ExifIFD:ExposureMode',
        kind: 'code',
      },
      {
        field: 'technical.colorSpace',
        key: 'exif:ExifIFD/0xA001',
        tag: 'ExifIFD:ColorSpace',
        kind: 'code',
      },
      {
        field: 'technical.orientation',
        key: 'exif:IFD0/0x0112',
        tag: 'IFD0:Orientation',
        kind: 'code',
      },
      {
        field: 'technical.orientation',
        key: 'xmp:http://ns.adobe.com/tiff/1.0/|Orientation',
        tag: 'XMP-tiff:Orientation',
        kind: 'code',
      },
      {
        field: 'technical.xResolution',
        key: 'exif:IFD0/0x011A',
        tag: 'IFD0:XResolution',
        kind: 'measure',
      },
      {
        field: 'technical.yResolution',
        key: 'exif:IFD0/0x011B',
        tag: 'IFD0:YResolution',
        kind: 'measure',
      },
      {
        field: 'date.taken',
        key: 'exif:ExifIFD/0x9003',
        tag: 'ExifIFD:DateTimeOriginal',
        kind: 'date',
      },
      {
        field: 'date.created',
        key: 'exif:ExifIFD/0x9004',
        tag: 'ExifIFD:CreateDate',
        kind: 'date',
      },
      {
        field: 'date.modified',
        key: 'exif:IFD0/0x0132',
        tag: 'IFD0:ModifyDate',
        kind: 'date',
      },
      {
        field: 'author',
        key: 'exif:IFD0/0x013B',
        tag: 'IFD0:Artist',
        kind: 'list',
      },
      {
        field: 'copyright',
        key: 'exif:IFD0/0x8298',
        tag: 'IFD0:Copyright',
        kind: 'text',
      },
      {
        field: 'exposure.sensitivityType',
        key: 'exif:ExifIFD/0x8830',
        tag: 'ExifIFD:SensitivityType',
        kind: 'code',
      },
      {
        field: 'exposure.recommendedExposureIndex',
        key: 'exif:ExifIFD/0x8832',
        tag: 'ExifIFD:RecommendedExposureIndex',
        kind: 'measure',
      },
      {
        field: 'exposure.exposureProgram',
        key: 'exif:ExifIFD/0x8822',
        tag: 'ExifIFD:ExposureProgram',
        kind: 'code',
      },
      {
        field: 'exposure.sceneCaptureType',
        key: 'exif:ExifIFD/0xA406',
        tag: 'ExifIFD:SceneCaptureType',
        kind: 'code',
      },
    ]);
    expectStructuralBits(inspection, read, 'container:SOF0/precision');
  });

  test('agrees on the realistic phone EXIF, XMP and IPTC fields', async () => {
    const read = await readWithExifToolNumeric(
      fixture('jpeg-phone-iphone-7-plus').filePath!
    );
    const inspection = inspectFixture('jpeg-phone-iphone-7-plus');
    compareFields(inspection, read, [
      {
        field: 'camera.make',
        key: 'exif:IFD0/0x010F',
        tag: 'IFD0:Make',
        kind: 'text',
      },
      {
        field: 'camera.model',
        key: 'exif:IFD0/0x0110',
        tag: 'IFD0:Model',
        kind: 'text',
      },
      {
        field: 'camera.software',
        key: 'exif:IFD0/0x0131',
        tag: 'IFD0:Software',
        kind: 'text',
      },
      {
        field: 'camera.software',
        key: 'xmp:http://ns.adobe.com/xap/1.0/|CreatorTool',
        tag: 'XMP-xmp:CreatorTool',
        kind: 'text',
      },
      {
        field: 'lens.model',
        key: 'exif:ExifIFD/0xA434',
        tag: 'ExifIFD:LensModel',
        kind: 'text',
      },
      {
        field: 'lens.make',
        key: 'exif:ExifIFD/0xA433',
        tag: 'ExifIFD:LensMake',
        kind: 'text',
      },
      {
        field: 'exposure.shutterSpeed',
        key: 'exif:ExifIFD/0x829A',
        tag: 'ExifIFD:ExposureTime',
        kind: 'measure',
      },
      {
        field: 'exposure.shutterSpeed',
        key: 'exif:ExifIFD/0x9201',
        tag: 'ExifIFD:ShutterSpeedValue',
        kind: 'measure',
      },
      {
        field: 'exposure.aperture',
        key: 'exif:ExifIFD/0x829D',
        tag: 'ExifIFD:FNumber',
        kind: 'measure',
      },
      {
        field: 'exposure.aperture',
        key: 'exif:ExifIFD/0x9202',
        tag: 'ExifIFD:ApertureValue',
        kind: 'measure',
      },
      {
        field: 'exposure.iso',
        key: 'exif:ExifIFD/0x8827',
        tag: 'ExifIFD:ISO',
        kind: 'measure',
      },
      {
        field: 'lens.focalLength',
        key: 'exif:ExifIFD/0x920A',
        tag: 'ExifIFD:FocalLength',
        kind: 'measure',
      },
      {
        field: 'lens.focalLength35mm',
        key: 'exif:ExifIFD/0xA405',
        tag: 'ExifIFD:FocalLengthIn35mmFormat',
        kind: 'measure',
      },
      {
        field: 'exposure.flash',
        key: 'exif:ExifIFD/0x9209',
        tag: 'ExifIFD:Flash',
        kind: 'flash',
      },
      {
        field: 'exposure.whiteBalance',
        key: 'exif:ExifIFD/0xA403',
        tag: 'ExifIFD:WhiteBalance',
        kind: 'code',
      },
      {
        field: 'exposure.meteringMode',
        key: 'exif:ExifIFD/0x9207',
        tag: 'ExifIFD:MeteringMode',
        kind: 'code',
      },
      {
        field: 'exposure.mode',
        key: 'exif:ExifIFD/0xA402',
        tag: 'ExifIFD:ExposureMode',
        kind: 'code',
      },
      {
        field: 'exposure.sceneType',
        key: 'exif:ExifIFD/0xA301',
        tag: 'ExifIFD:SceneType',
        kind: 'code',
      },
      {
        field: 'technical.colorSpace',
        key: 'exif:ExifIFD/0xA001',
        tag: 'ExifIFD:ColorSpace',
        kind: 'code',
      },
      {
        field: 'technical.xResolution',
        key: 'exif:IFD0/0x011A',
        tag: 'IFD0:XResolution',
        kind: 'measure',
      },
      {
        field: 'technical.yResolution',
        key: 'exif:IFD0/0x011B',
        tag: 'IFD0:YResolution',
        kind: 'measure',
      },
      {
        field: 'date.taken',
        key: 'exif:ExifIFD/0x9003',
        tag: 'ExifIFD:DateTimeOriginal',
        kind: 'date',
      },
      {
        field: 'date.created',
        key: 'exif:ExifIFD/0x9004',
        tag: 'ExifIFD:CreateDate',
        kind: 'date',
      },
      {
        field: 'date.created',
        key: 'xmp:http://ns.adobe.com/xap/1.0/|CreateDate',
        tag: 'XMP-xmp:CreateDate',
        kind: 'date',
      },
      {
        field: 'date.modified',
        key: 'exif:IFD0/0x0132',
        tag: 'IFD0:ModifyDate',
        kind: 'date',
      },
      {
        field: 'date.modified',
        key: 'xmp:http://ns.adobe.com/xap/1.0/|ModifyDate',
        tag: 'XMP-xmp:ModifyDate',
        kind: 'date',
      },
      {
        field: 'exposure.exposureProgram',
        key: 'exif:ExifIFD/0x8822',
        tag: 'ExifIFD:ExposureProgram',
        kind: 'code',
      },
      {
        field: 'exposure.sceneCaptureType',
        key: 'exif:ExifIFD/0xA406',
        tag: 'ExifIFD:SceneCaptureType',
        kind: 'code',
      },
    ]);
    expectIptcDateCreated(inspection, read);
    expectStructuralBits(inspection, read, 'container:SOF0/precision');
  });

  test('agrees on the realistic ImageMagick EXIF, XMP, IPTC and COM fields', async () => {
    const read = await readWithExifToolNumeric(
      fixture('jpeg-imagemagick-photo').filePath!
    );
    const inspection = inspectFixture('jpeg-imagemagick-photo');
    compareFields(inspection, read, [
      {
        field: 'camera.make',
        key: 'exif:IFD0/0x010F',
        tag: 'IFD0:Make',
        kind: 'text',
      },
      {
        field: 'camera.model',
        key: 'exif:IFD0/0x0110',
        tag: 'IFD0:Model',
        kind: 'text',
      },
      {
        field: 'camera.software',
        key: 'exif:IFD0/0x0131',
        tag: 'IFD0:Software',
        kind: 'text',
      },
      {
        field: 'camera.software',
        key: 'xmp:http://ns.adobe.com/xap/1.0/|CreatorTool',
        tag: 'XMP-xmp:CreatorTool',
        kind: 'text',
      },
      {
        field: 'lens.model',
        key: 'exif:ExifIFD/0xA434',
        tag: 'ExifIFD:LensModel',
        kind: 'text',
      },
      {
        field: 'lens.make',
        key: 'exif:ExifIFD/0xA433',
        tag: 'ExifIFD:LensMake',
        kind: 'text',
      },
      {
        field: 'exposure.shutterSpeed',
        key: 'exif:ExifIFD/0x829A',
        tag: 'ExifIFD:ExposureTime',
        kind: 'measure',
      },
      {
        field: 'exposure.shutterSpeed',
        key: 'exif:ExifIFD/0x9201',
        tag: 'ExifIFD:ShutterSpeedValue',
        kind: 'measure',
      },
      {
        field: 'exposure.aperture',
        key: 'exif:ExifIFD/0x829D',
        tag: 'ExifIFD:FNumber',
        kind: 'measure',
      },
      {
        field: 'exposure.aperture',
        key: 'exif:ExifIFD/0x9202',
        tag: 'ExifIFD:ApertureValue',
        kind: 'measure',
      },
      {
        field: 'exposure.iso',
        key: 'exif:ExifIFD/0x8827',
        tag: 'ExifIFD:ISO',
        kind: 'measure',
      },
      {
        field: 'lens.focalLength',
        key: 'exif:ExifIFD/0x920A',
        tag: 'ExifIFD:FocalLength',
        kind: 'measure',
      },
      {
        field: 'lens.focalLength35mm',
        key: 'exif:ExifIFD/0xA405',
        tag: 'ExifIFD:FocalLengthIn35mmFormat',
        kind: 'measure',
      },
      {
        field: 'exposure.flash',
        key: 'exif:ExifIFD/0x9209',
        tag: 'ExifIFD:Flash',
        kind: 'flash',
      },
      {
        field: 'exposure.whiteBalance',
        key: 'exif:ExifIFD/0xA403',
        tag: 'ExifIFD:WhiteBalance',
        kind: 'code',
      },
      {
        field: 'exposure.meteringMode',
        key: 'exif:ExifIFD/0x9207',
        tag: 'ExifIFD:MeteringMode',
        kind: 'code',
      },
      {
        field: 'exposure.mode',
        key: 'exif:ExifIFD/0xA402',
        tag: 'ExifIFD:ExposureMode',
        kind: 'code',
      },
      {
        field: 'exposure.sceneType',
        key: 'exif:ExifIFD/0xA301',
        tag: 'ExifIFD:SceneType',
        kind: 'code',
      },
      {
        field: 'technical.colorSpace',
        key: 'exif:ExifIFD/0xA001',
        tag: 'ExifIFD:ColorSpace',
        kind: 'code',
      },
      {
        field: 'technical.orientation',
        key: 'exif:IFD0/0x0112',
        tag: 'IFD0:Orientation',
        kind: 'code',
      },
      {
        field: 'technical.xResolution',
        key: 'exif:IFD0/0x011A',
        tag: 'IFD0:XResolution',
        kind: 'measure',
      },
      {
        field: 'technical.yResolution',
        key: 'exif:IFD0/0x011B',
        tag: 'IFD0:YResolution',
        kind: 'measure',
      },
      {
        field: 'date.taken',
        key: 'exif:ExifIFD/0x9003',
        tag: 'ExifIFD:DateTimeOriginal',
        kind: 'date',
      },
      {
        field: 'date.created',
        key: 'exif:ExifIFD/0x9004',
        tag: 'ExifIFD:CreateDate',
        kind: 'date',
      },
      {
        field: 'date.created',
        key: 'xmp:http://ns.adobe.com/xap/1.0/|CreateDate',
        tag: 'XMP-xmp:CreateDate',
        kind: 'date',
      },
      {
        field: 'date.modified',
        key: 'exif:IFD0/0x0132',
        tag: 'IFD0:ModifyDate',
        kind: 'date',
      },
      {
        field: 'date.modified',
        key: 'xmp:http://ns.adobe.com/xap/1.0/|ModifyDate',
        tag: 'XMP-xmp:ModifyDate',
        kind: 'date',
      },
      {
        field: 'description',
        key: 'exif:IFD0/0x010E',
        tag: 'IFD0:ImageDescription',
        kind: 'text',
      },
      {
        field: 'description',
        key: 'xmp:http://purl.org/dc/elements/1.1/|description',
        tag: 'XMP-dc:Description',
        kind: 'text',
      },
      {
        field: 'author',
        key: 'exif:IFD0/0x013B',
        tag: 'IFD0:Artist',
        kind: 'list',
      },
      {
        field: 'comment',
        key: 'container:COM',
        tag: 'File:Comment',
        kind: 'text',
      },
      {
        field: 'exposure.exposureProgram',
        key: 'exif:ExifIFD/0x8822',
        tag: 'ExifIFD:ExposureProgram',
        kind: 'code',
      },
      {
        field: 'exposure.sceneCaptureType',
        key: 'exif:ExifIFD/0xA406',
        tag: 'ExifIFD:SceneCaptureType',
        kind: 'code',
      },
    ]);
    expectIptcDateCreated(inspection, read);
    expectStructuralBits(inspection, read, 'container:SOF0/precision');
  });

  test('agrees on the progressive XMP, IPTC and repeated COM fixture', async () => {
    const read = await readWithExifToolNumeric(
      fixture('jpeg-progressive-xmp-iptc-com').filePath!
    );
    const inspection = inspectFixture('jpeg-progressive-xmp-iptc-com');
    compareFields(inspection, read, [
      {
        field: 'camera.make',
        key: 'xmp:http://ns.adobe.com/tiff/1.0/|Make',
        tag: 'XMP-tiff:Make',
        kind: 'text',
      },
      {
        field: 'camera.model',
        key: 'xmp:http://ns.adobe.com/tiff/1.0/|Model',
        tag: 'XMP-tiff:Model',
        kind: 'text',
      },
      {
        field: 'camera.software',
        key: 'xmp:http://ns.adobe.com/xap/1.0/|CreatorTool',
        tag: 'XMP-xmp:CreatorTool',
        kind: 'text',
      },
      {
        field: 'description',
        key: 'xmp:http://purl.org/dc/elements/1.1/|description',
        tag: 'XMP-dc:Description',
        kind: 'text',
      },
      {
        field: 'description',
        key: 'iptc:2:120',
        tag: 'IPTC:Caption-Abstract',
        kind: 'text',
      },
      {
        field: 'author',
        key: 'xmp:http://purl.org/dc/elements/1.1/|creator',
        tag: 'XMP-dc:Creator',
        kind: 'list',
      },
      {field: 'author', key: 'iptc:2:80', tag: 'IPTC:By-line', kind: 'list'},
      {
        field: 'copyright',
        key: 'xmp:http://purl.org/dc/elements/1.1/|rights',
        tag: 'XMP-dc:Rights',
        kind: 'text',
      },
      {
        field: 'copyright',
        key: 'iptc:2:116',
        tag: 'IPTC:CopyrightNotice',
        kind: 'text',
      },
      {
        field: 'comment',
        key: 'xmp:http://ns.adobe.com/exif/1.0/|UserComment',
        tag: 'XMP-exif:UserComment',
        kind: 'text',
      },
      {
        field: 'comment',
        key: 'container:COM',
        tag: 'File:Comment',
        kind: 'text',
      },
      {
        field: 'date.created',
        key: 'xmp:http://ns.adobe.com/xap/1.0/|CreateDate',
        tag: 'XMP-xmp:CreateDate',
        kind: 'date',
      },
      {
        field: 'date.modified',
        key: 'xmp:http://ns.adobe.com/xap/1.0/|ModifyDate',
        tag: 'XMP-xmp:ModifyDate',
        kind: 'date',
      },
    ]);
    expectStructuralBits(inspection, read, 'container:SOF2/precision');
  });

  test('agrees on conflicting copies across EXIF, XMP, IPTC and COM', async () => {
    const read = await readWithExifToolNumeric(
      fixture('jpeg-baseline-conflicting-copies').filePath!
    );
    const inspection = inspectFixture('jpeg-baseline-conflicting-copies');
    compareFields(inspection, read, [
      {
        field: 'camera.make',
        key: 'exif:IFD0/0x010F',
        tag: 'IFD0:Make',
        kind: 'text',
      },
      {
        field: 'camera.make',
        key: 'xmp:http://ns.adobe.com/tiff/1.0/|Make',
        tag: 'XMP-tiff:Make',
        kind: 'text',
      },
      {
        field: 'camera.model',
        key: 'exif:IFD0/0x0110',
        tag: 'IFD0:Model',
        kind: 'text',
      },
      {
        field: 'camera.model',
        key: 'xmp:http://ns.adobe.com/tiff/1.0/|Model',
        tag: 'XMP-tiff:Model',
        kind: 'text',
      },
      {
        field: 'camera.software',
        key: 'exif:IFD0/0x0131',
        tag: 'IFD0:Software',
        kind: 'text',
      },
      {
        field: 'camera.software',
        key: 'xmp:http://ns.adobe.com/tiff/1.0/|Software',
        tag: 'XMP-tiff:Software',
        kind: 'text',
      },
      {
        field: 'camera.software',
        key: 'xmp:http://ns.adobe.com/xap/1.0/|CreatorTool',
        tag: 'XMP-xmp:CreatorTool',
        kind: 'text',
      },
      {
        field: 'description',
        key: 'exif:IFD0/0x010E',
        tag: 'IFD0:ImageDescription',
        kind: 'text',
      },
      {
        field: 'description',
        key: 'xmp:http://purl.org/dc/elements/1.1/|description',
        tag: 'XMP-dc:Description',
        kind: 'text',
      },
      {
        field: 'description',
        key: 'iptc:2:120',
        tag: 'IPTC:Caption-Abstract',
        kind: 'text',
      },
      {
        field: 'author',
        key: 'exif:IFD0/0x013B',
        tag: 'IFD0:Artist',
        kind: 'list',
      },
      {
        field: 'author',
        key: 'xmp:http://purl.org/dc/elements/1.1/|creator',
        tag: 'XMP-dc:Creator',
        kind: 'list',
      },
      {field: 'author', key: 'iptc:2:80', tag: 'IPTC:By-line', kind: 'list'},
      {
        field: 'copyright',
        key: 'exif:IFD0/0x8298',
        tag: 'IFD0:Copyright',
        kind: 'text',
      },
      {
        field: 'copyright',
        key: 'xmp:http://purl.org/dc/elements/1.1/|rights',
        tag: 'XMP-dc:Rights',
        kind: 'text',
      },
      {
        field: 'copyright',
        key: 'iptc:2:116',
        tag: 'IPTC:CopyrightNotice',
        kind: 'text',
      },
      {
        field: 'comment',
        key: 'exif:ExifIFD/0x9286',
        tag: 'ExifIFD:UserComment',
        kind: 'text',
      },
      {
        field: 'comment',
        key: 'xmp:http://ns.adobe.com/exif/1.0/|UserComment',
        tag: 'XMP-exif:UserComment',
        kind: 'text',
      },
      {
        field: 'comment',
        key: 'container:COM',
        tag: 'File:Comment',
        kind: 'text',
      },
      {
        field: 'technical.orientation',
        key: 'exif:IFD0/0x0112',
        tag: 'IFD0:Orientation',
        kind: 'code',
      },
      {
        field: 'technical.orientation',
        key: 'xmp:http://ns.adobe.com/tiff/1.0/|Orientation',
        tag: 'XMP-tiff:Orientation',
        kind: 'code',
      },
      {
        field: 'date.taken',
        key: 'exif:ExifIFD/0x9003',
        tag: 'ExifIFD:DateTimeOriginal',
        kind: 'date',
      },
    ]);
    expectStructuralBits(inspection, read, 'container:SOF0/precision');
  });

  test('agrees on little-endian MPF preview and auxiliary records', async () => {
    const fixtureRecord = fixture('jpeg-carriers-comprehensive');
    const directory = join(
      REPOSITORY_ROOT,
      '.temp',
      `mpf-exiftool-${String(Date.now())}`
    );
    mkdirSync(directory, {recursive: true});
    try {
      const filePath = join(directory, 'comprehensive.jpg');
      writeFileSync(filePath, fixtureRecord.bytes);
      const read = await readWithExifToolNumeric(filePath);
      expect(read.version).toBe(PINNED_TOOLS.exiftool);
      const parsed = parseJpeg(fixtureRecord.bytes);
      if (!parsed.ok) {
        throw new Error(parsed.error.message);
      }
      const mpfMarker = parsed.value.markers.find(
        (marker) =>
          marker.marker === 0xe2 &&
          marker.hasLength &&
          marker.payload.byteLength >= 4 &&
          marker.payload[0] === 0x4d &&
          marker.payload[1] === 0x50 &&
          marker.payload[2] === 0x46 &&
          marker.payload[3] === 0
      );
      if (!mpfMarker) {
        throw new Error('MPF APP2 marker was not found.');
      }
      const mpEndianStart = mpfMarker.payloadStart + 4;
      const inspection = inspectFixture('jpeg-carriers-comprehensive');
      const records = mpfRecords(inspection);
      expect(records).toHaveLength(3);
      records.forEach((record, index) => {
        const prefix = `MPImage${String(index + 1)}:`;
        expect(record.type, prefix).toBe(
          tagNumber(read, `${prefix}MPImageType`)
        );
        expect(record.format, prefix).toBe(
          tagNumber(read, `${prefix}MPImageFormat`)
        );
        expect(record.flags, prefix).toBe(
          tagNumber(read, `${prefix}MPImageFlags`)
        );
        expect(record.length, prefix).toBe(
          tagNumber(read, `${prefix}MPImageLength`)
        );
        expect(
          record.start === 0 ? 0 : mpEndianStart + record.start,
          prefix
        ).toBe(tagNumber(read, `${prefix}MPImageStart`));
      });
      expect(records.slice(1).map((record) => record.type)).toEqual([
        0x01_00_01, 0x05_00_00,
      ]);
    } finally {
      rmSync(directory, {recursive: true, force: true});
    }
  });
});
