import {warning} from '../core/diagnostics.ts';
import {DEFAULT_LIMITS, checkTreeDepth} from '../core/limits.ts';
import {errorResult, ok} from '../core/result.ts';
import type {Diagnostic, Limits, Result} from '../core/model.ts';
import type {ExactRational} from '../core/values.ts';
import {decodeAscii, encodeExifAscii} from '../core/values.ts';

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

const STRUCTURAL_TAGS = new Set([
  ...TIFF_POINTER_TAGS,
  0x02_01, // JPEGInterchangeFormat
  0x02_02, // JPEGInterchangeFormatLength
  273, // StripOffsets
  279, // StripByteCounts
  324, // TileOffsets
  325, // TileByteCounts
]);

const ROLE_BY_POINTER = new Map<number, TiffIfdRole>([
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

function u16(view: DataView, offset: number, little: boolean): number {
  return view.getUint16(offset, little);
}

function u32(view: DataView, offset: number, little: boolean): number {
  return view.getUint32(offset, little);
}

function addAlignmentPadding(value: number): number {
  return value % 2 === 0 ? value : value + 1;
}

/**
 * Parses the classic TIFF 42 offset graph. Fatal graph damage is a Result
 * error; recoverable structural observations remain diagnostics so a format
 * adapter can decide whether the optional family is still useful.
 */
export function parseTiff(
  bytes: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<TiffGraph> {
  if (bytes.byteLength > limits.maxInputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `TIFF input is ${bytes.byteLength} bytes; maxInputBytes is ${limits.maxInputBytes}.`
    );
  }
  if (bytes.byteLength < 8) {
    return errorResult('TIFF_INVALID', 'TIFF header is shorter than 8 bytes.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let byteOrder: TiffByteOrder;
  if (bytes[0] === 0x49 && bytes[1] === 0x49) {
    byteOrder = 'little';
  } else if (bytes[0] === 0x4d && bytes[1] === 0x4d) {
    byteOrder = 'big';
  } else {
    return errorResult(
      'TIFF_INVALID',
      'TIFF byte-order marker must be II or MM.'
    );
  }
  const little = byteOrder === 'little';
  const magic = u16(view, 2, little);
  if (magic === 43) {
    return errorResult(
      'UNSUPPORTED_FEATURE',
      'BigTIFF is outside the supported classic TIFF variant.'
    );
  }
  if (magic !== 42) {
    return errorResult('TIFF_INVALID', `TIFF magic is ${magic}, expected 42.`);
  }
  const firstIfdOffset = u32(view, 4, little);
  if (
    firstIfdOffset < 8 ||
    firstIfdOffset % 2 !== 0 ||
    firstIfdOffset + 2 > bytes.byteLength
  ) {
    return errorResult(
      'TIFF_INVALID',
      'First IFD offset is out of bounds or misaligned.'
    );
  }

  const diagnostics: Array<Diagnostic> = [];
  const ifds: Array<TiffIfd> = [];
  const byOffset = new Map<number, TiffIfd>();
  const sharedOffsets = new Set<number>();
  const ranges: Array<{start: number; end: number; label: string}> = [];
  const queue: Array<{
    offset: number;
    role: TiffIfdRole;
    chainIndex: number;
    depth: number;
    parentOffset?: number;
  }> = [{offset: firstIfdOffset, role: 'ifd0', chainIndex: 0, depth: 0}];
  let visitedIfds = 0;

  while (queue.length > 0) {
    const pending = queue.shift()!;
    if (byOffset.has(pending.offset)) {
      sharedOffsets.add(pending.offset);
      diagnostics.push(
        warning(
          'TIFF_SHARED_IFD',
          `IFD at offset ${pending.offset} is referenced more than once; edits to it are not safe.`
        )
      );
      continue;
    }
    visitedIfds += 1;
    if (visitedIfds > limits.maxContainerEntries) {
      return errorResult(
        'LIMIT_EXCEEDED',
        `TIFF has more than maxContainerEntries (${limits.maxContainerEntries}) IFDs.`
      );
    }
    const depthCheck = checkTreeDepth(pending.depth, limits);
    if (!depthCheck.ok) {
      return depthCheck;
    }
    const offset = pending.offset;
    if (offset < 8 || offset % 2 !== 0 || offset + 2 > bytes.byteLength) {
      return errorResult(
        'TIFF_INVALID',
        `IFD offset ${offset} is out of bounds or misaligned.`
      );
    }
    const entryCount = u16(view, offset, little);
    const directoryLength = 2 + entryCount * 12 + 4;
    if (
      entryCount > limits.maxContainerEntries ||
      offset + directoryLength > bytes.byteLength
    ) {
      return errorResult(
        entryCount > limits.maxContainerEntries
          ? 'LIMIT_EXCEEDED'
          : 'TIFF_INVALID',
        `IFD at offset ${offset} has an invalid entry count or exceeds the input.`
      );
    }
    ranges.push({
      start: offset,
      end: offset + directoryLength,
      label: `IFD@${offset}`,
    });
    const ifd: TiffIfd = {
      offset,
      role: pending.role,
      chainIndex: pending.chainIndex,
      depth: pending.depth,
      ...(pending.parentOffset === undefined
        ? null
        : {parentOffset: pending.parentOffset}),
      nextOffset: 0,
      directoryLength,
      entries: [],
    };
    ifds.push(ifd);
    byOffset.set(offset, ifd);

    const childQueue: typeof queue = [];
    for (let index = 0; index < entryCount; index += 1) {
      const entryOffset = offset + 2 + index * 12;
      const tag = u16(view, entryOffset, little);
      const type = u16(view, entryOffset + 2, little);
      const count = u32(view, entryOffset + 4, little);
      const typeSize = TIFF_TYPE_SIZES[type];
      if (typeSize === undefined) {
        diagnostics.push(
          warning(
            'TIFF_TYPE_UNKNOWN',
            `Tag 0x${tag.toString(16)} has unknown TIFF field type ${type}.`,
            {scope: `IFD@${offset}`}
          )
        );
        ifd.entries.push({
          tag,
          type,
          count,
          directoryOffset: offset,
          index,
          typeKnown: false,
          inline: false,
          valueOffset: null,
          valueBytes: null,
          valueByteLength: null,
        });
        continue;
      }
      if (count > limits.maxCollectionItems) {
        return errorResult(
          'LIMIT_EXCEEDED',
          `Tag 0x${tag.toString(16)} count exceeds maxCollectionItems.`
        );
      }
      const total = count * typeSize;
      if (!Number.isSafeInteger(total)) {
        return errorResult(
          'TIFF_INVALID',
          `Tag 0x${tag.toString(16)} byte length overflows.`
        );
      }
      if (total > limits.maxSingleDecodedValueBytes) {
        return errorResult(
          'LIMIT_EXCEEDED',
          `Tag 0x${tag.toString(16)} value exceeds maxSingleDecodedValueBytes.`
        );
      }
      let valueOffset: number;
      let inline: boolean;
      if (total <= 4) {
        valueOffset = entryOffset + 8;
        inline = true;
      } else {
        valueOffset = u32(view, entryOffset + 8, little);
        inline = false;
        if (valueOffset % 2 !== 0) {
          return errorResult(
            'TIFF_INVALID',
            `Tag 0x${tag.toString(16)} value offset is misaligned.`
          );
        }
        if (
          valueOffset < 8 ||
          valueOffset + total > bytes.byteLength ||
          !Number.isSafeInteger(valueOffset + total)
        ) {
          return errorResult(
            'TIFF_INVALID',
            `Tag 0x${tag.toString(16)} value is out of bounds.`
          );
        }
        ranges.push({
          start: valueOffset,
          end: valueOffset + total,
          label: `tag 0x${tag.toString(16)}@${offset}`,
        });
      }
      const valueBytes = bytes.subarray(valueOffset, valueOffset + total);
      ifd.entries.push({
        tag,
        type,
        count,
        directoryOffset: offset,
        index,
        typeKnown: true,
        inline,
        valueOffset,
        valueBytes,
        valueByteLength: total,
      });

      const role = ROLE_BY_POINTER.get(tag);
      if (role) {
        const childOffsets = decodeOffsetValues(ifd.entries.at(-1)!, byteOrder);
        if (!childOffsets.ok) {
          diagnostics.push(
            warning(
              'TIFF_POINTER_INVALID',
              `Pointer tag 0x${tag.toString(16)} could not be decoded; child IFD is ignored.`,
              {scope: `IFD@${offset}`}
            )
          );
        } else {
          for (const childOffset of childOffsets.value) {
            if (childOffset === 0) {
              continue;
            }
            childQueue.push({
              offset: childOffset,
              role,
              chainIndex: role === 'subifd' ? index : 0,
              depth: pending.depth + 1,
              parentOffset: offset,
            });
          }
        }
      }
    }
    ifd.nextOffset = u32(view, offset + 2 + entryCount * 12, little);
    if (ifd.nextOffset !== 0) {
      queue.push({
        offset: ifd.nextOffset,
        role: 'next',
        chainIndex: pending.chainIndex + 1,
        depth: pending.depth,
        parentOffset: offset,
      });
    }
    queue.push(...childQueue);
  }

  const sortedRanges = [...ranges].sort(
    (left, right) => left.start - right.start
  );
  for (let index = 0; index < sortedRanges.length - 1; index += 1) {
    const current = sortedRanges[index]!;
    const next = sortedRanges[index + 1]!;
    if (next.start < current.end) {
      const identical =
        current.start === next.start && current.end === next.end;
      if (!identical) {
        diagnostics.push(
          warning(
            'TIFF_OVERLAP',
            `TIFF ranges overlap: ${current.label} and ${next.label}.`
          )
        );
      }
    }
  }

  return ok({
    bytes,
    byteOrder,
    firstIfdOffset,
    ifds,
    byOffset,
    sharedOffsets,
    diagnostics,
  });
}

export type TiffDecodedValue =
  | {kind: 'integers'; values: Array<number>}
  | {kind: 'rationals'; values: Array<ExactRational>}
  | {kind: 'ascii'; text: string}
  | {kind: 'bytes'; bytes: Uint8Array}
  | {kind: 'floats'; values: Array<number>};

export function decodeTiffEntryValue(
  entry: TiffEntry,
  byteOrder: TiffByteOrder
): Result<TiffDecodedValue> {
  if (!entry.typeKnown || entry.valueBytes === null) {
    return errorResult(
      'TIFF_TYPE_UNKNOWN',
      `Tag 0x${entry.tag.toString(16)} has an unknown type.`
    );
  }
  const little = byteOrder === 'little';
  const bytes = entry.valueBytes;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  switch (entry.type) {
    case 1:
      return ok({kind: 'integers', values: Array.from(bytes)});
    case 6:
      return ok({
        kind: 'integers',
        values: Array.from(bytes, (byte) => (byte > 127 ? byte - 256 : byte)),
      });
    case 3:
    case 8: {
      const values: Array<number> = [];
      for (let index = 0; index < entry.count; index += 1) {
        values.push(
          entry.type === 3
            ? view.getUint16(index * 2, little)
            : view.getInt16(index * 2, little)
        );
      }
      return ok({kind: 'integers', values});
    }
    case 4:
    case 9:
    case 13: {
      const values: Array<number> = [];
      for (let index = 0; index < entry.count; index += 1) {
        values.push(
          entry.type === 9
            ? view.getInt32(index * 4, little)
            : view.getUint32(index * 4, little)
        );
      }
      return ok({kind: 'integers', values});
    }
    case 5:
    case 10: {
      const values: Array<ExactRational> = [];
      for (let index = 0; index < entry.count; index += 1) {
        values.push({
          numerator:
            entry.type === 5
              ? view.getUint32(index * 8, little)
              : view.getInt32(index * 8, little),
          denominator:
            entry.type === 5
              ? view.getUint32(index * 8 + 4, little)
              : view.getInt32(index * 8 + 4, little),
        });
      }
      return ok({kind: 'rationals', values});
    }
    case 11:
    case 12: {
      const values: Array<number> = [];
      for (let index = 0; index < entry.count; index += 1) {
        values.push(
          entry.type === 11
            ? view.getFloat32(index * 4, little)
            : view.getFloat64(index * 8, little)
        );
      }
      return ok({kind: 'floats', values});
    }
    case 2: {
      const decoded = decodeAscii(bytes);
      return decoded.ok
        ? ok({kind: 'ascii', text: decoded.value})
        : {ok: false, error: decoded.error};
    }
    case 7:
      return ok({kind: 'bytes', bytes: bytes.slice()});
    default:
      return errorResult(
        'TIFF_TYPE_UNKNOWN',
        `Tag 0x${entry.tag.toString(16)} has unsupported field type ${entry.type}.`
      );
  }
}

export function decodeTiffIntegers(
  entry: TiffEntry,
  byteOrder: TiffByteOrder
): Result<Array<number>> {
  const decoded = decodeTiffEntryValue(entry, byteOrder);
  if (!decoded.ok) {
    return decoded;
  }
  return decoded.value.kind === 'integers'
    ? ok(decoded.value.values)
    : errorResult('TIFF_VALUE_INVALID', 'TIFF value is not an integer field.');
}

function decodeOffsetValues(
  entry: TiffEntry,
  byteOrder: TiffByteOrder
): Result<Array<number>> {
  if (
    !entry.typeKnown ||
    entry.type === 2 ||
    entry.type === 5 ||
    entry.type === 10
  ) {
    return errorResult(
      'TIFF_POINTER_INVALID',
      'TIFF pointer value has an unusable type.'
    );
  }
  return decodeTiffIntegers(entry, byteOrder);
}

export function encodeTiffNumbers(
  type: number,
  values: ReadonlyArray<number>,
  byteOrder: TiffByteOrder = 'little'
): Result<Uint8Array> {
  const little = byteOrder === 'little';
  const size = TIFF_TYPE_SIZES[type];
  if (size === undefined || ![1, 3, 4, 6, 8, 9, 13].includes(type)) {
    return errorResult(
      'TIFF_TYPE_UNKNOWN',
      `Cannot encode TIFF integer type ${type}.`
    );
  }
  const bytes = new Uint8Array(values.length * size);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]!;
    if (!Number.isInteger(value)) {
      return errorResult(
        'VALUE_INVALID',
        'TIFF integer values must be integers.'
      );
    }
    switch (type) {
      case 1:
        if (value < 0 || value > 0xff) {
          return errorResult('VALUE_INVALID', 'TIFF BYTE is outside 0..255.');
        }
        bytes[index] = value;
        break;
      case 6:
        if (value < -128 || value > 127) {
          return errorResult(
            'VALUE_INVALID',
            'TIFF SBYTE is outside -128..127.'
          );
        }
        bytes[index] = value & 0xff;
        break;
      case 3:
        if (value < 0 || value > 0xff_ff) {
          return errorResult(
            'VALUE_INVALID',
            'TIFF SHORT is outside 0..65535.'
          );
        }
        view.setUint16(index * 2, value, little);
        break;
      case 8:
        if (value < -0x80_00 || value > 0x7f_ff) {
          return errorResult('VALUE_INVALID', 'TIFF SSHORT is out of range.');
        }
        view.setInt16(index * 2, value, little);
        break;
      case 4:
      case 13:
        if (value < 0 || value > 0xff_ff_ff_ff) {
          return errorResult(
            'VALUE_INVALID',
            'TIFF LONG is outside 0..4294967295.'
          );
        }
        view.setUint32(index * 4, value, little);
        break;
      case 9:
        if (value < -0x80_00_00_00 || value > 0x7f_ff_ff_ff) {
          return errorResult('VALUE_INVALID', 'TIFF SLONG is out of range.');
        }
        view.setInt32(index * 4, value, little);
        break;
    }
  }
  return ok(bytes);
}

export function encodeTiffRationals(
  values: ReadonlyArray<ExactRational>,
  signed: boolean,
  byteOrder: TiffByteOrder = 'little'
): Result<Uint8Array> {
  const little = byteOrder === 'little';
  const bytes = new Uint8Array(values.length * 8);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]!;
    if (
      !Number.isInteger(value.numerator) ||
      !Number.isInteger(value.denominator)
    ) {
      return errorResult(
        'VALUE_INVALID',
        'TIFF rational parts must be integers.'
      );
    }
    if (signed) {
      if (
        value.numerator < -0x80_00_00_00 ||
        value.numerator > 0x7f_ff_ff_ff ||
        value.denominator < -0x80_00_00_00 ||
        value.denominator > 0x7f_ff_ff_ff
      ) {
        return errorResult(
          'VALUE_INVALID',
          'TIFF SRATIONAL part is out of range.'
        );
      }
      view.setInt32(index * 8, value.numerator, little);
      view.setInt32(index * 8 + 4, value.denominator, little);
    } else {
      if (
        value.numerator < 0 ||
        value.numerator > 0xff_ff_ff_ff ||
        value.denominator < 0 ||
        value.denominator > 0xff_ff_ff_ff
      ) {
        return errorResult(
          'VALUE_INVALID',
          'TIFF RATIONAL part is out of range.'
        );
      }
      view.setUint32(index * 8, value.numerator, little);
      view.setUint32(index * 8 + 4, value.denominator, little);
    }
  }
  return ok(bytes);
}

