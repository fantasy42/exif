import type {Result} from '../core/model.ts';
import type {TiffEntry, TiffGraph, TiffIfd} from './exif-tiff-types.ts';
import type {
  TiffEdit,
  TiffIfdAddition,
  TiffIfdRemoval,
} from './exif-tiff-edit.ts';

import {errorResult, ok} from '../core/result.ts';
import {encodeEntryValue, indexEntriesByTag} from './exif-tiff-edit-support.ts';
import {
  TIFF_ROLE_BY_POINTER,
  TIFF_STRUCTURAL_TAGS,
  TIFF_TYPE_SIZES,
} from './exif-tiff-types.ts';
import {decodeTiffOffsets} from './exif-tiff-values.ts';

export function invalidEdit(message: string): Result<never> {
  return errorResult('TIFF_EDIT_INVALID', message);
}

export function validateItem(
  input: TiffGraph,
  edits: ReadonlyArray<TiffEdit>
): Result<{
  editsByIfd: Map<number, Map<number, TiffEdit>>;
}> {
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
    if (
      existing &&
      edit.type !== undefined &&
      existing.type !== edit.type &&
      edit.allowTypeChange !== true
    ) {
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
  return ok({editsByIfd});
}

export function validateAdditions(
  input: TiffGraph,
  additions: ReadonlyArray<TiffIfdAddition>
): Result<Map<number, ReadonlyArray<TiffIfdAddition>>> {
  const byParent = new Map<number, Array<TiffIfdAddition>>();
  for (const addition of additions) {
    const parent = input.byOffset.get(addition.parentIfdOffset);
    if (!parent) {
      return invalidEdit(
        `IFD addition references missing parent ${addition.parentIfdOffset}.`
      );
    }
    const role = TIFF_ROLE_BY_POINTER.get(addition.pointerTag);
    if (role === undefined || role === 'subifd' || role === 'next') {
      return errorResult(
        'TIFF_EDIT_INVALID',
        `Pointer tag 0x${addition.pointerTag.toString(16)} cannot create an IFD.`
      );
    }
    if (parent.entries.some((entry) => entry.tag === addition.pointerTag)) {
      return errorResult(
        'TIFF_EDIT_INVALID',
        `Pointer tag 0x${addition.pointerTag.toString(16)} already exists in IFD ${parent.offset}.`
      );
    }
    const siblings = byParent.get(parent.offset) ?? [];
    if (siblings.some((item) => item.pointerTag === addition.pointerTag)) {
      return errorResult(
        'TIFF_EDIT_INVALID',
        `Pointer tag 0x${addition.pointerTag.toString(16)} has more than one addition.`
      );
    }
    if (addition.entries.length === 0) {
      return invalidEdit('An added IFD must contain at least one entry.');
    }
    const seen = new Set<number>();
    for (const entry of addition.entries) {
      if (seen.has(entry.tag)) {
        return invalidEdit(
          `Added IFD has duplicate tag 0x${entry.tag.toString(16)}.`
        );
      }
      seen.add(entry.tag);
      if (TIFF_STRUCTURAL_TAGS.has(entry.tag)) {
        return invalidEdit(
          `Added IFD tag 0x${entry.tag.toString(16)} is a structural tag.`
        );
      }
      if (TIFF_TYPE_SIZES[entry.type] === undefined) {
        return errorResult(
          'TIFF_TYPE_UNKNOWN',
          `Added IFD entry 0x${entry.tag.toString(16)} has unknown type ${entry.type}.`
        );
      }
      const encoded = encodeEntryValue(entry.type, entry.valueBytes);
      if (!encoded.ok) {
        return encoded;
      }
    }
    siblings.push(addition);
    byParent.set(parent.offset, siblings);
  }
  return ok(byParent);
}

export function validateRemovals(
  input: TiffGraph,
  removals: ReadonlyArray<TiffIfdRemoval>,
  additionsByParent: ReadonlyMap<number, ReadonlyArray<TiffIfdAddition>>
): Result<{
  byParent: Map<number, Map<number, TiffIfdRemoval>>;
  removedOffsets: Set<number>;
}> {
  const byParent = new Map<number, Map<number, TiffIfdRemoval>>();
  const removedOffsets = new Set<number>();
  for (const removal of removals) {
    const ifd = input.byOffset.get(removal.ifdOffset);
    const parent = input.byOffset.get(removal.parentIfdOffset);
    if (!ifd || !parent) {
      return invalidEdit(
        `IFD removal references missing IFD ${removal.ifdOffset}.`
      );
    }
    const role = TIFF_ROLE_BY_POINTER.get(removal.pointerTag);
    if (role !== 'exif' && role !== 'gps' && role !== 'interop') {
      return invalidEdit(
        `Pointer tag 0x${removal.pointerTag.toString(16)} cannot remove an IFD.`
      );
    }
    if (ifd.role !== role || ifd.parentOffset !== parent.offset) {
      return invalidEdit(
        `IFD ${removal.ifdOffset} is not the expected child of IFD ${parent.offset}.`
      );
    }
    if (ifd.entries.length !== 0 || ifd.nextOffset !== 0) {
      return invalidEdit(
        `IFD ${removal.ifdOffset} is not empty and cannot be removed.`
      );
    }
    if (input.sharedOffsets.has(ifd.offset)) {
      return errorResult(
        'OPERATION_UNSUPPORTED',
        `IFD ${ifd.offset} is shared and cannot be removed safely.`
      );
    }
    if (removedOffsets.has(ifd.offset)) {
      return invalidEdit(`IFD ${ifd.offset} has more than one removal.`);
    }
    if (input.ifds.some((candidate) => candidate.nextOffset === ifd.offset)) {
      return invalidEdit(`IFD ${ifd.offset} is referenced by a next-IFD link.`);
    }
    const pointerEntries = parent.entries.filter(
      (entry) => entry.tag === removal.pointerTag
    );
    if (pointerEntries.length !== 1) {
      return invalidEdit(
        `Parent IFD ${parent.offset} does not have one pointer tag 0x${removal.pointerTag.toString(16)}.`
      );
    }
    const offsets = decodeTiffOffsets(pointerEntries[0]!, input.byteOrder);
    if (
      !offsets.ok ||
      offsets.value.length !== 1 ||
      offsets.value[0] !== ifd.offset
    ) {
      return invalidEdit(
        `Pointer tag 0x${removal.pointerTag.toString(16)} does not reference IFD ${ifd.offset}.`
      );
    }
    if (
      additionsByParent
        .get(parent.offset)
        ?.some((item) => item.pointerTag === removal.pointerTag) === true
    ) {
      return invalidEdit(
        `Parent IFD ${parent.offset} both adds and removes pointer tag 0x${removal.pointerTag.toString(16)}.`
      );
    }
    const siblings =
      byParent.get(parent.offset) ?? new Map<number, TiffIfdRemoval>();
    if (siblings.has(removal.pointerTag)) {
      return invalidEdit(
        `Parent IFD ${parent.offset} has more than one removal for pointer tag 0x${removal.pointerTag.toString(16)}.`
      );
    }
    siblings.set(removal.pointerTag, removal);
    byParent.set(parent.offset, siblings);
    removedOffsets.add(ifd.offset);
  }
  return ok({byParent, removedOffsets});
}

export function collectAffected(
  input: TiffGraph,
  editsByIfd: ReadonlyMap<number, ReadonlyMap<number, TiffEdit>>,
  additionsByParent: ReadonlyMap<number, ReadonlyArray<TiffIfdAddition>>,
  removalsByParent: ReadonlyMap<number, ReadonlyMap<number, TiffIfdRemoval>>,
  removedOffsets: ReadonlySet<number>
): Result<Array<TiffIfd>> {
  const affected = new Set<number>();
  const include = (startOffset: number): Result<void> => {
    let current: TiffIfd | undefined = input.byOffset.get(startOffset);
    while (current) {
      if (removedOffsets.has(current.offset)) {
        return invalidEdit(
          `IFD ${current.offset} is being removed but also edited.`
        );
      }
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
    return ok(undefined);
  };
  for (const ifdOffset of editsByIfd.keys()) {
    const included = include(ifdOffset);
    if (!included.ok) {
      return included;
    }
  }
  for (const ifdOffset of additionsByParent.keys()) {
    const included = include(ifdOffset);
    if (!included.ok) {
      return included;
    }
  }
  for (const ifdOffset of removalsByParent.keys()) {
    const included = include(ifdOffset);
    if (!included.ok) {
      return included;
    }
  }
  return ok(
    [...affected]
      .map((offset) => input.byOffset.get(offset)!)
      .sort((left, right) => left.offset - right.offset)
  );
}
