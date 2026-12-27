import type {Limits, Result} from '../core/model.ts';
import type {
  ByteRange,
  PreparedEntry,
  PreparedIfd,
} from './exif-tiff-edit-support.ts';
import type {TiffEntry, TiffGraph} from './exif-tiff-types.ts';

import {DEFAULT_LIMITS} from '../core/limits.ts';
import {errorResult, ok} from '../core/result.ts';
import {parseTiff} from './exif-tiff-parse.ts';
import {encodeEntryValue, entryRawBytes} from './exif-tiff-edit-support.ts';
import {
  collectAffected,
  invalidEdit,
  validateAdditions,
  validateItem,
  validateRemovals,
} from './exif-tiff-edit-validate.ts';
import {verifyEditedGraph} from './exif-tiff-edit-verify.ts';
import {TIFF_ROLE_BY_POINTER, addAlignmentPadding} from './exif-tiff-types.ts';
import {decodeTiffOffsets, encodeTiffNumbers} from './exif-tiff-values.ts';

export interface TiffEdit {
  ifdOffset: number;
  tag: number;
  /** Null deletes the entry; a byte array replaces it or adds it with `type`. */
  valueBytes: Uint8Array | null;
  type?: number;
  allowTypeChange?: boolean;
}

export interface TiffIfdAdditionEntry {
  tag: number;
  type: number;
  valueBytes: Uint8Array;
}

export interface TiffIfdAddition {
  parentIfdOffset: number;
  pointerTag: number;
  entries: ReadonlyArray<TiffIfdAdditionEntry>;
}

export interface TiffIfdRemoval {
  ifdOffset: number;
  parentIfdOffset: number;
  pointerTag: number;
}

export interface TiffEditOptions {
  additions?: ReadonlyArray<TiffIfdAddition>;
  removals?: ReadonlyArray<TiffIfdRemoval>;
}

interface CreatedIfd {
  addition: TiffIfdAddition;
  newOffset: number;
}

function prepareValueEntry(
  tag: number,
  type: number,
  valueBytes: Uint8Array,
  oldEntry?: TiffEntry
): Result<PreparedEntry> {
  const encoded = encodeEntryValue(type, valueBytes);
  if (!encoded.ok) {
    return encoded;
  }
  return ok({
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
  });
}

