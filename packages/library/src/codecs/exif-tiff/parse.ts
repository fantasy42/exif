import type {Diagnostic, Limits, Result} from '../../core/contracts/model.ts';
import type {TiffByteOrder, TiffGraph, TiffIfd, TiffIfdRole} from './types.ts';

import {warning} from '../../core/contracts/diagnostics.ts';
import {errorResult, ok} from '../../core/contracts/result.ts';
import {
  DEFAULT_LIMITS,
  checkTreeDepth,
  consumeDecodedBytes,
  consumeEntry,
  createBudget,
} from '../../core/primitives/limits.ts';
import {TIFF_ROLE_BY_POINTER, TIFF_TYPE_SIZES} from './types.ts';
import {decodeTiffOffsets} from './values.ts';

function readUint16(view: DataView, offset: number, little: boolean): number {
  return view.getUint16(offset, little);
}

function readUint32(view: DataView, offset: number, little: boolean): number {
  return view.getUint32(offset, little);
}

interface PendingIfd {
  offset: number;
  role: TiffIfdRole;
  chainIndex: number;
  depth: number;
  parentOffset?: number;
}

function referencesFormCycle(
  offsets: Iterable<number>,
  edges: ReadonlyMap<number, ReadonlySet<number>>
): boolean {
  const indegrees = new Map<number, number>();
  for (const offset of offsets) {
    indegrees.set(offset, 0);
  }
  for (const targets of edges.values()) {
    for (const target of targets) {
      if (indegrees.has(target)) {
        indegrees.set(target, indegrees.get(target)! + 1);
      }
    }
  }
  const ready: Array<number> = [];
  for (const [offset, indegree] of indegrees) {
    if (indegree === 0) {
      ready.push(offset);
    }
  }
  let ordered = 0;
  while (ready.length > 0) {
    const offset = ready.pop()!;
    ordered += 1;
    for (const target of edges.get(offset) ?? []) {
      const remaining = indegrees.get(target);
      if (remaining === undefined) {
        continue;
      }
      const next = remaining - 1;
      indegrees.set(target, next);
      if (next === 0) {
        ready.push(target);
      }
    }
  }
  return ordered !== indegrees.size;
}

function checkOverlaps(
  ranges: ReadonlyArray<{start: number; end: number; label: string}>
): Result<void> {
  const sorted = [...ranges].sort(
    (left, right) => left.start - right.start || left.end - right.end
  );
  if (sorted.length === 0) {
    return ok(undefined);
  }
  let reach = sorted[0]!;
  for (let index = 1; index < sorted.length; index += 1) {
    const next = sorted[index]!;
    if (next.start < reach.end) {
      return errorResult(
        'TIFF_INVALID',
        `TIFF ranges overlap: ${reach.label} and ${next.label}.`
      );
    }
    if (next.end > reach.end) {
      reach = next;
    }
  }
  return ok(undefined);
}

