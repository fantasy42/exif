import type {JpegCarrierContext} from '../carriers/context.ts';

import {parseTiff} from '../../../codecs/exif-tiff/index.ts';
import {InspectionLimitSignal} from '../../../image/inspection/index.ts';
import {findExifThumbnail, readExifCarrier} from '../../../image/exif/index.ts';
import {entryWarning, findEntry} from '../../../image/inspection/index.ts';

export function processExifApp1(
  context: JpegCarrierContext,
  tiffBytes: Uint8Array,
  scope: string
): void {
  const {draft, subject, limits} = context;
  const parsed = parseTiff(tiffBytes, limits);
  if (!parsed.ok) {
    if (parsed.error.code === 'LIMIT_EXCEEDED') {
      throw new InspectionLimitSignal(parsed.error);
    }
    draft.addEntry({
      subject,
      scope,
      family: 'exif',
      key: 'exif:block',
      raw: {
        type: 'exif.tiff',
        data: null,
        bytes: tiffBytes.slice(),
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
  readExifCarrier({draft, subject, carrierScope: scope, graph: parsed.value});
  const thumbnail = findExifThumbnail(
    parsed.value,
    tiffBytes,
    subject,
    `${scope}/ifd1`
  );
  for (const diagnostic of thumbnail.diagnostics) {
    const offsetEntry = findEntry(
      draft,
      subject,
      `${scope}/ifd1`,
      'exif:IFD1/0x0201'
    );
    if (offsetEntry) {
      offsetEntry.diagnostics.push(diagnostic);
    } else {
      draft.addDiagnostic(diagnostic);
    }
  }
  if (thumbnail.thumbnail) {
    context.inspectPreviewJpeg({
      id: `${scope}/preview/ifd1`,
      label: 'EXIF IFD1 thumbnail',
      mediaType: 'image/jpeg',
      bytes: thumbnail.thumbnail.bytes,
    });
  }
}
