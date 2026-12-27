import type {C2paReadState} from '../codecs/c2pa.ts';
import type {JpegFile} from '../codecs/jpeg-types.ts';
import type {
  Bytes,
  Diagnostic,
  FormatInfo,
  InspectOptions,
  Inspection,
  Limits,
  Result,
  SubjectView,
} from '../core/model.ts';
import type {ExtendedXmpChunkHeader} from './jpeg-xmp-carriers.ts';
import type {
  JpegCarrierContext,
  JpegPreviewResource,
} from './jpeg-carrier-types.ts';
import type {JpegJumbfStore} from './jpeg-jumbf-carriers.ts';

import {PHOTOSHOP_APP13_HEADER} from '../codecs/iptc-photoshop.ts';
import {createC2paReadState, readC2paStore} from '../codecs/c2pa.ts';
import {
  JPEG_MARKER_APP0,
  JPEG_MARKER_APP1,
  JPEG_MARKER_APP11,
  JPEG_MARKER_APP13,
  JPEG_MARKER_APP14,
  JPEG_MARKER_APP2,
  JPEG_MARKER_COM,
  JPEG_MARKER_DHT,
  JPEG_MARKER_DQT,
  JPEG_MARKER_DRI,
  JPEG_MARKER_EOI,
  JPEG_MARKER_SOF0,
  JPEG_MARKER_SOF2,
  JPEG_MARKER_SOI,
  JPEG_MARKER_SOS,
} from '../codecs/jpeg-types.ts';
import {parseJpeg} from '../codecs/jpeg.ts';
import {warning} from '../core/diagnostics.ts';
import {resolveInspectOptions} from '../core/planning.ts';
import {diagnosticError, errorResult, ok} from '../core/result.ts';
import {
  ImageInspectionDraft,
  InspectionLimitSignal,
  limitDiagnostic,
} from './image-inspection.ts';
import {decodeComText} from './image-value-codecs.ts';
import {processExifApp1} from './jpeg-exif-carrier.ts';
import {processIcc} from './jpeg-icc-carriers.ts';
import {collectJpegJumbfStores} from './jpeg-jumbf-carriers.ts';
import {
  JFIF_HEADER,
  JFXX_HEADER,
  processApp14,
  processJfif,
  processJfxx,
  processUnknownApp,
} from './jpeg-misc-carriers.ts';
import {MPF_HEADER, processMpf} from './jpeg-mpf-carriers.ts';
import {processPhotoshopApp13} from './jpeg-photoshop-carriers.ts';
import {
  XMP_EXTENDED_HEADER,
  XMP_STANDARD_HEADER,
  parseExtendedXmpPayload,
  processXmpExtendedGroup,
  processXmpStandard,
} from './jpeg-xmp-carriers.ts';
import {startsWithBytes} from './jpeg-carrier-types.ts';

function formatInfo(variant: 'baseline' | 'progressive'): FormatInfo {
  return {
    id: 'jpeg',
    mimeType: 'image/jpeg',
    variant: `jpeg-1-${variant}-8bit-huffman`,
  };
}

function warningWithScope(
  code: string,
  message: string,
  subject: string,
  scope: string
): Diagnostic {
  return warning(code, message, {subject, scope});
}

function processCom(
  context: JpegCarrierContext,
  payload: Uint8Array,
  scope: string
): void {
  const {draft, subject} = context;
  const decoded = decodeComText(payload);
  const entry = draft.addEntry({
    subject,
    scope,
    family: 'container',
    key: 'container:COM',
    raw: {
      type: 'jpeg.comment',
      ...(decoded.ok
        ? {data: decoded.value, text: decoded.value}
        : {data: null}),
      bytes: payload.slice(),
    },
    role: 'metadata',
    editable: true,
    deletable: true,
    value: decoded.ok ? {kind: 'text', text: decoded.value} : null,
    valueState: decoded.ok ? 'known' : 'invalid',
    diagnostics: decoded.ok
      ? []
      : [
          warningWithScope(
            decoded.error.code,
            decoded.error.message,
            subject,
            scope
          ),
        ],
  });
  draft.addOccurrence({
    subject,
    field: 'comment',
    valueKind: 'text',
    location: `${scope}/com`,
    scope,
    entries: [entry.id],
    value: decoded.ok ? {kind: 'text', text: decoded.value} : null,
    state: decoded.ok ? 'known' : 'invalid',
    editable: true,
    deletable: true,
  });
}

