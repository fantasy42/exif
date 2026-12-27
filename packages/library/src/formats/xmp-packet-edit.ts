import type {
  Entry,
  Limits,
  Occurrence,
  PlannedOperation,
  Result,
} from '../core/model.ts';
import type {FieldDefinition, XmpMapping} from '../core/registry.ts';
import type {XmpDocument, XmpProperty, XmpValueNode} from '../codecs/xmp.ts';
import type {CanonicalXmpNode, xmpDescriptionFor} from '../codecs/xmp-edit.ts';

import {makeEntryId} from '../core/ids.ts';
import {errorResult, ok} from '../core/result.ts';
import {RDF_NAMESPACE, parseXmp, replaceXmpLeafText} from '../codecs/xmp.ts';
import {
  addXmpNamespaceDeclaration,
  insertXmpProperty,
  qnameFor,
  removeXmpProperty,
  xmpNamespaceForPrefix,
  xmpPrefixForNamespace,
  xmpRdfElement,
} from '../codecs/xmp-edit.ts';
import {escapeXmlAttribute, escapeXmlText} from '../codecs/xml.ts';
import {XMP_NAMESPACES} from '../core/registry.ts';

export type XmpWriteKind = 'standard' | 'extended' | 'photoshop-resource';

export const XMP_NOTE_NAMESPACE = 'http://ns.adobe.com/xmp/note/';

export const CANONICAL_PREFIXES: Readonly<Record<string, string>> = {
  [XMP_NAMESPACES.dc]: 'dc',
  [XMP_NAMESPACES.exif]: 'exif',
  [XMP_NAMESPACES.exifEX]: 'exifEX',
  [XMP_NAMESPACES.pdf]: 'pdf',
  [XMP_NAMESPACES.tiff]: 'tiff',
  [XMP_NAMESPACES.xmp]: 'xmp',
  [XMP_NAMESPACES.xmpMM]: 'xmpMM',
  [XMP_NOTE_NAMESPACE]: 'xmpNote',
  [XMP_NAMESPACES.rdf]: 'rdf',
};

export interface XmpTargetIdentity {
  namespaceUri: string;
  localName: string;
  duplicateOrdinal: number;
  itemIndex?: number;
}

export interface XmpWriteContext {
  scope: string;
  kind: XmpWriteKind;
  limits: Limits;
  occurrences: ReadonlyMap<string, Occurrence>;
  entries: ReadonlyMap<string, Entry>;
  resolvedFields: ReadonlySet<string>;
  operation: PlannedOperation;
  targetIdentity?: XmpTargetIdentity;
}

export interface EntryMatch {
  propertyIndex: number;
  itemIndex?: number;
}

export interface BuiltProperty {
  innerXml: string;
  isStruct: boolean;
  node: CanonicalXmpNode;
}

export function trimTrailingNuls(bytes: Uint8Array): Uint8Array {
  let end = bytes.byteLength;
  while (end > 0 && bytes[end - 1] === 0) {
    end -= 1;
  }
  return bytes.subarray(0, end);
}

export function appendPadding(
  trimmed: Uint8Array,
  paddingLength: number
): Uint8Array {
  if (paddingLength === 0) {
    return trimmed;
  }
  const output = new Uint8Array(trimmed.length + paddingLength);
  output.set(trimmed);
  return output;
}

export function parsePacket(
  raw: Uint8Array,
  limits: Limits
): Result<{xmlDocument: XmpDocument; paddingLength: number}> {
  const trimmed = trimTrailingNuls(raw);
  const xmlDocument = parseXmp(trimmed, limits);
  if (!xmlDocument.ok) {
    return xmlDocument;
  }
  return ok({
    xmlDocument: xmlDocument.value,
    paddingLength: raw.byteLength - trimmed.byteLength,
  });
}

export function matchOccurrenceEntry(
  xmlDocument: XmpDocument,
  subject: string,
  scope: string,
  entryId: string
): EntryMatch | undefined {
  for (const [propertyIndex, property] of xmlDocument.properties.entries()) {
    const key = `xmp:${property.name.namespaceUri}|${property.name.localName}`;
    const node = property.value;
    if (node.kind === 'alt' || node.kind === 'seq' || node.kind === 'bag') {
      const children = node.children ?? [];
      if (children.length === 0) {
        const id = makeEntryId(
          subject,
          scope,
          'xmp',
          key,
          `property:${propertyIndex}`
        );
        if (id === entryId) {
          return {propertyIndex};
        }
      }
      for (const [itemIndex] of children.entries()) {
        const id = makeEntryId(
          subject,
          scope,
          'xmp',
          `${key}[${itemIndex}]`,
          `property:${propertyIndex}:item:${itemIndex}`
        );
        if (id === entryId) {
          return {propertyIndex, itemIndex};
        }
      }
    } else {
      const id = makeEntryId(
        subject,
        scope,
        'xmp',
        key,
        `property:${propertyIndex}`
      );
      if (id === entryId) {
        return {propertyIndex};
      }
    }
  }
  return undefined;
}