export function encodeTiffAscii(text: string): Result<Uint8Array> {
  return encodeExifAscii(text);
}

export function encodeTiffUndefined(bytes: Uint8Array): Uint8Array {
  return bytes.slice();
}

export interface TiffBuildEntry {
  tag: number;
  type: number;
  valueBytes: Uint8Array;
}

export interface TiffBuildChild {
  tag: number;
  ifd: TiffBuildIfd;
}

export interface TiffBuildIfd {
  entries: ReadonlyArray<TiffBuildEntry>;
  children?: ReadonlyArray<TiffBuildChild>;
  next?: TiffBuildIfd;
}

interface FlatBuildIfd {
  source: TiffBuildIfd;
  entries: Array<TiffBuildEntry>;
  pointerValues: Map<number, Array<TiffBuildChild>>;
  offset: number;
  nextOffset: number;
}

function flattenBuild(
  root: TiffBuildIfd,
  limits: Limits
): Result<Array<FlatBuildIfd>> {
  const result: Array<FlatBuildIfd> = [];
  const seen = new Set<TiffBuildIfd>();
  const stack: Array<{node: TiffBuildIfd; depth: number; next?: TiffBuildIfd}> =
    [{node: root, depth: 0}];
  while (stack.length > 0) {
    const item = stack.pop()!;
    if (seen.has(item.node)) {
      return errorResult(
        'TIFF_BUILD_INVALID',
        'A build IFD object is reused; sharing IFDs is not created implicitly.'
      );
    }
    seen.add(item.node);
    const depthCheck = checkTreeDepth(item.depth, limits);
    if (!depthCheck.ok) {
      return depthCheck;
    }
    const entries = [...item.node.entries];
    const pointerValues = new Map<number, Array<TiffBuildChild>>();
    for (const child of item.node.children ?? []) {
      if (!TIFF_POINTER_TAGS.has(child.tag)) {
        return errorResult(
          'TIFF_BUILD_INVALID',
          `Child IFD tag 0x${child.tag.toString(16)} is not a TIFF pointer tag.`
        );
      }
      if (child.tag !== 330 && pointerValues.has(child.tag)) {
        return errorResult(
          'TIFF_BUILD_INVALID',
          `Pointer tag 0x${child.tag.toString(16)} has more than one child.`
        );
      }
      const existing = pointerValues.get(child.tag) ?? [];
      existing.push(child);
      pointerValues.set(child.tag, existing);
    }
    for (const tag of pointerValues.keys()) {
      if (entries.some((entry) => entry.tag === tag)) {
        return errorResult(
          'TIFF_BUILD_INVALID',
          `Pointer tag 0x${tag.toString(16)} must not also be supplied as a plain entry.`
        );
      }
    }
    result.push({
      source: item.node,
      entries,
      pointerValues,
      offset: 0,
      nextOffset: 0,
    });
    if (item.node.next) {
      stack.push({node: item.node.next, depth: item.depth});
    }
    const children = item.node.children ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push({node: children[index]!.ifd, depth: item.depth + 1});
    }
  }
  return ok(result);
}

