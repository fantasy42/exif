import type {Result} from '../../../core/contracts/model.ts';
import type {CleanSession} from './context.ts';

import {error} from '../../../core/contracts/diagnostics.ts';
import {ok} from '../../../core/contracts/result.ts';
import {concatBytes} from '../../../core/primitives/bytes.ts';
import {MAX_JPEG_SEGMENT_PAYLOAD} from '../container/types.ts';
import {
  addEntryRemoved,
  addOrientationRemoved,
  addOrientationRetained,
} from './context.ts';
import {cleanExifGraph} from './exif.ts';

const EXIF_HEADER = new TextEncoder().encode('Exif\u0000\u0000');

export function cleanExifCarriers(session: CleanSession): Result<void> {
  for (const carrier of session.structure.exifCarriers) {
    if (!carrier.rootApp1) {
      continue;
    }
    if (session.strip) {
      addOrientationRemoved(session, `${carrier.scope}/ifd0`);
      addEntryRemoved(
        session,
        carrier.scope,
        () => true,
        'exif',
        'EXIF APP1 block',
        'metadata removed'
      );
      const set = session.addMarkerEdit(carrier.markerIndex, {kind: 'remove'});
      if (!set.ok) {
        return set;
      }
      continue;
    }
    if (!carrier.graph) {
      const set = session.addMarkerEdit(carrier.markerIndex, {kind: 'remove'});
      if (!set.ok) {
        return set;
      }
      addEntryRemoved(
        session,
        carrier.scope,
        () => true,
        'exif',
        'EXIF APP1 block (unreadable)',
        'metadata removed'
      );
      continue;
    }
    const cleaned = cleanExifGraph(carrier.graph, session.limits);
    if (!cleaned.ok) {
      session.blockers.push(error(cleaned.error.code, cleaned.error.message));
      continue;
    }
    if (cleaned.value.tiffBytes === null) {
      const set = session.addMarkerEdit(carrier.markerIndex, {kind: 'remove'});
      if (!set.ok) {
        return set;
      }
      addEntryRemoved(
        session,
        carrier.scope,
        () => true,
        'exif',
        'EXIF APP1 block',
        'metadata removed'
      );
      continue;
    }
    const payload = concatBytes([EXIF_HEADER, cleaned.value.tiffBytes]);
    if (payload.byteLength > MAX_JPEG_SEGMENT_PAYLOAD) {
      session.blockers.push(
        error(
          'METADATA_TOO_LARGE',
          `Retained EXIF APP1 payload is ${payload.byteLength} bytes; the JPEG limit is ${MAX_JPEG_SEGMENT_PAYLOAD}.`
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
    const hasNonOrientation = carrier.graph.ifds.some((ifd) =>
      ifd.entries.some(
        (entry) => !(ifd.role === 'ifd0' && entry.tag === 0x01_12)
      )
    );
    if (hasNonOrientation) {
      session.addRemoved({
        id: session.syntheticId(carrier.scope, 'exif-metadata'),
        kind: 'exif',
        label: 'EXIF metadata (orientation retained)',
        subject: session.subjectId,
        scope: carrier.scope,
        reason: 'metadata removed',
      });
    }
    addOrientationRetained(
      session,
      `${carrier.scope}/ifd0`,
      'EXIF orientation'
    );
  }
  return ok(undefined);
}
