import type {CoordinateParse} from '../core/coordinate-values.ts';
import type {Diagnostic, Result, TypedValue, ValueKind} from '../core/model.ts';
import type {FieldDefinition} from '../core/registry.ts';
import type {TemporalParse} from '../core/temporal-values.ts';
import type {TiffByteOrder, TiffEntry} from '../codecs/exif-tiff.ts';
import type {DecodedEntry} from './exif-fields.ts';

import {
  decodeTiffCoordinate,
  decodeTiffExifDateTime,
  decodeTiffGpsAltitude,
  decodeTiffGpsDate,
  decodeTiffGpsTime,
  decodeTiffResolution,
} from '../codecs/exif-tiff.ts';
import {error} from '../core/diagnostics.ts';
import {
  apertureFromApex,
  codeFromExifNumber,
  decodeExifFlash,
  decodeExifUserComment,
  measureFromRational,
  rational,
  shutterSpeedFromApex,
} from '../core/values.ts';

function hexTag(tag: number): string {
  return `0x${tag.toString(16).toUpperCase().padStart(4, '0')}`;
}

function isTextKind(valueKind: ValueKind): boolean {
  return valueKind === 'text' || valueKind === 'text-list';
}

interface OccurrenceDecode {
  value: TypedValue | null;
  state: 'known' | 'incomplete' | 'invalid';
  diagnostics: Array<Diagnostic>;
}

function invalidOccurrence(code: string, message: string): OccurrenceDecode {
  return {
    value: null,
    state: 'invalid',
    diagnostics: [error(code, message)],
  };
}

function decodedAscii(decoded: DecodedEntry): Result<string> {
  if (!decoded.decoded.ok) {
    return {ok: false, error: decoded.decoded.error};
  }
  if (decoded.decoded.value.kind !== 'ascii') {
    return {
      ok: false,
      error: error(
        'TIFF_VALUE_INVALID',
        `Tag ${hexTag(decoded.entry.tag)} is not an ASCII TIFF field.`
      ),
    };
  }
  return {ok: true, value: decoded.decoded.value.text};
}

function decodedRationals(
  decoded: DecodedEntry
): Result<Array<{numerator: number; denominator: number}>> {
  if (!decoded.decoded.ok) {
    return {ok: false, error: decoded.decoded.error};
  }
  if (decoded.decoded.value.kind !== 'rationals') {
    return {
      ok: false,
      error: error(
        'TIFF_VALUE_INVALID',
        `Tag ${hexTag(decoded.entry.tag)} is not a rational TIFF field.`
      ),
    };
  }
  return {ok: true, value: decoded.decoded.value.values};
}

function decodedIntegers(decoded: DecodedEntry): Result<Array<number>> {
  if (!decoded.decoded.ok) {
    return {ok: false, error: decoded.decoded.error};
  }
  if (decoded.decoded.value.kind === 'integers') {
    return {ok: true, value: decoded.decoded.value.values};
  }
  if (decoded.decoded.value.kind === 'bytes') {
    return {ok: true, value: Array.from(decoded.decoded.value.bytes)};
  }
  return {
    ok: false,
    error: error(
      'TIFF_VALUE_INVALID',
      `Tag ${hexTag(decoded.entry.tag)} is not an integer TIFF field.`
    ),
  };
}

function temporalOccurrence(parsed: TemporalParse): OccurrenceDecode {
  return {
    value: parsed.value,
    state: parsed.state,
    diagnostics: parsed.diagnostics.map((diagnostic) => ({
      ...diagnostic,
      severity:
        diagnostic.severity === 'error' ? 'warning' : diagnostic.severity,
    })),
  };
}

function coordinateOccurrence(parsed: CoordinateParse): OccurrenceDecode {
  return {
    value: parsed.value,
    state: parsed.state,
    diagnostics: parsed.diagnostics.map((diagnostic) => ({
      ...diagnostic,
      severity:
        diagnostic.severity === 'error' ? 'warning' : diagnostic.severity,
    })),
  };
}

function measureOccurrence(parsed: {
  value: TypedValue | null;
  state: 'known' | 'incomplete' | 'invalid';
  diagnostics: Array<Diagnostic>;
}): OccurrenceDecode {
  return {
    value: parsed.value,
    state: parsed.state,
    diagnostics: parsed.diagnostics.map((diagnostic) => ({
      ...diagnostic,
      severity:
        diagnostic.severity === 'error' ? 'warning' : diagnostic.severity,
    })),
  };
}

