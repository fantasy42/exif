import type {TiffEntry, TiffGraph, TiffIfd} from '../codecs/exif-tiff.ts';
import type {Diagnostic, Entry, RawValue, TypedValue} from '../core/model.ts';
import type {
  ExifIfdKind,
  ExifMapping,
  FieldDefinition,
  FieldId,
} from '../core/registry.ts';
import type {ImageInspectionDraft} from './image-inspection.ts';

import {decodeTiffEntryValue, decodeTiffIntegers} from '../codecs/exif-tiff.ts';
import {TIFF_STRUCTURAL_TAGS} from '../codecs/exif-tiff-types.ts';
import {error, warning} from '../core/diagnostics.ts';
import {decodeDefinitionValue} from './exif-field-values.ts';
import {IMAGE_FIELD_DEFINITIONS} from './image-inspection.ts';

export interface ExifThumbnail {
  bytes: Uint8Array;
  offsetEntry: TiffEntry;
  lengthEntry: TiffEntry;
}

const TIFF_TYPE_NAMES: Readonly<Record<number, string>> = {
  1: 'BYTE',
  2: 'ascii',
  3: 'SHORT',
  4: 'LONG',
  5: 'RATIONAL',
  6: 'SBYTE',
  7: 'UNDEFINED',
  8: 'SSHORT',
  9: 'SLONG',
  10: 'SRATIONAL',
  11: 'FLOAT',
  12: 'DOUBLE',
  13: 'IFD',
};

export function hexTag(tag: number): string {
  return `0x${tag.toString(16).toUpperCase().padStart(4, '0')}`;
}

export function exifIfdKind(ifd: TiffIfd): ExifIfdKind | 'other' {
  if (ifd.role === 'ifd0') {
    return 'ifd0';
  }
  if (ifd.role === 'next') {
    return ifd.chainIndex === 1 ? 'ifd1' : 'other';
  }
  if (ifd.role === 'exif') {
    return 'exif';
  }
  if (ifd.role === 'gps') {
    return 'gps';
  }
  if (ifd.role === 'interop') {
    return 'interop';
  }
  if (ifd.role === 'subifd') {
    return 'subifd';
  }
  return 'other';
}

export interface IfdNames {
  scope: string;
  keyName: string;
}

function baseIfdNames(ifd: TiffIfd): IfdNames {
  const kind = exifIfdKind(ifd);
  if (kind === 'ifd0') {
    return {scope: 'ifd0', keyName: 'IFD0'};
  }
  if (kind === 'ifd1') {
    return {scope: 'ifd1', keyName: 'IFD1'};
  }
  if (kind === 'exif') {
    return {scope: 'exif', keyName: 'ExifIFD'};
  }
  if (kind === 'gps') {
    return {scope: 'gps', keyName: 'GPS'};
  }
  if (kind === 'interop') {
    return {scope: 'interop', keyName: 'InteropIFD'};
  }
  if (kind === 'subifd') {
    return {
      scope: `subifd${ifd.chainIndex}`,
      keyName: `SubIFD${ifd.chainIndex}`,
    };
  }
  return {scope: `ifd${ifd.chainIndex}`, keyName: `IFD${ifd.chainIndex}`};
}

export function nameTiffIfds(
  ifds: ReadonlyArray<TiffIfd>
): Map<TiffIfd, IfdNames> {
  const names = new Map<TiffIfd, IfdNames>();
  const usedScopes = new Set<string>();
  const usedKeys = new Set<string>();
  for (const ifd of ifds) {
    const base = baseIfdNames(ifd);
    let suffix = 1;
    let name = base;
    while (usedScopes.has(name.scope) || usedKeys.has(name.keyName)) {
      suffix += 1;
      name = {
        scope: `${base.scope}-${suffix}`,
        keyName: `${base.keyName}-${suffix}`,
      };
    }
    usedScopes.add(name.scope);
    usedKeys.add(name.keyName);
    names.set(ifd, name);
  }
  return names;
}

export function companionCandidateIfds(
  valueIfd: TiffIfd,
  valueKind: ExifIfdKind,
  companionKind: ExifIfdKind,
  graph: TiffGraph
): Array<TiffIfd> {
  if (companionKind === valueKind) {
    return [valueIfd];
  }
  return graph.ifds.filter(
    (candidate) =>
      exifIfdKind(candidate) === companionKind &&
      candidate.parentOffset === valueIfd.offset
  );
}

