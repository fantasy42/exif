import type {PlanContext} from '../../../core/contracts/adapter.ts';
import type {EditPlan, Limits, Result} from '../../../core/contracts/model.ts';
import type {JpegFile} from '../container/types.ts';

import {errorResult, ok} from '../../../core/contracts/result.ts';
import {bytesEqual} from '../../../core/primitives/bytes.ts';
import {collectJpegProofStores} from '../carriers/proofs.ts';
import {parseJpeg} from '../container/index.ts';
import {JPEG_MARKER_APP14, JPEG_MARKER_COM} from '../container/types.ts';
import {inspectJpegScoped} from '../inspect/jpeg.ts';

function isProtectedCleanMarker(marker: {
  marker: number;
  hasLength: boolean;
}): boolean {
  if (marker.marker === JPEG_MARKER_COM) {
    return false;
  }
  const isApp = marker.marker >= 0xe0 && marker.marker <= 0xef;
  if (!isApp) {
    return true;
  }
  return marker.marker === JPEG_MARKER_APP14;
}

interface ProtectedMarker {
  marker: number;
  payload: Uint8Array;
}

function protectedMarkers(jpeg: JpegFile): Array<ProtectedMarker> {
  return jpeg.markers
    .filter((marker) => isProtectedCleanMarker(marker))
    .map((marker) => ({
      marker: marker.marker,
      payload: marker.hasLength ? marker.payload.slice() : new Uint8Array(0),
    }));
}

function scansEqual(
  input: Uint8Array,
  output: Uint8Array,
  before: JpegFile,
  after: JpegFile
): boolean {
  if (before.scans.length !== after.scans.length) {
    return false;
  }
  for (let index = 0; index < before.scans.length; index += 1) {
    const beforeScan = before.scans[index]!;
    const afterScan = after.scans[index]!;
    if (
      beforeScan.restartMarkerCount !== afterScan.restartMarkerCount ||
      !bytesEqual(
        input.subarray(beforeScan.start, beforeScan.end),
        output.subarray(afterScan.start, afterScan.end)
      )
    ) {
      return false;
    }
  }
  return true;
}