export function buildTiff(
  root: TiffBuildIfd,
  options?: {byteOrder?: TiffByteOrder; limits?: Limits}
): Result<Uint8Array> {
  const byteOrder = options?.byteOrder ?? 'little';
  const limits = options?.limits ?? DEFAULT_LIMITS;
  const little = byteOrder === 'little';
  const flat = flattenBuild(root, limits);
  if (!flat.ok) {
    return flat;
  }
  const nodes = flat.value;
  const bySource = new Map<TiffBuildIfd, FlatBuildIfd>();
  for (const node of nodes) {
    bySource.set(node.source, node);
  }
  let cursor = 8;
  for (const node of nodes) {
    const pointerTagCount = node.pointerValues.size;
    const entryCount = node.entries.length + pointerTagCount;
    if (entryCount > 0xff_ff) {
      return errorResult(
        'TIFF_BUILD_INVALID',
        'IFD has more than 65535 entries.'
      );
    }
    node.offset = cursor;
    cursor += 2 + entryCount * 12 + 4;
  }
  cursor = addAlignmentPadding(cursor);
  const valueOffsets = new Map<string, number>();
  const pointerBytes = new Map<FlatBuildIfd, Map<number, Uint8Array>>();
  for (const node of nodes) {
    for (const [tag, children] of node.pointerValues) {
      const offsets = children.map((child) => {
        const target = bySource.get(child.ifd);
        if (!target) {
          return 0;
        }
        return target.offset;
      });
      const encoded = encodeTiffNumbers(4, offsets, byteOrder);
      if (!encoded.ok) {
        return encoded;
      }
      const map = pointerBytes.get(node) ?? new Map<number, Uint8Array>();
      map.set(tag, encoded.value);
      pointerBytes.set(node, map);
    }
  }
  const allEntries: Array<{
    node: FlatBuildIfd;
    entry: TiffBuildEntry;
    value: Uint8Array;
  }> = [];
  for (const node of nodes) {
    for (const entry of node.entries) {
      allEntries.push({node, entry, value: entry.valueBytes});
    }
    for (const [tag, value] of pointerBytes.get(node) ?? []) {
      allEntries.push({
        node,
        entry: {tag, type: 4, valueBytes: value},
        value,
      });
    }
  }
  for (const item of allEntries) {
    const typeSize = TIFF_TYPE_SIZES[item.entry.type];
    if (typeSize === undefined) {
      return errorResult(
        'TIFF_TYPE_UNKNOWN',
        `Build entry 0x${item.entry.tag.toString(16)} uses unknown type ${item.entry.type}.`
      );
    }
    if (item.value.length % typeSize !== 0) {
      return errorResult(
        'TIFF_BUILD_INVALID',
        `Build entry 0x${item.entry.tag.toString(16)} length is not a multiple of its type size.`
      );
    }
    if (item.value.length > limits.maxSingleDecodedValueBytes) {
      return errorResult(
        'LIMIT_EXCEEDED',
        'A TIFF build value exceeds maxSingleDecodedValueBytes.'
      );
    }
    if (item.value.length > 4) {
      valueOffsets.set(`${item.node.offset}:${item.entry.tag}`, cursor);
      cursor += addAlignmentPadding(item.value.length);
    }
  }
  if (cursor > limits.maxOutputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `Built TIFF is ${cursor} bytes; maxOutputBytes is ${limits.maxOutputBytes}.`
    );
  }
  const output = new Uint8Array(cursor);
  const view = new DataView(output.buffer);
  output[0] = little ? 0x49 : 0x4d;
  output[1] = little ? 0x49 : 0x4d;
  view.setUint16(2, 42, little);
  view.setUint32(4, nodes[0]?.offset ?? 0, little);
  for (const node of nodes) {
    const entries: Array<TiffBuildEntry> = [
      ...node.entries,
      ...[...(pointerBytes.get(node) ?? [])].map(([tag, valueBytes]) => ({
        tag,
        type: 4,
        valueBytes,
      })),
    ].sort((left, right) => left.tag - right.tag);
    if (
      entries.some(
        (entry, index) => index > 0 && entry.tag === entries[index - 1]!.tag
      )
    ) {
      return errorResult(
        'TIFF_BUILD_INVALID',
        'An IFD cannot contain duplicate tags.'
      );
    }
    if (node.source.next && !bySource.has(node.source.next)) {
      return errorResult(
        'TIFF_BUILD_INVALID',
        'A build IFD next link is not part of the built graph.'
      );
    }
    const nextOffset = node.source.next
      ? bySource.get(node.source.next)!.offset
      : 0;
    view.setUint16(node.offset, entries.length, little);
    entries.forEach((entry, index) => {
      const entryOffset = node.offset + 2 + index * 12;
      const valueOffset = valueOffsets.get(`${node.offset}:${entry.tag}`);
      view.setUint16(entryOffset, entry.tag, little);
      view.setUint16(entryOffset + 2, entry.type, little);
      view.setUint32(
        entryOffset + 4,
        entry.valueBytes.length / TIFF_TYPE_SIZES[entry.type]!,
        little
      );
      if (valueOffset === undefined) {
        output.set(entry.valueBytes.subarray(0, 4), entryOffset + 8);
      } else {
        view.setUint32(entryOffset + 8, valueOffset, little);
        output.set(entry.valueBytes, valueOffset);
      }
    });
    view.setUint32(node.offset + 2 + entries.length * 12, nextOffset, little);
  }
  return ok(output);
}

