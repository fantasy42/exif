import type {
  Result,
  TextValue,
  TypedValue,
} from '../../core/contracts/model.ts';
import type {FieldDefinition, XmpMapping} from '../../core/fields/registry.ts';
import type {ExactRational} from '../../core/values/numeric.ts';

import {errorResult, ok} from '../../core/contracts/result.ts';
import {
  apexRationalFromTarget,
  codeToXmpValue,
  coordinateToExifParts,
  formatIsoTemporal,
  log2DoubleFixed,
  measureRationalValue,
  multiplyRational,
  rational,
  rationalFromNumber,
} from '../../core/values/index.ts';

export type XmpEncodedValue =
  | {kind: 'text'; text: string; lang?: string}
  | {
      kind: 'list';
      items: Array<{text: string; lang?: string}>;
    }
  | {
      kind: 'struct';
      fields: Array<{localName: string; text: string}>;
    };

function notRepresentable(message: string): Result<never> {
  return errorResult('VALUE_NOT_REPRESENTABLE', message);
}

export function xmpRationalText(value: ExactRational): string {
  return `${value.numerator}/${value.denominator}`;
}

function measureRational(value: TypedValue): Result<ExactRational> {
  if (value.kind !== 'measure') {
    return errorResult(
      'VALUE_INVALID',
      'XMP measure requires a measure value.'
    );
  }
  const exact = measureRationalValue(value);
  if (exact === null) {
    return notRepresentable('Measure has no rational representation.');
  }
  return ok(exact);
}

function formatCoordinateDecimal(numerator: number): string {
  const whole = Math.trunc(numerator / 1_000_000);
  const fraction = numerator % 1_000_000;
  if (fraction === 0) {
    return String(whole);
  }
  return `${whole}.${String(fraction).padStart(6, '0').replace(/0+$/u, '')}`;
}

function encodeCoordinateText(value: TypedValue): Result<string> {
  if (value.kind !== 'coordinate') {
    return errorResult(
      'VALUE_INVALID',
      'XMP coordinate requires a coordinate value.'
    );
  }
  const parts = coordinateToExifParts(value);
  if (!parts.ok) {
    return parts;
  }
  const [degrees, minutes, seconds] = parts.value.degrees;
  return ok(
    `${degrees.numerator},${minutes.numerator},${formatCoordinateDecimal(seconds.numerator)}${parts.value.reference}`
  );
}

function encodeFlashFields(
  value: TypedValue
): Result<Array<{localName: string; text: string}>> {
  if (value.kind !== 'flash') {
    return errorResult('VALUE_INVALID', 'XMP Flash requires a flash value.');
  }
  const fields: Array<{localName: string; text: string}> = [];
  if (value.fired !== null) {
    fields.push({localName: 'Fired', text: value.fired ? 'True' : 'False'});
  }
  if (value.mode !== null) {
    const mode =
      value.mode === 'unknown'
        ? '0'
        : value.mode === 'on'
          ? '1'
          : value.mode === 'off'
            ? '2'
            : '3';
    fields.push({localName: 'Mode', text: mode});
  }
  if (value.returnDetected !== null) {
    fields.push({
      localName: 'Return',
      text: value.returnDetected ? '3' : '2',
    });
  }
  if (value.redEye !== null) {
    fields.push({
      localName: 'RedEyeMode',
      text: value.redEye ? 'True' : 'False',
    });
  }
  return ok(fields);
}

function encodeTemporalText(
  definition: FieldDefinition,
  value: TypedValue
): Result<string> {
  if (value.kind !== 'temporal') {
    return errorResult(
      'VALUE_INVALID',
      'XMP temporal requires a temporal value.'
    );
  }
  if (!value.includesDate) {
    return notRepresentable(
      'XMP date/time properties require a date component.'
    );
  }
  if (definition.id === 'gps.dateTime') {
    if (value.zone !== 'defined-utc' && value.zone !== 'stated') {
      return notRepresentable(
        'XMP GPSTimeStamp cannot represent a floating or unknown zone.'
      );
    }
  } else if (value.zone === 'defined-utc' || value.zone === 'unknown') {
    return notRepresentable(
      'XMP date/time cannot represent a defined-utc or unknown zone for this field.'
    );
  }
  const text = formatIsoTemporal(value);
  if (text === null) {
    return notRepresentable('Temporal value cannot be written as ISO 8601.');
  }
  return ok(text);
}

