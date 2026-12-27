import type {ExactRational} from './numeric-values.ts';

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

export function log2DoubleFixed(value: number): bigint {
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

export function apexRationalFromTarget(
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
