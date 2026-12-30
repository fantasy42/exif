import type {
  CoordinateValue,
  Diagnostic,
  MeasureValue,
  Result,
  TemporalValue,
} from '../../core/contracts/model.ts';
import type {CoordinateParse} from '../../core/values/coordinate.ts';
import type {ExactRational} from '../../core/values/numeric.ts';
import type {TemporalParse} from '../../core/values/temporal.ts';
import type {TiffByteOrder, TiffEntry} from './types.ts';

import {error, warning} from '../../core/contracts/diagnostics.ts';
import {errorResult, ok} from '../../core/contracts/result.ts';
import {
  coordinateToExifParts,
  parseExifCoordinate,
} from '../../core/values/coordinate.ts';
import {
  measureFromRational,
  measureRationalValue,
  rational,
  rationalToNumber,
  resolutionFromPixelsPerCentimeter,
  resolutionToPixelsPerCentimeter,
} from '../../core/values/numeric.ts';
import {
  formatExifDateTime,
  formatExifOffset,
  formatGpsDate,
  parseExifDateTime,
  parseGpsDate,
  parseGpsTime,
} from '../../core/values/temporal.ts';
import {
  decodeTiffEntryValue,
  decodeTiffIntegers,
  encodeTiffAscii,
  encodeTiffNumbers,
  encodeTiffRationals,
} from './values.ts';

export interface TiffDateCompanions {
  subsecond?: TiffEntry | null;
  offset?: TiffEntry | null;
}

export interface TiffMeasureParse {
  value: MeasureValue | null;
  state: 'known' | 'incomplete' | 'invalid';
  diagnostics: Array<Diagnostic>;
}

function invalidMeasure(diagnostic: Diagnostic): TiffMeasureParse {
  return {value: null, state: 'invalid', diagnostics: [diagnostic]};
}

function asciiText(entry: TiffEntry, byteOrder: TiffByteOrder): Result<string> {
  const decoded = decodeTiffEntryValue(entry, byteOrder);
  if (!decoded.ok) {
    return decoded;
  }
  return decoded.value.kind === 'ascii'
    ? ok(decoded.value.text)
    : errorResult(
        'TIFF_VALUE_INVALID',
        `Tag 0x${entry.tag.toString(16)} is not an ASCII TIFF field.`
      );
}

function rationalValues(
  entry: TiffEntry,
  byteOrder: TiffByteOrder
): Result<Array<ExactRational>> {
  const decoded = decodeTiffEntryValue(entry, byteOrder);
  if (!decoded.ok) {
    return decoded;
  }
  return decoded.value.kind === 'rationals'
    ? ok(decoded.value.values)
    : errorResult(
        'TIFF_VALUE_INVALID',
        `Tag 0x${entry.tag.toString(16)} is not a rational TIFF field.`
      );
}

export function decodeTiffExifDateTime(
  entry: TiffEntry,
  byteOrder: TiffByteOrder,
  companions?: TiffDateCompanions
): TemporalParse {
  const dateText = asciiText(entry, byteOrder);
  if (!dateText.ok) {
    return {value: null, state: 'invalid', diagnostics: [dateText.error]};
  }
  const diagnostics: Array<Diagnostic> = [];
  let subsecond: string | undefined;
  if (companions?.subsecond) {
    const decoded = asciiText(companions.subsecond, byteOrder);
    if (decoded.ok) {
      subsecond = decoded.value;
    } else {
      diagnostics.push(decoded.error);
      subsecond = 'invalid';
    }
  }
  let offset: string | undefined;
  if (companions?.offset) {
    const decoded = asciiText(companions.offset, byteOrder);
    if (decoded.ok) {
      offset = decoded.value;
    } else {
      diagnostics.push(decoded.error);
      offset = 'invalid';
    }
  }
  const parsed = parseExifDateTime(dateText.value, {
    ...(subsecond === undefined ? null : {subsecond}),
    ...(offset === undefined ? null : {offset}),
  });
  return {
    value: parsed.value,
    state:
      parsed.state === 'invalid'
        ? 'invalid'
        : diagnostics.length > 0
          ? 'incomplete'
          : parsed.state,
    diagnostics: [...parsed.diagnostics, ...diagnostics],
  };
}

export function decodeTiffGpsDate(
  entry: TiffEntry,
  byteOrder: TiffByteOrder
): TemporalParse {
  const dateText = asciiText(entry, byteOrder);
  if (!dateText.ok) {
    return {value: null, state: 'invalid', diagnostics: [dateText.error]};
  }
  return parseGpsDate(dateText.value);
}

