import {error, warning} from './diagnostics.ts';
import {ok} from './result.ts';
import type {
  CodeValue,
  CoordinateValue,
  Diagnostic,
  FlashValue,
  MeasureValue,
  Result,
  TemporalValue,
  TextValue,
  UnitId,
} from './model.ts';

export interface ExactRational {
  numerator: number;
  denominator: number;
}

function gcd(a: number, b: number): number {
  let x = a < 0 ? -a : a;
  let y = b < 0 ? -b : b;
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0 ? 1 : x;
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
  const divisor = gcd(numerator, denominator);
  return {
    numerator: numerator / divisor,
    denominator: denominator / divisor,
  };
}

export function rationalToNumber(value: ExactRational): number {
  return value.numerator / value.denominator;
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
  return measureFromRational(converted, 'px/in');
}

export function resolutionToPixelsPerCentimeter(
  pixelsPerInch: ExactRational
): ExactRational | null {
  return multiplyRational(pixelsPerInch, {numerator: 50, denominator: 127});
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function validateDateParts(year: number, month: number, day: number): boolean {
  return (
    Number.isInteger(year) &&
    year >= 0 &&
    year <= 9999 &&
    Number.isInteger(month) &&
    month >= 1 &&
    month <= 12 &&
    Number.isInteger(day) &&
    day >= 1 &&
    day <= daysInMonth(year, month)
  );
}

function validateTimeParts(
  hour: number,
  minute: number,
  second: number
): boolean {
  return (
    Number.isInteger(hour) &&
    hour >= 0 &&
    hour <= 23 &&
    Number.isInteger(minute) &&
    minute >= 0 &&
    minute <= 59 &&
    Number.isInteger(second) &&
    second >= 0 &&
    second <= 59
  );
}

export interface TemporalParse {
  value: TemporalValue | null;
  state: 'known' | 'incomplete' | 'invalid';
  diagnostics: Array<Diagnostic>;
}

export interface TemporalCompanions {
  subsecond?: string | null;
  offset?: string | null;
}

function parseOffsetText(text: string): number | null {
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(text);
  if (!match) {
    return null;
  }
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  if (hours > 23 || minutes > 59) {
    return null;
  }
  const total = hours * 60 + minutes;
  return match[1] === '-' ? -total : total;
}

function withCompanions(
  base: TemporalParse,
  companions?: TemporalCompanions
): TemporalParse {
  if (base.value === null) {
    return base;
  }
  const value: TemporalValue = {...base.value};
  const diagnostics = [...base.diagnostics];
  let state = base.state;
  if (companions?.subsecond !== undefined && companions.subsecond !== null) {
    if (companions.subsecond === '') {
      // Empty EXIF companion values carry no subsecond.
    } else if (!/^\d+$/.test(companions.subsecond)) {
      state = 'incomplete';
      diagnostics.push(
        warning(
          'EXIF_SUBSECOND_INVALID',
          'Subsecond companion is not a sequence of decimal digits.'
        )
      );
    } else if (value.includesTime) {
      value.fractionalSecond = companions.subsecond;
      value.precision = 'subsecond';
    } else {
      state = 'incomplete';
      diagnostics.push(
        warning(
          'EXIF_SUBSECOND_WITHOUT_TIME',
          'Subsecond companion exists without a time component.'
        )
      );
    }
  }
  if (companions?.offset !== undefined && companions.offset !== null) {
    if (companions.offset === '') {
      // An explicitly empty offset is absent, which is a floating time.
    } else {
      const offset = parseOffsetText(companions.offset);
      if (offset === null) {
        state = 'incomplete';
        value.zone = 'unknown';
        value.utcOffsetMinutes = null;
        diagnostics.push(
          warning(
            'EXIF_OFFSET_INVALID',
            'Offset companion is not in ±HH:MM form.'
          )
        );
      } else {
        value.zone = 'stated';
        value.utcOffsetMinutes = offset;
      }
    }
  }
  return {value, state, diagnostics};
}

export function parseExifDateTime(
  input: string,
  companions?: TemporalCompanions
): TemporalParse {
  const text = input.replace(/\0+$/u, '').trim();
  const match =
    /^(\d{4}):(\d{2}):(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2}))?$/.exec(text);
  if (!match) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [
        error(
          'EXIF_DATE_INVALID',
          'EXIF date does not match YYYY:MM:DD or YYYY:MM:DD HH:MM:SS.'
        ),
      ],
    };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!validateDateParts(year, month, day)) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [
        error(
          'EXIF_DATE_INVALID',
          'EXIF date has an impossible calendar value.'
        ),
      ],
    };
  }
  const includesTime = match[4] !== undefined;
  let hour = 0;
  let minute = 0;
  let second = 0;
  if (includesTime) {
    hour = Number(match[4]);
    minute = Number(match[5]);
    second = Number(match[6]);
    if (!validateTimeParts(hour, minute, second)) {
      return {
        value: null,
        state: 'invalid',
        diagnostics: [
          error('EXIF_DATE_INVALID', 'EXIF time has an impossible value.'),
        ],
      };
    }
  }
  const value: TemporalValue = includesTime
    ? {
        kind: 'temporal',
        includesDate: true,
        includesTime: true,
        year,
        month,
        day,
        hour,
        minute,
        second,
        zone: 'floating',
        utcOffsetMinutes: null,
        precision: 'second',
      }
    : {
        kind: 'temporal',
        includesDate: true,
        includesTime: false,
        year,
        month,
        day,
        zone: 'floating',
        utcOffsetMinutes: null,
        precision: 'day',
      };
  return withCompanions({value, state: 'known', diagnostics: []}, companions);
}

