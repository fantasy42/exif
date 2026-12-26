import type {
  BooleanValue,
  BytesValue,
  CodeValue,
  CoordinateValue,
  FlashValue,
  IntegerListValue,
  MeasureValue,
  Result,
  TemporalValue,
  TextListValue,
  TextValue,
  TypedValue,
  ValueInput,
} from './model.ts';
import type {ExactRational} from './numeric-values.ts';
import type {FieldDefinition} from './registry.ts';

import {isUint8Array} from './bytes.ts';
import {errorResult, ok} from './result.ts';
import {isUnknownRecord} from './unknown.ts';
import {temporalValuesEqual} from './values.ts';

const TYPED_VALUE_KINDS = new Set<string>([
  'text',
  'text-list',
  'measure',
  'integer-list',
  'code',
  'coordinate',
  'temporal',
  'flash',
  'boolean',
  'bytes',
]);

const UNIT_IDS = new Set<string>([
  's',
  'f-number',
  'ISO',
  'mm',
  'ratio',
  'px/in',
  'm',
  'deg',
]);

const TEMPORAL_ZONES = new Set<string>([
  'stated',
  'defined-utc',
  'floating',
  'unknown',
]);

const TEMPORAL_PRECISIONS = new Set<string>([
  'year',
  'month',
  'day',
  'hour',
  'minute',
  'second',
  'subsecond',
]);

function isTypedValue(value: unknown): value is TypedValue {
  return (
    isUnknownRecord(value) &&
    typeof value.kind === 'string' &&
    TYPED_VALUE_KINDS.has(value.kind)
  );
}

function cloneTextValue(value: TextValue): TextValue {
  return {...value};
}

export function cloneTypedValue(value: TypedValue): TypedValue {
  switch (value.kind) {
    case 'text':
      return cloneTextValue(value);
    case 'text-list':
      return {...value, items: value.items.map(cloneTextValue)};
    case 'measure':
      return {
        ...value,
        ...(value.exact ? {exact: {...value.exact}} : null),
      };
    case 'integer-list':
      return {...value, values: [...value.values]};
    case 'code':
      return {...value};
    case 'coordinate':
      return {...value};
    case 'temporal':
      return {...value};
    case 'flash':
      return {...value};
    case 'boolean':
      return {...value};
    case 'bytes':
      return {...value, bytes: new Uint8Array(value.bytes)};
    default:
      throw new TypeError('Typed value has an unsupported kind.');
  }
}

export function cloneValueInput(value: unknown): Result<ValueInput> {
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return ok(value);
  }
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === 'string')) {
      return ok([...value]);
    }
    if (value.every((item) => typeof item === 'number')) {
      return ok([...value]);
    }
    return errorResult(
      'VALUE_INVALID',
      'Value is not a supported array ValueInput.'
    );
  }
  if (!isTypedValue(value)) {
    return errorResult('VALUE_INVALID', 'Value is not a supported ValueInput.');
  }
  const validated = validateTypedValueShape(value);
  if (!validated.ok) {
    return validated;
  }
  return ok(cloneTypedValue(validated.value));
}

function validateTypedValueShape(value: TypedValue): Result<TypedValue> {
  switch (value.kind) {
    case 'text':
      return validateTextItem(value);
    case 'text-list':
      return validateTextList(value);
    case 'measure':
      return validateMeasure(value);
    case 'integer-list':
      return validateIntegerList(value);
    case 'code':
      return validateCode(value);
    case 'coordinate':
      return validateCoordinate(value);
    case 'temporal':
      return validateTemporal(value);
    case 'flash':
      return validateFlash(value);
    case 'boolean':
      return validateBoolean(value);
    case 'bytes':
      return validateBytes(value);
  }
}

