import type {
  TiffEntry,
  TiffGraph,
  TiffIfd,
} from '../../../codecs/exif-tiff/index.ts';
import type {
  Diagnostic,
  Limits,
  Occurrence,
  Result,
} from '../../../core/contracts/model.ts';
import type {
  ExifIfdKind,
  ExifMapping,
  FieldDefinition,
} from '../../../core/fields/registry.ts';
import type {JpegFile} from '../container/types.ts';

import {parseTiff} from '../../../codecs/exif-tiff/index.ts';
import {errorResult, ok} from '../../../core/contracts/result.ts';
import {startsWithBytes} from '../../../core/primitives/bytes.ts';
import {makeEntryId} from '../../../core/primitives/ids.ts';
import {
  companionCandidateIfds,
  exifIfdKind,
  exifMappingIfdKind,
  nameTiffIfds,
} from '../../../image/exif/index.ts';
import {hexTag} from '../../../image/exif/index.ts';
import {JPEG_MARKER_APP1} from '../container/types.ts';

const EXIF_HEADER = 'Exif\u0000\u0000';

export interface RootExifCarrier {
  ordinal: number;
  scope: string;
  markerIndex: number;
  payloadStart: number;
  tiffBytes: Uint8Array;
  graph?: TiffGraph;
  error?: Diagnostic;
  target?: {
    kind: 'photoshop-resource';
    photoshopScope: string;
    resourceIndex: number;
    resourceName: string;
  };
}

export function collectRootExifCarriers(
  input: Uint8Array,
  jpeg: JpegFile,
  limits: Limits,
  scopePrefix = ''
): Result<Array<RootExifCarrier>> {
  const carriers: Array<RootExifCarrier> = [];
  let ordinal = 0;
  for (
    let markerIndex = 0;
    markerIndex < jpeg.markers.length;
    markerIndex += 1
  ) {
    const marker = jpeg.markers[markerIndex]!;
    if (marker.marker !== JPEG_MARKER_APP1 || !marker.hasLength) {
      continue;
    }
    if (!startsWithBytes(marker.payload, EXIF_HEADER)) {
      continue;
    }
    ordinal += 1;
    const tiffBytes = input.subarray(
      marker.payloadStart + EXIF_HEADER.length,
      marker.payloadEnd
    );
    const parsed = parseTiff(tiffBytes, limits);
    if (parsed.ok) {
      carriers.push({
        ordinal,
        scope: `${scopePrefix}jpeg:app1:exif:${ordinal}`,
        markerIndex,
        payloadStart: marker.payloadStart,
        tiffBytes,
        graph: parsed.value,
      });
    } else {
      if (parsed.error.code === 'LIMIT_EXCEEDED') {
        return parsed;
      }
      carriers.push({
        ordinal,
        scope: `${scopePrefix}jpeg:app1:exif:${ordinal}`,
        markerIndex,
        payloadStart: marker.payloadStart,
        tiffBytes,
        error: parsed.error,
      });
    }
  }
  return ok(carriers);
}

export function isPrimaryExifIfd(ifd: TiffIfd, graph: TiffGraph): boolean {
  if (ifd.role === 'next') {
    return false;
  }
  let current: TiffIfd | undefined = ifd;
  const seen = new Set<number>();
  while (current) {
    if (current.role === 'next') {
      return false;
    }
    if (seen.has(current.offset)) {
      return false;
    }
    seen.add(current.offset);
    current =
      current.parentOffset === undefined
        ? undefined
        : graph.byOffset.get(current.parentOffset);
  }
  return true;
}

export function findPrimaryIfdKind(
  graph: TiffGraph,
  kind: ExifIfdKind
): TiffIfd | undefined {
  return graph.ifds.find(
    (ifd) => exifIfdKind(ifd) === kind && isPrimaryExifIfd(ifd, graph)
  );
}

export interface ResolvedExifOccurrence {
  carrier: RootExifCarrier;
  ifd: TiffIfd;
  valueEntry: TiffEntry;
  mapping: ExifMapping;
  companions: Map<number, {ifd: TiffIfd; entry: TiffEntry}>;
  ambiguousCompanionTags: Array<number>;
}

export type ResolveExifOccurrenceResult =
  | {ok: true; value: ResolvedExifOccurrence}
  | {ok: false; reason: 'UNSUPPORTED_HOME'}
  | {ok: false; reason: 'TIFF_EDIT_INVALID'; message: string}
  | {ok: false; reason: 'EXIF_COMPANION_AMBIGUOUS'; message: string};

