import type {XmpValueNode} from '../../../codecs/xmp/index.ts';
import type {
  Diagnostic,
  Entry,
  Limits,
  Occurrence,
  PlannedOperation,
  Result,
} from '../../../core/contracts/model.ts';
import type {
  XmpTargetIdentity,
  XmpWriteContext,
} from '../../../image/xmp/index.ts';

import {
  removeXmpNodeElement,
  removeXmpProperty,
  replaceXmpPropertyContent,
  xmpDescriptionFor,
  xmpPrefixForNamespace,
  xmpPropertyElement,
} from '../../../codecs/xmp/index.ts';
import {RDF_NAMESPACE, replaceXmpLeafText} from '../../../codecs/xmp/index.ts';
import {error} from '../../../core/contracts/diagnostics.ts';
import {errorResult, ok} from '../../../core/contracts/result.ts';
import {getFieldDefinition} from '../../../core/fields/registry.ts';
import {XMP_NAMESPACES} from '../../../core/fields/registry.ts';
import {
  appendPadding,
  buildPropertyValue,
  findProperty,
  mappingFor,
  matchOccurrenceEntry,
  parsePacket,
  removeCompanionIfPresent,
  resolutionUnitOf,
  scalarLeaf,
  setSimplePropertyText,
} from '../../../image/xmp/index.ts';
import {
  encodeXmpFieldValue,
  xmpAltitudeReference,
} from '../../../image/xmp/index.ts';
import {applyXmpAdd} from './xmp-add.ts';

export const MAX_STANDARD_XMP_PACKET = 65_502;

export interface XmpCarrierWriteInput {
  scope: string;
  kind: 'standard' | 'extended' | 'photoshop-resource';
  isNew: boolean;
  packetBytes: Uint8Array;
  operations: ReadonlyArray<{index: number; operation: PlannedOperation}>;
  occurrences: ReadonlyMap<string, Occurrence>;
  entries: ReadonlyMap<string, Entry>;
  limits: Limits;
}

export interface XmpCarrierWriteResult {
  packetBytes: Uint8Array;
  operationErrors: Map<number, Diagnostic>;
  changed: boolean;
}

