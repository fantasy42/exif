import type {XmpValueNode} from '../../codecs/xmp/index.ts';
import type {
  CoordinateValue,
  Diagnostic,
  FlashValue,
  Result,
} from '../../core/contracts/model.ts';
import type {ExactRational} from '../../core/values/numeric.ts';
import type {TemporalParse} from '../../core/values/temporal.ts';

import {error, warning} from '../../core/contracts/diagnostics.ts';
import {errorResult, ok} from '../../core/contracts/result.ts';
import {rational, rationalToNumber} from '../../core/values/numeric.ts';
import {parseGpsDate, parseGpsTime} from '../../core/values/temporal.ts';

export function parseIntegerText(text: string): Result<number> {
  const trimmed = text.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) {
    return errorResult('VALUE_INVALID', `"${text}" is not an integer.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    return errorResult('VALUE_INVALID', `"${text}" is outside safe integers.`);
  }
  return ok(value);
}

export function parseRationalText(text: string): Result<ExactRational> {
  const trimmed = text.trim();
  const fraction = /^([+-]?\d+)\s*\/\s*([+-]?\d+)$/.exec(trimmed);
  if (fraction) {
    const numerator = Number(fraction[1]);
    const denominator = Number(fraction[2]);
    if (
      !Number.isSafeInteger(numerator) ||
      !Number.isSafeInteger(denominator)
    ) {
      return errorResult(
        'VALUE_INVALID',
        `Rational "${text}" is outside safe integers.`
      );
    }
    const reduced = rational(numerator, denominator);
    if (reduced === null) {
      return errorResult(
        'VALUE_INVALID',
        `Rational "${text}" has zero denominator.`
      );
    }
    return ok(reduced);
  }
  const decimal = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(trimmed);
  if (!decimal) {
    return errorResult(
      'VALUE_INVALID',
      `"${text}" is not a rational or decimal number.`
    );
  }
  const fractionText = decimal[3] ?? '';
  const exponent = Number(decimal[4] ?? 0) - fractionText.length;
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 400) {
    return errorResult('VALUE_INVALID', `"${text}" has an unusable exponent.`);
  }
  let numerator = BigInt(`${decimal[1]}${decimal[2]}${fractionText}`);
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
    return errorResult(
      'VALUE_INVALID',
      `"${text}" has no safe-integer rational representation.`
    );
  }
  return ok({numerator: numeratorNumber, denominator: denominatorNumber});
}

export function divideRational(
  value: ExactRational,
  denominator: number
): ExactRational | null {
  return rational(value.numerator, value.denominator * denominator);
}

export function decodeXmpCoordinate(
  text: string,
  axis: 'latitude' | 'longitude'
): {value: CoordinateValue | null; diagnostics: Array<Diagnostic>} {
  const match =
    /^([+-]?)(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)(?:,(\d+(?:\.\d+)?))?([NSEW])$/i.exec(
      text.trim()
    );
  if (!match) {
    return {
      value: null,
      diagnostics: [
        error(
          'COORDINATE_INVALID',
          'XMP GPS coordinate does not match degrees,minutes[,seconds] with a hemisphere suffix.'
        ),
      ],
    };
  }
  const degrees = Number(match[2]);
  const minutes = Number(match[3]);
  const seconds = match[4] === undefined ? 0 : Number(match[4]);
  const hemisphere = match[5]!.toUpperCase();
  const expectedPositive = axis === 'latitude' ? 'N' : 'E';
  const expectedNegative = axis === 'latitude' ? 'S' : 'W';
  if (hemisphere !== expectedPositive && hemisphere !== expectedNegative) {
    return {
      value: null,
      diagnostics: [
        error(
          'COORDINATE_REFERENCE_INVALID',
          `XMP coordinate hemisphere must be ${expectedPositive} or ${expectedNegative} for ${axis}.`
        ),
      ],
    };
  }
  if (
    !Number.isFinite(degrees) ||
    !Number.isFinite(minutes) ||
    !Number.isFinite(seconds) ||
    degrees < 0 ||
    minutes < 0 ||
    minutes >= 60 ||
    seconds < 0 ||
    seconds >= 60
  ) {
    return {
      value: null,
      diagnostics: [
        error(
          'COORDINATE_INVALID',
          'XMP coordinate components are outside their ranges.'
        ),
      ],
    };
  }
  const absolute = degrees + minutes / 60 + seconds / 3600;
  const limit = axis === 'latitude' ? 90 : 180;
  if (absolute > limit) {
    return {
      value: null,
      diagnostics: [
        error(
          'COORDINATE_OUT_OF_RANGE',
          `Coordinate is outside [-${limit}, ${limit}].`
        ),
      ],
    };
  }
  const sign =
    (match[1] === '-' && hemisphere === expectedPositive) ||
    (match[1] !== '-' && hemisphere === expectedNegative) ||
    (match[1] === '-' && hemisphere === expectedNegative)
      ? -1
      : 1;
  return {
    value: {
      kind: 'coordinate',
      axis,
      degrees: hemisphere === expectedNegative ? -absolute : sign * absolute,
    },
    diagnostics: [],
  };
}

export function parseIptcDateText(text: string): Result<{
  year: number;
  month: number;
  day: number;
}> {
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(text);
  if (!match) {
    return errorResult(
      'TEMPORAL_INVALID',
      'IPTC DateCreated does not match CCYYMMDD.'
    );
  }
  const formatted = `${match[1]}:${match[2]}:${match[3]}`;
  const parsed = parseGpsDate(formatted);
  if (parsed.value === null) {
    return errorResult(
      'TEMPORAL_INVALID',
      'IPTC DateCreated has an impossible calendar value.'
    );
  }
  return ok({
    year: parsed.value.year!,
    month: parsed.value.month!,
    day: parsed.value.day!,
  });
}

export function parseIptcTimeText(text: string): Result<{
  hour: number;
  minute: number;
  second: number;
  offset: number | null;
}> {
  const match = /^(\d{2})(\d{2})(\d{2})(Z|[+-]\d{2}:?\d{2})?$/.exec(text);
  if (!match) {
    return errorResult(
      'TEMPORAL_INVALID',
      'IPTC TimeCreated does not match HHMMSS or HHMMSS±HHMM.'
    );
  }
  const formatted = `${match[1]}:${match[2]}:${match[3]}`;
  const parsed = parseGpsTime(formatted);
  if (parsed.value === null) {
    return errorResult(
      'TEMPORAL_INVALID',
      'IPTC TimeCreated has an impossible time value.'
    );
  }
  const zone = match[4];
  let offset: number | null = null;
  if (zone !== undefined) {
    if (zone === 'Z') {
      offset = 0;
    } else {
      const offsetMatch = /^([+-])(\d{2}):?(\d{2})$/.exec(zone);
      if (!offsetMatch) {
        return errorResult('TEMPORAL_INVALID', 'IPTC time offset is invalid.');
      }
      const hours = Number(offsetMatch[2]);
      const minutes = Number(offsetMatch[3]);
      if (hours > 23 || minutes > 59) {
        return errorResult(
          'TEMPORAL_INVALID',
          'IPTC time offset is outside ±23:59.'
        );
      }
      offset = (offsetMatch[1] === '-' ? -1 : 1) * (hours * 60 + minutes);
    }
  }
  return ok({
    hour: parsed.value.hour!,
    minute: parsed.value.minute!,
    second: parsed.value.second!,
    offset,
  });
}

export function parseIptcTemporal(
  dateText: string | null,
  timeText: string | null
): TemporalParse {
  if (dateText === null && timeText === null) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [error('TEMPORAL_INVALID', 'IPTC date has no atoms.')],
    };
  }
  if (dateText === null) {
    return {
      value: null,
      state: 'incomplete',
      diagnostics: [
        warning(
          'TEMPORAL_COMPANION_MISSING',
          'IPTC TimeCreated has no DateCreated companion.'
        ),
      ],
    };
  }
  const date = parseIptcDateText(dateText);
  if (!date.ok) {
    return {value: null, state: 'invalid', diagnostics: [date.error]};
  }
  if (timeText === null) {
    return {
      value: {
        kind: 'temporal',
        includesDate: true,
        includesTime: false,
        year: date.value.year,
        month: date.value.month,
        day: date.value.day,
        zone: 'floating',
        utcOffsetMinutes: null,
        precision: 'day',
      },
      state: 'known',
      diagnostics: [],
    };
  }
  const time = parseIptcTimeText(timeText);
  if (!time.ok) {
    return {value: null, state: 'invalid', diagnostics: [time.error]};
  }
  return {
    value: {
      kind: 'temporal',
      includesDate: true,
      includesTime: true,
      year: date.value.year,
      month: date.value.month,
      day: date.value.day,
      hour: time.value.hour,
      minute: time.value.minute,
      second: time.value.second,
      zone: time.value.offset === null ? 'floating' : 'stated',
      utcOffsetMinutes: time.value.offset,
      precision: 'second',
    },
    state: 'known',
    diagnostics: [],
  };
}

export function decodeComText(bytes: Uint8Array): Result<string> {
  let end = bytes.byteLength;
  while (end > 0 && bytes[end - 1] === 0) {
    end -= 1;
  }
  let text = '';
  for (let index = 0; index < end; index += 1) {
    const byte = bytes[index]!;
    if (byte > 0x7f || byte === 0) {
      return errorResult(
        'TEXT_ENCODING_INVALID',
        'JPEG COM has no declared character encoding and contains non-ASCII or embedded NUL bytes.'
      );
    }
    text += String.fromCharCode(byte);
  }
  return ok(text);
}

export function parseOffsetTextForXmp(text: string): number | null {
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(text.trim());
  if (!match) {
    return null;
  }
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  if (hours > 23 || minutes > 59) {
    return null;
  }
  return (match[1] === '-' ? -1 : 1) * (hours * 60 + minutes);
}

export function decodeXmpFlashNode(node: XmpValueNode): {
  value: FlashValue | null;
  diagnostics: Array<Diagnostic>;
} {
  if (node.kind !== 'struct') {
    return {
      value: null,
      diagnostics: [
        error(
          'FLASH_INVALID',
          'XMP exif:Flash is expected to be an RDF struct.'
        ),
      ],
    };
  }
  const findChild = (localName: string): XmpValueNode | undefined =>
    node.children?.find(
      (child) =>
        child.name.namespaceUri === node.name.namespaceUri &&
        child.name.localName === localName
    );
  const childText = (localName: string): string | undefined => {
    const child = findChild(localName);
    return child?.text;
  };
  const fired = parseBooleanText(childText('Fired'));
  const redEye = parseBooleanText(childText('RedEyeMode'));
  if (!fired.ok) {
    return {
      value: null,
      diagnostics: [error('FLASH_INVALID', fired.message)],
    };
  }
  if (!redEye.ok) {
    return {
      value: null,
      diagnostics: [error('FLASH_INVALID', redEye.message)],
    };
  }
  let mode: FlashValue['mode'] = null;
  const modeText = childText('Mode');
  if (modeText !== undefined) {
    const modeValue = parseIntegerText(modeText);
    if (!modeValue.ok) {
      return {value: null, diagnostics: [modeValue.error]};
    }
    if (modeValue.value === 0) {
      mode = 'unknown';
    } else if (modeValue.value === 1) {
      mode = 'on';
    } else if (modeValue.value === 2) {
      mode = 'off';
    } else if (modeValue.value === 3) {
      mode = 'auto';
    } else {
      return {
        value: null,
        diagnostics: [
          error('FLASH_INVALID', 'XMP Flash mode is outside 0..3.'),
        ],
      };
    }
  }
  let returnDetected: boolean | null = null;
  const returnText = childText('Return');
  if (returnText !== undefined) {
    const returnValue = parseIntegerText(returnText);
    if (!returnValue.ok) {
      return {value: null, diagnostics: [returnValue.error]};
    }
    if (returnValue.value === 1 || returnValue.value > 3) {
      return {
        value: null,
        diagnostics: [
          error('FLASH_INVALID', 'XMP Flash return is outside 0, 2, 3.'),
        ],
      };
    }
    returnDetected =
      returnValue.value === 2 ? false : returnValue.value === 3 ? true : null;
  }
  return {
    value: {
      kind: 'flash',
      fired: fired.value,
      mode,
      redEye: redEye.value,
      returnDetected,
    },
    diagnostics: [],
  };
}

function parseBooleanText(
  text: string | undefined
): {ok: true; value: boolean | null} | {ok: false; message: string} {
  if (text === undefined) {
    return {ok: true, value: null};
  }
  const normalized = text.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') {
    return {ok: true, value: true};
  }
  if (normalized === 'false' || normalized === '0') {
    return {ok: true, value: false};
  }
  return {
    ok: false,
    message: `XMP Flash boolean "${text}" is not recognised.`,
  };
}

export function rationalMeasureNumber(value: ExactRational): number | null {
  const number = rationalToNumber(value);
  return Number.isFinite(number) ? number : null;
}
