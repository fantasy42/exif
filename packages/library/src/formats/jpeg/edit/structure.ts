import type {TiffEntry, TiffGraph} from '../../../codecs/exif-tiff/index.ts';
import type {IptcDataset} from '../../../codecs/iptc/index.ts';
import type {
  Diagnostic,
  Limits,
  Result,
} from '../../../core/contracts/model.ts';
import type {JpegFile} from '../container/types.ts';

import {
  decodeTiffEntryValue,
  decodeTiffIntegers,
  parseTiff,
} from '../../../codecs/exif-tiff/index.ts';
import {
  IPTC_IIM_RESOURCE_ID,
  PHOTOSHOP_THUMBNAIL_RESOURCE_ID,
  parseIptcIim,
  parsePhotoshopIrb,
} from '../../../codecs/iptc/index.ts';
import {reassembleExtendedXmp} from '../../../codecs/xmp/index.ts';
import {ok} from '../../../core/contracts/result.ts';
import {startsWithBytes} from '../../../core/primitives/bytes.ts';
import {
  XMP_NOTE_NAMESPACE,
  propertyScalarText,
} from '../../../image/xmp/index.ts';
import {JFXX_HEADER} from '../carriers/jfif.ts';
import {MPF_HEADER} from '../carriers/mpf.ts';
import {PHOTOSHOP_APP13_HEADER} from '../carriers/photoshop.ts';
import {
  PHOTOSHOP_EXIF_RESOURCE,
  PHOTOSHOP_XMP_RESOURCE,
} from '../carriers/photoshop.ts';
import {
  XMP_EXTENDED_HEADER,
  XMP_STANDARD_HEADER,
  parseXmpPacket,
  parseExtendedXmpPayload,
} from '../carriers/xmp.ts';
import {parseJpeg} from '../container/index.ts';
import {
  JPEG_MARKER_APP0,
  JPEG_MARKER_APP1,
  JPEG_MARKER_APP2,
  JPEG_MARKER_APP13,
  JPEG_MARKER_COM,
} from '../container/types.ts';

export interface JpegExifCarrierEdit {
  ordinal: number;
  scope: string;
  markerIndex: number;
  payloadStart: number;
  tiffBytes: Uint8Array;
  graph?: TiffGraph;
  error?: Diagnostic;
  rootApp1: boolean;
  photoshop?: {
    scope: string;
    markerIndex: number;
    resourceIndex: number;
    resourceName: string;
  };
}

export interface JpegXmpCarrierEdit {
  scope: string;
  kind: 'standard' | 'extended' | 'photoshop-resource';
  markerIndex?: number;
  chunkMarkerIndexes?: Array<number>;
  standardScope?: string;
  photoshop?: {
    scope: string;
    markerIndex: number;
    resourceIndex: number;
    resourceName: string;
  };
  packetBytes: Uint8Array;
}

function extendedXmpReference(
  packetBytes: Uint8Array,
  limits: Limits
): string | undefined {
  const parsed = parseXmpPacket(packetBytes, limits);
  if (!parsed.ok) {
    return undefined;
  }
  const property = parsed.value.properties.find(
    (candidate) =>
      candidate.name.namespaceUri === XMP_NOTE_NAMESPACE &&
      candidate.name.localName === 'HasExtendedXMP'
  );
  if (!property) {
    return undefined;
  }
  const text = propertyScalarText(property);
  return text === null ? undefined : text.trim().toLowerCase();
}

export interface JpegPhotoshopResourceEdit {
  id: number;
  name: string;
  data: Uint8Array;
  offset: number;
  end: number;
  rawSpan: Uint8Array;
}

export interface JpegPhotoshopCarrierEdit {
  scope: string;
  markerIndex: number;
  header: Uint8Array;
  bodyBytes: Uint8Array;
  resources: Array<JpegPhotoshopResourceEdit>;
  digestResourceIndex?: number;
}

export interface JpegIptcCarrierEdit {
  scope: string;
  photoshopScope: string;
  markerIndex: number;
  resourceIndex: number;
  resourceName: string;
  datasets: Array<IptcDataset>;
  resourceData: Uint8Array;
}

export interface JpegComCarrierEdit {
  scope: string;
  markerIndex: number;
  payload: Uint8Array;
}

