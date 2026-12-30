import type {Diagnostic, Entry} from '../../../core/contracts/model.ts';
import type {JpegCarrierContext} from './context.ts';

import {parseTiff} from '../../../codecs/exif-tiff/index.ts';
import {
  IPTC_IIM_RESOURCE_ID,
  PHOTOSHOP_THUMBNAIL_RESOURCE_ID,
  parseIptcIim,
  parsePhotoshopIrb,
} from '../../../codecs/iptc/index.ts';
import {error, warning} from '../../../core/contracts/diagnostics.ts';
import {startsWithBytes} from '../../../core/primitives/bytes.ts';
import {findExifThumbnail, readExifCarrier} from '../../../image/exif/index.ts';
import {entryWarning} from '../../../image/inspection/index.ts';
import {InspectionLimitSignal} from '../../../image/inspection/index.ts';
import {readIptcCarrier} from '../../../image/iptc/index.ts';
import {processXmpPacket} from './xmp.ts';

export const PHOTOSHOP_APP13_HEADER = 'Photoshop 3.0\u0000';
export const PHOTOSHOP_EXIF_RESOURCE = 0x04_22;
export const PHOTOSHOP_XMP_RESOURCE = 0x04_24;
export const PHOTOSHOP_IPTCDIGEST_RESOURCE = 0x04_25;

function parsePhotoshopThumbnail(data: Uint8Array): {
  imageBytes?: Uint8Array;
  format?: number;
  diagnostics: Array<Diagnostic>;
} {
  if (data.byteLength < 28) {
    return {
      diagnostics: [
        error(
          'PHOTOSHOP_THUMBNAIL_INVALID',
          'Photoshop thumbnail header is truncated.'
        ),
      ],
    };
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const format = view.getUint32(0, false);
  const width = view.getUint32(4, false);
  const height = view.getUint32(8, false);
  if (width === 0 || height === 0) {
    return {
      format,
      diagnostics: [
        warning(
          'PHOTOSHOP_THUMBNAIL_INVALID',
          'Photoshop thumbnail dimensions are zero.',
          {}
        ),
      ],
    };
  }
  const imageBytes = data.slice(28);
  if (imageBytes.byteLength === 0) {
    return {
      format,
      diagnostics: [
        warning(
          'PHOTOSHOP_THUMBNAIL_INVALID',
          'Photoshop thumbnail has no image data.',
          {}
        ),
      ],
    };
  }
  return {imageBytes, format, diagnostics: []};
}

export function processPhotoshopApp13(
  context: JpegCarrierContext,
  payload: Uint8Array,
  scope: string
): void {
  const {draft, subject, limits} = context;
  if (!startsWithBytes(payload, PHOTOSHOP_APP13_HEADER)) {
    return;
  }
  const body = payload.subarray(PHOTOSHOP_APP13_HEADER.length);
  const parsed = parsePhotoshopIrb(body, limits);
  if (!parsed.ok) {
    if (parsed.error.code === 'LIMIT_EXCEEDED') {
      throw new InspectionLimitSignal(parsed.error);
    }
    draft.addEntry({
      subject,
      scope,
      family: 'other',
      key: 'other:photoshop',
      raw: {
        type: 'jpeg.photoshop',
        data: null,
        bytes: payload.slice(),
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
  parsed.value.forEach((resource, resourceIndex) => {
    const role: Entry['role'] =
      resource.id === 0x04_0f ? 'interpretation' : 'metadata';
    const entry = draft.addEntry({
      subject,
      scope,
      family: 'other',
      key: `photoshop:0x${resource.id.toString(16).padStart(4, '0')}`,
      part: `resource:${resourceIndex}`,
      raw: {
        type: 'photoshop.resource',
        data: {id: resource.id, name: resource.name},
        bytes: resource.data.slice(),
      },
      role,
      editable: false,
      deletable: false,
    });
    if (resource.id === IPTC_IIM_RESOURCE_ID) {
      const parsedIptc = parseIptcIim(resource.data, limits);
      if (!parsedIptc.ok) {
        if (parsedIptc.error.code === 'LIMIT_EXCEEDED') {
          throw new InspectionLimitSignal(parsedIptc.error);
        }
        entry.diagnostics.push(
          entryWarning(
            parsedIptc.error,
            subject,
            `${scope}/iptc/${resourceIndex}`
          )
        );
        return;
      }
      readIptcCarrier({
        draft,
        subject,
        carrierScope: `${scope}/iptc/${resourceIndex}`,
        datasets: parsedIptc.value,
      });
      return;
    }
    if (resource.id === PHOTOSHOP_THUMBNAIL_RESOURCE_ID) {
      const thumbnail = parsePhotoshopThumbnail(resource.data);
      for (const diagnostic of thumbnail.diagnostics) {
        entry.diagnostics.push(entryWarning(diagnostic, subject, scope));
      }
      if (!thumbnail.imageBytes) {
        return;
      }
      const resourceId = `${scope}/preview/${resourceIndex}/0x040c`;
      const looksLikeJpeg =
        thumbnail.imageBytes.byteLength >= 2 &&
        thumbnail.imageBytes[0] === 0xff &&
        thumbnail.imageBytes[1] === 0xd8;
      if (thumbnail.format === 1 && looksLikeJpeg) {
        context.inspectPreviewJpeg({
          id: resourceId,
          label: 'Photoshop JPEG thumbnail',
          mediaType: 'image/jpeg',
          bytes: thumbnail.imageBytes,
        });
      } else {
        draft.addResource({
          id: resourceId,
          kind: 'preview',
          subject,
          label: 'Photoshop thumbnail',
          byteLength: thumbnail.imageBytes.byteLength,
          preview: thumbnail.imageBytes,
        });
      }
      return;
    }
    if (resource.id === PHOTOSHOP_EXIF_RESOURCE) {
      const parsedExif = parseTiff(resource.data, limits);
      if (!parsedExif.ok) {
        if (parsedExif.error.code === 'LIMIT_EXCEEDED') {
          throw new InspectionLimitSignal(parsedExif.error);
        }
        entry.diagnostics.push(
          entryWarning(
            parsedExif.error,
            subject,
            `${scope}/exif/${resourceIndex}`
          )
        );
        return;
      }
      readExifCarrier({
        draft,
        subject,
        carrierScope: `${scope}/exif/${resourceIndex}`,
        graph: parsedExif.value,
      });
      const thumbnail = findExifThumbnail(
        parsedExif.value,
        resource.data,
        subject,
        `${scope}/exif/${resourceIndex}/ifd1`
      );
      for (const diagnostic of thumbnail.diagnostics) {
        entry.diagnostics.push(diagnostic);
      }
      if (thumbnail.thumbnail) {
        context.inspectPreviewJpeg({
          id: `${scope}/preview/${resourceIndex}/exif-ifd1`,
          label: 'Photoshop EXIF IFD1 thumbnail',
          mediaType: 'image/jpeg',
          bytes: thumbnail.thumbnail.bytes,
        });
      }
      return;
    }
    if (resource.id === PHOTOSHOP_XMP_RESOURCE) {
      processXmpPacket(
        context,
        resource.data,
        `${scope}/xmp/${resourceIndex}`,
        'photoshop-resource'
      );
      return;
    }
    if (resource.id === PHOTOSHOP_IPTCDIGEST_RESOURCE) {
      entry.raw = {
        ...entry.raw,
        data: {
          id: resource.id,
          name: resource.name,
          hex: Array.from(resource.data, (byte) =>
            byte.toString(16).padStart(2, '0')
          ).join(''),
        },
      };
    }
  });
}
