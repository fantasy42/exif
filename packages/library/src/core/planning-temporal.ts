import type {Result, TemporalValue} from './model.ts';

import {errorResult, ok} from './result.ts';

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

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

export function validateTemporal(value: TemporalValue): Result<TemporalValue> {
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
  if (value.year !== undefined && value.year > 9999) {
    return errorResult(
      'VALUE_INVALID',
      'Temporal year must be 0 through 9999.'
    );
  }
  if (value.month !== undefined && value.year === undefined) {
    return errorResult('VALUE_INVALID', 'Temporal month requires a year.');
  }
  if (value.day !== undefined) {
    if (value.month === undefined || value.year === undefined) {
      return errorResult(
        'VALUE_INVALID',
        'Temporal day requires a month and year.'
      );
    }
    if (value.day > daysInMonth(value.year, value.month)) {
      return errorResult(
        'VALUE_INVALID',
        'Temporal day exceeds the length of its month.'
      );
    }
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
  if (
    !value.includesDate &&
    (value.year !== undefined ||
      value.month !== undefined ||
      value.day !== undefined)
  ) {
    return errorResult(
      'VALUE_INVALID',
      'Temporal date components require includesDate.'
    );
  }
  if (
    !value.includesTime &&
    (value.hour !== undefined ||
      value.minute !== undefined ||
      value.second !== undefined ||
      value.fractionalSecond !== undefined)
  ) {
    return errorResult(
      'VALUE_INVALID',
      'Temporal time components require includesTime.'
    );
  }
  const datePrecision =
    value.day !== undefined
      ? 'day'
      : value.month !== undefined
        ? 'month'
        : value.year !== undefined
          ? 'year'
          : null;
  const timePrecision =
    value.fractionalSecond !== undefined
      ? 'subsecond'
      : value.second !== undefined
        ? 'second'
        : value.minute !== undefined
          ? 'minute'
          : value.hour !== undefined
            ? 'hour'
            : null;
  if (timePrecision !== null) {
    if (value.second === undefined && value.fractionalSecond !== undefined) {
      return errorResult(
        'VALUE_INVALID',
        'Temporal fractionalSecond requires a second.'
      );
    }
    if (value.precision !== timePrecision) {
      return errorResult(
        'VALUE_INVALID',
        'Temporal precision must be the least significant stated field.'
      );
    }
  } else if (datePrecision !== null) {
    if (value.precision !== datePrecision) {
      return errorResult(
        'VALUE_INVALID',
        'Temporal precision must be the least significant stated field.'
      );
    }
  } else {
    return errorResult(
      'VALUE_INVALID',
      'Temporal value states no date or time component.'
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
