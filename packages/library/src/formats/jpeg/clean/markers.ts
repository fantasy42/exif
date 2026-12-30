import type {Result} from '../../../core/contracts/model.ts';
import type {CleanSession} from './context.ts';

import {ok} from '../../../core/contracts/result.ts';
import {startsWithBytes} from '../../../core/primitives/bytes.ts';
import {bytesEqual} from '../../../core/primitives/bytes.ts';
import {JFIF_HEADER, JFXX_HEADER} from '../carriers/jfif.ts';
import {MPF_HEADER} from '../carriers/mpf.ts';
import {PHOTOSHOP_APP13_HEADER} from '../carriers/photoshop.ts';
import {XMP_EXTENDED_HEADER, XMP_STANDARD_HEADER} from '../carriers/xmp.ts';
import {
  JPEG_MARKER_APP0,
  JPEG_MARKER_APP1,
  JPEG_MARKER_APP2,
  JPEG_MARKER_APP11,
  JPEG_MARKER_APP13,
  JPEG_MARKER_APP14,
  JPEG_MARKER_COM,
} from '../container/types.ts';

export function cleanRemainingMarkers(session: CleanSession): Result<void> {
  const {structure, inspection, subjectId, strip} = session;
  const scopePrefix = session.unit.scopePrefix;
  let jfifOrdinal = 0;
  let jfxxOrdinal = 0;
  for (
    let markerIndex = 0;
    markerIndex < structure.jpeg.markers.length;
    markerIndex += 1
  ) {
    const marker = structure.jpeg.markers[markerIndex]!;
    if (!marker.hasLength || session.markerEdits.has(markerIndex)) {
      continue;
    }
    const payload = marker.payload;
    if (marker.marker === JPEG_MARKER_APP0) {
      if (startsWithBytes(payload, JFIF_HEADER)) {
        jfifOrdinal += 1;
        if (payload.byteLength < 14) {
          const set = session.addMarkerEdit(markerIndex, {kind: 'remove'});
          if (!set.ok) {
            return set;
          }
          session.addRemoved({
            id: session.syntheticId(
              `${scopePrefix}jpeg:app0:jfif:${markerIndex}`,
              'jfif-invalid'
            ),
            kind: 'metadata',
            label: 'JFIF APP0 block (unreadable)',
            subject: subjectId,
            scope: `${scopePrefix}jpeg:app0:jfif`,
            reason: 'metadata removed',
          });
          continue;
        }
        const scope = `${scopePrefix}jpeg:app0:jfif:${jfifOrdinal}`;
        const versionEntry = inspection.entries.find(
          (entry) =>
            entry.subject === subjectId &&
            entry.key === 'container:JFIF/version' &&
            entry.scope === scope
        );
        session.addRetained({
          id: versionEntry?.id ?? session.syntheticId(scope, 'jfif'),
          kind: 'jfif',
          label: 'JFIF APP0 version and color context',
          subject: subjectId,
          scope: versionEntry?.scope ?? scope,
          reason: 'rendering',
          detail: 'JFIF marker presence and version are structural.',
        });
        const view = new DataView(
          payload.buffer,
          payload.byteOffset,
          payload.byteLength
        );
        const units = payload[7]!;
        const xDensity = view.getUint16(8, false);
        const yDensity = view.getUint16(10, false);
        const thumbWidth = payload[12]!;
        const thumbHeight = payload[13]!;
        const hasResolution = units !== 0 || xDensity !== 1 || yDensity !== 1;
        const hasThumbnail =
          thumbWidth !== 0 || thumbHeight !== 0 || payload.byteLength > 14;
        if (hasResolution || hasThumbnail) {
          session.addRemoved({
            id: session.syntheticId(scope, 'jfif-metadata'),
            kind: 'metadata',
            label: 'JFIF resolution and thumbnail metadata',
            subject: subjectId,
            scope: versionEntry?.scope ?? scope,
            reason: 'metadata removed',
          });
        }
        const cleaned = new Uint8Array(14);
        cleaned.set(payload.subarray(0, 14));
        cleaned[7] = 0;
        const cleanedView = new DataView(cleaned.buffer);
        cleanedView.setUint16(8, 1, false);
        cleanedView.setUint16(10, 1, false);
        cleaned[12] = 0;
        cleaned[13] = 0;
        if (!bytesEqual(cleaned, payload)) {
          const set = session.addMarkerEdit(markerIndex, {
            kind: 'replace',
            payload: cleaned,
          });
          if (!set.ok) {
            return set;
          }
        }
        continue;
      }
      if (startsWithBytes(payload, JFXX_HEADER)) {
        jfxxOrdinal += 1;
        const scope = `${scopePrefix}jpeg:app0:jfxx:${jfxxOrdinal}`;
        const entry = inspection.entries.find(
          (candidate) =>
            candidate.subject === subjectId && candidate.scope === scope
        );
        session.addRemoved({
          id: entry?.id ?? session.syntheticId(scope, 'jfxx'),
          kind: 'preview',
          label: 'JFXX APP0 preview carrier',
          subject: subjectId,
          scope,
          reason: 'preview removed',
        });
        const set = session.addMarkerEdit(markerIndex, {kind: 'remove'});
        if (!set.ok) {
          return set;
        }
        continue;
      }
      const set = session.addMarkerEdit(markerIndex, {kind: 'remove'});
      if (!set.ok) {
        return set;
      }
      session.addRemoved({
        id: session.syntheticId(
          `${scopePrefix}jpeg:app0:other:${markerIndex}`,
          'app'
        ),
        kind: 'metadata',
        label: 'Unknown APP0 payload',
        subject: subjectId,
        scope: `${scopePrefix}jpeg:app0:other:${markerIndex}`,
        reason: 'metadata removed',
      });
      continue;
    }
    if (marker.marker === JPEG_MARKER_APP1) {
      if (
        startsWithBytes(payload, 'Exif\u0000\u0000') ||
        startsWithBytes(payload, XMP_STANDARD_HEADER) ||
        startsWithBytes(payload, XMP_EXTENDED_HEADER)
      ) {
        continue;
      }
      const set = session.addMarkerEdit(markerIndex, {kind: 'remove'});
      if (!set.ok) {
        return set;
      }
      session.addRemoved({
        id: session.syntheticId(
          `${scopePrefix}jpeg:app1:other:${markerIndex}`,
          'app'
        ),
        kind: 'metadata',
        label: 'Unknown APP1 payload',
        subject: subjectId,
        scope: `${scopePrefix}jpeg:app1:other:${markerIndex}`,
        reason: 'metadata removed',
      });
      continue;
    }
    if (marker.marker === JPEG_MARKER_APP2) {
      if (startsWithBytes(payload, 'ICC_PROFILE\u0000')) {
        if (strip) {
          const set = session.addMarkerEdit(markerIndex, {kind: 'remove'});
          if (!set.ok) {
            return set;
          }
        }
        continue;
      }
      if (startsWithBytes(payload, MPF_HEADER)) {
        const keptMpf = session.cleanMpfCarriers.some(
          (entry) => entry.carrier.markerIndex === markerIndex
        );
        if (keptMpf) {
          continue;
        }
        const set = session.addMarkerEdit(markerIndex, {kind: 'remove'});
        if (!set.ok) {
          return set;
        }
        continue;
      }
      const set = session.addMarkerEdit(markerIndex, {kind: 'remove'});
      if (!set.ok) {
        return set;
      }
      session.addRemoved({
        id: session.syntheticId(
          `${scopePrefix}jpeg:app2:other:${markerIndex}`,
          'app'
        ),
        kind: 'metadata',
        label: 'Unknown APP2 payload',
        subject: subjectId,
        scope: `${scopePrefix}jpeg:app2:other:${markerIndex}`,
        reason: 'metadata removed',
      });
      continue;
    }
    if (marker.marker === JPEG_MARKER_APP11) {
      if (session.keptProofMarkers.has(markerIndex)) {
        continue;
      }
      const set = session.addMarkerEdit(markerIndex, {kind: 'remove'});
      if (!set.ok) {
        return set;
      }
      if (!session.handledProofMarkers.has(markerIndex)) {
        const scope = `${scopePrefix}jpeg:app11:other:${markerIndex}`;
        session.addRemoved({
          id: session.syntheticId(scope, 'app'),
          kind: 'metadata',
          label: 'APP11 JUMBF or vendor payload',
          subject: subjectId,
          scope,
          reason: 'metadata removed',
        });
      }
      continue;
    }
    if (marker.marker === JPEG_MARKER_APP13) {
      if (startsWithBytes(payload, PHOTOSHOP_APP13_HEADER)) {
        continue;
      }
      const set = session.addMarkerEdit(markerIndex, {kind: 'remove'});
      if (!set.ok) {
        return set;
      }
      session.addRemoved({
        id: session.syntheticId(
          `${scopePrefix}jpeg:app13:other:${markerIndex}`,
          'app'
        ),
        kind: 'metadata',
        label: 'Unknown APP13 payload',
        subject: subjectId,
        scope: `${scopePrefix}jpeg:app13:other:${markerIndex}`,
        reason: 'metadata removed',
      });
      continue;
    }
    if (marker.marker === JPEG_MARKER_APP14) {
      continue;
    }
    if (marker.marker === JPEG_MARKER_COM) {
      const carrier = structure.comCarriers.find(
        (candidate) => candidate.markerIndex === markerIndex
      );
      const scope = carrier?.scope ?? `${scopePrefix}jpeg:com:${markerIndex}`;
      const entry = inspection.entries.find(
        (candidate) =>
          candidate.subject === subjectId &&
          candidate.key === 'container:COM' &&
          candidate.scope === scope
      );
      const set = session.addMarkerEdit(markerIndex, {kind: 'remove'});
      if (!set.ok) {
        return set;
      }
      session.addRemoved({
        id: entry?.id ?? session.syntheticId(scope, 'com'),
        kind: 'metadata',
        label: 'JPEG comment',
        subject: subjectId,
        scope: entry?.scope ?? scope,
        reason: 'metadata removed',
      });
      continue;
    }
    if (marker.marker >= 0xe0 && marker.marker <= 0xef) {
      const appNumber = marker.marker - 0xe0;
      const scope = `${scopePrefix}jpeg:app${appNumber}:other:${markerIndex}`;
      const set = session.addMarkerEdit(markerIndex, {kind: 'remove'});
      if (!set.ok) {
        return set;
      }
      session.addRemoved({
        id: session.syntheticId(scope, 'app'),
        kind: 'metadata',
        label: `Unknown APP${appNumber} payload`,
        subject: subjectId,
        scope,
        reason: 'metadata removed',
      });
    }
  }
  return ok(undefined);
}
