import {warning} from '../core/diagnostics.ts';
import {DEFAULT_LIMITS} from '../core/limits.ts';
import {errorResult, ok} from '../core/result.ts';
import type {Diagnostic, Limits, Result} from '../core/model.ts';
import {
  decodeUtf16,
  decodeUtf8,
  encodeUtf16,
  encodeUtf8,
} from '../core/values.ts';

export const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';
export const XMLNS_NAMESPACE = 'http://www.w3.org/2000/xmlns/';

export interface XmlEncodingInfo {
  name: 'utf8' | 'utf16le' | 'utf16be';
  bomLength: number;
  hasBom: boolean;
}

export interface XmlTextSegment {
  kind: 'text' | 'cdata';
  start: number;
  end: number;
}

export interface XmlAttribute {
  qname: string;
  prefix?: string;
  localName: string;
  namespaceUri: string;
  value: string;
  valueStart: number;
  valueEnd: number;
  quote: '"' | "'";
  start: number;
  end: number;
}

export interface XmlElement {
  qname: string;
  prefix?: string;
  localName: string;
  namespaceUri: string;
  start: number;
  end: number;
  startTagEnd: number;
  endTagStart: number;
  contentStart: number;
  contentEnd: number;
  selfClosing: boolean;
  depth: number;
  attributes: Array<XmlAttribute>;
  children: Array<XmlElement>;
  textSegments: Array<XmlTextSegment>;
}

export interface XmlDocument {
  source: Uint8Array;
  text: string;
  encoding: XmlEncodingInfo;
  /** Byte offset in `source` for each UTF-16 code-unit boundary in `text`. */
  stringToByte: Int32Array;
  root: XmlElement;
  elements: Array<XmlElement>;
  diagnostics: Array<Diagnostic>;
}

function nameStart(code: number): boolean {
  return (
    code === 0x5f ||
    code === 0x3a ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code >= 0xc0
  );
}

function nameCode(code: number): boolean {
  return (
    nameStart(code) ||
    code === 0x2d ||
    code === 0x2e ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0xb7
  );
}

function validXmlCodePoint(code: number): boolean {
  return (
    code === 0x9 ||
    code === 0xa ||
    code === 0xd ||
    (code >= 0x20 && code <= 0xd7_ff) ||
    (code >= 0xe0_00 && code <= 0xff_fd) ||
    (code >= 0x1_00_00 && code <= 0x10_ff_ff)
  );
}

