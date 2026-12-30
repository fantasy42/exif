export type {
  TiffAltitudeBytes,
  TiffCoordinateBytes,
  TiffDateBytes,
  TiffDateCompanions,
  TiffMeasureParse,
  TiffResolutionBytes,
} from './companions.ts';
export type {TiffBuildChild, TiffBuildEntry, TiffBuildIfd} from './build.ts';
export type {
  TiffEdit,
  TiffEditOptions,
  TiffIfdAddition,
  TiffIfdAdditionEntry,
  TiffIfdRemoval,
} from './edit.ts';
export type {
  TiffByteOrder,
  TiffEntry,
  TiffGraph,
  TiffIfd,
  TiffIfdRole,
} from './types.ts';
export type {TiffDecodedValue} from './values.ts';

export {
  decodeTiffCoordinate,
  decodeTiffExifDateTime,
  decodeTiffGpsAltitude,
  decodeTiffGpsDate,
  decodeTiffGpsTime,
  decodeTiffResolution,
  encodeTiffCoordinate,
  encodeTiffExifDateTime,
  encodeTiffGpsAltitude,
  encodeTiffGpsDate,
  encodeTiffGpsTime,
  encodeTiffResolution,
} from './companions.ts';
export {buildTiff} from './build.ts';
export {editTiffEntries, editTiffGraph} from './edit.ts';
export {parseTiff} from './parse.ts';
export {
  TIFF_POINTER_TAGS,
  TIFF_ROLE_BY_POINTER,
  TIFF_STRUCTURAL_TAGS,
  TIFF_TYPE_SIZES,
} from './types.ts';
export {
  decodeTiffEntryValue,
  decodeTiffIntegers,
  encodeTiffAscii,
  encodeTiffNumbers,
  encodeTiffRationals,
  encodeTiffUndefined,
} from './values.ts';
