import type {XmpDocument} from '../../../codecs/xmp/index.ts';
import type {Result} from '../../../core/contracts/model.ts';
import type {XmpWriteContext} from '../../../image/xmp/index.ts';

import {escapeXmlAttribute} from '../../../codecs/xml/index.ts';
import {
  qnameFor,
  insertXmpProperty,
  addXmpNamespaceDeclaration,
  xmpPrefixForNamespace,
} from '../../../codecs/xmp/index.ts';
import {RDF_NAMESPACE} from '../../../codecs/xmp/index.ts';
import {errorResult, ok} from '../../../core/contracts/result.ts';
import {getFieldDefinition} from '../../../core/fields/registry.ts';
import {XMP_NAMESPACES} from '../../../core/fields/registry.ts';
import {
  buildPropertyValue,
  CANONICAL_PREFIXES,
  choosePrefix,
  elementXml,
  findProperty,
  lastDescription,
  parsePacket,
  resolutionUnitOf,
  setSimplePropertyText,
} from '../../../image/xmp/index.ts';
import {
  encodeXmpFieldValue,
  xmpAltitudeReference,
} from '../../../image/xmp/index.ts';

export function applyXmpAdd(
  raw: Uint8Array | null,
  context: XmpWriteContext
): Result<Uint8Array> {
  const {operation, limits} = context;
  if (
    operation.field === undefined ||
    operation.value === undefined ||
    operation.scope === undefined
  ) {
    return errorResult('VALUE_INVALID', 'An add needs field, scope and value.');
  }
  const definition = getFieldDefinition(operation.field);
  const mapping = definition?.xmp?.[0];
  if (!definition || !mapping) {
    return errorResult(
      'OPERATION_UNSUPPORTED',
      `Field ${operation.field} has no XMP add home.`
    );
  }
  let xmlDocument: XmpDocument | undefined;
  if (raw !== null) {
    const parsed = parsePacket(raw, limits);
    if (!parsed.ok) {
      return parsed;
    }
    xmlDocument = parsed.value.xmlDocument;
    if (findProperty(xmlDocument, mapping.namespace, mapping.localName)) {
      return errorResult(
        'XMP_EDIT_BLOCKED',
        `XMP property ${mapping.localName} already exists.`
      );
    }
  }
  let resolutionUnit: 2 | 3 = 2;
  if (
    definition.id === 'technical.xResolution' ||
    definition.id === 'technical.yResolution'
  ) {
    resolutionUnit =
      xmlDocument === undefined
        ? 2
        : resolutionUnitOf(xmlDocument) === 3
          ? 3
          : 2;
  }
  const encoded = encodeXmpFieldValue({
    definition,
    mapping,
    value: operation.value,
    resolutionUnit,
  });
  if (!encoded.ok) {
    return encoded;
  }
  let encodedValue = encoded.value;
  if (encodedValue.kind === 'text' && encodedValue.lang !== undefined) {
    encodedValue = {
      kind: 'list',
      items: [{text: encodedValue.text, lang: encodedValue.lang}],
    };
  }
  const listKind: 'seq' | 'bag' | 'alt' =
    encodedValue.kind === 'list' &&
    encodedValue.items.some((item) => item.lang !== undefined)
      ? 'alt'
      : mapping.localName === 'subject'
        ? 'bag'
        : 'seq';
  if (raw === null || xmlDocument === undefined) {
    const prefix =
      CANONICAL_PREFIXES[mapping.namespace] ??
      (mapping.namespace === XMP_NAMESPACES.dc
        ? 'dc'
        : mapping.namespace === XMP_NAMESPACES.exif
          ? 'exif'
          : mapping.namespace === XMP_NAMESPACES.tiff
            ? 'tiff'
            : 'ns');
    const qname = qnameFor(prefix, mapping.localName);
    const built = buildPropertyValue(
      encodedValue,
      mapping.namespace,
      mapping.localName,
      prefix,
      'rdf',
      listKind
    );
    const propertyXml = elementXml(built, qname, 'rdf', true);
    const namespaceAttr =
      prefix.length === 0
        ? ''
        : ` xmlns:${prefix}="${escapeXmlAttribute(mapping.namespace, '"')}"`;
    const xml = [
      '<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>',
      '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
      `<rdf:RDF xmlns:rdf="${RDF_NAMESPACE}">`,
      `<rdf:Description rdf:about=""${namespaceAttr}>${propertyXml}</rdf:Description>`,
      '</rdf:RDF>',
      '</x:xmpmeta>',
      '<?xpacket end="w"?>',
    ].join('');
    let builtPacket: Uint8Array = new TextEncoder().encode(xml);
    if (definition.id === 'gps.altitude') {
      const reference = xmpAltitudeReference(operation.value);
      if (!reference.ok) {
        return reference;
      }
      const withReference = setSimplePropertyText(
        builtPacket,
        XMP_NAMESPACES.exif,
        'GPSAltitudeRef',
        String(reference.value),
        limits
      );
      if (!withReference.ok) {
        return withReference;
      }
      builtPacket = withReference.value;
    }
    if (
      definition.id === 'technical.xResolution' ||
      definition.id === 'technical.yResolution'
    ) {
      const withUnit = setSimplePropertyText(
        builtPacket,
        XMP_NAMESPACES.tiff,
        'ResolutionUnit',
        String(resolutionUnit),
        limits
      );
      if (!withUnit.ok) {
        return withUnit;
      }
      builtPacket = withUnit.value;
    }
    return ok(builtPacket);
  }
  let working: Uint8Array;
  let currentDocument = xmlDocument;
  let description = lastDescription(currentDocument);
  if (!description) {
    return errorResult(
      'XMP_EDIT_BLOCKED',
      'XMP packet has no rdf:Description.'
    );
  }
  const prefix = choosePrefix(currentDocument, description, mapping.namespace);
  const rdfPrefix =
    xmpPrefixForNamespace(currentDocument.xml, description, RDF_NAMESPACE) ??
    'rdf';
  if (
    xmpPrefixForNamespace(
      currentDocument.xml,
      description,
      mapping.namespace
    ) === undefined
  ) {
    const declared = addXmpNamespaceDeclaration(
      currentDocument,
      description,
      prefix,
      mapping.namespace,
      limits
    );
    if (!declared.ok) {
      return declared;
    }
    working = declared.value;
    const reparsed = parsePacket(working, limits);
    if (!reparsed.ok) {
      return reparsed;
    }
    currentDocument = reparsed.value.xmlDocument;
    description = lastDescription(currentDocument);
    if (!description) {
      return errorResult('XMP_EDIT_BLOCKED', 'XMP description disappeared.');
    }
  }
  const qname = qnameFor(prefix, mapping.localName);
  const built = buildPropertyValue(
    encodedValue,
    mapping.namespace,
    mapping.localName,
    prefix,
    rdfPrefix,
    listKind
  );
  const propertyXml = elementXml(built, qname, rdfPrefix, true);
  const inserted = insertXmpProperty(
    currentDocument,
    description,
    propertyXml,
    built.node,
    limits
  );
  if (!inserted.ok) {
    return inserted;
  }
  working = inserted.value;
  if (definition.id === 'gps.altitude') {
    const reference = xmpAltitudeReference(operation.value);
    if (!reference.ok) {
      return reference;
    }
    const withReference = setSimplePropertyText(
      working,
      XMP_NAMESPACES.exif,
      'GPSAltitudeRef',
      String(reference.value),
      limits
    );
    if (!withReference.ok) {
      return withReference;
    }
    working = withReference.value;
  }
  if (
    definition.id === 'technical.xResolution' ||
    definition.id === 'technical.yResolution'
  ) {
    const withUnit = setSimplePropertyText(
      working,
      XMP_NAMESPACES.tiff,
      'ResolutionUnit',
      String(resolutionUnit),
      limits
    );
    if (!withUnit.ok) {
      return withUnit;
    }
    working = withUnit.value;
  }
  return ok(working);
}