export interface TiffEdit {
  ifdOffset: number;
  tag: number;
  /** Null deletes the entry; a byte array replaces it or adds it with `type`. */
  valueBytes: Uint8Array | null;
  type?: number;
}

interface PreparedEntry {
  tag: number;
  type: number;
  count: number;
  inline: boolean;
  valueOffset: number;
  rawEntry?: Uint8Array;
  valueBytes?: Uint8Array;
  oldExternalRange?: {start: number; end: number};
}

interface PreparedIfd {
  old: TiffIfd;
  newOffset: number;
  entries: Array<PreparedEntry>;
  nextOffset: number;
}

function encodeEntryValue(
  type: number,
  valueBytes: Uint8Array
): Result<{count: number; inline: boolean}> {
  const size = TIFF_TYPE_SIZES[type];
  if (size === undefined) {
    return errorResult(
      'TIFF_TYPE_UNKNOWN',
      `TIFF field type ${type} is unknown.`
    );
  }
  if (valueBytes.length % size !== 0) {
    return errorResult(
      'TIFF_VALUE_INVALID',
      'Value length is not a multiple of the TIFF field type size.'
    );
  }
  return ok({count: valueBytes.length / size, inline: valueBytes.length <= 4});
}

function entryRawBytes(
  tag: number,
  type: number,
  count: number,
  valueField: Uint8Array,
  byteOrder: TiffByteOrder
): Uint8Array {
  const little = byteOrder === 'little';
  const result = new Uint8Array(12);
  const view = new DataView(result.buffer);
  view.setUint16(0, tag, little);
  view.setUint16(2, type, little);
  view.setUint32(4, count, little);
  result.set(valueField.subarray(0, 4), 8);
  return result;
}