export function parseGpsDate(input: string): TemporalParse {
  const text = input.replace(/\0+$/u, '').trim();
  const match = /^(\d{4}):(\d{2}):(\d{2})$/.exec(text);
  if (!match) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [
        error('GPS_DATE_INVALID', 'GPS date does not match YYYY:MM:DD.'),
      ],
    };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!validateDateParts(year, month, day)) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [
        error('GPS_DATE_INVALID', 'GPS date has an impossible calendar value.'),
      ],
    };
  }
  return {
    value: {
      kind: 'temporal',
      includesDate: true,
      includesTime: false,
      year,
      month,
      day,
      zone: 'defined-utc',
      utcOffsetMinutes: 0,
      precision: 'day',
    },
    state: 'known',
    diagnostics: [],
  };
}

export function parseGpsTime(input: string): TemporalParse {
  const text = input.replace(/\0+$/u, '').trim();
  const match = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(text);
  if (!match) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [
        error(
          'GPS_TIME_INVALID',
          'GPS time does not match HH:MM:SS(.fraction).'
        ),
      ],
    };
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3]);
  if (!validateTimeParts(hour, minute, second)) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [
        error('GPS_TIME_INVALID', 'GPS time has an impossible value.'),
      ],
    };
  }
  const fractionalSecond = match[4];
  return {
    value: {
      kind: 'temporal',
      includesDate: false,
      includesTime: true,
      hour,
      minute,
      second,
      ...(fractionalSecond ? {fractionalSecond} : null),
      zone: 'defined-utc',
      utcOffsetMinutes: 0,
      precision: fractionalSecond ? 'subsecond' : 'second',
    },
    state: 'known',
    diagnostics: [],
  };
}

export interface IsoTemporalOptions {
  defaultZone?: 'floating' | 'defined-utc';
  defaultUtcOffsetMinutes?: number;
}

