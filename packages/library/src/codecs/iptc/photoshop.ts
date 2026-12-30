import type {Limits, Result} from '../../core/contracts/model.ts';

import {errorResult, ok} from '../../core/contracts/result.ts';
import {DEFAULT_LIMITS} from '../../core/primitives/limits.ts';
import {decodeAscii} from '../../core/values/index.ts';

export const PHOTOSHOP_APP13_HEADER = 'Photoshop 3.0\u0000';
export const IPTC_IIM_RESOURCE_ID = 0x04_04;
export const PHOTOSHOP_THUMBNAIL_RESOURCE_ID = 0x04_0c;

export interface PhotoshopResource {
  signature: '8BIM';
  id: number;
  name: string;
  data: Uint8Array;
  offset: number;
}

function alignEven(value: number): number {
  return value % 2 === 0 ? value : value + 1;
}

export function parsePhotoshopIrb(
  bytes: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<Array<PhotoshopResource>> {
  if (bytes.byteLength > limits.maxInputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `Photoshop IRB input is ${bytes.byteLength} bytes; maxInputBytes is ${limits.maxInputBytes}.`
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const resources: Array<PhotoshopResource> = [];
  let cursor = 0;
  while (cursor < bytes.byteLength) {
    const offset = cursor;
    if (cursor + 7 > bytes.byteLength) {
      return errorResult(
        'PHOTOSHOP_IRB_INVALID',
        'Photoshop IRB resource header is truncated.'
      );
    }
    if (
      bytes[cursor] !== 0x38 ||
      bytes[cursor + 1] !== 0x42 ||
      bytes[cursor + 2] !== 0x49 ||
      bytes[cursor + 3] !== 0x4d
    ) {
      return errorResult(
        'PHOTOSHOP_IRB_INVALID',
        'Photoshop IRB resource signature is not 8BIM.'
      );
    }
    const id = view.getUint16(cursor + 4, false);
    cursor += 6;
    const nameLength = bytes[cursor]!;
    cursor += 1;
    if (cursor + nameLength > bytes.byteLength) {
      return errorResult(
        'PHOTOSHOP_IRB_INVALID',
        'Photoshop IRB resource name is truncated.'
      );
    }
    const nameBytes = bytes.subarray(cursor, cursor + nameLength);
    const name = decodeAscii(nameBytes);
    if (!name.ok) {
      return {ok: false, error: name.error};
    }
    cursor += nameLength;
    cursor = alignEven(cursor);
    if (cursor + 4 > bytes.byteLength) {
      return errorResult(
        'PHOTOSHOP_IRB_INVALID',
        'Photoshop IRB resource size field is truncated.'
      );
    }
    const size = view.getUint32(cursor, false);
    cursor += 4;
    if (
      size > limits.maxSingleDecodedValueBytes ||
      cursor + size > bytes.byteLength
    ) {
      return errorResult(
        size > limits.maxSingleDecodedValueBytes
          ? 'LIMIT_EXCEEDED'
          : 'PHOTOSHOP_IRB_INVALID',
        'Photoshop IRB resource data exceeds its limit or the input bounds.'
      );
    }
    const data = bytes.subarray(cursor, cursor + size);
    cursor += size;
    cursor = alignEven(cursor);
    if (cursor > bytes.byteLength) {
      return errorResult(
        'PHOTOSHOP_IRB_INVALID',
        'Photoshop IRB resource padding exceeds the input.'
      );
    }
    resources.push({
      signature: '8BIM',
      id,
      name: name.value,
      data,
      offset,
    });
    if (resources.length > limits.maxContainerEntries) {
      return errorResult(
        'LIMIT_EXCEEDED',
        'Photoshop IRB resource count exceeds maxContainerEntries.'
      );
    }
  }
  return ok(resources);
}

export function serializePhotoshopIrb(
  resources: ReadonlyArray<Omit<PhotoshopResource, 'offset' | 'signature'>>
): Result<Uint8Array> {
  const chunks: Array<Uint8Array> = [];
  for (const resource of resources) {
    if (
      !Number.isInteger(resource.id) ||
      resource.id < 0 ||
      resource.id > 0xff_ff
    ) {
      return errorResult(
        'PHOTOSHOP_IRB_INVALID',
        'Photoshop resource id must be a uint16.'
      );
    }
    const nameBytes = new Uint8Array(1 + resource.name.length);
    if (resource.name.length > 0xff) {
      return errorResult(
        'PHOTOSHOP_IRB_INVALID',
        'Photoshop resource name is longer than 255 bytes.'
      );
    }
    nameBytes[0] = resource.name.length;
    for (let index = 0; index < resource.name.length; index += 1) {
      const code = resource.name.charCodeAt(index);
      if (code > 0x7f) {
        return errorResult(
          'VALUE_NOT_REPRESENTABLE',
          'Photoshop resource names must be ASCII.'
        );
      }
      nameBytes[index + 1] = code;
    }
    const header = new Uint8Array(6 + alignEven(nameBytes.length) + 4);
    header.set([0x38, 0x42, 0x49, 0x4d], 0);
    new DataView(header.buffer).setUint16(4, resource.id, false);
    const namePadded = alignEven(nameBytes.length);
    header.set(nameBytes, 6);
    new DataView(header.buffer).setUint32(
      6 + namePadded,
      resource.data.length,
      false
    );
    chunks.push(header, resource.data);
    if (resource.data.length % 2 === 1) {
      chunks.push(new Uint8Array(1));
    }
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const output = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of chunks) {
    output.set(chunk, cursor);
    cursor += chunk.length;
  }
  return ok(output);
}
