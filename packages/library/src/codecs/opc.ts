import {errorResult, ok} from '../core/result.ts';
import type {Result} from '../core/model.ts';
import {decodeUtf8} from '../core/values.ts';
import {DEFAULT_LIMITS} from '../core/limits.ts';
import type {Limits} from '../core/model.ts';
import {parseXml, xmlTextContent} from './xml.ts';

export const CONTENT_TYPES_NAMESPACE =
  'http://schemas.openxmlformats.org/package/2006/content-types';
export const RELATIONSHIPS_NAMESPACE =
  'http://schemas.openxmlformats.org/package/2006/relationships';
export const OPC_RELATIONSHIPS_CONTENT_TYPE =
  'application/vnd.openxmlformats-package.relationships+xml';
export const OPC_CONTENT_TYPES_PART = '[Content_Types].xml';

const UTF8_ENCODER = new TextEncoder();
const ASCII_HEX = '0123456789ABCDEF';

function percentEncodeByte(byte: number): string {
  return `%${ASCII_HEX[byte >>> 4]}${ASCII_HEX[byte & 0x0f]}`;
}

function parsePercentSegment(
  segment: string,
  allowRawNonAscii = false
): Result<string> {
  const bytes: Array<number> = [];
  for (let index = 0; index < segment.length; index += 1) {
    const code = segment.charCodeAt(index);
    if (code > 0x7f && !allowRawNonAscii) {
      return errorResult(
        'OPC_PART_NAME_INVALID',
        'A ZIP item name contains a non-ASCII character; it must be percent-encoded.'
      );
    }
    if (code > 0x7f) {
      const codePoint = segment.codePointAt(index)!;
      for (const byte of UTF8_ENCODER.encode(String.fromCodePoint(codePoint))) {
        bytes.push(byte);
      }
      if (codePoint > 0xff_ff) {
        index += 1;
      }
      continue;
    }
    if (segment[index] === '%') {
      if (index + 2 >= segment.length) {
        return errorResult(
          'OPC_PART_NAME_INVALID',
          'A percent escape is truncated.'
        );
      }
      const hex = segment.slice(index + 1, index + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
        return errorResult(
          'OPC_PART_NAME_INVALID',
          'A percent escape is malformed.'
        );
      }
      bytes.push(Number.parseInt(hex, 16));
      index += 2;
    } else {
      bytes.push(code);
    }
  }
  const decoded = decodeUtf8(Uint8Array.from(bytes));
  if (!decoded.ok) {
    return errorResult(
      'OPC_PART_NAME_INVALID',
      'Percent-decoded part-name bytes are not valid UTF-8.'
    );
  }
  if (decoded.value.includes('/') || decoded.value.includes('\\')) {
    return errorResult(
      'OPC_PART_NAME_INVALID',
      'An encoded slash or backslash is not allowed inside a part-name segment.'
    );
  }
  return ok(decoded.value);
}

export function mapLogicalPartNameToZipName(
  logicalPartName: string
): Result<string> {
  if (
    !logicalPartName.startsWith('/') ||
    logicalPartName.includes('?') ||
    logicalPartName.includes('#') ||
    logicalPartName.includes('\\') ||
    logicalPartName.includes('\u0000')
  ) {
    return errorResult(
      'OPC_PART_NAME_INVALID',
      'A logical part name must start with "/" and contain no query, fragment, backslash or NUL.'
    );
  }
  const segments = logicalPartName.slice(1).split('/');
  if (segments.some((segment) => segment.length === 0)) {
    return errorResult(
      'OPC_PART_NAME_INVALID',
      'A logical part name cannot contain an empty segment.'
    );
  }
  const encodedSegments: Array<string> = [];
  for (const segment of segments) {
    const decoded = parsePercentSegment(segment, true);
    if (!decoded.ok) {
      return decoded;
    }
    if (
      segment === '.' ||
      segment === '..' ||
      decoded.value === '.' ||
      decoded.value === '..'
    ) {
      return errorResult(
        'OPC_PART_NAME_INVALID',
        'A logical part name cannot contain dot segments.'
      );
    }
    let encoded = '';
    for (const character of segment) {
      const codePoint = character.codePointAt(0)!;
      if (codePoint <= 0x7f) {
        encoded += character;
      } else {
        for (const byte of UTF8_ENCODER.encode(character)) {
          encoded += percentEncodeByte(byte);
        }
      }
    }
    encodedSegments.push(encoded);
  }
  const result = encodedSegments.join('/');
  for (let index = 0; index < result.length; index += 1) {
    if (result.charCodeAt(index) > 0x7f) {
      return errorResult(
        'OPC_PART_NAME_INVALID',
        'Mapped ZIP item name is not ASCII.'
      );
    }
  }
  return ok(result);
}

export function mapZipNameToLogicalPartName(zipName: string): Result<string> {
  if (
    zipName.length === 0 ||
    zipName.startsWith('/') ||
    zipName.includes('\\') ||
    zipName.includes('\u0000')
  ) {
    return errorResult(
      'OPC_PART_NAME_INVALID',
      'ZIP item name is not a relative URI item name.'
    );
  }
  const segments = zipName.split('/');
  if (segments.some((segment) => segment.length === 0)) {
    return errorResult(
      'OPC_PART_NAME_INVALID',
      'ZIP item name contains an empty segment.'
    );
  }
  const decodedSegments: Array<string> = [];
  for (const segment of segments) {
    const decoded = parsePercentSegment(segment);
    if (!decoded.ok) {
      return decoded;
    }
    if (
      segment === '.' ||
      segment === '..' ||
      decoded.value === '.' ||
      decoded.value === '..'
    ) {
      return errorResult(
        'OPC_PART_NAME_INVALID',
        'ZIP item name contains a dot segment.'
      );
    }
    decodedSegments.push(decoded.value);
  }
  return ok(`/${decodedSegments.join('/')}`);
}

function collisionKeys(partName: string): Array<string> {
  const keys = new Set<string>();
  const add = (value: string): void => {
    keys.add(value);
    keys.add(value.normalize('NFC'));
    keys.add(value.normalize('NFD'));
  };
  add(partName.toLowerCase());
  const mapped = mapLogicalPartNameToZipName(partName);
  if (mapped.ok) {
    add(mapped.value.toLowerCase());
  }
  const decodedSegments: Array<string> = [];
  let decodedOk = true;
  for (const segment of partName.slice(1).split('/')) {
    const decoded = parsePercentSegment(segment, true);
    if (!decoded.ok) {
      decodedOk = false;
      break;
    }
    decodedSegments.push(decoded.value);
  }
  if (decodedOk) {
    add(`/${decodedSegments.join('/')}`.toLowerCase());
  }
  return [...keys];
}

export function checkOpcPartNames(
  partNames: ReadonlyArray<string>
): Result<void> {
  const seen = new Map<string, string>();
  for (const partName of partNames) {
    const mapped = mapLogicalPartNameToZipName(partName);
    if (!mapped.ok) {
      return mapped;
    }
    for (const key of collisionKeys(partName)) {
      const existing = seen.get(key);
      if (existing !== undefined && existing !== partName) {
        return errorResult(
          'OPC_PART_NAME_COLLISION',
          `OPC part names "${existing}" and "${partName}" collide after case, normalization or ZIP mapping.`
        );
      }
      seen.set(key, partName);
    }
  }
  return ok(undefined);
}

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
    stack.push(segment);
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

export {xmlTextContent};
