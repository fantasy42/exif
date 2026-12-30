import type {Result} from '../../core/contracts/model.ts';
import type {ExactRational} from '../../core/values/numeric.ts';
import type {TiffByteOrder, TiffEntry} from './types.ts';

import {errorResult, ok} from '../../core/contracts/result.ts';
import {decodeAscii, encodeExifAscii} from '../../core/values/index.ts';
import {TIFF_TYPE_SIZES} from './types.ts';

export type TiffDecodedValue =
  | {kind: 'integers'; values: Array<number>}
  | {kind: 'rationals'; values: Array<ExactRational>}
  | {kind: 'ascii'; text: string}
  | {kind: 'bytes'; bytes: Uint8Array}
  | {kind: 'floats'; values: Array<number>};

export function decodeTiffEntryValue(
  entry: TiffEntry,
  byteOrder: TiffByteOrder
): Result<TiffDecodedValue> {
  if (!entry.typeKnown || entry.valueBytes === null) {
    return errorResult(
      'TIFF_TYPE_UNKNOWN',
      `Tag 0x${entry.tag.toString(16)} has an unknown type.`
    );
  }
  const little = byteOrder === 'little';
  const bytes = entry.valueBytes;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  switch (entry.type) {
    case 1:
      return ok({kind: 'integers', values: Array.from(bytes)});
    case 6:
      return ok({
        kind: 'integers',
        values: Array.from(bytes, (byte) => (byte > 127 ? byte - 256 : byte)),
      });
    case 3:
    case 8: {
      const values: Array<number> = [];
      for (let index = 0; index < entry.count; index += 1) {
        values.push(
          entry.type === 3
            ? view.getUint16(index * 2, little)
            : view.getInt16(index * 2, little)
        );
      }
      return ok({kind: 'integers', values});
    }
    case 4:
    case 9:
    case 13: {
      const values: Array<number> = [];
      for (let index = 0; index < entry.count; index += 1) {
        values.push(
          entry.type === 9
            ? view.getInt32(index * 4, little)
            : view.getUint32(index * 4, little)
        );
      }
      return ok({kind: 'integers', values});
    }
    case 5:
    case 10: {
      const values: Array<ExactRational> = [];
      for (let index = 0; index < entry.count; index += 1) {
        values.push({
          numerator:
            entry.type === 5
              ? view.getUint32(index * 8, little)
              : view.getInt32(index * 8, little),
          denominator:
            entry.type === 5
              ? view.getUint32(index * 8 + 4, little)
              : view.getInt32(index * 8 + 4, little),
        });
      }
      return ok({kind: 'rationals', values});
    }
    case 11:
    case 12: {
      const values: Array<number> = [];
      for (let index = 0; index < entry.count; index += 1) {
        values.push(
          entry.type === 11
            ? view.getFloat32(index * 4, little)
            : view.getFloat64(index * 8, little)
        );
      }
      return ok({kind: 'floats', values});
    }
    case 2: {
      const decoded = decodeAscii(bytes);
      return decoded.ok
        ? ok({kind: 'ascii', text: decoded.value})
        : {ok: false, error: decoded.error};
    }
    case 7:
      return ok({kind: 'bytes', bytes: bytes.slice()});
    default:
      return errorResult(
        'TIFF_TYPE_UNKNOWN',
        `Tag 0x${entry.tag.toString(16)} has unsupported field type ${entry.type}.`
      );
  }
}

export function decodeTiffIntegers(
  entry: TiffEntry,
  byteOrder: TiffByteOrder
): Result<Array<number>> {
  const decoded = decodeTiffEntryValue(entry, byteOrder);
  if (!decoded.ok) {
    return decoded;
  }
  return decoded.value.kind === 'integers'
    ? ok(decoded.value.values)
    : errorResult('TIFF_VALUE_INVALID', 'TIFF value is not an integer field.');
}

export function decodeTiffOffsets(
  entry: TiffEntry,
  byteOrder: TiffByteOrder
): Result<Array<number>> {
  if (
    !entry.typeKnown ||
    entry.type === 2 ||
    entry.type === 5 ||
    entry.type === 10
  ) {
    return errorResult(
      'TIFF_POINTER_INVALID',
      'TIFF pointer value has an unusable type.'
    );
  }
  return decodeTiffIntegers(entry, byteOrder);
}