export function decodeDefinitionValue(
  definition: FieldDefinition,
  valueEntry: DecodedEntry,
  companions: ReadonlyMap<number, DecodedEntry>,
  byteOrder: TiffByteOrder
): OccurrenceDecode {
  const companionFor = (tag: number): TiffEntry | null =>
    companions.get(tag)?.entry ?? null;
  if (definition.id === 'comment') {
    if (!valueEntry.decoded.ok) {
      return {
        value: null,
        state: 'invalid',
        diagnostics: [valueEntry.decoded.error],
      };
    }
    if (valueEntry.decoded.value.kind !== 'bytes') {
      return invalidOccurrence(
        'TIFF_VALUE_INVALID',
        'EXIF UserComment must be an UNDEFINED byte field.'
      );
    }
    const parsed = decodeExifUserComment(
      valueEntry.decoded.value.bytes,
      byteOrder
    );
    return parsed.ok
      ? {value: parsed.value, state: 'known', diagnostics: []}
      : {value: null, state: 'invalid', diagnostics: [parsed.error]};
  }
  if (definition.id === 'gps.altitude') {
    if (!valueEntry.decoded.ok) {
      return {
        value: null,
        state: 'invalid',
        diagnostics: [valueEntry.decoded.error],
      };
    }
    return measureOccurrence(
      decodeTiffGpsAltitude(valueEntry.entry, byteOrder, companionFor(0x00_05))
    );
  }
  if (definition.id === 'gps.latitude' || definition.id === 'gps.longitude') {
    if (!valueEntry.decoded.ok) {
      return {
        value: null,
        state: 'invalid',
        diagnostics: [valueEntry.decoded.error],
      };
    }
    return coordinateOccurrence(
      decodeTiffCoordinate(
        valueEntry.entry,
        definition.id === 'gps.latitude' ? 'latitude' : 'longitude',
        byteOrder,
        companionFor(definition.id === 'gps.latitude' ? 0x00_01 : 0x00_03)
      )
    );
  }
  if (definition.id === 'gps.date') {
    if (!valueEntry.decoded.ok) {
      return {
        value: null,
        state: 'invalid',
        diagnostics: [valueEntry.decoded.error],
      };
    }
    return temporalOccurrence(decodeTiffGpsDate(valueEntry.entry, byteOrder));
  }
  if (definition.id === 'gps.time') {
    if (!valueEntry.decoded.ok) {
      return {
        value: null,
        state: 'invalid',
        diagnostics: [valueEntry.decoded.error],
      };
    }
    return temporalOccurrence(decodeTiffGpsTime(valueEntry.entry, byteOrder));
  }
  if (
    definition.id === 'date.taken' ||
    definition.id === 'date.created' ||
    definition.id === 'date.modified'
  ) {
    if (!valueEntry.decoded.ok) {
      return {
        value: null,
        state: 'invalid',
        diagnostics: [valueEntry.decoded.error],
      };
    }
    const subsecondTag =
      definition.id === 'date.taken'
        ? 0x92_91
        : definition.id === 'date.created'
          ? 0x92_92
          : 0x92_90;
    const offsetTag =
      definition.id === 'date.taken'
        ? 0x90_11
        : definition.id === 'date.created'
          ? 0x90_12
          : 0x90_10;
    return temporalOccurrence(
      decodeTiffExifDateTime(valueEntry.entry, byteOrder, {
        subsecond: companionFor(subsecondTag),
        offset: companionFor(offsetTag),
      })
    );
  }
  if (
    definition.id === 'technical.xResolution' ||
    definition.id === 'technical.yResolution'
  ) {
    if (!valueEntry.decoded.ok) {
      return {
        value: null,
        state: 'invalid',
        diagnostics: [valueEntry.decoded.error],
      };
    }
    return measureOccurrence(
      decodeTiffResolution(valueEntry.entry, byteOrder, companionFor(0x01_28))
    );
  }
  if (isTextKind(definition.valueKind)) {
    const text = decodedAscii(valueEntry);
    if (!text.ok) {
      return {value: null, state: 'invalid', diagnostics: [text.error]};
    }
    return definition.valueKind === 'text-list'
      ? {
          value: {
            kind: 'text-list',
            items: [{kind: 'text', text: text.value}],
          },
          state: 'known',
          diagnostics: [],
        }
      : {
          value: {kind: 'text', text: text.value},
          state: 'known',
          diagnostics: [],
        };
  }
  if (definition.valueKind === 'integer-list') {
    const integers = decodedIntegers(valueEntry);
    return integers.ok
      ? {
          value: {kind: 'integer-list', values: integers.value},
          state: 'known',
          diagnostics: [],
        }
      : {value: null, state: 'invalid', diagnostics: [integers.error]};
  }
  if (definition.valueKind === 'code') {
    if (!definition.codeScheme) {
      return invalidOccurrence(
        'FIELD_CODEC_MISSING',
        `Field ${definition.id} has no code scheme.`
      );
    }
    const integers = decodedIntegers(valueEntry);
    if (!integers.ok) {
      return {value: null, state: 'invalid', diagnostics: [integers.error]};
    }
    if (integers.value.length !== 1) {
      return invalidOccurrence(
        'TIFF_VALUE_INVALID',
        `Tag ${hexTag(valueEntry.entry.tag)} must contain one code value.`
      );
    }
    const code = codeFromExifNumber(definition.codeScheme, integers.value[0]!);
    return code.ok
      ? {value: code.value, state: 'known', diagnostics: []}
      : {value: null, state: 'invalid', diagnostics: [code.error]};
  }
  if (definition.valueKind === 'flash') {
    const integers = decodedIntegers(valueEntry);
    if (!integers.ok) {
      return {value: null, state: 'invalid', diagnostics: [integers.error]};
    }
    if (integers.value.length !== 1) {
      return invalidOccurrence(
        'FLASH_INVALID',
        'EXIF Flash must contain one integer value.'
      );
    }
    const flash = decodeExifFlash(integers.value[0]!);
    return flash.ok
      ? {value: flash.value, state: 'known', diagnostics: []}
      : {value: null, state: 'invalid', diagnostics: [flash.error]};
  }
  if (definition.valueKind === 'measure') {
    if (
      definition.id === 'exposure.shutterSpeed' &&
      valueEntry.entry.tag === 0x92_01
    ) {
      const rationals = decodedRationals(valueEntry);
      if (!rationals.ok || rationals.value.length !== 1) {
        return invalidOccurrence(
          'TIFF_VALUE_INVALID',
          'EXIF ShutterSpeedValue must contain one SRATIONAL.'
        );
      }
      const value = shutterSpeedFromApex(rationals.value[0]!);
      return value
        ? {value, state: 'known', diagnostics: []}
        : invalidOccurrence(
            'VALUE_INVALID',
            'EXIF ShutterSpeedValue cannot be converted from APEX.'
          );
    }
    if (
      definition.id === 'exposure.aperture' &&
      valueEntry.entry.tag === 0x92_02
    ) {
      const rationals = decodedRationals(valueEntry);
      if (!rationals.ok || rationals.value.length !== 1) {
        return invalidOccurrence(
          'TIFF_VALUE_INVALID',
          'EXIF ApertureValue must contain one RATIONAL.'
        );
      }
      const value = apertureFromApex(rationals.value[0]!);
      return value
        ? {value, state: 'known', diagnostics: []}
        : invalidOccurrence(
            'VALUE_INVALID',
            'EXIF ApertureValue cannot be converted from APEX.'
          );
    }
    const unit = definition.unit;
    if (!unit) {
      return invalidOccurrence(
        'FIELD_CODEC_MISSING',
        `Field ${definition.id} has no measure unit.`
      );
    }
    const decoded = valueEntry.decoded;
    if (!decoded.ok) {
      return {value: null, state: 'invalid', diagnostics: [decoded.error]};
    }
    if (decoded.value.kind === 'rationals') {
      if (decoded.value.values.length !== 1) {
        return invalidOccurrence(
          'TIFF_VALUE_INVALID',
          `Tag ${hexTag(valueEntry.entry.tag)} must contain one rational value.`
        );
      }
      const value = measureFromRational(decoded.value.values[0]!, unit);
      return value
        ? {value, state: 'known', diagnostics: []}
        : invalidOccurrence(
            'VALUE_INVALID',
            'EXIF measure is not a finite rational value.'
          );
    }
    if (decoded.value.kind === 'integers') {
      if (decoded.value.values.length !== 1) {
        return invalidOccurrence(
          'TIFF_VALUE_INVALID',
          `Tag ${hexTag(valueEntry.entry.tag)} must contain one integer value.`
        );
      }
      const exact = rational(decoded.value.values[0]!, 1);
      const value = exact ? measureFromRational(exact, unit) : null;
      return value
        ? {value, state: 'known', diagnostics: []}
        : invalidOccurrence(
            'VALUE_INVALID',
            'EXIF measure is not a finite value.'
          );
    }
    return invalidOccurrence(
      'TIFF_VALUE_INVALID',
      `Tag ${hexTag(valueEntry.entry.tag)} has no measure interpretation.`
    );
  }
  return invalidOccurrence(
    'FIELD_CODEC_MISSING',
    `No EXIF decoder exists for field ${definition.id}.`
  );
}