export function verifyJpegClean(
  input: Uint8Array,
  output: Uint8Array,
  plan: EditPlan,
  context: PlanContext
): Result<void> {
  const beforeParsed = parseJpeg(input, context.limits);
  const afterParsed = parseJpeg(output, {
    ...context.limits,
    maxInputBytes: Math.max(context.limits.maxInputBytes, output.byteLength),
  });
  if (!beforeParsed.ok || !afterParsed.ok) {
    return errorResult(
      'OUTPUT_INVALID',
      'Clean output does not parse as JPEG.'
    );
  }
  const beforeMarkers = protectedMarkers(beforeParsed.value);
  const afterMarkers = protectedMarkers(afterParsed.value);
  if (beforeMarkers.length !== afterMarkers.length) {
    return errorResult(
      'OUTPUT_INVALID',
      'Protected JPEG markers changed in count during clean.'
    );
  }
  for (let index = 0; index < beforeMarkers.length; index += 1) {
    const beforeMarker = beforeMarkers[index]!;
    const afterMarker = afterMarkers[index]!;
    if (
      beforeMarker.marker !== afterMarker.marker ||
      !bytesEqual(beforeMarker.payload, afterMarker.payload)
    ) {
      return errorResult(
        'OUTPUT_INVALID',
        `Protected JPEG marker 0x${beforeMarker.marker.toString(16)} changed during clean.`
      );
    }
  }
  if (!scansEqual(input, output, beforeParsed.value, afterParsed.value)) {
    return errorResult(
      'OUTPUT_INVALID',
      'JPEG scan bytes changed during clean.'
    );
  }
  const afterLimits: Limits = {
    ...context.limits,
    maxInputBytes: Math.max(context.limits.maxInputBytes, output.byteLength),
  };
  const beforeInspection = inspectJpegScoped(input, '', {
    limits: context.limits,
  });
  const afterInspection = inspectJpegScoped(output, '', {
    limits: afterLimits,
  });
  if (!beforeInspection.ok || !afterInspection.ok) {
    return errorResult(
      'OUTPUT_INVALID',
      'Input or clean output cannot be re-inspected.'
    );
  }
  const before = beforeInspection.value;
  const after = afterInspection.value;
  const afterEntryIds = new Set(after.entries.map((entry) => entry.id));
  const afterResourceIds = new Set(
    after.resources.map((resource) => resource.id)
  );
  const afterProofIds = new Set(after.proofs.map((proof) => proof.id));
  const afterOccurrenceIds = new Set(
    after.subjects.flatMap((subject) =>
      subject.fields.flatMap((field) =>
        field.occurrences.map((occurrence) => occurrence.id)
      )
    )
  );
  for (const item of plan.plannedRemoved) {
    if (
      afterEntryIds.has(item.id) ||
      afterResourceIds.has(item.id) ||
      afterProofIds.has(item.id) ||
      afterOccurrenceIds.has(item.id)
    ) {
      return errorResult(
        'OUTPUT_INVALID',
        `Planned removal ${item.kind} ${item.id} survived clean.`
      );
    }
  }
  if (after.resources.some((resource) => resource.kind === 'preview')) {
    return errorResult(
      'OUTPUT_INVALID',
      'Clean output still reports a preview resource.'
    );
  }
  if (after.entries.some((entry) => entry.key === 'container:trailing')) {
    return errorResult(
      'OUTPUT_INVALID',
      'Clean output still reports unexplained trailing residue.'
    );
  }
  for (const entry of after.entries) {
    if (entry.role !== 'metadata') {
      continue;
    }
    if (entry.key.startsWith('container:JFIF')) {
      continue;
    }
    if (entry.key === 'xmp:http://ns.adobe.com/xmp/note/|HasExtendedXMP') {
      continue;
    }
    if (
      entry.key === 'photoshop:0x0422' &&
      after.entries.some(
        (candidate) =>
          candidate.role === 'interpretation' &&
          candidate.scope.startsWith(`${entry.scope}/exif/`)
      )
    ) {
      continue;
    }
    if (
      entry.key === 'photoshop:0x0424' &&
      after.entries.some(
        (candidate) =>
          candidate.role === 'interpretation' &&
          candidate.scope.startsWith(`${entry.scope}/xmp/`)
      )
    ) {
      continue;
    }
    return errorResult(
      'OUTPUT_INVALID',
      `Clean output still contains metadata entry ${entry.key}.`
    );
  }
  if (plan.options.stripInterpretation === true) {
    if (after.entries.some((entry) => entry.role === 'interpretation')) {
      return errorResult(
        'OUTPUT_INVALID',
        'Clean output still contains interpretation metadata after stripping.'
      );
    }
  } else {
    const beforeOrientation = before.entries.filter(
      (entry) => entry.role === 'interpretation'
    );
    const afterInterpretation = after.entries.filter(
      (entry) => entry.role === 'interpretation'
    );
    if (beforeOrientation.length > 0 && afterInterpretation.length === 0) {
      return errorResult(
        'OUTPUT_INVALID',
        'Clean output lost its interpretation metadata.'
      );
    }
  }
  if (plan.options.keepInvalidatedProofs) {
    const inputStores = collectJpegProofStores(
      beforeParsed.value,
      '',
      context.limits
    ).filter((entry) => entry.store.c2pa);
    const outputStores = collectJpegProofStores(
      afterParsed.value,
      '',
      afterLimits
    ).filter((entry) => entry.store.c2pa);
    for (const inputStore of inputStores) {
      if (
        outputStores.some((outputStore) =>
          bytesEqual(outputStore.store.boxBytes, inputStore.store.boxBytes)
        )
      ) {
        continue;
      }
      const insideRemovedPreview = plan.plannedRemoved.some(
        (item) =>
          item.kind === 'preview' &&
          inputStore.scope.startsWith(
            `${item.id.replace(/\/preview\/.*$/u, '')}/`
          )
      );
      if (!insideRemovedPreview) {
        return errorResult(
          'OUTPUT_INVALID',
          'A kept invalidated C2PA store was not preserved byte-for-byte.'
        );
      }
    }
  } else if (
    after.proofs.length > 0 ||
    after.entries.some((entry) => entry.family === 'c2pa')
  ) {
    return errorResult(
      'OUTPUT_INVALID',
      'Clean output still reports a C2PA proof or store.'
    );
  }
  return ok(undefined);
}