function validateTextItem(value: unknown): Result<TextValue> {
  if (!isUnknownRecord(value) || value.kind !== 'text') {
    return errorResult('VALUE_INVALID', 'TextValue.kind must be text.');
  }
  if (typeof value.text !== 'string') {
    return errorResult('VALUE_INVALID', 'TextValue.text must be a string.');
  }
  if (value.lang !== undefined && typeof value.lang !== 'string') {
    return errorResult(
      'VALUE_INVALID',
      'TextValue.lang must be a string when present.'
    );
  }
  return ok({
    kind: 'text',
    text: value.text,
    ...(value.lang === undefined ? null : {lang: value.lang}),
  });
}

function validateTextList(value: TextListValue): Result<TextListValue> {
  if (value.kind !== 'text-list' || !Array.isArray(value.items)) {
    return errorResult(
      'VALUE_INVALID',
      'TextListValue.items must be an array.'
    );
  }
  const items: Array<TextValue> = [];
  for (const item of value.items) {
    const validated = validateTextItem(item);
    if (!validated.ok) {
      return validated;
    }
    items.push(validated.value);
  }
  return ok({kind: 'text-list', items});
}

function validateMeasure(
  value: MeasureValue,
  definition?: FieldDefinition
): Result<MeasureValue> {
  if (
    value.kind !== 'measure' ||
    typeof value.value !== 'number' ||
    !Number.isFinite(value.value)
  ) {
    return errorResult('VALUE_INVALID', 'Measure value must be finite.');
  }
  if (typeof value.unit !== 'string' || !UNIT_IDS.has(value.unit)) {
    return errorResult('VALUE_INVALID', 'Measure unit is invalid.');
  }
  if (definition && value.unit !== definition.unit) {
    return errorResult(
      'VALUE_INVALID',
      `Measure must use unit ${definition.unit ?? '(none)'}.`
    );
  }
  if (value.derived !== undefined && value.derived !== true) {
    return errorResult(
      'VALUE_INVALID',
      'Measure.derived must be true when present.'
    );
  }
  if (value.exact !== undefined) {
    if (
      !isUnknownRecord(value.exact) ||
      !Number.isSafeInteger(value.exact.numerator) ||
      !Number.isSafeInteger(value.exact.denominator) ||
      value.exact.denominator === 0
    ) {
      return errorResult('VALUE_INVALID', 'Measure exact rational is invalid.');
    }
  }
  return ok({
    ...value,
    ...(value.exact ? {exact: {...value.exact}} : null),
  });
}

function validateIntegerList(
  value: IntegerListValue
): Result<IntegerListValue> {
  if (
    value.kind !== 'integer-list' ||
    !Array.isArray(value.values) ||
    !value.values.every((item) => Number.isSafeInteger(item))
  ) {
    return errorResult(
      'VALUE_INVALID',
      'Integer-list items must be safe integers.'
    );
  }
  return ok({kind: 'integer-list', values: [...value.values]});
}

function validateCode(value: CodeValue): Result<CodeValue> {
  if (
    value.kind !== 'code' ||
    typeof value.scheme !== 'string' ||
    typeof value.code !== 'string'
  ) {
    return errorResult(
      'VALUE_INVALID',
      'CodeValue.scheme and code must be strings.'
    );
  }
  if (value.label !== undefined && typeof value.label !== 'string') {
    return errorResult(
      'VALUE_INVALID',
      'CodeValue.label must be a string when present.'
    );
  }
  return ok({...value});
}

function validateCoordinate(value: CoordinateValue): Result<CoordinateValue> {
  if (
    value.kind !== 'coordinate' ||
    (value.axis !== 'latitude' && value.axis !== 'longitude') ||
    typeof value.degrees !== 'number' ||
    !Number.isFinite(value.degrees)
  ) {
    return errorResult(
      'VALUE_INVALID',
      'CoordinateValue requires an axis and finite degrees.'
    );
  }
  return ok({...value});
}

