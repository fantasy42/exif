import type {Diagnostic, Limits, Result} from '../core/model.ts';
import type {XmlDocument, XmlElement} from './xml-types.ts';

import {warning} from '../core/diagnostics.ts';
import {DEFAULT_LIMITS} from '../core/limits.ts';
import {errorResult, ok} from '../core/result.ts';
import {
  decodeUtf16,
  decodeUtf8,
  encodeUtf16,
  encodeUtf8,
} from '../core/values.ts';
import {
  buildXmlByteMap,
  checkXmlDeclaredEncoding,
  detectXmlEncoding,
} from './xml-encoding.ts';
import {
  containsInvalidXmlCharacter,
  decodeXmlAttribute,
  decodeXmlText,
  isXmlNcName,
  readXmlName,
} from './xml-text.ts';
import {
  canonicalXmlElementOutsideRange,
  canonicalXmlEquals,
} from './xml-verify.ts';

export const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';
export const XMLNS_NAMESPACE = 'http://www.w3.org/2000/xmlns/';
export const XINCLUDE_NAMESPACE = 'http://www.w3.org/2001/XInclude';

export type {
  XmlAttribute,
  XmlDocument,
  XmlElement,
  XmlEncodingInfo,
  XmlTextSegment,
} from './xml-types.ts';

