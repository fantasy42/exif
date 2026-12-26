import type {Limits, Result} from '../core/model.ts';
import type {XmlElement} from './xml-types.ts';

import {
  DEFAULT_LIMITS,
  consumeCollectionItem,
  consumeEntry,
  createBudget,
} from '../core/limits.ts';
import {errorResult, ok} from '../core/result.ts';
import {
  mapLogicalPartNameToZipName,
  mapZipNameToLogicalPartName,
  parsePercentSegment,
} from './opc-names.ts';
import {
  escapeXmlAttribute,
  parseXml,
  replaceXmlStringRange,
  xmlTextContent,
} from './xml.ts';

export {
  checkOpcPartNames,
  foldOpcCase,
  mapLogicalPartNameToZipName,
  mapOpcPartNamesToZipNames,
  mapZipNameToLogicalPartName,
} from './opc-names.ts';

export const CONTENT_TYPES_NAMESPACE =
  'http://schemas.openxmlformats.org/package/2006/content-types';
export const RELATIONSHIPS_NAMESPACE =
  'http://schemas.openxmlformats.org/package/2006/relationships';
export const OPC_RELATIONSHIPS_CONTENT_TYPE =
  'application/vnd.openxmlformats-package.relationships+xml';
export const OPC_CONTENT_TYPES_PART = '[Content_Types].xml';

export interface OpcContentTypes {
  defaults: Map<string, string>;
  overrides: Map<string, string>;
}

