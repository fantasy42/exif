import type {
  Diagnostic,
  Limits,
  RawValue,
  Result,
} from '../../core/contracts/model.ts';
import type {XmlAttribute, XmlDocument, XmlElement} from '../xml/index.ts';

import {errorResult, ok} from '../../core/contracts/result.ts';
import {DEFAULT_LIMITS} from '../../core/primitives/limits.ts';
import {
  XINCLUDE_NAMESPACE,
  XMLNS_NAMESPACE,
  XML_NAMESPACE,
  escapeXmlAttribute,
  escapeXmlText,
  parseXml,
  replaceXmlStringRange,
  xmlTextContent,
} from '../xml/index.ts';
import {containsInvalidXmlCharacter} from '../xml/index.ts';

export const RDF_NAMESPACE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
export const XMP_META_NAMESPACE = 'adobe:ns:meta/';

export interface XmpName {
  namespaceUri: string;
  localName: string;
  qname: string;
}

export type XmpNodeKind =
  | 'simple'
  | 'alt'
  | 'seq'
  | 'bag'
  | 'struct'
  | 'resource';

export interface XmpValueNode {
  kind: XmpNodeKind;
  name: XmpName;
  lang?: string;
  text?: string;
  uri?: string;
  raw: RawValue;
  children?: Array<XmpValueNode>;
  source?: {element?: XmlElement; attribute?: XmlAttribute};
}

export interface XmpProperty {
  name: XmpName;
  form: 'attribute' | 'element';
  value: XmpValueNode;
}

export interface XmpDocument {
  xml: XmlDocument;
  properties: Array<XmpProperty>;
  diagnostics: Array<Diagnostic>;
}

function nameOf(
  namespaceUri: string,
  localName: string,
  qname: string
): XmpName {
  return {namespaceUri, localName, qname};
}

function isRdf(
  node: {namespaceUri: string; localName: string},
  local: string
): boolean {
  return node.namespaceUri === RDF_NAMESPACE && node.localName === local;
}

function attribute(
  element: XmlElement,
  namespaceUri: string,
  localName: string
): XmlAttribute | undefined {
  return element.attributes.find(
    (candidate) =>
      candidate.namespaceUri === namespaceUri &&
      candidate.localName === localName
  );
}

function isNamespaceDeclaration(attribute: XmlAttribute): boolean {
  return (
    attribute.qname === 'xmlns' ||
    attribute.qname.startsWith('xmlns:') ||
    attribute.namespaceUri === 'http://www.w3.org/2000/xmlns/'
  );
}

function simpleNode(
  name: XmpName,
  element: XmlElement,
  text: string,
  lang: string | undefined
): XmpValueNode {
  return {
    kind: 'simple',
    name,
    ...(lang === undefined ? null : {lang}),
    text,
    raw: {
      type: 'xmp.simple',
      data: lang === undefined ? text : {lang, text},
      text,
    },
    source: {element},
  };
}

function attributeNode(attributeValue: XmlAttribute): XmpValueNode {
  const name = nameOf(
    attributeValue.namespaceUri,
    attributeValue.localName,
    attributeValue.qname
  );
  return {
    kind: 'simple',
    name,
    text: attributeValue.value,
    raw: {
      type: 'xmp.simple',
      data: attributeValue.value,
      text: attributeValue.value,
    },
    source: {attribute: attributeValue},
  };
}

function parseFieldProperties(
  description: XmlElement,
  xmlDocument: XmlDocument
): Result<Array<XmpValueNode>> {
  const result: Array<XmpValueNode> = [];
  for (const attributeValue of description.attributes) {
    if (
      isNamespaceDeclaration(attributeValue) ||
      attributeValue.namespaceUri === RDF_NAMESPACE ||
      attributeValue.namespaceUri === XML_NAMESPACE
    ) {
      continue;
    }
    result.push(attributeNode(attributeValue));
  }
  for (const child of description.children) {
    if (child.namespaceUri === RDF_NAMESPACE) {
      continue;
    }
    const parsed = parseValueNode(child, xmlDocument);
    if (!parsed.ok) {
      return parsed;
    }
    result.push(parsed.value);
  }
  return ok(result);
}

