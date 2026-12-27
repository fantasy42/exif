import type {
  MeasureValue,
  Result,
  TextValue,
  TypedValue,
} from '../core/model.ts';
import type {ExactRational} from '../core/numeric-values.ts';
import type {ExifIfdKind, FieldDefinition} from '../core/registry.ts';
import type {TiffByteOrder} from '../codecs/exif-tiff.ts';

import {
  codeToExifNumber,
  coordinateToExifParts,
  encodeExifFlash,
  encodeExifUserComment,
} from '../core/values.ts';
import {measureRationalValue} from '../core/numeric-values.ts';
import {errorResult, ok} from '../core/result.ts';
import {
  encodeTiffAscii,
  encodeTiffExifDateTime,
  encodeTiffGpsAltitude,
  encodeTiffGpsDate,
  encodeTiffGpsTime,
  encodeTiffNumbers,
  encodeTiffRationals,
  encodeTiffResolution,
} from '../codecs/exif-tiff.ts';

export interface EncodedExifAtom {
  tag: number;
  type: number;
  valueBytes: Uint8Array;
}

export interface DesiredExifCompanion extends EncodedExifAtom {
  ifd: ExifIfdKind;
}

const TAG_TYPES: ReadonlyMap<number, number> = new Map([
  [0x00_01, 2],
  [0x00_02, 5],
  [0x00_03, 2],
  [0x00_04, 5],
  [0x00_05, 1],
  [0x00_06, 5],
  [0x00_07, 5],
  [0x00_1d, 2],
  [0x01_02, 3],
  [0x01_0e, 2],
  [0x01_0f, 2],
  [0x01_10, 2],
  [0x01_12, 3],
  [0x01_1a, 5],
  [0x01_1b, 5],
  [0x01_28, 3],
  [0x01_31, 2],
  [0x01_32, 2],
  [0x01_3b, 2],
  [0x82_98, 2],
  [0x82_9a, 5],
  [0x82_9d, 5],
  [0x87_69, 4],
  [0x88_22, 3],
  [0x88_25, 4],
  [0x88_27, 3],
  [0x88_30, 3],
  [0x88_31, 4],
  [0x88_32, 4],
  [0x88_33, 4],
  [0x90_03, 2],
  [0x90_04, 2],
  [0x90_10, 2],
  [0x90_11, 2],
  [0x90_12, 2],
  [0x92_01, 10],
  [0x92_02, 5],
  [0x92_07, 3],
  [0x92_09, 3],
  [0x92_0a, 5],
  [0x92_86, 7],
  [0x92_90, 2],
  [0x92_91, 2],
  [0x92_92, 2],
  [0xa0_01, 3],
  [0xa3_01, 7],
  [0xa4_02, 3],
  [0xa4_03, 3],
  [0xa4_04, 5],
  [0xa4_05, 3],
  [0xa4_06, 3],
  [0xa4_08, 3],
  [0xa4_09, 3],
  [0xa4_0a, 3],
  [0xa4_31, 2],
  [0xa4_33, 2],
  [0xa4_34, 2],
  [0xa4_35, 2],
]);

export function standardExifType(tag: number): number | undefined {
  return TAG_TYPES.get(tag);
}

const DATE_COMPANION_TAGS: Readonly<
  Record<string, {subsecond: number; offset: number}>
> = {
  'date.taken': {subsecond: 0x92_91, offset: 0x90_11},
  'date.created': {subsecond: 0x92_92, offset: 0x90_12},
  'date.modified': {subsecond: 0x92_90, offset: 0x90_10},
};

function notRepresentable(message: string): Result<never> {
  return errorResult('VALUE_NOT_REPRESENTABLE', message);
}

function encodeInteger(
  type: number,
  value: number,
  byteOrder: TiffByteOrder
): Result<Uint8Array> {
  if (type === 7) {
    if (!Number.isInteger(value) || value < 0 || value > 0xff) {
      return notRepresentable('EXIF UNDEFINED code is outside one byte.');
    }
    return ok(Uint8Array.of(value));
  }
  const encoded = encodeTiffNumbers(type, [value], byteOrder);
  return encoded.ok ? encoded : notRepresentable(encoded.error.message);
}