export function parseContentTypes(
  bytes: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<OpcContentTypes> {
  const xml = parseXml(bytes, limits);
  if (!xml.ok) {
    return xml;
  }
  const root = xml.value.root;
  if (
    root.namespaceUri !== CONTENT_TYPES_NAMESPACE ||
    root.localName !== 'Types'
  ) {
    return errorResult(
      'OPC_CONTENT_TYPES_INVALID',
      'Content-types root element is not Types.'
    );
  }
  const defaults = new Map<string, string>();
  const overrides = new Map<string, string>();
  for (const child of root.children) {
    if (child.namespaceUri !== CONTENT_TYPES_NAMESPACE) {
      continue;
    }
    const value = (localName: string): string | undefined =>
      child.attributes.find(
        (attribute) =>
          attribute.namespaceUri === '' && attribute.localName === localName
      )?.value;
    if (child.localName === 'Default') {
      const extension = value('Extension');
      const contentType = value('ContentType');
      if (!extension || !contentType) {
        return errorResult(
          'OPC_CONTENT_TYPES_INVALID',
          'Default content type lacks Extension or ContentType.'
        );
      }
      const key = extension.toLowerCase();
      if (defaults.has(key)) {
        return errorResult(
          'OPC_CONTENT_TYPES_INVALID',
          `Duplicate default content type for extension "${extension}".`
        );
      }
      defaults.set(key, contentType);
    } else if (child.localName === 'Override') {
      const partName = value('PartName');
      const contentType = value('ContentType');
      if (!partName || !contentType) {
        return errorResult(
          'OPC_CONTENT_TYPES_INVALID',
          'Override content type lacks PartName or ContentType.'
        );
      }
      if (!partName.startsWith('/')) {
        return errorResult(
          'OPC_CONTENT_TYPES_INVALID',
          'Override PartName must start with "/".'
        );
      }
      const mapped = mapZipNameToLogicalPartName(partName.slice(1));
      if (!mapped.ok) {
        return mapped;
      }
      const key = mapped.value.toLowerCase();
      if (overrides.has(key)) {
        return errorResult(
          'OPC_CONTENT_TYPES_INVALID',
          `Duplicate override content type for "${partName}".`
        );
      }
      overrides.set(key, contentType);
    }
  }
  return ok({defaults, overrides});
}

export function contentTypeForPart(
  contentTypes: OpcContentTypes,
  logicalPartName: string
): string | undefined {
  const normalized = logicalPartName.toLowerCase();
  const override = contentTypes.overrides.get(normalized);
  if (override !== undefined) {
    return override;
  }
  const slash = normalized.lastIndexOf('/');
  const dot = normalized.lastIndexOf('.');
  if (dot === -1 || dot < slash) {
    return undefined;
  }
  return contentTypes.defaults.get(normalized.slice(dot + 1));
}

export interface OpcRelationship {
  id: string;
  type: string;
  target: string;
  targetMode: 'Internal' | 'External';
  external: boolean;
  sourcePart: string;
  resolvedTarget?: string;
}

function resolveInternalTarget(
  sourcePart: string,
  target: string
): Result<string> {
  if (
    target.length === 0 ||
    target.includes('?') ||
    target.includes('#') ||
    target.includes('\\') ||
    target.includes('\u0000')
  ) {
    return errorResult(
      'OPC_RELATIONSHIP_TARGET_INVALID',
      'Internal relationship target is an invalid part reference.'
    );
  }
  if (!sourcePart.startsWith('/')) {
    return errorResult(
      'OPC_RELATIONSHIP_TARGET_INVALID',
      'Relationship source part name must start with "/".'
    );
  }
  const base = target.startsWith('/')
    ? []
    : sourcePart.slice(1).split('/').slice(0, -1);
  const targetSegments = target.startsWith('/')
    ? target.slice(1).split('/')
    : target.split('/');
  const stack = [...base];
  for (const segment of targetSegments) {
    if (segment.length === 0) {
      return errorResult(
        'OPC_RELATIONSHIP_TARGET_INVALID',
        'Internal relationship target has an empty segment.'
      );
    }
    const decoded = parsePercentSegment(segment);
    if (!decoded.ok) {
      return decoded;
    }
    if (segment === '.' || segment === '..') {
      if (segment === '..') {
        if (stack.length === 0) {
          return errorResult(
            'OPC_RELATIONSHIP_TARGET_INVALID',
            'Internal relationship target escapes the package root.'
          );
        }
        stack.pop();
      }
      continue;
    }
    if (decoded.value === '.' || decoded.value === '..') {
      return errorResult(
        'OPC_RELATIONSHIP_TARGET_INVALID',
        'An encoded dot segment is ambiguous and is rejected.'
      );
    }
    stack.push(decoded.value);
  }
  if (stack.length === 0) {
    return errorResult(
      'OPC_RELATIONSHIP_TARGET_INVALID',
      'Internal relationship target resolves to an empty part name.'
    );
  }
  return ok(`/${stack.join('/')}`);
}

export function parseRelationships(
  bytes: Uint8Array,
  sourcePart: string,
  limits: Limits = DEFAULT_LIMITS
): Result<Array<OpcRelationship>> {
  const xml = parseXml(bytes, limits);
  if (!xml.ok) {
    return xml;
  }
  const root = xml.value.root;
  if (
    root.namespaceUri !== RELATIONSHIPS_NAMESPACE ||
    root.localName !== 'Relationships'
  ) {
    return errorResult(
      'OPC_RELATIONSHIPS_INVALID',
      'Relationships root element is not Relationships.'
    );
  }
  const relationships: Array<OpcRelationship> = [];
  const ids = new Set<string>();
  for (const child of root.children) {
    if (
      child.namespaceUri !== RELATIONSHIPS_NAMESPACE ||
      child.localName !== 'Relationship'
    ) {
      continue;
    }
    const attributeValue = (localName: string): string | undefined =>
      child.attributes.find(
        (attribute) =>
          attribute.namespaceUri === '' && attribute.localName === localName
      )?.value;
    const id = attributeValue('Id');
    const type = attributeValue('Type');
    const target = attributeValue('Target');
    const targetMode = attributeValue('TargetMode') ?? 'Internal';
    if (!id || !type || !target) {
      return errorResult(
        'OPC_RELATIONSHIPS_INVALID',
        'Relationship lacks Id, Type or Target.'
      );
    }
    if (ids.has(id)) {
      return errorResult(
        'OPC_RELATIONSHIPS_INVALID',
        `Duplicate relationship Id "${id}".`
      );
    }
    ids.add(id);
    if (targetMode !== 'Internal' && targetMode !== 'External') {
      return errorResult(
        'OPC_RELATIONSHIPS_INVALID',
        `Unknown TargetMode "${targetMode}".`
      );
    }
    if (targetMode === 'External') {
      relationships.push({
        id,
        type,
        target,
        targetMode,
        external: true,
        sourcePart,
      });
    } else {
      const resolved = resolveInternalTarget(sourcePart, target);
      if (!resolved.ok) {
        return resolved;
      }
      relationships.push({
        id,
        type,
        target,
        targetMode,
        external: false,
        sourcePart,
        resolvedTarget: resolved.value,
      });
    }
  }
  return ok(relationships);
}

export function relationshipsPartNameFor(sourcePart: string): Result<string> {
  if (sourcePart === '/') {
    return ok('/_rels/.rels');
  }
  const mapped = mapLogicalPartNameToZipName(sourcePart);
  if (!mapped.ok) {
    return mapped;
  }
  const slash = sourcePart.lastIndexOf('/');
  if (slash < 0 || slash === sourcePart.length - 1) {
    return errorResult(
      'OPC_PART_NAME_INVALID',
      'A relationship source part name must end with a segment.'
    );
  }
  return ok(
    `${sourcePart.slice(0, slash)}/_rels/${sourcePart.slice(slash + 1)}.rels`
  );
}

export interface OpcRelationshipTraversal {
  visitedParts: Array<string>;
  relationships: Array<OpcRelationship>;
}

/**
 * Reads the relationships of `startPart` and every Internal target reachable
 * from them, once each. Cycles end through the visited set; External targets
 * are reported without being read.
 */
export function traverseOpcRelationships(
  readPart: (logicalPartName: string) => Result<Uint8Array | undefined>,
  startPart = '/',
  limits: Limits = DEFAULT_LIMITS
): Result<OpcRelationshipTraversal> {
  const budget = createBudget(limits);
  const visited = new Set<string>();
  const queue: Array<string> = [];
  const relationships: Array<OpcRelationship> = [];
  const visit = (partName: string): Result<void> => {
    if (visited.has(partName)) {
      return ok(undefined);
    }
    const entry = consumeEntry(budget);
    if (!entry.ok) {
      return entry;
    }
    visited.add(partName);
    queue.push(partName);
    return ok(undefined);
  };
  const start = visit(startPart);
  if (!start.ok) {
    return start;
  }
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const sourcePart = queue[cursor]!;
    const relationshipsPart = relationshipsPartNameFor(sourcePart);
    if (!relationshipsPart.ok) {
      return relationshipsPart;
    }
    const bytes = readPart(relationshipsPart.value);
    if (!bytes.ok) {
      return bytes;
    }
    if (bytes.value === undefined) {
      continue;
    }
    const parsed = parseRelationships(bytes.value, sourcePart, limits);
    if (!parsed.ok) {
      return parsed;
    }
    for (const relationship of parsed.value) {
      const count = consumeCollectionItem(budget);
      if (!count.ok) {
        return count;
      }
      relationships.push(relationship);
      if (!relationship.external && relationship.resolvedTarget !== undefined) {
        const target = visit(relationship.resolvedTarget);
        if (!target.ok) {
          return target;
        }
      }
    }
  }
  return ok({visitedParts: [...visited], relationships});
}

