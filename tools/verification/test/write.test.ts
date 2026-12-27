import {mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {describe, expect, test} from 'vite-plus/test';

import {makeOccurrenceId} from '../../../packages/library/src/core/ids.ts';
import {
  applyPlanWithAdapter,
  planEditWithAdapter,
} from '../../../packages/library/src/core/api.ts';
import {JPEG_ADAPTER} from '../../../packages/library/src/formats/jpeg-adapter.ts';
import {inspectJpeg} from '../../../packages/library/src/formats/jpeg-inspect.ts';
import {REPOSITORY_ROOT, loadFixtures} from '../src/fixtures.ts';
import {PINNED_TOOLS} from '../src/pins.ts';
import type {JsonValue} from '../src/json.ts';
import {
  decodeWithPillow,
  decodeWithSharp,
  readWithExifToolNumeric,
} from '../src/readers.ts';

const loaded = loadFixtures();
const fixtures = new Map(
  loaded.fixtures.map((fixture) => [fixture.record.id, fixture])
);

function fixture(id: string) {
  const found = fixtures.get(id);
  if (!found) {
    throw new Error(`Fixture ${id} is missing.`);
  }
  return found;
}

function numericTag(tags: Record<string, JsonValue>, key: string): number {
  const value = tags[key];
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  throw new Error(`ExifTool tag ${key} is not numeric: ${String(value)}`);
}

describe('JPEG EXIF writes against independent readers', () => {
  test('keeps decoded pixels equal and ExifTool agrees on the new EXIF values', async () => {
    const record = fixture('jpeg-imagemagick-photo');
    const input = record.bytes;
    const inspected = inspectJpeg(input);
    if (!inspected.ok) {
      throw new Error(inspected.error.message);
    }
    const root = inspected.value.subjects[0]!;
    const makeOccurrence = root.fields.find(
      (view) => view.field === 'camera.make'
    )?.occurrences[0];
    const modelOccurrence = root.fields.find(
      (view) => view.field === 'camera.model'
    )?.occurrences[0];
    const isoOccurrence = root.fields.find(
      (view) => view.field === 'exposure.iso'
    )?.occurrences[0];
    expect(makeOccurrence).toBeDefined();
    expect(modelOccurrence).toBeDefined();
    expect(isoOccurrence).toBeDefined();
    const planned = await planEditWithAdapter(
      input,
      {
        changes: [
          {op: 'set', field: 'camera.make', value: 'Verification Camera'},
          {op: 'set', field: 'camera.model', value: 'Verification Model'},
          {op: 'set', field: 'exposure.iso', value: 400},
        ],
      },
      undefined,
      JPEG_ADAPTER
    );
    if (!planned.ok) {
      throw new Error(`${planned.error.code} ${planned.error.message}`);
    }
    expect(planned.value.applicable).toBe(true);
    const applied = await applyPlanWithAdapter(
      input,
      planned.value,
      undefined,
      JPEG_ADAPTER
    );
    if (!applied.ok) {
      throw new Error(`${applied.error.code} ${applied.error.message}`);
    }
    const output = applied.value.output;
    const selected = inspectJpeg(output);
    if (!selected.ok) {
      throw new Error(selected.error.message);
    }
    const rootAfter = selected.value.subjects[0]!;
    expect(
      rootAfter.fields.find((view) => view.field === 'camera.make')
        ?.occurrences[0]?.value
    ).toEqual({kind: 'text', text: 'Verification Camera'});
    expect(
      rootAfter.fields.find((view) => view.field === 'camera.model')
        ?.occurrences[0]?.value
    ).toEqual({kind: 'text', text: 'Verification Model'});
    expect(
      rootAfter.fields.find((view) => view.field === 'exposure.iso')
        ?.occurrences[0]?.value
    ).toMatchObject({kind: 'measure', value: 400, unit: 'ISO'});
    expect(
      rootAfter.fields.find((view) => view.field === 'camera.make')
        ?.occurrences[0]?.id
    ).toBe(
      makeOccurrenceId('root', 'camera.make', 'jpeg:app1:exif:1/ifd0/0x010F')
    );

    const directory = join(
      REPOSITORY_ROOT,
      '.temp',
      `jpeg-write-oracle-${String(Date.now())}`
    );
    mkdirSync(directory, {recursive: true});
    try {
      const beforePath = join(directory, 'before.jpg');
      const afterPath = join(directory, 'after.jpg');
      writeFileSync(beforePath, input);
      writeFileSync(afterPath, output);
      const sharpBefore = await decodeWithSharp(beforePath, {
        applyOrientation: false,
      });
      const sharpAfter = await decodeWithSharp(afterPath, {
        applyOrientation: false,
      });
      expect(sharpBefore.version).toBe(PINNED_TOOLS.sharp);
      expect(sharpAfter.version).toBe(PINNED_TOOLS.sharp);
      expect(sharpBefore.libvips).toBe(PINNED_TOOLS.libvips);
      expect(sharpAfter.width).toBe(sharpBefore.width);
      expect(sharpAfter.height).toBe(sharpBefore.height);
      expect(sharpAfter.channels).toBe(sharpBefore.channels);
      expect(sharpAfter.pixelSha256).toBe(sharpBefore.pixelSha256);
      const pillowBefore = await decodeWithPillow(beforePath, {
        applyOrientation: false,
      });
      const pillowAfter = await decodeWithPillow(afterPath, {
        applyOrientation: false,
      });
      expect(pillowBefore.version).toBe(PINNED_TOOLS.pillow);
      expect(pillowAfter.version).toBe(PINNED_TOOLS.pillow);
      expect(pillowAfter.width).toBe(pillowBefore.width);
      expect(pillowAfter.height).toBe(pillowBefore.height);
      expect(pillowAfter.pixelSha256).toBe(pillowBefore.pixelSha256);
      expect(pillowAfter.pixelSha256).toBe(sharpAfter.pixelSha256);

      const beforeRead = await readWithExifToolNumeric(beforePath);
      const afterRead = await readWithExifToolNumeric(afterPath);
      expect(afterRead.version).toBe(PINNED_TOOLS.exiftool);
      expect(beforeRead.tags['IFD0:Make']).toBe('ImageMagick Fixture');
      expect(afterRead.tags['IFD0:Make']).toBe('Verification Camera');
      expect(beforeRead.tags['IFD0:Model']).toBe('Magick Photo');
      expect(afterRead.tags['IFD0:Model']).toBe('Verification Model');
      expect(numericTag(beforeRead.tags, 'ExifIFD:ISO')).toBe(20);
      expect(numericTag(afterRead.tags, 'ExifIFD:ISO')).toBe(400);
      expect(afterRead.tags['IFD0:Orientation']).toBe(
        beforeRead.tags['IFD0:Orientation']
      );
    } finally {
      rmSync(directory, {recursive: true, force: true});
    }
  });

  test('agrees with ExifTool on XMP, IPTC and COM edits while pixels stay equal', async () => {
    const record = fixture('jpeg-progressive-xmp-iptc-com');
    const input = record.bytes;
    const planned = await planEditWithAdapter(
      input,
      {
        changes: [
          {op: 'set', field: 'camera.make', value: 'Oracle Camera'},
          {op: 'set', field: 'copyright', value: 'Oracle Copyright'},
          {op: 'delete', field: 'comment'},
        ],
      },
      undefined,
      JPEG_ADAPTER
    );
    if (!planned.ok) {
      throw new Error(`${planned.error.code} ${planned.error.message}`);
    }
    expect(planned.value.applicable).toBe(true);
    const applied = await applyPlanWithAdapter(
      input,
      planned.value,
      undefined,
      JPEG_ADAPTER
    );
    if (!applied.ok) {
      throw new Error(`${applied.error.code} ${applied.error.message}`);
    }
    const output = applied.value.output;
    const inspected = inspectJpeg(output);
    if (!inspected.ok) {
      throw new Error(inspected.error.message);
    }
    const fields = inspected.value.subjects[0]!.fields;
    expect(
      fields.find((view) => view.field === 'camera.make')?.occurrences
    ).toMatchObject([{value: {kind: 'text', text: 'Oracle Camera'}}]);
    expect(
      fields.find((view) => view.field === 'comment')?.occurrences ?? []
    ).toEqual([]);
    const directory = join(
      REPOSITORY_ROOT,
      '.temp',
      `jpeg-write-xmp-oracle-${String(Date.now())}`
    );
    mkdirSync(directory, {recursive: true});
    try {
      const beforePath = join(directory, 'before.jpg');
      const afterPath = join(directory, 'after.jpg');
      writeFileSync(beforePath, input);
      writeFileSync(afterPath, output);
      const sharpBefore = await decodeWithSharp(beforePath, {
        applyOrientation: false,
      });
      const sharpAfter = await decodeWithSharp(afterPath, {
        applyOrientation: false,
      });
      expect(sharpAfter.pixelSha256).toBe(sharpBefore.pixelSha256);
      const pillowBefore = await decodeWithPillow(beforePath, {
        applyOrientation: false,
      });
      const pillowAfter = await decodeWithPillow(afterPath, {
        applyOrientation: false,
      });
      expect(pillowAfter.pixelSha256).toBe(pillowBefore.pixelSha256);
      expect(sharpAfter.pixelSha256).toBe(pillowAfter.pixelSha256);
      const beforeRead = await readWithExifToolNumeric(beforePath);
      const afterRead = await readWithExifToolNumeric(afterPath);
      expect(afterRead.version).toBe(PINNED_TOOLS.exiftool);
      expect(beforeRead.tags['XMP-tiff:Make']).toBe('Progressive Camera Co.');
      expect(afterRead.tags['XMP-tiff:Make']).toBe('Oracle Camera');
      expect(afterRead.tags['XMP-dc:Rights']).toBe('Oracle Copyright');
      expect(afterRead.tags['IPTC:CopyrightNotice']).toBe('Oracle Copyright');
      for (const untouched of [
        'XMP-tiff:Model',
        'XMP-xmp:CreatorTool',
        'XMP-xmp:CreateDate',
        'XMP-xmp:ModifyDate',
        'IPTC:By-line',
        'IPTC:Caption-Abstract',
        'IPTC:CodedCharacterSet',
      ]) {
        expect(afterRead.tags[untouched], untouched).toEqual(
          beforeRead.tags[untouched]
        );
      }
      expect(afterRead.tags['File:Comment']).toBeUndefined();
      expect(afterRead.tags['XMP-exif:UserComment']).toBeUndefined();
      expect(afterRead.tags['File:CurrentIPTCDigest']).toBeDefined();
      expect(afterRead.tags['File:CurrentIPTCDigest']).not.toBe(
        beforeRead.tags['File:CurrentIPTCDigest']
      );
    } finally {
      rmSync(directory, {recursive: true, force: true});
    }
  });

  test('agrees with ExifTool when editing same-subject preview copies', async () => {
    const record = fixture('jpeg-carriers-comprehensive');
    const input = record.bytes;
    const planned = await planEditWithAdapter(
      input,
      {
        changes: [
          {op: 'set', field: 'camera.make', value: 'Oracle Copy Camera'},
          {op: 'set', field: 'copyright', value: 'Oracle Copy Copyright'},
          {op: 'delete', field: 'comment'},
        ],
      },
      undefined,
      JPEG_ADAPTER
    );
    if (!planned.ok) {
      throw new Error(`${planned.error.code} ${planned.error.message}`);
    }
    expect(planned.value.applicable).toBe(true);
    const applied = await applyPlanWithAdapter(
      input,
      planned.value,
      undefined,
      JPEG_ADAPTER
    );
    if (!applied.ok) {
      throw new Error(`${applied.error.code} ${applied.error.message}`);
    }
    const output = applied.value.output;
    const inspected = inspectJpeg(output);
    if (!inspected.ok) {
      throw new Error(inspected.error.message);
    }
    const makes =
      inspected.value.subjects[0]!.fields.find(
        (view) => view.field === 'camera.make'
      )?.occurrences ?? [];
    expect(makes).toHaveLength(6);
    expect(
      makes.every(
        (occurrence) =>
          occurrence.value?.kind === 'text' &&
          occurrence.value.text === 'Oracle Copy Camera'
      )
    ).toBe(true);
    const directory = join(
      REPOSITORY_ROOT,
      '.temp',
      `jpeg-write-copy-oracle-${String(Date.now())}`
    );
    mkdirSync(directory, {recursive: true});
    try {
      const beforePath = join(directory, 'before.jpg');
      const afterPath = join(directory, 'after.jpg');
      writeFileSync(beforePath, input);
      writeFileSync(afterPath, output);
      const sharpBefore = await decodeWithSharp(beforePath, {
        applyOrientation: false,
      });
      const sharpAfter = await decodeWithSharp(afterPath, {
        applyOrientation: false,
      });
      expect(sharpAfter.pixelSha256).toBe(sharpBefore.pixelSha256);
      const pillowBefore = await decodeWithPillow(beforePath, {
        applyOrientation: false,
      });
      const pillowAfter = await decodeWithPillow(afterPath, {
        applyOrientation: false,
      });
      expect(pillowAfter.pixelSha256).toBe(pillowBefore.pixelSha256);
      const beforeRead = await readWithExifToolNumeric(beforePath);
      const afterRead = await readWithExifToolNumeric(afterPath);
      expect(afterRead.version).toBe(PINNED_TOOLS.exiftool);
      expect(beforeRead.tags['IFD0:Make']).toBe('PS EXIF Make');
      expect(afterRead.tags['IFD0:Make']).toBe('Oracle Copy Camera');
      expect(afterRead.tags['XMP-tiff:Make']).toBe('Oracle Copy Camera');
      expect(afterRead.tags['XMP-dc:Rights']).toBe('Oracle Copy Copyright');
      expect(afterRead.tags['IPTC:CopyrightNotice']).toBe(
        'Oracle Copy Copyright'
      );
      for (const untouched of [
        'XMP-tiff:Model',
        'IPTC:Caption-Abstract',
        'IPTC:By-line',
        'IPTC:DateCreated',
        'IPTC:TimeCreated',
        'IPTC:CodedCharacterSet',
      ]) {
        expect(afterRead.tags[untouched], untouched).toEqual(
          beforeRead.tags[untouched]
        );
      }
      expect(afterRead.tags['File:Comment']).toBeUndefined();
      expect(afterRead.tags['Photoshop:IPTCDigest']).toBe(
        afterRead.tags['File:CurrentIPTCDigest']
      );
    } finally {
      rmSync(directory, {recursive: true, force: true});
    }
  });
});