export function resolvePrimaryExifOccurrence(
  occurrence: Occurrence,
  definition: FieldDefinition,
  carriers: ReadonlyArray<RootExifCarrier>
): ResolveExifOccurrenceResult {
  const carrier = carriers.find(
    (candidate) =>
      occurrence.scope.startsWith(`${candidate.scope}/`) &&
      !occurrence.scope.slice(candidate.scope.length + 1).includes('/')
  );
  if (!carrier || !carrier.graph) {
    return {ok: false, reason: 'UNSUPPORTED_HOME'};
  }
  const suffix = occurrence.scope.slice(carrier.scope.length + 1);
  const names = nameTiffIfds(carrier.graph.ifds);
  let ifd: TiffIfd | undefined;
  for (const [candidate, name] of names) {
    if (name.scope === suffix) {
      ifd = candidate;
      break;
    }
  }
  if (!ifd) {
    return {ok: false, reason: 'UNSUPPORTED_HOME'};
  }
  const mappingKind = exifMappingIfdKind(ifd);
  if (
    mappingKind !== 'ifd0' &&
    mappingKind !== 'exif' &&
    mappingKind !== 'gps'
  ) {
    return {ok: false, reason: 'UNSUPPORTED_HOME'};
  }
  const valueMappings = (definition.exif ?? []).filter(
    (mapping) => mapping.role === 'value' && mapping.ifd === mappingKind
  );
  const valueEntryId = occurrence.entries[0];
  if (valueEntryId === undefined) {
    return {ok: false, reason: 'UNSUPPORTED_HOME'};
  }
  let valueEntry: TiffEntry | undefined;
  let mapping: ExifMapping | undefined;
  const name = names.get(ifd)!;
  for (const entry of ifd.entries) {
    const candidateMapping = valueMappings.find(
      (candidate) => candidate.tag === entry.tag
    );
    if (!candidateMapping) {
      continue;
    }
    const expected = makeEntryId(
      occurrence.subject,
      occurrence.scope,
      'exif',
      `exif:${name.keyName}/${hexTag(entry.tag)}`,
      `index:${entry.index}`
    );
    if (expected === valueEntryId) {
      valueEntry = entry;
      mapping = candidateMapping;
      break;
    }
  }
  if (!valueEntry || !mapping) {
    return {ok: false, reason: 'UNSUPPORTED_HOME'};
  }
  if (ifd.entries.filter((entry) => entry.tag === valueEntry.tag).length > 1) {
    return {
      ok: false,
      reason: 'TIFF_EDIT_INVALID',
      message: `Tag ${hexTag(valueEntry.tag)} appears more than once in IFD ${ifd.offset}; editing it by tag is ambiguous.`,
    };
  }
  const companions = new Map<number, {ifd: TiffIfd; entry: TiffEntry}>();
  const ambiguousCompanionTags: Array<number> = [];
  for (const companionMapping of definition.exif ?? []) {
    if (companionMapping.role !== 'companion') {
      continue;
    }
    const candidateIfds = companionCandidateIfds(
      ifd,
      mapping.ifd,
      companionMapping.ifd,
      carrier.graph
    );
    const candidates: Array<{ifd: TiffIfd; entry: TiffEntry}> = [];
    for (const candidateIfd of candidateIfds) {
      for (const candidateEntry of candidateIfd.entries) {
        if (candidateEntry.tag === companionMapping.tag) {
          candidates.push({ifd: candidateIfd, entry: candidateEntry});
        }
      }
    }
    if (candidates.length > 1) {
      ambiguousCompanionTags.push(companionMapping.tag);
    } else if (candidates.length === 1) {
      companions.set(companionMapping.tag, candidates[0]!);
    }
  }
  return {
    ok: true,
    value: {
      carrier,
      ifd,
      valueEntry,
      mapping,
      companions,
      ambiguousCompanionTags,
    },
  };
}

export interface ExifAddHome {
  carrier?: RootExifCarrier;
  carrierScope: string;
  carrierOrdinal: number;
  isNewCarrier: boolean;
  mapping: ExifMapping;
  ifdKind: ExifIfdKind;
  ifd?: TiffIfd;
  ifdScope: string;
  createIfd: boolean;
}

function baseIfdScopeName(kind: ExifIfdKind): string {
  switch (kind) {
    case 'ifd0':
      return 'ifd0';
    case 'exif':
      return 'exif';
    case 'gps':
      return 'gps';
    case 'interop':
      return 'interop';
    case 'subifd':
      return 'subifd0';
    case 'ifd1':
      return 'ifd1';
  }
}

export function resolveExifAddHome(
  definition: FieldDefinition,
  carriers: ReadonlyArray<RootExifCarrier>,
  scopePrefix = ''
): Result<ExifAddHome> {
  if (!definition.image.addable || definition.image.primaryFamily !== 'exif') {
    return errorResult(
      'OPERATION_UNSUPPORTED',
      `Field ${definition.id} has no EXIF default add home in this build.`
    );
  }
  const mapping = (definition.exif ?? []).find(
    (candidate) => candidate.role === 'value'
  );
  if (!mapping) {
    return errorResult(
      'OPERATION_UNSUPPORTED',
      `Field ${definition.id} has no EXIF value mapping.`
    );
  }
  if (carriers.length === 0) {
    const carrierScope = `${scopePrefix}jpeg:app1:exif:1`;
    return ok({
      carrierScope,
      carrierOrdinal: 1,
      isNewCarrier: true,
      mapping,
      ifdKind: mapping.ifd,
      ifdScope: `${carrierScope}/${baseIfdScopeName(mapping.ifd)}`,
      createIfd: true,
    });
  }
  const primary = carriers[0]!;
  if (!primary.graph) {
    const failure = primary.error;
    return errorResult(
      failure?.code ?? 'TIFF_INVALID',
      failure?.message ?? 'Primary EXIF APP1 TIFF block is invalid.'
    );
  }
  const ifd = findPrimaryIfdKind(primary.graph, mapping.ifd);
  if (ifd) {
    const names = nameTiffIfds(primary.graph.ifds);
    const name = names.get(ifd)!;
    return ok({
      carrier: primary,
      carrierScope: primary.scope,
      carrierOrdinal: primary.ordinal,
      isNewCarrier: false,
      mapping,
      ifdKind: mapping.ifd,
      ifd,
      ifdScope: `${primary.scope}/${name.scope}`,
      createIfd: false,
    });
  }
  return ok({
    carrier: primary,
    carrierScope: primary.scope,
    carrierOrdinal: primary.ordinal,
    isNewCarrier: false,
    mapping,
    ifdKind: mapping.ifd,
    ifdScope: `${primary.scope}/${baseIfdScopeName(mapping.ifd)}`,
    createIfd: true,
  });
}
