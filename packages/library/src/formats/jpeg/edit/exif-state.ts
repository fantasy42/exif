import type {TiffEntry, TiffIfd} from '../../../codecs/exif-tiff/index.ts';
import type {
  Occurrence,
  Result,
  TypedValue,
} from '../../../core/contracts/model.ts';
import type {
  ExifIfdKind,
  ExifMapping,
  FieldDefinition,
} from '../../../core/fields/registry.ts';
import type {EncodedExifAtom} from '../../../image/exif/index.ts';
import type {ExifAddHome, RootExifCarrier} from './exif-carriers.ts';

import {TIFF_ROLE_BY_POINTER} from '../../../codecs/exif-tiff/index.ts';
import {errorResult, ok} from '../../../core/contracts/result.ts';
import {exifIfdKind} from '../../../image/exif/index.ts';

export const RESOLUTION_UNIT_TAG = 0x01_28;
export const X_RESOLUTION_TAG = 0x01_1a;
export const Y_RESOLUTION_TAG = 0x01_1b;

export function rolePointerTag(kind: ExifIfdKind): number | undefined {
  for (const [tag, role] of TIFF_ROLE_BY_POINTER) {
    if (role === kind && role !== 'subifd') {
      return tag;
    }
  }
  return undefined;
}

export function rootIfdOffset(carrier: RootExifCarrier): number | undefined {
  return carrier.graph?.ifds.find((ifd) => ifd.role === 'ifd0')?.offset;
}

export interface EditSpec {
  valueBytes: Uint8Array | null;
  type?: number;
  allowTypeChange?: boolean;
}

export interface CreatedIfdState {
  ifdKind: ExifIfdKind;
  parentIfdOffset: number;
  pointerTag: number;
  entries: Map<number, EncodedExifAtom>;
}

export interface CarrierState {
  edits: Map<number, Map<number, EditSpec>>;
  created: Map<string, CreatedIfdState>;
}

export interface NewCarrierState {
  entries: Map<ExifIfdKind, Map<number, EncodedExifAtom>>;
}

export type CompanionTarget =
  | {kind: 'existing'; ifdOffset: number}
  | {kind: 'created'; parentIfdOffset: number; ifdKind: ExifIfdKind}
  | {kind: 'new'; ifdKind: ExifIfdKind};

export interface WriteIntent {
  opIndex: number;
  kind: 'set' | 'delete';
  definition: FieldDefinition;
  value?: TypedValue;
  isAdd: boolean;
  mapping: ExifMapping;
  carrier: RootExifCarrier | null;
  valueIfd?: TiffIfd;
  valueIfdKind: ExifIfdKind;
  valueCreate: boolean;
  carriers: ReadonlyArray<RootExifCarrier>;
  companions: Map<number, {ifd: TiffIfd; entry: TiffEntry}>;
  ambiguousCompanions: Array<number>;
}

export function byteOrderOf(intent: WriteIntent): 'little' | 'big' {
  return intent.carrier?.graph?.byteOrder ?? 'little';
}

export function resolutionKey(intent: WriteIntent): string | null {
  if (!intent.carrier || !intent.valueIfd) {
    return null;
  }
  return `${intent.carrier.ordinal}:${intent.valueIfd.offset}`;
}

export function originalResolutionPresence(intent: WriteIntent): {
  x: boolean;
  y: boolean;
} {
  const ifd = intent.valueIfd;
  if (!ifd) {
    return {x: false, y: false};
  }
  return {
    x: ifd.entries.some((entry) => entry.tag === X_RESOLUTION_TAG),
    y: ifd.entries.some((entry) => entry.tag === Y_RESOLUTION_TAG),
  };
}

export function findOccurrence(
  inspection: {
    subjects: ReadonlyArray<{
      id: string;
      fields: ReadonlyArray<{
        field: string;
        occurrences: ReadonlyArray<Occurrence>;
      }>;
    }>;
  },
  id: string
): {occurrence: Occurrence; field: string} | undefined {
  const root = inspection.subjects.find((subject) => subject.id === 'root');
  if (!root) {
    return undefined;
  }
  for (const field of root.fields) {
    for (const occurrence of field.occurrences) {
      if (occurrence.id === id) {
        return {occurrence, field: field.field};
      }
    }
  }
  return undefined;
}

export function putExistingEdit(
  state: CarrierState,
  ifdOffset: number,
  tag: number,
  spec: EditSpec
): Result<void> {
  const byTag = state.edits.get(ifdOffset) ?? new Map<number, EditSpec>();
  const existing = byTag.get(tag);
  if (existing) {
    if (existing.valueBytes === null && spec.valueBytes === null) {
      return ok(undefined);
    }
    if (
      existing.valueBytes === null ||
      spec.valueBytes === null ||
      existing.type !== spec.type ||
      existing.valueBytes.length !== spec.valueBytes.length ||
      !existing.valueBytes.every(
        (byte, index) => byte === spec.valueBytes![index]
      )
    ) {
      return errorResult(
        'TIFF_EDIT_INVALID',
        `Conflicting edits for tag 0x${tag.toString(16)} in IFD ${ifdOffset}.`
      );
    }
    return ok(undefined);
  }
  byTag.set(tag, spec);
  state.edits.set(ifdOffset, byTag);
  return ok(undefined);
}

