import type {Result} from '../../../core/contracts/model.ts';
import type {CleanSession} from './context.ts';

import {error} from '../../../core/contracts/diagnostics.ts';
import {ok} from '../../../core/contracts/result.ts';
import {startsWithBytes} from '../../../core/primitives/bytes.ts';
import {makeEntryId} from '../../../core/primitives/ids.ts';
import {MPF_HEADER} from '../carriers/mpf.ts';
import {JPEG_MARKER_APP2} from '../container/types.ts';
import {mergeFacts} from './context.ts';
import {readMpfRecords} from './mpf.ts';

export function cleanMpfCarriers(session: CleanSession): Result<void> {
  const {structure, options, limits} = session;
  const markerCount = structure.jpeg.markers.filter(
    (marker) =>
      marker.hasLength &&
      marker.marker === JPEG_MARKER_APP2 &&
      startsWithBytes(marker.payload, MPF_HEADER)
  ).length;
  if (structure.hasMpf && markerCount !== structure.mpfCarriers.length) {
    session.blockers.push(
      error(
        'OPERATION_UNSUPPORTED',
        'MPF index is malformed and cannot be cleaned safely.'
      )
    );
  }
  for (const carrier of structure.mpfCarriers) {
    const records = readMpfRecords(carrier);
    if (!records.ok) {
      session.blockers.push(error(records.error.code, records.error.message));
      continue;
    }
    if (
      carrier.records[0] !== undefined &&
      (carrier.records[0].start !== 0 || carrier.records[0].length !== 0)
    ) {
      session.blockers.push(
        error(
          'OPERATION_UNSUPPORTED',
          'MPF primary record carries explicit offsets that cannot be rewritten.'
        )
      );
      continue;
    }
    const keptRecords: Array<(typeof records.value)[number]> = [];
    for (const record of carrier.records) {
      const full = records.value[record.index];
      if (!full) {
        session.blockers.push(
          error('MPF_INVALID', 'MPF record table is incomplete.')
        );
        break;
      }
      if (record.index === 0) {
        keptRecords.push(full);
        continue;
      }
      const isPreview = (record.typeCode & 0x0f_00_00) === 0x01_00_00;
      if (isPreview) {
        const previewId = `${carrier.scope}/preview/${record.index}`;
        if (
          !session.inspection.resources.some(
            (resource) =>
              resource.kind === 'preview' && resource.id === previewId
          )
        ) {
          session.addRemoved({
            id: makeEntryId(
              session.subjectId,
              carrier.scope,
              'container',
              'container:MPF/MPEntry',
              `ifd:0:index:${carrier.entry.index}:record:${record.index}`
            ),
            kind: 'preview',
            label: `MPF preview image ${record.index + 1}`,
            subject: session.subjectId,
            scope: carrier.scope,
            reason: 'preview removed',
          });
        }
        if (
          record.absoluteStart >= 0 &&
          record.absoluteStart < structure.jpeg.trailingStart
        ) {
          session.blockers.push(
            error(
              'OPERATION_UNSUPPORTED',
              'MPF preview image lies before the scan stream and cannot be removed safely.'
            )
          );
        }
        continue;
      }
      if (
        record.absoluteStart < 0 ||
        record.absoluteEnd > session.structure.bytes.byteLength ||
        record.absoluteEnd <= record.absoluteStart
      ) {
        session.blockers.push(
          error(
            'OPERATION_UNSUPPORTED',
            'A functional MPF auxiliary image has an invalid range.'
          )
        );
        continue;
      }
      if (record.absoluteStart < structure.jpeg.trailingStart) {
        session.blockers.push(
          error(
            'OPERATION_UNSUPPORTED',
            'A functional MPF auxiliary image lies before the scan stream and cannot be relocated.'
          )
        );
        continue;
      }
      const imageBytes = structure.bytes.slice(
        record.absoluteStart,
        record.absoluteEnd
      );
      const resourceId = `${carrier.scope}/mpf-image/${record.index}`;
      let newBytes: Uint8Array = imageBytes;
      if (
        record.format === 0 &&
        imageBytes.byteLength >= 2 &&
        imageBytes[0] === 0xff &&
        imageBytes[1] === 0xd8
      ) {
        const child = session.cleanChild(
          imageBytes,
          {
            subjectId: resourceId,
            kind: 'embedded-image',
            label: `MPF image ${record.index + 1}`,
            depth: session.unit.depth + 1,
            scopePrefix: `${resourceId}/`,
          },
          options,
          limits.maxTreeDepth
        );
        if (!child.ok) {
          return child;
        }
        if (child.value.blockers.length > 0) {
          session.blockers.push(...child.value.blockers);
        }
        if (child.value.blockers.length === 0 && child.value.output) {
          newBytes = child.value.output;
        }
        for (const item of child.value.plannedRemoved) {
          session.addRemoved(item);
        }
        for (const item of child.value.plannedRetained) {
          session.addRetained(item);
        }
        session.diagnostics.push(...child.value.diagnostics);
        mergeFacts(session.facts, child.value.facts);
        session.addRetained({
          id: resourceId,
          kind: 'embedded-image',
          label: `MPF image ${record.index + 1}`,
          subject: resourceId,
          scope: carrier.scope,
          reason: 'rendering',
          detail: 'Functional auxiliary image retained as content.',
        });
      } else {
        session.addRetained({
          id: session.syntheticId(
            `${carrier.scope}/mpf-image/${record.index}`,
            'mpf-image'
          ),
          kind: 'embedded-image',
          label: `MPF image ${record.index + 1}`,
          subject: session.subjectId,
          scope: carrier.scope,
          reason: 'unknown',
          detail:
            'Embedded image is not a supported JPEG and was not analyzed.',
        });
      }
      keptRecords.push({...full, length: newBytes.byteLength, start: 0});
      session.keptImages.push({
        carrierMarkerIndex: carrier.markerIndex,
        recordIndex: record.index,
        oldStart: record.absoluteStart,
        oldEnd: record.absoluteEnd,
        bytes: newBytes,
      });
    }
    if (keptRecords.length <= 1) {
      const set = session.addMarkerEdit(carrier.markerIndex, {kind: 'remove'});
      if (!set.ok) {
        return set;
      }
      session.addRemoved({
        id: session.syntheticId(carrier.scope, 'mpf-index'),
        kind: 'mpf',
        label: 'MPF index with no remaining auxiliary images',
        subject: session.subjectId,
        scope: carrier.scope,
        reason: 'metadata removed',
      });
    } else {
      session.cleanMpfCarriers.push({carrier, records: keptRecords});
    }
  }
  return ok(undefined);
}
