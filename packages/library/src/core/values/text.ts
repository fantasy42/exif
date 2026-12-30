import type {Result, TextValue} from '../contracts/model.ts';

import {error} from '../contracts/diagnostics.ts';
import {ok} from '../contracts/result.ts';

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
    if (
      byte === 0x7f ||
      byte === 0x9f ||
      byte === 0xad ||
      (byte <= 0x17 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d)
    ) {
      return {
        ok: false,
        error: error(
          'TEXT_ENCODING_INVALID',
          `PDFDocEncoding has no mapping for 0x${byte.toString(16).toUpperCase().padStart(2, '0')}.`
        ),
      };
    }
    const mapped = PDF_DOC_SPECIAL.get(byte);
    if (mapped !== undefined) {
      text += String.fromCodePoint(mapped);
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
for (const byte of [0x09, 0x0a, 0x0d]) {
  PDF_DOC_ENCODE.set(byte, byte);
}
for (let byte = 0xa1; byte <= 0xff; byte += 1) {
  if (byte !== 0xad) {
    PDF_DOC_ENCODE.set(byte, byte);
  }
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
