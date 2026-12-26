import type {Limits, Result} from '../core/model.ts';
import type {
  TiffByteOrder,
  TiffEntry,
  TiffGraph,
  TiffIfd,
} from './exif-tiff-types.ts';

import {DEFAULT_LIMITS} from '../core/limits.ts';
import {errorResult, ok} from '../core/result.ts';
import {parseTiff} from './exif-tiff-parse.ts';
import {
  TIFF_ROLE_BY_POINTER,
  TIFF_STRUCTURAL_TAGS,
  TIFF_TYPE_SIZES,
  addAlignmentPadding,
} from './exif-tiff-types.ts';
import {decodeTiffOffsets, encodeTiffNumbers} from './exif-tiff-values.ts';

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

interface ByteRange {
  start: number;
  end: number;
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

function bytesEqual(
  left: Uint8Array | null | undefined,
  right: Uint8Array | null | undefined
): boolean {
  if (left === null || left === undefined) {
    return right === null || right === undefined;
  }
  if (right === null || right === undefined || left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

function indexEntriesByTag(
  entries: ReadonlyArray<TiffEntry>
): Map<number, TiffEntry> {
  const byTag = new Map<number, TiffEntry>();
  for (const entry of entries) {
    if (!byTag.has(entry.tag)) {
      byTag.set(entry.tag, entry);
    }
  }
  return byTag;
}

function directoryEntryBytes(
  bytes: Uint8Array,
  ifdOffset: number,
  index: number
): Uint8Array {
  const start = ifdOffset + 2 + index * 12;
  return bytes.subarray(start, start + 12);
}

function invalidWrite(message: string): Result<never> {
  return errorResult('TIFF_WRITE_INVALID', message);
}

function verifyEditedGraph(
  input: TiffGraph,
  output: Uint8Array,
  graph: TiffGraph,
  prepared: ReadonlyArray<PreparedIfd>,
  newOffsets: ReadonlyMap<number, number>,
  deadRanges: ReadonlyArray<ByteRange>
): Result<void> {
  if (graph.byteOrder !== input.byteOrder) {
    return invalidWrite('Edited TIFF changed its byte order.');
  }
  const expectedFirst =
    newOffsets.get(input.firstIfdOffset) ?? input.firstIfdOffset;
  if (graph.firstIfdOffset !== expectedFirst) {
    return invalidWrite('Edited TIFF lost its first IFD offset.');
  }
  if (graph.ifds.length !== input.ifds.length) {
    return invalidWrite('Edited TIFF changed its reachable IFD count.');
  }
  const preparedByOldOffset = new Map<number, PreparedIfd>();
  for (const item of prepared) {
    preparedByOldOffset.set(item.old.offset, item);
  }
  const entriesByIfdOffset = new Map<number, Map<number, TiffEntry>>();
  for (const ifd of input.ifds) {
    entriesByIfdOffset.set(ifd.offset, indexEntriesByTag(ifd.entries));
  }
  for (const old of input.ifds) {
    const expectedOffset = newOffsets.get(old.offset) ?? old.offset;
    const actualIfd = graph.byOffset.get(expectedOffset);
    if (!actualIfd) {
      return invalidWrite(`Edited TIFF lost IFD ${old.offset}.`);
    }
    if (
      actualIfd.role !== old.role ||
      (old.role !== 'subifd' && actualIfd.chainIndex !== old.chainIndex) ||
      actualIfd.depth !== old.depth
    ) {
      return invalidWrite(
        `Edited IFD ${old.offset} changed its role or depth.`
      );
    }
    const item = preparedByOldOffset.get(old.offset);
    if (item) {
      if (actualIfd.nextOffset !== item.nextOffset) {
        return invalidWrite(`Edited IFD ${old.offset} lost its next-IFD link.`);
      }
      if (actualIfd.entries.length !== item.entries.length) {
        return invalidWrite(
          `Edited IFD ${old.offset} changed its entry count.`
        );
      }
      for (let index = 0; index < item.entries.length; index += 1) {
        const expected = item.entries[index]!;
        const actual = actualIfd.entries[index]!;
        if (
          actual.tag !== expected.tag ||
          actual.type !== expected.type ||
          actual.count !== expected.count
        ) {
          return invalidWrite(
            `Edited IFD ${old.offset} entry 0x${expected.tag.toString(16)} does not match the planned directory.`
          );
        }
        if (expected.rawEntry) {
          if (
            !bytesEqual(
              directoryEntryBytes(output, actualIfd.offset, index),
              expected.rawEntry
            )
          ) {
            return invalidWrite(
              `Edited IFD ${old.offset} entry 0x${expected.tag.toString(16)} is not the preserved raw entry.`
            );
          }
          const oldEntry = entriesByIfdOffset
            .get(old.offset)
            ?.get(expected.tag);
          if (!oldEntry) {
            return invalidWrite(
              `Edited IFD ${old.offset} lost the source entry 0x${expected.tag.toString(16)}.`
            );
          }
          if (oldEntry.typeKnown) {
            if (
              !actual.typeKnown ||
              actual.inline !== oldEntry.inline ||
              !bytesEqual(actual.valueBytes, oldEntry.valueBytes) ||
              (!oldEntry.inline && actual.valueOffset !== oldEntry.valueOffset)
            ) {
              return invalidWrite(
                `Edited IFD ${old.offset} entry 0x${expected.tag.toString(16)} changed an unrelated value.`
              );
            }
          } else if (actual.typeKnown) {
            return invalidWrite(
              `Edited IFD ${old.offset} lost the opaque entry 0x${expected.tag.toString(16)}.`
            );
          }
        } else {
          if (
            !actual.typeKnown ||
            actual.inline !== expected.inline ||
            !bytesEqual(actual.valueBytes, expected.valueBytes) ||
            (!expected.inline && actual.valueOffset !== expected.valueOffset)
          ) {
            return invalidWrite(
              `Edited IFD ${old.offset} entry 0x${expected.tag.toString(16)} did not keep the planned value or offset.`
            );
          }
        }
      }
    } else {
      if (actualIfd.nextOffset !== old.nextOffset) {
        return invalidWrite(
          `Unedited IFD ${old.offset} changed its next offset.`
        );
      }
      if (actualIfd.entries.length !== old.entries.length) {
        return invalidWrite(
          `Unedited IFD ${old.offset} changed its entry count.`
        );
      }
      for (let index = 0; index < old.entries.length; index += 1) {
        const before = old.entries[index]!;
        const after = actualIfd.entries[index]!;
        if (
          after.tag !== before.tag ||
          after.type !== before.type ||
          after.count !== before.count ||
          after.typeKnown !== before.typeKnown ||
          after.inline !== before.inline ||
          after.valueOffset !== before.valueOffset ||
          !bytesEqual(
            directoryEntryBytes(output, actualIfd.offset, index),
            directoryEntryBytes(input.bytes, old.offset, index)
          ) ||
          (before.typeKnown && !bytesEqual(after.valueBytes, before.valueBytes))
        ) {
          return invalidWrite(
            `Unedited IFD ${old.offset} entry 0x${before.tag.toString(16)} changed.`
          );
        }
      }
    }
  }
  for (const range of deadRanges) {
    for (let index = range.start; index < range.end; index += 1) {
      if (output[index] !== 0) {
        return invalidWrite(
          `Old TIFF metadata range ${range.start}..${range.end} was not cleared.`
        );
      }
    }
  }
  return ok(undefined);
}

/**
 * Copies the input and appends rewritten IFDs and changed values, mapping
 * parent pointers and zeroing unreferenced old IFD/value ranges. Opaque values
 * stay at their offsets; structural and unknown-type entries are refused.
 */
export function editTiffEntries(
  input: TiffGraph,
  edits: ReadonlyArray<TiffEdit>,
  limits: Limits = DEFAULT_LIMITS
): Result<Uint8Array> {
  if (edits.length === 0) {
    return ok(input.bytes.slice());
  }
  const entriesByIfdOffset = new Map<number, Map<number, TiffEntry>>();
  for (const ifd of input.ifds) {
    entriesByIfdOffset.set(ifd.offset, indexEntriesByTag(ifd.entries));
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
    if (TIFF_STRUCTURAL_TAGS.has(edit.tag)) {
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
    const existing = entriesByIfdOffset.get(edit.ifdOffset)?.get(edit.tag);
    if (existing && !existing.typeKnown) {
      return errorResult(
        'OPERATION_UNSUPPORTED',
        `Tag 0x${edit.tag.toString(16)} has an unknown TIFF field type; its opaque value cannot be relocated or cleared safely.`
      );
    }
    if (existing && edit.type !== undefined && existing.type !== edit.type) {
      return errorResult(
        'TIFF_EDIT_INVALID',
        `Replacing tag 0x${edit.tag.toString(16)} must keep its field type.`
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
      const exists = entriesByIfdOffset.get(old.offset)?.has(edit.tag) ?? false;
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

  const changedExternal: Array<ByteRange> = [];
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
      const role = TIFF_ROLE_BY_POINTER.get(entry.tag);
      if (role) {
        const offsetsResult = decodeTiffOffsets(entry, input.byteOrder);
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
        (entriesByIfdOffset.get(old.offset)?.has(edit.tag) ?? false)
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
  if (cursor > limits.maxOutputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `Edited TIFF is ${cursor} bytes; maxOutputBytes is ${limits.maxOutputBytes}.`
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

  const after = parseTiff(output, limits);
  if (!after.ok) {
    return errorResult(
      'TIFF_WRITE_INVALID',
      `Edited TIFF does not re-parse: ${after.error.message}`
    );
  }
  const referenced: Array<ByteRange> = [];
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
  referenced.sort(
    (left, right) => left.start - right.start || left.end - right.end
  );
  const dead: Array<ByteRange> = [];
  for (const old of oldIfds) {
    dead.push({start: old.offset, end: old.offset + old.directoryLength});
  }
  for (const range of changedExternal) {
    dead.push(range);
  }
  dead.sort((left, right) => left.start - right.start || left.end - right.end);
  // Parsed ranges do not overlap, so a forward sweep finds every conflict.
  let referencedIndex = 0;
  for (const range of dead) {
    if (range.end <= range.start) {
      continue;
    }
    while (
      referencedIndex < referenced.length &&
      referenced[referencedIndex]!.end <= range.start
    ) {
      referencedIndex += 1;
    }
    const kept = referenced[referencedIndex];
    if (kept !== undefined && kept.start < range.end) {
      return errorResult(
        'TIFF_WRITE_INVALID',
        `Old TIFF metadata range ${range.start}..${range.end} is still referenced; the write cannot clear it safely.`
      );
    }
    output.fill(0, range.start, range.end);
  }

  const final = parseTiff(output, limits);
  if (!final.ok) {
    return errorResult(
      'TIFF_WRITE_INVALID',
      `Edited TIFF does not re-parse after clearing old data: ${final.error.message}`
    );
  }
  const verified = verifyEditedGraph(
    input,
    output,
    final.value,
    prepared,
    newOffsets,
    dead
  );
  if (!verified.ok) {
    return verified;
  }
  return ok(output);
}
