import type {Result} from '../../core/contracts/model.ts';
import type {XmlEncodingInfo} from './types.ts';

import {errorResult, ok} from '../../core/contracts/result.ts';

export function buildXmlByteMap(
  text: string,
  encoding: XmlEncodingInfo
): Int32Array {
  const map = new Int32Array(text.length + 1);
  let cursor = encoding.bomLength;
  if (encoding.name !== 'utf8') {
    for (let index = 0; index <= text.length; index += 1) {
      map[index] = cursor + index * 2;
    }
    return map;
  }
  let index = 0;
  while (index < text.length) {
    const codePoint = text.codePointAt(index)!;
    const units = codePoint > 0xff_ff ? 2 : 1;
    const byteLength =
      codePoint <= 0x7f
        ? 1
        : codePoint <= 0x7_ff
          ? 2
          : codePoint <= 0xff_ff
            ? 3
            : 4;
    map[index] = cursor;
    for (let extra = 1; extra < units; extra += 1) {
      map[index + extra] = cursor;
    }
    cursor += byteLength;
    index += units;
  }
  map[text.length] = cursor;
  return map;
}

export function detectXmlEncoding(bytes: Uint8Array): {
  info: XmlEncodingInfo;
  body: Uint8Array;
} {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return {
      info: {name: 'utf8', bomLength: 3, hasBom: true},
      body: bytes.subarray(3),
    };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return {
      info: {name: 'utf16le', bomLength: 2, hasBom: true},
      body: bytes.subarray(2),
    };
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return {
      info: {name: 'utf16be', bomLength: 2, hasBom: true},
      body: bytes.subarray(2),
    };
  }
  if (
    bytes[0] === 0x3c &&
    bytes[1] === 0x00 &&
    bytes[2] === 0x3f &&
    bytes[3] === 0x00
  ) {
    return {
      info: {name: 'utf16le', bomLength: 0, hasBom: false},
      body: bytes,
    };
  }
  if (
    bytes[0] === 0x00 &&
    bytes[1] === 0x3c &&
    bytes[2] === 0x00 &&
    bytes[3] === 0x3f
  ) {
    return {
      info: {name: 'utf16be', bomLength: 0, hasBom: false},
      body: bytes,
    };
  }
  return {
    info: {name: 'utf8', bomLength: 0, hasBom: false},
    body: bytes,
  };
}

export function checkXmlDeclaredEncoding(
  text: string,
  detected: XmlEncodingInfo
): Result<void> {
  const declaration = /^<\?xml\s+([\s\S]*?)\?>/.exec(text);
  if (!declaration) {
    return ok(undefined);
  }
  const encodingMatch = /\bencoding\s*=\s*("([^"]*)"|'([^']*)')/.exec(
    declaration[1]!
  );
  if (!encodingMatch) {
    return ok(undefined);
  }
  const declared = (encodingMatch[2] ?? encodingMatch[3] ?? '').toLowerCase();
  const normalizedDeclared = declared.replaceAll('-', '');
  const compatible =
    (normalizedDeclared === 'utf8' && detected.name === 'utf8') ||
    ((normalizedDeclared === 'utf16' || normalizedDeclared === 'utf16le') &&
      detected.name === 'utf16le') ||
    ((normalizedDeclared === 'utf16' || normalizedDeclared === 'utf16be') &&
      detected.name === 'utf16be');
  if (!compatible) {
    return errorResult(
      'XML_ENCODING_INVALID',
      `XML declaration encoding "${declared}" contradicts the byte encoding ${detected.name}.`
    );
  }
  return ok(undefined);
}
