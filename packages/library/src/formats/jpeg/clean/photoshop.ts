import type {Result} from '../../../core/contracts/model.ts';
import type {CleanSession} from './context.ts';

import {parseTiff} from '../../../codecs/exif-tiff/index.ts';
import {
  IPTC_IIM_RESOURCE_ID,
  PHOTOSHOP_THUMBNAIL_RESOURCE_ID,
  serializePhotoshopIrb,
} from '../../../codecs/iptc/index.ts';
import {error} from '../../../core/contracts/diagnostics.ts';
import {ok} from '../../../core/contracts/result.ts';
import {startsWithBytes} from '../../../core/primitives/bytes.ts';
import {concatBytes} from '../../../core/primitives/bytes.ts';
import {makeEntryId} from '../../../core/primitives/ids.ts';
import {PHOTOSHOP_APP13_HEADER} from '../carriers/photoshop.ts';
import {
  PHOTOSHOP_EXIF_RESOURCE,
  PHOTOSHOP_IPTCDIGEST_RESOURCE,
  PHOTOSHOP_XMP_RESOURCE,
} from '../carriers/photoshop.ts';
import {
  JPEG_MARKER_APP13,
  MAX_JPEG_SEGMENT_PAYLOAD,
} from '../container/types.ts';
import {addOrientationRemoved, addOrientationRetained} from './context.ts';
import {cleanExifGraph} from './exif.ts';
import {cleanXmpPacketForOrientation} from './xmp.ts';

const PHOTOSHOP_HEADER = new TextEncoder().encode(PHOTOSHOP_APP13_HEADER);