export function parseIsoTemporal(
  input: string,
  options?: IsoTemporalOptions
): TemporalParse {
  const text = input.trim();
  const match =
    /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:\d{2})?)?)?)?$/.exec(
      text
    );
  if (!match) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [
        error(
          'TEMPORAL_INVALID',
          'Date/time is not an ISO 8601 date or date-time supported by v1.'
        ),
      ],
    };
  }
  const year = Number(match[1]);
  const month = match[2] === undefined ? undefined : Number(match[2]);
  const day = match[3] === undefined ? undefined : Number(match[3]);
  if (month !== undefined && day !== undefined) {
    if (!validateDateParts(year, month, day)) {
      return {
        value: null,
        state: 'invalid',
        diagnostics: [
          error('TEMPORAL_INVALID', 'Date has an impossible calendar value.'),
        ],
      };
    }
  } else if (month !== undefined && (month < 1 || month > 12)) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [
        error('TEMPORAL_INVALID', 'Month must be between 01 and 12.'),
      ],
    };
  }
  const includesTime = match[4] !== undefined;
  if (includesTime) {
    if (
      !validateTimeParts(
        Number(match[4]),
        Number(match[5]),
        match[6] === undefined ? 0 : Number(match[6])
      )
    ) {
      return {
        value: null,
        state: 'invalid',
        diagnostics: [
          error('TEMPORAL_INVALID', 'Time has an impossible value.'),
        ],
      };
    }
  }
  const zoneText = match[8];
  let zone: TemporalValue['zone'] = options?.defaultZone ?? 'floating';
  let utcOffsetMinutes: number | null =
    zone === 'defined-utc' ? (options?.defaultUtcOffsetMinutes ?? 0) : null;
  if (zoneText !== undefined) {
    if (zoneText === 'Z') {
      zone = 'stated';
      utcOffsetMinutes = 0;
    } else {
      const offset = parseOffsetText(zoneText);
      if (offset === null) {
        return {
          value: null,
          state: 'invalid',
          diagnostics: [
            error('TEMPORAL_INVALID', 'Time zone offset is invalid.'),
          ],
        };
      }
      zone = 'stated';
      utcOffsetMinutes = offset;
    }
  }
  const fractionalSecond = match[7];
  let precision: TemporalValue['precision'] = 'year';
  if (includesTime) {
    if (fractionalSecond !== undefined) {
      precision = 'subsecond';
    } else if (match[6] !== undefined) {
      precision = 'second';
    } else {
      precision = 'minute';
    }
  } else if (day !== undefined) {
    precision = 'day';
  } else if (month !== undefined) {
    precision = 'month';
  }
  const value: TemporalValue = {
    kind: 'temporal',
    includesDate: true,
    includesTime,
    year,
    ...(month === undefined ? null : {month}),
    ...(day === undefined ? null : {day}),
    ...(includesTime
      ? {
          hour: Number(match[4]),
          minute: Number(match[5]),
          ...(match[6] === undefined ? null : {second: Number(match[6])}),
        }
      : null),
    ...(fractionalSecond === undefined ? null : {fractionalSecond}),
    zone,
    utcOffsetMinutes,
    precision,
  };
  return {value, state: 'known', diagnostics: []};
}

function pad(value: number, width: number): string {
  return value.toString().padStart(width, '0');
}

export function formatExifDateTime(value: TemporalValue): string | null {
  if (
    !value.includesDate ||
    value.year === undefined ||
    value.month === undefined ||
    value.day === undefined
  ) {
    return null;
  }
  let result = `${pad(value.year, 4)}:${pad(value.month, 2)}:${pad(value.day, 2)}`;
  if (value.includesTime) {
    if (
      value.hour === undefined ||
      value.minute === undefined ||
      value.second === undefined
    ) {
      return null;
    }
    result += ` ${pad(value.hour, 2)}:${pad(value.minute, 2)}:${pad(value.second, 2)}`;
  }
  return result;
}

export function formatExifOffset(minutes: number): string | null {
  if (!Number.isInteger(minutes) || Math.abs(minutes) > 23 * 60 + 59) {
    return null;
  }
  const sign = minutes < 0 ? '-' : '+';
  const absolute = Math.abs(minutes);
  return `${sign}${pad(Math.floor(absolute / 60), 2)}:${pad(absolute % 60, 2)}`;
}

export function formatGpsDate(value: TemporalValue): string | null {
  if (
    !value.includesDate ||
    value.year === undefined ||
    value.month === undefined ||
    value.day === undefined
  ) {
    return null;
  }
  return `${pad(value.year, 4)}:${pad(value.month, 2)}:${pad(value.day, 2)}`;
}

