import type {Result} from '../core/model.ts';
import type {CleanSession} from './jpeg-clean-context.ts';
import type {JpegXmpCarrierEdit} from './jpeg-edit-structure.ts';
import type {ExtendedXmpChunkHeader} from './jpeg-xmp-carriers.ts';

import {
  JPEG_MARKER_APP1,
  MAX_JPEG_SEGMENT_PAYLOAD,
} from '../codecs/jpeg-types.ts';
import {md5} from '../codecs/md5.ts';
import {reassembleExtendedXmp, splitExtendedXmp} from '../codecs/xmp.ts';
import {error} from '../core/diagnostics.ts';
import {ok} from '../core/result.ts';
import {
  addStandardXmpReference,
  buildStandardXmpReference,
  cleanXmpPacketForOrientation,
} from './jpeg-clean-xmp.ts';
import {
  addOrientationRemoved,
  addOrientationRetained,
} from './jpeg-clean-context.ts';
import {
  asciiBytes,
  concatBytes,
  extendedChunkPayload,
  newXmpInsertIndex,
} from './jpeg-edit-support.ts';
import {
  XMP_EXTENDED_HEADER,
  XMP_STANDARD_HEADER,
  parseExtendedXmpPayload,
} from './jpeg-xmp-carriers.ts';
import {startsWithBytes} from './jpeg-carrier-types.ts';

function md5HexUpper(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of md5(bytes)) {
    hex += byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return hex;
}

interface KeptExtended {
  carrier: JpegXmpCarrierEdit;
  packet: Uint8Array;
  guid: string;
  standardScope?: string;
}