function applyReplaceOrRemove(
  raw: Uint8Array | null,
  context: XmpWriteContext
): Result<Uint8Array> {
  const {operation, limits} = context;
  if (raw === null) {
    return errorResult('TARGET_INVALID', 'No XMP packet exists for this edit.');
  }
  if (operation.field === undefined || operation.occurrence === undefined) {
    return errorResult(
      'TARGET_INVALID',
      'A replace or delete needs its field and occurrence.'
    );
  }
  const definition = getFieldDefinition(operation.field);
  const occurrence = context.occurrences.get(operation.occurrence);
  if (!definition || !occurrence) {
    return errorResult(
      'TARGET_INVALID',
      `Occurrence ${operation.occurrence} does not exist.`
    );
  }
  const parsed = parsePacket(raw, limits);
  if (!parsed.ok) {
    return parsed;
  }
  const xmlDocument = parsed.value.xmlDocument;
  const identity = context.targetIdentity;
  if (!identity) {
    return errorResult(
      'TARGET_INVALID',
      'The XMP property no longer matches the inspected occurrence.'
    );
  }
  const candidates = xmlDocument.properties
    .map((candidate, index) => ({candidate, index}))
    .filter(
      ({candidate}) =>
        candidate.name.namespaceUri === identity.namespaceUri &&
        candidate.name.localName === identity.localName
    );
  const chosen = candidates[identity.duplicateOrdinal];
  if (!chosen) {
    return errorResult(
      'TARGET_INVALID',
      'The XMP property no longer matches the inspected occurrence.'
    );
  }
  const property = xmlDocument.properties[chosen.index]!;
  const propertyIndex = chosen.index;
  const itemIndex = identity.itemIndex;
  const padding = parsed.value.paddingLength;
  const finish = (bytes: Uint8Array): Result<Uint8Array> =>
    ok(appendPadding(bytes, padding));
  if (operation.outcome === 'remove') {
    let current: Uint8Array;
    if (definition.valueKind === 'text' && property.value.kind === 'alt') {
      if (itemIndex === undefined) {
        return errorResult(
          'TARGET_INVALID',
          'The language item is missing from the XMP alternative.'
        );
      }
      const removedItem = removeXmpNodeElement(
        xmlDocument,
        property,
        propertyIndex,
        itemIndex,
        limits
      );
      if (!removedItem.ok) {
        return removedItem;
      }
      const reparsed = parsePacket(removedItem.value, limits);
      if (!reparsed.ok) {
        return reparsed;
      }
      const remaining = reparsed.value.xmlDocument;
      const propertyAfter = remaining.properties[propertyIndex];
      if (propertyAfter && (propertyAfter.value.children?.length ?? 0) === 0) {
        const removeProperty = removeXmpProperty(
          remaining,
          propertyAfter,
          propertyIndex,
          limits
        );
        if (!removeProperty.ok) {
          return removeProperty;
        }
        current = removeProperty.value;
      } else {
        current = removedItem.value;
      }
    } else {
      const removed = removeXmpProperty(
        xmlDocument,
        property,
        propertyIndex,
        limits
      );
      if (!removed.ok) {
        return removed;
      }
      current = removed.value;
    }
    if (definition.id === 'gps.altitude') {
      const withoutRef = removeCompanionIfPresent(
        current,
        XMP_NAMESPACES.exif,
        'GPSAltitudeRef',
        limits
      );
      if (!withoutRef.ok) {
        return withoutRef;
      }
      current = withoutRef.value;
    }
    if (
      definition.id === 'technical.xResolution' ||
      definition.id === 'technical.yResolution'
    ) {
      const other =
        definition.id === 'technical.xResolution'
          ? 'YResolution'
          : 'XResolution';
      const parsedAfter = parsePacket(current, limits);
      if (!parsedAfter.ok) {
        return parsedAfter;
      }
      const sibling = findProperty(
        parsedAfter.value.xmlDocument,
        XMP_NAMESPACES.tiff,
        other
      );
      if (!sibling) {
        const withoutUnit = removeCompanionIfPresent(
          current,
          XMP_NAMESPACES.tiff,
          'ResolutionUnit',
          limits
        );
        if (!withoutUnit.ok) {
          return withoutUnit;
        }
        current = withoutUnit.value;
      }
    }
    return finish(current);
  }
  if (operation.value === undefined) {
    return errorResult('VALUE_INVALID', 'A replace needs its value.');
  }
  const value = operation.value;
  let current: Uint8Array;
  if (definition.valueKind === 'text') {
    if (value.kind !== 'text') {
      return errorResult('VALUE_INVALID', `${definition.id} requires text.`);
    }
    let leaf: XmpValueNode | undefined;
    if (property.value.kind === 'alt') {
      if (itemIndex === undefined) {
        return errorResult(
          'TARGET_INVALID',
          'The language item is missing from the XMP alternative.'
        );
      }
      leaf = property.value.children?.[itemIndex];
    } else {
      leaf = scalarLeaf(property);
    }
    if (!leaf || leaf.kind !== 'simple') {
      return errorResult(
        'XMP_EDIT_BLOCKED',
        'XMP text occurrence is not a simple leaf.'
      );
    }
    if ((leaf.lang ?? undefined) !== value.lang) {
      return errorResult(
        'VALUE_NOT_REPRESENTABLE',
        'The requested language conflicts with this XMP language occurrence.'
      );
    }
    const replaced = replaceXmpLeafText(xmlDocument, leaf, value.text);
    if (!replaced.ok) {
      return replaced;
    }
    current = replaced.value;
  } else if (
    definition.valueKind === 'text-list' ||
    definition.valueKind === 'integer-list'
  ) {
    const mapping = mappingFor(
      definition,
      property.name.namespaceUri,
      property.name.localName
    );
    if (!mapping) {
      return errorResult(
        'TARGET_INVALID',
        'The XMP property is not mapped for this field.'
      );
    }
    const containerKind: 'seq' | 'bag' | 'alt' =
      property.value.kind === 'alt' ||
      property.value.kind === 'seq' ||
      property.value.kind === 'bag'
        ? property.value.kind
        : property.name.localName === 'subject'
          ? 'bag'
          : 'seq';
    const encoded = encodeXmpFieldValue({
      definition,
      mapping,
      value,
    });
    if (!encoded.ok) {
      return encoded;
    }
    if (encoded.value.kind !== 'list') {
      return errorResult(
        'VALUE_INVALID',
        'XMP list field did not encode as a list.'
      );
    }
    const element = xmpPropertyElement(property);
    if (!element) {
      return errorResult(
        'XMP_EDIT_BLOCKED',
        'XMP list property is not in element form.'
      );
    }
    const description = xmpDescriptionFor(xmlDocument.xml, element);
    const rdfPrefix =
      xmpPrefixForNamespace(xmlDocument.xml, description, RDF_NAMESPACE) ??
      'rdf';
    const prefix = property.name.qname.includes(':')
      ? property.name.qname.slice(0, property.name.qname.indexOf(':'))
      : '';
    const built = buildPropertyValue(
      encoded.value,
      property.name.namespaceUri,
      property.name.localName,
      prefix,
      rdfPrefix,
      containerKind
    );
    const replaced = replaceXmpPropertyContent(
      xmlDocument,
      property,
      propertyIndex,
      built.innerXml,
      built.node,
      limits
    );
    if (!replaced.ok) {
      return replaced;
    }
    current = replaced.value;
  } else if (definition.valueKind === 'flash') {
    const mapping = mappingFor(
      definition,
      property.name.namespaceUri,
      property.name.localName
    );
    if (!mapping) {
      return errorResult(
        'TARGET_INVALID',
        'The XMP property is not mapped for this field.'
      );
    }
    const element = xmpPropertyElement(property);
    if (!element) {
      return errorResult(
        'XMP_EDIT_BLOCKED',
        'XMP Flash property is not in element form.'
      );
    }
    const description = xmpDescriptionFor(xmlDocument.xml, element);
    const rdfPrefix =
      xmpPrefixForNamespace(xmlDocument.xml, description, RDF_NAMESPACE) ??
      'rdf';
    const prefix = property.name.qname.includes(':')
      ? property.name.qname.slice(0, property.name.qname.indexOf(':'))
      : '';
    const encoded = encodeXmpFieldValue({definition, mapping, value});
    if (!encoded.ok) {
      return encoded;
    }
    if (encoded.value.kind !== 'struct') {
      return errorResult(
        'VALUE_INVALID',
        'XMP Flash field did not encode as a struct.'
      );
    }
    const built = buildPropertyValue(
      encoded.value,
      property.name.namespaceUri,
      property.name.localName,
      prefix,
      rdfPrefix,
      'seq'
    );
    const replaced = replaceXmpPropertyContent(
      xmlDocument,
      property,
      propertyIndex,
      built.innerXml,
      built.node,
      limits
    );
    if (!replaced.ok) {
      return replaced;
    }
    current = replaced.value;
  } else {
    const mapping = mappingFor(
      definition,
      property.name.namespaceUri,
      property.name.localName
    );
    if (!mapping) {
      return errorResult(
        'TARGET_INVALID',
        'The XMP property is not mapped for this field.'
      );
    }
    const isResolution =
      definition.id === 'technical.xResolution' ||
      definition.id === 'technical.yResolution';
    let resolutionUnit: 2 | 3 = 2;
    if (isResolution) {
      const unit = resolutionUnitOf(xmlDocument);
      const otherLocalName =
        definition.id === 'technical.xResolution'
          ? 'YResolution'
          : 'XResolution';
      const sibling = findProperty(
        xmlDocument,
        XMP_NAMESPACES.tiff,
        otherLocalName
      );
      const otherField =
        definition.id === 'technical.xResolution'
          ? 'technical.yResolution'
          : 'technical.xResolution';
      if (unit === undefined || unit === 'invalid') {
        if (sibling && !context.resolvedFields.has(otherField)) {
          return errorResult(
            'VALUE_NOT_REPRESENTABLE',
            'The shared XMP resolution unit is invalid and changes the sibling resolution.'
          );
        }
        resolutionUnit = 2;
      } else {
        resolutionUnit = unit;
      }
    }
    const encoded = encodeXmpFieldValue({
      definition,
      mapping,
      value,
      resolutionUnit,
    });
    if (!encoded.ok) {
      return encoded;
    }
    if (encoded.value.kind !== 'text') {
      return errorResult(
        'VALUE_INVALID',
        'XMP scalar field did not encode as text.'
      );
    }
    const leaf = scalarLeaf(property);
    if (!leaf) {
      return errorResult(
        'XMP_EDIT_BLOCKED',
        'XMP scalar property is not a single leaf.'
      );
    }
    const replaced = replaceXmpLeafText(xmlDocument, leaf, encoded.value.text);
    if (!replaced.ok) {
      return replaced;
    }
    current = replaced.value;
    if (definition.id === 'gps.altitude') {
      const reference = xmpAltitudeReference(value);
      if (!reference.ok) {
        return reference;
      }
      const withReference = setSimplePropertyText(
        current,
        XMP_NAMESPACES.exif,
        'GPSAltitudeRef',
        String(reference.value),
        limits
      );
      if (!withReference.ok) {
        return withReference;
      }
      current = withReference.value;
    }
    if (isResolution) {
      const unit = resolutionUnitOf(xmlDocument);
      if (unit === undefined || unit === 'invalid') {
        const withUnit = setSimplePropertyText(
          current,
          XMP_NAMESPACES.tiff,
          'ResolutionUnit',
          String(resolutionUnit),
          limits
        );
        if (!withUnit.ok) {
          return withUnit;
        }
        current = withUnit.value;
      }
    }
  }
  return finish(current);
}