function parseValueNode(
  element: XmlElement,
  xmlDocument: XmlDocument
): Result<XmpValueNode> {
  const name = nameOf(element.namespaceUri, element.localName, element.qname);
  const lang = attribute(element, XML_NAMESPACE, 'lang')?.value;

  const resource = attribute(element, RDF_NAMESPACE, 'resource');
  if (resource) {
    return ok({
      kind: 'resource',
      name,
      uri: resource.value,
      raw: {type: 'xmp.resource', data: resource.value, text: resource.value},
      source: {element},
    });
  }

  const valueChild = element.children.find((child) => isRdf(child, 'value'));
  const descriptionChild = element.children.find((child) =>
    isRdf(child, 'Description')
  );
  const parseType = attribute(element, RDF_NAMESPACE, 'parseType')?.value;
  if (valueChild || descriptionChild || parseType === 'Resource') {
    const container = descriptionChild ?? element;
    const fields = parseFieldProperties(container, xmlDocument);
    if (!fields.ok) {
      return fields;
    }
    const children: Array<XmpValueNode> = [];
    if (valueChild) {
      const parsed = parseValueNode(valueChild, xmlDocument);
      if (!parsed.ok) {
        return parsed;
      }
      children.push(parsed.value);
    }
    for (const field of fields.value) {
      if (field.source?.element === valueChild) {
        continue;
      }
      children.push(field);
    }
    for (const child of element.children) {
      if (
        isRdf(child, 'value') ||
        isRdf(child, 'Description') ||
        child === descriptionChild
      ) {
        continue;
      }
      if (container === element) {
        continue;
      }
      const parsed = parseValueNode(child, xmlDocument);
      if (!parsed.ok) {
        return parsed;
      }
      children.push(parsed.value);
    }
    return ok({
      kind: 'struct',
      name,
      ...(lang === undefined ? null : {lang}),
      raw: {
        type: 'xmp.struct',
        data: children.map((child) => ({
          namespaceUri: child.name.namespaceUri,
          localName: child.name.localName,
          raw: child.raw,
        })),
      },
      children,
      source: {element},
    });
  }

  const container = element.children.find(
    (child) =>
      child.namespaceUri === RDF_NAMESPACE &&
      (child.localName === 'Alt' ||
        child.localName === 'Seq' ||
        child.localName === 'Bag')
  );
  if (container) {
    const kind =
      container.localName === 'Alt'
        ? 'alt'
        : container.localName === 'Seq'
          ? 'seq'
          : 'bag';
    const children: Array<XmpValueNode> = [];
    for (const li of container.children) {
      if (!isRdf(li, 'li')) {
        continue;
      }
      const parsed = parseValueNode(li, xmlDocument);
      if (!parsed.ok) {
        return parsed;
      }
      children.push(parsed.value);
    }
    return ok({
      kind,
      name,
      raw: {type: `xmp.${kind}`, data: children.map((child) => child.raw.data)},
      children,
      source: {element},
    });
  }

  if (element.children.length === 0) {
    const text = xmlTextContent(element, xmlDocument);
    if (!text.ok) {
      return text;
    }
    return ok(simpleNode(name, element, text.value, lang));
  }

  const children: Array<XmpValueNode> = [];
  for (const child of element.children) {
    const parsed = parseValueNode(child, xmlDocument);
    if (!parsed.ok) {
      return parsed;
    }
    children.push(parsed.value);
  }
  return ok({
    kind: 'struct',
    name,
    ...(lang === undefined ? null : {lang}),
    raw: {
      type: 'xmp.struct',
      data: children.map((child) => ({
        namespaceUri: child.name.namespaceUri,
        localName: child.name.localName,
        raw: child.raw,
      })),
    },
    children,
    source: {element},
  });
}

