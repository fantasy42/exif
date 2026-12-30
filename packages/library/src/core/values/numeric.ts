import type {MeasureValue, UnitId} from '../contracts/model.ts';

export interface ExactRational {
  numerator: number;
  denominator: number;
}

function greatestCommonDivisor(left: number, right: number): number {
  let leftMagnitude = left < 0 ? -left : left;
  let rightMagnitude = right < 0 ? -right : right;
  while (rightMagnitude !== 0) {
    const remainder = leftMagnitude % rightMagnitude;
    leftMagnitude = rightMagnitude;
    rightMagnitude = remainder;
  }
  return leftMagnitude === 0 ? 1 : leftMagnitude;
}

export function rational(
  numerator: number,
  denominator: number
): ExactRational | null {
  if (
    !Number.isSafeInteger(numerator) ||
    !Number.isSafeInteger(denominator) ||
    denominator === 0
  ) {
    return null;
  }
  if (denominator < 0) {
    numerator = -numerator;
    denominator = -denominator;
  }
  const divisor = greatestCommonDivisor(numerator, denominator);
  return {
    numerator: numerator / divisor,
    denominator: denominator / divisor,
  };
}

export function rationalToNumber(value: ExactRational): number {
  return value.numerator / value.denominator;
}

export function rationalFromNumber(value: number): ExactRational | null {
  if (!Number.isFinite(value)) {
    return null;
  }
  if (value === 0) {
    return {numerator: 0, denominator: 1};
  }
  if (Number.isInteger(value)) {
    return rational(value, 1);
  }
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(
    value.toString()
  );
  if (!match) {
    return null;
  }
  const fraction = match[3] ?? '';
  const exponent = Number(match[4] ?? 0) - fraction.length;
  let numerator = BigInt(`${match[1]}${match[2]}${fraction}`);
  let denominator = 1n;
  if (exponent >= 0) {
    numerator *= 10n ** BigInt(exponent);
  } else {
    denominator *= 10n ** BigInt(-exponent);
  }
  let left = numerator < 0n ? -numerator : numerator;
  let right = denominator;
  while (right !== 0n) {
    const remainder = left % right;
    left = right;
    right = remainder;
  }
  const divisor = left === 0n ? 1n : left;
  numerator /= divisor;
  denominator /= divisor;
  const numeratorNumber = Number(numerator);
  const denominatorNumber = Number(denominator);
  if (
    !Number.isSafeInteger(numeratorNumber) ||
    !Number.isSafeInteger(denominatorNumber)
  ) {
    return null;
  }
  return {numerator: numeratorNumber, denominator: denominatorNumber};
}

export function measureRationalValue(
  value: MeasureValue
): ExactRational | null {
  if (value.exact) {
    if (
      !Number.isSafeInteger(value.exact.numerator) ||
      !Number.isSafeInteger(value.exact.denominator) ||
      value.exact.denominator === 0
    ) {
      return null;
    }
    return rational(value.exact.numerator, value.exact.denominator);
  }
  return rationalFromNumber(value.value);
}

export function multiplyRational(
  value: ExactRational,
  factor: ExactRational
): ExactRational | null {
  const numerator = value.numerator * factor.numerator;
  const denominator = value.denominator * factor.denominator;
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator)) {
    return null;
  }
  return rational(numerator, denominator);
}

export function ratiosEqual(
  left: ExactRational,
  right: ExactRational
): boolean {
  return (
    left.numerator === right.numerator && left.denominator === right.denominator
  );
}

export function measureFromRational(
  value: ExactRational,
  unit: UnitId,
  options?: {derived?: true}
): MeasureValue | null {
  const number = rationalToNumber(value);
  if (!Number.isFinite(number)) {
    return null;
  }
  return {
    kind: 'measure',
    value: number,
    unit,
    exact: {numerator: value.numerator, denominator: value.denominator},
    ...(options?.derived ? {derived: true} : null),
  };
}

export function shutterSpeedFromApex(apex: ExactRational): MeasureValue | null {
  const value = 2 ** -rationalToNumber(apex);
  if (!Number.isFinite(value)) {
    return null;
  }
  return {kind: 'measure', value, unit: 's', derived: true};
}

export function apertureFromApex(apex: ExactRational): MeasureValue | null {
  const value = 2 ** (rationalToNumber(apex) / 2);
  if (!Number.isFinite(value)) {
    return null;
  }
  return {kind: 'measure', value, unit: 'f-number', derived: true};
}

export function shutterSpeedToApex(seconds: number): number | null {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }
  return -Math.log2(seconds);
}

export function apertureToApex(fNumber: number): number | null {
  if (!Number.isFinite(fNumber) || fNumber <= 0) {
    return null;
  }
  return 2 * Math.log2(fNumber);
}

export function resolutionFromPixelsPerCentimeter(
  value: ExactRational
): MeasureValue | null {
  const converted = multiplyRational(value, {numerator: 127, denominator: 50});
  if (converted === null) {
    return null;
  }
  return measureFromRational(converted, 'px/in', {derived: true});
}

export function resolutionToPixelsPerCentimeter(
  pixelsPerInch: ExactRational
): ExactRational | null {
  return multiplyRational(pixelsPerInch, {numerator: 50, denominator: 127});
}