function exactMeasureInteger(value: MeasureValue): Result<number> {
  const exact = measureRationalValue(value);
  if (exact === null) {
    return notRepresentable('Measure has no rational representation.');
  }
  if (exact.denominator < 0 || exact.numerator % exact.denominator !== 0) {
    return notRepresentable('Measure is not an integer value.');
  }
  return ok(exact.numerator / exact.denominator);
}

function encodeRational(
  exact: ExactRational,
  signed: boolean,
  byteOrder: TiffByteOrder
): Result<Uint8Array> {
  if (exact.denominator <= 0) {
    return notRepresentable('RATIONAL denominator must be positive.');
  }
  if (!signed && exact.numerator < 0) {
    return notRepresentable('RATIONAL value must be non-negative.');
  }
  const encoded = encodeTiffRationals([exact], signed, byteOrder);
  return encoded.ok ? encoded : notRepresentable(encoded.error.message);
}

function bigAbs(value: bigint): bigint {
  return value < 0n ? -value : value;
}

const APEX_FIXED_BITS = 192;
const APEX_FIXED_ONE = 1n << BigInt(APEX_FIXED_BITS);
const APEX_ERROR_SHIFT = 54n;

function fixedLnRatio(numerator: bigint, denominator: bigint): bigint {
  const y =
    ((numerator - denominator) << BigInt(APEX_FIXED_BITS)) /
    (numerator + denominator);
  if (y === 0n) {
    return 0n;
  }
  const ySquared = (y * y) >> BigInt(APEX_FIXED_BITS);
  let power = y;
  let sum = 0n;
  for (let index = 0; index < 256 && power !== 0n; index += 1) {
    sum += power / BigInt(2 * index + 1);
    power = (power * ySquared) >> BigInt(APEX_FIXED_BITS);
  }
  return 2n * sum;
}

const APEX_LN2_FIXED = fixedLnRatio(2n, 1n);

function log2DoubleFixed(value: number): bigint {
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setFloat64(0, value, false);
  const bits = view.getBigUint64(0, false);
  const exponentBits = Number((bits >> 52n) & 0x7_ffn);
  const fraction = bits & ((1n << 52n) - 1n);
  let mantissa = fraction;
  let exponent = -1074;
  if (exponentBits !== 0) {
    mantissa = (1n << 52n) | fraction;
    exponent = exponentBits - 1023 - 52;
  }
  const bitLength = mantissa.toString(2).length;
  const denominator = 1n << BigInt(bitLength - 1);
  const logMantissa =
    (fixedLnRatio(mantissa, denominator) * APEX_FIXED_ONE) / APEX_LN2_FIXED;
  return logMantissa + BigInt(exponent + bitLength - 1) * APEX_FIXED_ONE;
}

function apexRationalFromTarget(
  target: bigint,
  signed: boolean
): ExactRational | null {
  if (!signed && target < 0n) {
    return null;
  }
  if (target === 0n) {
    return {numerator: 0, denominator: 1};
  }
  const negative = target < 0n;
  const targetAbs = negative ? -target : target;
  const maximum = BigInt(signed ? 0x7f_ff_ff_ff : 0xff_ff_ff_ff);
  let previousTwoNumerator = 0n;
  let previousNumerator = 1n;
  let previousTwoDenominator = 1n;
  let previousDenominator = 0n;
  let numerator = targetAbs;
  let denominator = APEX_FIXED_ONE;
  for (let step = 0; step < 512; step += 1) {
    const coefficient = numerator / denominator;
    const nextNumerator =
      coefficient * previousNumerator + previousTwoNumerator;
    const nextDenominator =
      coefficient * previousDenominator + previousTwoDenominator;
    if (nextNumerator > maximum || nextDenominator > maximum) {
      break;
    }
    previousTwoNumerator = previousNumerator;
    previousNumerator = nextNumerator;
    previousTwoDenominator = previousDenominator;
    previousDenominator = nextDenominator;
    const remainder = numerator - coefficient * denominator;
    if (remainder === 0n) {
      break;
    }
    numerator = denominator;
    denominator = remainder;
  }
  if (previousDenominator === 0n) {
    return null;
  }
  const difference = bigAbs(
    previousNumerator * APEX_FIXED_ONE - targetAbs * previousDenominator
  );
  if (difference << APEX_ERROR_SHIFT > previousDenominator * APEX_FIXED_ONE) {
    return null;
  }
  const signedNumerator = negative ? -previousNumerator : previousNumerator;
  if (bigAbs(signedNumerator) > maximum) {
    return null;
  }
  return {
    numerator: Number(signedNumerator),
    denominator: Number(previousDenominator),
  };
}

