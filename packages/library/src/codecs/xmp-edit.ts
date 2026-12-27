import type {Limits, Result} from '../core/model.ts';
import type {XmlAttribute, XmlDocument, XmlElement} from './xml.ts';
import type {XmpDocument, XmpProperty, XmpValueNode} from './xmp.ts';

import {errorResult, ok} from '../core/result.ts';
import {canonicalJson} from '../core/canonical.ts';
import {escapeXmlAttribute, spliceXmlStringRange} from './xml.ts';
import {parseXmp, RDF_NAMESPACE} from './xmp.ts';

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
  document: XmpDocument
): Array<CanonicalXmpProperty> {
  return document.properties.map((property) => ({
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
  document: XmlDocument,
  element: XmlElement
): XmlElement | undefined {
  return document.elements
    .filter(
      (candidate) =>
        candidate.namespaceUri === RDF_NAMESPACE &&
        candidate.localName === 'Description' &&
        isInside(element, candidate)
    )
    .sort((left, right) => right.depth - left.depth)[0];
}

export function xmpRdfElement(document: XmlDocument): XmlElement | undefined {
  return document.elements.find(
    (element) =>
      element.namespaceUri === RDF_NAMESPACE && element.localName === 'RDF'
  );
}

export function xmpPrefixForNamespace(
  document: XmlDocument,
  element: XmlElement | undefined,
  namespaceUri: string
): string | undefined {
  if (namespaceUri === RDF_NAMESPACE) {
    const rdf = xmpRdfElement(document);
    if (rdf) {
      const colon = rdf.qname.indexOf(':');
      return colon === -1 ? '' : rdf.qname.slice(0, colon);
    }
  }
  const scopes = element
    ? document.elements
        .filter((candidate) => isInside(element, candidate))
        .sort((left, right) => right.depth - left.depth)
    : [...document.elements].sort((left, right) => right.depth - left.depth);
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
  document: XmlDocument,
  element: XmlElement | undefined,
  prefix: string
): string | undefined {
  const scopes = element
    ? document.elements
        .filter((candidate) => isInside(element, candidate))
        .sort((left, right) => right.depth - left.depth)
    : [...document.elements].sort((left, right) => right.depth - left.depth);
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
  document: XmlDocument,
  start: number,
  end: number,
  replacement: string,
  expected: ReadonlyArray<CanonicalXmpProperty>,
  limits: Limits
): Result<Uint8Array> {
  const spliced = spliceXmlStringRange(document, start, end, replacement);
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
  document: XmpDocument,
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
  const expected = canonicalXmpProperties(document);
  const target = expected[propertyIndex];
  if (!target) {
    return errorResult(
      'XMP_EDIT_BLOCKED',
      'XMP property index is out of range.'
    );
  }
  target.node = expectedNode;
  if (element.selfClosing) {
    const open = document.xml.text.slice(
      element.start,
      element.startTagEnd - 2
    );
    return spliceAndVerify(
      document.xml,
      element.start,
      element.end,
      `${open}>${innerXml}</${element.qname}>`,
      expected,
      limits
    );
  }
  return spliceAndVerify(
    document.xml,
    element.contentStart,
    element.contentEnd,
    innerXml,
    expected,
    limits
  );
}

export function replaceXmpPropertyWithElement(
  document: XmpDocument,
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
  const expected = canonicalXmpProperties(document);
  const target = expected[propertyIndex];
  if (!target) {
    return errorResult(
      'XMP_EDIT_BLOCKED',
      'XMP property index is out of range.'
    );
  }
  target.node = expectedNode;
  return spliceAndVerify(
    document.xml,
    element.start,
    element.end,
    elementXml,
    expected,
    limits
  );
}

export function removeXmpProperty(
  document: XmpDocument,
  property: XmpProperty,
  propertyIndex: number,
  limits: Limits
): Result<Uint8Array> {
  const expected = canonicalXmpProperties(document);
  expected.splice(propertyIndex, 1);
  const attribute = xmpPropertyAttribute(property);
  if (attribute) {
    let start = attribute.start;
    if (start > 0 && /\s/u.test(document.xml.text[start - 1]!)) {
      start -= 1;
    }
    return spliceAndVerify(
      document.xml,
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
    document.xml,
    element.start,
    element.end,
    '',
    expected,
    limits
  );
}

export function removeXmpNodeElement(
  document: XmpDocument,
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
  const expected = canonicalXmpProperties(document);
  const target = expected[propertyIndex];
  if (!target?.node.children?.[nodeIndex]) {
    return errorResult('XMP_EDIT_BLOCKED', 'XMP container item is missing.');
  }
  target.node.children.splice(nodeIndex, 1);
  return spliceAndVerify(
    document.xml,
    element.start,
    element.end,
    '',
    expected,
    limits
  );
}

function insertIntoElement(
  document: XmlDocument,
  element: XmlElement,
  xml: string
): Result<Uint8Array> {
  if (element.selfClosing) {
    const open = document.text.slice(element.start, element.startTagEnd - 2);
    return spliceXmlStringRange(
      document,
      element.start,
      element.end,
      `${open}>${xml}</${element.qname}>`
    );
  }
  return spliceXmlStringRange(
    document,
    element.contentStart,
    element.contentEnd,
    `${document.text.slice(element.contentStart, element.contentEnd)}${xml}`
  );
}

export function insertXmpProperty(
  document: XmpDocument,
  description: XmlElement,
  propertyXml: string,
  expectedNode: CanonicalXmpNode,
  limits: Limits
): Result<Uint8Array> {
  const original = canonicalXmpProperties(document);
  const inserted = insertIntoElement(document.xml, description, propertyXml);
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
  document: XmpDocument,
  description: XmlElement,
  prefix: string,
  namespaceUri: string,
  limits: Limits
): Result<Uint8Array> {
  if (prefix.length === 0) {
    return ok(document.xml.source.slice());
  }
  const position = description.start + 1 + description.qname.length;
  const declaration = ` xmlns:${prefix}="${escapeXmlAttribute(namespaceUri, '"')}"`;
  const spliced = spliceXmlStringRange(
    document.xml,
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
      canonicalXmpProperties(document)
    )
  ) {
    return errorResult(
      'XMP_EDIT_VERIFY_FAILED',
      'Adding an XMP namespace declaration changed property values.'
    );
  }
  return spliced;
}
