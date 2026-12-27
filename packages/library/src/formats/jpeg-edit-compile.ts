import type {
  Diagnostic,
  Inspection,
  Limits,
  PlannedOperation,
  Result,
} from '../core/model.ts';
import type {CompiledExifEdits} from './jpeg-exif-compile.ts';
import type {
  JpegExifCarrierEdit,
  JpegUnitStructure,
} from './jpeg-edit-structure.ts';

import {buildTiff, editTiffGraph} from '../codecs/exif-tiff.ts';
import {JPEG_MARKER_APP1} from '../codecs/jpeg-types.ts';
import {MAX_JPEG_SEGMENT_PAYLOAD} from '../codecs/jpeg-types.ts';
import {md5} from '../codecs/md5.ts';
import {splitExtendedXmp} from '../codecs/xmp.ts';
import {error} from '../core/diagnostics.ts';
import {getFieldDefinition} from '../core/registry.ts';
import {errorResult, ok} from '../core/result.ts';
import {compileJpegExifEdits} from './jpeg-exif-compile.ts';
import {buildNewExifTiff, isEmptyExifTiff} from './jpeg-exif-output.ts';
import {collectJpegProofStores} from './jpeg-proofs.ts';
import {XMP_STANDARD_HEADER} from './jpeg-xmp-carriers.ts';
import {writeIptcCarrier} from './jpeg-iptc-write.ts';
import {replaceTiffThumbnail} from './jpeg-tiff-thumbnail.ts';
import {writeXmpCarrier} from './jpeg-xmp-write.ts';
import {XMP_NOTE_NAMESPACE, setSimplePropertyText} from './xmp-packet-edit.ts';
import {assembleJpegUnitOutput} from './jpeg-edit-assemble.ts';
import {
  asciiBytes,
  bytesEqual,
  concatBytes,
  entryMap,
  extendedChunkPayload,
  newExifInsertIndex,
  newXmpInsertIndex,
  rootOccurrenceMap,
  setMarkerEdit,
  setResourceUpdate,
} from './jpeg-edit-support.ts';
import type {InsertEdit, MarkerEdit} from './jpeg-edit-support.ts';

const EXIF_HEADER = new TextEncoder().encode('Exif\u0000\u0000');

function md5HexUpper(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of md5(bytes)) {
    hex += byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return hex;
}

export interface IndexedOperation {
  index: number;
  operation: PlannedOperation;
}

export interface ExecuteUnitEditsInput {
  structure: JpegUnitStructure;
  inspection: Inspection;
  operations: ReadonlyArray<IndexedOperation>;
  previewReplacements: ReadonlyMap<string, Uint8Array>;
  limits: Limits;
}

export interface ExecuteUnitEditsResult {
  output: Uint8Array;
  operationErrors: Map<number, Diagnostic>;
}

