import type {ImageInspectionDraft} from '../../../image/inspection/index.ts';
import type {JpegFile} from '../container/types.ts';

import {warning} from '../../../core/contracts/diagnostics.ts';

interface ByteRange {
  start: number;
  end: number;
}

function uncoveredRanges(
  start: number,
  end: number,
  referenced: ReadonlyArray<ByteRange>
): Array<ByteRange> {
  const ranges = referenced
    .flatMap((range) => {
      const clipped = {
        start: Math.max(start, range.start),
        end: Math.min(end, range.end),
      };
      return clipped.end > clipped.start ? [clipped] : [];
    })
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const gaps: Array<ByteRange> = [];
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

export function inspectJpegTrailingData(
  jpeg: JpegFile,
  input: Uint8Array,
  subjectId: string,
  scopePrefix: string,
  draft: ImageInspectionDraft,
  referencedRanges: ReadonlyArray<ByteRange>
): void {
  if (jpeg.trailingStart >= input.byteLength) {
    return;
  }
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
        warning(
          'JPEG_TRAILING_DATA',
          `JPEG has ${gap.end - gap.start} bytes of unexplained trailing data after EOI.`,
          {subject: subjectId, scope}
        ),
      ],
    });
  });
}
