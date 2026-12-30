import type {
  EditRequest,
  FieldView,
  Occurrence,
  PlannedOperation,
} from '../../src/core/contracts/model.ts';
import type {FieldDefinition} from '../../src/core/fields/registry.ts';

import {describe, expect, test, vi} from 'vite-plus/test';

import {
  BASELINE_IMAGE_FIELD_IDS,
  FIELD_DEFINITIONS,
  getImageAddHome,
  getFieldDefinition,
  hasImageAddHome,
  isFieldId,
  selectImageAddHome,
} from '../../src/core/fields/registry.ts';
import {
  applyPlanWithAdapter,
  inspectWithAdapter,
  planEditWithAdapter,
} from '../../src/core/planning/api.ts';
import {
  computePlanDigest,
  makeEditPlan,
  normalizeEditRequest,
  normalizeValueInput,
  planFieldChange,
  resolveInspectOptions,
  resolvePlanOptions,
  selectOccurrences,
  typedValuesEqual,
} from '../../src/core/planning/plan.ts';
import {canonicalJson, base64} from '../../src/core/primitives/canonical.ts';
import {makeOccurrenceId} from '../../src/core/primitives/ids.ts';
import {
  DEFAULT_LIMITS,
  checkInputBytes,
  checkTreeDepth,
  consumeCollectionItem,
  consumeDecodedBytes,
  consumeEntry,
  consumeStringCodeUnits,
  createBudget,
  resolveLimits,
} from '../../src/core/primitives/limits.ts';
import {sha256Hex} from '../../src/core/primitives/sha256.ts';
import {
  CODE_SCHEMES,
  apertureFromApex,
  apertureToApex,
  codeFromExifNumber,
  codeFromXmpValue,
  codeToExifNumber,
  codeToXmpValue,
  coordinateToExifParts,
  decodeAscii,
  decodeExifFlash,
  decodeExifUserComment,
  decodeLatin1,
  decodePdfDocEncoding,
  decodeUtf16,
  decodeUtf8,
  encodeExifAscii,
  encodeExifFlash,
  encodeExifUserComment,
  encodePdfDocEncoding,
  encodeUtf8,
  formatExifDateTime,
  formatExifOffset,
  formatGpsDate,
  formatGpsTime,
  formatIsoTemporal,
  measureFromRational,
  multiplyRational,
  parseExifCoordinate,
  parseExifDateTime,
  parseGpsDate,
  parseGpsTime,
  parseIsoTemporal,
  rational,
  ratiosEqual,
  resolutionFromPixelsPerCentimeter,
  resolutionToPixelsPerCentimeter,
  shutterSpeedFromApex,
  shutterSpeedToApex,
} from '../../src/core/values/index.ts';
import {LIBRARY_VERSION} from '../../src/version.ts';
import {JPEG_SLICE_ADAPTER, buildSliceJpeg} from '../support/jpeg/slice.ts';

function makeOccurrence(id: string): Occurrence {
  return {
    id,
    subject: 'root',
    scope: `scope/${id}`,
    entries: [],
    value: {kind: 'text', text: id},
    state: 'known',
    editable: true,
    deletable: true,
  };
}

function normalizeInvalidRequest(request: unknown) {
  // @ts-expect-error Runtime-invalid requests must reach the validator.
  return normalizeEditRequest(request);
}

function normalizeInvalidValue(definition: FieldDefinition, value: unknown) {
  // @ts-expect-error Runtime-invalid values must reach the validator.
  return normalizeValueInput(definition, value);
}

function resolveInvalidInspectOptions(options: unknown) {
  // @ts-expect-error Runtime-invalid options must reach the resolver.
  return resolveInspectOptions(options);
}

function resolveInvalidEditOptions(options: unknown) {
  // @ts-expect-error Runtime-invalid options must reach the resolver.
  return resolvePlanOptions('edit', options);
}

function resolveInvalidCleanOptions(options: unknown) {
  // @ts-expect-error Runtime-invalid options must reach the resolver.
  return resolvePlanOptions('clean', options);
}

describe('sha256 and canonical plan identity', () => {
  test('matches FIPS 180-4 vectors', () => {
    expect(sha256Hex(new Uint8Array())).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    );
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
  });

  test('canonical JSON sorts keys, tags bytes and omits undefined', () => {
    const left = canonicalJson({
      b: 1,
      a: {y: 2, x: [true, null]},
      c: undefined,
    });
    const right = canonicalJson({a: {x: [true, null], y: 2}, b: 1});
    expect(left).toBe(right);
    expect(canonicalJson(new Uint8Array([1, 2, 255]))).toBe(
      '{"$bytes":"AQL/"}'
    );
    expect(base64(new Uint8Array([0, 0, 0]))).toBe('AAAA');
    expect(() => {
      const cycle: {self?: object} = {};
      cycle.self = cycle;
      canonicalJson(cycle);
    }).toThrow(TypeError);
  });

  test('plan digest hashes the canonical plan without planDigest', () => {
    const plan = makeEditPlan({
      kind: 'edit',
      format: 'jpeg',
      inputDigest: '0'.repeat(64),
      libraryVersion: LIBRARY_VERSION,
      request: {changes: []},
      options: {
        limits: {...DEFAULT_LIMITS},
        diagnosticsLevel: 'default',
        keepInvalidatedProofs: false,
      },
      draft: {
        operations: [],
        plannedRemoved: [],
        plannedRetained: [],
        effects: [],
        diagnostics: [],
        blockers: [],
      },
    });
    const {planDigest, ...withoutDigest} = plan;
    expect(planDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(planDigest).toBe(
      sha256Hex(encodeUtf8(canonicalJson(withoutDigest)))
    );
    expect(planDigest).toBe(computePlanDigest(withoutDigest));
    expect(
      sha256Hex(encodeUtf8(canonicalJson({...withoutDigest, planDigest})))
    ).not.toBe(planDigest);
  });
});

describe('limits', () => {
  test('resolves defaults and rejects non-positive budgets', () => {
    const expectedDefaults = {
      maxInputBytes: 536_870_912,
      maxDecodedMetadataBytes: 134_217_728,
      maxSingleDecodedValueBytes: 67_108_864,
      maxContainerEntries: 200_000,
      maxTreeDepth: 64,
      maxXmlDepth: 256,
      maxCollectionItems: 1_000_000,
      maxStringCodeUnits: 8_000_000,
      maxC2paManifests: 256,
      maxPdfRevisions: 10_000,
      maxOutputBytes: 786_432_000,
      maxAddedMetadataBytes: 134_217_728,
      maxPlanOperations: 250_000,
    };
    const defaults = resolveLimits();
    expect(defaults.ok && defaults.value).toEqual(expectedDefaults);
    const raised = resolveLimits({maxInputBytes: 1024});
    expect(raised.ok && raised.value).toEqual({
      ...expectedDefaults,
      maxInputBytes: 1024,
    });
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = resolveLimits({maxInputBytes: bad});
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('INVALID_LIMIT');
      }
    }
  });

  test('enforces cumulative and single-value budgets', () => {
    const limits = {
      ...DEFAULT_LIMITS,
      maxInputBytes: 10,
      maxDecodedMetadataBytes: 10,
      maxSingleDecodedValueBytes: 6,
      maxContainerEntries: 2,
      maxCollectionItems: 2,
      maxStringCodeUnits: 3,
      maxTreeDepth: 2,
    };
    expect(checkInputBytes(new Uint8Array(11), limits).ok).toBe(false);
    expect(checkInputBytes(new Uint8Array(10), limits).ok).toBe(true);

    const singleValueBudget = createBudget(limits);
    const singleValueExceeded = consumeDecodedBytes(singleValueBudget, 7, true);
    expect(singleValueExceeded.ok).toBe(false);
    if (!singleValueExceeded.ok) {
      expect(singleValueExceeded.error.code).toBe('LIMIT_EXCEEDED');
    }
    expect(singleValueBudget.decodedBytes).toBe(0);
    expect(consumeDecodedBytes(singleValueBudget, 6, true).ok).toBe(true);

    const budget = createBudget(limits);
    expect(consumeDecodedBytes(budget, 6, true).ok).toBe(true);
    expect(consumeDecodedBytes(budget, 6, true).ok).toBe(false);
    expect(consumeDecodedBytes(budget, 4).ok).toBe(true);
    expect(consumeDecodedBytes(budget, 1).ok).toBe(false);
    expect(consumeEntry(budget).ok).toBe(true);
    expect(consumeEntry(budget).ok).toBe(true);
    expect(consumeEntry(budget).ok).toBe(false);
    expect(consumeCollectionItem(budget, 2).ok).toBe(true);
    expect(consumeCollectionItem(budget).ok).toBe(false);
    expect(consumeStringCodeUnits(budget, 'abc').ok).toBe(true);
    expect(consumeStringCodeUnits(budget, 'd').ok).toBe(false);
    expect(checkTreeDepth(2, limits).ok).toBe(true);
    expect(checkTreeDepth(3, limits).ok).toBe(false);
  });
});

const exifMapping = (
  ifd: string,
  tag: number,
  role: 'value' | 'companion' = 'value'
) => ({ifd, tag, role});
const iptcMapping = (record: number, dataset: number) => ({
  record,
  dataset,
});