export function encodeTiffNumbers(
  type: number,
  values: ReadonlyArray<number>,
  byteOrder: TiffByteOrder = 'little'
): Result<Uint8Array> {
  const little = byteOrder === 'little';
  const size = TIFF_TYPE_SIZES[type];
  if (size === undefined || ![1, 3, 4, 6, 8, 9, 13].includes(type)) {
    return errorResult(
      'TIFF_TYPE_UNKNOWN',
      `Cannot encode TIFF integer type ${type}.`
    );
  }
  const bytes = new Uint8Array(values.length * size);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]!;
    if (!Number.isInteger(value)) {
      return errorResult(
        'VALUE_INVALID',
        'TIFF integer values must be integers.'
      );
    }
    switch (type) {
      case 1:
        if (value < 0 || value > 0xff) {
          return errorResult('VALUE_INVALID', 'TIFF BYTE is outside 0..255.');
        }
        bytes[index] = value;
        break;
      case 6:
        if (value < -128 || value > 127) {
          return errorResult(
            'VALUE_INVALID',
            'TIFF SBYTE is outside -128..127.'
          );
        }
        bytes[index] = value & 0xff;
        break;
      case 3:
        if (value < 0 || value > 0xff_ff) {
          return errorResult(
            'VALUE_INVALID',
            'TIFF SHORT is outside 0..65535.'
          );
        }
        view.setUint16(index * 2, value, little);
        break;
      case 8:
        if (value < -0x80_00 || value > 0x7f_ff) {
          return errorResult('VALUE_INVALID', 'TIFF SSHORT is out of range.');
        }
        view.setInt16(index * 2, value, little);
        break;
      case 4:
      case 13:
        if (value < 0 || value > 0xff_ff_ff_ff) {
          return errorResult(
            'VALUE_INVALID',
            'TIFF LONG is outside 0..4294967295.'
          );
        }
        view.setUint32(index * 4, value, little);
        break;
      case 9:
        if (value < -0x80_00_00_00 || value > 0x7f_ff_ff_ff) {
          return errorResult('VALUE_INVALID', 'TIFF SLONG is out of range.');
        }
        view.setInt32(index * 4, value, little);
        break;
    }
  }
  return ok(bytes);
}

export function encodeTiffRationals(
  values: ReadonlyArray<ExactRational>,
  signed: boolean,
  byteOrder: TiffByteOrder = 'little'
): Result<Uint8Array> {
  const little = byteOrder === 'little';
  const bytes = new Uint8Array(values.length * 8);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]!;
    if (
      !Number.isInteger(value.numerator) ||
      !Number.isInteger(value.denominator)
    ) {
      return errorResult(
        'VALUE_INVALID',
        'TIFF rational parts must be integers.'
      );
    }
    if (signed) {
      if (
        value.numerator < -0x80_00_00_00 ||
        value.numerator > 0x7f_ff_ff_ff ||
        value.denominator < -0x80_00_00_00 ||
        value.denominator > 0x7f_ff_ff_ff
      ) {
        return errorResult(
          'VALUE_INVALID',
          'TIFF SRATIONAL part is out of range.'
        );
      }
      view.setInt32(index * 8, value.numerator, little);
      view.setInt32(index * 8 + 4, value.denominator, little);
    } else {
      if (
        value.numerator < 0 ||
        value.numerator > 0xff_ff_ff_ff ||
        value.denominator < 0 ||
        value.denominator > 0xff_ff_ff_ff
      ) {
        return errorResult(
          'VALUE_INVALID',
          'TIFF RATIONAL part is out of range.'
        );
      }
      view.setUint32(index * 8, value.numerator, little);
      view.setUint32(index * 8 + 4, value.denominator, little);
    }
  }
  return ok(bytes);
}

export function encodeTiffAscii(text: string): Result<Uint8Array> {
  return encodeExifAscii(text);
}

export function encodeTiffUndefined(bytes: Uint8Array): Uint8Array {
  return bytes.slice();
}