function validateTemporal(value: TemporalValue): Result<TemporalValue> {
  if (value.kind !== 'temporal') {
    return errorResult(
      'VALUE_INVALID',
      'Temporal input must be a TemporalValue.'
    );
  }
  if (
    typeof value.includesDate !== 'boolean' ||
    typeof value.includesTime !== 'boolean'
  ) {
    return errorResult(
      'VALUE_INVALID',
      'Temporal includesDate and includesTime must be booleans.'
    );
  }
  if (typeof value.zone !== 'string' || !TEMPORAL_ZONES.has(value.zone)) {
    return errorResult('VALUE_INVALID', 'Temporal zone is invalid.');
  }
  if (
    typeof value.precision !== 'string' ||
    !TEMPORAL_PRECISIONS.has(value.precision)
  ) {
    return errorResult('VALUE_INVALID', 'Temporal precision is invalid.');
  }
  const dateValues = [value.year, value.month, value.day];
  for (const part of dateValues) {
    if (part !== undefined && (!Number.isInteger(part) || part < 0)) {
      return errorResult(
        'VALUE_INVALID',
        'Temporal date components are invalid.'
      );
    }
  }
  if (value.month !== undefined && (value.month < 1 || value.month > 12)) {
    return errorResult('VALUE_INVALID', 'Temporal month must be 1 through 12.');
  }
  if (value.day !== undefined && (value.day < 1 || value.day > 31)) {
    return errorResult('VALUE_INVALID', 'Temporal day must be 1 through 31.');
  }
  const timeValues = [value.hour, value.minute, value.second];
  for (const part of timeValues) {
    if (part !== undefined && (!Number.isInteger(part) || part < 0)) {
      return errorResult(
        'VALUE_INVALID',
        'Temporal time components are invalid.'
      );
    }
  }
  if (value.hour !== undefined && value.hour > 23) {
    return errorResult('VALUE_INVALID', 'Temporal hour must be 0 through 23.');
  }
  if (value.minute !== undefined && value.minute > 59) {
    return errorResult(
      'VALUE_INVALID',
      'Temporal minute must be 0 through 59.'
    );
  }
  if (value.second !== undefined && value.second > 59) {
    return errorResult(
      'VALUE_INVALID',
      'Temporal second must be 0 through 59.'
    );
  }
  if (
    value.fractionalSecond !== undefined &&
    (typeof value.fractionalSecond !== 'string' ||
      !/^\d+$/.test(value.fractionalSecond))
  ) {
    return errorResult(
      'VALUE_INVALID',
      'Temporal fractionalSecond must be decimal digits.'
    );
  }
  if (value.includesDate && value.year === undefined) {
    return errorResult(
      'VALUE_INVALID',
      'A date-bearing temporal value needs a year.'
    );
  }
  if (
    value.includesTime &&
    (value.hour === undefined || value.minute === undefined)
  ) {
    return errorResult(
      'VALUE_INVALID',
      'A time-bearing temporal value needs an hour and minute.'
    );
  }
  if (value.zone === 'stated') {
    if (
      !Number.isInteger(value.utcOffsetMinutes) ||
      Math.abs(value.utcOffsetMinutes!) > 23 * 60 + 59
    ) {
      return errorResult(
        'VALUE_INVALID',
        'A stated zone needs a valid utcOffsetMinutes.'
      );
    }
  } else if (value.zone === 'defined-utc') {
    if (value.utcOffsetMinutes !== 0) {
      return errorResult(
        'VALUE_INVALID',
        'A defined-utc value must have offset 0.'
      );
    }
  } else if (value.utcOffsetMinutes !== null) {
    return errorResult(
      'VALUE_INVALID',
      'A non-stated zone must have a null offset.'
    );
  }
  return ok({...value});
}

function validateFlash(value: FlashValue): Result<FlashValue> {
  if (
    value.kind !== 'flash' ||
    !(value.fired === null || typeof value.fired === 'boolean') ||
    !(value.redEye === null || typeof value.redEye === 'boolean') ||
    !(
      value.returnDetected === null || typeof value.returnDetected === 'boolean'
    ) ||
    !(
      value.mode === null ||
      value.mode === 'unknown' ||
      value.mode === 'auto' ||
      value.mode === 'on' ||
      value.mode === 'off'
    )
  ) {
    return errorResult('VALUE_INVALID', 'FlashValue has an invalid field.');
  }
  return ok({...value});
}