describe('field registry', () => {
  const namespaces = {
    dc: 'http://purl.org/dc/elements/1.1/',
    exif: 'http://ns.adobe.com/exif/1.0/',
    exifEX: 'http://cipa.jp/exif/1.0/',
    tiff: 'http://ns.adobe.com/tiff/1.0/',
    xmp: 'http://ns.adobe.com/xap/1.0/',
  } as const;
  const xmpMapping = (
    namespace: keyof typeof namespaces,
    localName: string
  ) => ({namespace: namespaces[namespace], localName});

  test('contains the accepted 37 baseline image fields', () => {
    expect(BASELINE_IMAGE_FIELD_IDS).toHaveLength(37);
    expect(new Set(BASELINE_IMAGE_FIELD_IDS).size).toBe(37);
    expect(BASELINE_IMAGE_FIELD_IDS).toContain('gps.latitude');
    expect(BASELINE_IMAGE_FIELD_IDS).toContain('gps.date');
    expect(BASELINE_IMAGE_FIELD_IDS).not.toContain('gps.dateTime');
  });

  test('matches the accepted baseline mapping table', () => {
    type ExifExpectation = ReturnType<typeof exifMapping>;
    type XmpExpectation = ReturnType<typeof xmpMapping>;
    type IptcExpectation = ReturnType<typeof iptcMapping>;
    interface ExpectedDefinition {
      valueKind: string;
      unit?: string;
      codeScheme?: string;
      exif?: Array<ExifExpectation>;
      xmp?: Array<XmpExpectation>;
      iptc?: Array<IptcExpectation>;
      addable?: boolean;
    }
    const expected: Record<string, ExpectedDefinition> = {
      'gps.latitude': {
        valueKind: 'coordinate',
        exif: [
          exifMapping('gps', 0x00_02),
          exifMapping('gps', 0x00_01, 'companion'),
        ],
        xmp: [xmpMapping('exif', 'GPSLatitude')],
      },
      'gps.longitude': {
        valueKind: 'coordinate',
        exif: [
          exifMapping('gps', 0x00_04),
          exifMapping('gps', 0x00_03, 'companion'),
        ],
        xmp: [xmpMapping('exif', 'GPSLongitude')],
      },
      'gps.altitude': {
        valueKind: 'measure',
        unit: 'm',
        exif: [
          exifMapping('gps', 0x00_06),
          exifMapping('gps', 0x00_05, 'companion'),
        ],
        xmp: [
          xmpMapping('exif', 'GPSAltitude'),
          xmpMapping('exif', 'GPSAltitudeRef'),
        ],
      },
      'gps.date': {
        valueKind: 'temporal',
        exif: [exifMapping('gps', 0x00_1d)],
      },
      'gps.time': {
        valueKind: 'temporal',
        exif: [exifMapping('gps', 0x00_07)],
      },
      'camera.make': {
        valueKind: 'text',
        exif: [exifMapping('ifd0', 0x01_0f)],
        xmp: [xmpMapping('tiff', 'Make')],
      },
      'camera.model': {
        valueKind: 'text',
        exif: [exifMapping('ifd0', 0x01_10)],
        xmp: [xmpMapping('tiff', 'Model')],
      },
      'camera.software': {
        valueKind: 'text',
        exif: [exifMapping('ifd0', 0x01_31)],
        xmp: [xmpMapping('tiff', 'Software'), xmpMapping('xmp', 'CreatorTool')],
      },
      'lens.model': {
        valueKind: 'text',
        exif: [exifMapping('exif', 0xa4_34)],
        xmp: [xmpMapping('exifEX', 'LensModel')],
      },
      'lens.make': {
        valueKind: 'text',
        exif: [exifMapping('exif', 0xa4_33)],
        xmp: [xmpMapping('exifEX', 'LensMake')],
      },
      'camera.serialNumber': {
        valueKind: 'text',
        exif: [exifMapping('exif', 0xa4_31)],
        xmp: [xmpMapping('exifEX', 'BodySerialNumber')],
      },
      'exposure.shutterSpeed': {
        valueKind: 'measure',
        unit: 's',
        exif: [exifMapping('exif', 0x82_9a), exifMapping('exif', 0x92_01)],
        xmp: [
          xmpMapping('exif', 'ExposureTime'),
          xmpMapping('exif', 'ShutterSpeedValue'),
        ],
      },
      'exposure.aperture': {
        valueKind: 'measure',
        unit: 'f-number',
        exif: [exifMapping('exif', 0x82_9d), exifMapping('exif', 0x92_02)],
        xmp: [
          xmpMapping('exif', 'FNumber'),
          xmpMapping('exif', 'ApertureValue'),
        ],
      },
      'exposure.iso': {
        valueKind: 'measure',
        unit: 'ISO',
        exif: [exifMapping('exif', 0x88_27)],
        xmp: [
          xmpMapping('exifEX', 'PhotographicSensitivity'),
          xmpMapping('exif', 'ISOSpeedRatings'),
        ],
      },
      'lens.focalLength': {
        valueKind: 'measure',
        unit: 'mm',
        exif: [exifMapping('exif', 0x92_0a)],
        xmp: [xmpMapping('exif', 'FocalLength')],
      },
      'lens.focalLength35mm': {
        valueKind: 'measure',
        unit: 'mm',
        exif: [exifMapping('exif', 0xa4_05)],
        xmp: [xmpMapping('exif', 'FocalLengthIn35mmFilm')],
      },
      'exposure.flash': {
        valueKind: 'flash',
        exif: [exifMapping('exif', 0x92_09)],
        xmp: [xmpMapping('exif', 'Flash')],
      },
      'exposure.whiteBalance': {
        valueKind: 'code',
        codeScheme: 'exif.whiteBalance',
        exif: [exifMapping('exif', 0xa4_03)],
        xmp: [xmpMapping('exif', 'WhiteBalance')],
      },
      'exposure.meteringMode': {
        valueKind: 'code',
        codeScheme: 'exif.meteringMode',
        exif: [exifMapping('exif', 0x92_07)],
        xmp: [xmpMapping('exif', 'MeteringMode')],
      },
      'exposure.mode': {
        valueKind: 'code',
        codeScheme: 'exif.exposureMode',
        exif: [exifMapping('exif', 0xa4_02)],
        xmp: [xmpMapping('exif', 'ExposureMode')],
      },
      'exposure.digitalZoom': {
        valueKind: 'measure',
        unit: 'ratio',
        exif: [exifMapping('exif', 0xa4_04)],
        xmp: [xmpMapping('exif', 'DigitalZoomRatio')],
      },
      'exposure.contrast': {
        valueKind: 'code',
        codeScheme: 'exif.contrast',
        exif: [exifMapping('exif', 0xa4_08)],
        xmp: [xmpMapping('exif', 'Contrast')],
      },
      'exposure.saturation': {
        valueKind: 'code',
        codeScheme: 'exif.saturation',
        exif: [exifMapping('exif', 0xa4_09)],
        xmp: [xmpMapping('exif', 'Saturation')],
      },
      'exposure.sharpness': {
        valueKind: 'code',
        codeScheme: 'exif.sharpness',
        exif: [exifMapping('exif', 0xa4_0a)],
        xmp: [xmpMapping('exif', 'Sharpness')],
      },
      'exposure.sceneType': {
        valueKind: 'code',
        codeScheme: 'exif.sceneType',
        exif: [exifMapping('exif', 0xa3_01)],
        xmp: [xmpMapping('exif', 'SceneType')],
      },
      'date.taken': {
        valueKind: 'temporal',
        exif: [
          exifMapping('exif', 0x90_03),
          exifMapping('exif', 0x92_91, 'companion'),
          exifMapping('exif', 0x90_11, 'companion'),
        ],
        xmp: [xmpMapping('exif', 'DateTimeOriginal')],
      },
      'date.created': {
        valueKind: 'temporal',
        exif: [
          exifMapping('exif', 0x90_04),
          exifMapping('exif', 0x92_92, 'companion'),
          exifMapping('exif', 0x90_12, 'companion'),
        ],
        xmp: [
          xmpMapping('exif', 'DateTimeDigitized'),
          xmpMapping('xmp', 'CreateDate'),
        ],
        iptc: [iptcMapping(2, 55), iptcMapping(2, 60)],
      },
      'date.modified': {
        valueKind: 'temporal',
        exif: [
          exifMapping('ifd0', 0x01_32),
          exifMapping('exif', 0x92_90, 'companion'),
          exifMapping('exif', 0x90_10, 'companion'),
        ],
        xmp: [xmpMapping('xmp', 'ModifyDate')],
      },
      description: {
        valueKind: 'text',
        exif: [exifMapping('ifd0', 0x01_0e)],
        xmp: [xmpMapping('dc', 'description')],
        iptc: [iptcMapping(2, 120)],
      },
      author: {
        valueKind: 'text-list',
        exif: [exifMapping('ifd0', 0x01_3b)],
        xmp: [xmpMapping('dc', 'creator')],
        iptc: [iptcMapping(2, 80)],
      },
      copyright: {
        valueKind: 'text',
        exif: [exifMapping('ifd0', 0x82_98)],
        xmp: [xmpMapping('dc', 'rights')],
        iptc: [iptcMapping(2, 116)],
      },
      comment: {
        valueKind: 'text',
        exif: [exifMapping('exif', 0x92_86)],
        xmp: [xmpMapping('exif', 'UserComment')],
      },
      'technical.colorSpace': {
        valueKind: 'code',
        codeScheme: 'exif.colorSpace',
        exif: [exifMapping('exif', 0xa0_01)],
        xmp: [xmpMapping('exif', 'ColorSpace')],
      },
      'technical.orientation': {
        valueKind: 'code',
        codeScheme: 'exif.orientation',
        exif: [exifMapping('ifd0', 0x01_12)],
        xmp: [xmpMapping('tiff', 'Orientation')],
      },
      'technical.bitsPerChannel': {
        valueKind: 'integer-list',
        exif: [exifMapping('ifd0', 0x01_02)],
        xmp: [xmpMapping('tiff', 'BitsPerSample')],
        addable: false,
      },
      'technical.xResolution': {
        valueKind: 'measure',
        unit: 'px/in',
        exif: [
          exifMapping('ifd0', 0x01_1a),
          exifMapping('ifd0', 0x01_28, 'companion'),
        ],
        xmp: [
          xmpMapping('tiff', 'XResolution'),
          xmpMapping('tiff', 'ResolutionUnit'),
        ],
      },
      'technical.yResolution': {
        valueKind: 'measure',
        unit: 'px/in',
        exif: [
          exifMapping('ifd0', 0x01_1b),
          exifMapping('ifd0', 0x01_28, 'companion'),
        ],
        xmp: [
          xmpMapping('tiff', 'YResolution'),
          xmpMapping('tiff', 'ResolutionUnit'),
        ],
      },
    };

    expect(Object.keys(expected).sort()).toEqual(
      [...BASELINE_IMAGE_FIELD_IDS].sort()
    );
    for (const [id, value] of Object.entries(expected)) {
      const definition = getFieldDefinition(id);
      expect(definition?.id, id).toBe(id);
      expect(definition?.valueKind, id).toBe(value.valueKind);
      expect(definition?.unit, id).toBe(value.unit);
      expect(definition?.codeScheme, id).toBe(value.codeScheme);
      expect(definition?.exif ?? [], id).toEqual(value.exif ?? []);
      expect(definition?.xmp ?? [], id).toEqual(value.xmp ?? []);
      expect(definition?.iptc ?? [], id).toEqual(value.iptc ?? []);
      expect(definition?.baselineImage, id).toBe(true);
      expect(definition?.image, id).toEqual(
        value.addable === false
          ? {addable: false}
          : {addable: true, primaryFamily: 'exif'}
      );
    }
  });

  test('resolves the accepted field ambiguities and rejected XMP names', () => {
    expect(getFieldDefinition('exposure.sceneType')?.exif).toEqual([
      exifMapping('exif', 0xa3_01),
    ]);
    expect(getFieldDefinition('exposure.sceneType')?.xmp).toEqual([
      xmpMapping('exif', 'SceneType'),
    ]);
    expect(getFieldDefinition('exposure.sceneCaptureType')?.exif).toEqual([
      exifMapping('exif', 0xa4_06),
    ]);
    expect(getFieldDefinition('exposure.sceneCaptureType')?.xmp).toEqual([
      xmpMapping('exif', 'SceneCaptureType'),
    ]);
    expect(getFieldDefinition('camera.serialNumber')?.exif).toEqual([
      exifMapping('exif', 0xa4_31),
    ]);
    expect(getFieldDefinition('lens.serialNumber')?.exif).toEqual([
      exifMapping('exif', 0xa4_35),
    ]);
    expect(getFieldDefinition('camera.serialNumber')?.xmp).toEqual([
      xmpMapping('exifEX', 'BodySerialNumber'),
    ]);
    expect(getFieldDefinition('lens.serialNumber')?.xmp).toEqual([
      xmpMapping('exifEX', 'LensSerialNumber'),
    ]);
    expect(getFieldDefinition('camera.software')?.xmp).toEqual([
      xmpMapping('tiff', 'Software'),
      xmpMapping('xmp', 'CreatorTool'),
    ]);
    expect(getFieldDefinition('date.created')?.xmp).toEqual([
      xmpMapping('exif', 'DateTimeDigitized'),
      xmpMapping('xmp', 'CreateDate'),
    ]);
    const xmpMappings = FIELD_DEFINITIONS.flatMap(
      (definition) => definition.xmp ?? []
    );
    expect(xmpMappings).not.toContainEqual(xmpMapping('exif', 'ISO'));
    expect(
      xmpMappings.some(
        (mapping) =>
          mapping.localName === 'LensModel' &&
          mapping.namespace !== namespaces.exifEX
      )
    ).toBe(false);
  });

  test('selects recorded primary-family add homes without silent fallback', () => {
    for (const definition of FIELD_DEFINITIONS) {
      const id = definition.id;
      const home = getImageAddHome(id);
      expect(hasImageAddHome(id), id).toBe(home !== undefined);
      if (!definition.image.addable) {
        expect(home, id).toBeUndefined();
        expect(definition.image.primaryFamily, id).toBeUndefined();
        continue;
      }
      expect(home, id).toBeDefined();
      expect(home?.family, id).toBe(definition.image.primaryFamily);
      if (home?.family === 'exif') {
        expect(home.mapping, id).toEqual(
          definition.exif?.find((mapping) => mapping.role === 'value')
        );
      } else if (home?.family === 'xmp') {
        expect(home.mapping, id).toEqual(definition.xmp?.[0]);
      } else if (home?.family === 'iptc') {
        expect(home.mapping, id).toEqual(definition.iptc?.[0]);
      }
    }
    expect(getImageAddHome('comment')).toEqual({
      family: 'exif',
      mapping: exifMapping('exif', 0x92_86),
    });
    expect(getFieldDefinition('comment')?.xmp).toEqual([
      xmpMapping('exif', 'UserComment'),
    ]);
    expect(selectImageAddHome('comment', ['xmp', 'iptc'])).toBeUndefined();
    expect(selectImageAddHome('comment', ['exif'])).toEqual(
      getImageAddHome('comment')
    );
    expect(getImageAddHome('gps.dateTime')).toEqual({
      family: 'xmp',
      mapping: xmpMapping('exif', 'GPSTimeStamp'),
    });
    expect(selectImageAddHome('gps.dateTime', ['exif'])).toBeUndefined();
    expect(getImageAddHome('technical.bitsPerChannel')).toBeUndefined();
    expect(hasImageAddHome('document.title')).toBe(false);
  });

  test('validates values against the definitions they are resolved from', () => {
    for (const definition of FIELD_DEFINITIONS) {
      if (definition.valueKind === 'measure') {
        const result = normalizeValueInput(definition, 2);
        expect(result.ok && result.value, definition.id).toEqual({
          kind: 'measure',
          value: 2,
          unit: definition.unit,
        });
      }
      if (definition.valueKind === 'code') {
        expect(
          normalizeValueInput(definition, {
            kind: 'code',
            scheme: definition.codeScheme!,
            code: '0',
          }).ok,
          definition.id
        ).toBe(true);
        expect(
          normalizeValueInput(definition, {
            kind: 'code',
            scheme: 'exif.notRegistered',
            code: '0',
          }).ok,
          definition.id
        ).toBe(false);
      }
    }
  });

  test('keeps read-only bits and code schemes in registry data', () => {
    expect(getFieldDefinition('technical.bitsPerChannel')?.image.addable).toBe(
      false
    );
    expect(getFieldDefinition('technical.orientation')?.codeScheme).toBe(
      'exif.orientation'
    );
    expect(getFieldDefinition('camera.make')?.exif).toEqual([
      {ifd: 'ifd0', tag: 0x01_0f, role: 'value'},
    ]);
    expect(isFieldId('document.custom.title')).toBe(true);
    expect(isFieldId('not.a.field')).toBe(false);
    expect(FIELD_DEFINITIONS.length).toBeGreaterThan(37);
  });
});