export type OpcXmlElementName = 'Default' | 'Override' | 'Relationship';

export interface OpcXmlAttributeEdit {
  element: OpcXmlElementName;
  /** Unqualified attribute values that identify exactly one element. */
  match: Readonly<Record<string, string>>;
  /** Unqualified attribute whose value is replaced. */
  attribute: string;
  /** New decoded attribute value. */
  value: string;
}

export interface OpcXmlAttributeChange {
  part: 'content-types' | 'relationships';
  element: OpcXmlElementName;
  /** Matching attributes that identified the edited element. */
  identity: Readonly<Record<string, string>>;
  attribute: string;
  previousValue: string;
  value: string;
}

export interface OpcXmlEditResult {
  bytes: Uint8Array;
  /** Null when the attribute already had the requested value. */
  report: OpcXmlAttributeChange | null;
}

function unqualifiedAttribute(
  element: XmlElement,
  localName: string
): XmlElement['attributes'][number] | undefined {
  return element.attributes.find(
    (attribute) =>
      attribute.namespaceUri === '' && attribute.localName === localName
  );
}

/**
 * Replaces one attribute value in a content-types or relationships part with a
 * range edit and reports the single entry it changed. A value that is already
 * present returns the input unchanged with no report.
 */
export function editOpcXmlAttribute(
  bytes: Uint8Array,
  edit: OpcXmlAttributeEdit,
  limits: Limits = DEFAULT_LIMITS
): Result<OpcXmlEditResult> {
  const isRelationship = edit.element === 'Relationship';
  const namespace = isRelationship
    ? RELATIONSHIPS_NAMESPACE
    : CONTENT_TYPES_NAMESPACE;
  const rootName = isRelationship ? 'Relationships' : 'Types';
  const parsed = parseXml(bytes, limits);
  if (!parsed.ok) {
    return parsed;
  }
  if (
    parsed.value.root.namespaceUri !== namespace ||
    parsed.value.root.localName !== rootName
  ) {
    return errorResult(
      isRelationship
        ? 'OPC_RELATIONSHIPS_INVALID'
        : 'OPC_CONTENT_TYPES_INVALID',
      `The OPC XML root element is not ${rootName}.`
    );
  }
  const matchEntries = Object.entries(edit.match);
  if (matchEntries.length === 0) {
    return errorResult(
      'OPC_EDIT_INVALID',
      'An OPC XML attribute edit needs at least one identifying attribute.'
    );
  }
  const matches = parsed.value.elements.filter(
    (element) =>
      element.namespaceUri === namespace &&
      element.localName === edit.element &&
      matchEntries.every(
        ([localName, expected]) =>
          unqualifiedAttribute(element, localName)?.value === expected
      )
  );
  if (matches.length !== 1) {
    return errorResult(
      'OPC_EDIT_INVALID',
      matches.length === 0
        ? `No ${edit.element} element matches the requested attributes.`
        : `${matches.length} ${edit.element} elements match the requested attributes.`
    );
  }
  const element = matches[0]!;
  const attribute = unqualifiedAttribute(element, edit.attribute);
  if (attribute === undefined) {
    return errorResult(
      'OPC_EDIT_INVALID',
      `${edit.element} has no "${edit.attribute}" attribute.`
    );
  }
  if (attribute.value === edit.value) {
    return ok({bytes, report: null});
  }
  const edited = replaceXmlStringRange(
    parsed.value,
    attribute.valueStart,
    attribute.valueEnd,
    escapeXmlAttribute(edit.value, attribute.quote)
  );
  if (!edited.ok) {
    return edited;
  }
  return ok({
    bytes: edited.value,
    report: {
      part: isRelationship ? 'relationships' : 'content-types',
      element: edit.element,
      identity: {...edit.match},
      attribute: edit.attribute,
      previousValue: attribute.value,
      value: edit.value,
    },
  });
}

export {xmlTextContent};