function validateBoolean(value: BooleanValue): Result<BooleanValue> {
  if (value.kind !== 'boolean' || typeof value.value !== 'boolean') {
    return errorResult(
      'VALUE_INVALID',
      'BooleanValue.value must be a boolean.'
    );
  }
  return ok({kind: 'boolean', value: value.value});
}

function validateBytes(value: BytesValue): Result<BytesValue> {
  if (value.kind !== 'bytes' || !isUint8Array(value.bytes)) {
    return errorResult(
      'VALUE_INVALID',
      'BytesValue.bytes must be a Uint8Array.'
    );
  }
  return ok({kind: 'bytes', bytes: new Uint8Array(value.bytes)});
}

export function normalizeValueInput(
  definition: FieldDefinition,
  input: ValueInput
): Result<TypedValue> {
  switch (definition.valueKind) {
    case 'text': {
      if (typeof input === 'string') {
        return ok({kind: 'text', text: input});
      }
      if (isTypedValue(input) && input.kind === 'text') {
        return validateTextItem(input);
      }
      return errorResult('VALUE_INVALID', `${definition.id} requires text.`);
    }
    case 'text-list': {
      if (Array.isArray(input)) {
        if (!input.every((item) => typeof item === 'string')) {
          return errorResult(
            'VALUE_INVALID',
            `${definition.id} requires string items.`
          );
        }
        return ok({
          kind: 'text-list',
          items: input.map((text) => ({kind: 'text', text})),
        });
      }
      if (isTypedValue(input) && input.kind === 'text-list') {
        return validateTextList(input);
      }
      return errorResult(
        'VALUE_INVALID',
        `${definition.id} requires a text list.`
      );
    }
    case 'measure': {
      if (typeof input === 'number') {
        if (!Number.isFinite(input)) {
          return errorResult('VALUE_INVALID', 'Measure value must be finite.');
        }
        return ok({
          kind: 'measure',
          value: input,
          unit: definition.unit!,
        });
      }
      if (isTypedValue(input) && input.kind === 'measure') {
        return validateMeasure(input, definition);
      }
      return errorResult(
        'VALUE_INVALID',
        `${definition.id} requires a measure.`
      );
    }
    case 'integer-list': {
      if (Array.isArray(input)) {
        const values: Array<number> = [];
        for (const item of input) {
          if (typeof item !== 'number') {
            return errorResult(
              'VALUE_INVALID',
              'Integer-list items must be safe integers.'
            );
          }
          values.push(item);
        }
        return validateIntegerList({kind: 'integer-list', values});
      }
      if (isTypedValue(input) && input.kind === 'integer-list') {
        return validateIntegerList(input);
      }
      return errorResult(
        'VALUE_INVALID',
        `${definition.id} requires an integer list.`
      );
    }
    case 'code': {
      if (!isTypedValue(input) || input.kind !== 'code') {
        return errorResult(
          'VALUE_INVALID',
          `${definition.id} requires a CodeValue.`
        );
      }
      const validated = validateCode(input);
      if (!validated.ok) {
        return validated;
      }
      if (validated.value.scheme !== definition.codeScheme) {
        return errorResult(
          'VALUE_INVALID',
          `${definition.id} requires code scheme ${definition.codeScheme}.`
        );
      }
      return validated;
    }
    case 'coordinate': {
      let coordinate: CoordinateValue;
      if (typeof input === 'number') {
        coordinate = {
          kind: 'coordinate',
          axis: definition.id === 'gps.latitude' ? 'latitude' : 'longitude',
          degrees: input,
        };
      } else if (isTypedValue(input) && input.kind === 'coordinate') {
        const validated = validateCoordinate(input);
        if (!validated.ok) {
          return validated;
        }
        coordinate = validated.value;
      } else {
        return errorResult(
          'VALUE_INVALID',
          `${definition.id} requires a coordinate.`
        );
      }
      const expectedAxis =
        definition.id === 'gps.latitude'
          ? 'latitude'
          : definition.id === 'gps.longitude'
            ? 'longitude'
            : coordinate.axis;
      const limit = expectedAxis === 'latitude' ? 90 : 180;
      if (
        coordinate.axis !== expectedAxis ||
        !Number.isFinite(coordinate.degrees) ||
        Math.abs(coordinate.degrees) > limit
      ) {
        return errorResult(
          'VALUE_INVALID',
          `${definition.id} requires a ${expectedAxis} coordinate in [-${limit}, ${limit}].`
        );
      }
      return ok(cloneTypedValue(coordinate));
    }
    case 'temporal': {
      if (!isTypedValue(input) || input.kind !== 'temporal') {
        return errorResult(
          'VALUE_INVALID',
          `${definition.id} requires a TemporalValue.`
        );
      }
      return validateTemporal(input);
    }
    case 'flash': {
      if (!isTypedValue(input) || input.kind !== 'flash') {
        return errorResult(
          'VALUE_INVALID',
          `${definition.id} requires a FlashValue.`
        );
      }
      return validateFlash(input);
    }
    case 'boolean': {
      if (typeof input === 'boolean') {
        return ok({kind: 'boolean', value: input});
      }
      if (isTypedValue(input) && input.kind === 'boolean') {
        return validateBoolean(input);
      }
      return errorResult(
        'VALUE_INVALID',
        `${definition.id} requires a boolean.`
      );
    }
    case 'bytes': {
      if (!isTypedValue(input) || input.kind !== 'bytes') {
        return errorResult(
          'VALUE_INVALID',
          `${definition.id} requires BytesValue.`
        );
      }
      return validateBytes(input);
    }
  }
}

