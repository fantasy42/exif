import type {XmpDocument, XmpValueNode} from '../codecs/xmp.ts';
import type {Diagnostic, Entry, RawValue} from '../core/model.ts';
import type {FieldDefinition, FieldId} from '../core/registry.ts';
import type {ImageInspectionDraft} from './image-inspection.ts';
import type {XmpEntryInfo} from './xmp-field-values.ts';

import {warning} from '../core/diagnostics.ts';
import {XMP_NAMESPACES} from '../core/registry.ts';
import {IMAGE_FIELD_DEFINITIONS} from './image-inspection.ts';

import {
  decodeXmpOccurrence,
  firstEntry,
  findInfo,
  xmpKey,
} from './xmp-field-values.ts';

type XmpMapping = NonNullable<FieldDefinition['xmp']>[number];

function isCompanionMapping(field: FieldId, mapping: XmpMapping): boolean {
  if (field === 'gps.altitude') {
    return (
      mapping.namespace === XMP_NAMESPACES.exif &&
      mapping.localName === 'GPSAltitudeRef'
    );
  }
  if (field === 'technical.xResolution' || field === 'technical.yResolution') {
    return (
      mapping.namespace === XMP_NAMESPACES.tiff &&
      mapping.localName === 'ResolutionUnit'
    );
  }
  return false;
}

function fieldForXmp(
  namespace: string,
  localName: string
): FieldDefinition | undefined {
  return IMAGE_FIELD_DEFINITIONS.find((definition) =>
    (definition.xmp ?? []).some(
      (mapping) =>
        mapping.namespace === namespace && mapping.localName === localName
    )
  );
}

function entryWarning(
  diagnostic: Diagnostic,
  subject: string,
  scope: string
): Diagnostic {
  return warning(diagnostic.code, diagnostic.message, {
    subject,
    scope,
    ...(diagnostic.path === undefined ? null : {path: diagnostic.path}),
  });
}

function simpleValue(node: XmpValueNode): RawValue {
  return node.raw;
}

function nodeValue(node: XmpValueNode): Entry['value'] {
  if (node.kind === 'simple') {
    return {
      kind: 'text',
      text: node.text ?? '',
      ...(node.lang === undefined ? null : {lang: node.lang}),
    };
  }
  return undefined;
}

function addXmpEntry(
  draft: ImageInspectionDraft,
  input: {
    subject: string;
    scope: string;
    role: Entry['role'];
    key: string;
    part: string;
    raw: RawValue;
    editable: boolean;
    deletable: boolean;
    value?: Entry['value'];
    valueState?: Entry['valueState'];
  }
): Entry {
  const node = input.raw;
  return draft.addEntry({
    subject: input.subject,
    scope: input.scope,
    family: 'xmp',
    key: input.key,
    part: input.part,
    raw: node,
    role: input.role,
    editable: input.editable,
    deletable: input.deletable,
    ...(input.value === undefined ? null : {value: input.value}),
    ...(input.valueState === undefined ? null : {valueState: input.valueState}),
  });
}

interface XmpReadContext {
  draft: ImageInspectionDraft;
  subject: string;
  carrierScope: string;
  xmlDocument: XmpDocument;
  infos: Array<XmpEntryInfo>;
}

function buildEntryInfo(context: XmpReadContext): void {
  const {draft, subject, carrierScope, xmlDocument} = context;
  context.infos = [];
  xmlDocument.properties.forEach((property, propertyIndex) => {
    const definition = fieldForXmp(
      property.name.namespaceUri,
      property.name.localName
    );
    const readOnly = definition?.id === 'technical.bitsPerChannel';
    const role: Entry['role'] =
      definition?.id === 'technical.orientation'
        ? 'interpretation'
        : readOnly
          ? 'structure'
          : 'metadata';
    const editable = definition !== undefined && !readOnly;
    const key = `xmp:${xmpKey(property)}`;
    const info: XmpEntryInfo = {
      property,
      propertyIndex,
      childEntries: [],
    };
    const node = property.value;
    if (node.kind === 'alt' || node.kind === 'seq' || node.kind === 'bag') {
      const children = node.children ?? [];
      if (children.length === 0) {
        info.ownEntry = addXmpEntry(draft, {
          subject,
          scope: carrierScope,
          role,
          key,
          part: `property:${propertyIndex}`,
          raw: node.raw,
          editable,
          deletable: editable,
        });
      }
      children.forEach((child, itemIndex) => {
        const entry = addXmpEntry(draft, {
          subject,
          scope: carrierScope,
          role,
          key: `${key}[${itemIndex}]`,
          part: `property:${propertyIndex}:item:${itemIndex}`,
          raw: simpleValue(child),
          editable,
          deletable: editable,
          ...(nodeValue(child) === undefined
            ? null
            : {value: nodeValue(child), valueState: 'known' as const}),
        });
        info.childEntries.push({node: child, entry});
      });
    } else {
      info.ownEntry = addXmpEntry(draft, {
        subject,
        scope: carrierScope,
        role,
        key,
        part: `property:${propertyIndex}`,
        raw: node.raw,
        editable,
        deletable: editable,
        ...(nodeValue(node) === undefined
          ? null
          : {value: nodeValue(node), valueState: 'known' as const}),
      });
    }
    context.infos.push(info);
  });
}

