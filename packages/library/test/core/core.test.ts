import {describe, expect, test} from 'vite-plus/test';
import {canonicalJson, base64} from '../../src/core/canonical.ts';
import {sha256Hex} from '../../src/core/sha256.ts';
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
} from '../../src/core/limits.ts';
import {
  BASELINE_IMAGE_FIELD_IDS,
  FIELD_DEFINITIONS,
  getFieldDefinition,
  isFieldId,
} from '../../src/core/registry.ts';
import {
  apertureFromApex,
  apertureToApex,
  codeFromExifNumber,
  codeFromXmpValue,
  codeToXmpValue,
  coordinateToExifParts,
  decodeAscii,
  decodeExifFlash,
  decodeExifUserComment,
  decodePdfDocEncoding,
  decodeUtf8,
  encodeExifAscii,
  encodeExifFlash,
  encodeExifUserComment,
  encodePdfDocEncoding,
  formatExifDateTime,
  formatExifOffset,
  formatGpsDate,
  formatIsoTemporal,
  measureFromRational,
  parseExifCoordinate,
  parseExifDateTime,
  parseGpsDate,
  parseGpsTime,
  parseIsoTemporal,
  rational,
  resolutionFromPixelsPerCentimeter,
  shutterSpeedFromApex,
  shutterSpeedToApex,
} from '../../src/core/values.ts';
import {
  normalizeEditRequest,
  normalizeValueInput,
  selectOccurrences,
  typedValuesEqual,
} from '../../src/core/planning.ts';
import {makeOccurrenceId} from '../../src/core/ids.ts';
import type {FieldView, Occurrence} from '../../src/core/model.ts';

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
});

describe('limits', () => {
  test('resolves defaults and rejects non-positive budgets', () => {
    const defaults = resolveLimits();
    expect(defaults.ok && defaults.value).toEqual(DEFAULT_LIMITS);
    const raised = resolveLimits({maxInputBytes: 1024});
    expect(raised.ok && raised.value.maxInputBytes).toBe(1024);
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

describe('field registry', () => {
  test('contains the accepted 37 baseline image fields', () => {
    expect(BASELINE_IMAGE_FIELD_IDS).toHaveLength(37);
    expect(new Set(BASELINE_IMAGE_FIELD_IDS).size).toBe(37);
    expect(BASELINE_IMAGE_FIELD_IDS).toContain('gps.latitude');
    expect(BASELINE_IMAGE_FIELD_IDS).toContain('gps.date');
    expect(BASELINE_IMAGE_FIELD_IDS).not.toContain('gps.dateTime');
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
    expect(
      measureFromRational({numerator: 1, denominator: 3}, 'mm', {derived: true})
        ?.exact
    ).toEqual({numerator: 1, denominator: 3});
  });

  test('parses EXIF dates without inventing a time zone', () => {
    const plain = parseExifDateTime('2024:02:29 23:59:58');
    expect(plain.state).toBe('known');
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
    const withCompanions = parseExifDateTime('2024:02:29 23:59:58', {
      subsecond: '0420',
      offset: '+05:30',
    });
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
    expect(
      codeToXmpValue({kind: 'code', scheme: 'exif.whiteBalance', code: '0'})
    ).toEqual({ok: true, value: 'Auto'});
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

  test('canonical occurrence ids depend on location, not input bytes', () => {
    const first = makeOccurrenceId(
      'root',
      'camera.make',
      'jpeg:app1:exif/ifd0/0x010F'
    );
    const second = makeOccurrenceId(
      'root',
      'camera.make',
      'jpeg:app1:exif/ifd0/0x010F'
    );
    const other = makeOccurrenceId(
      'root',
      'camera.make',
      'jpeg:app1:exif/ifd1/0x010F'
    );
    expect(first).toBe(second);
    expect(first).not.toBe(other);
    expect(first).toMatch(/^occ_[0-9a-f]{64}$/);
  });
});