function rationalsEqual(left: ExactRational, right: ExactRational): boolean {
  const leftProduct = BigInt(left.numerator) * BigInt(right.denominator);
  const rightProduct = BigInt(right.numerator) * BigInt(left.denominator);
  return leftProduct === rightProduct;
}

export function typedValuesEqual(
  left: TypedValue | null | undefined,
  right: TypedValue | null | undefined
): boolean {
  if (!left || !right) {
    return left === right;
  }
  if (left.kind !== right.kind) {
    return false;
  }
  switch (left.kind) {
    case 'text':
      return (
        right.kind === 'text' &&
        left.text === right.text &&
        left.lang === right.lang
      );
    case 'text-list':
      return (
        right.kind === 'text-list' &&
        left.items.length === right.items.length &&
        left.items.every((item, index) => {
          const other = right.items[index];
          return (
            other !== undefined &&
            item.text === other.text &&
            item.lang === other.lang
          );
        })
      );
    case 'measure':
      if (right.kind !== 'measure' || left.unit !== right.unit) {
        return false;
      }
      if (left.exact && right.exact) {
        return rationalsEqual(left.exact, right.exact);
      }
      return left.value === right.value;
    case 'integer-list':
      return (
        right.kind === 'integer-list' &&
        left.values.length === right.values.length &&
        left.values.every((value, index) => value === right.values[index])
      );
    case 'code':
      return (
        right.kind === 'code' &&
        left.scheme === right.scheme &&
        left.code === right.code
      );
    case 'coordinate':
      return (
        right.kind === 'coordinate' &&
        left.axis === right.axis &&
        left.degrees === right.degrees
      );
    case 'temporal':
      return right.kind === 'temporal' && temporalValuesEqual(left, right);
    case 'flash':
      return (
        right.kind === 'flash' &&
        left.fired === right.fired &&
        left.mode === right.mode &&
        left.redEye === right.redEye &&
        left.returnDetected === right.returnDetected
      );
    case 'boolean':
      return right.kind === 'boolean' && left.value === right.value;
    case 'bytes':
      return (
        right.kind === 'bytes' &&
        left.bytes.length === right.bytes.length &&
        left.bytes.every((byte, index) => byte === right.bytes[index])
      );
  }
}
