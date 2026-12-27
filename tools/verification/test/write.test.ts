import {createHash} from 'node:crypto';
import {mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {describe, expect, test} from 'vite-plus/test';

import {
  parseJpeg,
  spliceJpeg,
} from '../../../packages/library/src/codecs/jpeg.ts';
import {
  JPEG_MARKER_APP1,
  JPEG_MARKER_APP13,
  JPEG_MARKER_SOS,
} from '../../../packages/library/src/codecs/jpeg-types.ts';
import {
  IPTC_IIM_RESOURCE_ID,
  PHOTOSHOP_APP13_HEADER,
  serializeIptcIim,
  serializePhotoshopIrb,
} from '../../../packages/library/src/codecs/iptc-photoshop.ts';
import {
  buildXmpPacket,
  splitExtendedXmp,
} from '../../../packages/library/src/codecs/xmp.ts';
import {makeOccurrenceId} from '../../../packages/library/src/core/ids.ts';
import {
  applyPlanWithAdapter,
  planEditWithAdapter,
} from '../../../packages/library/src/core/api.ts';
import {JPEG_ADAPTER} from '../../../packages/library/src/formats/jpeg-adapter.ts';
import {inspectJpeg} from '../../../packages/library/src/formats/jpeg-inspect.ts';
import {XMP_NAMESPACES} from '../../../packages/library/src/core/registry.ts';
import {
  buildMetadataMatrixFixture,
  matrixSample,
  xmpMatrixMappings,
} from '../../../packages/library/test/support/jpeg-write-matrix.ts';
import {REPOSITORY_ROOT, loadFixtures} from '../src/fixtures.ts';
import {PINNED_TOOLS} from '../src/pins.ts';
import type {JsonValue} from '../src/json.ts';
import {
  decodeWithPillow,
  decodeWithSharp,
  readWithExifToolNumeric,
} from '../src/readers.ts';

const loaded = loadFixtures();
const encoder = new TextEncoder();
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

function uint32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}