export function formatGpsTime(value: TemporalValue): string | null {
  if (
    !value.includesTime ||
    value.hour === undefined ||
    value.minute === undefined ||
    value.second === undefined
  ) {
    return null;
  }
  return `${pad(value.hour, 2)}:${pad(value.minute, 2)}:${pad(value.second, 2)}${
    value.fractionalSecond ? `.${value.fractionalSecond}` : ''
  }`;
}

function isoOffset(minutes: number): string {
  if (minutes === 0) {
    return 'Z';
  }
  return formatExifOffset(minutes)!;
}

export function formatIsoTemporal(value: TemporalValue): string | null {
  if (!value.includesDate || value.year === undefined) {
    return null;
  }
  let result = pad(value.year, 4);
  if (value.month !== undefined) {
    result += `-${pad(value.month, 2)}`;
    if (value.day !== undefined) {
      result += `-${pad(value.day, 2)}`;
      if (value.includesTime) {
        if (value.hour === undefined || value.minute === undefined) {
          return null;
        }
        result += `T${pad(value.hour, 2)}:${pad(value.minute, 2)}`;
        if (value.second !== undefined) {
          result += `:${pad(value.second, 2)}`;
        }
        if (value.fractionalSecond !== undefined) {
          result += `.${value.fractionalSecond}`;
        }
        if (value.zone === 'stated' && value.utcOffsetMinutes !== null) {
          result += isoOffset(value.utcOffsetMinutes);
        }
      }
    }
  }
  return result;
}

export function temporalValuesEqual(
  left: TemporalValue,
  right: TemporalValue
): boolean {
  return (
    left.includesDate === right.includesDate &&
    left.includesTime === right.includesTime &&
    left.year === right.year &&
    left.month === right.month &&
    left.day === right.day &&
    left.hour === right.hour &&
    left.minute === right.minute &&
    left.second === right.second &&
    left.fractionalSecond === right.fractionalSecond &&
    left.zone === right.zone &&
    left.utcOffsetMinutes === right.utcOffsetMinutes &&
    left.precision === right.precision
  );
}

export function trimTrailingNuls(bytes: Uint8Array): Uint8Array {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) {
    end -= 1;
  }
  return bytes.subarray(0, end);
}

export function decodeAscii(bytes: Uint8Array): Result<string> {
  const body = trimTrailingNuls(bytes);
  for (let index = 0; index < body.length; index += 1) {
    if (body[index]! > 0x7f || body[index] === 0) {
      return {
        ok: false,
        error: error(
          'TEXT_ENCODING_INVALID',
          'ASCII text contains a non-ASCII or embedded NUL byte.'
        ),
      };
    }
  }
  let text = '';
  for (const byte of body) {
    text += String.fromCharCode(byte);
  }
  return ok(text);
}

export function encodeExifAscii(text: string): Result<Uint8Array> {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code > 0x7f || code === 0) {
      return {
        ok: false,
        error: error(
          'VALUE_NOT_REPRESENTABLE',
          'EXIF ASCII text must contain only non-NUL ASCII characters.'
        ),
      };
    }
  }
  const bytes = new Uint8Array(text.length + 1);
  for (let index = 0; index < text.length; index += 1) {
    bytes[index] = text.charCodeAt(index);
  }
  return ok(bytes);
}

export function decodeLatin1(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) {
    text += String.fromCharCode(byte);
  }
  return text;
}

export function decodeUtf8(bytes: Uint8Array): Result<string> {
  try {
    return ok(
      new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes)
    );
  } catch {
    return {
      ok: false,
      error: error(
        'TEXT_ENCODING_INVALID',
        'Byte sequence is not valid UTF-8.'
      ),
    };
  }
}