export interface ReadXmpCarrierInput {
  draft: ImageInspectionDraft;
  subject: string;
  carrierScope: string;
  xmlDocument: XmpDocument;
}

export function readXmpCarrier(input: ReadXmpCarrierInput): void {
  const context: XmpReadContext = {
    draft: input.draft,
    subject: input.subject,
    carrierScope: input.carrierScope,
    xmlDocument: input.xmlDocument,
    infos: [],
  };
  buildEntryInfo(context);
  for (const definition of IMAGE_FIELD_DEFINITIONS) {
    for (const mapping of definition.xmp ?? []) {
      if (isCompanionMapping(definition.id, mapping)) {
        continue;
      }
      const infos = context.infos.filter(
        (info) =>
          info.property.name.namespaceUri === mapping.namespace &&
          info.property.name.localName === mapping.localName
      );
      for (const info of infos) {
        const decoded = decodeXmpOccurrence(context, definition, info);
        for (const occurrence of decoded.occurrences) {
          const entryIds = [...occurrence.entryIds];
          if (definition.id === 'gps.altitude') {
            const refEntry = firstEntry(
              findInfo(context, XMP_NAMESPACES.exif, 'GPSAltitudeRef')
            );
            if (refEntry) {
              entryIds.push(refEntry.id);
            }
          }
          if (
            definition.id === 'technical.xResolution' ||
            definition.id === 'technical.yResolution'
          ) {
            const unitEntry = firstEntry(
              findInfo(context, XMP_NAMESPACES.tiff, 'ResolutionUnit')
            );
            if (unitEntry) {
              entryIds.push(unitEntry.id);
            }
          }
          const primary =
            entryIds.length > 0
              ? input.draft.findEntry(entryIds[0]!)
              : undefined;
          if (primary) {
            for (const diagnostic of occurrence.diagnostics) {
              primary.diagnostics.push(
                entryWarning(diagnostic, context.subject, context.carrierScope)
              );
            }
          }
          const readOnly = definition.id === 'technical.bitsPerChannel';
          let part = occurrence.part;
          if (part?.startsWith('item:')) {
            const itemIndex = Number(part.slice('item:'.length));
            const lang = info.childEntries[itemIndex]?.node.lang;
            const earlierSameLanguage = info.childEntries
              .slice(0, itemIndex)
              .filter((child) => child.node.lang === lang).length;
            const base = `lang:${lang ?? ''}`;
            part =
              earlierSameLanguage === 0
                ? base
                : `${base}:${earlierSameLanguage}`;
          }
          const sameNameBefore = context.infos
            .slice(0, info.propertyIndex)
            .filter(
              (candidate) =>
                candidate.property.name.namespaceUri === mapping.namespace &&
                candidate.property.name.localName === mapping.localName
            ).length;
          const sameNameTotal = context.infos.filter(
            (candidate) =>
              candidate.property.name.namespaceUri === mapping.namespace &&
              candidate.property.name.localName === mapping.localName
          ).length;
          const locationSuffix = sameNameTotal > 1 ? `#${sameNameBefore}` : '';
          input.draft.addOccurrence({
            subject: context.subject,
            field: definition.id,
            valueKind: definition.valueKind,
            location: `${context.carrierScope}/xmp/${mapping.namespace}|${mapping.localName}${locationSuffix}`,
            ...(part === undefined ? null : {part}),
            scope: context.carrierScope,
            entries: entryIds,
            value: occurrence.value,
            state: occurrence.state,
            editable: !readOnly,
            deletable: !readOnly,
          });
        }
      }
    }
  }
}