function scalarNodeText(node: XmpValueNode): string | null {
  if (node.kind === 'simple') {
    return node.text ?? '';
  }
  if (node.kind === 'resource') {
    return node.uri ?? '';
  }
  return null;
}

export function propertyScalarText(property: XmpProperty): string | null {
  const node = property.value;
  const direct = scalarNodeText(node);
  if (direct !== null) {
    return direct;
  }
  if (
    (node.kind === 'alt' || node.kind === 'seq' || node.kind === 'bag') &&
    (node.children?.length ?? 0) === 1
  ) {
    return scalarNodeText(node.children![0]!);
  }
  return null;
}

export function scalarLeaf(property: XmpProperty): XmpValueNode | undefined {
  const node = property.value;
  if (node.kind === 'simple') {
    return node;
  }
  if (
    (node.kind === 'alt' || node.kind === 'seq' || node.kind === 'bag') &&
    (node.children?.length ?? 0) === 1
  ) {
    const child = node.children![0]!;
    return child.kind === 'simple' ? child : undefined;
  }
  return undefined;
}

export function findProperty(
  xmlDocument: XmpDocument,
  namespaceUri: string,
  localName: string
): {property: XmpProperty; propertyIndex: number} | undefined {
  const propertyIndex = xmlDocument.properties.findIndex(
    (candidate) =>
      candidate.name.namespaceUri === namespaceUri &&
      candidate.name.localName === localName
  );
  if (propertyIndex === -1) {
    return undefined;
  }
  return {property: xmlDocument.properties[propertyIndex]!, propertyIndex};
}

export function choosePrefix(
  xmlDocument: XmpDocument,
  description: ReturnType<typeof xmpDescriptionFor>,
  namespaceUri: string
): string {
  const existing = xmpPrefixForNamespace(
    xmlDocument.xml,
    description,
    namespaceUri
  );
  if (existing !== undefined) {
    return existing;
  }
  let candidate = CANONICAL_PREFIXES[namespaceUri] ?? 'ns';
  let suffix = 1;
  while (true) {
    const bound = xmpNamespaceForPrefix(
      xmlDocument.xml,
      description,
      candidate
    );
    if (bound === undefined || bound === namespaceUri) {
      return candidate;
    }
    suffix += 1;
    candidate = `ns${suffix}`;
  }
}

export function lastDescription(xmlDocument: XmpDocument) {
  const rdf = xmpRdfElement(xmlDocument.xml);
  if (!rdf) {
    return undefined;
  }
  const descriptions = xmlDocument.xml.elements.filter(
    (element) =>
      element.namespaceUri === RDF_NAMESPACE &&
      element.localName === 'Description'
  );
  return descriptions.at(-1);
}

export function buildPropertyValue(
  encoded:
    | {kind: 'text'; text: string; lang?: string}
    | {kind: 'list'; items: Array<{text: string; lang?: string}>}
    | {kind: 'struct'; fields: Array<{localName: string; text: string}>},
  namespaceUri: string,
  localName: string,
  prefix: string,
  rdfPrefix: string,
  containerKind: 'seq' | 'bag' | 'alt'
): BuiltProperty {
  const propertyName = {namespaceUri, localName};
  if (encoded.kind === 'text') {
    if (encoded.lang !== undefined) {
      const qname = qnameFor(rdfPrefix, 'li');
      const containerQname = qnameFor(rdfPrefix, 'Alt');
      const text = escapeXmlText(encoded.text);
      return {
        innerXml: `<${containerQname}><${qname} xml:lang="${escapeXmlAttribute(encoded.lang, '"')}">${text}</${qname}></${containerQname}>`,
        isStruct: false,
        node: {
          ...propertyName,
          kind: 'alt',
          children: [
            {
              ...propertyName,
              kind: 'simple',
              namespaceUri: RDF_NAMESPACE,
              localName: 'li',
              lang: encoded.lang,
              text: encoded.text,
            },
          ],
        },
      };
    }
    return {
      innerXml: escapeXmlText(encoded.text),
      isStruct: false,
      node: {...propertyName, kind: 'simple', text: encoded.text},
    };
  }
  if (encoded.kind === 'list') {
    const containerQname = qnameFor(
      rdfPrefix,
      containerKind === 'alt' ? 'Alt' : containerKind === 'seq' ? 'Seq' : 'Bag'
    );
    const liQname = qnameFor(rdfPrefix, 'li');
    const items = encoded.items
      .map((item) => {
        const lang =
          item.lang === undefined
            ? ''
            : ` xml:lang="${escapeXmlAttribute(item.lang, '"')}"`;
        return `<${liQname}${lang}>${escapeXmlText(item.text)}</${liQname}>`;
      })
      .join('');
    return {
      innerXml: `<${containerQname}>${items}</${containerQname}>`,
      isStruct: false,
      node: {
        ...propertyName,
        kind: containerKind,
        children: encoded.items.map((item) => ({
          kind: 'simple',
          namespaceUri: RDF_NAMESPACE,
          localName: 'li',
          ...(item.lang === undefined ? null : {lang: item.lang}),
          text: item.text,
        })),
      },
    };
  }
  const childQname = (fieldName: string) => qnameFor(prefix, fieldName);
  return {
    innerXml: encoded.fields
      .map(
        (field) =>
          `<${childQname(field.localName)}>${escapeXmlText(field.text)}</${childQname(field.localName)}>`
      )
      .join(''),
    isStruct: true,
    node: {
      ...propertyName,
      kind: 'struct',
      children: encoded.fields.map((field) => ({
        kind: 'simple',
        namespaceUri,
        localName: field.localName,
        text: field.text,
      })),
    },
  };
}