function requireTextItem(value: TypedValue): Result<TextValue> {
  if (value.kind === 'text') {
    if (value.lang !== undefined) {
      return notRepresentable('EXIF text has no language tag.');
    }
    return ok(value);
  }
  if (value.kind === 'text-list') {
    if (value.items.length !== 1) {
      return notRepresentable('EXIF stores one text value, not a list.');
    }
    const item = value.items[0]!;
    if (item.lang !== undefined) {
      return notRepresentable('EXIF text has no language tag.');
    }
    return ok(item);
  }
  return errorResult('VALUE_INVALID', 'EXIF text requires a text value.');
}

function encodeTextAtom(
  definition: FieldDefinition,
  tag: number,
  value: TypedValue,
  byteOrder: TiffByteOrder
): Result<Uint8Array> {
  const item = requireTextItem(value);
  if (!item.ok) {
    return item;
  }
  if (tag === 0x92_86) {
    return encodeExifUserComment(item.value, byteOrder);
  }
  return encodeTiffAscii(item.value.text);
}

export function encodeExifFieldValue(input: {
  definition: FieldDefinition;
  tag: number;
  value: TypedValue;
  byteOrder: TiffByteOrder;
  resolutionUnit?: 2 | 3;
}): Result<EncodedExifAtom> {
  const {definition, tag, value, byteOrder} = input;
  const type = standardExifType(tag);
  if (type === undefined) {
    return notRepresentable(
      `EXIF tag 0x${tag.toString(16)} has no write type.`
    );
  }
  if (definition.valueKind === 'text' || definition.valueKind === 'text-list') {
    if (type !== 2 && tag !== 0x92_86) {
      return notRepresentable('EXIF text requires an ASCII field.');
    }
    const bytes = encodeTextAtom(definition, tag, value, byteOrder);
    if (!bytes.ok) {
      return bytes;
    }
    return ok({tag, type: tag === 0x92_86 ? 7 : 2, valueBytes: bytes.value});
  }
  if (definition.valueKind === 'coordinate') {
    if (value.kind !== 'coordinate') {
      return errorResult(
        'VALUE_INVALID',
        'EXIF coordinate requires a coordinate value.'
      );
    }
    const axis = definition.id === 'gps.latitude' ? 'latitude' : 'longitude';
    if (value.axis !== axis) {
      return errorResult(
        'VALUE_INVALID',
        `EXIF ${definition.id} requires a ${axis} coordinate.`
      );
    }
    const parts = coordinateToExifParts(value);
    if (!parts.ok) {
      return parts;
    }
    const encoded = encodeTiffRationals(parts.value.degrees, false, byteOrder);
    if (!encoded.ok) {
      return notRepresentable(encoded.error.message);
    }
    return ok({tag, type: 5, valueBytes: encoded.value});
  }
  if (definition.valueKind === 'code') {
    if (value.kind !== 'code') {
      return errorResult('VALUE_INVALID', 'EXIF code requires a code value.');
    }
    const number = codeToExifNumber(value);
    if (!number.ok) {
      return number;
    }
    const bytes = encodeInteger(type, number.value, byteOrder);
    if (!bytes.ok) {
      return bytes;
    }
    return ok({tag, type, valueBytes: bytes.value});
  }
  if (definition.valueKind === 'flash') {
    if (value.kind !== 'flash') {
      return errorResult('VALUE_INVALID', 'EXIF Flash requires a flash value.');
    }
    const number = encodeExifFlash(value);
    if (!number.ok) {
      return number;
    }
    const bytes = encodeTiffNumbers(type, [number.value], byteOrder);
    if (!bytes.ok) {
      return notRepresentable(bytes.error.message);
    }
    return ok({tag, type, valueBytes: bytes.value});
  }
  if (definition.valueKind === 'measure') {
    if (value.kind !== 'measure') {
      return errorResult(
        'VALUE_INVALID',
        'EXIF measure requires a measure value.'
      );
    }
    return encodeMeasureAtom({
      definition,
      tag,
      type,
      value,
      byteOrder,
      ...(input.resolutionUnit === undefined
        ? null
        : {resolutionUnit: input.resolutionUnit}),
    });
  }
  if (definition.valueKind === 'temporal') {
    return encodeTemporalAtom({tag, value, byteOrder});
  }
  if (definition.valueKind === 'integer-list') {
    return errorResult(
      'STRUCTURAL_READ_ONLY',
      'Structural bits-per-channel values are read-only.'
    );
  }
  return notRepresentable(
    `No EXIF writer exists for value kind ${definition.valueKind}.`
  );
}