function buildOldIfd(
  input: TiffGraph,
  item: PreparedIfd,
  edits: ReadonlyMap<number, TiffEdit>,
  existingTags: ReadonlySet<number>,
  additions: ReadonlyArray<{addition: TiffIfdAddition; newOffset: number}>,
  removals: ReadonlyMap<number, TiffIfdRemoval>,
  newOffsets: ReadonlyMap<number, number>,
  changedExternal: Array<ByteRange>
): Result<void> {
  const old = item.old!;
  const nextOffset =
    old.nextOffset !== 0 && newOffsets.has(old.nextOffset)
      ? newOffsets.get(old.nextOffset)!
      : old.nextOffset;
  item.nextOffset = nextOffset;
  const byTag = new Map<number, PreparedEntry>();
  for (const entry of old.entries) {
    if (removals.has(entry.tag)) {
      continue;
    }
    const edit = edits.get(entry.tag);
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
      const value = prepareValueEntry(entry.tag, type, edit.valueBytes, entry);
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
        const encoded = encodeTiffNumbers(entry.type, mapped, input.byteOrder);
        if (!encoded.ok) {
          return encoded;
        }
        const value = prepareValueEntry(
          entry.tag,
          entry.type,
          encoded.value,
          entry
        );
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
  for (const edit of edits.values()) {
    if (edit.valueBytes === null || byTag.has(edit.tag)) {
      continue;
    }
    if (existingTags.has(edit.tag)) {
      continue;
    }
    const type = edit.type!;
    const value = prepareValueEntry(edit.tag, type, edit.valueBytes);
    if (!value.ok) {
      return value;
    }
    byTag.set(edit.tag, value.value);
  }
  for (const {addition, newOffset} of additions) {
    const encoded = encodeTiffNumbers(4, [newOffset], input.byteOrder);
    if (!encoded.ok) {
      return encoded;
    }
    const value = prepareValueEntry(addition.pointerTag, 4, encoded.value);
    if (!value.ok) {
      return value;
    }
    byTag.set(addition.pointerTag, value.value);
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
  return ok(undefined);
}

function buildCreatedIfd(
  item: PreparedIfd,
  addition: TiffIfdAddition
): Result<void> {
  const entries: Array<PreparedEntry> = [];
  for (const entry of addition.entries) {
    const encoded = encodeEntryValue(entry.type, entry.valueBytes);
    if (!encoded.ok) {
      return encoded;
    }
    entries.push({
      tag: entry.tag,
      type: entry.type,
      count: encoded.value.count,
      inline: encoded.value.inline,
      valueOffset: 0,
      valueBytes: entry.valueBytes,
    });
  }
  entries.sort((left, right) => left.tag - right.tag);
  item.entries = entries;
  item.nextOffset = 0;
  return ok(undefined);
}

export function editTiffGraph(
  input: TiffGraph,
  edits: ReadonlyArray<TiffEdit>,
  options: TiffEditOptions = {},
  limits: Limits = DEFAULT_LIMITS
): Result<Uint8Array> {
  if (
    edits.length === 0 &&
    (options.additions?.length ?? 0) === 0 &&
    (options.removals?.length ?? 0) === 0
  ) {
    return ok(input.bytes.slice());
  }
  const validated = validateItem(input, edits);
  if (!validated.ok) {
    return validated;
  }
  const {editsByIfd} = validated.value;
  const additionsByParent = validateAdditions(input, options.additions ?? []);
  if (!additionsByParent.ok) {
    return additionsByParent;
  }
  const removals = validateRemovals(
    input,
    options.removals ?? [],
    additionsByParent.value
  );
  if (!removals.ok) {
    return removals;
  }
  const {byParent: removalsByParent, removedOffsets} = removals.value;
  const affected = collectAffected(
    input,
    editsByIfd,
    additionsByParent.value,
    removalsByParent,
    removedOffsets
  );
  if (!affected.ok) {
    return affected;
  }
  const oldIfds = affected.value;
  const tagsByIfd = new Map<number, Set<number>>();
  for (const old of oldIfds) {
    if (
      old.entries.some((entry, index) => {
        const previous = old.entries[index - 1];
        return previous !== undefined && entry.tag === previous.tag;
      })
    ) {
      return invalidEdit(
        `IFD ${old.offset} contains duplicate tags; editing it is unsafe.`
      );
    }
    tagsByIfd.set(old.offset, new Set(old.entries.map((entry) => entry.tag)));
  }
  const original = input.bytes;
  let cursor = addAlignmentPadding(original.byteLength);
  const newOffsets = new Map<number, number>();
  const prepared: Array<PreparedIfd> = [];
  for (const old of oldIfds) {
    const explicit = editsByIfd.get(old.offset) ?? new Map<number, TiffEdit>();
    const existingTags = tagsByIfd.get(old.offset)!;
    let entryCount = old.entries.length;
    for (const edit of explicit.values()) {
      const exists = existingTags.has(edit.tag);
      if (!exists && edit.valueBytes !== null) {
        entryCount += 1;
      } else if (exists && edit.valueBytes === null) {
        entryCount -= 1;
      }
    }
    entryCount += additionsByParent.value.get(old.offset)?.length ?? 0;
    entryCount -= removalsByParent.get(old.offset)?.size ?? 0;
    if (entryCount < 0 || entryCount > 0xff_ff) {
      return invalidEdit(
        `Edited IFD ${old.offset} has an invalid entry count.`
      );
    }
    newOffsets.set(old.offset, cursor);
    prepared.push({
      old,
      newOffset: cursor,
      entries: [],
      nextOffset: old.nextOffset,
    });
    cursor += 2 + entryCount * 12 + 4;
  }
  const createdList: Array<CreatedIfd> = [];
  const additionByNewOffset = new Map<number, TiffIfdAddition>();
  const additions = [...additionsByParent.value.entries()].sort(
    (left, right) => left[0] - right[0]
  );
  for (const [parentOffset, parentAdditions] of additions) {
    for (const addition of [...parentAdditions].sort(
      (left, right) => left.pointerTag - right.pointerTag
    )) {
      const newOffset = cursor;
      cursor += 2 + addition.entries.length * 12 + 4;
      createdList.push({addition, newOffset});
      additionByNewOffset.set(newOffset, addition);
      const item: PreparedIfd = {
        newOffset,
        entries: [],
        nextOffset: 0,
        created: {
          parentOldOffset: parentOffset,
          pointerTag: addition.pointerTag,
        },
      };
      prepared.push(item);
    }
  }
  cursor = addAlignmentPadding(cursor);
  const changedExternal: Array<ByteRange> = [];
  for (const item of prepared) {
    if (item.old) {
      const additionsForParent: Array<{
        addition: TiffIfdAddition;
        newOffset: number;
      }> = [];
      for (const created of createdList) {
        if (created.addition.parentIfdOffset === item.old.offset) {
          additionsForParent.push({
            addition: created.addition,
            newOffset: created.newOffset,
          });
        }
      }
      const built = buildOldIfd(
        input,
        item,
        editsByIfd.get(item.old.offset) ?? new Map<number, TiffEdit>(),
        tagsByIfd.get(item.old.offset)!,
        additionsForParent,
        removalsByParent.get(item.old.offset) ??
          new Map<number, TiffIfdRemoval>(),
        newOffsets,
        changedExternal
      );
      if (!built.ok) {
        return built;
      }
    } else {
      const addition = additionByNewOffset.get(item.newOffset);
      if (!addition) {
        return invalidEdit('Created IFD is missing its entry definition.');
      }
      const built = buildCreatedIfd(item, addition);
      if (!built.ok) {
        return built;
      }
    }
  }
  for (const item of prepared) {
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
  for (const removedOffset of removedOffsets) {
    const removed = input.byOffset.get(removedOffset)!;
    dead.push({
      start: removed.offset,
      end: removed.offset + removed.directoryLength,
    });
  }
  for (const range of changedExternal) {
    dead.push(range);
  }
  dead.sort((left, right) => left.start - right.start || left.end - right.end);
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
    dead,
    removedOffsets
  );
  if (!verified.ok) {
    return verified;
  }
  return ok(output);
}

export function editTiffEntries(
  input: TiffGraph,
  edits: ReadonlyArray<TiffEdit>,
  limits: Limits = DEFAULT_LIMITS
): Result<Uint8Array> {
  return editTiffGraph(input, edits, {}, limits);
}