export function parseXmp(
  bytes: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<XmpDocument> {
  const xml = parseXml(bytes, limits);
  if (!xml.ok) {
    return xml;
  }
  const rdf = xml.value.elements.find((element) => isRdf(element, 'RDF'));
  if (!rdf) {
    return errorResult('XMP_INVALID', 'XMP packet has no rdf:RDF element.');
  }
  const properties: Array<XmpProperty> = [];
  for (const description of rdf.children) {
    if (!isRdf(description, 'Description')) {
      continue;
    }
    for (const attributeValue of description.attributes) {
      if (
        isNamespaceDeclaration(attributeValue) ||
        attributeValue.namespaceUri === RDF_NAMESPACE ||
        attributeValue.namespaceUri === XML_NAMESPACE
      ) {
        continue;
      }
      properties.push({
        name: nameOf(
          attributeValue.namespaceUri,
          attributeValue.localName,
          attributeValue.qname
        ),
        form: 'attribute',
        value: attributeNode(attributeValue),
      });
    }
    for (const child of description.children) {
      if (child.namespaceUri === RDF_NAMESPACE) {
        continue;
      }
      const value = parseValueNode(child, xml.value);
      if (!value.ok) {
        return value;
      }
      properties.push({
        name: value.value.name,
        form: 'element',
        value: value.value,
      });
    }
  }
  return ok({
    xml: xml.value,
    properties,
    diagnostics: [...xml.value.diagnostics],
  });
}

export function xmpValueLeaves(node: XmpValueNode): Array<XmpValueNode> {
  if (node.kind === 'simple') {
    return [node];
  }
  const leaves: Array<XmpValueNode> = [];
  for (const child of node.children ?? []) {
    leaves.push(...xmpValueLeaves(child));
  }
  return leaves;
}

export function getXmpProperty(
  xmlDocument: XmpDocument,
  namespaceUri: string,
  localName: string
): XmpProperty | undefined {
  return xmlDocument.properties.find(
    (property) =>
      property.name.namespaceUri === namespaceUri &&
      property.name.localName === localName
  );
}

/**
 * Replaces one leaf value while preserving the rest of the packet. Only a
 * single text/CDATA node or an attribute value is rewritten. Multi-node or
 * mixed-content values fail rather than being round-tripped through a DOM.
 */
export function replaceXmpLeafText(
  xmlDocument: XmpDocument,
  leaf: XmpValueNode,
  text: string
): Result<Uint8Array> {
  if (leaf.kind !== 'simple') {
    return errorResult(
      'XMP_EDIT_BLOCKED',
      'Only simple XMP leaf values can be replaced here.'
    );
  }
  if (leaf.source?.attribute) {
    const attributeValue = leaf.source.attribute;
    const escaped = escapeXmlAttribute(text, attributeValue.quote);
    return replaceXmlStringRange(
      xmlDocument.xml,
      attributeValue.valueStart,
      attributeValue.valueEnd,
      escaped
    );
  }
  const element = leaf.source?.element;
  if (!element) {
    return errorResult('XMP_EDIT_BLOCKED', 'XMP leaf has no source element.');
  }
  if (element.children.length > 0) {
    return errorResult(
      'XMP_EDIT_BLOCKED',
      'A simple XMP leaf unexpectedly contains child elements.'
    );
  }
  if (element.textSegments.length > 1) {
    return errorResult(
      'XMP_EDIT_BLOCKED',
      'XMP leaf is split across multiple text/CDATA nodes; a lossless single-range edit is not available.'
    );
  }
  if (element.textSegments.length === 1) {
    const segment = element.textSegments[0]!;
    if (segment.kind === 'cdata') {
      if (text.includes(']]>')) {
        return errorResult(
          'XMP_EDIT_BLOCKED',
          'CDATA replacement text contains the CDATA terminator.'
        );
      }
      return replaceXmlStringRange(
        xmlDocument.xml,
        segment.start,
        segment.end,
        text
      );
    }
    return replaceXmlStringRange(
      xmlDocument.xml,
      segment.start,
      segment.end,
      escapeXmlText(text)
    );
  }
  if (element.selfClosing) {
    const rawStart = xmlDocument.xml.text.slice(
      element.start,
      element.startTagEnd
    );
    return replaceXmlStringRange(
      xmlDocument.xml,
      element.start,
      element.end,
      `${rawStart.slice(0, -2)}>${escapeXmlText(text)}</${element.qname}>`
    );
  }
  if (
    element.textSegments.length === 0 &&
    element.contentStart !== element.contentEnd
  ) {
    return errorResult(
      'XMP_EDIT_BLOCKED',
      'XMP leaf contains markup that a text replacement would discard.'
    );
  }
  return replaceXmlStringRange(
    xmlDocument.xml,
    element.contentStart,
    element.contentEnd,
    escapeXmlText(text)
  );
}

export interface XmpBuildProperty {
  prefix: string;
  namespaceUri: string;
  localName: string;
  kind: 'simple' | 'alt' | 'seq' | 'bag';
  text?: string;
  items?: Array<{text: string; lang?: string}>;
}

export function buildXmpPacket(
  properties: ReadonlyArray<XmpBuildProperty>
): Result<Uint8Array> {
  const namespaces = new Map<string, string>([
    ['rdf', RDF_NAMESPACE],
    ['x', XMP_META_NAMESPACE],
  ]);
  const used: Array<{
    prefix: string;
    localName: string;
    property: XmpBuildProperty;
  }> = [];
  for (const property of properties) {
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(property.prefix)) {
      return errorResult(
        'XMP_BUILD_INVALID',
        `Invalid XMP prefix "${property.prefix}".`
      );
    }
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(property.localName)) {
      return errorResult(
        'XMP_BUILD_INVALID',
        `Invalid XMP local name "${property.localName}".`
      );
    }
    if (/^xml/i.test(property.prefix)) {
      return errorResult(
        'XMP_BUILD_INVALID',
        `XMP prefix "${property.prefix}" is reserved by XML Namespaces.`
      );
    }
    if (
      (property.kind === 'simple' &&
        containsInvalidXmlCharacter(property.text ?? '')) ||
      (property.kind !== 'simple' &&
        (property.items ?? []).some(
          (item) =>
            containsInvalidXmlCharacter(item.text) ||
            (item.lang !== undefined && containsInvalidXmlCharacter(item.lang))
        ))
    ) {
      return errorResult(
        'XMP_BUILD_INVALID',
        'XMP property text or language contains a character outside the XML character range.'
      );
    }
    if (
      property.namespaceUri.length === 0 ||
      property.namespaceUri === RDF_NAMESPACE ||
      property.namespaceUri === XML_NAMESPACE ||
      property.namespaceUri === XMLNS_NAMESPACE ||
      property.namespaceUri === XINCLUDE_NAMESPACE ||
      containsInvalidXmlCharacter(property.namespaceUri)
    ) {
      return errorResult(
        'XMP_BUILD_INVALID',
        `Invalid or reserved XMP namespace URI "${property.namespaceUri}".`
      );
    }
    const existing = namespaces.get(property.prefix);
    if (existing !== undefined && existing !== property.namespaceUri) {
      return errorResult(
        'XMP_BUILD_INVALID',
        `Prefix "${property.prefix}" is bound to more than one namespace.`
      );
    }
    namespaces.set(property.prefix, property.namespaceUri);
    used.push({
      prefix: property.prefix,
      localName: property.localName,
      property,
    });
  }
  const declarations = [...namespaces.entries()]
    .flatMap(([prefix, uri]) =>
      prefix === 'rdf' || prefix === 'x'
        ? []
        : [`xmlns:${prefix}="${escapeXmlAttribute(uri, '"')}"`]
    )
    .join(' ');
  const body = used.map(({prefix, localName, property}) => {
    const name = `${prefix}:${localName}`;
    if (property.kind === 'simple') {
      return `<${name}>${escapeXmlText(property.text ?? '')}</${name}>`;
    }
    const container =
      property.kind === 'alt' ? 'Alt' : property.kind === 'seq' ? 'Seq' : 'Bag';
    const items = property.items ?? [];
    const list = items
      .map((item) => {
        const lang =
          item.lang === undefined
            ? ''
            : ` xml:lang="${escapeXmlAttribute(item.lang, '"')}"`;
        return `<rdf:li${lang}>${escapeXmlText(item.text)}</rdf:li>`;
      })
      .join('');
    return `<${name}><rdf:${container}>${list}</rdf:${container}></${name}>`;
  });
  const namespaceDeclarationsText =
    declarations.length > 0 ? ` ${declarations}` : '';
  const xml = [
    '<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>',
    '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
    `<rdf:Description rdf:about=""${namespaceDeclarationsText}>`,
    ...body,
    '</rdf:Description>',
    '</rdf:RDF>',
    '</x:xmpmeta>',
    '<?xpacket end="w"?>',
  ].join('');
  return ok(new TextEncoder().encode(xml));
}