export {
  decodeXmlAttribute,
  decodeXmlText,
  escapeXmlAttribute,
  escapeXmlText,
} from './xml-text.ts';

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
    if (!isXmlNcName(qname)) {
      return errorResult(
        'XML_INVALID',
        `Qualified name "${qname}" is malformed.`
      );
    }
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
  if (!isXmlNcName(prefix) || !isXmlNcName(localName)) {
    return errorResult(
      'XML_INVALID',
      `Qualified name "${qname}" is malformed.`
    );
  }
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
  const detected = detectXmlEncoding(bytes);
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
  if (containsInvalidXmlCharacter(text)) {
    return errorResult(
      'XML_INVALID',
      'XML contains a character outside the XML character range.'
    );
  }
  const declared = checkXmlDeclaredEncoding(text, detected.info);
  if (!declared.ok) {
    return declared;
  }
  const diagnostics: Array<Diagnostic> = [];
  const elements: Array<XmlElement> = [];
  const stack: Array<MutableElement> = [];
  const xmlDocument: {
    root?: XmlElement;
    seenElement: boolean;
  } = {seenElement: false};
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
        const name = readXmlName(text, index + 2);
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
      const name = readXmlName(text, index + 1);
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
        const attrName = readXmlName(text, cursor);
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
      if (resolvedName.value.namespaceUri === XINCLUDE_NAMESPACE) {
        return errorResult(
          'XML_XINCLUDE_FORBIDDEN',
          'XInclude elements are forbidden.'
        );
      }
      if (stack.length === 0) {
        if (xmlDocument.seenElement) {
          return errorResult(
            'XML_INVALID',
            'An XML document must have exactly one root element.'
          );
        }
        xmlDocument.seenElement = true;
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
        if (attributeName.value.namespaceUri === XINCLUDE_NAMESPACE) {
          return errorResult(
            'XML_XINCLUDE_FORBIDDEN',
            'XInclude attributes are forbidden.'
          );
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
        xmlDocument.root = element;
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
  if (!xmlDocument.root) {
    return errorResult('XML_INVALID', 'The XML document has no root element.');
  }
  return ok({
    source: bytes,
    text,
    encoding: detected.info,
    stringToByte: buildXmlByteMap(text, detected.info),
    root: xmlDocument.root,
    elements,
    diagnostics,
    limits,
  });
}

function decodeSegment(
  sourceText: string,
  segment: {kind: 'text' | 'cdata'; start: number; end: number}
): Result<string> {
  return segment.kind === 'cdata'
    ? ok(sourceText.slice(segment.start, segment.end))
    : decodeXmlText(sourceText.slice(segment.start, segment.end));
}

export function xmlTextContent(
  element: XmlElement,
  xmlDocument: XmlDocument
): Result<string> {
  const parts: Array<string> = [];
  const visit = (node: XmlElement): Result<void> => {
    let segmentIndex = 0;
    let childIndex = 0;
    while (
      segmentIndex < node.textSegments.length ||
      childIndex < node.children.length
    ) {
      const segment = node.textSegments[segmentIndex];
      const child = node.children[childIndex];
      if (
        child !== undefined &&
        (segment === undefined || child.start < segment.start)
      ) {
        const result = visit(child);
        if (!result.ok) {
          return result;
        }
        childIndex += 1;
        continue;
      }
      if (segment === undefined) {
        break;
      }
      const decoded = decodeSegment(xmlDocument.text, segment);
      if (!decoded.ok) {
        return decoded;
      }
      parts.push(decoded.value);
      segmentIndex += 1;
    }
    return ok(undefined);
  };
  const visited = visit(element);
  return visited.ok ? ok(parts.join('')) : visited;
}

export function replaceXmlStringRange(
  xmlDocument: XmlDocument,
  start: number,
  end: number,
  replacement: string
): Result<Uint8Array> {
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start ||
    end > xmlDocument.text.length
  ) {
    return errorResult(
      'XML_RANGE_INVALID',
      'String range is outside the decoded XML text.'
    );
  }
  const byteStart = xmlDocument.stringToByte[start]!;
  const byteEnd = xmlDocument.stringToByte[end]!;
  const encoded =
    xmlDocument.encoding.name === 'utf8'
      ? encodeUtf8(replacement)
      : encodeUtf16(replacement, xmlDocument.encoding.name === 'utf16le');
  const output = new Uint8Array(
    xmlDocument.source.length - (byteEnd - byteStart) + encoded.length
  );
  output.set(xmlDocument.source.subarray(0, byteStart), 0);
  output.set(encoded, byteStart);
  output.set(xmlDocument.source.subarray(byteEnd), byteStart + encoded.length);
  const reparsed = parseXml(output, xmlDocument.limits);
  if (!reparsed.ok) {
    return errorResult(
      'XML_EDIT_VERIFY_FAILED',
      `Edited XML does not parse: ${reparsed.error.message}`
    );
  }
  const expectedText =
    xmlDocument.text.slice(0, start) +
    replacement +
    xmlDocument.text.slice(end);
  if (reparsed.value.text !== expectedText) {
    return errorResult(
      'XML_EDIT_VERIFY_FAILED',
      'Edited XML text does not match the requested range replacement.'
    );
  }
  const originalTree = canonicalXmlElementOutsideRange(
    xmlDocument.root,
    xmlDocument,
    start,
    end
  );
  if (!originalTree.ok) {
    return errorResult(
      'XML_EDIT_VERIFY_FAILED',
      `The original XML tree cannot be compared around the edit: ${originalTree.error.message}`
    );
  }
  const editedTree = canonicalXmlElementOutsideRange(
    reparsed.value.root,
    reparsed.value,
    start,
    start + replacement.length
  );
  if (!editedTree.ok) {
    return errorResult(
      'XML_EDIT_VERIFY_FAILED',
      `The edited XML tree cannot be compared around the edit: ${editedTree.error.message}`
    );
  }
  if (!canonicalXmlEquals(originalTree.value, editedTree.value)) {
    return errorResult(
      'XML_EDIT_VERIFY_FAILED',
      'Edited XML changes expanded names or values outside the replaced range.'
    );
  }
  return ok(output);
}

export function spliceXmlStringRange(
  xmlDocument: XmlDocument,
  start: number,
  end: number,
  replacement: string
): Result<Uint8Array> {
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start ||
    end > xmlDocument.text.length
  ) {
    return errorResult(
      'XML_RANGE_INVALID',
      'String range is outside the decoded XML text.'
    );
  }
  const byteStart = xmlDocument.stringToByte[start]!;
  const byteEnd = xmlDocument.stringToByte[end]!;
  const encoded =
    xmlDocument.encoding.name === 'utf8'
      ? encodeUtf8(replacement)
      : encodeUtf16(replacement, xmlDocument.encoding.name === 'utf16le');
  const output = new Uint8Array(
    xmlDocument.source.length - (byteEnd - byteStart) + encoded.length
  );
  output.set(xmlDocument.source.subarray(0, byteStart), 0);
  output.set(encoded, byteStart);
  output.set(xmlDocument.source.subarray(byteEnd), byteStart + encoded.length);
  return ok(output);
}