interface ExifMappingIndex {
  byIfdTag: Map<string, FieldId>;
}

function mappingKey(ifd: ExifIfdKind, tag: number): string {
  return `${ifd}:${tag}`;
}

function buildMappingIndex(): ExifMappingIndex {
  const byIfdTag = new Map<string, FieldId>();
  for (const definition of IMAGE_FIELD_DEFINITIONS) {
    for (const mapping of definition.exif ?? []) {
      const key = mappingKey(mapping.ifd, mapping.tag);
      if (!byIfdTag.has(key)) {
        byIfdTag.set(key, definition.id);
      }
    }
  }
  return {byIfdTag};
}

const MAPPING_INDEX = buildMappingIndex();

function fieldIdForMapping(ifd: TiffIfd, tag: number): FieldId | undefined {
  const kind = exifMappingIfdKind(ifd);
  if (kind === 'other') {
    return undefined;
  }
  return MAPPING_INDEX.byIfdTag.get(mappingKey(kind, tag));
}

export function exifMappingIfdKind(ifd: TiffIfd): ExifIfdKind | 'other' {
  const kind = exifIfdKind(ifd);
  return kind === 'ifd1' ? 'ifd0' : kind;
}

function entryRole(ifd: TiffIfd, entry: TiffEntry): Entry['role'] {
  if (TIFF_STRUCTURAL_TAGS.has(entry.tag)) {
    return 'structure';
  }
  const field = fieldIdForMapping(ifd, entry.tag);
  if (field === 'technical.bitsPerChannel') {
    return 'structure';
  }
  if (field === 'technical.orientation') {
    return 'interpretation';
  }
  return 'metadata';
}