/**
 * Parses the classic TIFF 42 offset graph. Malformed graphs and exceeded
 * limits are Result errors; shared IFD references remain diagnostics so a
 * caller can inspect the graph but must not rewrite it.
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
  const magic = readUint16(view, 2, little);
  if (magic === 43) {
    return errorResult(
      'UNSUPPORTED_FEATURE',
      'BigTIFF is outside the supported classic TIFF variant.'
    );
  }
  if (magic !== 42) {
    return errorResult('TIFF_INVALID', `TIFF magic is ${magic}, expected 42.`);
  }
  const firstIfdOffset = readUint32(view, 4, little);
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

  const budget = createBudget(limits);
  const diagnostics: Array<Diagnostic> = [];
  const ifds: Array<TiffIfd> = [];
  const byOffset = new Map<number, TiffIfd>();
  const sharedOffsets = new Set<number>();
  const ranges: Array<{start: number; end: number; label: string}> = [];
  const edges = new Map<number, Set<number>>();
  const consumedFirstIfd = consumeEntry(budget);
  if (!consumedFirstIfd.ok) {
    return consumedFirstIfd;
  }
  const queue: Array<PendingIfd> = [
    {offset: firstIfdOffset, role: 'ifd0', chainIndex: 0, depth: 0},
  ];
  let queueIndex = 0;

  while (queueIndex < queue.length) {
    const pending = queue[queueIndex]!;
    queueIndex += 1;
    const depthCheck = checkTreeDepth(pending.depth, limits);
    if (!depthCheck.ok) {
      return depthCheck;
    }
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
    const offset = pending.offset;
    if (offset < 8 || offset % 2 !== 0 || offset + 2 > bytes.byteLength) {
      return errorResult(
        'TIFF_INVALID',
        `IFD offset ${offset} is out of bounds or misaligned.`
      );
    }
    const entryCount = readUint16(view, offset, little);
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
    const ifdEdges = new Set<number>();
    edges.set(offset, ifdEdges);

    const childQueue: Array<PendingIfd> = [];
    for (let index = 0; index < entryCount; index += 1) {
      const entryOffset = offset + 2 + index * 12;
      const tag = readUint16(view, entryOffset, little);
      const type = readUint16(view, entryOffset + 2, little);
      const count = readUint32(view, entryOffset + 4, little);
      const consumedEntry = consumeEntry(budget);
      if (!consumedEntry.ok) {
        return consumedEntry;
      }
      if (count > limits.maxCollectionItems) {
        return errorResult(
          'LIMIT_EXCEEDED',
          `Tag 0x${tag.toString(16)} count exceeds maxCollectionItems.`
        );
      }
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
      const total = count * typeSize;
      if (!Number.isSafeInteger(total)) {
        return errorResult(
          'TIFF_INVALID',
          `Tag 0x${tag.toString(16)} byte length overflows.`
        );
      }
      const consumedValue = consumeDecodedBytes(budget, total, true);
      if (!consumedValue.ok) {
        return consumedValue;
      }
      let valueOffset: number;
      let inline: boolean;
      if (total <= 4) {
        valueOffset = entryOffset + 8;
        inline = true;
      } else {
        valueOffset = readUint32(view, entryOffset + 8, little);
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
      const entry = {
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
      };
      ifd.entries.push(entry);

      const role = TIFF_ROLE_BY_POINTER.get(tag);
      if (role) {
        const childOffsets = decodeTiffOffsets(entry, byteOrder);
        if (!childOffsets.ok) {
          diagnostics.push(
            warning(
              'TIFF_POINTER_INVALID',
              `Pointer tag 0x${tag.toString(16)} could not be decoded; child IFD is ignored.`,
              {scope: `IFD@${offset}`}
            )
          );
        } else {
          for (const [
            childPosition,
            childOffset,
          ] of childOffsets.value.entries()) {
            if (childOffset === 0) {
              continue;
            }
            ifdEdges.add(childOffset);
            const consumedChild = consumeEntry(budget);
            if (!consumedChild.ok) {
              return consumedChild;
            }
            childQueue.push({
              offset: childOffset,
              role,
              chainIndex: role === 'subifd' ? childPosition : 0,
              depth: pending.depth + 1,
              parentOffset: offset,
            });
          }
        }
      }
    }
    ifd.nextOffset = readUint32(view, offset + 2 + entryCount * 12, little);
    if (ifd.nextOffset !== 0) {
      ifdEdges.add(ifd.nextOffset);
      const consumedNext = consumeEntry(budget);
      if (!consumedNext.ok) {
        return consumedNext;
      }
      queue.push({
        offset: ifd.nextOffset,
        role: 'next',
        chainIndex: pending.chainIndex + 1,
        depth: pending.depth,
        parentOffset: offset,
      });
    }
    for (const child of childQueue) {
      queue.push(child);
    }
  }

  if (referencesFormCycle(byOffset.keys(), edges)) {
    return errorResult('TIFF_INVALID', 'TIFF IFD references form a cycle.');
  }
  const overlapCheck = checkOverlaps(ranges);
  if (!overlapCheck.ok) {
    return overlapCheck;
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