function measureText(
  definition: FieldDefinition,
  mapping: XmpMapping,
  value: TypedValue,
  resolutionUnit: 2 | 3
): Result<string> {
  if (value.kind !== 'measure') {
    return errorResult(
      'VALUE_INVALID',
      'XMP measure requires a measure value.'
    );
  }
  if (definition.unit !== undefined && value.unit !== definition.unit) {
    return errorResult(
      'VALUE_INVALID',
      `XMP ${definition.id} requires unit ${definition.unit}.`
    );
  }
  if (definition.id === 'gps.altitude') {
    const exact = measureRational(value);
    if (!exact.ok) {
      return exact;
    }
    const magnitude =
      exact.value.numerator < 0
        ? -exact.value.numerator
        : exact.value.numerator;
    const normalized = rational(magnitude, exact.value.denominator);
    if (normalized === null) {
      return notRepresentable('XMP altitude has no rational representation.');
    }
    return ok(xmpRationalText(normalized));
  }
  if (
    definition.id === 'technical.xResolution' ||
    definition.id === 'technical.yResolution'
  ) {
    const exact = measureRational(value);
    if (!exact.ok) {
      return exact;
    }
    const converted =
      resolutionUnit === 3
        ? multiplyRational(exact.value, {numerator: 50, denominator: 127})
        : exact.value;
    if (converted === null) {
      return notRepresentable(
        'XMP resolution cannot be converted to its companion unit exactly.'
      );
    }
    return ok(xmpRationalText(converted));
  }
  if (
    definition.id === 'exposure.shutterSpeed' &&
    mapping.localName === 'ShutterSpeedValue'
  ) {
    if (!Number.isFinite(value.value) || value.value <= 0) {
      return errorResult('VALUE_INVALID', 'Shutter speed must be positive.');
    }
    const apex = apexRationalFromTarget(-log2DoubleFixed(value.value), true);
    if (apex === null) {
      return notRepresentable(
        'Shutter speed has no exact APEX rational representation.'
      );
    }
    return ok(xmpRationalText(apex));
  }
  if (
    definition.id === 'exposure.aperture' &&
    mapping.localName === 'ApertureValue'
  ) {
    if (!Number.isFinite(value.value) || value.value <= 0) {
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
    return ok(xmpRationalText(apex));
  }
  const integerTyped =
    (definition.id === 'lens.focalLength35mm' &&
      mapping.localName === 'FocalLengthIn35mmFilm') ||
    (definition.id === 'exposure.iso' &&
      (mapping.localName === 'PhotographicSensitivity' ||
        mapping.localName === 'ISOSpeedRatings'));
  if (integerTyped) {
    const exact = measureRational(value);
    if (!exact.ok) {
      return exact;
    }
    if (exact.value.denominator !== 1) {
      return notRepresentable(
        `XMP ${mapping.localName} is integer-typed and cannot hold a fractional measure.`
      );
    }
    return ok(String(exact.value.numerator));
  }
  if (!Number.isFinite(value.value)) {
    return errorResult('VALUE_INVALID', 'Measure value must be finite.');
  }
  const exact = measureRational(value);
  if (!exact.ok) {
    return exact;
  }
  return ok(xmpRationalText(exact.value));
}

export function encodeXmpFieldValue(input: {
  definition: FieldDefinition;
  mapping: XmpMapping;
  value: TypedValue;
  resolutionUnit?: 2 | 3;
}): Result<XmpEncodedValue> {
  const {definition, mapping, value} = input;
  if (definition.valueKind === 'text') {
    if (value.kind !== 'text') {
      return errorResult('VALUE_INVALID', `${definition.id} requires text.`);
    }
    return ok({
      kind: 'text',
      text: value.text,
      ...(value.lang === undefined ? null : {lang: value.lang}),
    });
  }
  if (definition.valueKind === 'text-list') {
    if (value.kind !== 'text-list') {
      return errorResult(
        'VALUE_INVALID',
        `${definition.id} requires a text list.`
      );
    }
    return ok({
      kind: 'list',
      items: value.items.map((item: TextValue) => ({
        text: item.text,
        ...(item.lang === undefined ? null : {lang: item.lang}),
      })),
    });
  }
  if (definition.valueKind === 'integer-list') {
    if (value.kind !== 'integer-list') {
      return errorResult(
        'VALUE_INVALID',
        `${definition.id} requires an integer list.`
      );
    }
    return ok({
      kind: 'list',
      items: value.values.map((entry) => ({text: String(entry)})),
    });
  }
  if (definition.valueKind === 'code') {
    if (value.kind !== 'code') {
      return errorResult('VALUE_INVALID', 'XMP code requires a code value.');
    }
    const text = codeToXmpValue(value);
    return text.ok ? ok({kind: 'text', text: text.value}) : text;
  }
  if (definition.valueKind === 'coordinate') {
    const text = encodeCoordinateText(value);
    return text.ok ? ok({kind: 'text', text: text.value}) : text;
  }
  if (definition.valueKind === 'temporal') {
    const text = encodeTemporalText(definition, value);
    return text.ok ? ok({kind: 'text', text: text.value}) : text;
  }
  if (definition.valueKind === 'flash') {
    const fields = encodeFlashFields(value);
    return fields.ok ? ok({kind: 'struct', fields: fields.value}) : fields;
  }
  if (definition.valueKind === 'measure') {
    const text = measureText(
      definition,
      mapping,
      value,
      input.resolutionUnit ?? 2
    );
    return text.ok ? ok({kind: 'text', text: text.value}) : text;
  }
  return notRepresentable(
    `No XMP writer exists for value kind ${definition.valueKind}.`
  );
}

export function xmpAltitudeReference(value: TypedValue): Result<number> {
  if (value.kind !== 'measure') {
    return errorResult(
      'VALUE_INVALID',
      'XMP altitude requires a measure value.'
    );
  }
  const exact = measureRationalValue(value);
  if (exact === null) {
    return notRepresentable('Altitude has no rational representation.');
  }
  return ok(exact.numerator < 0 ? 1 : 0);
}

export function xmpNumberRational(value: number): ExactRational | null {
  return rationalFromNumber(value);
}