export function decodeUtf16(
  bytes: Uint8Array,
  littleEndian: boolean
): Result<string> {
  try {
    return ok(
      new TextDecoder(littleEndian ? 'utf-16le' : 'utf-16be', {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes)
    );
  } catch {
    return {
      ok: false,
      error: error(
        'TEXT_ENCODING_INVALID',
        `Byte sequence is not valid UTF-16${littleEndian ? 'LE' : 'BE'}.`
      ),
    };
  }
}

export function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function encodeUtf16(text: string, littleEndian: boolean): Uint8Array {
  const output = new Uint8Array(text.length * 2);
  const view = new DataView(output.buffer);
  for (let index = 0; index < text.length; index += 1) {
    view.setUint16(index * 2, text.charCodeAt(index), littleEndian);
  }
  return output;
}

const PDF_DOC_SPECIAL = new Map<number, number>([
  [0x18, 0x02_d8],
  [0x19, 0x02_c7],
  [0x1a, 0x02_c6],
  [0x1b, 0x02_d9],
  [0x1c, 0x02_dd],
  [0x1d, 0x02_db],
  [0x1e, 0x02_da],
  [0x1f, 0x02_dc],
  [0x80, 0x20_22],
  [0x81, 0x20_20],
  [0x82, 0x20_21],
  [0x83, 0x20_26],
  [0x84, 0x20_14],
  [0x85, 0x20_13],
  [0x86, 0x01_92],
  [0x87, 0x20_44],
  [0x88, 0x20_39],
  [0x89, 0x20_3a],
  [0x8a, 0x22_12],
  [0x8b, 0x20_30],
  [0x8c, 0x20_1e],
  [0x8d, 0x20_1c],
  [0x8e, 0x20_1d],
  [0x8f, 0x20_18],
  [0x90, 0x20_19],
  [0x91, 0x20_1a],
  [0x92, 0x21_22],
  [0x93, 0xfb_01],
  [0x94, 0xfb_02],
  [0x95, 0x01_41],
  [0x96, 0x01_52],
  [0x97, 0x01_60],
  [0x98, 0x01_78],
  [0x99, 0x01_7d],
  [0x9a, 0x01_31],
  [0x9b, 0x01_42],
  [0x9c, 0x01_53],
  [0x9d, 0x01_61],
  [0x9e, 0x01_7e],
  [0xa0, 0x20_ac],
]);

export function decodePdfDocEncoding(bytes: Uint8Array): Result<string> {
  let text = '';
  for (const byte of bytes) {
    if (byte === 0x7f || byte === 0x9f || (byte >= 0x18 && byte <= 0x1f)) {
      if (byte === 0x7f || byte === 0x9f) {
        return {
          ok: false,
          error: error(
            'TEXT_ENCODING_INVALID',
            'PDFDocEncoding has no mapping for 0x7F or 0x9F.'
          ),
        };
      }
    }
    const mapped = PDF_DOC_SPECIAL.get(byte);
    if (mapped !== undefined) {
      text += String.fromCodePoint(mapped);
    } else if (byte >= 0xa1) {
      text += String.fromCodePoint(byte);
    } else {
      text += String.fromCodePoint(byte);
    }
  }
  return ok(text);
}

const PDF_DOC_ENCODE = new Map<number, number>();
for (const [byte, codePoint] of PDF_DOC_SPECIAL) {
  PDF_DOC_ENCODE.set(codePoint, byte);
}
for (let byte = 0x20; byte <= 0x7e; byte += 1) {
  PDF_DOC_ENCODE.set(byte, byte);
}
for (let byte = 0xa1; byte <= 0xff; byte += 1) {
  PDF_DOC_ENCODE.set(byte, byte);
}

export function encodePdfDocEncoding(text: string): Result<Uint8Array> {
  const bytes: Array<number> = [];
  for (const character of text) {
    const codePoint = character.codePointAt(0)!;
    const byte = PDF_DOC_ENCODE.get(codePoint);
    if (byte === undefined) {
      return {
        ok: false,
        error: error(
          'VALUE_NOT_REPRESENTABLE',
          `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')} has no PDFDocEncoding byte.`
        ),
      };
    }
    bytes.push(byte);
  }
  return ok(Uint8Array.from(bytes));
}

export function decodeExifUserComment(
  bytes: Uint8Array,
  byteOrder: 'little' | 'big' = 'big'
): Result<TextValue> {
  if (bytes.length < 8) {
    return {
      ok: false,
      error: error(
        'TEXT_ENCODING_INVALID',
        'EXIF UserComment is shorter than its 8-byte character-code prefix.'
      ),
    };
  }
  const prefix = Array.from(bytes.subarray(0, 8));
  const body = bytes.subarray(8);
  const asciiPrefix = [0x41, 0x53, 0x43, 0x49, 0x49, 0x00, 0x00, 0x00];
  const unicodePrefix = [0x55, 0x4e, 0x49, 0x43, 0x4f, 0x44, 0x45, 0x00];
  const jisPrefix = [0x4a, 0x49, 0x53, 0x00, 0x00, 0x00, 0x00, 0x00];
  if (prefix.every((byte, index) => byte === asciiPrefix[index])) {
    const decoded = decodeAscii(body);
    return decoded.ok
      ? ok({kind: 'text', text: decoded.value})
      : {ok: false, error: decoded.error};
  }
  if (prefix.every((byte, index) => byte === unicodePrefix[index])) {
    let utf16Bytes = body;
    let little = byteOrder === 'little';
    if (body[0] === 0xfe && body[1] === 0xff) {
      little = false;
      utf16Bytes = body.subarray(2);
    } else if (body[0] === 0xff && body[1] === 0xfe) {
      little = true;
      utf16Bytes = body.subarray(2);
    }
    const decoded = decodeUtf16(utf16Bytes, little);
    return decoded.ok
      ? ok({kind: 'text', text: decoded.value})
      : {ok: false, error: decoded.error};
  }
  if (prefix.every((byte, index) => byte === jisPrefix[index])) {
    return {
      ok: false,
      error: error(
        'TEXT_ENCODING_INVALID',
        'EXIF UserComment JIS encoding is not decoded by the shared value codec yet.'
      ),
    };
  }
  return {
    ok: false,
    error: error(
      'TEXT_ENCODING_INVALID',
      'EXIF UserComment uses an unsupported character-code prefix.'
    ),
  };
}

export function encodeExifUserComment(
  input: string | TextValue,
  byteOrder: 'little' | 'big' = 'big'
): Result<Uint8Array> {
  const text = typeof input === 'string' ? input : input.text;
  let ascii = true;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0) {
      return {
        ok: false,
        error: error(
          'VALUE_NOT_REPRESENTABLE',
          'EXIF UserComment text cannot contain a NUL character.'
        ),
      };
    }
    if (code > 0x7f) {
      ascii = false;
    }
  }
  if (ascii) {
    const body = new TextEncoder().encode(text);
    const output = new Uint8Array(8 + body.byteLength);
    output.set([0x41, 0x53, 0x43, 0x49, 0x49, 0, 0, 0], 0);
    output.set(body, 8);
    return ok(output);
  }
  const body = encodeUtf16(text, byteOrder === 'little');
  const output = new Uint8Array(8 + body.byteLength);
  output.set([0x55, 0x4e, 0x49, 0x43, 0x4f, 0x44, 0x45, 0], 0);
  output.set(body, 8);
  return ok(output);
}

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
  const [d, m, s] = degrees;
  const dValue = rationalToNumber(d);
  const mValue = rationalToNumber(m);
  const sValue = rationalToNumber(s);
  if (
    !Number.isFinite(dValue) ||
    !Number.isFinite(mValue) ||
    !Number.isFinite(sValue) ||
    dValue < 0 ||
    mValue < 0 ||
    mValue >= 60 ||
    sValue < 0 ||
    sValue >= 60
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
  const absolute = dValue + mValue / 60 + sValue / 3600;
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

interface CodeSchemeDefinition {
  labels: Readonly<Record<string, string>>;
  xmp: Readonly<Record<string, string>>;
  aliases?: Readonly<Record<string, string>>;
}

export const CODE_SCHEMES: Readonly<Record<string, CodeSchemeDefinition>> = {
  'exif.orientation': {
    labels: {
      '1': 'Horizontal (normal)',
      '2': 'Mirror horizontal',
      '3': 'Rotate 180',
      '4': 'Mirror vertical',
      '5': 'Mirror horizontal and rotate 270 CW',
      '6': 'Rotate 90 CW',
      '7': 'Mirror horizontal and rotate 90 CW',
      '8': 'Rotate 270 CW',
    },
    xmp: {
      'Horizontal (normal)': '1',
      'Mirror horizontal': '2',
      'Rotate 180': '3',
      'Mirror vertical': '4',
      'Mirror horizontal and rotate 270 CW': '5',
      'Rotate 90 CW': '6',
      'Mirror horizontal and rotate 90 CW': '7',
      'Rotate 270 CW': '8',
    },
  },
  'exif.whiteBalance': {
    labels: {'0': 'Auto', '1': 'Manual'},
    xmp: {Auto: '0', Manual: '1'},
  },
  'exif.meteringMode': {
    labels: {
      '0': 'Unknown',
      '1': 'Average',
      '2': 'Center-weighted average',
      '3': 'Spot',
      '4': 'Multi-spot',
      '5': 'Pattern',
      '6': 'Partial',
      '255': 'Other',
    },
    xmp: {
      Unknown: '0',
      Average: '1',
      CenterWeightedAverage: '2',
      'Center-weighted average': '2',
      CenterWeightedAverageLegacy: '2',
      Spot: '3',
      MultiSpot: '4',
      'Multi-spot': '4',
      Pattern: '5',
      Partial: '6',
      Other: '255',
    },
  },
  'exif.exposureMode': {
    labels: {'0': 'Auto', '1': 'Manual', '2': 'Auto bracket'},
    xmp: {Auto: '0', Manual: '1', 'Auto bracket': '2'},
  },
  'exif.contrast': {
    labels: {'0': 'Normal', '1': 'Soft', '2': 'Hard'},
    xmp: {Normal: '0', Soft: '1', Hard: '2', Low: '1', High: '2'},
  },
  'exif.saturation': {
    labels: {'0': 'Normal', '1': 'Low', '2': 'High'},
    xmp: {Normal: '0', Low: '1', High: '2'},
  },
  'exif.sharpness': {
    labels: {'0': 'Normal', '1': 'Soft', '2': 'Hard'},
    xmp: {Normal: '0', Soft: '1', Hard: '2', Low: '1', High: '2'},
  },
  'exif.sceneType': {
    labels: {'1': 'Directly photographed'},
    xmp: {'Directly photographed': '1'},
  },
  'exif.colorSpace': {
    labels: {'1': 'sRGB', '2': 'Adobe RGB', '65535': 'Uncalibrated'},
    xmp: {sRGB: '1', 'Adobe RGB': '2', Uncalibrated: '65535'},
  },
  'exif.exposureProgram': {
    labels: {
      '0': 'Not defined',
      '1': 'Manual',
      '2': 'Program AE',
      '3': 'Aperture priority',
      '4': 'Shutter priority',
      '5': 'Creative program',
      '6': 'Action program',
      '7': 'Portrait mode',
      '8': 'Landscape mode',
    },
    xmp: {},
  },
  'exif.sensitivityType': {
    labels: {
      '0': 'Unknown',
      '1': 'Standard output sensitivity',
      '2': 'Recommended exposure index',
      '3': 'ISO speed',
      '4': 'Standard output sensitivity and recommended exposure index',
      '5': 'Standard output sensitivity and ISO speed',
      '6': 'Recommended exposure index and ISO speed',
      '7': 'Standard output sensitivity, recommended exposure index and ISO speed',
    },
    xmp: {},
  },
  'exif.sceneCaptureType': {
    labels: {
      '0': 'Standard',
      '1': 'Landscape',
      '2': 'Portrait',
      '3': 'Night scene',
    },
    xmp: {},
  },
};

export function codeFromExifNumber(
  scheme: string,
  code: number
): Result<CodeValue> {
  const definition = CODE_SCHEMES[scheme];
  if (!definition) {
    return {
      ok: false,
      error: error('VALUE_INVALID', `Unknown code scheme "${scheme}".`),
    };
  }
  if (!Number.isSafeInteger(code) || code < 0) {
    return {
      ok: false,
      error: error(
        'VALUE_INVALID',
        'EXIF code must be a non-negative integer.'
      ),
    };
  }
  const text = String(code);
  const label = definition.labels[text];
  return ok({
    kind: 'code',
    scheme,
    code: text,
    ...(label === undefined ? null : {label}),
  });
}

export function codeFromXmpValue(
  scheme: string,
  text: string
): Result<CodeValue> {
  const definition = CODE_SCHEMES[scheme];
  if (!definition) {
    return {
      ok: false,
      error: error('VALUE_INVALID', `Unknown code scheme "${scheme}".`),
    };
  }
  let code = definition.xmp[text];
  if (code === undefined) {
    for (const [alias, mapped] of Object.entries(definition.aliases ?? {})) {
      if (alias === text) {
        code = mapped;
        break;
      }
    }
  }
  if (code === undefined) {
    return {
      ok: false,
      error: error(
        'VALUE_INVALID',
        `"${text}" is not a controlled XMP value for ${scheme}.`
      ),
    };
  }
  const label = definition.labels[code];
  return ok({
    kind: 'code',
    scheme,
    code,
    ...(label === undefined ? null : {label}),
  });
}

export function codeToExifNumber(value: CodeValue): Result<number> {
  if (!/^(0|[1-9]\d*)$/.test(value.code)) {
    return {
      ok: false,
      error: error(
        'VALUE_NOT_REPRESENTABLE',
        `Code "${value.code}" is not a non-negative EXIF integer.`
      ),
    };
  }
  const number = Number(value.code);
  if (!Number.isSafeInteger(number) || number > 0xff_ff_ff_ff) {
    return {
      ok: false,
      error: error(
        'VALUE_NOT_REPRESENTABLE',
        'Code does not fit in an EXIF integer.'
      ),
    };
  }
  return ok(number);
}

export function codeToXmpValue(value: CodeValue): Result<string> {
  const definition = CODE_SCHEMES[value.scheme];
  if (!definition) {
    return {
      ok: false,
      error: error('VALUE_INVALID', `Unknown code scheme "${value.scheme}".`),
    };
  }
  for (const [text, code] of Object.entries(definition.xmp)) {
    if (code === value.code) {
      return ok(text);
    }
  }
  return {
    ok: false,
    error: error(
      'VALUE_NOT_REPRESENTABLE',
      `Code ${value.code} has no controlled XMP spelling for ${value.scheme}.`
    ),
  };
}

const EXIF_FLASH_VALUES = new Set<number>([
  0x00_00, 0x00_01, 0x00_05, 0x00_07, 0x00_08, 0x00_09, 0x00_0d, 0x00_0f,
  0x00_10, 0x00_14, 0x00_18, 0x00_19, 0x00_1d, 0x00_1f, 0x00_20, 0x00_30,
  0x00_41, 0x00_45, 0x00_47, 0x00_49, 0x00_4d, 0x00_4f, 0x00_59, 0x00_5d,
  0x00_5f,
]);

export function decodeExifFlash(input: number): Result<FlashValue> {
  if (!Number.isInteger(input) || !EXIF_FLASH_VALUES.has(input)) {
    return {
      ok: false,
      error: error(
        'FLASH_INVALID',
        'EXIF Flash value is not one of the standard numeric codes.'
      ),
    };
  }
  const returnBits = (input >> 1) & 3;
  const modeBits = (input >> 3) & 3;
  const fired = (input & 1) === 1;
  const mode =
    modeBits === 1
      ? 'on'
      : modeBits === 2
        ? 'off'
        : modeBits === 3
          ? 'auto'
          : 'unknown';
  return ok({
    kind: 'flash',
    fired,
    mode,
    redEye: (input & 0x40) !== 0,
    returnDetected: returnBits === 2 ? false : returnBits === 3 ? true : null,
  });
}

export function encodeExifFlash(value: FlashValue): Result<number> {
  for (const candidate of EXIF_FLASH_VALUES) {
    const decoded = decodeExifFlash(candidate);
    if (!decoded.ok) {
      continue;
    }
    const current = decoded.value;
    if (
      current.fired === value.fired &&
      current.mode === value.mode &&
      current.redEye === value.redEye &&
      current.returnDetected === value.returnDetected
    ) {
      return ok(candidate);
    }
  }
  return {
    ok: false,
    error: error(
      'VALUE_NOT_REPRESENTABLE',
      'Flash value has no exact standard EXIF numeric representation.'
    ),
  };
}
