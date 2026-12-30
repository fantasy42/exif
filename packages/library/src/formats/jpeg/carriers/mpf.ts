import type {
  TiffByteOrder,
  TiffEntry,
} from '../../../codecs/exif-tiff/index.ts';
import type {
  Diagnostic,
  Entry,
  RawValue,
} from '../../../core/contracts/model.ts';
import type {JpegCarrierContext, JpegPreviewResource} from './context.ts';

import {
  decodeTiffEntryValue,
  decodeTiffIntegers,
  parseTiff,
} from '../../../codecs/exif-tiff/index.ts';
import {error, warning} from '../../../core/contracts/diagnostics.ts';
import {startsWithBytes} from '../../../core/primitives/bytes.ts';
import {entryWarning} from '../../../image/inspection/index.ts';
import {InspectionLimitSignal} from '../../../image/inspection/index.ts';

export const MPF_HEADER = 'MPF\u0000';

const MPF_TYPE_LABELS: Readonly<Record<number, string>> = {
  0x00_00_00: 'Undefined',
  0x01_00_01: 'Large Thumbnail (VGA equivalent)',
  0x01_00_02: 'Large Thumbnail (full HD equivalent)',
  0x01_00_03: 'Large Thumbnail (4K equivalent)',
  0x01_00_04: 'Large Thumbnail (8K equivalent)',
  0x01_00_05: 'Large Thumbnail (16K equivalent)',
  0x02_00_01: 'Multi-frame Panorama',
  0x02_00_02: 'Multi-frame Disparity',
  0x02_00_03: 'Multi-angle',
  0x03_00_00: 'Baseline MP Primary Image',
  0x04_00_00: 'Original Preservation Image',
  0x05_00_00: 'Gain Map Image',
};

interface MpfImageRecord {
  index: number;
  attribute: number;
  typeCode: number;
  format: number;
  flags: number;
  length: number;
  start: number;
  dependent1: number;
  dependent2: number;
  recordBytes: Uint8Array;
}

