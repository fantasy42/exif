import type {CoordinateValue, Diagnostic, Result} from '../contracts/model.ts';
import type {ExactRational} from './numeric.ts';

import {error, warning} from '../contracts/diagnostics.ts';
import {rationalToNumber} from './numeric.ts';

export interface CoordinateParse {
  value: CoordinateValue | null;
  state: 'known' | 'incomplete' | 'invalid';
  diagnostics: Array<Diagnostic>;
}

export function parseExifCoordinate(
  degrees: readonly [ExactRational, ExactRational, ExactRational] | null,
  reference: string | null | undefined,
  axis: 'latitude' | 'longitude'
): CoordinateParse {
  if (degrees === null) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [
        error(
          'COORDINATE_INVALID',
          'Coordinate degrees/minutes/seconds are missing.'
        ),
      ],
    };
  }
  if (reference === null || reference === undefined || reference === '') {
    return {
      value: null,
      state: 'incomplete',
      diagnostics: [
        warning(
          'COORDINATE_COMPANION_MISSING',
          'Coordinate has no hemisphere reference atom.'
        ),
      ],
    };
  }
  const normalized = reference.replace(/\0+$/u, '').trim().toUpperCase();
  const positive = axis === 'latitude' ? 'N' : 'E';
  const negative = axis === 'latitude' ? 'S' : 'W';
  if (normalized !== positive && normalized !== negative) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [
        error(
          'COORDINATE_REFERENCE_INVALID',
          `Coordinate hemisphere must be ${positive} or ${negative} for ${axis}.`
        ),
      ],
    };
  }
  const [degreePart, minutePart, secondPart] = degrees;
  const degreeValue = rationalToNumber(degreePart);
  const minuteValue = rationalToNumber(minutePart);
  const secondValue = rationalToNumber(secondPart);
  if (
    !Number.isFinite(degreeValue) ||
    !Number.isFinite(minuteValue) ||
    !Number.isFinite(secondValue) ||
    degreeValue < 0 ||
    minuteValue < 0 ||
    minuteValue >= 60 ||
    secondValue < 0 ||
    secondValue >= 60
  ) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [
        error(
          'COORDINATE_INVALID',
          'Coordinate components are outside their ranges.'
        ),
      ],
    };
  }
  const absolute = degreeValue + minuteValue / 60 + secondValue / 3600;
  const signed = normalized === negative ? -absolute : absolute;
  const limit = axis === 'latitude' ? 90 : 180;
  if (absolute > limit) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [
        error(
          'COORDINATE_OUT_OF_RANGE',
          `Coordinate is outside [-${limit}, ${limit}].`
        ),
      ],
    };
  }
  return {
    value: {kind: 'coordinate', axis, degrees: signed},
    state: 'known',
    diagnostics: [],
  };
}

export function coordinateToExifParts(
  value: CoordinateValue,
  scale = 1_000_000
): Result<{
  degrees: [ExactRational, ExactRational, ExactRational];
  reference: string;
}> {
  const limit = value.axis === 'latitude' ? 90 : 180;
  if (!Number.isFinite(value.degrees) || Math.abs(value.degrees) > limit) {
    return {
      ok: false,
      error: error(
        'VALUE_INVALID',
        `Coordinate ${value.axis} must be within [-${limit}, ${limit}].`
      ),
    };
  }
  const sign = value.degrees < 0 ? -1 : 1;
  const absolute = Math.abs(value.degrees);
  const scaledSeconds = Math.round(absolute * 3600 * scale);
  const degrees = Math.floor(scaledSeconds / (3600 * scale));
  const remainder = scaledSeconds - degrees * 3600 * scale;
  const minutes = Math.floor(remainder / (60 * scale));
  const seconds = remainder - minutes * 60 * scale;
  return {
    ok: true,
    value: {
      degrees: [
        {numerator: degrees, denominator: 1},
        {numerator: minutes, denominator: 1},
        {numerator: seconds, denominator: scale},
      ],
      reference:
        value.axis === 'latitude'
          ? sign < 0
            ? 'S'
            : 'N'
          : sign < 0
            ? 'W'
            : 'E',
    },
  };
}