function uncoveredRanges(
  start: number,
  end: number,
  referenced: ReadonlyArray<{start: number; end: number}>
): Array<{start: number; end: number}> {
  const ranges = referenced
    .flatMap((range) => {
      const clipped = {
        start: Math.max(start, range.start),
        end: Math.min(end, range.end),
      };
      return clipped.end > clipped.start ? [clipped] : [];
    })
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const gaps: Array<{start: number; end: number}> = [];
  let cursor = start;
  for (const range of ranges) {
    if (range.start > cursor) {
      gaps.push({start: cursor, end: range.start});
    }
    if (range.end > cursor) {
      cursor = range.end;
    }
  }
  if (cursor < end) {
    gaps.push({start: cursor, end});
  }
  return gaps;
}

function processParsedJpeg(
  jpeg: JpegFile,
  input: Uint8Array,
  subjectId: string,
  depth: number,
  scopePrefix: string,
  draft: ImageInspectionDraft,
  limits: Limits,
  c2paState: C2paReadState
): void {
  const sofScope = `${scopePrefix}jpeg:sof:1`;
  const bits = Array.from(
    {length: jpeg.frame.componentCount},
    () => jpeg.frame.precision
  );
  const sofMarker = jpeg.markers.find(
    (marker) => marker.marker === jpeg.frame.sofMarker
  );
  const sofEntry = draft.addEntry({
    subject: subjectId,
    scope: sofScope,
    family: 'container',
    key: `container:${jpeg.frame.variant === 'baseline' ? 'SOF0' : 'SOF2'}/precision`,
    raw: {
      type: 'jpeg.sof.precision',
      data: {
        marker: jpeg.frame.sofMarker,
        variant: jpeg.frame.variant,
        precision: jpeg.frame.precision,
        width: jpeg.frame.width,
        height: jpeg.frame.height,
        componentCount: jpeg.frame.componentCount,
      },
      ...(sofMarker ? {bytes: sofMarker.payload.slice()} : null),
    },
    role: 'structure',
    editable: false,
    deletable: false,
    value: {kind: 'integer-list', values: bits},
    valueState: 'known',
  });
  draft.addOccurrence({
    subject: subjectId,
    field: 'technical.bitsPerChannel',
    valueKind: 'integer-list',
    location: `${sofScope}/precision`,
    scope: sofScope,
    entries: [sofEntry.id],
    value: {kind: 'integer-list', values: bits},
    state: 'known',
    editable: false,
    deletable: false,
  });

  const referencedRanges: Array<{start: number; end: number}> = [];
  const context: JpegCarrierContext = {
    draft,
    limits,
    subject: subjectId,
    scopePrefix,
    fileBytes: input,
    referencedRanges,
    inspectPreviewJpeg(resource: JpegPreviewResource): void {
      draft.addResource({
        id: resource.id,
        kind: 'preview',
        subject: subjectId,
        label: resource.label,
        ...(resource.mediaType === undefined
          ? null
          : {mediaType: resource.mediaType}),
        byteLength: resource.bytes.byteLength,
        preview: resource.bytes.slice(),
      });
      const nested = inspectJpegInto(
        resource.bytes,
        {
          subjectId,
          kind: 'root',
          label: resource.label,
          depth: depth + 1,
          scopePrefix: `${resource.id}/`,
        },
        draft,
        limits,
        c2paState
      );
      if (!nested.ok) {
        if (nested.error.code === 'LIMIT_EXCEEDED') {
          throw new InspectionLimitSignal(nested.error);
        }
        draft.addDiagnostic(
          warningWithScope(
            'JPEG_PREVIEW_INVALID',
            `Preview JPEG could not be inspected: ${nested.error.message}`,
            subjectId,
            resource.id
          )
        );
      }
    },
    inspectEmbeddedJpeg(resource: JpegPreviewResource): void {
      draft.addResource({
        id: resource.id,
        kind: 'embedded-image',
        subject: subjectId,
        label: resource.label,
        ...(resource.mediaType === undefined
          ? null
          : {mediaType: resource.mediaType}),
        byteLength: resource.bytes.byteLength,
        preview: resource.bytes.slice(),
      });
      const nested = inspectJpegInto(
        resource.bytes,
        {
          subjectId: resource.id,
          kind: 'embedded-image',
          label: resource.label,
          depth: depth + 1,
          scopePrefix: `${resource.id}/`,
        },
        draft,
        limits,
        c2paState
      );
      if (!nested.ok) {
        if (nested.error.code === 'LIMIT_EXCEEDED') {
          throw new InspectionLimitSignal(nested.error);
        }
        draft.establishSubject(resource.id, 'embedded-image', resource.label);
        draft.addDiagnostic(
          warningWithScope(
            'JPEG_EMBEDDED_INVALID',
            `Embedded JPEG could not be inspected: ${nested.error.message}`,
            resource.id,
            resource.id
          )
        );
      }
    },
  };

  const stores = collectJpegJumbfStores(jpeg, limits);
  const storeMarkerIndexes = new Set<number>();
  const storeByFirstMarker = new Map<
    number,
    {store: JpegJumbfStore; scope: string}
  >();
  stores.forEach((store, index) => {
    const scope = `${scopePrefix}jpeg:app11:jumbf:${index + 1}`;
    storeByFirstMarker.set(store.markerIndexes[0]!, {store, scope});
    for (const markerIndex of store.markerIndexes) {
      storeMarkerIndexes.add(markerIndex);
    }
  });

  const counters = new Map<string, number>();
  const nextOrdinal = (key: string): number => {
    const value = (counters.get(key) ?? 0) + 1;
    counters.set(key, value);
    return value;
  };
  const extendedGroups = new Map<string, Array<ExtendedXmpChunkHeader>>();
  const iccPayloads: Array<Uint8Array> = [];

  for (
    let markerIndex = 0;
    markerIndex < jpeg.markers.length;
    markerIndex += 1
  ) {
    const marker = jpeg.markers[markerIndex]!;
    if (storeMarkerIndexes.has(markerIndex)) {
      const storeInfo = storeByFirstMarker.get(markerIndex);
      if (storeInfo) {
        const {store, scope} = storeInfo;
        if (store.error) {
          if (store.error.code === 'LIMIT_EXCEEDED') {
            throw new InspectionLimitSignal(store.error);
          }
          draft.addEntry({
            subject: subjectId,
            scope,
            family: 'container',
            key: 'container:APP11/JUMBF',
            raw: {
              type: 'jumbf.store',
              data: {
                boxType: store.boxType,
                markerCount: store.markerIndexes.length,
              },
              bytes: store.boxBytes.slice(),
            },
            role: 'metadata',
            editable: false,
            deletable: true,
            value: null,
            valueState: 'invalid',
            diagnostics: [
              warningWithScope(
                store.error.code,
                store.error.message,
                subjectId,
                scope
              ),
            ],
          });
        } else if (store.c2pa && store.boxes) {
          const parsedProof = readC2paStore({
            boxes: store.boxes,
            bytes: store.boxBytes,
            subject: subjectId,
            scope,
            limits,
            state: c2paState,
          });
          if (!parsedProof.ok) {
            if (parsedProof.error.code === 'LIMIT_EXCEEDED') {
              throw new InspectionLimitSignal(parsedProof.error);
            }
            draft.addEntry({
              subject: subjectId,
              scope,
              family: 'c2pa',
              key: 'c2pa:store',
              raw: {
                type: 'c2pa.jumbf-store',
                data: {
                  boxType: store.boxType,
                  ...(store.uuid === undefined ? null : {uuid: store.uuid}),
                  ...(store.label === undefined ? null : {label: store.label}),
                },
                bytes: store.boxBytes.slice(),
              },
              role: 'provenance',
              editable: false,
              deletable: true,
              value: null,
              valueState: 'invalid',
              diagnostics: [
                warningWithScope(
                  parsedProof.error.code,
                  parsedProof.error.message,
                  subjectId,
                  scope
                ),
              ],
            });
          } else {
            const proof = parsedProof.value;
            draft.addEntry({
              subject: subjectId,
              scope,
              family: 'c2pa',
              key: 'c2pa:store',
              raw: {
                type: 'c2pa.jumbf-store',
                data: {
                  boxType: store.boxType,
                  ...(store.uuid === undefined ? null : {uuid: store.uuid}),
                  ...(store.label === undefined ? null : {label: store.label}),
                },
                bytes: store.boxBytes.slice(),
              },
              role: 'provenance',
              editable: false,
              deletable: true,
              diagnostics: proof.diagnostics,
            });
            draft.addProof(proof);
          }
        } else {
          draft.addEntry({
            subject: subjectId,
            scope,
            family: 'container',
            key: 'container:JUMBF',
            raw: {
              type: 'jumbf.store',
              data: {
                boxType: store.boxType,
                ...(store.uuid === undefined ? null : {uuid: store.uuid}),
                ...(store.label === undefined ? null : {label: store.label}),
              },
              bytes: store.boxBytes.slice(),
            },
            role: 'metadata',
            editable: false,
            deletable: true,
          });
        }
      }
      continue;
    }
    if (!marker.hasLength) {
      continue;
    }
    const payload = marker.payload;
    switch (marker.marker) {
      case JPEG_MARKER_APP0: {
        if (startsWithBytes(payload, JFIF_HEADER)) {
          processJfif(
            context,
            payload,
            `${scopePrefix}jpeg:app0:jfif:${nextOrdinal('jfif')}`
          );
        } else if (startsWithBytes(payload, JFXX_HEADER)) {
          processJfxx(
            context,
            payload,
            `${scopePrefix}jpeg:app0:jfxx:${nextOrdinal('jfxx')}`
          );
        } else {
          const ordinal = nextOrdinal('app0');
          processUnknownApp(
            context,
            payload,
            `${scopePrefix}jpeg:app0:other:${ordinal}`,
            'APP0'
          );
        }
        break;
      }
      case JPEG_MARKER_APP1: {
        if (startsWithBytes(payload, 'Exif\u0000\u0000')) {
          processExifApp1(
            context,
            payload.subarray(6),
            `${scopePrefix}jpeg:app1:exif:${nextOrdinal('exif')}`
          );
        } else if (startsWithBytes(payload, XMP_STANDARD_HEADER)) {
          processXmpStandard(
            context,
            payload.subarray(XMP_STANDARD_HEADER.length),
            `${scopePrefix}jpeg:app1:xmp:${nextOrdinal('xmp')}`
          );
        } else if (startsWithBytes(payload, XMP_EXTENDED_HEADER)) {
          const parsedChunk = parseExtendedXmpPayload(payload);
          if (!parsedChunk.ok) {
            const ordinal = nextOrdinal('xmpExtChunk');
            const scope = `${scopePrefix}jpeg:app1:xmp-extended:chunk:${ordinal}`;
            draft.addEntry({
              subject: subjectId,
              scope,
              family: 'xmp',
              key: 'xmp:extended',
              raw: {
                type: 'xmp.extended',
                data: null,
                bytes: payload.slice(),
              },
              role: 'metadata',
              editable: false,
              deletable: true,
              value: null,
              valueState: 'invalid',
              diagnostics: [
                warningWithScope(
                  parsedChunk.error.code,
                  parsedChunk.error.message,
                  subjectId,
                  scope
                ),
              ],
            });
          } else {
            const existing = extendedGroups.get(parsedChunk.value.guid);
            if (existing) {
              existing.push(parsedChunk.value);
            } else {
              extendedGroups.set(parsedChunk.value.guid, [parsedChunk.value]);
            }
          }
        } else {
          processUnknownApp(
            context,
            payload,
            `${scopePrefix}jpeg:app1:other:${nextOrdinal('app1Other')}`,
            'APP1'
          );
        }
        break;
      }
      case JPEG_MARKER_APP2: {
        if (startsWithBytes(payload, 'ICC_PROFILE\u0000')) {
          iccPayloads.push(payload);
        } else if (startsWithBytes(payload, MPF_HEADER)) {
          processMpf(
            context,
            payload,
            `${scopePrefix}jpeg:app2:mpf:${nextOrdinal('mpf')}`,
            {payloadFileOffset: marker.payloadStart}
          );
        } else {
          processUnknownApp(
            context,
            payload,
            `${scopePrefix}jpeg:app2:other:${nextOrdinal('app2Other')}`,
            'APP2'
          );
        }
        break;
      }
      case JPEG_MARKER_APP11: {
        if (startsWithBytes(payload, 'JP')) {
          const scope = `${scopePrefix}jpeg:app11:jumbf-malformed:${nextOrdinal('jumbfMalformed')}`;
          draft.addEntry({
            subject: subjectId,
            scope,
            family: 'container',
            key: 'container:APP11/JUMBF',
            raw: {
              type: 'jumbf.store',
              data: {markerCount: 1},
              bytes: payload.slice(),
            },
            role: 'metadata',
            editable: false,
            deletable: true,
            value: null,
            valueState: 'invalid',
            diagnostics: [
              warningWithScope(
                'JUMBF_INVALID',
                'APP11 JUMBF segment header is truncated or malformed.',
                subjectId,
                scope
              ),
            ],
          });
        } else {
          processUnknownApp(
            context,
            payload,
            `${scopePrefix}jpeg:app11:other:${nextOrdinal('app11Other')}`,
            'APP11'
          );
        }
        break;
      }
      case JPEG_MARKER_APP13: {
        if (startsWithBytes(payload, PHOTOSHOP_APP13_HEADER)) {
          processPhotoshopApp13(
            context,
            payload,
            `${scopePrefix}jpeg:app13:photoshop:${nextOrdinal('photoshop')}`
          );
        } else {
          processUnknownApp(
            context,
            payload,
            `${scopePrefix}jpeg:app13:other:${nextOrdinal('app13Other')}`,
            'APP13'
          );
        }
        break;
      }
      case JPEG_MARKER_APP14: {
        processApp14(
          context,
          payload,
          `${scopePrefix}jpeg:app14:adobe:${nextOrdinal('app14')}`
        );
        break;
      }
      case JPEG_MARKER_COM: {
        processCom(
          context,
          payload,
          `${scopePrefix}jpeg:com:${nextOrdinal('com')}`
        );
        break;
      }
      case JPEG_MARKER_SOI:
      case JPEG_MARKER_EOI:
      case JPEG_MARKER_SOS:
      case JPEG_MARKER_DQT:
      case JPEG_MARKER_DHT:
      case JPEG_MARKER_DRI:
      case JPEG_MARKER_SOF0:
      case JPEG_MARKER_SOF2:
        break;
      default: {
        if (marker.marker >= 0xe0 && marker.marker <= 0xef) {
          const appNumber = marker.marker - 0xe0;
          processUnknownApp(
            context,
            payload,
            `${scopePrefix}jpeg:app${appNumber}:other:${nextOrdinal(`app${appNumber}`)}`,
            `APP${appNumber}`
          );
          break;
        }
        const scope = `${scopePrefix}jpeg:marker:0x${marker.marker.toString(16)}:${nextOrdinal(`marker${marker.marker}`)}`;
        draft.addEntry({
          subject: subjectId,
          scope,
          family: 'container',
          key: `container:marker:0x${marker.marker.toString(16)}`,
          raw: {
            type: 'jpeg.marker',
            data: null,
            bytes: payload.slice(),
          },
          role: 'structure',
          editable: false,
          deletable: false,
          value: null,
          valueState: 'invalid',
          diagnostics: [
            warningWithScope(
              'JPEG_UNKNOWN_MARKER',
              `Unrecognised JPEG marker 0x${marker.marker.toString(16)} carries a length-bearing payload.`,
              subjectId,
              scope
            ),
          ],
        });
      }
    }
  }

  for (const [guid, chunks] of extendedGroups) {
    processXmpExtendedGroup(
      context,
      chunks,
      `${scopePrefix}jpeg:app1:xmp-extended:${guid}`
    );
  }
  if (iccPayloads.length > 0) {
    processIcc(context, iccPayloads, `${scopePrefix}jpeg:app2:icc:1`);
  }

  if (jpeg.trailingStart < input.byteLength) {
    const gaps = uncoveredRanges(
      jpeg.trailingStart,
      input.byteLength,
      referencedRanges
    );
    gaps.forEach((gap, index) => {
      const scope = `${scopePrefix}jpeg:trailing`;
      draft.addEntry({
        subject: subjectId,
        scope,
        family: 'container',
        key: 'container:trailing',
        part: `gap:${index}`,
        raw: {
          type: 'jpeg.trailing',
          data: {length: gap.end - gap.start},
          bytes: input.slice(gap.start, gap.end),
        },
        role: 'metadata',
        editable: false,
        deletable: true,
        diagnostics: [
          warningWithScope(
            'JPEG_TRAILING_DATA',
            `JPEG has ${gap.end - gap.start} bytes of unexplained trailing data after EOI.`,
            subjectId,
            scope
          ),
        ],
      });
    });
  }
}