export function cleanPhotoshopCarriers(session: CleanSession): Result<void> {
  const {structure, inspection, subjectId, limits, strip} = session;
  const photoshopOrdinals = new Map<number, number>();
  let photoshopOrdinal = 0;
  for (
    let markerIndex = 0;
    markerIndex < structure.jpeg.markers.length;
    markerIndex += 1
  ) {
    const marker = structure.jpeg.markers[markerIndex]!;
    if (
      marker.hasLength &&
      marker.marker === JPEG_MARKER_APP13 &&
      startsWithBytes(marker.payload, PHOTOSHOP_APP13_HEADER)
    ) {
      photoshopOrdinal += 1;
      photoshopOrdinals.set(markerIndex, photoshopOrdinal);
    }
  }
  const carrierMarkers = new Set(
    structure.photoshops.map((carrier) => carrier.markerIndex)
  );
  for (const [markerIndex, ordinal] of photoshopOrdinals) {
    if (carrierMarkers.has(markerIndex)) {
      continue;
    }
    const scope = `${session.unit.scopePrefix}jpeg:app13:photoshop:${ordinal}`;
    const entry = inspection.entries.find(
      (candidate) =>
        candidate.subject === subjectId &&
        candidate.scope === scope &&
        candidate.key === 'other:photoshop'
    );
    session.addRemoved({
      id: entry?.id ?? session.syntheticId(scope, 'photoshop'),
      kind: 'metadata',
      label: 'Photoshop APP13 block (unreadable)',
      subject: subjectId,
      scope,
      reason: 'metadata removed',
    });
    const set = session.addMarkerEdit(markerIndex, {kind: 'remove'});
    if (!set.ok) {
      return set;
    }
  }
  for (const carrier of structure.photoshops) {
    const keptResources: Array<{
      id: number;
      name: string;
      data: Uint8Array;
    }> = [];
    for (const [resourceIndex, resource] of carrier.resources.entries()) {
      const entryId = makeEntryId(
        subjectId,
        carrier.scope,
        'other',
        `photoshop:0x${resource.id.toString(16).padStart(4, '0')}`,
        `resource:${resourceIndex}`
      );
      if (resource.id === IPTC_IIM_RESOURCE_ID) {
        session.addRemoved({
          id: entryId,
          kind: 'iptc',
          label: 'Photoshop IPTC-IIM resource',
          subject: subjectId,
          scope: carrier.scope,
          reason: 'metadata removed',
        });
        continue;
      }
      if (
        resource.id === PHOTOSHOP_IPTCDIGEST_RESOURCE ||
        resource.id === PHOTOSHOP_THUMBNAIL_RESOURCE_ID
      ) {
        const isThumbnail = resource.id === PHOTOSHOP_THUMBNAIL_RESOURCE_ID;
        session.addRemoved({
          id: entryId,
          kind: isThumbnail ? 'preview' : 'metadata',
          label: isThumbnail
            ? 'Photoshop thumbnail resource'
            : 'Photoshop IPTC digest resource',
          subject: subjectId,
          scope: carrier.scope,
          reason: isThumbnail ? 'preview removed' : 'metadata removed',
        });
        continue;
      }
      if (resource.id === PHOTOSHOP_EXIF_RESOURCE) {
        if (strip) {
          addOrientationRemoved(
            session,
            `${carrier.scope}/exif/${resourceIndex}/ifd0`
          );
          session.addRemoved({
            id: entryId,
            kind: 'exif',
            label: 'Photoshop EXIF resource',
            subject: subjectId,
            scope: carrier.scope,
            reason: 'metadata removed',
          });
          continue;
        }
        const parsed = parseTiff(resource.data, limits);
        if (!parsed.ok) {
          session.addRemoved({
            id: entryId,
            kind: 'exif',
            label: 'Photoshop EXIF resource (unreadable)',
            subject: subjectId,
            scope: carrier.scope,
            reason: 'metadata removed',
          });
          continue;
        }
        const cleaned = cleanExifGraph(parsed.value, limits);
        if (!cleaned.ok) {
          session.blockers.push(
            error(cleaned.error.code, cleaned.error.message)
          );
          continue;
        }
        if (cleaned.value.tiffBytes === null) {
          session.addRemoved({
            id: entryId,
            kind: 'exif',
            label: 'Photoshop EXIF resource',
            subject: subjectId,
            scope: carrier.scope,
            reason: 'metadata removed',
          });
          continue;
        }
        keptResources.push({
          id: resource.id,
          name: resource.name,
          data: cleaned.value.tiffBytes,
        });
        const hasNonOrientation = parsed.value.ifds.some((ifd) =>
          ifd.entries.some(
            (entry) => !(ifd.role === 'ifd0' && entry.tag === 0x01_12)
          )
        );
        if (hasNonOrientation) {
          session.addRemoved({
            id: entryId,
            kind: 'exif',
            label: 'Photoshop EXIF metadata (orientation retained)',
            subject: subjectId,
            scope: carrier.scope,
            reason: 'metadata removed',
          });
        }
        addOrientationRetained(
          session,
          `${carrier.scope}/exif/${resourceIndex}/ifd0`,
          'Photoshop EXIF orientation'
        );
        continue;
      }
      if (resource.id === PHOTOSHOP_XMP_RESOURCE) {
        if (strip) {
          addOrientationRemoved(
            session,
            `${carrier.scope}/xmp/${resourceIndex}`
          );
          session.addRemoved({
            id: entryId,
            kind: 'xmp',
            label: 'Photoshop XMP resource',
            subject: subjectId,
            scope: carrier.scope,
            reason: 'metadata removed',
          });
          continue;
        }
        const cleaned = cleanXmpPacketForOrientation(resource.data, limits);
        if (!cleaned.ok || cleaned.value.propertyCount === 0) {
          session.addRemoved({
            id: entryId,
            kind: 'xmp',
            label: 'Photoshop XMP resource',
            subject: subjectId,
            scope: carrier.scope,
            reason: 'metadata removed',
          });
          continue;
        }
        keptResources.push({
          id: resource.id,
          name: resource.name,
          data: cleaned.value.packet,
        });
        if (cleaned.value.removedCount > 0) {
          session.addRemoved({
            id: entryId,
            kind: 'xmp',
            label: 'Photoshop XMP metadata (orientation retained)',
            subject: subjectId,
            scope: carrier.scope,
            reason: 'metadata removed',
          });
        }
        addOrientationRetained(
          session,
          `${carrier.scope}/xmp/${resourceIndex}`,
          'Photoshop XMP orientation'
        );
        continue;
      }
      if (resource.id === 0x04_0f) {
        if (strip) {
          session.facts.interpretationTargets.push(entryId);
          session.addRemoved({
            id: entryId,
            kind: 'photoshop',
            label: 'Photoshop interpretation resource',
            subject: subjectId,
            scope: carrier.scope,
            reason: 'interpretation removed',
          });
          continue;
        }
        keptResources.push({
          id: resource.id,
          name: resource.name,
          data: resource.data,
        });
        session.addRetained({
          id: entryId,
          kind: 'photoshop',
          label: 'Photoshop interpretation resource',
          subject: subjectId,
          scope: carrier.scope,
          reason: 'interpretation',
        });
        continue;
      }
      session.addRemoved({
        id: entryId,
        kind: 'metadata',
        label: `Photoshop resource 0x${resource.id.toString(16).padStart(4, '0')}`,
        subject: subjectId,
        scope: carrier.scope,
        reason: 'metadata removed',
      });
    }
    if (keptResources.length === 0) {
      if (carrier.resources.length === 0) {
        session.addRemoved({
          id: session.syntheticId(carrier.scope, 'photoshop'),
          kind: 'metadata',
          label: 'Photoshop APP13 block',
          subject: subjectId,
          scope: carrier.scope,
          reason: 'metadata removed',
        });
      }
      const set = session.addMarkerEdit(carrier.markerIndex, {kind: 'remove'});
      if (!set.ok) {
        return set;
      }
      continue;
    }
    const serialized = serializePhotoshopIrb(keptResources);
    if (!serialized.ok) {
      return serialized;
    }
    const payload = concatBytes([PHOTOSHOP_HEADER, serialized.value]);
    if (payload.byteLength > MAX_JPEG_SEGMENT_PAYLOAD) {
      session.blockers.push(
        error(
          'METADATA_TOO_LARGE',
          `Rebuilt Photoshop APP13 payload is ${payload.byteLength} bytes; the JPEG limit is ${MAX_JPEG_SEGMENT_PAYLOAD}.`
        )
      );
      continue;
    }
    const set = session.addMarkerEdit(carrier.markerIndex, {
      kind: 'replace',
      payload,
    });
    if (!set.ok) {
      return set;
    }
  }
  return ok(undefined);
}