export function cleanXmpCarriers(session: CleanSession): Result<void> {
  const {structure, inspection, subjectId, limits, strip} = session;
  const standardFinal = new Map<number, Uint8Array | null>();
  const extendedOutputs = new Map<number, Uint8Array | null>();
  const standardCarriers = structure.xmpCarriers.filter(
    (carrier) => carrier.kind === 'standard'
  );
  const extendedCarriers = structure.xmpCarriers.filter(
    (carrier) => carrier.kind === 'extended'
  );
  interface StandardState {
    carrier: JpegXmpCarrierEdit;
    cleaned?: {
      packet: Uint8Array;
      propertyCount: number;
      keptOrientation: boolean;
      removedCount: number;
    };
    failed?: boolean;
  }
  const states: Array<StandardState> = standardCarriers.map((carrier) => {
    if (strip) {
      return {carrier};
    }
    const cleaned = cleanXmpPacketForOrientation(carrier.packetBytes, limits);
    return cleaned.ok
      ? {carrier, cleaned: cleaned.value}
      : {carrier, failed: true};
  });
  const keptExtended: Array<KeptExtended> = [];
  for (const carrier of extendedCarriers) {
    const chunkIndexes = carrier.chunkMarkerIndexes ?? [];
    if (strip) {
      for (const markerIndex of chunkIndexes) {
        extendedOutputs.set(markerIndex, null);
      }
      session.addRemoved({
        id: session.syntheticId(carrier.scope, 'xmp-extended'),
        kind: 'xmp',
        label: 'Extended XMP packet',
        subject: subjectId,
        scope: carrier.scope,
        reason: 'metadata removed',
      });
      addOrientationRemoved(session, carrier.scope);
      continue;
    }
    const cleaned = cleanXmpPacketForOrientation(carrier.packetBytes, limits);
    if (!cleaned.ok || !cleaned.value.keptOrientation) {
      for (const markerIndex of chunkIndexes) {
        extendedOutputs.set(markerIndex, null);
      }
      session.addRemoved({
        id: session.syntheticId(carrier.scope, 'xmp-extended'),
        kind: 'xmp',
        label: 'Extended XMP packet',
        subject: subjectId,
        scope: carrier.scope,
        reason: 'metadata removed',
      });
      continue;
    }
    if (cleaned.value.removedCount > 0) {
      session.addRemoved({
        id: session.syntheticId(carrier.scope, 'xmp-extended-metadata'),
        kind: 'xmp',
        label: 'Extended XMP metadata (orientation retained)',
        subject: subjectId,
        scope: carrier.scope,
        reason: 'metadata removed',
      });
    }
    addOrientationRetained(session, carrier.scope, 'Extended XMP orientation');
    const guid = md5HexUpper(cleaned.value.packet);
    keptExtended.push({
      carrier,
      packet: cleaned.value.packet,
      guid,
      ...(carrier.standardScope === undefined
        ? null
        : {standardScope: carrier.standardScope}),
    });
    const chunks = splitExtendedXmp(guid, cleaned.value.packet, 65_458);
    if (!chunks.ok) {
      return chunks;
    }
    const payloads = chunks.value.map((chunk) =>
      extendedChunkPayload(
        chunk.guid,
        chunk.totalLength,
        chunk.offset,
        chunk.data
      )
    );
    for (let position = 0; position < payloads.length; position += 1) {
      if (position < chunkIndexes.length) {
        extendedOutputs.set(chunkIndexes[position]!, payloads[position]!);
      } else {
        session.inserts.push({
          beforeIndex: chunkIndexes.at(-1)! + 1,
          marker: JPEG_MARKER_APP1,
          payload: payloads[position]!,
        });
      }
    }
    for (
      let position = payloads.length;
      position < chunkIndexes.length;
      position += 1
    ) {
      extendedOutputs.set(chunkIndexes[position]!, null);
    }
  }
  const extendedByStandard = new Map<string, KeptExtended>();
  for (const extended of keptExtended) {
    const key = extended.standardScope ?? '__unlinked__';
    if (extendedByStandard.has(key)) {
      session.blockers.push(
        error(
          'XMP_EXTENDED_INVALID',
          'More than one retained extended XMP packet targets one standard packet.'
        )
      );
      continue;
    }
    extendedByStandard.set(key, extended);
  }
  for (const state of states) {
    const {carrier} = state;
    const markerIndex = carrier.markerIndex!;
    const extended = extendedByStandard.get(carrier.scope);
    if (strip) {
      standardFinal.set(markerIndex, null);
      session.addRemoved({
        id: session.syntheticId(carrier.scope, 'xmp-standard'),
        kind: 'xmp',
        label: 'XMP standard packet',
        subject: subjectId,
        scope: carrier.scope,
        reason: 'metadata removed',
      });
      addOrientationRemoved(session, carrier.scope);
      continue;
    }
    if (state.failed || !state.cleaned) {
      if (extended) {
        const reference = buildStandardXmpReference(extended.guid, limits);
        if (!reference.ok) {
          return reference;
        }
        standardFinal.set(
          markerIndex,
          concatBytes([asciiBytes(XMP_STANDARD_HEADER), reference.value])
        );
        session.addRemoved({
          id: session.syntheticId(carrier.scope, 'xmp-standard'),
          kind: 'xmp',
          label: 'XMP standard packet (replaced by extended reference)',
          subject: subjectId,
          scope: carrier.scope,
          reason: 'metadata removed',
        });
        session.addRetained({
          id: session.syntheticId(carrier.scope, 'xmp-reference'),
          kind: 'xmp',
          label: 'XMP standard packet (extended XMP reference)',
          subject: subjectId,
          scope: carrier.scope,
          reason: 'interpretation',
          detail:
            'Retained only to reference the retained extended XMP packet.',
        });
        continue;
      }
      standardFinal.set(markerIndex, null);
      session.addRemoved({
        id: session.syntheticId(carrier.scope, 'xmp-standard'),
        kind: 'xmp',
        label: 'XMP standard packet (unreadable)',
        subject: subjectId,
        scope: carrier.scope,
        reason: 'metadata removed',
      });
      continue;
    }
    let packet: Uint8Array;
    let keepForReference = false;
    if (state.cleaned.keptOrientation) {
      packet = state.cleaned.packet;
      if (extended) {
        const withReference = addStandardXmpReference(
          packet,
          extended.guid,
          limits
        );
        if (!withReference.ok) {
          return withReference;
        }
        packet = withReference.value;
      }
    } else if (extended) {
      const reference = buildStandardXmpReference(extended.guid, limits);
      if (!reference.ok) {
        return reference;
      }
      packet = reference.value;
      keepForReference = true;
    } else {
      standardFinal.set(markerIndex, null);
      session.addRemoved({
        id: session.syntheticId(carrier.scope, 'xmp-standard'),
        kind: 'xmp',
        label: 'XMP standard packet',
        subject: subjectId,
        scope: carrier.scope,
        reason: 'metadata removed',
      });
      continue;
    }
    const payload = concatBytes([asciiBytes(XMP_STANDARD_HEADER), packet]);
    if (payload.byteLength > MAX_JPEG_SEGMENT_PAYLOAD) {
      session.blockers.push(
        error(
          'METADATA_TOO_LARGE',
          `Retained XMP APP1 payload is ${payload.byteLength} bytes; the JPEG limit is ${MAX_JPEG_SEGMENT_PAYLOAD}.`
        )
      );
      continue;
    }
    standardFinal.set(markerIndex, payload);
    if (state.cleaned.removedCount > 0) {
      session.addRemoved({
        id: session.syntheticId(carrier.scope, 'xmp-standard-metadata'),
        kind: 'xmp',
        label: keepForReference
          ? 'XMP metadata (extended XMP reference retained)'
          : 'XMP metadata (orientation retained)',
        subject: subjectId,
        scope: carrier.scope,
        reason: 'metadata removed',
      });
    }
    if (state.cleaned.keptOrientation) {
      addOrientationRetained(session, carrier.scope, 'XMP orientation');
    }
    if (keepForReference) {
      session.addRetained({
        id: session.syntheticId(carrier.scope, 'xmp-reference'),
        kind: 'xmp',
        label: 'XMP standard packet (extended XMP reference)',
        subject: subjectId,
        scope: carrier.scope,
        reason: 'interpretation',
        detail: 'Retained only to reference the retained extended XMP packet.',
      });
    }
  }
  const unlinkedExtended = keptExtended.filter(
    (extended) => extended.standardScope === undefined
  );
  if (unlinkedExtended.length > 1) {
    session.blockers.push(
      error(
        'XMP_EXTENDED_INVALID',
        'More than one retained extended XMP packet has no standard packet.'
      )
    );
  } else if (unlinkedExtended.length === 1) {
    const extended = unlinkedExtended[0]!;
    const reference = buildStandardXmpReference(extended.guid, limits);
    if (!reference.ok) {
      return reference;
    }
    session.inserts.push({
      beforeIndex: newXmpInsertIndex(structure.jpeg),
      marker: JPEG_MARKER_APP1,
      payload: concatBytes([asciiBytes(XMP_STANDARD_HEADER), reference.value]),
    });
    session.addRetained({
      id: session.syntheticId(
        `${session.unit.scopePrefix}jpeg:app1:xmp:new`,
        'xmp-reference'
      ),
      kind: 'xmp',
      label: 'XMP standard packet (extended XMP reference)',
      subject: subjectId,
      scope: `${session.unit.scopePrefix}jpeg:app1:xmp:new`,
      reason: 'interpretation',
      detail: 'Created to reference the retained extended XMP packet.',
    });
  }
  for (const [markerIndex, output] of standardFinal) {
    const set = session.addMarkerEdit(
      markerIndex,
      output === null ? {kind: 'remove'} : {kind: 'replace', payload: output}
    );
    if (!set.ok) {
      return set;
    }
  }
  for (const [markerIndex, output] of extendedOutputs) {
    const set = session.addMarkerEdit(
      markerIndex,
      output === null ? {kind: 'remove'} : {kind: 'replace', payload: output}
    );
    if (!set.ok) {
      return set;
    }
  }
  const extendedGroups = new Map<string, Array<ExtendedXmpChunkHeader>>();
  for (
    let markerIndex = 0;
    markerIndex < structure.jpeg.markers.length;
    markerIndex += 1
  ) {
    const marker = structure.jpeg.markers[markerIndex]!;
    if (
      !marker.hasLength ||
      marker.marker !== JPEG_MARKER_APP1 ||
      !startsWithBytes(marker.payload, XMP_EXTENDED_HEADER)
    ) {
      continue;
    }
    const parsedChunk = parseExtendedXmpPayload(marker.payload);
    if (!parsedChunk.ok) {
      continue;
    }
    const existing = extendedGroups.get(parsedChunk.value.guid);
    if (existing) {
      existing.push(parsedChunk.value);
    } else {
      extendedGroups.set(parsedChunk.value.guid, [parsedChunk.value]);
    }
  }
  let extendedGroupOrdinal = 0;
  for (const chunks of extendedGroups.values()) {
    extendedGroupOrdinal += 1;
    const reassembled = reassembleExtendedXmp(chunks, limits);
    if (reassembled.ok) {
      continue;
    }
    const scope = `${session.unit.scopePrefix}jpeg:app1:xmp-extended:${extendedGroupOrdinal}`;
    const entry = inspection.entries.find(
      (candidate) =>
        candidate.subject === subjectId &&
        candidate.key === 'xmp:extended' &&
        candidate.scope === scope
    );
    session.addRemoved({
      id: entry?.id ?? session.syntheticId(scope, 'xmp-extended'),
      kind: 'xmp',
      label: 'Extended XMP packet (unreadable group)',
      subject: subjectId,
      scope,
      reason: 'metadata removed',
    });
  }
  const validExtendedChunks = new Set<number>();
  for (const carrier of extendedCarriers) {
    for (const markerIndex of carrier.chunkMarkerIndexes ?? []) {
      validExtendedChunks.add(markerIndex);
    }
  }
  let invalidExtendedOrdinal = 0;
  for (
    let markerIndex = 0;
    markerIndex < structure.jpeg.markers.length;
    markerIndex += 1
  ) {
    const marker = structure.jpeg.markers[markerIndex]!;
    if (
      marker.hasLength &&
      marker.marker === JPEG_MARKER_APP1 &&
      startsWithBytes(marker.payload, XMP_EXTENDED_HEADER) &&
      !validExtendedChunks.has(markerIndex)
    ) {
      const parsedChunk = parseExtendedXmpPayload(marker.payload);
      if (!parsedChunk.ok) {
        invalidExtendedOrdinal += 1;
        const scope = `${session.unit.scopePrefix}jpeg:app1:xmp-extended:chunk:${invalidExtendedOrdinal}`;
        const entry = inspection.entries.find(
          (candidate) =>
            candidate.subject === subjectId &&
            candidate.scope === scope &&
            candidate.key === 'xmp:extended'
        );
        session.addRemoved({
          id: entry?.id ?? session.syntheticId(scope, 'xmp-extended-chunk'),
          kind: 'xmp',
          label: 'Extended XMP chunk (unreadable)',
          subject: subjectId,
          scope,
          reason: 'metadata removed',
        });
      }
      const set = session.addMarkerEdit(markerIndex, {kind: 'remove'});
      if (!set.ok) {
        return set;
      }
    }
  }
  return ok(undefined);
}