export interface JpegMpfRecordEdit {
  index: number;
  typeCode: number;
  format: number;
  length: number;
  start: number;
  absoluteStart: number;
  absoluteEnd: number;
}

export interface JpegMpfCarrierEdit {
  scope: string;
  markerIndex: number;
  payloadStart: number;
  tiffBytes: Uint8Array;
  graph: TiffGraph;
  entry: TiffEntry;
  records: Array<JpegMpfRecordEdit>;
}

export interface JpegPreviewSlotEdit {
  id: string;
  kind:
    | 'jfxx'
    | 'exif-ifd1'
    | 'photoshop-thumbnail'
    | 'photoshop-exif-ifd1'
    | 'mpf-preview';
  bytes: Uint8Array;
  jfxx?: {markerIndex: number; extension: number};
  exifThumbnail?: {
    carrierScope: string;
    oldStart: number;
    oldEnd: number;
  };
  photoshopThumbnail?: {photoshopScope: string; resourceIndex: number};
  mpfPreview?: {
    mpfScope: string;
    recordIndex: number;
    absoluteStart: number;
    absoluteEnd: number;
  };
}

export interface JpegUnitStructure {
  scopePrefix: string;
  bytes: Uint8Array;
  jpeg: JpegFile;
  exifCarriers: Array<JpegExifCarrierEdit>;
  xmpCarriers: Array<JpegXmpCarrierEdit>;
  photoshops: Array<JpegPhotoshopCarrierEdit>;
  iptcCarriers: Array<JpegIptcCarrierEdit>;
  comCarriers: Array<JpegComCarrierEdit>;
  mpfCarriers: Array<JpegMpfCarrierEdit>;
  previewSlots: Array<JpegPreviewSlotEdit>;
  hasMpf: boolean;
}

function thumbnailRange(graph: TiffGraph): {
  start: number;
  end: number;
} | null {
  const ifd1 = graph.ifds.find(
    (ifd) => ifd.role === 'next' && ifd.chainIndex === 1
  );
  if (!ifd1) {
    return null;
  }
  const offsetEntry = ifd1.entries.find((entry) => entry.tag === 0x02_01);
  const lengthEntry = ifd1.entries.find((entry) => entry.tag === 0x02_02);
  if (!offsetEntry || !lengthEntry) {
    return null;
  }
  const offset = decodeTiffIntegers(offsetEntry, graph.byteOrder);
  const length = decodeTiffIntegers(lengthEntry, graph.byteOrder);
  if (
    !offset.ok ||
    !length.ok ||
    offset.value.length !== 1 ||
    length.value.length !== 1
  ) {
    return null;
  }
  const start = offset.value[0]!;
  const count = length.value[0]!;
  if (
    start < 0 ||
    count <= 0 ||
    start + count > graph.bytes.byteLength ||
    !Number.isSafeInteger(start + count)
  ) {
    return null;
  }
  return {start, end: start + count};
}

function parseMpfRecords(
  entry: TiffEntry,
  graph: TiffGraph
): Array<JpegMpfRecordEdit> | null {
  const decoded = decodeTiffEntryValue(entry, graph.byteOrder);
  if (!decoded.ok) {
    return null;
  }
  let bytes: Uint8Array;
  if (decoded.value.kind === 'bytes') {
    bytes = decoded.value.bytes;
  } else if (decoded.value.kind === 'integers') {
    bytes = Uint8Array.from(decoded.value.values);
  } else {
    return null;
  }
  if (bytes.byteLength % 16 !== 0) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const little = graph.byteOrder === 'little';
  const records: Array<JpegMpfRecordEdit> = [];
  for (let index = 0; index < bytes.byteLength / 16; index += 1) {
    const offset = index * 16;
    const attribute = view.getUint32(offset, little);
    records.push({
      index,
      typeCode: attribute & 0x00_ff_ff_ff,
      format: (attribute >>> 24) & 0x07,
      length: view.getUint32(offset + 4, little),
      start: view.getUint32(offset + 8, little),
      absoluteStart: -1,
      absoluteEnd: -1,
    });
  }
  return records;
}