/**
 * The accepted EXIF/TIFF targeted-edit model: copy the input, append copies of
 * changed IFDs and changed external values, update parent pointers, and zero
 * old IFD/value ranges that the new graph no longer references. Opaque values
 * stay at their original offsets. Structural offset tags cannot be edited here.
 */
export function editTiffEntries(
  input: TiffGraph,
  edits: ReadonlyArray<TiffEdit>
): Result<Uint8Array> {
  if (edits.length === 0) {
    return ok(input.bytes.slice());
  }
  const editsByIfd = new Map<number, Map<number, TiffEdit>>();
  for (const edit of edits) {
    const ifd = input.byOffset.get(edit.ifdOffset);
    if (!ifd) {
      return errorResult(
        'TIFF_EDIT_INVALID',
        `Edit references missing IFD ${edit.ifdOffset}.`
      );
    }
    if (STRUCTURAL_TAGS.has(edit.tag)) {
      return errorResult(
        'OPERATION_UNSUPPORTED',
        `Tag 0x${edit.tag.toString(16)} is a structural offset tag.`
      );
    }
    if (
      edit.valueBytes !== null &&
      edit.valueBytes.length > 0 &&
      edit.type !== undefined &&
      TIFF_TYPE_SIZES[edit.type] === undefined
    ) {
      return errorResult(
        'TIFF_TYPE_UNKNOWN',
        `Edit type ${edit.type} is unknown.`
      );
    }
    const existing = ifd.entries.find((entry) => entry.tag === edit.tag);
    if (
      existing &&
      edit.type !== undefined &&
      existing.typeKnown &&
      existing.type !== edit.type
    ) {
      return errorResult(
        'TIFF_EDIT_INVALID',
        `Replacing tag 0x${edit.tag.toString(16)} must keep its field type.`
      );
    }
    if (
      existing?.typeKnown === false &&
      edit.valueBytes !== null &&
      edit.type === undefined
    ) {
      return errorResult(
        'TIFF_TYPE_UNKNOWN',
        `Tag 0x${edit.tag.toString(16)} needs an explicit type when replaced.`
      );
    }
    if (!existing && edit.valueBytes !== null && edit.type === undefined) {
      return errorResult(
        'TIFF_EDIT_INVALID',
        `Adding tag 0x${edit.tag.toString(16)} requires a type.`
      );
    }
    const byTag = editsByIfd.get(edit.ifdOffset) ?? new Map<number, TiffEdit>();
    if (byTag.has(edit.tag)) {
      return errorResult(
        'TIFF_EDIT_INVALID',
        `Duplicate edit for tag 0x${edit.tag.toString(16)}.`
      );
    }
    byTag.set(edit.tag, edit);
    editsByIfd.set(edit.ifdOffset, byTag);
  }

  const affected = new Set<number>();
  for (const ifdOffset of editsByIfd.keys()) {
    let current: TiffIfd | undefined = input.byOffset.get(ifdOffset);
    while (current) {
      if (affected.has(current.offset)) {
        break;
      }
      affected.add(current.offset);
      if (input.sharedOffsets.has(current.offset)) {
        return errorResult(
          'OPERATION_UNSUPPORTED',
          `IFD ${current.offset} is shared; rewriting it would require a vendor-specific relocation.`
        );
      }
      current =
        current.parentOffset === undefined
          ? undefined
          : input.byOffset.get(current.parentOffset);
    }
  }

  const original = input.bytes;
  let cursor = addAlignmentPadding(original.byteLength);
  const oldIfds = [...affected]
    .map((offset) => input.byOffset.get(offset)!)
    .sort((left, right) => left.offset - right.offset);
  const newOffsets = new Map<number, number>();
  const prepared: Array<PreparedIfd> = [];
  for (const old of oldIfds) {
    const explicit = editsByIfd.get(old.offset) ?? new Map<number, TiffEdit>();
    let entryCount = old.entries.length;
    for (const edit of explicit.values()) {
      const exists = old.entries.some((entry) => entry.tag === edit.tag);
      if (!exists && edit.valueBytes !== null) {
        entryCount += 1;
      } else if (exists && edit.valueBytes === null) {
        entryCount -= 1;
      }
    }
    newOffsets.set(old.offset, cursor);
    const item: PreparedIfd = {
      old,
      newOffset: cursor,
      entries: [],
      nextOffset: old.nextOffset,
    };
    prepared.push(item);
    cursor += 2 + entryCount * 12 + 4;
  }
  cursor = addAlignmentPadding(cursor);

  const changedExternal: Array<{start: number; end: number}> = [];
  const buildPrepared = (item: PreparedIfd): Result<PreparedIfd> => {
    const old = item.old;
    const explicit = editsByIfd.get(old.offset) ?? new Map<number, TiffEdit>();
    const nextOffset =
      old.nextOffset !== 0 && newOffsets.has(old.nextOffset)
        ? newOffsets.get(old.nextOffset)!
        : old.nextOffset;
    item.nextOffset = nextOffset;
    const byTag = new Map<number, PreparedEntry>();
    const addValue = (
      tag: number,
      type: number,
      valueBytes: Uint8Array,
      oldEntry?: TiffEntry
    ): Result<PreparedEntry> => {
      const encoded = encodeEntryValue(type, valueBytes);
      if (!encoded.ok) {
        return encoded;
      }
      const preparedEntry: PreparedEntry = {
        tag,
        type,
        count: encoded.value.count,
        inline: encoded.value.inline,
        valueOffset: 0,
        valueBytes,
        ...(oldEntry &&
        oldEntry.valueOffset !== null &&
        !oldEntry.inline &&
        oldEntry.valueByteLength !== null
          ? {
              oldExternalRange: {
                start: oldEntry.valueOffset,
                end: oldEntry.valueOffset + oldEntry.valueByteLength,
              },
            }
          : null),
      };
      return ok(preparedEntry);
    };
    for (const entry of old.entries) {
      const edit = explicit.get(entry.tag);
      if (edit) {
        if (edit.valueBytes === null) {
          if (
            !entry.inline &&
            entry.valueOffset !== null &&
            entry.valueByteLength !== null
          ) {
            changedExternal.push({
              start: entry.valueOffset,
              end: entry.valueOffset + entry.valueByteLength,
            });
          }
          continue;
        }
        const type = edit.type ?? entry.type;
        if (!entry.typeKnown && edit.type === undefined) {
          return errorResult(
            'TIFF_TYPE_UNKNOWN',
            `Tag 0x${entry.tag.toString(16)} needs a type.`
          );
        }
        const value = addValue(entry.tag, type, edit.valueBytes, entry);
        if (!value.ok) {
          return value;
        }
        byTag.set(entry.tag, value.value);
        continue;
      }
      if (
        !entry.typeKnown ||
        entry.valueBytes === null ||
        entry.valueOffset === null
      ) {
        byTag.set(entry.tag, {
          tag: entry.tag,
          type: entry.type,
          count: entry.count,
          inline: false,
          valueOffset: 0,
          rawEntry: entryRawBytes(
            entry.tag,
            entry.type,
            entry.count,
            input.bytes.subarray(
              entry.directoryOffset + 2 + entry.index * 12 + 8,
              entry.directoryOffset + 2 + entry.index * 12 + 12
            ),
            input.byteOrder
          ),
        });
        continue;
      }
      const role = ROLE_BY_POINTER.get(entry.tag);
      if (role) {
        const offsetsResult = decodeOffsetValues(entry, input.byteOrder);
        if (!offsetsResult.ok) {
          return offsetsResult;
        }
        let changed = false;
        const mapped = offsetsResult.value.map((childOffset) => {
          if (childOffset !== 0 && newOffsets.has(childOffset)) {
            changed = true;
            return newOffsets.get(childOffset)!;
          }
          return childOffset;
        });
        if (changed) {
          const encoded = encodeTiffNumbers(
            entry.type,
            mapped,
            input.byteOrder
          );
          if (!encoded.ok) {
            return encoded;
          }
          const value = addValue(entry.tag, entry.type, encoded.value, entry);
          if (!value.ok) {
            return value;
          }
          byTag.set(entry.tag, value.value);
          continue;
        }
      }
      byTag.set(entry.tag, {
        tag: entry.tag,
        type: entry.type,
        count: entry.count,
        inline: entry.inline,
        valueOffset: entry.valueOffset,
        rawEntry: entryRawBytes(
          entry.tag,
          entry.type,
          entry.count,
          input.bytes.subarray(
            entry.directoryOffset + 2 + entry.index * 12 + 8,
            entry.directoryOffset + 2 + entry.index * 12 + 12
          ),
          input.byteOrder
        ),
      });
    }
    for (const edit of explicit.values()) {
      if (
        edit.valueBytes === null ||
        old.entries.some((entry) => entry.tag === edit.tag)
      ) {
        continue;
      }
      const type = edit.type!;
      const value = addValue(edit.tag, type, edit.valueBytes);
      if (!value.ok) {
        return value;
      }
      byTag.set(edit.tag, value.value);
    }
    item.entries = [...byTag.values()].sort(
      (left, right) => left.tag - right.tag
    );
    for (let index = 1; index < item.entries.length; index += 1) {
      if (item.entries[index]!.tag === item.entries[index - 1]!.tag) {
        return errorResult(
          'TIFF_EDIT_INVALID',
          'An edited IFD would contain duplicate tags.'
        );
      }
    }
    return ok(item);
  };

  for (const item of prepared) {
    const built = buildPrepared(item);
    if (!built.ok) {
      return built;
    }
    for (const entry of item.entries) {
      if (entry.rawEntry || entry.valueBytes === undefined) {
        continue;
      }
      const length = entry.valueBytes.length;
      if (length > 4) {
        entry.valueOffset = cursor;
        entry.inline = false;
        cursor += addAlignmentPadding(length);
      }
      if (entry.oldExternalRange) {
        changedExternal.push(entry.oldExternalRange);
      }
    }
  }
  if (cursor > DEFAULT_LIMITS.maxOutputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `Edited TIFF is ${cursor} bytes; maxOutputBytes is ${DEFAULT_LIMITS.maxOutputBytes}.`
    );
  }
  const output = new Uint8Array(cursor);
  output.set(original);
  const view = new DataView(output.buffer);
  const little = input.byteOrder === 'little';
  if (newOffsets.has(input.firstIfdOffset)) {
    view.setUint32(4, newOffsets.get(input.firstIfdOffset)!, little);
  }
  for (const item of prepared) {
    view.setUint16(item.newOffset, item.entries.length, little);
    item.entries.forEach((entry, index) => {
      const entryOffset = item.newOffset + 2 + index * 12;
      if (entry.rawEntry) {
        output.set(entry.rawEntry, entryOffset);
        return;
      }
      const bytes = entry.valueBytes!;
      view.setUint16(entryOffset, entry.tag, little);
      view.setUint16(entryOffset + 2, entry.type, little);
      view.setUint32(entryOffset + 4, entry.count, little);
      if (entry.inline) {
        output.set(bytes.subarray(0, 4), entryOffset + 8);
      } else {
        view.setUint32(entryOffset + 8, entry.valueOffset, little);
        output.set(bytes, entry.valueOffset);
      }
    });
    view.setUint32(
      item.newOffset + 2 + item.entries.length * 12,
      item.nextOffset,
      little
    );
  }

  const after = parseTiff(output, DEFAULT_LIMITS);
  if (!after.ok) {
    return errorResult(
      'TIFF_WRITE_INVALID',
      `Edited TIFF does not re-parse: ${after.error.message}`
    );
  }
  const referenced: Array<{start: number; end: number}> = [];
  for (const ifd of after.value.ifds) {
    referenced.push({start: ifd.offset, end: ifd.offset + ifd.directoryLength});
    for (const entry of ifd.entries) {
      if (
        entry.valueOffset !== null &&
        !entry.inline &&
        entry.valueByteLength !== null
      ) {
        referenced.push({
          start: entry.valueOffset,
          end: entry.valueOffset + entry.valueByteLength,
        });
      }
    }
  }
  const dead: Array<{start: number; end: number}> = [];
  for (const old of oldIfds) {
    dead.push({start: old.offset, end: old.offset + old.directoryLength});
  }
  dead.push(...changedExternal);
  for (const range of dead) {
    if (range.end <= range.start) {
      continue;
    }
    const overlaps = referenced.some(
      (kept) => range.start < kept.end && kept.start < range.end
    );
    if (!overlaps) {
      output.fill(0, range.start, range.end);
    }
  }
  return ok(output);
}