function encodeMeasureAtom(input: {
  definition: FieldDefinition;
  tag: number;
  type: number;
  value: MeasureValue;
  byteOrder: TiffByteOrder;
  resolutionUnit?: 2 | 3;
}): Result<EncodedExifAtom> {
  const {definition, tag, type, value, byteOrder} = input;
  if (definition.unit !== undefined && value.unit !== definition.unit) {
    return errorResult(
      'VALUE_INVALID',
      `EXIF ${definition.id} requires unit ${definition.unit}.`
    );
  }
  if (tag === 0x00_06) {
    const encoded = encodeTiffGpsAltitude(value, byteOrder);
    if (!encoded.ok) {
      return encoded;
    }
    return ok({tag, type: 5, valueBytes: encoded.value.altitude});
  }
  if (tag === 0x01_1a || tag === 0x01_1b) {
    const unit = input.resolutionUnit ?? 2;
    const encoded = encodeTiffResolution(value, byteOrder, unit);
    if (!encoded.ok) {
      return encoded;
    }
    return ok({tag, type: 5, valueBytes: encoded.value.resolution});
  }
  if (!Number.isFinite(value.value)) {
    return errorResult('VALUE_INVALID', 'Measure value must be finite.');
  }
  if (tag === 0x92_01) {
    if (value.value <= 0) {
      return errorResult('VALUE_INVALID', 'Shutter speed must be positive.');
    }
    const apex = apexRationalFromTarget(-log2DoubleFixed(value.value), true);
    if (apex === null) {
      return notRepresentable(
        'Shutter speed has no exact APEX rational representation.'
      );
    }
    const encoded = encodeRational(apex, true, byteOrder);
    if (!encoded.ok) {
      return encoded;
    }
    return ok({tag, type: 10, valueBytes: encoded.value});
  }
  if (tag === 0x92_02) {
    if (value.value <= 0) {
      return errorResult('VALUE_INVALID', 'Aperture must be positive.');
    }
    const apex = apexRationalFromTarget(
      2n * log2DoubleFixed(value.value),
      false
    );
    if (apex === null) {
      return notRepresentable(
        'Aperture has no exact APEX rational representation.'
      );
    }
    const encoded = encodeRational(apex, false, byteOrder);
    if (!encoded.ok) {
      return encoded;
    }
    return ok({tag, type: 5, valueBytes: encoded.value});
  }
  if (tag === 0x82_9a || tag === 0x82_9d) {
    if (value.value <= 0) {
      return errorResult('VALUE_INVALID', `${definition.id} must be positive.`);
    }
    const exact = measureRationalValue(value);
    if (exact === null) {
      return notRepresentable('Measure has no rational representation.');
    }
    const encoded = encodeRational(exact, false, byteOrder);
    if (!encoded.ok) {
      return encoded;
    }
    return ok({tag, type: 5, valueBytes: encoded.value});
  }
  if (type === 5 || type === 10) {
    const exact = measureRationalValue(value);
    if (exact === null) {
      return notRepresentable('Measure has no rational representation.');
    }
    const encoded = encodeRational(exact, type === 10, byteOrder);
    if (!encoded.ok) {
      return encoded;
    }
    return ok({tag, type, valueBytes: encoded.value});
  }
  const integer = exactMeasureInteger(value);
  if (!integer.ok) {
    return integer;
  }
  const encoded = encodeInteger(type, integer.value, byteOrder);
  if (!encoded.ok) {
    return encoded;
  }
  return ok({tag, type, valueBytes: encoded.value});
}

