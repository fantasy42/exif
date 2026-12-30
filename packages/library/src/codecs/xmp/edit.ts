import type {Limits, Result} from '../../core/contracts/model.ts';
import type {XmlAttribute, XmlDocument, XmlElement} from '../xml/index.ts';
import type {XmpDocument, XmpProperty, XmpValueNode} from './packet.ts';

import {errorResult, ok} from '../../core/contracts/result.ts';
import {canonicalJson} from '../../core/primitives/canonical.ts';
import {escapeXmlAttribute, spliceXmlStringRange} from '../xml/index.ts';
import {parseXmp, RDF_NAMESPACE} from './packet.ts';

export interface CanonicalXmpNode {
  kind: string;
  namespaceUri: string;
  localName: string;
  lang?: string;
  text?: string;
  uri?: string;
  children?: Array<CanonicalXmpNode>;
}

export interface CanonicalXmpProperty {
  namespaceUri: string;
  localName: string;
  form: 'attribute' | 'element';
  node: CanonicalXmpNode;
}

export function canonicalXmpNode(node: XmpValueNode): CanonicalXmpNode {
  return {
    kind: node.kind,
    namespaceUri: node.name.namespaceUri,
    localName: node.name.localName,
    ...(node.lang === undefined ? null : {lang: node.lang}),
    ...(node.text === undefined ? null : {text: node.text}),
    ...(node.uri === undefined ? null : {uri: node.uri}),
    ...(node.children === undefined
      ? null
      : {children: node.children.map(canonicalXmpNode)}),
  };
}

export function canonicalXmpProperties(
  xmlDocument: XmpDocument
): Array<CanonicalXmpProperty> {
  return xmlDocument.properties.map((property) => ({
    namespaceUri: property.name.namespaceUri,
    localName: property.name.localName,
    form: property.form,
    node: canonicalXmpNode(property.value),
  }));
}

