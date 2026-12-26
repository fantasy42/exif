import type {Diagnostic, TemporalValue} from './model.ts';

import {error, warning} from './diagnostics.ts';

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
  if (
    companions?.offset === undefined ||
    companions.offset === null ||
    companions.offset === ''
  ) {
    state = 'incomplete';
    diagnostics.push(
      warning(
        'EXIF_OFFSET_MISSING',
        'EXIF date has no offset companion; the time zone is not stated.'
      )
    );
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
  let utcOffsetMinutes: number | null = zone === 'defined-utc' ? 0 : null;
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