function parseMpfEntryRecords(
  entry: TiffEntry,
  byteOrder: TiffByteOrder
): {records: Array<MpfImageRecord>; error?: Diagnostic} {
  const decoded = decodeTiffEntryValue(entry, byteOrder);
  if (!decoded.ok) {
    return {records: [], error: decoded.error};
  }
  let bytes: Uint8Array;
  if (decoded.value.kind === 'bytes') {
    bytes = decoded.value.bytes;
  } else if (decoded.value.kind === 'integers') {
    bytes = Uint8Array.from(decoded.value.values);
  } else {
    return {
      records: [],
      error: error(
        'MPF_INVALID',
        'MPF MPEntry is not a byte or integer field.'
      ),
    };
  }
  if (bytes.byteLength % 16 !== 0) {
    return {
      records: [],
      error: error(
        'MPF_INVALID',
        'MPF MPEntry length is not a multiple of 16.'
      ),
    };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const little = byteOrder === 'little';
  const records: Array<MpfImageRecord> = [];
  for (let index = 0; index < bytes.byteLength / 16; index += 1) {
    const offset = index * 16;
    const attribute = view.getUint32(offset, little);
    records.push({
      index,
      attribute,
      typeCode: attribute & 0x00_ff_ff_ff,
      format: (attribute >>> 24) & 0x07,
      flags: (attribute >>> 27) & 0x1f,
      length: view.getUint32(offset + 4, little),
      start: view.getUint32(offset + 8, little),
      dependent1: view.getUint16(offset + 12, little),
      dependent2: view.getUint16(offset + 14, little),
      recordBytes: bytes.slice(offset, offset + 16),
    });
  }
  return {records};
}

export interface ProcessMpfOptions {
  payloadFileOffset: number;
}

export function processMpf(
  context: JpegCarrierContext,
  payload: Uint8Array,
  scope: string,
  options: ProcessMpfOptions
): void {
  const {draft, subject, limits, fileBytes} = context;
  if (!startsWithBytes(payload, MPF_HEADER)) {
    return;
  }
  const tiffBytes = payload.subarray(MPF_HEADER.length);
  const parsed = parseTiff(tiffBytes, limits);
  if (!parsed.ok) {
    if (parsed.error.code === 'LIMIT_EXCEEDED') {
      throw new InspectionLimitSignal(parsed.error);
    }
    draft.addEntry({
      subject,
      scope,
      family: 'container',
      key: 'container:MPF',
      raw: {
        type: 'jpeg.mpf',
        data: null,
        bytes: payload.slice(),
      },
      role: 'structure',
      editable: false,
      deletable: false,
      value: null,
      valueState: 'invalid',
      diagnostics: [entryWarning(parsed.error, subject, scope)],
    });
    return;
  }
  const graph = parsed.value;
  for (const diagnostic of graph.diagnostics) {
    draft.addDiagnostic({...diagnostic, subject, scope});
  }
  interface EntryGroup {
    ifdIndex: number;
    records: Array<MpfImageRecord>;
    entries: Array<Entry>;
  }
  const entryGroups: Array<EntryGroup> = [];
  for (const [ifdIndex, ifd] of graph.ifds.entries()) {
    const ifdPart = `ifd:${ifdIndex}`;
    for (const entry of ifd.entries) {
      if (entry.tag === 0xb0_02) {
        const entryPart = `${ifdPart}:index:${entry.index}`;
        const parsedRecords = parseMpfEntryRecords(entry, graph.byteOrder);
        if (parsedRecords.error) {
          draft.addEntry({
            subject,
            scope,
            family: 'container',
            key: 'container:MPF/MPEntry',
            part: entryPart,
            raw: {
              type: 'jpeg.mpf.entry',
              data: null,
              bytes: entry.valueBytes?.slice() ?? new Uint8Array(),
            },
            role: 'structure',
            editable: false,
            deletable: false,
            value: null,
            valueState: 'invalid',
            diagnostics: [entryWarning(parsedRecords.error, subject, scope)],
          });
          continue;
        }
        const entries: Array<Entry> = [];
        for (const record of parsedRecords.records) {
          const recordEntry = draft.addEntry({
            subject,
            scope,
            family: 'container',
            key: 'container:MPF/MPEntry',
            part: `${entryPart}:record:${record.index}`,
            raw: {
              type: 'jpeg.mpf.entry',
              data: {
                flags: record.flags,
                format: record.format,
                type: record.typeCode,
                typeLabel: MPF_TYPE_LABELS[record.typeCode],
                length: record.length,
                start: record.start,
                dependent1: record.dependent1,
                dependent2: record.dependent2,
              },
              bytes: record.recordBytes,
            },
            role: 'structure',
            editable: false,
            deletable: false,
          });
          entries.push(recordEntry);
        }
        entryGroups.push({
          ifdIndex,
          records: parsedRecords.records,
          entries,
        });
        continue;
      }
      const decoded = decodeTiffEntryValue(entry, graph.byteOrder);
      const bytes = entry.valueBytes?.slice();
      let rawValue: RawValue;
      if (decoded.ok) {
        const data =
          decoded.value.kind === 'ascii'
            ? decoded.value.text
            : decoded.value.kind === 'integers'
              ? [...decoded.value.values]
              : decoded.value.kind === 'rationals'
                ? decoded.value.values.map((value) => ({...value}))
                : decoded.value.kind === 'floats'
                  ? [...decoded.value.values]
                  : decoded.value.bytes.slice();
        rawValue = {
          type: 'jpeg.mpf.tag',
          data,
          ...(bytes === undefined ? null : {bytes}),
          ...(decoded.value.kind === 'ascii'
            ? {text: decoded.value.text}
            : null),
        };
      } else {
        rawValue = {
          type: 'jpeg.mpf.tag',
          data: {tag: entry.tag, type: entry.type, count: entry.count},
          ...(bytes === undefined ? null : {bytes}),
        };
      }
      draft.addEntry({
        subject,
        scope,
        family: 'container',
        key: `container:MPF/0x${entry.tag.toString(16).toUpperCase().padStart(4, '0')}`,
        part: `${ifdPart}:index:${entry.index}`,
        raw: rawValue,
        role: 'structure',
        editable: false,
        deletable: false,
        ...(decoded.ok ? null : {value: null, valueState: 'invalid' as const}),
        diagnostics: decoded.ok
          ? []
          : [entryWarning(decoded.error, subject, scope)],
      });
    }
  }
  const primaryGroup = entryGroups.find((group) => group.ifdIndex === 0);
  const entryRecords = primaryGroup?.records ?? [];
  const recordEntries = primaryGroup?.entries ?? [];
  const mpEndianStart = options.payloadFileOffset + MPF_HEADER.length;
  for (const record of entryRecords) {
    if (record.index === 0) {
      continue;
    }
    if (
      record.length === 0 ||
      record.start === 0 ||
      record.start + record.length > fileBytes.byteLength ||
      !Number.isSafeInteger(record.start + record.length)
    ) {
      recordEntries[record.index]?.diagnostics.push(
        warning(
          'MPF_IMAGE_INVALID',
          `MPF image ${record.index + 1} has an empty or out-of-bounds range.`,
          {subject, scope}
        )
      );
      continue;
    }
    const absoluteStart = mpEndianStart + record.start;
    if (
      absoluteStart < 0 ||
      absoluteStart + record.length > fileBytes.byteLength
    ) {
      recordEntries[record.index]?.diagnostics.push(
        warning(
          'MPF_IMAGE_INVALID',
          `MPF image ${record.index + 1} offset is outside the file.`,
          {subject, scope}
        )
      );
      continue;
    }
    const imageBytes = fileBytes.slice(
      absoluteStart,
      absoluteStart + record.length
    );
    context.referencedRanges.push({
      start: absoluteStart,
      end: absoluteStart + record.length,
    });
    const typeLabel =
      MPF_TYPE_LABELS[record.typeCode] ??
      `Unknown (0x${record.typeCode.toString(16)})`;
    const isPreview = (record.typeCode & 0x0f_00_00) === 0x01_00_00;
    const mediaType = record.format === 0 ? 'image/jpeg' : undefined;
    if (isPreview) {
      const resource: JpegPreviewResource = {
        id: `${scope}/preview/${record.index}`,
        label: `MPF image ${record.index + 1} (${typeLabel})`,
        ...(mediaType === undefined ? null : {mediaType}),
        bytes: imageBytes,
      };
      if (record.format === 0) {
        context.inspectPreviewJpeg(resource);
      } else {
        draft.addResource({
          id: resource.id,
          kind: 'preview',
          subject,
          label: resource.label,
          byteLength: imageBytes.byteLength,
          preview: imageBytes,
        });
      }
    } else {
      const resource: JpegPreviewResource = {
        id: `${scope}/mpf-image/${record.index}`,
        label: `MPF image ${record.index + 1} (${typeLabel})`,
        ...(mediaType === undefined ? null : {mediaType}),
        bytes: imageBytes,
      };
      if (record.format === 0) {
        context.inspectEmbeddedJpeg(resource);
      } else {
        draft.addEntry({
          subject,
          scope,
          family: 'container',
          key: 'container:MPF/image',
          part: `index:${record.index}`,
          raw: {
            type: 'jpeg.mpf.image',
            data: {
              format: record.format,
              type: record.typeCode,
              typeLabel,
              length: record.length,
            },
            bytes: imageBytes,
          },
          role: 'structure',
          editable: false,
          deletable: false,
        });
      }
    }
  }
  if (entryRecords.length > 0) {
    const countEntry = graph.ifds
      .flatMap((ifd) => ifd.entries)
      .find((entry) => entry.tag === 0xb0_01);
    if (countEntry) {
      const count = decodeTiffIntegers(countEntry, graph.byteOrder);
      if (count.ok && count.value[0] !== entryRecords.length) {
        draft.addDiagnostic(
          warning(
            'MPF_COUNT_MISMATCH',
            `MPF NumberOfImages is ${String(count.value[0])} but MPEntry has ${entryRecords.length} records.`,
            {subject, scope}
          )
        );
      }
    }
  }
}