interface InspectRequest {
  subjectId: string;
  kind: SubjectView['kind'];
  label: string;
  depth: number;
  scopePrefix: string;
}

function inspectJpegInto(
  input: Uint8Array,
  request: InspectRequest,
  draft: ImageInspectionDraft,
  limits: Limits,
  c2paState: C2paReadState
): Result<FormatInfo> {
  if (request.depth > limits.maxTreeDepth) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `JPEG preview nesting depth ${request.depth} exceeds maxTreeDepth (${limits.maxTreeDepth}).`
    );
  }
  const parsed = parseJpeg(input, limits);
  if (!parsed.ok) {
    return parsed;
  }
  const format = formatInfo(parsed.value.frame.variant);
  draft.establishSubject(
    request.subjectId,
    request.kind,
    request.label,
    format
  );
  processParsedJpeg(
    parsed.value,
    input,
    request.subjectId,
    request.depth,
    request.scopePrefix,
    draft,
    limits,
    c2paState
  );
  return ok(format);
}

export function inspectJpeg(
  input: Bytes,
  options?: InspectOptions
): Result<Inspection> {
  const resolved = resolveInspectOptions(options);
  if (!resolved.ok) {
    return resolved;
  }
  const {limits} = resolved.value;
  if (input.byteLength > limits.maxInputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `Input is ${input.byteLength} bytes; maxInputBytes is ${limits.maxInputBytes}.`
    );
  }
  const draft = new ImageInspectionDraft(limits);
  const c2paState = createC2paReadState(limits);
  try {
    const inspected = inspectJpegInto(
      input,
      {
        subjectId: 'root',
        kind: 'root',
        label: 'JPEG image',
        depth: 0,
        scopePrefix: '',
      },
      draft,
      limits,
      c2paState
    );
    if (!inspected.ok) {
      return inspected;
    }
    return ok(draft.build(inspected.value));
  } catch (error) {
    const diagnostic = limitDiagnostic(error);
    if (diagnostic) {
      return diagnosticError(diagnostic);
    }
    throw error;
  }
}