function encodeTemporalAtom(input: {
  tag: number;
  value: TypedValue;
  byteOrder: TiffByteOrder;
}): Result<EncodedExifAtom> {
  const {tag, value, byteOrder} = input;
  if (value.kind !== 'temporal') {
    return errorResult(
      'VALUE_INVALID',
      'EXIF temporal requires a temporal value.'
    );
  }
  if (tag === 0x00_1d) {
    const encoded = encodeTiffGpsDate(value);
    if (!encoded.ok) {
      return encoded;
    }
    return ok({tag, type: 2, valueBytes: encoded.value});
  }
  if (tag === 0x00_07) {
    const encoded = encodeTiffGpsTime(value, byteOrder);
    if (!encoded.ok) {
      return encoded;
    }
    return ok({tag, type: 5, valueBytes: encoded.value});
  }
  const encoded = encodeTiffExifDateTime(value);
  if (!encoded.ok) {
    return encoded;
  }
  return ok({tag, type: 2, valueBytes: encoded.value.date});
}

export function desiredExifCompanions(input: {
  definition: FieldDefinition;
  value: TypedValue;
  byteOrder: TiffByteOrder;
}): Result<Array<DesiredExifCompanion>> {
  const {definition, value, byteOrder} = input;
  if (definition.id === 'gps.latitude' || definition.id === 'gps.longitude') {
    if (value.kind !== 'coordinate') {
      return errorResult(
        'VALUE_INVALID',
        'GPS coordinate requires a coordinate value.'
      );
    }
    const parts = coordinateToExifParts(value);
    if (!parts.ok) {
      return parts;
    }
    const reference = encodeTiffAscii(parts.value.reference);
    if (!reference.ok) {
      return reference;
    }
    return ok([
      {
        ifd: 'gps',
        tag: definition.id === 'gps.latitude' ? 0x00_01 : 0x00_03,
        type: 2,
        valueBytes: reference.value,
      },
    ]);
  }
  if (definition.id === 'gps.altitude') {
    if (value.kind !== 'measure') {
      return errorResult(
        'VALUE_INVALID',
        'GPS altitude requires a measure value.'
      );
    }
    const encoded = encodeTiffGpsAltitude(value, byteOrder);
    if (!encoded.ok) {
      return encoded;
    }
    return ok([
      {ifd: 'gps', tag: 0x00_05, type: 1, valueBytes: encoded.value.reference},
    ]);
  }
  const dateTags = DATE_COMPANION_TAGS[definition.id];
  if (dateTags) {
    if (value.kind !== 'temporal') {
      return errorResult(
        'VALUE_INVALID',
        'EXIF date requires a temporal value.'
      );
    }
    const encoded = encodeTiffExifDateTime(value);
    if (!encoded.ok) {
      return encoded;
    }
    const companions: Array<DesiredExifCompanion> = [];
    if (encoded.value.subsecond !== undefined) {
      companions.push({
        ifd: 'exif',
        tag: dateTags.subsecond,
        type: 2,
        valueBytes: encoded.value.subsecond,
      });
    }
    if (encoded.value.offset !== undefined) {
      companions.push({
        ifd: 'exif',
        tag: dateTags.offset,
        type: 2,
        valueBytes: encoded.value.offset,
      });
    }
    return ok(companions);
  }
  return ok([]);
}

export function companionMappingsOf(
  definition: FieldDefinition
): Array<{ifd: ExifIfdKind; tag: number; type: number}> {
  const result: Array<{ifd: ExifIfdKind; tag: number; type: number}> = [];
  for (const mapping of definition.exif ?? []) {
    if (mapping.role !== 'companion') {
      continue;
    }
    const type = standardExifType(mapping.tag);
    if (type !== undefined) {
      result.push({ifd: mapping.ifd, tag: mapping.tag, type});
    }
  }
  return result;
}
