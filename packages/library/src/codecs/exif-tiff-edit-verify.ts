import type {Result} from '../core/model.ts';
import type {TiffEntry, TiffGraph} from './exif-tiff-types.ts';
import type {ByteRange, PreparedIfd} from './exif-tiff-edit-support.ts';

import {errorResult, ok} from '../core/result.ts';
import {
  bytesEqual,
  directoryEntryBytes,
  indexEntriesByTag,
} from './exif-tiff-edit-support.ts';
import {TIFF_ROLE_BY_POINTER} from './exif-tiff-types.ts';

function invalidWrite(message: string): Result<never> {
  return errorResult('TIFF_WRITE_INVALID', message);
}

export function verifyEditedGraph(
  input: TiffGraph,
  output: Uint8Array,
  graph: TiffGraph,
  prepared: ReadonlyArray<PreparedIfd>,
  newOffsets: ReadonlyMap<number, number>,
  deadRanges: ReadonlyArray<ByteRange>,
  removedOffsets: ReadonlySet<number>
): Result<void> {
  if (graph.byteOrder !== input.byteOrder) {
    return invalidWrite('Edited TIFF changed its byte order.');
  }
  const expectedFirst =
    newOffsets.get(input.firstIfdOffset) ?? input.firstIfdOffset;
  if (graph.firstIfdOffset !== expectedFirst) {
    return invalidWrite('Edited TIFF lost its first IFD offset.');
  }
  const created = prepared.filter((item) => item.old === undefined);
  if (
    graph.ifds.length !==
    input.ifds.length - removedOffsets.size + created.length
  ) {
    return invalidWrite('Edited TIFF changed its reachable IFD count.');
  }
  const preparedByOldOffset = new Map<number, PreparedIfd>();
  for (const item of prepared) {
    if (item.old) {
      preparedByOldOffset.set(item.old.offset, item);
    }
  }
  const entriesByIfdOffset = new Map<number, Map<number, TiffEntry>>();
  for (const ifd of input.ifds) {
    entriesByIfdOffset.set(ifd.offset, indexEntriesByTag(ifd.entries));
  }
  for (const old of input.ifds) {
    if (removedOffsets.has(old.offset)) {
      if (graph.byOffset.has(old.offset)) {
        return invalidWrite(`Removed IFD ${old.offset} is still reachable.`);
      }
      continue;
    }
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
  for (const item of created) {
    const actualIfd = graph.byOffset.get(item.newOffset);
    if (!actualIfd) {
      return invalidWrite(
        `Created IFD at offset ${item.newOffset} is not reachable.`
      );
    }
    const expectedRole = item.created
      ? TIFF_ROLE_BY_POINTER.get(item.created.pointerTag)
      : undefined;
    const parent = item.created
      ? input.byOffset.get(item.created.parentOldOffset)
      : undefined;
    if (!item.created || !expectedRole || !parent) {
      return invalidWrite('Created IFD is missing its parent metadata.');
    }
    const parentOffset = newOffsets.get(parent.offset) ?? parent.offset;
    if (
      actualIfd.role !== expectedRole ||
      actualIfd.parentOffset !== parentOffset ||
      actualIfd.depth !== parent.depth + 1 ||
      actualIfd.nextOffset !== 0
    ) {
      return invalidWrite(
        `Created IFD ${item.newOffset} has the wrong role or parent.`
      );
    }
    if (actualIfd.entries.length !== item.entries.length) {
      return invalidWrite(
        `Created IFD ${item.newOffset} changed its entry count.`
      );
    }
    for (let index = 0; index < item.entries.length; index += 1) {
      const expected = item.entries[index]!;
      const actual = actualIfd.entries[index]!;
      if (
        actual.tag !== expected.tag ||
        actual.type !== expected.type ||
        actual.count !== expected.count ||
        !actual.typeKnown ||
        actual.inline !== expected.inline ||
        !bytesEqual(actual.valueBytes, expected.valueBytes) ||
        (!expected.inline && actual.valueOffset !== expected.valueOffset)
      ) {
        return invalidWrite(
          `Created IFD ${item.newOffset} entry 0x${expected.tag.toString(16)} does not match the planned directory.`
        );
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
