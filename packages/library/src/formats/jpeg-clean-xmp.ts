import type {XmpProperty} from '../codecs/xmp.ts';
import type {Limits, Result} from '../core/model.ts';

import {buildXmpPacket, parseXmp} from '../codecs/xmp.ts';
import {removeXmpProperty} from '../codecs/xmp-edit.ts';
import {errorResult, ok} from '../core/result.ts';
import {XMP_NAMESPACES} from '../core/registry.ts';
import {XMP_NOTE_NAMESPACE, setSimplePropertyText} from './xmp-packet-edit.ts';

export interface CleanXmpResult {
  packet: Uint8Array;
  propertyCount: number;
  keptOrientation: boolean;
  removedCount: number;
}

function trimTrailingNuls(bytes: Uint8Array): Uint8Array {
  let end = bytes.byteLength;
  while (end > 0 && bytes[end - 1] === 0) {
    end -= 1;
  }
  return bytes.subarray(0, end);
}

export function isOrientationProperty(property: XmpProperty): boolean {
  return (
    property.name.namespaceUri === XMP_NAMESPACES.tiff &&
    property.name.localName === 'Orientation'
  );
}

export function cleanXmpPacketForOrientation(
  packetBytes: Uint8Array,
  limits: Limits
): Result<CleanXmpResult> {
  let current = trimTrailingNuls(packetBytes);
  let removedCount = 0;
  while (true) {
    const parsed = parseXmp(current, limits);
    if (!parsed.ok) {
      return parsed;
    }
    let removeIndex = -1;
    for (
      let index = parsed.value.properties.length - 1;
      index >= 0;
      index -= 1
    ) {
      if (!isOrientationProperty(parsed.value.properties[index]!)) {
        removeIndex = index;
        break;
      }
    }
    if (removeIndex === -1) {
      break;
    }
    const removed = removeXmpProperty(
      parsed.value,
      parsed.value.properties[removeIndex]!,
      removeIndex,
      limits
    );
    if (!removed.ok) {
      return removed;
    }
    current = removed.value;
    removedCount += 1;
  }
  const parsed = parseXmp(current, limits);
  if (!parsed.ok) {
    return parsed;
  }
  const orientationCount = parsed.value.properties.filter(
    isOrientationProperty
  ).length;
  return ok({
    packet: current,
    propertyCount: parsed.value.properties.length,
    keptOrientation: orientationCount > 0,
    removedCount,
  });
}

export function buildStandardXmpReference(
  guid: string,
  limits: Limits
): Result<Uint8Array> {
  const built = buildXmpPacket([
    {
      prefix: 'xmpNote',
      namespaceUri: XMP_NOTE_NAMESPACE,
      localName: 'HasExtendedXMP',
      kind: 'simple',
      text: guid,
    },
  ]);
  if (!built.ok) {
    return built;
  }
  if (built.value.byteLength > 65_502) {
    return errorResult(
      'METADATA_TOO_LARGE',
      'Standard XMP reference packet exceeds 65 502 bytes.'
    );
  }
  return ok(built.value);
}

export function addStandardXmpReference(
  packet: Uint8Array,
  guid: string,
  limits: Limits
): Result<Uint8Array> {
  const updated = setSimplePropertyText(
    packet,
    XMP_NOTE_NAMESPACE,
    'HasExtendedXMP',
    guid,
    limits
  );
  if (!updated.ok) {
    return updated;
  }
  if (updated.value.byteLength > 65_502) {
    return errorResult(
      'METADATA_TOO_LARGE',
      'Standard XMP packet exceeds 65 502 bytes.'
    );
  }
  return updated;
}