export function decodeTiffGpsTime(
  entry: TiffEntry,
  byteOrder: TiffByteOrder
): TemporalParse {
  if (entry.typeKnown && (entry.type === 5 || entry.type === 10)) {
    return decodeTiffGpsRationalTime(entry, byteOrder);
  }
  const timeText = asciiText(entry, byteOrder);
  if (!timeText.ok) {
    return {value: null, state: 'invalid', diagnostics: [timeText.error]};
  }
  return parseGpsTime(timeText.value);
}

function integerRational(
  value: ExactRational,
  minimum: number,
  maximum: number,
  label: string
): Result<number> {
  if (value.denominator <= 0 || value.numerator < 0) {
    return errorResult(
      'GPS_TIME_INVALID',
      `${label} is not a valid positive rational.`
    );
  }
  if (value.numerator % value.denominator !== 0) {
    return errorResult(
      'GPS_TIME_INVALID',
      `${label} must be an integer rational value.`
    );
  }
  const result = value.numerator / value.denominator;
  if (!Number.isSafeInteger(result) || result < minimum || result > maximum) {
    return errorResult(
      'GPS_TIME_INVALID',
      `${label} is outside ${minimum}..${maximum}.`
    );
  }
  return ok(result);
}

function exactDecimalFraction(value: ExactRational): string | null {
  const numerator = value.numerator % value.denominator;
  let denominator = value.denominator;
  if (numerator < 0 || denominator <= 0) {
    return null;
  }
  if (numerator === 0) {
    return '';
  }
  let twos = 0;
  let fives = 0;
  while (denominator % 2 === 0) {
    denominator /= 2;
    twos += 1;
  }
  while (denominator % 5 === 0) {
    denominator /= 5;
    fives += 1;
  }
  if (denominator !== 1) {
    return null;
  }
  const digits = Math.max(twos, fives);
  let scaled = numerator;
  for (let index = 0; index < digits - twos; index += 1) {
    scaled *= 2;
  }
  for (let index = 0; index < digits - fives; index += 1) {
    scaled *= 5;
  }
  if (!Number.isSafeInteger(scaled)) {
    return null;
  }
  let text = String(scaled).padStart(digits, '0').replace(/0+$/u, '');
  while (text.length < digits) {
    text = `0${text}`;
  }
  return text;
}

function decodeTiffGpsRationalTime(
  entry: TiffEntry,
  byteOrder: TiffByteOrder
): TemporalParse {
  const decoded = decodeTiffEntryValue(entry, byteOrder);
  if (!decoded.ok) {
    return {value: null, state: 'invalid', diagnostics: [decoded.error]};
  }
  if (decoded.value.kind !== 'rationals' || decoded.value.values.length !== 3) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [
        error(
          'GPS_TIME_INVALID',
          'GPS time rational tag needs hour, minute and second rationals.'
        ),
      ],
    };
  }
  const [hourRational, minuteRational, secondRational] = decoded.value.values;
  const hour = integerRational(hourRational!, 0, 23, 'GPS hour');
  const minute = integerRational(minuteRational!, 0, 59, 'GPS minute');
  if (!hour.ok) {
    return {value: null, state: 'invalid', diagnostics: [hour.error]};
  }
  if (!minute.ok) {
    return {value: null, state: 'invalid', diagnostics: [minute.error]};
  }
  if (
    secondRational!.denominator <= 0 ||
    secondRational!.numerator < 0 ||
    rationalToNumber(secondRational!) >= 60
  ) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [
        error('GPS_TIME_INVALID', 'GPS seconds are outside 0..59.'),
      ],
    };
  }
  let second = secondRational!.numerator;
  let denominator = secondRational!.denominator;
  const divisor = greatest(second, denominator);
  second /= divisor;
  denominator /= divisor;
  const wholeSecond = Math.floor(second / denominator);
  const fractionalSecond = exactDecimalFraction({
    numerator: second,
    denominator,
  });
  if (fractionalSecond === null) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [
        error(
          'GPS_TIME_INVALID',
          'GPS seconds rational has no exact decimal fraction.'
        ),
      ],
    };
  }
  return {
    value: {
      kind: 'temporal',
      includesDate: false,
      includesTime: true,
      hour: hour.value,
      minute: minute.value,
      second: wholeSecond,
      ...(fractionalSecond === '' ? null : {fractionalSecond}),
      zone: 'defined-utc',
      utcOffsetMinutes: 0,
      precision: fractionalSecond === '' ? 'second' : 'subsecond',
    },
    state: 'known',
    diagnostics: [],
  };
}

