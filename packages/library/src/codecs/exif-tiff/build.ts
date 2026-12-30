import type {Limits, Result} from '../../core/contracts/model.ts';
import type {TiffByteOrder} from './types.ts';

import {errorResult, ok} from '../../core/contracts/result.ts';
import {DEFAULT_LIMITS, checkTreeDepth} from '../../core/primitives/limits.ts';
import {
  TIFF_POINTER_TAGS,
  TIFF_TYPE_SIZES,
  addAlignmentPadding,
} from './types.ts';
import {encodeTiffNumbers} from './values.ts';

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