export function executeJpegUnitEdits(
  input: ExecuteUnitEditsInput
): Result<ExecuteUnitEditsResult> {
  const {structure, inspection, operations, previewReplacements, limits} =
    input;
  const operationErrors = new Map<number, Diagnostic>();
  const occurrences = rootOccurrenceMap(inspection);
  const entries = entryMap(inspection);
  const markerEdits = new Map<number, MarkerEdit>();
  const inserts: Array<InsertEdit> = [];
  const resourceUpdates = new Map<string, Map<number, Uint8Array>>();
  const trailingReplacements: Array<{
    oldStart: number;
    oldEnd: number;
    newBytes: Uint8Array;
  }> = [];

  const exifOps: Array<IndexedOperation> = [];
  const xmpAddOps: Array<IndexedOperation> = [];
  const xmpOpsByScope = new Map<string, Array<IndexedOperation>>();
  const iptcOpsByScope = new Map<string, Array<IndexedOperation>>();
  const comOpsByScope = new Map<string, Array<IndexedOperation>>();
  const proofOps: Array<IndexedOperation> = [];
  for (const indexed of operations) {
    const {operation} = indexed;
    if (
      operation.op === 'remove' &&
      operation.proof !== undefined &&
      operation.occurrence === undefined
    ) {
      proofOps.push(indexed);
      continue;
    }
    if (operation.outcome === 'add') {
      const field = operation.field;
      if (field === undefined || operation.scope === undefined) {
        operationErrors.set(
          indexed.index,
          error('TARGET_INVALID', 'An add needs a field and scope.')
        );
        continue;
      }
      const definition = getFieldDefinition(field);
      if (definition?.image.primaryFamily === 'xmp') {
        xmpAddOps.push(indexed);
      } else {
        exifOps.push(indexed);
      }
      continue;
    }
    if (operation.occurrence === undefined) {
      operationErrors.set(
        indexed.index,
        error('TARGET_INVALID', 'A replace or delete needs an occurrence.')
      );
      continue;
    }
    const occurrence = occurrences.get(operation.occurrence);
    if (!occurrence) {
      operationErrors.set(
        indexed.index,
        error(
          'TARGET_INVALID',
          `Occurrence ${operation.occurrence} does not exist.`
        )
      );
      continue;
    }
    const exifCarrier = structure.exifCarriers.find(
      (carrier) =>
        occurrence.scope.startsWith(`${carrier.scope}/`) &&
        !occurrence.scope.slice(carrier.scope.length + 1).includes('/')
    );
    if (exifCarrier) {
      exifOps.push(indexed);
      continue;
    }
    const xmpCarrier = structure.xmpCarriers.find(
      (carrier) => carrier.scope === occurrence.scope
    );
    if (xmpCarrier) {
      const list = xmpOpsByScope.get(xmpCarrier.scope) ?? [];
      list.push(indexed);
      xmpOpsByScope.set(xmpCarrier.scope, list);
      continue;
    }
    const iptcCarrier = structure.iptcCarriers.find(
      (carrier) => carrier.scope === occurrence.scope
    );
    if (iptcCarrier) {
      const list = iptcOpsByScope.get(iptcCarrier.scope) ?? [];
      list.push(indexed);
      iptcOpsByScope.set(iptcCarrier.scope, list);
      continue;
    }
    const comCarrier = structure.comCarriers.find(
      (carrier) => carrier.scope === occurrence.scope
    );
    if (comCarrier) {
      const list = comOpsByScope.get(comCarrier.scope) ?? [];
      list.push(indexed);
      comOpsByScope.set(comCarrier.scope, list);
      continue;
    }
    operationErrors.set(
      indexed.index,
      error(
        'OPERATION_UNSUPPORTED',
        `Occurrence ${operation.occurrence} has no writable home.`
      )
    );
  }

  const thumbnailReplacements = new Map<
    string,
    {oldStart: number; oldEnd: number; newBytes: Uint8Array}
  >();
  for (const slot of structure.previewSlots) {
    const replacement = previewReplacements.get(slot.id);
    if (!replacement || bytesEqual(replacement, slot.bytes)) {
      continue;
    }
    if (slot.kind === 'exif-ifd1' || slot.kind === 'photoshop-exif-ifd1') {
      if (slot.exifThumbnail) {
        thumbnailReplacements.set(slot.exifThumbnail.carrierScope, {
          oldStart: slot.exifThumbnail.oldStart,
          oldEnd: slot.exifThumbnail.oldEnd,
          newBytes: replacement,
        });
      }
      continue;
    }
    if (slot.kind === 'jfxx' && slot.jfxx) {
      const original = structure.jpeg.markers[slot.jfxx.markerIndex]!;
      const payload = concatBytes([original.payload.slice(0, 6), replacement]);
      const set = setMarkerEdit(markerEdits, slot.jfxx.markerIndex, {
        kind: 'replace',
        payload,
      });
      if (!set.ok) {
        return set;
      }
      continue;
    }
    if (slot.kind === 'photoshop-thumbnail' && slot.photoshopThumbnail) {
      const carrier = structure.photoshops.find(
        (candidate) =>
          candidate.scope === slot.photoshopThumbnail!.photoshopScope
      );
      const resource =
        carrier?.resources[slot.photoshopThumbnail.resourceIndex];
      if (!carrier || !resource) {
        return errorResult(
          'TARGET_INVALID',
          'Photoshop thumbnail resource disappeared.'
        );
      }
      const header = resource.data.slice(0, 28);
      const view = new DataView(header.buffer);
      view.setUint32(16, replacement.byteLength, false);
      view.setUint32(20, replacement.byteLength, false);
      setResourceUpdate(
        resourceUpdates,
        slot.photoshopThumbnail.photoshopScope,
        slot.photoshopThumbnail.resourceIndex,
        concatBytes([header, replacement])
      );
      continue;
    }
    if (slot.kind === 'mpf-preview' && slot.mpfPreview) {
      if (slot.mpfPreview.absoluteStart < structure.jpeg.trailingStart) {
        return errorResult(
          'OPERATION_UNSUPPORTED',
          'MPF preview metadata before the scan stream is not writable.'
        );
      }
      trailingReplacements.push({
        oldStart: slot.mpfPreview.absoluteStart,
        oldEnd: slot.mpfPreview.absoluteEnd,
        newBytes: replacement,
      });
    }
  }

  let exifOutput: Result<{
    compiled: CompiledExifEdits;
  }> | null = null;
  if (exifOps.length > 0) {
    const compiled = compileJpegExifEdits({
      jpeg: structure.jpeg,
      carriers: structure.exifCarriers,
      addCarriers: structure.exifCarriers.filter((carrier) => carrier.rootApp1),
      scopePrefix: structure.scopePrefix,
      inspection,
      operations: exifOps.map((indexed) => indexed.operation),
      limits,
    });
    if (!compiled.ok) {
      return compiled;
    }
    for (const [position, diagnostic] of compiled.value.operationErrors) {
      const indexed = exifOps[position];
      if (indexed) {
        operationErrors.set(indexed.index, diagnostic);
      }
    }
    exifOutput = ok({compiled: compiled.value});
  }
  const compiledExif = exifOutput?.ok ? exifOutput.value.compiled : null;
  const exifCarriersToProcess = new Set<JpegExifCarrierEdit>();
  if (compiledExif) {
    for (const ordinal of compiledExif.existing.keys()) {
      const carrier = structure.exifCarriers.find(
        (candidate) => candidate.ordinal === ordinal
      );
      if (carrier) {
        exifCarriersToProcess.add(carrier);
      }
    }
  }
  for (const [carrierScope] of thumbnailReplacements) {
    const carrier = structure.exifCarriers.find(
      (candidate) => candidate.scope === carrierScope
    );
    if (carrier) {
      exifCarriersToProcess.add(carrier);
    }
  }
  for (const carrier of exifCarriersToProcess) {
    if (!carrier.graph) {
      return errorResult(
        'TIFF_INVALID',
        `EXIF carrier ${carrier.scope} is invalid.`
      );
    }
    const state = compiledExif?.existing.get(carrier.ordinal);
    let tiffBytes: Uint8Array;
    if (state) {
      const edited = editTiffGraph(
        carrier.graph,
        state.edits,
        {additions: state.additions, removals: state.removals},
        limits
      );
      if (!edited.ok) {
        return edited;
      }
      tiffBytes = edited.value;
    } else {
      tiffBytes = carrier.tiffBytes.slice();
    }
    const replacement = thumbnailReplacements.get(carrier.scope);
    if (replacement) {
      const replaced = replaceTiffThumbnail(tiffBytes, replacement, limits);
      if (!replaced.ok) {
        return replaced;
      }
      tiffBytes = replaced.value;
    }
    if (carrier.rootApp1) {
      const empty = isEmptyExifTiff(tiffBytes, limits);
      if (!empty.ok) {
        return errorResult(
          'TIFF_WRITE_INVALID',
          `Edited EXIF block does not re-parse: ${empty.error.message}`
        );
      }
      if (empty.value) {
        const set = setMarkerEdit(markerEdits, carrier.markerIndex, {
          kind: 'remove',
        });
        if (!set.ok) {
          return set;
        }
        continue;
      }
      const payload = concatBytes([EXIF_HEADER, tiffBytes]);
      if (payload.byteLength > MAX_JPEG_SEGMENT_PAYLOAD) {
        return errorResult(
          'METADATA_TOO_LARGE',
          `EXIF APP1 payload is ${payload.byteLength} bytes; the JPEG limit is ${MAX_JPEG_SEGMENT_PAYLOAD}.`
        );
      }
      const set = setMarkerEdit(markerEdits, carrier.markerIndex, {
        kind: 'replace',
        payload,
      });
      if (!set.ok) {
        return set;
      }
    } else if (carrier.photoshop) {
      let resourceData = tiffBytes;
      const empty = isEmptyExifTiff(tiffBytes, limits);
      if (!empty.ok) {
        return errorResult(
          'TIFF_WRITE_INVALID',
          `Edited EXIF resource does not re-parse: ${empty.error.message}`
        );
      }
      if (empty.value) {
        const minimal = buildTiff(
          {entries: []},
          {byteOrder: carrier.graph.byteOrder}
        );
        if (!minimal.ok) {
          return minimal;
        }
        resourceData = minimal.value;
      }
      setResourceUpdate(
        resourceUpdates,
        carrier.photoshop.scope,
        carrier.photoshop.resourceIndex,
        resourceData
      );
    }
  }
  if (compiledExif && compiledExif.newCarrierEntries.size > 0) {
    const tiff = buildNewExifTiff(compiledExif, limits);
    if (!tiff.ok) {
      return tiff;
    }
    const payload = concatBytes([EXIF_HEADER, tiff.value]);
    if (payload.byteLength > MAX_JPEG_SEGMENT_PAYLOAD) {
      return errorResult(
        'METADATA_TOO_LARGE',
        `EXIF APP1 payload is ${payload.byteLength} bytes; the JPEG limit is ${MAX_JPEG_SEGMENT_PAYLOAD}.`
      );
    }
    inserts.push({
      beforeIndex: newExifInsertIndex(structure.jpeg),
      marker: JPEG_MARKER_APP1,
      payload,
    });
  }

  if (xmpAddOps.length > 0) {
    const scope = xmpAddOps[0]!.operation.scope!;
    const existing = structure.xmpCarriers.find(
      (carrier) => carrier.kind === 'standard' && carrier.scope === scope
    );
    if (existing) {
      const list = xmpOpsByScope.get(existing.scope) ?? [];
      list.push(...xmpAddOps);
      xmpOpsByScope.set(existing.scope, list);
    } else {
      const result = writeXmpCarrier({
        scope,
        kind: 'standard',
        isNew: true,
        packetBytes: new Uint8Array(0),
        operations: xmpAddOps.map((indexed) => ({
          index: indexed.index,
          operation: indexed.operation,
        })),
        occurrences,
        entries,
        limits,
      });
      if (!result.ok) {
        return result;
      }
      for (const [opIndex, diagnostic] of result.value.operationErrors) {
        operationErrors.set(opIndex, diagnostic);
      }
      if (result.value.changed) {
        const payload = concatBytes([
          asciiBytes(XMP_STANDARD_HEADER),
          result.value.packetBytes,
        ]);
        inserts.push({
          beforeIndex: newXmpInsertIndex(structure.jpeg),
          marker: JPEG_MARKER_APP1,
          payload,
        });
      }
    }
  }

  const xmpPacketOutputs = new Map<string, Uint8Array>();
  const xmpChangedScopes = new Set<string>();
  for (const carrier of structure.xmpCarriers) {
    const ops = xmpOpsByScope.get(carrier.scope) ?? [];
    if (ops.length === 0) {
      xmpPacketOutputs.set(carrier.scope, carrier.packetBytes);
      continue;
    }
    const result = writeXmpCarrier({
      scope: carrier.scope,
      kind: carrier.kind,
      isNew: false,
      packetBytes: carrier.packetBytes,
      operations: ops.map((indexed) => ({
        index: indexed.index,
        operation: indexed.operation,
      })),
      occurrences,
      entries,
      limits,
    });
    if (!result.ok) {
      return result;
    }
    for (const [opIndex, diagnostic] of result.value.operationErrors) {
      operationErrors.set(opIndex, diagnostic);
    }
    xmpPacketOutputs.set(carrier.scope, result.value.packetBytes);
    if (result.value.changed) {
      xmpChangedScopes.add(carrier.scope);
    }
  }
  for (const carrier of structure.xmpCarriers) {
    if (
      carrier.kind !== 'photoshop-resource' ||
      !carrier.photoshop ||
      !xmpChangedScopes.has(carrier.scope)
    ) {
      continue;
    }
    setResourceUpdate(
      resourceUpdates,
      carrier.photoshop.scope,
      carrier.photoshop.resourceIndex,
      xmpPacketOutputs.get(carrier.scope)!
    );
  }
  for (const carrier of structure.xmpCarriers) {
    if (carrier.kind !== 'extended' || !xmpChangedScopes.has(carrier.scope)) {
      continue;
    }
    const packet = xmpPacketOutputs.get(carrier.scope)!;
    const guid = md5HexUpper(packet);
    const oldIndexes = carrier.chunkMarkerIndexes;
    if (!oldIndexes || oldIndexes.length === 0) {
      return errorResult(
        'XMP_EXTENDED_INVALID',
        'Extended XMP carrier has no chunk layout.'
      );
    }
    const standard =
      carrier.standardScope === undefined
        ? undefined
        : structure.xmpCarriers.find(
            (candidate) =>
              candidate.kind === 'standard' &&
              candidate.scope === carrier.standardScope
          );
    if (!standard) {
      return errorResult(
        'XMP_EDIT_BLOCKED',
        'Extended XMP has no standard packet to carry its GUID reference.'
      );
    }
    const standardPacket =
      xmpPacketOutputs.get(standard.scope) ?? standard.packetBytes;
    const withReference = setSimplePropertyText(
      standardPacket,
      XMP_NOTE_NAMESPACE,
      'HasExtendedXMP',
      guid,
      limits
    );
    if (!withReference.ok) {
      return withReference;
    }
    xmpPacketOutputs.set(standard.scope, withReference.value);
    xmpChangedScopes.add(standard.scope);
    const chunks = splitExtendedXmp(guid, packet, 65_458);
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
      if (position < oldIndexes.length) {
        const set = setMarkerEdit(markerEdits, oldIndexes[position]!, {
          kind: 'replace',
          payload: payloads[position]!,
        });
        if (!set.ok) {
          return set;
        }
      } else {
        inserts.push({
          beforeIndex: oldIndexes.at(-1)! + 1,
          marker: JPEG_MARKER_APP1,
          payload: payloads[position]!,
        });
      }
    }
    for (
      let position = payloads.length;
      position < oldIndexes.length;
      position += 1
    ) {
      const set = setMarkerEdit(markerEdits, oldIndexes[position]!, {
        kind: 'remove',
      });
      if (!set.ok) {
        return set;
      }
    }
  }
  for (const carrier of structure.xmpCarriers) {
    if (carrier.kind !== 'standard' || !xmpChangedScopes.has(carrier.scope)) {
      continue;
    }
    const payload = concatBytes([
      asciiBytes(XMP_STANDARD_HEADER),
      xmpPacketOutputs.get(carrier.scope)!,
    ]);
    const set = setMarkerEdit(markerEdits, carrier.markerIndex!, {
      kind: 'replace',
      payload,
    });
    if (!set.ok) {
      return set;
    }
  }

  for (const carrier of structure.iptcCarriers) {
    const ops = iptcOpsByScope.get(carrier.scope) ?? [];
    if (ops.length === 0) {
      continue;
    }
    const result = writeIptcCarrier({
      scope: carrier.scope,
      datasets: carrier.datasets,
      operations: ops.map((indexed) => ({
        index: indexed.index,
        operation: indexed.operation,
      })),
      occurrences,
      entries,
      limits,
    });
    if (!result.ok) {
      return result;
    }
    for (const [opIndex, diagnostic] of result.value.operationErrors) {
      operationErrors.set(opIndex, diagnostic);
    }
    if (result.value.changed) {
      setResourceUpdate(
        resourceUpdates,
        carrier.photoshopScope,
        carrier.resourceIndex,
        result.value.resourceData
      );
    }
  }

  for (const carrier of structure.photoshops) {
    const updates = resourceUpdates.get(carrier.scope);
    if (!updates) {
      continue;
    }
    if (carrier.digestResourceIndex !== undefined) {
      const iptcResource = carrier.resources.find(
        (resource) => resource.id === 0x04_04
      );
      if (iptcResource) {
        const iptcIndex = carrier.resources.indexOf(iptcResource);
        const updatedIptc = updates.get(iptcIndex);
        if (updatedIptc) {
          updates.set(carrier.digestResourceIndex, md5(updatedIptc));
        }
      }
    }
  }

  for (const carrier of structure.comCarriers) {
    const ops = comOpsByScope.get(carrier.scope) ?? [];
    for (const indexed of ops) {
      const {operation} = indexed;
      if (operation.outcome === 'remove') {
        const set = setMarkerEdit(markerEdits, carrier.markerIndex, {
          kind: 'remove',
        });
        if (!set.ok) {
          return set;
        }
        continue;
      }
      if (operation.outcome !== 'replace' || operation.value === undefined) {
        operationErrors.set(
          indexed.index,
          error('VALUE_INVALID', 'COM replace needs a text value.')
        );
        continue;
      }
      if (
        operation.value.kind !== 'text' ||
        operation.value.lang !== undefined
      ) {
        operationErrors.set(
          indexed.index,
          error(
            'VALUE_NOT_REPRESENTABLE',
            'JPEG COM has no language tag and needs ASCII text.'
          )
        );
        continue;
      }
      let ascii = true;
      for (
        let position = 0;
        position < operation.value.text.length;
        position += 1
      ) {
        const code = operation.value.text.charCodeAt(position);
        if (code > 0x7f || code === 0) {
          ascii = false;
          break;
        }
      }
      if (!ascii) {
        operationErrors.set(
          indexed.index,
          error(
            'VALUE_NOT_REPRESENTABLE',
            'JPEG COM has no declared encoding and accepts ASCII only.'
          )
        );
        continue;
      }
      const payload = asciiBytes(operation.value.text);
      const set = setMarkerEdit(markerEdits, carrier.markerIndex, {
        kind: 'replace',
        payload,
      });
      if (!set.ok) {
        return set;
      }
    }
  }

  if (proofOps.length > 0) {
    const stores = collectJpegProofStores(
      structure.jpeg,
      structure.scopePrefix,
      limits
    );
    for (const indexed of proofOps) {
      const {operation} = indexed;
      const store = stores.find((entry) => entry.scope === operation.scope);
      if (!store) {
        operationErrors.set(
          indexed.index,
          error(
            'TARGET_INVALID',
            `Proof store ${operation.scope ?? ''} does not exist.`
          )
        );
        continue;
      }
      for (const markerIndex of store.store.markerIndexes) {
        const set = setMarkerEdit(markerEdits, markerIndex, {kind: 'remove'});
        if (!set.ok) {
          return set;
        }
      }
    }
  }

  const assembled = assembleJpegUnitOutput({
    structure,
    markerEdits,
    inserts,
    trailingReplacements,
    resourceUpdates,
    limits,
  });
  if (!assembled.ok) {
    return assembled;
  }
  return ok({output: assembled.value, operationErrors});
}