function greatest(left: number, right: number): number {
  let a = left;
  let b = right;
  while (b !== 0) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return a === 0 ? 1 : a;
}

export function decodeTiffCoordinate(
  entry: TiffEntry,
  axis: 'latitude' | 'longitude',
  byteOrder: TiffByteOrder,
  reference?: TiffEntry | null
): CoordinateParse {
  const rationals = rationalValues(entry, byteOrder);
  if (!rationals.ok) {
    return {value: null, state: 'invalid', diagnostics: [rationals.error]};
  }
  if (rationals.value.length !== 3) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [
        error(
          'COORDINATE_INVALID',
          'GPS coordinate needs degree, minute and second rationals.'
        ),
      ],
    };
  }
  let referenceText: string | null = null;
  if (reference) {
    const decoded = asciiText(reference, byteOrder);
    if (!decoded.ok) {
      return {value: null, state: 'invalid', diagnostics: [decoded.error]};
    }
    referenceText = decoded.value;
  }
  const [degrees, minutes, seconds] = rationals.value;
  return parseExifCoordinate(
    [degrees!, minutes!, seconds!],
    referenceText,
    axis
  );
}

export function decodeTiffGpsAltitude(
  entry: TiffEntry,
  byteOrder: TiffByteOrder,
  reference?: TiffEntry | null
): TiffMeasureParse {
  const rationals = rationalValues(entry, byteOrder);
  if (!rationals.ok) {
    return invalidMeasure(rationals.error);
  }
  if (rationals.value.length !== 1) {
    return invalidMeasure(
      error('GPS_ALTITUDE_INVALID', 'GPS altitude needs one rational value.')
    );
  }
  if (!reference) {
    return {
      value: null,
      state: 'incomplete',
      diagnostics: [
        warning(
          'GPS_ALTITUDE_REFERENCE_MISSING',
          'GPS altitude has no above/below sea-level reference atom.'
        ),
      ],
    };
  }
  const referenceValues = decodeTiffIntegers(reference, byteOrder);
  if (!referenceValues.ok) {
    return invalidMeasure(referenceValues.error);
  }
  if (referenceValues.value.length !== 1) {
    return invalidMeasure(
      error(
        'GPS_ALTITUDE_INVALID',
        'GPS altitude reference must be one integer value.'
      )
    );
  }
  const referenceValue = referenceValues.value[0]!;
  if (referenceValue !== 0 && referenceValue !== 1) {
    return invalidMeasure(
      error(
        'GPS_ALTITUDE_REFERENCE_INVALID',
        `GPS altitude reference ${referenceValue} is not 0 or 1.`
      )
    );
  }
  const stored = rationals.value[0]!;
  const magnitude = rationalToNumber(stored);
  if (!Number.isFinite(magnitude)) {
    return invalidMeasure(
      error('GPS_ALTITUDE_INVALID', 'GPS altitude is not a finite rational.')
    );
  }
  const negative = referenceValue === 1;
  return {
    value: {
      kind: 'measure',
      value: negative ? -magnitude : magnitude,
      unit: 'm',
      exact: {
        numerator: negative ? -stored.numerator : stored.numerator,
        denominator: stored.denominator,
      },
    },
    state: 'known',
    diagnostics: [],
  };
}