const PREDEFINED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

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
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      if (!/^[0-9a-fA-F]+$/.test(entity.slice(2))) {
        return errorResult(
          'XML_INVALID',
          'A numeric character reference is malformed.'
        );
      }
      const codePoint = Number.parseInt(entity.slice(2), 16);
      if (!validXmlCodePoint(codePoint)) {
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
      if (!validXmlCodePoint(codePoint)) {
        return errorResult(
          'XML_INVALID',
          'A character reference is not a valid XML code point.'
        );
      }
      result += String.fromCodePoint(codePoint);
    } else {
      const replacement = PREDEFINED_ENTITIES[entity];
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

function buildByteMap(text: string, encoding: XmlEncodingInfo): Int32Array {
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

function detectEncoding(bytes: Uint8Array): {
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

function checkDeclaredEncoding(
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

function readName(
  text: string,
  start: number
): {name: string; end: number} | null {
  if (start >= text.length || !nameStart(text.charCodeAt(start))) {
    return null;
  }
  let end = start + 1;
  while (end < text.length && nameCode(text.charCodeAt(end))) {
    end += 1;
  }
  return {name: text.slice(start, end), end};
}

function resolveQName(
  qname: string,
  scope: ReadonlyMap<string, string>,
  isAttribute: boolean
): Result<{prefix?: string; localName: string; namespaceUri: string}> {
  const colon = qname.indexOf(':');
  if (colon === 0 || colon === qname.length - 1) {
    return errorResult(
      'XML_INVALID',
      `Qualified name "${qname}" is malformed.`
    );
  }
  if (colon === -1) {
    return ok({
      localName: qname,
      namespaceUri: isAttribute ? '' : (scope.get('') ?? ''),
    });
  }
  if (qname.indexOf(':', colon + 1) !== -1) {
    return errorResult(
      'XML_INVALID',
      `Qualified name "${qname}" has more than one colon.`
    );
  }
  const prefix = qname.slice(0, colon);
  const localName = qname.slice(colon + 1);
  const namespaceUri =
    prefix === 'xml'
      ? XML_NAMESPACE
      : prefix === 'xmlns'
        ? XMLNS_NAMESPACE
        : scope.get(prefix);
  if (namespaceUri === undefined) {
    return errorResult(
      'XML_NAMESPACE_UNDECLARED',
      `Namespace prefix "${prefix}" is not declared.`
    );
  }
  return ok({prefix, localName, namespaceUri});
}

function isWhitespace(character: string): boolean {
  return (
    character === ' ' ||
    character === '\t' ||
    character === '\n' ||
    character === '\r'
  );
}

function skipWhitespace(text: string, index: number): number {
  let cursor = index;
  while (cursor < text.length && isWhitespace(text[cursor]!)) {
    cursor += 1;
  }
  return cursor;
}

interface MutableElement {
  element: XmlElement;
  scope: Map<string, string>;
}

export function parseXml(
  bytes: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<XmlDocument> {
  if (bytes.byteLength > limits.maxInputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `XML input is ${bytes.byteLength} bytes; maxInputBytes is ${limits.maxInputBytes}.`
    );
  }
  const detected = detectEncoding(bytes);
  const decoded =
    detected.info.name === 'utf8'
      ? decodeUtf8(detected.body)
      : decodeUtf16(detected.body, detected.info.name === 'utf16le');
  if (!decoded.ok) {
    return decoded;
  }
  const text = decoded.value;
  if (text.length > limits.maxStringCodeUnits) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `XML text exceeds maxStringCodeUnits (${limits.maxStringCodeUnits}).`
    );
  }
  const declared = checkDeclaredEncoding(text, detected.info);
  if (!declared.ok) {
    return declared;
  }
  const diagnostics: Array<Diagnostic> = [];
  const elements: Array<XmlElement> = [];
  const stack: Array<MutableElement> = [];
  const document: {
    root?: XmlElement;
    encounteredElement?: XmlElement;
    seenElement: boolean;
    openRoot: boolean;
  } = {seenElement: false, openRoot: false};
  let index = text.startsWith('\ufeff') ? 1 : 0;
  if (index === 1) {
    diagnostics.push(
      warning(
        'XML_BOM_CHARACTER',
        'A decoded BOM character remains at the start of the XML text.'
      )
    );
  }

  const appendText = (
    kind: 'text' | 'cdata',
    start: number,
    end: number
  ): void => {
    const current = stack.at(-1);
    if (current) {
      current.element.textSegments.push({kind, start, end});
      return;
    }
    if (kind === 'cdata' || /[^\t\n\r ]/u.test(text.slice(start, end))) {
      return;
    }
  };

  try {
    while (index < text.length) {
      const current = stack.at(-1);
      if (text[index] !== '<') {
        const next = text.indexOf('<', index);
        const end = next === -1 ? text.length : next;
        if (stack.length === 0 && /[^\t\n\r ]/u.test(text.slice(index, end))) {
          return errorResult(
            'XML_INVALID',
            'Character data appears outside the root element.'
          );
        }
        const decodedSegment = decodeXmlText(text.slice(index, end));
        if (!decodedSegment.ok) {
          return decodedSegment;
        }
        appendText('text', index, end);
        index = end;
        continue;
      }
      if (text.startsWith('<!--', index)) {
        const end = text.indexOf('-->', index + 4);
        if (end === -1) {
          return errorResult('XML_INVALID', 'An XML comment is unterminated.');
        }
        index = end + 3;
        continue;
      }
      if (text.startsWith('<![CDATA[', index)) {
        if (!current) {
          return errorResult(
            'XML_INVALID',
            'CDATA appears outside the root element.'
          );
        }
        const end = text.indexOf(']]>', index + 9);
        if (end === -1) {
          return errorResult('XML_INVALID', 'A CDATA section is unterminated.');
        }
        current.element.textSegments.push({
          kind: 'cdata',
          start: index + 9,
          end,
        });
        index = end + 3;
        continue;
      }
      if (text.startsWith('<?', index)) {
        const end = text.indexOf('?>', index + 2);
        if (end === -1) {
          return errorResult(
            'XML_INVALID',
            'A processing instruction is unterminated.'
          );
        }
        index = end + 2;
        continue;
      }
      if (text.startsWith('<!', index)) {
        return errorResult(
          'XML_DTD_FORBIDDEN',
          'DTD, entity declarations, and other markup declarations are forbidden.'
        );
      }
      if (text.startsWith('</', index)) {
        const name = readName(text, index + 2);
        if (!name) {
          return errorResult('XML_INVALID', 'An end tag has no valid name.');
        }
        const cursor = skipWhitespace(text, name.end);
        if (text[cursor] !== '>') {
          return errorResult('XML_INVALID', 'An end tag must end with ">".');
        }
        const open = stack.pop();
        if (!open || open.element.qname !== name.name) {
          return errorResult(
            'XML_INVALID',
            `End tag </${name.name}> does not match the open element.`
          );
        }
        open.element.endTagStart = index;
        open.element.contentEnd = index;
        open.element.end = cursor + 1;
        index = cursor + 1;
        continue;
      }

      const start = index;
      const name = readName(text, index + 1);
      if (!name) {
        return errorResult('XML_INVALID', 'A start tag has no valid name.');
      }
      let cursor = name.end;
      const rawAttributes: Array<{
        qname: string;
        valueStart: number;
        valueEnd: number;
        quote: '"' | "'";
        start: number;
        end: number;
      }> = [];
      let selfClosing = false;
      while (true) {
        cursor = skipWhitespace(text, cursor);
        if (text.startsWith('/>', cursor)) {
          selfClosing = true;
          cursor += 2;
          break;
        }
        if (text[cursor] === '>') {
          cursor += 1;
          break;
        }
        const attrName = readName(text, cursor);
        if (!attrName) {
          return errorResult(
            'XML_INVALID',
            `Malformed attribute in start tag <${name.name}>.`
          );
        }
        const attrStart = cursor;
        cursor = skipWhitespace(text, attrName.end);
        if (text[cursor] !== '=') {
          return errorResult(
            'XML_INVALID',
            `Attribute ${attrName.name} has no "=".`
          );
        }
        cursor = skipWhitespace(text, cursor + 1);
        const quote = text[cursor];
        if (quote !== '"' && quote !== "'") {
          return errorResult(
            'XML_INVALID',
            `Attribute ${attrName.name} is missing quotes.`
          );
        }
        const valueStart = cursor + 1;
        const valueEnd = text.indexOf(quote, valueStart);
        if (valueEnd === -1) {
          return errorResult(
            'XML_INVALID',
            `Attribute ${attrName.name} is unterminated.`
          );
        }
        if (text.slice(valueStart, valueEnd).includes('<')) {
          return errorResult(
            'XML_INVALID',
            'An attribute value contains an unescaped "<".'
          );
        }
        rawAttributes.push({
          qname: attrName.name,
          valueStart,
          valueEnd,
          quote,
          start: attrStart,
          end: valueEnd + 1,
        });
        cursor = valueEnd + 1;
      }

      const parentScope = stack.at(-1)?.scope;
      const scope = new Map(
        parentScope ?? [
          ['', ''],
          ['xml', XML_NAMESPACE],
        ]
      );
      for (const raw of rawAttributes) {
        if (raw.qname === 'xmlns') {
          const value = decodeXmlAttribute(
            text.slice(raw.valueStart, raw.valueEnd)
          );
          if (!value.ok) {
            return value;
          }
          scope.set('', value.value);
        } else if (raw.qname.startsWith('xmlns:')) {
          const prefix = raw.qname.slice(6);
          if (prefix.length === 0) {
            return errorResult(
              'XML_INVALID',
              'The xmlns prefix declaration is empty.'
            );
          }
          const value = decodeXmlAttribute(
            text.slice(raw.valueStart, raw.valueEnd)
          );
          if (!value.ok) {
            return value;
          }
          scope.set(prefix, value.value);
        }
      }
      const resolvedName = resolveQName(name.name, scope, false);
      if (!resolvedName.ok) {
        return resolvedName;
      }
      if (stack.length === 0) {
        if (document.seenElement) {
          return errorResult(
            'XML_INVALID',
            'An XML document must have exactly one root element.'
          );
        }
        document.seenElement = true;
      }
      if (stack.length + 1 > limits.maxXmlDepth) {
        return errorResult(
          'LIMIT_EXCEEDED',
          `XML depth exceeds maxXmlDepth (${limits.maxXmlDepth}).`
        );
      }
      const element: XmlElement = {
        qname: name.name,
        ...resolvedName.value,
        start,
        end: cursor,
        startTagEnd: cursor,
        endTagStart: cursor,
        contentStart: cursor,
        contentEnd: cursor,
        selfClosing,
        depth: stack.length,
        attributes: [],
        children: [],
        textSegments: [],
      };
      const seenAttributeNames = new Set<string>();
      for (const raw of rawAttributes) {
        const value = decodeXmlAttribute(
          text.slice(raw.valueStart, raw.valueEnd)
        );
        if (!value.ok) {
          return value;
        }
        const attributeName = resolveQName(raw.qname, scope, true);
        if (!attributeName.ok) {
          return attributeName;
        }
        const duplicateKey = `${attributeName.value.namespaceUri}\u0000${attributeName.value.localName}`;
        if (seenAttributeNames.has(duplicateKey)) {
          return errorResult(
            'XML_INVALID',
            `Duplicate attribute ${raw.qname}.`
          );
        }
        seenAttributeNames.add(duplicateKey);
        element.attributes.push({
          qname: raw.qname,
          ...attributeName.value,
          value: value.value,
          valueStart: raw.valueStart,
          valueEnd: raw.valueEnd,
          quote: raw.quote,
          start: raw.start,
          end: raw.end,
        });
      }
      const parent = stack.at(-1);
      if (parent) {
        parent.element.children.push(element);
      } else {
        document.root = element;
      }
      elements.push(element);
      if (elements.length > limits.maxCollectionItems) {
        return errorResult(
          'LIMIT_EXCEEDED',
          'XML element count exceeds maxCollectionItems.'
        );
      }
      if (!selfClosing) {
        stack.push({element, scope});
      } else {
        element.endTagStart = cursor;
        element.contentEnd = cursor;
      }
      index = cursor;
    }
  } catch {
    return errorResult('XML_INVALID', 'XML parsing failed.');
  }

  if (stack.length > 0) {
    const open = stack.at(-1)!.element;
    return errorResult('XML_INVALID', `Element <${open.qname}> is not closed.`);
  }
  if (!document.root) {
    return errorResult('XML_INVALID', 'The XML document has no root element.');
  }
  return ok({
    source: bytes,
    text,
    encoding: detected.info,
    stringToByte: buildByteMap(text, detected.info),
    root: document.root,
    elements,
    diagnostics,
  });
}

function decodeSegment(
  sourceText: string,
  segment: XmlTextSegment
): Result<string> {
  return segment.kind === 'cdata'
    ? ok(sourceText.slice(segment.start, segment.end))
    : decodeXmlText(sourceText.slice(segment.start, segment.end));
}

export function xmlTextContent(
  element: XmlElement,
  document: XmlDocument
): Result<string> {
  const parts: Array<string> = [];
  const visit = (node: XmlElement): Result<void> => {
    const items: Array<
      | {kind: 'text'; start: number; end: number}
      | {kind: 'element'; start: number; element: XmlElement}
    > = [
      ...node.textSegments.map((segment) => ({
        kind: 'text' as const,
        start: segment.start,
        end: segment.end,
      })),
      ...node.children.map((child) => ({
        kind: 'element' as const,
        start: child.start,
        element: child,
      })),
    ].sort((left, right) => left.start - right.start);
    for (const item of items) {
      if (item.kind === 'element') {
        const result = visit(item.element);
        if (!result.ok) {
          return result;
        }
      } else {
        const segment = node.textSegments.find(
          (candidate) =>
            candidate.start === item.start && candidate.end === item.end
        );
        if (!segment) {
          continue;
        }
        const decoded = decodeSegment(document.text, segment);
        if (!decoded.ok) {
          return decoded;
        }
        parts.push(decoded.value);
      }
    }
    return ok(undefined);
  };
  const visited = visit(element);
  return visited.ok ? ok(parts.join('')) : visited;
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

export function replaceXmlStringRange(
  document: XmlDocument,
  start: number,
  end: number,
  replacement: string
): Result<Uint8Array> {
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start ||
    end > document.text.length
  ) {
    return errorResult(
      'XML_RANGE_INVALID',
      'String range is outside the decoded XML text.'
    );
  }
  const byteStart = document.stringToByte[start]!;
  const byteEnd = document.stringToByte[end]!;
  const encoded =
    document.encoding.name === 'utf8'
      ? encodeUtf8(replacement)
      : encodeUtf16(replacement, document.encoding.name === 'utf16le');
  const output = new Uint8Array(
    document.source.length - (byteEnd - byteStart) + encoded.length
  );
  output.set(document.source.subarray(0, byteStart), 0);
  output.set(encoded, byteStart);
  output.set(document.source.subarray(byteEnd), byteStart + encoded.length);
  return ok(output);
}
