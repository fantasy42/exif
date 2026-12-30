import type {TiffGraph} from '../../../codecs/exif-tiff/index.ts';
import type {Limits, Result} from '../../../core/contracts/model.ts';

import {buildTiff} from '../../../codecs/exif-tiff/index.ts';
import {errorResult, ok} from '../../../core/contracts/result.ts';

export interface CleanExifResult {
  tiffBytes: Uint8Array | null;
  keptOrientation: boolean;
}

export function cleanExifGraph(
  graph: TiffGraph,
  limits: Limits
): Result<CleanExifResult> {
  const ifd0 = graph.ifds.find((ifd) => ifd.role === 'ifd0');
  if (!ifd0) {
    return ok({tiffBytes: null, keptOrientation: false});
  }
  const orientationEntries = ifd0.entries.filter(
    (entry) => entry.tag === 0x01_12
  );
  if (orientationEntries.length === 0) {
    return ok({tiffBytes: null, keptOrientation: false});
  }
  if (orientationEntries.length > 1) {
    return errorResult(
      'EXIF_ORIENTATION_AMBIGUOUS',
      'EXIF IFD0 carries more than one orientation entry.'
    );
  }
  const orientation = orientationEntries[0]!;
  if (
    !orientation.typeKnown ||
    orientation.valueBytes === null ||
    orientation.valueBytes.byteLength === 0
  ) {
    return ok({tiffBytes: null, keptOrientation: false});
  }
  const built = buildTiff(
    {
      entries: [
        {
          tag: 0x01_12,
          type: orientation.type,
          valueBytes: orientation.valueBytes.slice(),
        },
      ],
    },
    {byteOrder: graph.byteOrder, limits}
  );
  if (!built.ok) {
    return built;
  }
  return ok({tiffBytes: built.value, keptOrientation: true});
}
