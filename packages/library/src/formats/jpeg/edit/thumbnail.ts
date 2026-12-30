import type {Limits, Result} from '../../../core/contracts/model.ts';

import {
  decodeTiffIntegers,
  parseTiff,
} from '../../../codecs/exif-tiff/index.ts';
import {errorResult, ok} from '../../../core/contracts/result.ts';

export interface TiffThumbnailReplacement {
  oldStart: number;
  oldEnd: number;
  newBytes: Uint8Array;
}

function rangesOverlap(
  leftStart: number,
  leftEnd: number,
  rightStart: number,
  rightEnd: number
): boolean {
  return leftStart < rightEnd && rightStart < leftEnd;
}

export function replaceTiffThumbnail(
  tiffBytes: Uint8Array,
  replacement: TiffThumbnailReplacement,
  limits: Limits
): Result<Uint8Array> {
  const parsed = parseTiff(tiffBytes, limits);
  if (!parsed.ok) {
    return parsed;
  }
  const graph = parsed.value;
  const ifd1 = graph.ifds.find(
    (ifd) => ifd.role === 'next' && ifd.chainIndex === 1
  );
  const offsetEntry = ifd1?.entries.find((entry) => entry.tag === 0x02_01);
  const lengthEntry = ifd1?.entries.find((entry) => entry.tag === 0x02_02);
  if (!ifd1 || !offsetEntry || !lengthEntry) {
    return errorResult(
      'EXIF_THUMBNAIL_INVALID',
      'EXIF thumbnail tags are missing.'
    );
  }
  const offset = decodeTiffIntegers(offsetEntry, graph.byteOrder);
  const length = decodeTiffIntegers(lengthEntry, graph.byteOrder);
  if (
    !offset.ok ||
    !length.ok ||
    offset.value.length !== 1 ||
    length.value.length !== 1
  ) {
    return errorResult(
      'EXIF_THUMBNAIL_INVALID',
      'EXIF thumbnail offset or length is not one integer.'
    );
  }
  if (
    offset.value[0] !== replacement.oldStart ||
    offset.value[0] + length.value[0]! !== replacement.oldEnd
  ) {
    return errorResult(
      'TIFF_EDIT_INVALID',
      'EXIF thumbnail tags no longer point at the inspected range.'
    );
  }
  if (
    replacement.oldStart < 0 ||
    replacement.oldEnd > tiffBytes.byteLength ||
    replacement.oldEnd <= replacement.oldStart
  ) {
    return errorResult(
      'EXIF_THUMBNAIL_INVALID',
      'EXIF thumbnail range is outside the TIFF block.'
    );
  }
  const protectedRanges: Array<{start: number; end: number}> = [];
  for (const ifd of graph.ifds) {
    protectedRanges.push({
      start: ifd.offset,
      end: ifd.offset + ifd.directoryLength,
    });
    for (const entry of ifd.entries) {
      if (
        !entry.inline &&
        entry.valueOffset !== null &&
        entry.valueByteLength !== null
      ) {
        protectedRanges.push({
          start: entry.valueOffset,
          end: entry.valueOffset + entry.valueByteLength,
        });
      }
    }
  }
  if (
    protectedRanges.some((range) =>
      rangesOverlap(
        range.start,
        range.end,
        replacement.oldStart,
        replacement.oldEnd
      )
    )
  ) {
    return errorResult(
      'TIFF_EDIT_INVALID',
      'EXIF thumbnail range overlaps other TIFF data.'
    );
  }
  if (
    offsetEntry.type !== 4 ||
    offsetEntry.count !== 1 ||
    !offsetEntry.inline ||
    lengthEntry.type !== 4 ||
    lengthEntry.count !== 1 ||
    !lengthEntry.inline
  ) {
    return errorResult(
      'EXIF_THUMBNAIL_INVALID',
      'EXIF thumbnail offset or length is not an inline LONG.'
    );
  }
  if (replacement.newBytes.byteLength > 0xff_ff_ff_ff) {
    return errorResult(
      'METADATA_TOO_LARGE',
      'EXIF thumbnail exceeds the TIFF LONG length range.'
    );
  }
  const newOffset =
    tiffBytes.byteLength % 2 === 0
      ? tiffBytes.byteLength
      : tiffBytes.byteLength + 1;
  const total = newOffset + replacement.newBytes.byteLength;
  const alignedTotal = total % 2 === 0 ? total : total + 1;
  if (alignedTotal > limits.maxOutputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `Edited TIFF would be ${alignedTotal} bytes; maxOutputBytes is ${limits.maxOutputBytes}.`
    );
  }
  if (newOffset + replacement.newBytes.byteLength > 0xff_ff_ff_ff) {
    return errorResult(
      'METADATA_TOO_LARGE',
      'EXIF thumbnail offset exceeds the TIFF LONG range.'
    );
  }
  const output = new Uint8Array(alignedTotal);
  output.set(tiffBytes);
  output.fill(0, replacement.oldStart, replacement.oldEnd);
  output.set(replacement.newBytes, newOffset);
  const view = new DataView(output.buffer);
  const little = graph.byteOrder === 'little';
  view.setUint32(
    offsetEntry.directoryOffset + 2 + offsetEntry.index * 12 + 8,
    newOffset,
    little
  );
  view.setUint32(
    lengthEntry.directoryOffset + 2 + lengthEntry.index * 12 + 8,
    replacement.newBytes.byteLength,
    little
  );
  const reparsed = parseTiff(output, limits);
  if (!reparsed.ok) {
    return errorResult(
      'TIFF_WRITE_INVALID',
      `Edited TIFF does not re-parse: ${reparsed.error.message}`
    );
  }
  const newIfd1 = reparsed.value.ifds.find(
    (ifd) => ifd.role === 'next' && ifd.chainIndex === 1
  );
  const newOffsetEntry = newIfd1?.entries.find(
    (entry) => entry.tag === 0x02_01
  );
  const newLengthEntry = newIfd1?.entries.find(
    (entry) => entry.tag === 0x02_02
  );
  if (!newOffsetEntry || !newLengthEntry) {
    return errorResult(
      'TIFF_WRITE_INVALID',
      'Edited TIFF lost its thumbnail tags.'
    );
  }
  const checkOffset = decodeTiffIntegers(
    newOffsetEntry,
    reparsed.value.byteOrder
  );
  const checkLength = decodeTiffIntegers(
    newLengthEntry,
    reparsed.value.byteOrder
  );
  if (
    !checkOffset.ok ||
    !checkLength.ok ||
    checkOffset.value[0] !== newOffset ||
    checkLength.value[0] !== replacement.newBytes.byteLength
  ) {
    return errorResult(
      'TIFF_WRITE_INVALID',
      'Edited TIFF thumbnail tags do not match the appended thumbnail.'
    );
  }
  return ok(output);
}
