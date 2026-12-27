import type {JpegCarrierContext} from './jpeg-carrier-types.ts';

import {warning} from '../core/diagnostics.ts';
import {startsWithBytes} from './jpeg-carrier-types.ts';
import {decodeComText} from './image-value-codecs.ts';

export const JFIF_HEADER = 'JFIF\u0000';
export const JFXX_HEADER = 'JFXX\u0000';
export const ADOBE_APP14_HEADER = 'Adobe';

export function processJfif(
  context: JpegCarrierContext,
  payload: Uint8Array,
  scope: string
): void {
  const {draft, subject} = context;
  if (payload.byteLength < 14) {
    draft.addEntry({
      subject,
      scope,
      family: 'container',
      key: 'container:JFIF',
      raw: {
        type: 'jpeg.jfif',
        data: null,
        bytes: payload.slice(),
      },
      role: 'structure',
      editable: false,
      deletable: false,
      value: null,
      valueState: 'invalid',
      diagnostics: [
        warning('JFIF_INVALID', 'JFIF APP0 payload is shorter than 14 bytes.', {
          subject,
          scope,
        }),
      ],
    });
    return;
  }
  const view = new DataView(
    payload.buffer,
    payload.byteOffset,
    payload.byteLength
  );
  const versionMajor = payload[5]!;
  const versionMinor = payload[6]!;
  const units = payload[7]!;
  const xDensity = view.getUint16(8, false);
  const yDensity = view.getUint16(10, false);
  const thumbnailWidth = payload[12]!;
  const thumbnailHeight = payload[13]!;
  draft.addEntry({
    subject,
    scope,
    family: 'container',
    key: 'container:JFIF/version',
    raw: {
      type: 'jpeg.jfif.version',
      data: {major: versionMajor, minor: versionMinor},
      bytes: payload.slice(5, 7),
    },
    role: 'structure',
    editable: false,
    deletable: false,
  });
  draft.addEntry({
    subject,
    scope,
    family: 'container',
    key: 'container:JFIF/resolutionUnit',
    raw: {
      type: 'jpeg.jfif.resolutionUnit',
      data: units,
      bytes: payload.slice(7, 8),
    },
    role: 'metadata',
    editable: false,
    deletable: false,
  });
  draft.addEntry({
    subject,
    scope,
    family: 'container',
    key: 'container:JFIF/xDensity',
    raw: {
      type: 'jpeg.jfif.xDensity',
      data: xDensity,
      bytes: payload.slice(8, 10),
    },
    role: 'metadata',
    editable: false,
    deletable: false,
  });
  draft.addEntry({
    subject,
    scope,
    family: 'container',
    key: 'container:JFIF/yDensity',
    raw: {
      type: 'jpeg.jfif.yDensity',
      data: yDensity,
      bytes: payload.slice(10, 12),
    },
    role: 'metadata',
    editable: false,
    deletable: false,
  });
  const thumbnailEntry = draft.addEntry({
    subject,
    scope,
    family: 'container',
    key: 'container:JFIF/thumbnail',
    raw: {
      type: 'jpeg.jfif.thumbnail',
      data: {width: thumbnailWidth, height: thumbnailHeight},
      bytes: payload.slice(12, 14),
    },
    role: 'metadata',
    editable: false,
    deletable: false,
  });
  const thumbnailLength = 3 * thumbnailWidth * thumbnailHeight;
  if (thumbnailWidth > 0 && thumbnailHeight > 0) {
    if (14 + thumbnailLength > payload.byteLength) {
      thumbnailEntry.diagnostics.push(
        warning(
          'JFIF_THUMBNAIL_INVALID',
          'JFIF thumbnail data is shorter than its declared dimensions.',
          {subject, scope}
        )
      );
    } else {
      const thumbnail = payload.slice(14, 14 + thumbnailLength);
      draft.addResource({
        id: `${scope}/preview`,
        kind: 'preview',
        subject,
        label: 'JFIF RGB thumbnail',
        byteLength: thumbnail.byteLength,
        preview: thumbnail,
      });
    }
  }
}