function insertBeforeSos(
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

function standardXmpPayload(packet: Uint8Array): Uint8Array {
  return concatBytes([
    encoder.encode('http://ns.adobe.com/xap/1.0/\0'),
    packet,
  ]);
}

function extendedXmpPayload(chunk: {
  guid: string;
  totalLength: number;
  offset: number;
  data: Uint8Array;
}): Uint8Array {
  return concatBytes([
    encoder.encode('http://ns.adobe.com/xmp/extension/\0'),
    encoder.encode(chunk.guid),
    uint32(chunk.totalLength),
    uint32(chunk.offset),
    chunk.data,
  ]);
}

async function applyChanges(
  input: Uint8Array,
  changes: Parameters<typeof planEditWithAdapter>[1]['changes']
): Promise<Uint8Array> {
  const planned = await planEditWithAdapter(
    input,
    {changes},
    undefined,
    JPEG_ADAPTER
  );
  if (!planned.ok) {
    throw new Error(`${planned.error.code} ${planned.error.message}`);
  }
  if (!planned.value.applicable) {
    throw new Error(
      `Plan was blocked: ${planned.value.blockers
        .map((blocker) => blocker.code)
        .join(', ')}`
    );
  }
  const acknowledged = [
    ...new Set(
      planned.value.effects
        .filter((effect) => effect.requiresAcknowledgement)
        .map((effect) => effect.code)
    ),
  ];
  const applied = await applyPlanWithAdapter(
    input,
    planned.value,
    acknowledged.length === 0 ? undefined : {acknowledged},
    JPEG_ADAPTER
  );
  if (!applied.ok) {
    throw new Error(`${applied.error.code} ${applied.error.message}`);
  }
  return applied.value.output;
}

async function withOutputFiles<T>(
  prefix: string,
  input: Uint8Array,
  output: Uint8Array,
  run: (beforePath: string, afterPath: string) => Promise<T>
): Promise<T> {
  const directory = join(
    REPOSITORY_ROOT,
    '.temp',
    `${prefix}-${String(Date.now())}`
  );
  mkdirSync(directory, {recursive: true});
  try {
    const beforePath = join(directory, 'before.jpg');
    const afterPath = join(directory, 'after.jpg');
    writeFileSync(beforePath, input);
    writeFileSync(afterPath, output);
    return await run(beforePath, afterPath);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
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

  test('agrees with ExifTool on every registry XMP mapping', async () => {
    const base = fixture('jpeg-baseline-plain').bytes;
    const input = buildMetadataMatrixFixture(base);
    const inspected = inspectJpeg(input);
    if (!inspected.ok) {
      throw new Error(inspected.error.message);
    }
    const root = inspected.value.subjects[0]!;
    const fields = [
      ...new Set(xmpMatrixMappings().map(({definition}) => definition.id)),
    ];
    const changes = fields.map((field) => {
      const occurrences =
        root.fields.find((view) => view.field === field)?.occurrences ?? [];
      const ids = occurrences
        .filter((occurrence) =>
          /(?:^|\/)jpeg:app1:xmp:\d+$/u.test(occurrence.scope)
        )
        .map((occurrence) => occurrence.id);
      if (ids.length === 0) {
        throw new Error(`No XMP occurrence exists for ${field}.`);
      }
      return {
        op: 'set' as const,
        field,
        value: matrixSample(field, 'xmp'),
        targets: {mode: 'only' as const, occurrences: ids},
      };
    });
    const output = await applyChanges(input, changes);
    await withOutputFiles(
      'jpeg-xmp-matrix-oracle',
      input,
      output,
      async (_beforePath, afterPath) => {
        const afterRead = await readWithExifToolNumeric(afterPath);
        expect(afterRead.version).toBe(PINNED_TOOLS.exiftool);
        const EXIF = XMP_NAMESPACES.exif;
        const EXIF_EX = XMP_NAMESPACES.exifEX;
        const TIFF = XMP_NAMESPACES.tiff;
        const XMP = XMP_NAMESPACES.xmp;
        const DC = XMP_NAMESPACES.dc;
        const oracle: Record<string, Array<{tag: string; value: JsonValue}>> = {
          [`${EXIF}|GPSLatitude`]: [
            {tag: 'XMP-exif:GPSLatitude', value: 37.7749},
          ],
          [`${EXIF}|GPSLongitude`]: [
            {tag: 'XMP-exif:GPSLongitude', value: 139.6917},
          ],
          [`${EXIF}|GPSAltitude`]: [
            {tag: 'XMP-exif:GPSAltitude', value: 123.5},
          ],
          [`${TIFF}|Make`]: [
            {tag: 'XMP-tiff:Make', value: 'Replacement Camera Co'},
          ],
          [`${TIFF}|Model`]: [
            {tag: 'XMP-tiff:Model', value: 'Replacement Model X'},
          ],
          [`${TIFF}|Software`]: [
            {tag: 'XMP-tiff:Software', value: 'Replacement Software 2.0'},
          ],
          [`${XMP}|CreatorTool`]: [
            {tag: 'XMP-xmp:CreatorTool', value: 'Replacement Software 2.0'},
          ],
          [`${EXIF_EX}|LensModel`]: [
            {tag: 'XMP-exifEX:LensModel', value: 'Replacement Lens 50mm'},
          ],
          [`${EXIF_EX}|LensMake`]: [
            {tag: 'XMP-exifEX:LensMake', value: 'Replacement Optics'},
          ],
          [`${EXIF_EX}|BodySerialNumber`]: [
            {tag: 'XMP-exifEX:SerialNumber', value: 'REPLACEMENT-77'},
          ],
          [`${EXIF}|ExposureTime`]: [
            {tag: 'XMP-exif:ExposureTime', value: 0.125},
          ],
          [`${EXIF}|ShutterSpeedValue`]: [
            {tag: 'XMP-exif:ShutterSpeedValue', value: 0.125},
          ],
          [`${EXIF}|FNumber`]: [{tag: 'XMP-exif:FNumber', value: 11}],
          [`${EXIF}|ApertureValue`]: [
            {tag: 'XMP-exif:ApertureValue', value: 11},
          ],
          [`${EXIF_EX}|PhotographicSensitivity`]: [
            {
              tag: 'XMP-exifEX:PhotographicSensitivity',
              value: 640,
            },
          ],
          [`${EXIF}|ISOSpeedRatings`]: [{tag: 'XMP-exif:ISO', value: 640}],
          [`${EXIF}|FocalLength`]: [{tag: 'XMP-exif:FocalLength', value: 28}],
          [`${EXIF}|FocalLengthIn35mmFilm`]: [
            {tag: 'XMP-exif:FocalLengthIn35mmFormat', value: 105},
          ],
          [`${EXIF}|Flash`]: [
            {tag: 'XMP-exif:FlashFired', value: true},
            {tag: 'XMP-exif:FlashMode', value: 1},
            {tag: 'XMP-exif:FlashRedEyeMode', value: false},
          ],
          [`${EXIF}|WhiteBalance`]: [
            {tag: 'XMP-exif:WhiteBalance', value: 'Manual'},
          ],
          [`${EXIF}|MeteringMode`]: [
            {tag: 'XMP-exif:MeteringMode', value: 'Spot'},
          ],
          [`${EXIF}|ExposureMode`]: [
            {tag: 'XMP-exif:ExposureMode', value: 'Auto bracket'},
          ],
          [`${EXIF}|DigitalZoomRatio`]: [
            {tag: 'XMP-exif:DigitalZoomRatio', value: 2},
          ],
          [`${EXIF}|Contrast`]: [{tag: 'XMP-exif:Contrast', value: 'Hard'}],
          [`${EXIF}|Saturation`]: [{tag: 'XMP-exif:Saturation', value: 'Low'}],
          [`${EXIF}|Sharpness`]: [{tag: 'XMP-exif:Sharpness', value: 'Hard'}],
          [`${EXIF}|SceneType`]: [
            {tag: 'XMP-exif:SceneType', value: 'Directly photographed'},
          ],
          [`${EXIF}|DateTimeOriginal`]: [
            {
              tag: 'XMP-exif:DateTimeOriginal',
              value: '2025:02:03 04:05:06.123+02:00',
            },
          ],
          [`${EXIF}|DateTimeDigitized`]: [
            {
              tag: 'XMP-exif:DateTimeDigitized',
              value: '2025:02:03 04:05:06.45-05:00',
            },
          ],
          [`${XMP}|CreateDate`]: [
            {
              tag: 'XMP-xmp:CreateDate',
              value: '2025:02:03 04:05:06.45-05:00',
            },
          ],
          [`${XMP}|ModifyDate`]: [
            {tag: 'XMP-xmp:ModifyDate', value: '2025:02:03 04:05:06'},
          ],
          [`${DC}|description`]: [
            {
              tag: 'XMP-dc:Description',
              value: 'Replacement description text',
            },
          ],
          [`${DC}|creator`]: [
            {tag: 'XMP-dc:Creator', value: 'Replacement Author'},
          ],
          [`${DC}|rights`]: [
            {
              tag: 'XMP-dc:Rights',
              value: 'Replacement copyright notice',
            },
          ],
          [`${EXIF}|UserComment`]: [
            {tag: 'XMP-exif:UserComment', value: 'Replacement comment text'},
          ],
          [`${EXIF}|ColorSpace`]: [
            {tag: 'XMP-exif:ColorSpace', value: 'Adobe RGB'},
          ],
          [`${TIFF}|Orientation`]: [
            {tag: 'XMP-tiff:Orientation', value: 'Horizontal (normal)'},
          ],
          [`${TIFF}|XResolution`]: [{tag: 'XMP-tiff:XResolution', value: 150}],
          [`${TIFF}|YResolution`]: [{tag: 'XMP-tiff:YResolution', value: 200}],
          [`${EXIF}|GPSTimeStamp`]: [
            {tag: 'XMP-exif:GPSDateTime', value: '2025:02:03 04:05:06'},
          ],
          [`${EXIF_EX}|LensSerialNumber`]: [
            {tag: 'XMP-exifEX:LensSerialNumber', value: 'REPLACEMENT-LENS-9'},
          ],
          [`${EXIF}|SceneCaptureType`]: [
            {tag: 'XMP-exif:SceneCaptureType', value: 'Portrait'},
          ],
        };
        for (const {definition, mapping} of xmpMatrixMappings()) {
          const key = `${mapping.namespace}|${mapping.localName}`;
          const assertions = oracle[key];
          expect(
            assertions,
            `${definition.id} ${mapping.localName}`
          ).toBeDefined();
          for (const assertion of assertions ?? []) {
            expect(
              afterRead.tags[assertion.tag],
              `${definition.id} ${assertion.tag}`
            ).toEqual(assertion.value);
          }
        }
      }
    );
  });

  test('deletes every XMP language alternative so ExifTool sees no copy', async () => {
    const base = fixture('jpeg-baseline-plain').bytes;
    const packet = encoder.encode(
      [
        '<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>',
        '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
        '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
        '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:tiff="http://ns.adobe.com/tiff/1.0/">',
        '<dc:description><rdf:Alt><rdf:li xml:lang="x-default">Alt default description</rdf:li><rdf:li xml:lang="fr">Alt description francaise</rdf:li></rdf:Alt></dc:description>',
        '<tiff:Make>Alt Make</tiff:Make>',
        '</rdf:Description>',
        '</rdf:RDF>',
        '</x:xmpmeta>',
        '<?xpacket end="w"?>',
      ].join('')
    );
    const input = insertBeforeSos(base, [
      {marker: JPEG_MARKER_APP1, payload: standardXmpPayload(packet)},
    ]);
    const output = await applyChanges(input, [
      {op: 'delete', field: 'description'},
    ]);
    const binary = Buffer.from(output);
    expect(binary.includes('Alt default description')).toBe(false);
    expect(binary.includes('Alt description francaise')).toBe(false);
    await withOutputFiles(
      'jpeg-xmp-language-oracle',
      input,
      output,
      async (_beforePath, afterPath) => {
        const afterRead = await readWithExifToolNumeric(afterPath);
        expect(afterRead.version).toBe(PINNED_TOOLS.exiftool);
        expect(afterRead.tags['XMP-dc:Description']).toBeUndefined();
        expect(afterRead.tags['XMP-tiff:Make']).toBe('Alt Make');
      }
    );
  });

  test('writes the IPTC UTF-8 declaration before text ExifTool decodes', async () => {
    const base = fixture('jpeg-baseline-plain').bytes;
    const iptc = serializeIptcIim([
      {record: 2, dataset: 120, data: encoder.encode('ASCII caption')},
    ]);
    if (!iptc.ok) {
      throw new Error(iptc.error.message);
    }
    const irb = serializePhotoshopIrb([
      {id: IPTC_IIM_RESOURCE_ID, name: '', data: iptc.value},
    ]);
    if (!irb.ok) {
      throw new Error(irb.error.message);
    }
    const input = insertBeforeSos(base, [
      {
        marker: JPEG_MARKER_APP13,
        payload: concatBytes([
          encoder.encode(PHOTOSHOP_APP13_HEADER),
          irb.value,
        ]),
      },
    ]);
    const output = await applyChanges(input, [
      {op: 'set', field: 'description', value: 'Café 日本 caption'},
    ]);
    await withOutputFiles(
      'jpeg-iptc-utf8-oracle',
      input,
      output,
      async (_beforePath, afterPath) => {
        const afterRead = await readWithExifToolNumeric(afterPath);
        expect(afterRead.version).toBe(PINNED_TOOLS.exiftool);
        expect(afterRead.tags['IPTC:Caption-Abstract']).toBe(
          'Café 日本 caption'
        );
      }
    );
  });

  test('rewrites extended XMP with a matching GUID that ExifTool reads', async () => {
    const base = fixture('jpeg-baseline-plain').bytes;
    const extended = buildXmpPacket([
      {
        prefix: 'tiff',
        namespaceUri: 'http://ns.adobe.com/tiff/1.0/',
        localName: 'Make',
        kind: 'simple',
        text: 'Extended Seed',
      },
    ]);
    if (!extended.ok) {
      throw new Error(extended.error.message);
    }
    const initialGuid = createHash('md5')
      .update(extended.value)
      .digest('hex')
      .toUpperCase();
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
    const input = insertBeforeSos(base, [
      {
        marker: JPEG_MARKER_APP1,
        payload: standardXmpPayload(standard.value),
      },
      ...chunks.value.map((chunk) => ({
        marker: JPEG_MARKER_APP1,
        payload: extendedXmpPayload(chunk),
      })),
    ]);
    const inspected = inspectJpeg(input);
    if (!inspected.ok) {
      throw new Error(inspected.error.message);
    }
    const occurrence = inspected.value.subjects[0]!.fields.find(
      (view) => view.field === 'camera.make'
    )?.occurrences.find((candidate) =>
      candidate.scope.includes('xmp-extended')
    );
    if (!occurrence) {
      throw new Error('Extended XMP occurrence is missing.');
    }
    const output = await applyChanges(input, [
      {
        op: 'set',
        field: 'camera.make',
        value: 'Oracle Extended Make',
        targets: {mode: 'only', occurrences: [occurrence.id]},
      },
    ]);
    const parsed = parseJpeg(output);
    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }
    const extendedMarkers = parsed.value.markers.filter(
      (marker) =>
        marker.marker === JPEG_MARKER_APP1 &&
        marker.hasLength &&
        new TextDecoder().decode(marker.payload.subarray(0, 35)) ===
          'http://ns.adobe.com/xmp/extension/\u0000'
    );
    const newGuid = createHash('md5')
      .update(
        concatBytes(
          extendedMarkers.map((marker) => marker.payload.subarray(75))
        )
      )
      .digest('hex')
      .toUpperCase();
    expect(newGuid).not.toBe(initialGuid);
    await withOutputFiles(
      'jpeg-xmp-extended-oracle',
      input,
      output,
      async (_beforePath, afterPath) => {
        const afterRead = await readWithExifToolNumeric(afterPath);
        expect(afterRead.version).toBe(PINNED_TOOLS.exiftool);
        expect(afterRead.tags['XMP-tiff:Make']).toBe('Oracle Extended Make');
        expect(afterRead.tags['XMP-tiff:Model']).toBe('Main Packet');
        expect(afterRead.tags['XMP-xmpNote:HasExtendedXMP']).toBe(newGuid);
      }
    );
  });
});