export function elementXml(
  built: BuiltProperty,
  qname: string,
  rdfPrefix: string,
  withAttributes: boolean
): string {
  const parseType =
    withAttributes && built.isStruct
      ? ` ${qnameFor(rdfPrefix, 'parseType')}="Resource"`
      : '';
  return `<${qname}${parseType}>${built.innerXml}</${qname}>`;
}

function insertSimpleProperty(
  raw: Uint8Array,
  namespaceUri: string,
  localName: string,
  text: string,
  limits: Limits
): Result<Uint8Array> {
  const parsed = parsePacket(raw, limits);
  if (!parsed.ok) {
    return parsed;
  }
  let xmlDocument = parsed.value.xmlDocument;
  let description = lastDescription(xmlDocument);
  if (!description) {
    return errorResult(
      'XMP_EDIT_BLOCKED',
      'XMP packet has no rdf:Description to extend.'
    );
  }
  const prefix = choosePrefix(xmlDocument, description, namespaceUri);
  if (
    xmpPrefixForNamespace(xmlDocument.xml, description, namespaceUri) ===
    undefined
  ) {
    const declared = addXmpNamespaceDeclaration(
      xmlDocument,
      description,
      prefix,
      namespaceUri,
      limits
    );
    if (!declared.ok) {
      return declared;
    }
    const reparsed = parsePacket(declared.value, limits);
    if (!reparsed.ok) {
      return reparsed;
    }
    xmlDocument = reparsed.value.xmlDocument;
    description = lastDescription(xmlDocument);
    if (!description) {
      return errorResult('XMP_EDIT_BLOCKED', 'XMP description disappeared.');
    }
  }
  const qname = qnameFor(prefix, localName);
  const propertyXml = `<${qname}>${escapeXmlText(text)}</${qname}>`;
  const inserted = insertXmpProperty(
    xmlDocument,
    description,
    propertyXml,
    {
      kind: 'simple',
      namespaceUri,
      localName,
      text,
    },
    limits
  );
  if (!inserted.ok) {
    return inserted;
  }
  return ok(inserted.value);
}

export function setSimplePropertyText(
  raw: Uint8Array,
  namespaceUri: string,
  localName: string,
  text: string,
  limits: Limits
): Result<Uint8Array> {
  const parsed = parsePacket(raw, limits);
  if (!parsed.ok) {
    return parsed;
  }
  const found = findProperty(parsed.value.xmlDocument, namespaceUri, localName);
  if (!found) {
    return insertSimpleProperty(raw, namespaceUri, localName, text, limits);
  }
  const leaf = scalarLeaf(found.property);
  if (!leaf) {
    return errorResult(
      'XMP_EDIT_BLOCKED',
      `XMP companion ${localName} is not a scalar value.`
    );
  }
  const replaced = replaceXmpLeafText(parsed.value.xmlDocument, leaf, text);
  if (!replaced.ok) {
    return replaced;
  }
  return ok(appendPadding(replaced.value, parsed.value.paddingLength));
}

export function removeCompanionIfPresent(
  raw: Uint8Array,
  namespaceUri: string,
  localName: string,
  limits: Limits
): Result<Uint8Array> {
  const parsed = parsePacket(raw, limits);
  if (!parsed.ok) {
    return parsed;
  }
  const found = findProperty(parsed.value.xmlDocument, namespaceUri, localName);
  if (!found) {
    return ok(raw);
  }
  const removed = removeXmpProperty(
    parsed.value.xmlDocument,
    found.property,
    found.propertyIndex,
    limits
  );
  if (!removed.ok) {
    return removed;
  }
  return ok(appendPadding(removed.value, parsed.value.paddingLength));
}

export function mappingFor(
  definition: FieldDefinition,
  namespaceUri: string,
  localName: string
): XmpMapping | undefined {
  return (definition.xmp ?? []).find(
    (mapping) =>
      mapping.namespace === namespaceUri && mapping.localName === localName
  );
}

export function resolutionUnitOf(
  xmlDocument: XmpDocument
): 2 | 3 | 'invalid' | undefined {
  const found = findProperty(
    xmlDocument,
    XMP_NAMESPACES.tiff,
    'ResolutionUnit'
  );
  if (!found) {
    return undefined;
  }
  const text = propertyScalarText(found.property);
  if (text === null) {
    return 'invalid';
  }
  const normalized = text.trim().toLowerCase();
  if (normalized === '2' || normalized === 'inches' || normalized === 'inch') {
    return 2;
  }
  if (
    normalized === '3' ||
    normalized === 'cm' ||
    normalized === 'centimeters'
  ) {
    return 3;
  }
  return 'invalid';
}