export function decodeTiffResolution(
  entry: TiffEntry,
  byteOrder: TiffByteOrder,
  unitEntry?: TiffEntry | null
): TiffMeasureParse {
  const rationals = rationalValues(entry, byteOrder);
  if (!rationals.ok) {
    return invalidMeasure(rationals.error);
  }
  if (rationals.value.length !== 1) {
    return invalidMeasure(
      error('RESOLUTION_INVALID', 'TIFF resolution needs one rational value.')
    );
  }
  let unit = 2;
  if (unitEntry) {
    const decoded = decodeTiffIntegers(unitEntry, byteOrder);
    if (!decoded.ok) {
      return invalidMeasure(decoded.error);
    }
    if (decoded.value.length !== 1) {
      return invalidMeasure(
        error(
          'RESOLUTION_UNIT_INVALID',
          'ResolutionUnit must be one integer value.'
        )
      );
    }
    unit = decoded.value[0]!;
  }
  if (unit === 2) {
    const value = measureFromRational(rationals.value[0]!, 'px/in');
    return value === null
      ? invalidMeasure(
          error('RESOLUTION_INVALID', 'TIFF resolution is not finite.')
        )
      : {value, state: 'known', diagnostics: []};
  }
  if (unit === 3) {
    const value = resolutionFromPixelsPerCentimeter(rationals.value[0]!);
    return value === null
      ? invalidMeasure(
          error(
            'RESOLUTION_INVALID',
            'TIFF resolution conversion is not exact.'
          )
        )
      : {value, state: 'known', diagnostics: []};
  }
  return invalidMeasure(
    error(
      'RESOLUTION_UNIT_INVALID',
      `ResolutionUnit ${unit} has no px/in meaning.`
    )
  );
}

const measureRational = measureRationalValue;

export interface TiffDateBytes {
  date: Uint8Array;
  subsecond?: Uint8Array;
  offset?: Uint8Array;
}

export function encodeTiffExifDateTime(
  value: TemporalValue
): Result<TiffDateBytes> {
  const text = formatExifDateTime(value);
  if (text === null) {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      'EXIF date requires a complete date and, when timed, a complete time.'
    );
  }
  const date = encodeTiffAscii(text);
  if (!date.ok) {
    return date;
  }
  let subsecond: Uint8Array | undefined;
  if (value.fractionalSecond !== undefined) {
    if (!value.includesTime || !/^\d+$/.test(value.fractionalSecond)) {
      return errorResult(
        'VALUE_NOT_REPRESENTABLE',
        'EXIF subsecond requires a timed value with decimal digits.'
      );
    }
    const encoded = encodeTiffAscii(value.fractionalSecond);
    if (!encoded.ok) {
      return encoded;
    }
    subsecond = encoded.value;
  }
  let offset: Uint8Array | undefined;
  if (value.zone === 'stated') {
    if (value.utcOffsetMinutes === null) {
      return errorResult(
        'VALUE_NOT_REPRESENTABLE',
        'Stated EXIF date values need an offset.'
      );
    }
    const offsetText = formatExifOffset(value.utcOffsetMinutes);
    if (offsetText === null) {
      return errorResult(
        'VALUE_NOT_REPRESENTABLE',
        'EXIF offset must be within ±23:59.'
      );
    }
    const encoded = encodeTiffAscii(offsetText);
    if (!encoded.ok) {
      return encoded;
    }
    offset = encoded.value;
  } else if (value.zone !== 'floating') {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      `EXIF date fields cannot store the ${value.zone} zone.`
    );
  }
  return ok({
    date: date.value,
    ...(subsecond === undefined ? null : {subsecond}),
    ...(offset === undefined ? null : {offset}),
  });
}

export function encodeTiffGpsDate(value: TemporalValue): Result<Uint8Array> {
  if (!value.includesDate || value.includesTime) {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      'GPS date must contain only a calendar date.'
    );
  }
  if (value.zone !== 'defined-utc' || value.utcOffsetMinutes !== 0) {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      'EXIF GPS date values are defined as UTC.'
    );
  }
  const text = formatGpsDate(value);
  return text === null
    ? errorResult(
        'VALUE_NOT_REPRESENTABLE',
        'GPS date requires year, month and day.'
      )
    : encodeTiffAscii(text);
}