describe('value codecs', () => {
  test('reduces exact rationals and converts APEX measures', () => {
    expect(rational(4, 8)).toEqual({numerator: 1, denominator: 2});
    expect(rational(4, -8)).toEqual({numerator: -1, denominator: 2});
    const shutter = shutterSpeedFromApex({numerator: 5, denominator: 1});
    expect(shutter?.unit).toBe('s');
    expect(shutter?.value).toBeCloseTo(1 / 32, 12);
    expect(shutter?.derived).toBe(true);
    const aperture = apertureFromApex({numerator: 5, denominator: 1});
    expect(aperture?.value).toBeCloseTo(2 ** 2.5, 12);
    expect(shutterSpeedToApex(1 / 125)).toBeCloseTo(6.965784284662087, 12);
    expect(apertureToApex(8)).toBeCloseTo(6, 12);
    const resolution = resolutionFromPixelsPerCentimeter({
      numerator: 300,
      denominator: 1,
    });
    expect(resolution?.value).toBe(762);
    expect(resolution?.exact).toEqual({numerator: 762, denominator: 1});
    expect(resolution?.unit).toBe('px/in');
    expect(resolution?.derived).toBe(true);
    const exactResolution = resolutionFromPixelsPerCentimeter({
      numerator: 1,
      denominator: 3,
    });
    expect(exactResolution?.exact).toEqual({numerator: 127, denominator: 150});
    expect(exactResolution?.value).toBe(127 / 150);
    expect(
      resolutionToPixelsPerCentimeter({numerator: 127, denominator: 150})
    ).toEqual({numerator: 1, denominator: 3});
    expect(
      multiplyRational(
        {numerator: 2, denominator: 3},
        {numerator: 3, denominator: 4}
      )
    ).toEqual({numerator: 1, denominator: 2});
    expect(
      multiplyRational(
        {numerator: Number.MAX_SAFE_INTEGER, denominator: 1},
        {numerator: 2, denominator: 1}
      )
    ).toBeNull();
    expect(ratiosEqual(rational(4, 8)!, rational(1, 2)!)).toBe(true);
    expect(
      measureFromRational({numerator: 1, denominator: 3}, 'mm', {derived: true})
        ?.exact
    ).toEqual({numerator: 1, denominator: 3});
  });

  test('parses EXIF dates without inventing a time zone', () => {
    const plain = parseExifDateTime('2024:02:29 23:59:58');
    expect(plain.state).toBe('incomplete');
    expect(plain.value).toMatchObject({
      year: 2024,
      month: 2,
      day: 29,
      hour: 23,
      minute: 59,
      second: 58,
      zone: 'floating',
      utcOffsetMinutes: null,
      precision: 'second',
    });
    expect(plain.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      'EXIF_OFFSET_MISSING',
    ]);
    const emptyOffset = parseExifDateTime('2024:02:29 23:59:58', {offset: ''});
    expect(emptyOffset.state).toBe('incomplete');
    expect(emptyOffset.value?.year).toBe(2024);
    expect(
      emptyOffset.diagnostics.some(
        (diagnostic) => diagnostic.code === 'EXIF_OFFSET_MISSING'
      )
    ).toBe(true);
    const withCompanions = parseExifDateTime('2024:02:29 23:59:58', {
      subsecond: '0420',
      offset: '+05:30',
    });
    expect(withCompanions.state).toBe('known');
    expect(withCompanions.value).toMatchObject({
      fractionalSecond: '0420',
      zone: 'stated',
      utcOffsetMinutes: 330,
      precision: 'subsecond',
    });
    expect(formatExifDateTime(withCompanions.value!)).toBe(
      '2024:02:29 23:59:58'
    );
    expect(formatExifOffset(-330)).toBe('-05:30');
    expect(
      formatGpsDate({
        kind: 'temporal',
        includesDate: true,
        includesTime: false,
        year: 2024,
        month: 1,
        day: 2,
        zone: 'defined-utc',
        utcOffsetMinutes: 0,
        precision: 'day',
      })
    ).toBe('2024:01:02');
    const bad = parseExifDateTime('2023:02:29 12:00:00');
    expect(bad.state).toBe('invalid');
    expect(bad.value).toBeNull();
    const incomplete = parseExifDateTime('2024:01:02 03:04:05', {
      offset: 'UTC',
    });
    expect(incomplete.state).toBe('incomplete');
    expect(incomplete.value?.year).toBe(2024);
    expect(incomplete.value?.zone).toBe('unknown');
    expect(incomplete.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(
      ['EXIF_OFFSET_INVALID']
    );
  });

  test('parses GPS and ISO temporal values distinctly', () => {
    const gpsDate = parseGpsDate('2024:12:26');
    expect(gpsDate.value).toMatchObject({
      zone: 'defined-utc',
      utcOffsetMinutes: 0,
      includesTime: false,
    });
    const gpsTime = parseGpsTime('14:25:51.500');
    expect(gpsTime.value).toMatchObject({
      zone: 'defined-utc',
      includesDate: false,
      fractionalSecond: '500',
      precision: 'subsecond',
    });
    const iso = parseIsoTemporal('2024-12-26T14:25:51.12+01:00');
    expect(iso.value).toMatchObject({
      zone: 'stated',
      utcOffsetMinutes: 60,
      precision: 'subsecond',
    });
    expect(formatIsoTemporal(iso.value!)).toBe('2024-12-26T14:25:51.12+01:00');
    const partial = parseIsoTemporal('2024-12');
    expect(partial.value).toMatchObject({
      includesTime: false,
      precision: 'month',
    });
    const definedUtc = parseIsoTemporal('2024-12-26', {
      defaultZone: 'defined-utc',
    });
    expect(definedUtc.value).toMatchObject({
      zone: 'defined-utc',
      utcOffsetMinutes: 0,
    });
    const pinnedUtc = parseIsoTemporal('2024-12-26', {
      defaultZone: 'defined-utc',
      defaultUtcOffsetMinutes: 120,
    });
    expect(pinnedUtc.value).toMatchObject({
      zone: 'defined-utc',
      utcOffsetMinutes: 0,
    });
    expect(formatGpsTime(gpsTime.value!)).toBe('14:25:51.500');
    expect(parseIsoTemporal('2024-13').state).toBe('invalid');
  });

  test('decodes signed coordinates and rejects missing references', () => {
    const north = parseExifCoordinate(
      [
        {numerator: 48, denominator: 1},
        {numerator: 30, denominator: 1},
        {numerator: 0, denominator: 1},
      ],
      'N',
      'latitude'
    );
    expect(north.state).toBe('known');
    expect(north.value?.degrees).toBeCloseTo(48.5, 12);
    const south = parseExifCoordinate(
      [
        {numerator: 33, denominator: 1},
        {numerator: 51, denominator: 1},
        {numerator: 0, denominator: 1},
      ],
      'S',
      'latitude'
    );
    expect(south.value?.degrees).toBeCloseTo(-33.85, 12);
    const missing = parseExifCoordinate(
      [
        {numerator: 1, denominator: 1},
        {numerator: 0, denominator: 1},
        {numerator: 0, denominator: 1},
      ],
      null,
      'latitude'
    );
    expect(missing.state).toBe('incomplete');
    expect(missing.value).toBeNull();
    const wrong = parseExifCoordinate(
      [
        {numerator: 1, denominator: 1},
        {numerator: 0, denominator: 1},
        {numerator: 0, denominator: 1},
      ],
      'E',
      'latitude'
    );
    expect(wrong.state).toBe('invalid');
    const outOfRange = parseExifCoordinate(
      [
        {numerator: 91, denominator: 1},
        {numerator: 0, denominator: 1},
        {numerator: 0, denominator: 1},
      ],
      'N',
      'latitude'
    );
    expect(outOfRange.state).toBe('invalid');
    const encoded = coordinateToExifParts({
      kind: 'coordinate',
      axis: 'longitude',
      degrees: -1.5,
    });
    expect(encoded.ok).toBe(true);
    if (encoded.ok) {
      expect(encoded.value.reference).toBe('W');
      expect(encoded.value.degrees[0].numerator).toBe(1);
      expect(encoded.value.degrees[1].numerator).toBe(30);
    }
  });

  test('maps enum schemes and keeps unknown EXIF codes visible', () => {
    const orientation = codeFromExifNumber('exif.orientation', 6);
    expect(orientation.ok && orientation.value).toMatchObject({
      code: '6',
      label: 'Rotate 90 CW',
    });
    const unknown = codeFromExifNumber('exif.orientation', 99);
    expect(unknown.ok && unknown.value.code).toBe('99');
    expect(unknown.ok && unknown.value.label).toBeUndefined();
    const wb = codeFromXmpValue('exif.whiteBalance', 'Manual');
    expect(wb.ok && wb.value.code).toBe('1');
    expect(codeFromXmpValue('exif.whiteBalance', 'Manual-ish').ok).toBe(false);
    for (const spelling of [
      'CenterWeightedAverageLegacy',
      'Center-weighted average',
      'Multi-spot',
    ]) {
      expect(codeFromXmpValue('exif.meteringMode', spelling).ok).toBe(false);
    }
    expect(
      codeFromXmpValue('exif.meteringMode', 'CenterWeightedAverage')
    ).toMatchObject({
      ok: true,
      value: {code: '2', label: 'Center-weighted average'},
    });
    expect(codeFromXmpValue('exif.meteringMode', 'MultiSpot')).toMatchObject({
      ok: true,
      value: {code: '4', label: 'Multi-spot'},
    });
    expect(codeFromXmpValue('exif.contrast', 'Low').ok).toBe(false);
    expect(codeFromXmpValue('exif.contrast', 'Soft')).toMatchObject({
      ok: true,
      value: {code: '1', label: 'Soft'},
    });
    expect(codeFromXmpValue('exif.sharpness', 'High').ok).toBe(false);
    expect(
      codeToXmpValue({kind: 'code', scheme: 'exif.whiteBalance', code: '0'})
    ).toEqual({ok: true, value: '0'});
    expect(
      codeToXmpValue({
        kind: 'code',
        scheme: 'exif.whiteBalance',
        code: '0',
        label: 'Auto',
      }).ok
    ).toBe(true);
  });

  test('decodes the EXIF Flash bitfield without guessing', () => {
    const auto = decodeExifFlash(0x00_1f);
    expect(auto.ok && auto.value).toEqual({
      kind: 'flash',
      fired: true,
      mode: 'auto',
      redEye: false,
      returnDetected: true,
    });
    const redEye = decodeExifFlash(0x00_41);
    expect(redEye.ok && redEye.value.redEye).toBe(true);
    const noFlashInformation = decodeExifFlash(0);
    expect(noFlashInformation.ok).toBe(true);
    if (noFlashInformation.ok) {
      expect(noFlashInformation.value).toMatchObject({
        fired: false,
        mode: 'unknown',
        returnDetected: null,
      });
    }
    expect(decodeExifFlash(0x00_03).ok).toBe(false);
    const encoded = encodeExifFlash({
      kind: 'flash',
      fired: true,
      mode: 'auto',
      redEye: false,
      returnDetected: true,
    });
    expect(encoded.ok && encoded.value).toBe(0x00_1f);
    expect(
      encodeExifFlash({
        kind: 'flash',
        fired: true,
        mode: 'unknown',
        redEye: null,
        returnDetected: null,
      }).ok
    ).toBe(false);
    expect(
      encodeExifFlash({
        kind: 'flash',
        fired: false,
        mode: 'unknown',
        redEye: false,
        returnDetected: null,
      })
    ).toEqual({ok: true, value: 0});
  });

  test('decodes strict text encodings and PDFDocEncoding', () => {
    expect(decodeAscii(Uint8Array.of(0x41, 0x42, 0))).toEqual({
      ok: true,
      value: 'AB',
    });
    expect(decodeAscii(Uint8Array.of(0x41, 0x80)).ok).toBe(false);
    const ascii = encodeExifAscii('A');
    expect(ascii.ok && Array.from(ascii.value)).toEqual([0x41, 0]);
    expect(encodeExifAscii('é').ok).toBe(false);
    expect(decodeUtf8(new Uint8Array([0xc3, 0x28])).ok).toBe(false);
    expect(decodePdfDocEncoding(Uint8Array.of(0x80, 0xa0)).ok).toBe(true);
    const pdfDoc = decodePdfDocEncoding(Uint8Array.of(0x80, 0xa0));
    expect(pdfDoc.ok && pdfDoc.value).toBe('•€');
    const encoded = encodePdfDocEncoding('•€');
    expect(encoded.ok && Array.from(encoded.value)).toEqual([0x80, 0xa0]);
    expect(encodePdfDocEncoding('漢').ok).toBe(false);
    for (const undefinedByte of [
      0x00, 0x08, 0x0b, 0x0c, 0x0e, 0x17, 0x7f, 0x9f, 0xad,
    ]) {
      expect(decodePdfDocEncoding(Uint8Array.of(undefinedByte)).ok).toBe(false);
    }
    expect(decodePdfDocEncoding(Uint8Array.of(0x09, 0x0a, 0x0d))).toEqual({
      ok: true,
      value: '\t\n\r',
    });
    expect(encodePdfDocEncoding('\t\n\r')).toEqual({
      ok: true,
      value: Uint8Array.of(0x09, 0x0a, 0x0d),
    });
    expect(encodePdfDocEncoding('\u00ad').ok).toBe(false);
    expect(decodeUtf16(Uint8Array.of(0xd8, 0x00), false).ok).toBe(false);
    expect(decodeUtf16(Uint8Array.of(0x00), false).ok).toBe(false);
    expect(decodeLatin1(Uint8Array.of(0x00, 0x80, 0xff))).toBe(
      '\u0000\u0080\u00ff'
    );
    const utf16 = Uint8Array.of(
      0x55,
      0x4e,
      0x49,
      0x43,
      0x4f,
      0x44,
      0x45,
      0x00,
      0x4f,
      0x60,
      0x59,
      0x7d
    );
    const comment = decodeExifUserComment(utf16);
    expect(comment.ok && comment.value.text).toBe('你好');
    expect(decodeExifUserComment(new Uint8Array(8)).ok).toBe(false);
    const encodedComment = encodeExifUserComment('你好', 'big');
    expect(
      encodedComment.ok && decodeExifUserComment(encodedComment.value, 'big')
    ).toEqual({
      ok: true,
      value: {kind: 'text', text: '你好'},
    });
    const asciiComment = encodeExifUserComment('hello');
    expect(
      asciiComment.ok && decodeExifUserComment(asciiComment.value)
    ).toEqual({
      ok: true,
      value: {kind: 'text', text: 'hello'},
    });
    expect(encodeExifUserComment('a\0b').ok).toBe(false);
    const unicodePrefix = [0x55, 0x4e, 0x49, 0x43, 0x4f, 0x44, 0x45, 0];
    const unicodeBody = (...bytes: Array<number>): Uint8Array =>
      Uint8Array.of(...unicodePrefix, ...bytes);
    expect(
      decodeExifUserComment(unicodeBody(0x60, 0x4f, 0x7d, 0x59), 'little')
    ).toEqual({ok: true, value: {kind: 'text', text: '你好'}});
    expect(
      decodeExifUserComment(unicodeBody(0xfe, 0xff, 0x00, 0x41), 'little')
    ).toEqual({ok: true, value: {kind: 'text', text: 'A'}});
    expect(
      decodeExifUserComment(unicodeBody(0xff, 0xfe, 0x41, 0x00), 'big')
    ).toEqual({ok: true, value: {kind: 'text', text: 'A'}});
    expect(
      decodeExifUserComment(unicodeBody(0xfe, 0xff, 0xd8, 0x00), 'big').ok
    ).toBe(false);
    expect(
      decodeExifUserComment(
        Uint8Array.of(0x4a, 0x49, 0x53, 0, 0, 0, 0, 0, 0x1b, 0x24, 0x42)
      ).ok
    ).toBe(false);
    expect(
      decodeExifUserComment(Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 0x41)).ok
    ).toBe(false);
    expect(decodeExifUserComment(new Uint8Array(7)).ok).toBe(false);
    expect(
      decodeExifUserComment(
        Uint8Array.of(0x41, 0x53, 0x43, 0x49, 0x49, 0, 0, 0, 0x80)
      ).ok
    ).toBe(false);
  });

  test('round-trips generated measures and coordinates without rounding', () => {
    let state = 0x2_f6_e2_b1;
    const nextRandom = (): number => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state / 0x1_00_00_00_00;
    };
    for (let index = 0; index < 120; index += 1) {
      const numerator = 1 + Math.floor(nextRandom() * 60);
      const denominator = 1 + Math.floor(nextRandom() * 60);
      const apex = rational(numerator, denominator)!;
      const apexValue = numerator / denominator;
      const shutter = shutterSpeedFromApex(apex);
      expect(shutter?.unit).toBe('s');
      expect(shutter?.derived).toBe(true);
      expect(shutter?.value).toBeCloseTo(2 ** -apexValue, 12);
      expect(shutterSpeedToApex(shutter!.value)).toBeCloseTo(apexValue, 12);
      const aperture = apertureFromApex(apex);
      expect(aperture?.unit).toBe('f-number');
      expect(aperture?.derived).toBe(true);
      expect(aperture?.value).toBeCloseTo(2 ** (apexValue / 2), 12);
      expect(apertureToApex(aperture!.value)).toBeCloseTo(apexValue, 12);
      const expectedResolution = rational(numerator * 127, denominator * 50)!;
      const resolution = resolutionFromPixelsPerCentimeter(apex);
      expect(resolution?.unit).toBe('px/in');
      expect(resolution?.derived).toBe(true);
      expect(resolution?.exact).toEqual(expectedResolution);
      expect(resolution?.value).toBe(
        expectedResolution.numerator / expectedResolution.denominator
      );
      expect(resolutionToPixelsPerCentimeter(resolution!.exact!)).toEqual(apex);
      const measure = measureFromRational(apex, 'mm', {derived: true});
      expect(measure?.value).toBe(apexValue);
      expect(measure?.exact).toEqual(apex);
      expect(measure?.derived).toBe(true);

      const axis = index % 2 === 0 ? 'latitude' : 'longitude';
      const maxDegrees = axis === 'latitude' ? 89 : 179;
      const degree = Math.floor(nextRandom() * (maxDegrees + 1));
      const minute = Math.floor(nextRandom() * 60);
      const secondNumerator = Math.floor(nextRandom() * 60);
      const secondDenominator = 1 + Math.floor(nextRandom() * 10);
      const absolute =
        degree + minute / 60 + secondNumerator / (secondDenominator * 3600);
      const negative = absolute !== 0 && nextRandom() < 0.5;
      const reference =
        axis === 'latitude' ? (negative ? 'S' : 'N') : negative ? 'W' : 'E';
      const parsed = parseExifCoordinate(
        [
          {numerator: degree, denominator: 1},
          {numerator: minute, denominator: 1},
          {numerator: secondNumerator, denominator: secondDenominator},
        ],
        reference,
        axis
      );
      expect(parsed.state).toBe('known');
      expect(parsed.value?.axis).toBe(axis);
      expect(parsed.value?.degrees).toBeCloseTo(
        negative ? -absolute : absolute,
        12
      );
      const parts = coordinateToExifParts(parsed.value!);
      expect(parts.ok).toBe(true);
      if (parts.ok) {
        expect(parts.value.reference).toBe(reference);
        const again = parseExifCoordinate(
          parts.value.degrees,
          parts.value.reference,
          axis
        );
        expect(again.state).toBe('known');
        expect(again.value?.degrees).toBeCloseTo(
          negative ? -absolute : absolute,
          8
        );
      }
    }
  });

  test('round-trips every controlled code and standard Flash code', () => {
    for (const [scheme, definition] of Object.entries(CODE_SCHEMES)) {
      for (const [code, label] of Object.entries(definition.labels)) {
        const decoded = codeFromExifNumber(scheme, Number(code));
        expect(decoded).toEqual({
          ok: true,
          value: {kind: 'code', scheme, code, label},
        });
        if (decoded.ok) {
          expect(codeToExifNumber(decoded.value)).toEqual({
            ok: true,
            value: Number(code),
          });
        }
      }
      for (const [text, code] of Object.entries(definition.xmp)) {
        const decoded = codeFromXmpValue(scheme, text);
        expect(decoded.ok).toBe(true);
        if (decoded.ok) {
          expect(decoded.value.code).toBe(code);
          expect(decoded.value.label).toBe(definition.labels[code]);
          const encoded = codeToXmpValue(decoded.value);
          expect(encoded.ok).toBe(true);
          if (encoded.ok) {
            expect(encoded.value).toBe(code);
          }
        }
      }
      const unknown = codeFromExifNumber(scheme, 12_345);
      expect(unknown.ok).toBe(true);
      if (unknown.ok) {
        expect(unknown.value).toEqual({kind: 'code', scheme, code: '12345'});
        expect(codeToXmpValue(unknown.value).ok).toBe(false);
      }
    }
    expect(codeFromExifNumber('exif.orientation', -1).ok).toBe(false);
    expect(codeFromExifNumber('exif.orientation', 1.5).ok).toBe(false);
    expect(codeFromExifNumber('exif.unknown', 1).ok).toBe(false);
    expect(codeFromXmpValue('exif.unknown', 'Auto').ok).toBe(false);
    expect(
      codeToExifNumber({
        kind: 'code',
        scheme: 'exif.orientation',
        code: '-1',
      }).ok
    ).toBe(false);
    expect(
      codeToExifNumber({
        kind: 'code',
        scheme: 'exif.orientation',
        code: '01',
      }).ok
    ).toBe(false);
    expect(
      codeToExifNumber({
        kind: 'code',
        scheme: 'exif.orientation',
        code: '4294967296',
      }).ok
    ).toBe(false);
    expect(
      codeToXmpValue({kind: 'code', scheme: 'exif.unknown', code: '1'}).ok
    ).toBe(false);
    const standardFlashCodes = [
      0x00, 0x01, 0x05, 0x07, 0x08, 0x09, 0x0d, 0x0f, 0x10, 0x14, 0x18, 0x19,
      0x1d, 0x1f, 0x20, 0x30, 0x41, 0x45, 0x47, 0x49, 0x4d, 0x4f, 0x59, 0x5d,
      0x5f,
    ];
    for (let input = -1; input <= 0x1_00; input += 1) {
      expect(decodeExifFlash(input).ok).toBe(
        standardFlashCodes.includes(input)
      );
    }
    for (const input of standardFlashCodes) {
      const decoded = decodeExifFlash(input);
      expect(decoded.ok).toBe(true);
      if (decoded.ok) {
        const encoded = encodeExifFlash(decoded.value);
        expect(encoded.ok).toBe(true);
        if (encoded.ok) {
          const again = decodeExifFlash(encoded.value);
          expect(again).toEqual({ok: true, value: decoded.value});
        }
      }
    }
  });

  test('enforces coordinate limits and rejects malformed helper inputs', () => {
    const zero = {numerator: 0, denominator: 1};
    const cases = [
      [[{numerator: 90, denominator: 1}, zero, zero], 'N', 'latitude', 'known'],
      [[{numerator: 90, denominator: 1}, zero, zero], 'S', 'latitude', 'known'],
      [
        [{numerator: 90, denominator: 1}, zero, {numerator: 1, denominator: 1}],
        'N',
        'latitude',
        'invalid',
      ],
      [
        [{numerator: 180, denominator: 1}, zero, zero],
        'E',
        'longitude',
        'known',
      ],
      [
        [{numerator: 180, denominator: 1}, zero, zero],
        'W',
        'longitude',
        'known',
      ],
      [
        [
          {numerator: 180, denominator: 1},
          zero,
          {numerator: 1, denominator: 1},
        ],
        'W',
        'longitude',
        'invalid',
      ],
      [
        [
          {numerator: 59, denominator: 1},
          {numerator: 60, denominator: 1},
          zero,
        ],
        'N',
        'latitude',
        'invalid',
      ],
      [
        [
          {numerator: 59, denominator: 1},
          {numerator: 59, denominator: 1},
          {numerator: 60, denominator: 1},
        ],
        'N',
        'latitude',
        'invalid',
      ],
      [
        [{numerator: -1, denominator: 1}, zero, zero],
        'N',
        'latitude',
        'invalid',
      ],
      [
        [{numerator: 1, denominator: 1}, zero, zero],
        '',
        'latitude',
        'incomplete',
      ],
      [
        [{numerator: 1, denominator: 1}, zero, zero],
        'E',
        'latitude',
        'invalid',
      ],
    ] as const;
    for (const [degrees, reference, axis, expectedState] of cases) {
      expect(parseExifCoordinate(degrees, reference, axis).state).toBe(
        expectedState
      );
    }
    expect(parseExifCoordinate(null, 'N', 'latitude').state).toBe('invalid');
    expect(
      parseExifCoordinate(
        [
          {numerator: 10, denominator: 1},
          {numerator: 30, denominator: 1},
          zero,
        ],
        'S',
        'latitude'
      ).value?.degrees
    ).toBeCloseTo(-10.5, 12);
    expect(
      coordinateToExifParts({
        kind: 'coordinate',
        axis: 'latitude',
        degrees: 90.0001,
      }).ok
    ).toBe(false);
    expect(
      coordinateToExifParts({
        kind: 'coordinate',
        axis: 'longitude',
        degrees: -180,
      })
    ).toEqual({
      ok: true,
      value: {
        degrees: [
          {numerator: 180, denominator: 1},
          {numerator: 0, denominator: 1},
          {numerator: 0, denominator: 1_000_000},
        ],
        reference: 'W',
      },
    });
    expect(shutterSpeedToApex(0)).toBeNull();
    expect(shutterSpeedToApex(-1)).toBeNull();
    expect(shutterSpeedToApex(Number.NaN)).toBeNull();
    expect(shutterSpeedToApex(Number.POSITIVE_INFINITY)).toBeNull();
    expect(apertureToApex(0)).toBeNull();
    expect(apertureToApex(-2)).toBeNull();
    expect(apertureToApex(Number.NaN)).toBeNull();
    expect(shutterSpeedFromApex({numerator: -2000, denominator: 1})).toBeNull();
    expect(apertureFromApex({numerator: 2048, denominator: 1})).toBeNull();
    expect(rational(1, 0)).toBeNull();
    expect(rational(1.5, 2)).toBeNull();
    expect(
      measureFromRational({numerator: 1, denominator: 0}, 'mm')
    ).toBeNull();
    expect(formatExifOffset(1440)).toBeNull();
    expect(formatExifOffset(-1440)).toBeNull();
    expect(formatExifOffset(1.5)).toBeNull();
    expect(
      formatGpsTime({
        kind: 'temporal',
        includesDate: false,
        includesTime: true,
        hour: 1,
        minute: 2,
        zone: 'defined-utc',
        utcOffsetMinutes: 0,
        precision: 'minute',
      })
    ).toBeNull();
  });
});