function toEntryWarning(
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

export interface DecodedEntry {
  entry: TiffEntry;
  field: FieldId | undefined;
  decoded: ReturnType<typeof decodeTiffEntryValue>;
  raw: RawValue;
  value?: TypedValue | null;
  valueState?: Entry['valueState'];
  diagnostics: Array<Diagnostic>;
}

function decodeEntry(
  graph: TiffGraph,
  ifd: TiffIfd,
  entry: TiffEntry,
  subject: string,
  scope: string
): DecodedEntry {
  const field = fieldIdForMapping(ifd, entry.tag);
  if (!entry.typeKnown || entry.valueBytes === null) {
    const diagnostic = warning(
      'TIFF_TYPE_UNKNOWN',
      `Tag ${hexTag(entry.tag)} has unknown TIFF field type ${entry.type}.`,
      {subject, scope}
    );
    return {
      entry,
      field,
      decoded: {
        ok: false,
        error: error('TIFF_TYPE_UNKNOWN', diagnostic.message),
      },
      raw: {
        type: 'exif.unknown',
        data: {type: entry.type, count: entry.count},
      },
      value: null,
      valueState: 'invalid',
      diagnostics: [diagnostic],
    };
  }
  const bytes = entry.valueBytes.slice();
  const typeName = TIFF_TYPE_NAMES[entry.type] ?? `type${entry.type}`;
  const decoded = decodeTiffEntryValue(entry, graph.byteOrder);
  if (!decoded.ok) {
    return {
      entry,
      field,
      decoded,
      raw: {type: `exif.${typeName}`, data: null, bytes},
      value: null,
      valueState: 'invalid',
      diagnostics: [toEntryWarning(decoded.error, subject, scope)],
    };
  }
  switch (decoded.value.kind) {
    case 'ascii':
      return {
        entry,
        field,
        decoded,
        raw: {
          type: `exif.${typeName}`,
          data: decoded.value.text,
          bytes,
          text: decoded.value.text,
        },
        value: {kind: 'text', text: decoded.value.text},
        valueState: 'known',
        diagnostics: [],
      };
    case 'integers':
      return {
        entry,
        field,
        decoded,
        raw: {
          type: `exif.${typeName}`,
          data: [...decoded.value.values],
          bytes,
        },
        value: {kind: 'integer-list', values: [...decoded.value.values]},
        valueState: 'known',
        diagnostics: [],
      };
    case 'rationals':
      return {
        entry,
        field,
        decoded,
        raw: {
          type: `exif.${typeName}`,
          data: decoded.value.values.map((value) => ({...value})),
          bytes,
        },
        diagnostics: [],
      };
    case 'floats':
      return {
        entry,
        field,
        decoded,
        raw: {
          type: `exif.${typeName}`,
          data: [...decoded.value.values],
          bytes,
        },
        diagnostics: [],
      };
    case 'bytes':
      return {
        entry,
        field,
        decoded,
        raw: {
          type: `exif.${typeName}`,
          data: decoded.value.bytes.slice(),
          bytes,
        },
        value: {kind: 'bytes', bytes: decoded.value.bytes.slice()},
        valueState: 'known',
        diagnostics: [],
      };
  }
}

function companionMappings(definition: FieldDefinition): Array<ExifMapping> {
  return (definition.exif ?? []).filter(
    (mapping) => mapping.role === 'companion'
  );
}

export interface ReadExifCarrierInput {
  draft: ImageInspectionDraft;
  subject: string;
  carrierScope: string;
  graph: TiffGraph;
}

export function readExifCarrier(input: ReadExifCarrierInput): void {
  const {draft, subject, carrierScope, graph} = input;
  const ifdNames = nameTiffIfds(graph.ifds);
  const decodedEntries = new Map<TiffEntry, DecodedEntry>();
  const entriesById = new Map<number, Map<number, Array<Entry>>>();
  for (const ifd of graph.ifds) {
    const ifdName = ifdNames.get(ifd)!;
    const ifdScope = `${carrierScope}/${ifdName.scope}`;
    const byTag = new Map<number, Array<Entry>>();
    entriesById.set(ifd.offset, byTag);
    for (const entry of ifd.entries) {
      const decoded = decodeEntry(graph, ifd, entry, subject, ifdScope);
      decodedEntries.set(entry, decoded);
      const field = decoded.field;
      const structural = entryRole(ifd, entry) === 'structure';
      const readOnly = structural || field === 'technical.bitsPerChannel';
      const mapped = field !== undefined;
      const board = draft.addEntry({
        subject,
        scope: ifdScope,
        family: 'exif',
        key: `exif:${ifdName.keyName}/${hexTag(entry.tag)}`,
        part: `index:${entry.index}`,
        raw: decoded.raw,
        role: entryRole(ifd, entry),
        editable: mapped && !readOnly,
        deletable: mapped && !readOnly,
        ...(decoded.value === undefined ? null : {value: decoded.value}),
        ...(decoded.valueState === undefined
          ? null
          : {valueState: decoded.valueState}),
        diagnostics: decoded.diagnostics,
      });
      const list = byTag.get(entry.tag);
      if (list) {
        list.push(board);
      } else {
        byTag.set(entry.tag, [board]);
      }
    }
  }
  for (const diagnostic of graph.diagnostics) {
    draft.addDiagnostic({
      ...diagnostic,
      ...(diagnostic.subject === undefined ? {subject} : null),
      ...(diagnostic.scope === undefined ? {scope: carrierScope} : null),
    });
  }

  for (const definition of IMAGE_FIELD_DEFINITIONS) {
    const valueMappings = (definition.exif ?? []).filter(
      (mapping) => mapping.role === 'value'
    );
    for (const mapping of valueMappings) {
      const ifds = graph.ifds.filter(
        (ifd) => exifMappingIfdKind(ifd) === mapping.ifd
      );
      for (const ifd of ifds) {
        const ifdName = ifdNames.get(ifd)!;
        const ifdScope = `${carrierScope}/${ifdName.scope}`;
        const matchingEntries = ifd.entries.filter(
          (entry) => entry.tag === mapping.tag
        );
        for (const [duplicateIndex, valueEntry] of matchingEntries.entries()) {
          const decodedValue = decodedEntries.get(valueEntry);
          if (!decodedValue) {
            continue;
          }
          const valueBoard = entriesById.get(ifd.offset)?.get(mapping.tag)?.[
            duplicateIndex
          ];
          if (!valueBoard) {
            continue;
          }
          const companionDecoded = new Map<number, DecodedEntry>();
          const companionEntryIds: Array<string> = [];
          for (const companionMapping of companionMappings(definition)) {
            const candidateIfds = companionCandidateIfds(
              ifd,
              mapping.ifd,
              companionMapping.ifd,
              graph
            );
            const companionCandidates: Array<{
              ifd: TiffIfd;
              entry: TiffEntry;
            }> = [];
            for (const candidateIfd of candidateIfds) {
              for (const candidateEntry of candidateIfd.entries) {
                if (candidateEntry.tag === companionMapping.tag) {
                  companionCandidates.push({
                    ifd: candidateIfd,
                    entry: candidateEntry,
                  });
                }
              }
            }
            if (companionCandidates.length === 0) {
              continue;
            }
            if (companionCandidates.length > 1) {
              valueBoard.diagnostics.push(
                warning(
                  'EXIF_COMPANION_AMBIGUOUS',
                  `Companion tag ${hexTag(companionMapping.tag)} has more than one candidate in the owning IFD block.`,
                  {subject, scope: ifdScope}
                )
              );
              continue;
            }
            const companion = companionCandidates[0]!;
            const decodedCompanion = decodedEntries.get(companion.entry);
            const entryBoard = entriesById
              .get(companion.ifd.offset)
              ?.get(companionMapping.tag)?.[0];
            if (decodedCompanion && entryBoard) {
              companionDecoded.set(companionMapping.tag, decodedCompanion);
              companionEntryIds.push(entryBoard.id);
            }
          }
          const decodedOccurrence = decodeDefinitionValue(
            definition,
            decodedValue,
            companionDecoded,
            graph.byteOrder
          );
          if (decodedOccurrence.diagnostics.length > 0) {
            for (const diagnostic of decodedOccurrence.diagnostics) {
              valueBoard.diagnostics.push(
                toEntryWarning(diagnostic, subject, ifdScope)
              );
            }
          }
          const readOnly = definition.id === 'technical.bitsPerChannel';
          const location = `${ifdScope}/${hexTag(mapping.tag)}`;
          draft.addOccurrence({
            subject,
            field: definition.id,
            valueKind: definition.valueKind,
            location,
            ...(matchingEntries.length === 1
              ? null
              : {part: `duplicate:${duplicateIndex}`}),
            scope: ifdScope,
            entries: [valueBoard.id, ...companionEntryIds],
            value: decodedOccurrence.value,
            state: decodedOccurrence.state,
            editable: !readOnly,
            deletable: !readOnly,
          });
        }
      }
    }
  }
}

export interface ExifThumbnailResult {
  thumbnail?: ExifThumbnail;
  diagnostics: Array<Diagnostic>;
}

export function findExifThumbnail(
  graph: TiffGraph,
  tiffBytes: Uint8Array,
  subject: string,
  scope: string
): ExifThumbnailResult {
  const ifd1 = graph.ifds.find((ifd) => exifIfdKind(ifd) === 'ifd1');
  if (!ifd1) {
    return {diagnostics: []};
  }
  const offsetEntry = ifd1.entries.find((entry) => entry.tag === 0x02_01);
  const lengthEntry = ifd1.entries.find((entry) => entry.tag === 0x02_02);
  if (!offsetEntry && !lengthEntry) {
    return {diagnostics: []};
  }
  if (!offsetEntry || !lengthEntry) {
    return {
      diagnostics: [
        warning(
          'EXIF_THUMBNAIL_INVALID',
          'EXIF IFD1 thumbnail has only one of offset and length.',
          {subject, scope}
        ),
      ],
    };
  }
  const offset = decodeTiffIntegers(offsetEntry, graph.byteOrder);
  const length = decodeTiffIntegers(lengthEntry, graph.byteOrder);
  if (
    !offset.ok ||
    !length.ok ||
    offset.value.length !== 1 ||
    length.value.length !== 1
  ) {
    return {
      diagnostics: [
        warning(
          'EXIF_THUMBNAIL_INVALID',
          'EXIF IFD1 thumbnail offset or length is not one integer.',
          {subject, scope}
        ),
      ],
    };
  }
  const start = offset.value[0]!;
  const count = length.value[0]!;
  if (
    start < 0 ||
    count <= 0 ||
    start + count > tiffBytes.byteLength ||
    !Number.isSafeInteger(start + count)
  ) {
    return {
      diagnostics: [
        warning(
          'EXIF_THUMBNAIL_INVALID',
          'EXIF IFD1 thumbnail range is outside the TIFF block.',
          {subject, scope}
        ),
      ],
    };
  }
  return {
    thumbnail: {
      bytes: tiffBytes.slice(start, start + count),
      offsetEntry,
      lengthEntry,
    },
    diagnostics: [],
  };
}