export function encodeTiffGpsTime(
  value: TemporalValue,
  byteOrder: TiffByteOrder = 'little'
): Result<Uint8Array> {
  if (!value.includesTime || value.includesDate) {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      'GPS time must contain only a time of day.'
    );
  }
  if (value.zone !== 'defined-utc' || value.utcOffsetMinutes !== 0) {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      'EXIF GPS time values are defined as UTC.'
    );
  }
  if (
    value.hour === undefined ||
    value.minute === undefined ||
    value.second === undefined
  ) {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      'GPS time requires hour, minute and second.'
    );
  }
  if (
    value.fractionalSecond !== undefined &&
    !/^\d+$/.test(value.fractionalSecond)
  ) {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      'GPS time fraction must contain decimal digits.'
    );
  }
  if (
    value.fractionalSecond !== undefined &&
    value.fractionalSecond.endsWith('0')
  ) {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      'GPS time RATIONAL seconds cannot preserve fractional trailing zeros.'
    );
  }
  const digits = value.fractionalSecond?.length ?? 0;
  const scale = 10n ** BigInt(digits);
  const fraction = BigInt(value.fractionalSecond ?? '0');
  const rawSecond = BigInt(value.second) * scale + fraction;
  const secondNumber = Number(rawSecond);
  const scaleNumber = Number(scale);
  if (
    !Number.isSafeInteger(secondNumber) ||
    !Number.isSafeInteger(scaleNumber) ||
    secondNumber < 0 ||
    secondNumber >= 60 * scaleNumber ||
    secondNumber > 0xff_ff_ff_ff ||
    scaleNumber > 0xff_ff_ff_ff
  ) {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      'GPS time rational seconds do not fit the EXIF RATIONAL field.'
    );
  }
  const second = rational(secondNumber, scaleNumber);
  if (second === null) {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      'GPS time rational seconds are invalid.'
    );
  }
  return encodeTiffRationals(
    [
      {numerator: value.hour, denominator: 1},
      {numerator: value.minute, denominator: 1},
      second,
    ],
    false,
    byteOrder
  );
}

export interface TiffCoordinateBytes {
  degrees: Uint8Array;
  reference: Uint8Array;
}

export function encodeTiffCoordinate(
  value: CoordinateValue,
  byteOrder: TiffByteOrder = 'little'
): Result<TiffCoordinateBytes> {
  const parts = coordinateToExifParts(value);
  if (!parts.ok) {
    return parts;
  }
  const degrees = encodeTiffRationals(parts.value.degrees, false, byteOrder);
  if (!degrees.ok) {
    return degrees;
  }
  const reference = encodeTiffAscii(parts.value.reference);
  if (!reference.ok) {
    return reference;
  }
  return ok({degrees: degrees.value, reference: reference.value});
}

export interface TiffResolutionBytes {
  resolution: Uint8Array;
  unit: Uint8Array;
}

export function encodeTiffResolution(
  value: MeasureValue,
  byteOrder: TiffByteOrder = 'little',
  unit: 2 | 3 = 2
): Result<TiffResolutionBytes> {
  if (
    value.unit !== 'px/in' ||
    !Number.isFinite(value.value) ||
    value.value <= 0
  ) {
    return errorResult(
      'VALUE_INVALID',
      'TIFF resolution must be a positive px/in measure.'
    );
  }
  if (unit !== 2 && unit !== 3) {
    return errorResult(
      'VALUE_INVALID',
      'ResolutionUnit must be 2 (inches) or 3 (centimetres).'
    );
  }
  const exact = measureRational(value);
  if (exact === null || exact.numerator <= 0) {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      'TIFF resolution has no exact positive rational representation.'
    );
  }
  const stored =
    unit === 3
      ? resolutionToPixelsPerCentimeter(exact)
      : rational(exact.numerator, exact.denominator);
  if (stored === null) {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      'TIFF resolution cannot be converted exactly to pixels per centimetre.'
    );
  }
  const resolution = encodeTiffRationals([stored], false, byteOrder);
  if (!resolution.ok) {
    return resolution;
  }
  const encodedUnit = encodeTiffNumbers(3, [unit], byteOrder);
  if (!encodedUnit.ok) {
    return encodedUnit;
  }
  return ok({resolution: resolution.value, unit: encodedUnit.value});
}

export interface TiffAltitudeBytes {
  altitude: Uint8Array;
  reference: Uint8Array;
}

export function encodeTiffGpsAltitude(
  value: MeasureValue,
  byteOrder: TiffByteOrder = 'little'
): Result<TiffAltitudeBytes> {
  if (value.unit !== 'm' || !Number.isFinite(value.value)) {
    return errorResult(
      'VALUE_INVALID',
      'GPS altitude must be a finite metre measure.'
    );
  }
  const exact = measureRational(value);
  if (exact === null) {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      'GPS altitude has no exact rational representation.'
    );
  }
  const magnitude: ExactRational = {
    numerator: Math.abs(exact.numerator),
    denominator: exact.denominator,
  };
  const altitude = encodeTiffRationals([magnitude], false, byteOrder);
  if (!altitude.ok) {
    return altitude;
  }
  const reference = encodeTiffNumbers(1, [value.value < 0 ? 1 : 0], byteOrder);
  if (!reference.ok) {
    return reference;
  }
  return ok({altitude: altitude.value, reference: reference.value});
}
