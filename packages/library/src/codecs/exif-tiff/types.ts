import type {Diagnostic} from '../../core/contracts/model.ts';

export type TiffByteOrder = 'little' | 'big';
export type TiffIfdRole =
  | 'ifd0'
  | 'next'
  | 'exif'
  | 'gps'
  | 'interop'
  | 'subifd';

export const TIFF_TYPE_SIZES: Readonly<Record<number, number>> = {
  1: 1, // BYTE
  2: 1, // ASCII
  3: 2, // SHORT
  4: 4, // LONG
  5: 8, // RATIONAL
  6: 1, // SBYTE
  7: 1, // UNDEFINED
  8: 2, // SSHORT
  9: 4, // SLONG
  10: 8, // SRATIONAL
  11: 4, // FLOAT
  12: 8, // DOUBLE
  13: 4, // IFD
};

export const TIFF_POINTER_TAGS = new Set([
  0x87_69, // ExifIFD
  0x88_25, // GPS IFD
  0xa0_05, // Interoperability IFD
  330, // SubIFDs
]);

export const TIFF_STRUCTURAL_TAGS = new Set([
  ...TIFF_POINTER_TAGS,
  0x02_01, // JPEGInterchangeFormat
  0x02_02, // JPEGInterchangeFormatLength
  273, // StripOffsets
  279, // StripByteCounts
  324, // TileOffsets
  325, // TileByteCounts
]);

export const TIFF_ROLE_BY_POINTER = new Map<number, TiffIfdRole>([
  [0x87_69, 'exif'],
  [0x88_25, 'gps'],
  [0xa0_05, 'interop'],
  [330, 'subifd'],
]);

export interface TiffEntry {
  tag: number;
  type: number;
  count: number;
  directoryOffset: number;
  index: number;
  typeKnown: boolean;
  inline: boolean;
  /** Null only when the field type is unknown. */
  valueOffset: number | null;
  /** Exact stored value bytes, null when the field type is unknown. */
  valueBytes: Uint8Array | null;
  valueByteLength: number | null;
}

export interface TiffIfd {
  offset: number;
  role: TiffIfdRole;
  chainIndex: number;
  depth: number;
  parentOffset?: number;
  nextOffset: number;
  directoryLength: number;
  entries: Array<TiffEntry>;
}

export interface TiffGraph {
  bytes: Uint8Array;
  byteOrder: TiffByteOrder;
  firstIfdOffset: number;
  ifds: Array<TiffIfd>;
  byOffset: ReadonlyMap<number, TiffIfd>;
  sharedOffsets: ReadonlySet<number>;
  diagnostics: Array<Diagnostic>;
}

export function addAlignmentPadding(value: number): number {
  return value % 2 === 0 ? value : value + 1;
}