export interface ExtendedXmpChunk {
  guid: string;
  totalLength: number;
  offset: number;
  data: Uint8Array;
}

export function reassembleExtendedXmp(
  chunks: ReadonlyArray<ExtendedXmpChunk>,
  limits: Limits = DEFAULT_LIMITS
): Result<Uint8Array> {
  if (chunks.length === 0) {
    return errorResult(
      'XMP_EXTENDED_INVALID',
      'Extended XMP chunks are empty.'
    );
  }
  const first = chunks[0]!;
  if (!/^[0-9a-fA-F]{32}$/.test(first.guid)) {
    return errorResult(
      'XMP_EXTENDED_INVALID',
      'Extended XMP GUID must be 32 hexadecimal characters.'
    );
  }
  if (
    !Number.isSafeInteger(first.totalLength) ||
    first.totalLength <= 0 ||
    first.totalLength > limits.maxSingleDecodedValueBytes
  ) {
    return errorResult(
      'XMP_EXTENDED_INVALID',
      'Extended XMP total length is invalid or over a limit.'
    );
  }
  const sorted = [...chunks].sort((left, right) => left.offset - right.offset);
  const output = new Uint8Array(first.totalLength);
  let cursor = 0;
  for (const chunk of sorted) {
    if (
      chunk.guid !== first.guid ||
      chunk.totalLength !== first.totalLength ||
      chunk.data.length === 0 ||
      !Number.isSafeInteger(chunk.offset) ||
      chunk.offset < 0 ||
      chunk.offset !== cursor ||
      chunk.offset + chunk.data.length > first.totalLength
    ) {
      return errorResult(
        'XMP_EXTENDED_INVALID',
        'Extended XMP chunks are empty or have inconsistent metadata, gaps, overlaps or order bounds.'
      );
    }
    output.set(chunk.data, chunk.offset);
    cursor += chunk.data.length;
  }
  if (cursor !== first.totalLength) {
    return errorResult(
      'XMP_EXTENDED_INVALID',
      'Extended XMP chunks do not cover the total length.'
    );
  }
  return ok(output);
}

export function splitExtendedXmp(
  guid: string,
  packet: Uint8Array,
  maxChunkData = 65_458
): Result<Array<ExtendedXmpChunk>> {
  if (!/^[0-9a-fA-F]{32}$/.test(guid)) {
    return errorResult(
      'XMP_EXTENDED_INVALID',
      'Extended XMP GUID must be 32 hexadecimal characters.'
    );
  }
  if (!Number.isSafeInteger(maxChunkData) || maxChunkData <= 0) {
    return errorResult(
      'XMP_EXTENDED_INVALID',
      'Maximum chunk data length must be positive.'
    );
  }
  if (packet.length === 0) {
    return errorResult('XMP_EXTENDED_INVALID', 'Extended XMP packet is empty.');
  }
  const chunks: Array<ExtendedXmpChunk> = [];
  for (let offset = 0; offset < packet.length; offset += maxChunkData) {
    chunks.push({
      guid,
      totalLength: packet.length,
      offset,
      data: packet.slice(offset, offset + maxChunkData),
    });
  }
  return ok(chunks);
}
