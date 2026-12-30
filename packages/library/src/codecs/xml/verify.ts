import type {Result} from '../../core/contracts/model.ts';
import type {
  XmlAttribute,
  XmlDocument,
  XmlElement,
  XmlTextSegment,
} from './types.ts';

import {diagnosticError, ok} from '../../core/contracts/result.ts';
import {decodeXmlAttribute, decodeXmlText} from './text.ts';

export interface XmlCanonicalAttribute {
  name: string;
  value: string;
}

export interface XmlCanonicalElement {
  name: string;
  attributes: Array<XmlCanonicalAttribute>;
  content: Array<XmlCanonicalElement | string>;
}

function expandedName(namespaceUri: string, localName: string): string {
  return `${namespaceUri}\u0000${localName}`;
}

function isNamespaceDeclaration(attribute: XmlAttribute): boolean {
  return attribute.qname === 'xmlns' || attribute.qname.startsWith('xmlns:');
}

function attributeValueOutsideRange(
  attribute: XmlAttribute,
  xmlDocument: XmlDocument,
  removedStart: number,
  removedEnd: number
): Result<string> {
  const cutStart = Math.max(removedStart, attribute.valueStart);
  const cutEnd = Math.min(removedEnd, attribute.valueEnd);
  if (cutStart >= cutEnd) {
    return ok(attribute.value);
  }
  const raw =
    xmlDocument.text.slice(attribute.valueStart, cutStart) +
    xmlDocument.text.slice(cutEnd, attribute.valueEnd);
  return decodeXmlAttribute(raw);
}

function textValueOutsideRange(
  segment: XmlTextSegment,
  xmlDocument: XmlDocument,
  removedStart: number,
  removedEnd: number
): Result<string> {
  const cutStart = Math.max(removedStart, segment.start);
  const cutEnd = Math.min(removedEnd, segment.end);
  const raw =
    cutStart < cutEnd
      ? xmlDocument.text.slice(segment.start, cutStart) +
        xmlDocument.text.slice(cutEnd, segment.end)
      : xmlDocument.text.slice(segment.start, segment.end);
  return segment.kind === 'cdata' ? ok(raw) : decodeXmlText(raw);
}

function canonicalElement(
  element: XmlElement,
  xmlDocument: XmlDocument,
  removedStart: number,
  removedEnd: number
): Result<XmlCanonicalElement> {
  const attributes: Array<XmlCanonicalAttribute> = [];
  for (const attribute of element.attributes) {
    if (isNamespaceDeclaration(attribute)) {
      continue;
    }
    const value = attributeValueOutsideRange(
      attribute,
      xmlDocument,
      removedStart,
      removedEnd
    );
    if (!value.ok) {
      return diagnosticError(value.error);
    }
    attributes.push({
      name: expandedName(attribute.namespaceUri, attribute.localName),
      value: value.value,
    });
  }
  attributes.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  );
  const content: Array<XmlCanonicalElement | string> = [];
  let pendingText: Array<string> = [];
  const flushText = (): void => {
    if (pendingText.length > 0) {
      content.push(pendingText.join(''));
      pendingText = [];
    }
  };
  let segmentIndex = 0;
  let childIndex = 0;
  while (
    segmentIndex < element.textSegments.length ||
    childIndex < element.children.length
  ) {
    const segment = element.textSegments[segmentIndex];
    const child = element.children[childIndex];
    if (
      child !== undefined &&
      (segment === undefined || child.start < segment.start)
    ) {
      const canonicalChild = canonicalElement(
        child,
        xmlDocument,
        removedStart,
        removedEnd
      );
      if (!canonicalChild.ok) {
        return canonicalChild;
      }
      flushText();
      content.push(canonicalChild.value);
      childIndex += 1;
      continue;
    }
    if (segment === undefined) {
      break;
    }
    const text = textValueOutsideRange(
      segment,
      xmlDocument,
      removedStart,
      removedEnd
    );
    if (!text.ok) {
      return diagnosticError(text.error);
    }
    if (text.value.length > 0) {
      pendingText.push(text.value);
    }
    segmentIndex += 1;
  }
  flushText();
  return ok({
    name: expandedName(element.namespaceUri, element.localName),
    attributes,
    content,
  });
}

export function canonicalXmlElementOutsideRange(
  element: XmlElement,
  xmlDocument: XmlDocument,
  removedStart: number,
  removedEnd: number
): Result<XmlCanonicalElement> {
  return canonicalElement(element, xmlDocument, removedStart, removedEnd);
}

export function canonicalXmlEquals(
  left: XmlCanonicalElement,
  right: XmlCanonicalElement
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