describe('request normalization and selection', () => {
  test('defaults subject and targets and rejects duplicate field changes', () => {
    const normalized = normalizeEditRequest({
      changes: [
        {op: 'set', field: 'camera.make', value: 'X'},
        {op: 'delete', field: 'description'},
      ],
    });
    expect(normalized.ok).toBe(true);
    if (normalized.ok) {
      expect(normalized.value.changes[0]).toMatchObject({
        subject: 'root',
        targets: {mode: 'all'},
      });
      expect(normalized.value.changes[1]).toMatchObject({
        op: 'delete',
        subject: 'root',
        targets: {mode: 'all'},
      });
    }
    const duplicate = normalizeEditRequest({
      changes: [
        {op: 'set', field: 'camera.make', value: 'X'},
        {op: 'delete', field: 'camera.make'},
      ],
    });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) {
      expect(duplicate.error.code).toBe('INVALID_REQUEST');
    }
    expect(
      normalizeEditRequest({
        changes: [{op: 'set', field: 'not.a.field', value: 'x'}],
      }).ok
    ).toBe(false);
  });

  test('selects only/allExcept and rejects ids from another field view', () => {
    const view: FieldView = {
      field: 'comment',
      valueKind: 'text',
      occurrences: [makeOccurrence('a'), makeOccurrence('b')],
      disagreement: false,
    };
    const only = selectOccurrences(view, {mode: 'only', occurrences: ['b']});
    expect(only.ok && only.value.selected.map((item) => item.id)).toEqual([
      'b',
    ]);
    expect(only.ok && only.value.excluded.map((item) => item.id)).toEqual([
      'a',
    ]);
    const except = selectOccurrences(view, {mode: 'allExcept', exclude: ['a']});
    expect(except.ok && except.value.selected.map((item) => item.id)).toEqual([
      'b',
    ]);
    expect(except.ok && except.value.excluded.map((item) => item.id)).toEqual([
      'a',
    ]);
    expect(selectOccurrences(view, {mode: 'only', occurrences: ['z']}).ok).toBe(
      false
    );
    expect(
      selectOccurrences(view, {mode: 'allExcept', exclude: ['z']}).ok
    ).toBe(false);
  });

  test('validates ValueInput by field kind and supports exact equality', () => {
    const text = getFieldDefinition('camera.make')!;
    expect(normalizeValueInput(text, 'Camera')).toEqual({
      ok: true,
      value: {kind: 'text', text: 'Camera'},
    });
    expect(normalizeValueInput(text, 5).ok).toBe(false);
    const measure = getFieldDefinition('exposure.shutterSpeed')!;
    expect(normalizeValueInput(measure, 0.008).ok).toBe(true);
    expect(
      normalizeValueInput(measure, {kind: 'measure', value: 1, unit: 'mm'}).ok
    ).toBe(false);
    const coord = getFieldDefinition('gps.latitude')!;
    expect(normalizeValueInput(coord, 90).ok).toBe(true);
    expect(normalizeValueInput(coord, 90.01).ok).toBe(false);
    expect(
      normalizeValueInput(coord, {
        kind: 'coordinate',
        axis: 'longitude',
        degrees: 1,
      }).ok
    ).toBe(false);
    const author = getFieldDefinition('author')!;
    expect(normalizeValueInput(author, ['A', 'B'])).toEqual({
      ok: true,
      value: {
        kind: 'text-list',
        items: [
          {kind: 'text', text: 'A'},
          {kind: 'text', text: 'B'},
        ],
      },
    });
    expect(normalizeValueInput(author, 'A').ok).toBe(false);
    expect(
      typedValuesEqual(
        {
          kind: 'measure',
          value: 1,
          unit: 's',
          exact: {numerator: 1, denominator: 1},
        },
        {
          kind: 'measure',
          value: 1,
          unit: 's',
          exact: {numerator: 2, denominator: 2},
        }
      )
    ).toBe(true);
    expect(
      typedValuesEqual(
        {kind: 'text', text: 'A'},
        {kind: 'text', text: 'A', lang: 'en'}
      )
    ).toBe(false);
  });

  test('normalizes selectors and proof removal and rejects malformed set values without mutating the caller', () => {
    const onlyIds = ['a', 'b'];
    const only = normalizeEditRequest({
      changes: [
        {
          op: 'set',
          field: 'camera.make',
          value: 'Camera',
          targets: {mode: 'only', occurrences: onlyIds},
        },
      ],
    });
    expect(only.ok).toBe(true);
    if (!only.ok) {
      return;
    }
    expect(only.value.changes[0]).toEqual({
      op: 'set',
      subject: 'root',
      field: 'camera.make',
      value: 'Camera',
      targets: {mode: 'only', occurrences: ['a', 'b']},
    });
    onlyIds.push('mutated');
    expect(only.value.changes[0]).toMatchObject({
      targets: {mode: 'only', occurrences: ['a', 'b']},
    });

    const excludeIds = ['b'];
    const except = normalizeEditRequest({
      changes: [
        {
          op: 'delete',
          field: 'camera.make',
          targets: {mode: 'allExcept', exclude: excludeIds},
        },
      ],
    });
    expect(except.ok).toBe(true);
    if (except.ok) {
      expect(except.value.changes[0]).toEqual({
        op: 'delete',
        subject: 'root',
        field: 'camera.make',
        targets: {mode: 'allExcept', exclude: ['b']},
      });
      excludeIds.push('mutated');
      expect(except.value.changes[0]).toMatchObject({
        targets: {mode: 'allExcept', exclude: ['b']},
      });
    }

    for (const targets of [
      {mode: 'only', occurrences: new Array(1)},
      {mode: 'allExcept', exclude: new Array(1)},
    ]) {
      expect(() =>
        normalizeInvalidRequest({
          changes: [{op: 'delete', field: 'camera.make', targets}],
        })
      ).toThrow(TypeError);
    }

    expect(
      normalizeEditRequest({
        changes: [
          {op: 'remove', target: {kind: 'c2pa-store', id: 'proof'}},
          {op: 'remove', target: {kind: 'signature', id: 'signature'}},
        ],
      })
    ).toEqual({
      ok: true,
      value: {
        changes: [
          {op: 'remove', target: {kind: 'c2pa-store', id: 'proof'}},
          {op: 'remove', target: {kind: 'signature', id: 'signature'}},
        ],
      },
    });
    expect(() =>
      normalizeInvalidRequest({
        changes: [{op: 'remove', target: {kind: 'other', id: 'proof'}}],
      })
    ).toThrow(TypeError);

    expect(
      normalizeInvalidRequest({
        changes: [
          {
            op: 'set',
            field: 'camera.make',
            value: 'Camera',
            targets: {mode: 'somewhere'},
          },
        ],
      })
    ).toMatchObject({ok: false, error: {code: 'VALUE_INVALID'}});
    for (const value of [
      null,
      undefined,
      {kind: 'bogus'},
      {kind: 'text'},
      {kind: 'text', text: 7},
      new Array(2),
    ]) {
      expect(
        normalizeInvalidRequest({
          changes: [{op: 'set', field: 'camera.make', value}],
        })
      ).toMatchObject({ok: false, error: {code: 'VALUE_INVALID'}});
    }

    const originalValue = {kind: 'text' as const, text: 'Camera', lang: 'en'};
    const request: EditRequest = {
      changes: [{op: 'set', field: 'camera.make', value: originalValue}],
    };
    const normalized = normalizeEditRequest(request);
    expect(normalized.ok).toBe(true);
    expect(request.changes[0]).not.toHaveProperty('subject');
    expect(request.changes[0]).not.toHaveProperty('targets');
    originalValue.text = 'Changed';
    if (normalized.ok) {
      expect(normalized.value.changes[0]).toEqual({
        op: 'set',
        subject: 'root',
        field: 'camera.make',
        value: {kind: 'text', text: 'Camera', lang: 'en'},
        targets: {mode: 'all'},
      });
    }
  });

  test('plans set and delete outcomes and acknowledges remaining and excluded copies', () => {
    const newValue = {kind: 'text' as const, text: 'New'};
    const setView: FieldView = {
      field: 'comment',
      valueKind: 'text',
      occurrences: [
        {...makeOccurrence('equal'), value: newValue},
        {...makeOccurrence('replace'), value: {kind: 'text', text: 'Old'}},
        {...makeOccurrence('read-only'), editable: false},
      ],
      disagreement: false,
    };
    const setPlan = planFieldChange({
      change: 0,
      op: 'set',
      view: setView,
      subject: 'root',
      targets: {mode: 'all'},
      value: newValue,
      addScope: 'exif:comment',
    });
    expect(
      setPlan.operations.map((operation) => [
        operation.occurrence,
        operation.outcome,
        operation.reason,
      ])
    ).toEqual([
      ['equal', 'unchanged', undefined],
      ['replace', 'replace', undefined],
      ['read-only', 'blocked', 'OCCURRENCE_READ_ONLY'],
    ]);
    expect(setPlan.blockers.map((item) => item.code)).toEqual([
      'OCCURRENCE_READ_ONLY',
    ]);
    expect(setPlan.effects).toEqual([]);

    const excludedPlan = planFieldChange({
      change: 1,
      op: 'set',
      view: setView,
      subject: 'root',
      targets: {mode: 'allExcept', exclude: ['replace']},
      value: newValue,
      addScope: 'exif:comment',
    });
    expect(
      excludedPlan.operations.map((operation) => [
        operation.occurrence,
        operation.outcome,
      ])
    ).toEqual([
      ['equal', 'unchanged'],
      ['read-only', 'blocked'],
      ['replace', 'excluded'],
    ]);
    expect(excludedPlan.effects).toEqual([
      {
        code: 'COPY_REMAINS',
        message: 'Change 1 deliberately leaves 1 comment occurrence.',
        requiresAcknowledgement: true,
        targets: ['replace'],
      },
    ]);

    const onlyLeftover = planFieldChange({
      change: 8,
      op: 'set',
      view: setView,
      subject: 'root',
      targets: {mode: 'only', occurrences: ['replace']},
      value: newValue,
      addScope: 'exif:comment',
    });
    expect(
      onlyLeftover.operations.map((operation) => [
        operation.occurrence,
        operation.outcome,
        operation.reason,
      ])
    ).toEqual([
      ['replace', 'replace', undefined],
      ['equal', 'excluded', 'EXCLUDED_BY_REQUEST'],
      ['read-only', 'excluded', 'EXCLUDED_BY_REQUEST'],
    ]);
    expect(onlyLeftover.effects).toEqual([
      {
        code: 'COPY_REMAINS',
        message: 'Change 8 deliberately leaves 2 comment occurrences.',
        requiresAcknowledgement: true,
        targets: ['equal', 'read-only'],
      },
    ]);

    const unrepresentable = planFieldChange({
      change: 2,
      op: 'set',
      view: setView,
      subject: 'root',
      targets: {mode: 'only', occurrences: ['replace', 'equal']},
      value: newValue,
      addScope: 'exif:comment',
      isRepresentable: (occurrence) => occurrence.id === 'replace',
    });
    expect(
      unrepresentable.operations.map((operation) => [
        operation.occurrence,
        operation.outcome,
        operation.reason,
      ])
    ).toEqual([
      ['equal', 'blocked', 'VALUE_NOT_REPRESENTABLE'],
      ['replace', 'replace', undefined],
      ['read-only', 'excluded', 'EXCLUDED_BY_REQUEST'],
    ]);
    expect(unrepresentable.blockers.map((item) => item.code)).toEqual([
      'VALUE_NOT_REPRESENTABLE',
    ]);
    expect(unrepresentable.effects).toEqual([
      {
        code: 'COPY_REMAINS',
        message: 'Change 2 deliberately leaves 1 comment occurrence.',
        requiresAcknowledgement: true,
        targets: ['read-only'],
      },
    ]);

    const deleteView: FieldView = {
      field: 'comment',
      valueKind: 'text',
      occurrences: [
        {...makeOccurrence('kept'), deletable: false},
        makeOccurrence('removed'),
        makeOccurrence('left'),
      ],
      disagreement: false,
    };
    const deleted = planFieldChange({
      change: 3,
      op: 'delete',
      view: deleteView,
      subject: 'root',
      targets: {mode: 'allExcept', exclude: ['left']},
    });
    expect(
      deleted.operations.map((operation) => [
        operation.occurrence,
        operation.outcome,
        operation.reason,
      ])
    ).toEqual([
      ['kept', 'remaining', 'OCCURRENCE_READ_ONLY'],
      ['removed', 'remove', undefined],
      ['left', 'excluded', 'EXCLUDED_BY_REQUEST'],
    ]);
    expect(deleted.effects).toMatchObject([
      {
        code: 'COPY_REMAINS',
        requiresAcknowledgement: true,
        targets: ['kept', 'left'],
      },
    ]);
    expect(deleted.plannedRemoved.map((item) => item.id)).toEqual(['removed']);
    expect(deleted.blockers).toEqual([]);

    const deletedOnly = planFieldChange({
      change: 9,
      op: 'delete',
      view: deleteView,
      subject: 'root',
      targets: {mode: 'only', occurrences: ['removed']},
    });
    expect(
      deletedOnly.operations.map((operation) => [
        operation.occurrence,
        operation.outcome,
        operation.reason,
      ])
    ).toEqual([
      ['removed', 'remove', undefined],
      ['kept', 'excluded', 'EXCLUDED_BY_REQUEST'],
      ['left', 'excluded', 'EXCLUDED_BY_REQUEST'],
    ]);
    expect(deletedOnly.effects).toMatchObject([
      {
        code: 'COPY_REMAINS',
        requiresAcknowledgement: true,
        targets: ['kept', 'left'],
      },
    ]);
    expect(deletedOnly.plannedRemoved.map((item) => item.id)).toEqual([
      'removed',
    ]);

    const deletedNone = planFieldChange({
      change: 10,
      op: 'delete',
      view: deleteView,
      subject: 'root',
      targets: {mode: 'only', occurrences: []},
    });
    expect(
      deletedNone.operations.map((operation) => [
        operation.occurrence,
        operation.outcome,
      ])
    ).toEqual([
      ['kept', 'excluded'],
      ['removed', 'excluded'],
      ['left', 'excluded'],
    ]);
    expect(deletedNone.effects).toMatchObject([
      {
        code: 'COPY_REMAINS',
        requiresAcknowledgement: true,
        targets: ['kept', 'removed', 'left'],
      },
    ]);
    expect(deletedNone.plannedRemoved).toEqual([]);

    const emptyView: FieldView = {
      field: 'comment',
      valueKind: 'text',
      occurrences: [],
      disagreement: false,
    };
    const added = planFieldChange({
      change: 4,
      op: 'set',
      view: emptyView,
      subject: 'root',
      targets: {mode: 'all'},
      value: newValue,
      addScope: 'jpeg:app1:exif/ifd0/0x9286',
    });
    expect(added.operations).toEqual([
      {
        change: 4,
        op: 'set',
        outcome: 'add',
        subject: 'root',
        field: 'comment',
        scope: 'jpeg:app1:exif/ifd0/0x9286',
        value: newValue,
      },
    ]);
    expect(added.effects).toEqual([]);
    expect(added.blockers).toEqual([]);

    const noHome = planFieldChange({
      change: 5,
      op: 'set',
      view: emptyView,
      subject: 'root',
      targets: {mode: 'all'},
      value: newValue,
    });
    expect(noHome.operations).toEqual([]);
    expect(noHome.blockers.map((item) => item.code)).toEqual([
      'OPERATION_UNSUPPORTED',
    ]);
    const emptyOnly = planFieldChange({
      change: 6,
      op: 'set',
      view: emptyView,
      subject: 'root',
      targets: {mode: 'only', occurrences: []},
      value: newValue,
      addScope: 'jpeg:app1:exif/ifd0/0x9286',
    });
    expect(emptyOnly.operations).toEqual([]);
    expect(emptyOnly.blockers.map((item) => item.code)).toEqual([
      'TARGET_INVALID',
    ]);
    const wrongSubject = planFieldChange({
      change: 7,
      op: 'delete',
      view: deleteView,
      subject: 'embedded',
      targets: {mode: 'all'},
    });
    expect(wrongSubject.operations).toEqual([]);
    expect(wrongSubject.blockers.map((item) => item.code)).toEqual([
      'TARGET_INVALID',
    ]);
  });

  test('validates temporal, code, flash, boolean, bytes and integer-list input strictly', () => {
    const temporal = getFieldDefinition('date.taken')!;
    const temporalValue = {
      kind: 'temporal',
      includesDate: true,
      includesTime: true,
      year: 2024,
      month: 1,
      day: 2,
      hour: 3,
      minute: 4,
      second: 5,
      zone: 'floating',
      utcOffsetMinutes: null,
      precision: 'second',
    } as const;
    expect(normalizeValueInput(temporal, temporalValue).ok).toBe(true);
    expect(
      normalizeInvalidValue(temporal, {...temporalValue, zone: 'bogus'}).ok
    ).toBe(false);
    expect(
      normalizeInvalidValue(temporal, {
        ...temporalValue,
        precision: 'century',
      }).ok
    ).toBe(false);
    expect(
      normalizeInvalidValue(temporal, {
        ...temporalValue,
        includesDate: 'yes',
      }).ok
    ).toBe(false);

    const dateValue = {
      kind: 'temporal',
      includesDate: true,
      includesTime: false,
      year: 2024,
      month: 2,
      day: 29,
      zone: 'floating',
      utcOffsetMinutes: null,
      precision: 'day',
    } as const;
    expect(normalizeValueInput(temporal, dateValue).ok).toBe(true);
    expect(
      normalizeValueInput(temporal, {
        kind: 'temporal',
        includesDate: true,
        includesTime: false,
        year: 2024,
        month: 2,
        zone: 'floating',
        utcOffsetMinutes: null,
        precision: 'month',
      }).ok
    ).toBe(true);
    for (const invalidTemporal of [
      {...dateValue, day: 31},
      {...dateValue, year: 2023},
      {...dateValue, month: 4, day: 31},
      {...dateValue, precision: 'year'},
      {
        kind: 'temporal',
        includesDate: true,
        includesTime: false,
        year: 2024,
        day: 2,
        zone: 'floating',
        utcOffsetMinutes: null,
        precision: 'day',
      },
      {
        kind: 'temporal',
        includesDate: true,
        includesTime: false,
        year: 2024,
        month: 2,
        day: 29,
        fractionalSecond: '5',
        zone: 'floating',
        utcOffsetMinutes: null,
        precision: 'day',
      },
      {...temporalValue, precision: 'minute'},
      {...temporalValue, fractionalSecond: '5'},
    ]) {
      expect(normalizeInvalidValue(temporal, invalidTemporal).ok).toBe(false);
    }

    const orientation = getFieldDefinition('technical.orientation')!;
    expect(
      normalizeValueInput(orientation, {
        kind: 'code',
        scheme: 'exif.orientation',
        code: '1',
      }).ok
    ).toBe(true);
    expect(
      normalizeInvalidValue(orientation, {
        kind: 'code',
        scheme: 'exif.orientation',
        code: 7,
      }).ok
    ).toBe(false);
    expect(
      normalizeInvalidValue(orientation, {
        kind: 'code',
        scheme: 'exif.orientation',
        code: '1',
        label: 4,
      }).ok
    ).toBe(false);

    const author = getFieldDefinition('author')!;
    expect(
      normalizeInvalidValue(author, {
        kind: 'text-list',
        items: [{text: 'A'}],
      }).ok
    ).toBe(false);
    expect(
      normalizeInvalidValue(author, {
        kind: 'text-list',
        items: [{kind: 'text', text: 'A', lang: 7}],
      }).ok
    ).toBe(false);
    expect(
      normalizeInvalidValue(author, {
        kind: 'text-list',
        items: 'A',
      }).ok
    ).toBe(false);
    expect(normalizeInvalidValue(author, new Array(2)).ok).toBe(false);

    const booleanDefinition: FieldDefinition = {
      id: 'synthetic.boolean',
      valueKind: 'boolean',
      baselineImage: false,
      image: {addable: false},
    };
    expect(normalizeValueInput(booleanDefinition, true)).toEqual({
      ok: true,
      value: {kind: 'boolean', value: true},
    });
    expect(
      normalizeValueInput(booleanDefinition, {
        kind: 'boolean',
        value: true,
      }).ok
    ).toBe(true);
    expect(
      normalizeInvalidValue(booleanDefinition, {
        kind: 'boolean',
        value: 'yes',
      }).ok
    ).toBe(false);

    const flash = getFieldDefinition('exposure.flash')!;
    const flashValue = {
      kind: 'flash',
      fired: true,
      mode: 'auto',
      redEye: false,
      returnDetected: null,
    } as const;
    expect(normalizeValueInput(flash, flashValue).ok).toBe(true);
    expect(normalizeInvalidValue(flash, {...flashValue, fired: 'yes'}).ok).toBe(
      false
    );
    expect(
      normalizeInvalidValue(flash, {...flashValue, mode: 'strobe'}).ok
    ).toBe(false);
    expect(normalizeInvalidValue(flash, {...flashValue, redEye: 1}).ok).toBe(
      false
    );

    const documentId = getFieldDefinition('document.id')!;
    expect(
      normalizeValueInput(documentId, {
        kind: 'bytes',
        bytes: Uint8Array.of(1, 2),
      })
    ).toEqual({
      ok: true,
      value: {kind: 'bytes', bytes: Uint8Array.of(1, 2)},
    });
    expect(
      normalizeInvalidValue(documentId, {
        kind: 'bytes',
        bytes: [1, 2],
      }).ok
    ).toBe(false);
    expect(
      normalizeInvalidValue(documentId, {
        kind: 'bytes',
        bytes: {[Symbol.toStringTag]: 'Uint8Array'},
      }).ok
    ).toBe(false);

    const bitsPerChannel = getFieldDefinition('technical.bitsPerChannel')!;
    expect(normalizeValueInput(bitsPerChannel, [8, 8, 8])).toEqual({
      ok: true,
      value: {kind: 'integer-list', values: [8, 8, 8]},
    });
    expect(
      normalizeValueInput(bitsPerChannel, {
        kind: 'integer-list',
        values: [8, 8, 8],
      }).ok
    ).toBe(true);
    expect(normalizeValueInput(bitsPerChannel, [8, 8.5]).ok).toBe(false);
    expect(
      normalizeInvalidValue(bitsPerChannel, {
        kind: 'integer-list',
        values: [8, '8'],
      }).ok
    ).toBe(false);
    expect(
      normalizeInvalidValue(bitsPerChannel, {
        kind: 'integer-list',
        values: new Array(2),
      }).ok
    ).toBe(false);
    expect(normalizeInvalidValue(bitsPerChannel, new Array(2)).ok).toBe(false);

    expect(
      typedValuesEqual(
        {kind: 'bytes', bytes: Uint8Array.of(1, 2)},
        {kind: 'bytes', bytes: Uint8Array.of(1, 2)}
      )
    ).toBe(true);
    expect(
      typedValuesEqual(
        {kind: 'bytes', bytes: Uint8Array.of(1, 2)},
        {kind: 'bytes', bytes: Uint8Array.of(2, 1)}
      )
    ).toBe(false);
    expect(
      typedValuesEqual(
        {kind: 'boolean', value: true},
        {kind: 'boolean', value: false}
      )
    ).toBe(false);
    expect(
      typedValuesEqual(
        {kind: 'integer-list', values: [8, 8]},
        {kind: 'integer-list', values: [8, 8]}
      )
    ).toBe(true);
    expect(
      typedValuesEqual(
        {
          kind: 'flash',
          fired: true,
          mode: 'auto',
          redEye: false,
          returnDetected: null,
        },
        {
          kind: 'flash',
          fired: true,
          mode: 'on',
          redEye: false,
          returnDetected: null,
        }
      )
    ).toBe(false);
  });

  test('rejects invalid options and stores resolved defaults and limits in the plan', () => {
    expect(resolveInspectOptions()).toEqual({
      ok: true,
      value: {limits: DEFAULT_LIMITS, diagnosticsLevel: 'default'},
    });
    expect(resolvePlanOptions('edit')).toEqual({
      ok: true,
      value: {
        limits: DEFAULT_LIMITS,
        diagnosticsLevel: 'default',
        keepInvalidatedProofs: false,
      },
    });
    expect(resolvePlanOptions('clean')).toMatchObject({
      ok: true,
      value: {
        keepInvalidatedProofs: false,
        stripInterpretation: false,
        revisionPolicy: 'final-view',
      },
    });
    expect(
      resolveInvalidInspectOptions({diagnosticsLevel: null})
    ).toMatchObject({ok: false, error: {code: 'INVALID_OPTION'}});
    expect(
      resolveInvalidEditOptions({diagnosticsLevel: 'verbose'})
    ).toMatchObject({ok: false, error: {code: 'INVALID_OPTION'}});
    expect(
      resolveInvalidEditOptions({keepInvalidatedProofs: null})
    ).toMatchObject({ok: false, error: {code: 'INVALID_OPTION'}});
    expect(
      resolveInvalidCleanOptions({stripInterpretation: null})
    ).toMatchObject({ok: false, error: {code: 'INVALID_OPTION'}});
    expect(resolveInvalidCleanOptions({revisionPolicy: null})).toMatchObject({
      ok: false,
      error: {code: 'INVALID_OPTION'},
    });
    expect(
      resolveInvalidCleanOptions({revisionPolicy: 'latest'})
    ).toMatchObject({ok: false, error: {code: 'INVALID_OPTION'}});
    expect(
      resolvePlanOptions('edit', {limits: {maxPlanOperations: 0}})
    ).toMatchObject({ok: false, error: {code: 'INVALID_LIMIT'}});

    const resolved = resolvePlanOptions('edit', {
      limits: {maxPlanOperations: 5},
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.value.limits.maxPlanOperations).toBe(5);
    expect(resolved.value.limits.maxInputBytes).toBe(
      DEFAULT_LIMITS.maxInputBytes
    );
    const plan = makeEditPlan({
      kind: 'edit',
      format: 'jpeg',
      inputDigest: '0'.repeat(64),
      libraryVersion: LIBRARY_VERSION,
      request: {changes: []},
      options: resolved.value,
      draft: {
        operations: [],
        plannedRemoved: [],
        plannedRetained: [],
        effects: [],
        diagnostics: [],
        blockers: [],
      },
    });
    expect(plan.options.limits).toEqual({
      ...DEFAULT_LIMITS,
      maxPlanOperations: 5,
    });
  });

  test('blocks plans that exceed operation, added-byte and projected-output limits', () => {
    const operation: PlannedOperation = {
      change: 0,
      op: 'set',
      outcome: 'replace',
      subject: 'root',
      field: 'camera.make',
      occurrence: 'occ',
      value: {kind: 'text', text: 'X'},
    };
    const draft = {
      operations: [operation],
      plannedRemoved: [],
      plannedRetained: [],
      effects: [],
      diagnostics: [],
      blockers: [],
    };
    const maxOperations = resolvePlanOptions('edit', {
      limits: {maxPlanOperations: 1},
    });
    expect(maxOperations.ok).toBe(true);
    if (!maxOperations.ok) {
      return;
    }
    const overOperations = makeEditPlan({
      kind: 'edit',
      format: 'jpeg',
      inputDigest: '0'.repeat(64),
      libraryVersion: LIBRARY_VERSION,
      request: {changes: []},
      options: maxOperations.value,
      draft: {
        ...draft,
        operations: [operation, {...operation, occurrence: 'other'}],
      },
    });
    expect(overOperations.applicable).toBe(false);
    expect(overOperations.blockers.map((item) => item.code)).toEqual([
      'LIMIT_EXCEEDED',
    ]);
    expect(overOperations.blockers[0]?.message).toContain(
      'maxPlanOperations is 1'
    );
    expect(Object.keys(overOperations).sort()).toEqual([
      'applicable',
      'blockers',
      'diagnostics',
      'effects',
      'format',
      'inputDigest',
      'kind',
      'libraryVersion',
      'operations',
      'options',
      'planDigest',
      'planVersion',
      'plannedRemoved',
      'plannedRetained',
      'request',
    ]);

    const addedLimit = resolvePlanOptions('edit', {
      limits: {maxAddedMetadataBytes: 10},
    });
    expect(addedLimit.ok).toBe(true);
    if (!addedLimit.ok) {
      return;
    }
    const overAdded = makeEditPlan({
      kind: 'edit',
      format: 'jpeg',
      inputDigest: '0'.repeat(64),
      libraryVersion: LIBRARY_VERSION,
      request: {changes: []},
      options: addedLimit.value,
      draft: {...draft, addedMetadataBytes: 11},
    });
    expect(overAdded.applicable).toBe(false);
    expect(overAdded.blockers[0]?.message).toContain(
      'maxAddedMetadataBytes is 10'
    );
    const atAddedLimit = makeEditPlan({
      kind: 'edit',
      format: 'jpeg',
      inputDigest: '0'.repeat(64),
      libraryVersion: LIBRARY_VERSION,
      request: {changes: []},
      options: addedLimit.value,
      draft: {...draft, addedMetadataBytes: 10},
    });
    expect(atAddedLimit.applicable).toBe(true);

    const outputLimit = resolvePlanOptions('edit', {
      limits: {maxOutputBytes: 10},
    });
    expect(outputLimit.ok).toBe(true);
    if (!outputLimit.ok) {
      return;
    }
    const overOutput = makeEditPlan({
      kind: 'edit',
      format: 'jpeg',
      inputDigest: '0'.repeat(64),
      libraryVersion: LIBRARY_VERSION,
      request: {changes: []},
      options: outputLimit.value,
      draft: {...draft, projectedOutputBytes: 11},
    });
    expect(overOutput.applicable).toBe(false);
    expect(overOutput.blockers[0]?.message).toContain('maxOutputBytes is 10');
    const atOutputLimit = makeEditPlan({
      kind: 'edit',
      format: 'jpeg',
      inputDigest: '0'.repeat(64),
      libraryVersion: LIBRARY_VERSION,
      request: {changes: []},
      options: outputLimit.value,
      draft: {...draft, projectedOutputBytes: 10},
    });
    expect(atOutputLimit.applicable).toBe(true);
  });

  test('canonical occurrence ids depend on location, not input bytes', async () => {
    const location = 'jpeg:app1:exif/ifd0/0x010F';
    const first = makeOccurrenceId('root', 'camera.make', location);
    const second = makeOccurrenceId('root', 'camera.make', location);
    const other = makeOccurrenceId(
      'root',
      'camera.make',
      'jpeg:app1:exif/ifd1/0x010F'
    );
    expect(first).toBe(second);
    expect(first).not.toBe(other);
    expect(first).toMatch(/^occ_[0-9a-f]{64}$/);
    expect(makeOccurrenceId('embedded', 'camera.make', location)).not.toBe(
      first
    );
    expect(makeOccurrenceId('root', 'camera.model', location)).not.toBe(first);
    const english = makeOccurrenceId('root', 'camera.make', location, 'en');
    expect(english).toBe(
      makeOccurrenceId('root', 'camera.make', location, 'en')
    );
    expect(english).not.toBe(first);
    expect(makeOccurrenceId('root', 'camera.make', location, 'fr')).not.toBe(
      english
    );

    const firstInput = buildSliceJpeg({make: 'First Camera'});
    const secondInput = buildSliceJpeg({make: 'Second Camera'});
    const firstInspection = await inspectWithAdapter(
      firstInput,
      undefined,
      JPEG_SLICE_ADAPTER
    );
    const secondInspection = await inspectWithAdapter(
      secondInput,
      undefined,
      JPEG_SLICE_ADAPTER
    );
    expect(firstInspection.ok).toBe(true);
    expect(secondInspection.ok).toBe(true);
    if (!firstInspection.ok || !secondInspection.ok) {
      return;
    }
    const inspectedId =
      firstInspection.value.subjects[0]!.fields[0]!.occurrences[0]!.id;
    expect(inspectedId).toBe(first);
    expect(
      secondInspection.value.subjects[0]!.fields[0]!.occurrences[0]!.id
    ).toBe(inspectedId);

    const plan = await planEditWithAdapter(
      firstInput,
      {changes: [{op: 'set', field: 'camera.make', value: 'Renamed Camera'}]},
      undefined,
      JPEG_SLICE_ADAPTER
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.value.operations[0]!.occurrence).toBe(inspectedId);
    const applied = await applyPlanWithAdapter(
      firstInput,
      plan.value,
      undefined,
      JPEG_SLICE_ADAPTER
    );
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      return;
    }
    const afterInspection = await inspectWithAdapter(
      applied.value.output,
      undefined,
      JPEG_SLICE_ADAPTER
    );
    expect(afterInspection.ok).toBe(true);
    if (!afterInspection.ok) {
      return;
    }
    expect(
      afterInspection.value.subjects[0]!.fields[0]!.occurrences[0]!.id
    ).toBe(inspectedId);

    vi.resetModules();
    vi.doMock('../../src/version.ts', () => ({
      LIBRARY_VERSION: `${LIBRARY_VERSION}-other`,
    }));
    try {
      const otherVersion = await import('../../src/core/primitives/ids.ts');
      expect(
        otherVersion.makeOccurrenceId('root', 'camera.make', location)
      ).not.toBe(first);
    } finally {
      vi.doUnmock('../../src/version.ts');
      vi.resetModules();
    }
  });
});