export function collectJpegEditStructure(
  bytes: Uint8Array,
  scopePrefix: string,
  limits: Limits
): Result<JpegUnitStructure> {
  const parsed = parseJpeg(bytes, limits);
  if (!parsed.ok) {
    return parsed;
  }
  const jpeg = parsed.value;
  const exifCarriers: Array<JpegExifCarrierEdit> = [];
  const xmpCarriers: Array<JpegXmpCarrierEdit> = [];
  const photoshops: Array<JpegPhotoshopCarrierEdit> = [];
  const iptcCarriers: Array<JpegIptcCarrierEdit> = [];
  const comCarriers: Array<JpegComCarrierEdit> = [];
  const mpfCarriers: Array<JpegMpfCarrierEdit> = [];
  const previewSlots: Array<JpegPreviewSlotEdit> = [];
  let exifOrdinal = 0;
  let xmpOrdinal = 0;
  let jfxxOrdinal = 0;
  let photoshopOrdinal = 0;
  let comOrdinal = 0;
  let mpfOrdinal = 0;
  let carrierOrdinal = 0;
  let hasMpf = false;
  const extendedGroups = new Map<
    string,
    {
      chunks: Array<{
        guid: string;
        totalLength: number;
        offset: number;
        data: Uint8Array;
      }>;
      markerIndexes: Array<number>;
    }
  >();

  const addExifCarrier = (
    scope: string,
    markerIndex: number,
    payloadStart: number,
    tiffBytes: Uint8Array,
    rootApp1: boolean,
    photoshop?: JpegExifCarrierEdit['photoshop']
  ): JpegExifCarrierEdit => {
    carrierOrdinal += 1;
    const parsedTiff = parseTiff(tiffBytes, limits);
    const carrier: JpegExifCarrierEdit = parsedTiff.ok
      ? {
          ordinal: carrierOrdinal,
          scope,
          markerIndex,
          payloadStart,
          tiffBytes,
          graph: parsedTiff.value,
          rootApp1,
          ...(photoshop === undefined ? null : {photoshop}),
        }
      : {
          ordinal: carrierOrdinal,
          scope,
          markerIndex,
          payloadStart,
          tiffBytes,
          error: parsedTiff.error,
          rootApp1,
          ...(photoshop === undefined ? null : {photoshop}),
        };
    exifCarriers.push(carrier);
    return carrier;
  };

  const addThumbnailSlot = (
    id: string,
    graph: TiffGraph,
    tiffBytes: Uint8Array,
    carrierScope: string,
    kind: 'exif-ifd1' | 'photoshop-exif-ifd1'
  ): void => {
    const range = thumbnailRange(graph);
    if (!range) {
      return;
    }
    previewSlots.push({
      id,
      kind,
      bytes: tiffBytes.slice(range.start, range.end),
      exifThumbnail: {
        carrierScope,
        oldStart: range.start,
        oldEnd: range.end,
      },
    });
  };

  for (
    let markerIndex = 0;
    markerIndex < jpeg.markers.length;
    markerIndex += 1
  ) {
    const marker = jpeg.markers[markerIndex]!;
    if (!marker.hasLength) {
      continue;
    }
    const payload = marker.payload;
    if (marker.marker === JPEG_MARKER_APP0) {
      if (startsWithBytes(payload, JFXX_HEADER)) {
        jfxxOrdinal += 1;
        const scope = `${scopePrefix}jpeg:app0:jfxx:${jfxxOrdinal}`;
        if (payload.byteLength >= 6) {
          const extension = payload[5]!;
          const data = payload.subarray(6);
          if (extension === 0x10 && data.byteLength > 0) {
            previewSlots.push({
              id: `${scope}/preview`,
              kind: 'jfxx',
              bytes: data.slice(),
              jfxx: {markerIndex, extension},
            });
          }
        }
      }
      continue;
    }
    if (marker.marker === JPEG_MARKER_APP1) {
      if (startsWithBytes(payload, 'Exif\u0000\u0000')) {
        exifOrdinal += 1;
        const scope = `${scopePrefix}jpeg:app1:exif:${exifOrdinal}`;
        const tiffBytes = payload.subarray(6);
        const carrier = addExifCarrier(
          scope,
          markerIndex,
          marker.payloadStart,
          tiffBytes,
          true
        );
        if (carrier.graph) {
          addThumbnailSlot(
            `${scope}/preview/ifd1`,
            carrier.graph,
            tiffBytes,
            scope,
            'exif-ifd1'
          );
        }
      } else if (startsWithBytes(payload, XMP_STANDARD_HEADER)) {
        xmpOrdinal += 1;
        const scope = `${scopePrefix}jpeg:app1:xmp:${xmpOrdinal}`;
        xmpCarriers.push({
          scope,
          kind: 'standard',
          markerIndex,
          packetBytes: payload.subarray(XMP_STANDARD_HEADER.length).slice(),
        });
      } else if (startsWithBytes(payload, XMP_EXTENDED_HEADER)) {
        const chunk = parseExtendedXmpPayload(payload);
        if (chunk.ok) {
          const existing = extendedGroups.get(chunk.value.guid);
          if (existing) {
            existing.chunks.push(chunk.value);
            existing.markerIndexes.push(markerIndex);
          } else {
            extendedGroups.set(chunk.value.guid, {
              chunks: [chunk.value],
              markerIndexes: [markerIndex],
            });
          }
        }
      }
      continue;
    }
    if (marker.marker === JPEG_MARKER_APP2) {
      if (startsWithBytes(payload, 'ICC_PROFILE\u0000')) {
        continue;
      }
      if (startsWithBytes(payload, MPF_HEADER)) {
        hasMpf = true;
        mpfOrdinal += 1;
        const scope = `${scopePrefix}jpeg:app2:mpf:${mpfOrdinal}`;
        const tiffBytes = payload.subarray(MPF_HEADER.length);
        const graph = parseTiff(tiffBytes, limits);
        if (!graph.ok) {
          continue;
        }
        const primaryIfd = graph.value.ifds[0];
        const entry = primaryIfd?.entries.find((item) => item.tag === 0xb0_02);
        if (!entry) {
          continue;
        }
        const records = parseMpfRecords(entry, graph.value);
        if (!records) {
          continue;
        }
        const mpEndianStart = marker.payloadStart + MPF_HEADER.length;
        for (const record of records) {
          if (record.index === 0) {
            continue;
          }
          if (
            record.length === 0 ||
            record.start === 0 ||
            record.start + record.length > bytes.byteLength ||
            !Number.isSafeInteger(record.start + record.length)
          ) {
            continue;
          }
          record.absoluteStart = mpEndianStart + record.start;
          record.absoluteEnd = record.absoluteStart + record.length;
          if (
            record.absoluteStart < 0 ||
            record.absoluteEnd > bytes.byteLength
          ) {
            continue;
          }
          const isPreview = (record.typeCode & 0x0f_00_00) === 0x01_00_00;
          if (!isPreview || record.format !== 0) {
            continue;
          }
          const imageBytes = bytes.slice(
            record.absoluteStart,
            record.absoluteEnd
          );
          if (
            imageBytes.byteLength < 2 ||
            imageBytes[0] !== 0xff ||
            imageBytes[1] !== 0xd8
          ) {
            continue;
          }
          previewSlots.push({
            id: `${scope}/preview/${record.index}`,
            kind: 'mpf-preview',
            bytes: imageBytes,
            mpfPreview: {
              mpfScope: scope,
              recordIndex: record.index,
              absoluteStart: record.absoluteStart,
              absoluteEnd: record.absoluteEnd,
            },
          });
        }
        mpfCarriers.push({
          scope,
          markerIndex,
          payloadStart: marker.payloadStart,
          tiffBytes,
          graph: graph.value,
          entry,
          records,
        });
      }
      continue;
    }
    if (marker.marker === JPEG_MARKER_APP13) {
      if (!startsWithBytes(payload, PHOTOSHOP_APP13_HEADER)) {
        continue;
      }
      photoshopOrdinal += 1;
      const scope = `${scopePrefix}jpeg:app13:photoshop:${photoshopOrdinal}`;
      const headerLength = PHOTOSHOP_APP13_HEADER.length;
      const bodyBytes = payload.subarray(headerLength).slice();
      const parsedIrb = parsePhotoshopIrb(bodyBytes, limits);
      if (!parsedIrb.ok) {
        continue;
      }
      const resources: Array<JpegPhotoshopResourceEdit> = parsedIrb.value.map(
        (resource, index) => {
          const end =
            parsedIrb.value[index + 1]?.offset ?? bodyBytes.byteLength;
          return {
            id: resource.id,
            name: resource.name,
            data: resource.data,
            offset: resource.offset,
            end,
            rawSpan: bodyBytes.subarray(resource.offset, end).slice(),
          };
        }
      );
      const carrier: JpegPhotoshopCarrierEdit = {
        scope,
        markerIndex,
        header: payload.subarray(0, headerLength).slice(),
        bodyBytes,
        resources,
      };
      resources.forEach((resource, resourceIndex) => {
        if (resource.id === IPTC_IIM_RESOURCE_ID) {
          const parsedIptc = parseIptcIim(resource.data, limits);
          if (parsedIptc.ok) {
            iptcCarriers.push({
              scope: `${scope}/iptc/${resourceIndex}`,
              photoshopScope: scope,
              markerIndex,
              resourceIndex,
              resourceName: resource.name,
              datasets: parsedIptc.value,
              resourceData: resource.data.slice(),
            });
          }
        } else if (resource.id === PHOTOSHOP_EXIF_RESOURCE) {
          const exifScope = `${scope}/exif/${resourceIndex}`;
          const parsedExif = parseTiff(resource.data, limits);
          const exifCarrier = addExifCarrier(
            exifScope,
            markerIndex,
            0,
            resource.data,
            false,
            {
              scope,
              markerIndex,
              resourceIndex,
              resourceName: resource.name,
            }
          );
          if (parsedExif.ok && exifCarrier.graph) {
            addThumbnailSlot(
              `${scope}/preview/${resourceIndex}/exif-ifd1`,
              exifCarrier.graph,
              resource.data,
              exifScope,
              'photoshop-exif-ifd1'
            );
          }
        } else if (resource.id === PHOTOSHOP_XMP_RESOURCE) {
          xmpCarriers.push({
            scope: `${scope}/xmp/${resourceIndex}`,
            kind: 'photoshop-resource',
            photoshop: {
              scope,
              markerIndex,
              resourceIndex,
              resourceName: resource.name,
            },
            packetBytes: resource.data.slice(),
          });
        } else if (resource.id === PHOTOSHOP_THUMBNAIL_RESOURCE_ID) {
          if (resource.data.byteLength >= 28) {
            const view = new DataView(
              resource.data.buffer,
              resource.data.byteOffset,
              resource.data.byteLength
            );
            const format = view.getUint32(0, false);
            const width = view.getUint32(4, false);
            const height = view.getUint32(8, false);
            const imageBytes = resource.data.subarray(28);
            if (
              format === 1 &&
              width > 0 &&
              height > 0 &&
              imageBytes.byteLength >= 2 &&
              imageBytes[0] === 0xff &&
              imageBytes[1] === 0xd8
            ) {
              previewSlots.push({
                id: `${scope}/preview/${resourceIndex}/0x040c`,
                kind: 'photoshop-thumbnail',
                bytes: imageBytes.slice(),
                photoshopThumbnail: {
                  photoshopScope: scope,
                  resourceIndex,
                },
              });
            }
          }
        } else if (resource.id === 0x04_25) {
          carrier.digestResourceIndex = resourceIndex;
        }
      });
      photoshops.push(carrier);
      continue;
    }
    if (marker.marker === JPEG_MARKER_COM) {
      comOrdinal += 1;
      comCarriers.push({
        scope: `${scopePrefix}jpeg:com:${comOrdinal}`,
        markerIndex,
        payload: payload.slice(),
      });
    }
  }

  let extendedOrdinal = 0;
  for (const [guid, group] of extendedGroups) {
    extendedOrdinal += 1;
    const reassembled = reassembleExtendedXmp(group.chunks, limits);
    if (!reassembled.ok) {
      continue;
    }
    const standards = xmpCarriers.filter(
      (carrier) => carrier.kind === 'standard'
    );
    const referenced = standards.find(
      (carrier) =>
        extendedXmpReference(carrier.packetBytes, limits) === guid.toLowerCase()
    );
    const standardScope =
      referenced?.scope ??
      (standards.length === 1 ? standards[0]!.scope : undefined);
    xmpCarriers.push({
      scope: `${scopePrefix}jpeg:app1:xmp-extended:${extendedOrdinal}`,
      kind: 'extended',
      chunkMarkerIndexes: group.markerIndexes,
      ...(standardScope === undefined ? null : {standardScope}),
      packetBytes: reassembled.value,
    });
  }

  return ok({
    scopePrefix,
    bytes,
    jpeg,
    exifCarriers,
    xmpCarriers,
    photoshops,
    iptcCarriers,
    comCarriers,
    mpfCarriers,
    previewSlots,
    hasMpf,
  });
}