export function processJfxx(
  context: JpegCarrierContext,
  payload: Uint8Array,
  scope: string
): void {
  const {draft, subject} = context;
  if (payload.byteLength < 6) {
    draft.addEntry({
      subject,
      scope,
      family: 'container',
      key: 'container:JFXX',
      raw: {
        type: 'jpeg.jfxx',
        data: null,
        bytes: payload.slice(),
      },
      role: 'metadata',
      editable: false,
      deletable: false,
      value: null,
      valueState: 'invalid',
      diagnostics: [
        warning('JFXX_INVALID', 'JFXX APP0 payload is shorter than 6 bytes.', {
          subject,
          scope,
        }),
      ],
    });
    return;
  }
  const extension = payload[5]!;
  const data = payload.slice(6);
  const extensionEntry = draft.addEntry({
    subject,
    scope,
    family: 'container',
    key: 'container:JFXX/extension',
    raw: {
      type: 'jpeg.jfxx.extension',
      data: extension,
      bytes: payload.slice(0, 6),
    },
    role: 'metadata',
    editable: false,
    deletable: false,
  });
  const resourceId = `${scope}/preview`;
  const labels: Readonly<Record<number, string>> = {
    0x10: 'JFXX JPEG thumbnail',
    0x11: 'JFXX palettized thumbnail',
    0x12: 'JFXX RGB thumbnail',
    0x13: 'JFXX CMYK thumbnail',
  };
  const label = labels[extension];
  if (data.byteLength === 0) {
    extensionEntry.diagnostics.push(
      warning('JFXX_THUMBNAIL_INVALID', 'JFXX thumbnail carries no data.', {
        subject,
        scope,
      })
    );
    return;
  }
  if (extension === 0x10) {
    context.inspectPreviewJpeg({
      id: resourceId,
      label: label ?? 'JFXX JPEG thumbnail',
      mediaType: 'image/jpeg',
      bytes: data,
    });
    return;
  }
  if (label === undefined) {
    extensionEntry.diagnostics.push(
      warning(
        'JFXX_EXTENSION_UNKNOWN',
        `JFXX extension code 0x${extension.toString(16)} is not a known thumbnail format.`,
        {subject, scope}
      )
    );
  }
  draft.addResource({
    id: resourceId,
    kind: 'preview',
    subject,
    label: label ?? `JFXX thumbnail 0x${extension.toString(16)}`,
    byteLength: data.byteLength,
    preview: data,
  });
}

export function processApp14(
  context: JpegCarrierContext,
  payload: Uint8Array,
  scope: string
): void {
  const {draft, subject} = context;
  if (
    payload.byteLength >= 12 &&
    startsWithBytes(payload, ADOBE_APP14_HEADER)
  ) {
    const view = new DataView(
      payload.buffer,
      payload.byteOffset,
      payload.byteLength
    );
    draft.addEntry({
      subject,
      scope,
      family: 'container',
      key: 'container:APP14/transform',
      raw: {
        type: 'jpeg.app14',
        data: {
          version: view.getUint16(5, false),
          flags0: view.getUint16(7, false),
          flags1: view.getUint16(9, false),
          transform: payload[11]!,
        },
        bytes: payload.slice(),
      },
      role: 'structure',
      editable: false,
      deletable: false,
    });
    return;
  }
  draft.addEntry({
    subject,
    scope,
    family: 'container',
    key: 'container:APP14',
    raw: {
      type: 'jpeg.app14',
      data: null,
      bytes: payload.slice(),
    },
    role: 'structure',
    editable: false,
    deletable: false,
    value: null,
    valueState: 'invalid',
    diagnostics: [
      warning(
        'APP14_INVALID',
        'Adobe APP14 payload is truncated or missing its signature.',
        {
          subject,
          scope,
        }
      ),
    ],
  });
}

export function processUnknownApp(
  context: JpegCarrierContext,
  payload: Uint8Array,
  scope: string,
  keySuffix: string
): void {
  context.draft.addEntry({
    subject: context.subject,
    scope,
    family: 'container',
    key: `container:${keySuffix}`,
    raw: {
      type: 'jpeg.appn',
      data: null,
      bytes: payload.slice(),
    },
    role: 'metadata',
    editable: false,
    deletable: true,
  });
}

export function processCom(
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
          warning(decoded.error.code, decoded.error.message, {
            subject,
            scope,
          }),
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