function canonicalEqual(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function verifyExpected(
  bytes: Uint8Array,
  expected: ReadonlyArray<CanonicalXmpProperty>,
  limits: Limits
): Result<XmpDocument> {
  const parsed = parseXmp(bytes, limits);
  if (!parsed.ok) {
    return parsed;
  }
  if (!canonicalEqual(canonicalXmpProperties(parsed.value), expected)) {
    return errorResult(
      'XMP_EDIT_VERIFY_FAILED',
      'Edited XMP does not preserve the expected properties around the change.'
    );
  }
  return parsed;
}

export function xmpPropertyElement(
  property: XmpProperty
): XmlElement | undefined {
  return property.form === 'element'
    ? property.value.source?.element
    : undefined;
}

export function xmpPropertyAttribute(
  property: XmpProperty
): XmlAttribute | undefined {
  return property.form === 'attribute'
    ? property.value.source?.attribute
    : undefined;
}

function isInside(element: XmlElement, candidate: XmlElement): boolean {
  return (
    candidate.start <= element.start &&
    candidate.end >= element.end &&
    candidate.depth <= element.depth
  );
}

export function xmpDescriptionFor(
  xmlDocument: XmlDocument,
  element: XmlElement
): XmlElement | undefined {
  return xmlDocument.elements
    .filter(
      (candidate) =>
        candidate.namespaceUri === RDF_NAMESPACE &&
        candidate.localName === 'Description' &&
        isInside(element, candidate)
    )
    .sort((left, right) => right.depth - left.depth)[0];
}

export function xmpRdfElement(
  xmlDocument: XmlDocument
): XmlElement | undefined {
  return xmlDocument.elements.find(
    (element) =>
      element.namespaceUri === RDF_NAMESPACE && element.localName === 'RDF'
  );
}

export function xmpPrefixForNamespace(
  xmlDocument: XmlDocument,
  element: XmlElement | undefined,
  namespaceUri: string
): string | undefined {
  if (namespaceUri === RDF_NAMESPACE) {
    const rdf = xmpRdfElement(xmlDocument);
    if (rdf) {
      const colon = rdf.qname.indexOf(':');
      return colon === -1 ? '' : rdf.qname.slice(0, colon);
    }
  }
  const scopes = element
    ? xmlDocument.elements
        .filter((candidate) => isInside(element, candidate))
        .sort((left, right) => right.depth - left.depth)
    : [...xmlDocument.elements].sort((left, right) => right.depth - left.depth);
  for (const scopeElement of scopes) {
    for (const attribute of scopeElement.attributes) {
      if (
        attribute.qname === 'xmlns' &&
        attribute.namespaceUri === 'http://www.w3.org/2000/xmlns/'
      ) {
        if (attribute.value === namespaceUri) {
          return '';
        }
      } else if (attribute.qname.startsWith('xmlns:')) {
        if (attribute.value === namespaceUri) {
          return attribute.qname.slice(6);
        }
      }
    }
  }
  return undefined;
}

export function xmpNamespaceForPrefix(
  xmlDocument: XmlDocument,
  element: XmlElement | undefined,
  prefix: string
): string | undefined {
  const scopes = element
    ? xmlDocument.elements
        .filter((candidate) => isInside(element, candidate))
        .sort((left, right) => right.depth - left.depth)
    : [...xmlDocument.elements].sort((left, right) => right.depth - left.depth);
  for (const scopeElement of scopes) {
    for (const attribute of scopeElement.attributes) {
      if (prefix === '' && attribute.qname === 'xmlns') {
        return attribute.value;
      }
      if (prefix !== '' && attribute.qname === `xmlns:${prefix}`) {
        return attribute.value;
      }
    }
  }
  return undefined;
}

export function qnameFor(
  prefix: string | undefined,
  localName: string
): string {
  return prefix === undefined || prefix.length === 0
    ? localName
    : `${prefix}:${localName}`;
}

function spliceAndVerify(
  xmlDocument: XmlDocument,
  start: number,
  end: number,
  replacement: string,
  expected: ReadonlyArray<CanonicalXmpProperty>,
  limits: Limits
): Result<Uint8Array> {
  const spliced = spliceXmlStringRange(xmlDocument, start, end, replacement);
  if (!spliced.ok) {
    return spliced;
  }
  const verified = verifyExpected(spliced.value, expected, limits);
  if (!verified.ok) {
    return verified;
  }
  return spliced;
}

export function replaceXmpPropertyContent(
  xmlDocument: XmpDocument,
  property: XmpProperty,
  propertyIndex: number,
  innerXml: string,
  expectedNode: CanonicalXmpNode,
  limits: Limits
): Result<Uint8Array> {
  const element = xmpPropertyElement(property);
  if (!element) {
    return errorResult(
      'XMP_EDIT_BLOCKED',
      'Only element-form XMP properties can carry this value form.'
    );
  }
  const expected = canonicalXmpProperties(xmlDocument);
  const target = expected[propertyIndex];
  if (!target) {
    return errorResult(
      'XMP_EDIT_BLOCKED',
      'XMP property index is out of range.'
    );
  }
  target.node = expectedNode;
  if (element.selfClosing) {
    const open = xmlDocument.xml.text.slice(
      element.start,
      element.startTagEnd - 2
    );
    return spliceAndVerify(
      xmlDocument.xml,
      element.start,
      element.end,
      `${open}>${innerXml}</${element.qname}>`,
      expected,
      limits
    );
  }
  return spliceAndVerify(
    xmlDocument.xml,
    element.contentStart,
    element.contentEnd,
    innerXml,
    expected,
    limits
  );
}

export function replaceXmpPropertyWithElement(
  xmlDocument: XmpDocument,
  property: XmpProperty,
  propertyIndex: number,
  elementXml: string,
  expectedNode: CanonicalXmpNode,
  limits: Limits
): Result<Uint8Array> {
  const element = xmpPropertyElement(property);
  if (!element) {
    return errorResult(
      'XMP_EDIT_BLOCKED',
      'XMP property is not in element form.'
    );
  }
  const expected = canonicalXmpProperties(xmlDocument);
  const target = expected[propertyIndex];
  if (!target) {
    return errorResult(
      'XMP_EDIT_BLOCKED',
      'XMP property index is out of range.'
    );
  }
  target.node = expectedNode;
  return spliceAndVerify(
    xmlDocument.xml,
    element.start,
    element.end,
    elementXml,
    expected,
    limits
  );
}

export function removeXmpProperty(
  xmlDocument: XmpDocument,
  property: XmpProperty,
  propertyIndex: number,
  limits: Limits
): Result<Uint8Array> {
  const expected = canonicalXmpProperties(xmlDocument);
  expected.splice(propertyIndex, 1);
  const attribute = xmpPropertyAttribute(property);
  if (attribute) {
    let start = attribute.start;
    if (start > 0 && /\s/u.test(xmlDocument.xml.text[start - 1]!)) {
      start -= 1;
    }
    return spliceAndVerify(
      xmlDocument.xml,
      start,
      attribute.end,
      '',
      expected,
      limits
    );
  }
  const element = xmpPropertyElement(property);
  if (!element) {
    return errorResult('XMP_EDIT_BLOCKED', 'XMP property has no XML source.');
  }
  return spliceAndVerify(
    xmlDocument.xml,
    element.start,
    element.end,
    '',
    expected,
    limits
  );
}

export function removeXmpNodeElement(
  xmlDocument: XmpDocument,
  property: XmpProperty,
  propertyIndex: number,
  nodeIndex: number,
  limits: Limits
): Result<Uint8Array> {
  const node = property.value.children?.[nodeIndex];
  const element = node?.source?.element;
  if (!node || !element) {
    return errorResult(
      'XMP_EDIT_BLOCKED',
      'XMP container item has no XML source element.'
    );
  }
  const expected = canonicalXmpProperties(xmlDocument);
  const target = expected[propertyIndex];
  if (!target?.node.children?.[nodeIndex]) {
    return errorResult('XMP_EDIT_BLOCKED', 'XMP container item is missing.');
  }
  target.node.children.splice(nodeIndex, 1);
  return spliceAndVerify(
    xmlDocument.xml,
    element.start,
    element.end,
    '',
    expected,
    limits
  );
}

function insertIntoElement(
  xmlDocument: XmlDocument,
  element: XmlElement,
  xml: string
): Result<Uint8Array> {
  if (element.selfClosing) {
    const open = xmlDocument.text.slice(element.start, element.startTagEnd - 2);
    return spliceXmlStringRange(
      xmlDocument,
      element.start,
      element.end,
      `${open}>${xml}</${element.qname}>`
    );
  }
  return spliceXmlStringRange(
    xmlDocument,
    element.contentStart,
    element.contentEnd,
    `${xmlDocument.text.slice(element.contentStart, element.contentEnd)}${xml}`
  );
}

export function insertXmpProperty(
  xmlDocument: XmpDocument,
  description: XmlElement,
  propertyXml: string,
  expectedNode: CanonicalXmpNode,
  limits: Limits
): Result<Uint8Array> {
  const original = canonicalXmpProperties(xmlDocument);
  const inserted = insertIntoElement(xmlDocument.xml, description, propertyXml);
  if (!inserted.ok) {
    return inserted;
  }
  const parsed = parseXmp(inserted.value, limits);
  if (!parsed.ok) {
    return parsed;
  }
  const actual = canonicalXmpProperties(parsed.value);
  if (actual.length !== original.length + 1) {
    return errorResult(
      'XMP_EDIT_VERIFY_FAILED',
      'Inserted XMP property did not produce exactly one new property.'
    );
  }
  let removed = false;
  const matched: Array<CanonicalXmpProperty> = [];
  for (const property of actual) {
    if (
      !removed &&
      property.namespaceUri === expectedNode.namespaceUri &&
      property.localName === expectedNode.localName &&
      canonicalEqual(property.node, expectedNode)
    ) {
      removed = true;
      continue;
    }
    matched.push(property);
  }
  if (!removed || !canonicalEqual(matched, original)) {
    return errorResult(
      'XMP_EDIT_VERIFY_FAILED',
      'Inserted XMP property changed other properties or has an unexpected value.'
    );
  }
  return inserted;
}

export function addXmpNamespaceDeclaration(
  xmlDocument: XmpDocument,
  description: XmlElement,
  prefix: string,
  namespaceUri: string,
  limits: Limits
): Result<Uint8Array> {
  if (prefix.length === 0) {
    return ok(xmlDocument.xml.source.slice());
  }
  const position = description.start + 1 + description.qname.length;
  const declaration = ` xmlns:${prefix}="${escapeXmlAttribute(namespaceUri, '"')}"`;
  const spliced = spliceXmlStringRange(
    xmlDocument.xml,
    position,
    position,
    declaration
  );
  if (!spliced.ok) {
    return spliced;
  }
  const parsed = parseXmp(spliced.value, limits);
  if (!parsed.ok) {
    return parsed;
  }
  if (
    !canonicalEqual(
      canonicalXmpProperties(parsed.value),
      canonicalXmpProperties(xmlDocument)
    )
  ) {
    return errorResult(
      'XMP_EDIT_VERIFY_FAILED',
      'Adding an XMP namespace declaration changed property values.'
    );
  }
  return spliced;
}