export function writeXmpCarrier(
  input: XmpCarrierWriteInput
): Result<XmpCarrierWriteResult> {
  let working: Uint8Array | null = input.isNew ? null : input.packetBytes;
  let changed = false;
  const operationErrors = new Map<number, Diagnostic>();
  const targetIdentities = new Map<number, XmpTargetIdentity>();
  if (!input.isNew) {
    const original = parsePacket(input.packetBytes, input.limits);
    if (original.ok) {
      for (const {index, operation} of input.operations) {
        if (
          (operation.outcome !== 'replace' && operation.outcome !== 'remove') ||
          operation.occurrence === undefined
        ) {
          continue;
        }
        const occurrence = input.occurrences.get(operation.occurrence);
        const primaryEntryId = occurrence?.entries[0];
        const primaryEntry =
          primaryEntryId === undefined
            ? undefined
            : input.entries.get(primaryEntryId);
        if (!occurrence || !primaryEntry) {
          continue;
        }
        const match = matchOccurrenceEntry(
          original.value.xmlDocument,
          occurrence.subject,
          input.scope,
          primaryEntry.id
        );
        if (!match) {
          continue;
        }
        const property =
          original.value.xmlDocument.properties[match.propertyIndex]!;
        let duplicateOrdinal = 0;
        for (let position = 0; position < match.propertyIndex; position += 1) {
          const candidate = original.value.xmlDocument.properties[position]!;
          if (
            candidate.name.namespaceUri === property.name.namespaceUri &&
            candidate.name.localName === property.name.localName
          ) {
            duplicateOrdinal += 1;
          }
        }
        targetIdentities.set(index, {
          namespaceUri: property.name.namespaceUri,
          localName: property.name.localName,
          duplicateOrdinal,
          ...(match.itemIndex === undefined
            ? null
            : {itemIndex: match.itemIndex}),
        });
      }
    }
  }
  const removalOrder = input.operations
    .filter(({index, operation}) => {
      const identity = targetIdentities.get(index);
      return (
        operation.outcome === 'remove' &&
        operation.occurrence !== undefined &&
        identity !== undefined
      );
    })
    .sort((left, right) => {
      const leftIdentity = targetIdentities.get(left.index)!;
      const rightIdentity = targetIdentities.get(right.index)!;
      const leftKey = `${leftIdentity.namespaceUri}|${leftIdentity.localName}`;
      const rightKey = `${rightIdentity.namespaceUri}|${rightIdentity.localName}`;
      if (leftKey !== rightKey) {
        return leftKey < rightKey ? -1 : 1;
      }
      if (leftIdentity.duplicateOrdinal !== rightIdentity.duplicateOrdinal) {
        return rightIdentity.duplicateOrdinal - leftIdentity.duplicateOrdinal;
      }
      return (rightIdentity.itemIndex ?? -1) - (leftIdentity.itemIndex ?? -1);
    });
  const removalIndexes = new Set(removalOrder.map(({index}) => index));
  const orderedOperations = [
    ...removalOrder,
    ...input.operations.filter(({index}) => !removalIndexes.has(index)),
  ];
  for (const {index, operation} of orderedOperations) {
    const before = working;
    const resolvedFields = new Set<string>();
    for (const entry of input.operations) {
      if (entry.operation.field !== undefined) {
        resolvedFields.add(entry.operation.field);
      }
    }
    const context: XmpWriteContext = {
      scope: input.scope,
      kind: input.kind,
      limits: input.limits,
      occurrences: input.occurrences,
      entries: input.entries,
      resolvedFields,
      operation,
      ...(targetIdentities.has(index)
        ? {targetIdentity: targetIdentities.get(index)}
        : null),
    };
    const applied =
      operation.outcome === 'add'
        ? applyXmpAdd(working, context)
        : applyReplaceOrRemove(working, context);
    if (!applied.ok) {
      operationErrors.set(index, applied.error);
      working = before;
      continue;
    }
    const next = applied.value;
    if (
      input.kind === 'standard' &&
      next.byteLength > MAX_STANDARD_XMP_PACKET
    ) {
      operationErrors.set(
        index,
        error(
          'METADATA_TOO_LARGE',
          `XMP standard packet is ${next.byteLength} bytes; the limit is ${MAX_STANDARD_XMP_PACKET}.`
        )
      );
      working = before;
      continue;
    }
    if (
      input.kind === 'extended' &&
      next.byteLength > input.limits.maxSingleDecodedValueBytes
    ) {
      operationErrors.set(
        index,
        error(
          'LIMIT_EXCEEDED',
          `Extended XMP packet is ${next.byteLength} bytes; maxSingleDecodedValueBytes is ${input.limits.maxSingleDecodedValueBytes}.`
        )
      );
      working = before;
      continue;
    }
    working = next;
    changed = true;
  }
  if (working === null) {
    working = input.packetBytes;
  }
  return ok({packetBytes: working, operationErrors, changed});
}