export function putCreatedEntry(
  state: CarrierState,
  parentIfdOffset: number,
  ifdKind: ExifIfdKind,
  atom: EncodedExifAtom
): Result<void> {
  const pointerTag = rolePointerTag(ifdKind);
  if (pointerTag === undefined) {
    return errorResult(
      'TIFF_EDIT_INVALID',
      `IFD kind ${ifdKind} cannot be created under IFD ${parentIfdOffset}.`
    );
  }
  if (ifdKind === 'ifd0' || ifdKind === 'ifd1' || ifdKind === 'subifd') {
    return errorResult(
      'TIFF_EDIT_INVALID',
      `IFD kind ${ifdKind} cannot be created.`
    );
  }
  const key = `${parentIfdOffset}:${ifdKind}`;
  const created = state.created.get(key) ?? {
    ifdKind,
    parentIfdOffset,
    pointerTag,
    entries: new Map<number, EncodedExifAtom>(),
  };
  const existing = created.entries.get(atom.tag);
  if (existing) {
    if (
      existing.type !== atom.type ||
      existing.valueBytes.length !== atom.valueBytes.length ||
      !existing.valueBytes.every(
        (byte, index) => byte === atom.valueBytes[index]
      )
    ) {
      return errorResult(
        'TIFF_EDIT_INVALID',
        `Conflicting entries for tag 0x${atom.tag.toString(16)} in a created IFD.`
      );
    }
    return ok(undefined);
  }
  created.entries.set(atom.tag, atom);
  state.created.set(key, created);
  return ok(undefined);
}

export function putNewEntry(
  state: NewCarrierState,
  ifdKind: ExifIfdKind,
  atom: EncodedExifAtom
): Result<void> {
  const entries =
    state.entries.get(ifdKind) ?? new Map<number, EncodedExifAtom>();
  const existing = entries.get(atom.tag);
  if (existing) {
    if (
      existing.type !== atom.type ||
      existing.valueBytes.length !== atom.valueBytes.length ||
      !existing.valueBytes.every(
        (byte, index) => byte === atom.valueBytes[index]
      )
    ) {
      return errorResult(
        'TIFF_EDIT_INVALID',
        `Conflicting entries for tag 0x${atom.tag.toString(16)} in a new EXIF block.`
      );
    }
    return ok(undefined);
  }
  entries.set(atom.tag, atom);
  state.entries.set(ifdKind, entries);
  return ok(undefined);
}

export function findCompanionTarget(
  intent: WriteIntent,
  companionIfd: ExifIfdKind,
  companionTag: number
): Result<CompanionTarget> {
  const existing = intent.companions.get(companionTag);
  if (existing) {
    return ok({kind: 'existing', ifdOffset: existing.ifd.offset});
  }
  if (intent.carrier === null) {
    return ok({kind: 'new', ifdKind: companionIfd});
  }
  if (companionIfd === intent.valueIfdKind) {
    if (!intent.valueIfd) {
      const root = intent.carrier.graph
        ? intent.carrier.graph.ifds.find((ifd) => ifd.role === 'ifd0')
        : undefined;
      if (intent.valueIfdKind === 'ifd0' && root) {
        return ok({kind: 'existing', ifdOffset: root.offset});
      }
      if (root) {
        return ok({
          kind: 'created',
          parentIfdOffset: root.offset,
          ifdKind: intent.valueIfdKind,
        });
      }
      return errorResult(
        'TIFF_EDIT_INVALID',
        'EXIF carrier has no root IFD for the companion.'
      );
    }
    return ok({kind: 'existing', ifdOffset: intent.valueIfd.offset});
  }
  if (!intent.valueIfd || !intent.carrier.graph) {
    return errorResult(
      'EXIF_COMPANION_AMBIGUOUS',
      'Companion IFD ownership is ambiguous.'
    );
  }
  const candidates = intent.carrier.graph.ifds.filter(
    (ifd) =>
      exifIfdKind(ifd) === companionIfd &&
      ifd.parentOffset === intent.valueIfd!.offset
  );
  if (candidates.length > 1) {
    return errorResult(
      'EXIF_COMPANION_AMBIGUOUS',
      `Companion tag 0x${companionTag.toString(16)} has more than one owning IFD.`
    );
  }
  if (candidates.length === 1) {
    return ok({kind: 'existing', ifdOffset: candidates[0]!.offset});
  }
  return ok({
    kind: 'created',
    parentIfdOffset: intent.valueIfd.offset,
    ifdKind: companionIfd,
  });
}

export function resolveAddCompanions(
  definition: FieldDefinition,
  home: ExifAddHome
): Result<{
  companions: Map<number, {ifd: TiffIfd; entry: TiffEntry}>;
  ambiguous: Array<number>;
}> {
  const companions = new Map<number, {ifd: TiffIfd; entry: TiffEntry}>();
  const ambiguous: Array<number> = [];
  if (home.isNewCarrier || !home.carrier?.graph) {
    return ok({companions, ambiguous});
  }
  const graph = home.carrier.graph;
  for (const companionMapping of definition.exif ?? []) {
    if (companionMapping.role !== 'companion') {
      continue;
    }
    const candidateIfds =
      companionMapping.ifd === home.mapping.ifd
        ? home.ifd
          ? [home.ifd]
          : []
        : home.ifd
          ? graph.ifds.filter(
              (ifd) =>
                exifIfdKind(ifd) === companionMapping.ifd &&
                ifd.parentOffset === home.ifd!.offset
            )
          : [];
    const candidates: Array<{ifd: TiffIfd; entry: TiffEntry}> = [];
    for (const candidateIfd of candidateIfds) {
      for (const candidateEntry of candidateIfd.entries) {
        if (candidateEntry.tag === companionMapping.tag) {
          candidates.push({ifd: candidateIfd, entry: candidateEntry});
        }
      }
    }
    if (candidates.length > 1) {
      ambiguous.push(companionMapping.tag);
    } else if (candidates.length === 1) {
      companions.set(companionMapping.tag, candidates[0]!);
    }
  }
  return ok({companions, ambiguous});
}
