import type {XmpDocument} from '../../../codecs/xmp/index.ts';
import type {Limits, Result} from '../../../core/contracts/model.ts';
import type {JpegCarrierContext} from './context.ts';

import {parseXmp, reassembleExtendedXmp} from '../../../codecs/xmp/index.ts';
import {errorResult, ok} from '../../../core/contracts/result.ts';
import {
  asciiBytes,
  concatBytes,
  uint32,
} from '../../../core/primitives/bytes.ts';
import {trimTrailingNuls} from '../../../core/values/index.ts';
import {entryWarning} from '../../../image/inspection/index.ts';
import {InspectionLimitSignal} from '../../../image/inspection/index.ts';
import {readXmpCarrier} from '../../../image/xmp/index.ts';

export const XMP_STANDARD_HEADER = 'http://ns.adobe.com/xap/1.0/\u0000';
export const XMP_EXTENDED_HEADER = 'http://ns.adobe.com/xmp/extension/\u0000';

export function parseXmpPacket(
  packet: Uint8Array,
  limits: Limits
): Result<XmpDocument> {
  return parseXmp(trimTrailingNuls(packet), limits);
}

export function processXmpPacket(
  context: JpegCarrierContext,
  packet: Uint8Array,
  scope: string,
  variant: string
): void {
  const parsed = parseXmpPacket(packet, context.limits);
  if (!parsed.ok) {
    if (parsed.error.code === 'LIMIT_EXCEEDED') {
      throw new InspectionLimitSignal(parsed.error);
    }
    context.draft.addEntry({
      subject: context.subject,
      scope,
      family: 'xmp',
      key: `xmp:packet`,
      raw: {
        type: 'xmp.packet',
        data: {variant},
        bytes: packet.slice(),
      },
      role: 'metadata',
      editable: false,
      deletable: true,
      value: null,
      valueState: 'invalid',
      diagnostics: [entryWarning(parsed.error, context.subject, scope)],
    });
    return;
  }
  for (const diagnostic of parsed.value.diagnostics) {
    context.draft.addDiagnostic({
      ...diagnostic,
      subject: context.subject,
      scope,
    });
  }
  readXmpCarrier({
    draft: context.draft,
    subject: context.subject,
    carrierScope: scope,
    xmlDocument: parsed.value,
  });
}

export function processXmpStandard(
  context: JpegCarrierContext,
  packet: Uint8Array,
  scope: string
): void {
  processXmpPacket(context, packet, scope, 'standard');
}

export interface ExtendedXmpChunkHeader {
  guid: string;
  totalLength: number;
  offset: number;
  data: Uint8Array;
}

export function parseExtendedXmpPayload(
  payload: Uint8Array
): Result<ExtendedXmpChunkHeader> {
  const headerLength = XMP_EXTENDED_HEADER.length;
  if (payload.byteLength < headerLength + 32 + 8) {
    return errorResult(
      'XMP_EXTENDED_INVALID',
      'Extended XMP chunk is truncated.'
    );
  }
  const guidBytes = payload.subarray(headerLength, headerLength + 32);
  let guid = '';
  for (const byte of guidBytes) {
    if (!(
      (byte >= 0x30 && byte <= 0x39) ||
      (byte >= 0x41 && byte <= 0x46) ||
      (byte >= 0x61 && byte <= 0x66)
    )) {
      return errorResult(
        'XMP_EXTENDED_INVALID',
        'Extended XMP GUID is not 32 hexadecimal characters.'
      );
    }
    guid += String.fromCharCode(byte);
  }
  const view = new DataView(
    payload.buffer,
    payload.byteOffset,
    payload.byteLength
  );
  const totalLength = view.getUint32(headerLength + 32, false);
  const offset = view.getUint32(headerLength + 36, false);
  return ok({
    guid: guid.toLowerCase(),
    totalLength,
    offset,
    data: payload.slice(headerLength + 40),
  });
}

export function processXmpExtendedGroup(
  context: JpegCarrierContext,
  chunks: ReadonlyArray<ExtendedXmpChunkHeader>,
  scope: string
): void {
  const {draft, subject, limits} = context;
  const first = chunks[0];
  if (!first) {
    return;
  }
  const reassembled = reassembleExtendedXmp(chunks, limits);
  if (!reassembled.ok) {
    if (reassembled.error.code === 'LIMIT_EXCEEDED') {
      throw new InspectionLimitSignal(reassembled.error);
    }
    draft.addEntry({
      subject,
      scope,
      family: 'xmp',
      key: 'xmp:extended',
      raw: {
        type: 'xmp.extended',
        data: {
          guid: first.guid,
          chunks: chunks.map((chunk) => ({
            totalLength: chunk.totalLength,
            offset: chunk.offset,
            length: chunk.data.byteLength,
          })),
        },
        bytes: concatBytes(chunks.map((chunk) => chunk.data)),
      },
      role: 'metadata',
      editable: false,
      deletable: true,
      value: null,
      valueState: 'invalid',
      diagnostics: [entryWarning(reassembled.error, subject, scope)],
    });
    return;
  }
  const parsed = parseXmpPacket(reassembled.value, limits);
  if (!parsed.ok) {
    if (parsed.error.code === 'LIMIT_EXCEEDED') {
      throw new InspectionLimitSignal(parsed.error);
    }
    draft.addEntry({
      subject,
      scope,
      family: 'xmp',
      key: 'xmp:extended',
      raw: {
        type: 'xmp.extended',
        data: {guid: first.guid, totalLength: first.totalLength},
        bytes: reassembled.value.slice(),
      },
      role: 'metadata',
      editable: false,
      deletable: true,
      value: null,
      valueState: 'invalid',
      diagnostics: [entryWarning(parsed.error, subject, scope)],
    });
    return;
  }
  for (const diagnostic of parsed.value.diagnostics) {
    draft.addDiagnostic({...diagnostic, subject, scope});
  }
  readXmpCarrier({
    draft,
    subject,
    carrierScope: scope,
    xmlDocument: parsed.value,
  });
}

export function extendedChunkPayload(
  guid: string,
  totalLength: number,
  offset: number,
  data: Uint8Array
): Uint8Array {
  return concatBytes([
    asciiBytes(XMP_EXTENDED_HEADER),
    asciiBytes(guid),
    uint32(totalLength),
    uint32(offset),
    data,
  ]);
}
