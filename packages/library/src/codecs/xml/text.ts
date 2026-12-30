import type {Result} from '../../core/contracts/model.ts';

import {errorResult, ok} from '../../core/contracts/result.ts';

export function isXmlNameStartCodePoint(codePoint: number): boolean {
  return (
    codePoint === 0x3a ||
    (codePoint >= 0x41 && codePoint <= 0x5a) ||
    codePoint === 0x5f ||
    (codePoint >= 0x61 && codePoint <= 0x7a) ||
    (codePoint >= 0xc0 && codePoint <= 0xd6) ||
    (codePoint >= 0xd8 && codePoint <= 0xf6) ||
    (codePoint >= 0xf8 && codePoint <= 0x2_ff) ||
    (codePoint >= 0x3_70 && codePoint <= 0x3_7d) ||
    (codePoint >= 0x3_7f && codePoint <= 0x1f_ff) ||
    (codePoint >= 0x20_0c && codePoint <= 0x20_0d) ||
    (codePoint >= 0x20_70 && codePoint <= 0x21_8f) ||
    (codePoint >= 0x2c_00 && codePoint <= 0x2f_ef) ||
    (codePoint >= 0x30_01 && codePoint <= 0xd7_ff) ||
    (codePoint >= 0xf9_00 && codePoint <= 0xfd_cf) ||
    (codePoint >= 0xfd_f0 && codePoint <= 0xff_fd) ||
    (codePoint >= 0x1_00_00 && codePoint <= 0xe_ff_ff)
  );
}

export function isXmlNameCodePoint(codePoint: number): boolean {
  return (
    isXmlNameStartCodePoint(codePoint) ||
    codePoint === 0x2d ||
    codePoint === 0x2e ||
    (codePoint >= 0x30 && codePoint <= 0x39) ||
    codePoint === 0xb7 ||
    (codePoint >= 0x3_00 && codePoint <= 0x3_6f) ||
    (codePoint >= 0x20_3f && codePoint <= 0x20_40)
  );
}

export function isXmlNcName(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  const first = value.codePointAt(0)!;
  if (first === 0x3a || !isXmlNameStartCodePoint(first)) {
    return false;
  }
  let index = first > 0xff_ff ? 2 : 1;
  while (index < value.length) {
    const codePoint = value.codePointAt(index)!;
    if (codePoint === 0x3a || !isXmlNameCodePoint(codePoint)) {
      return false;
    }
    index += codePoint > 0xff_ff ? 2 : 1;
  }
  return true;
}

export function readXmlName(
  text: string,
  start: number
): {name: string; end: number} | null {
  if (start >= text.length) {
    return null;
  }
  const first = text.codePointAt(start)!;
  if (!isXmlNameStartCodePoint(first)) {
    return null;
  }
  let end = start + (first > 0xff_ff ? 2 : 1);
  while (end < text.length) {
    const codePoint = text.codePointAt(end)!;
    if (!isXmlNameCodePoint(codePoint)) {
      break;
    }
    end += codePoint > 0xff_ff ? 2 : 1;
  }
  return {name: text.slice(start, end), end};
}

export function isValidXmlCodePoint(codePoint: number): boolean {
  return (
    codePoint === 0x9 ||
    codePoint === 0xa ||
    codePoint === 0xd ||
    (codePoint >= 0x20 && codePoint <= 0xd7_ff) ||
    (codePoint >= 0xe0_00 && codePoint <= 0xff_fd) ||
    (codePoint >= 0x1_00_00 && codePoint <= 0x10_ff_ff)
  );
}

export function containsInvalidXmlCharacter(text: string): boolean {
  for (let index = 0; index < text.length;) {
    const codePoint = text.codePointAt(index)!;
    if (!isValidXmlCodePoint(codePoint)) {
      return true;
    }
    index += codePoint > 0xff_ff ? 2 : 1;
  }
  return false;
}

const PREDEFINED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
]);

function decodeXmlEntities(raw: string): Result<string> {
  let result = '';
  for (let index = 0; index < raw.length; index += 1) {
    const character = raw[index]!;
    if (character !== '&') {
      result += character;
      continue;
    }
    const semicolon = raw.indexOf(';', index + 1);
    if (semicolon === -1) {
      return errorResult(
        'XML_INVALID',
        'An entity reference is missing its semicolon.'
      );
    }
    const entity = raw.slice(index + 1, semicolon);
    if (entity.startsWith('#x')) {
      if (!/^[0-9a-fA-F]+$/.test(entity.slice(2))) {
        return errorResult(
          'XML_INVALID',
          'A numeric character reference is malformed.'
        );
      }
      const codePoint = Number.parseInt(entity.slice(2), 16);
      if (!isValidXmlCodePoint(codePoint)) {
        return errorResult(
          'XML_INVALID',
          'A character reference is not a valid XML code point.'
        );
      }
      result += String.fromCodePoint(codePoint);
    } else if (entity.startsWith('#')) {
      if (!/^[0-9]+$/.test(entity.slice(1))) {
        return errorResult(
          'XML_INVALID',
          'A numeric character reference is malformed.'
        );
      }
      const codePoint = Number.parseInt(entity.slice(1), 10);
      if (!isValidXmlCodePoint(codePoint)) {
        return errorResult(
          'XML_INVALID',
          'A character reference is not a valid XML code point.'
        );
      }
      result += String.fromCodePoint(codePoint);
    } else {
      const replacement = PREDEFINED_ENTITIES.get(entity);
      if (replacement === undefined) {
        return errorResult(
          'XML_ENTITY_UNKNOWN',
          `Entity "&${entity};" is not predefined; DTD entities are forbidden.`
        );
      }
      result += replacement;
    }
    index = semicolon;
  }
  return ok(result);
}

export function decodeXmlText(raw: string): Result<string> {
  return decodeXmlEntities(raw.replaceAll(/\r\n?/gu, '\n'));
}

export function decodeXmlAttribute(raw: string): Result<string> {
  const normalized = raw
    .replaceAll(/\r\n?/gu, '\n')
    .replaceAll(/[\t\n]/gu, ' ');
  return decodeXmlEntities(normalized);
}

export function escapeXmlText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\r', '&#13;');
}

export function escapeXmlAttribute(
  value: string,
  quote: '"' | "'" = '"'
): string {
  let result = value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('\r', '&#13;')
    .replaceAll('\n', '&#10;')
    .replaceAll('	', '&#9;');
  result =
    quote === '"'
      ? result.replaceAll('"', '&quot;')
      : result.replaceAll("'", '&apos;');
  return result;
}
