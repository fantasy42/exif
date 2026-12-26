import type {Limits, Result, TextValue} from '../core/model.ts';

import {DEFAULT_LIMITS} from '../core/limits.ts';
import {errorResult, ok} from '../core/result.ts';
import {decodeAscii, decodeUtf8, encodeUtf8} from '../core/values.ts';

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

export interface IptcDataset {
  record: number;
  dataset: number;
  data: Uint8Array;
  offset: number;
}

export function parseIptcIim(
  bytes: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<Array<IptcDataset>> {
  if (bytes.byteLength > limits.maxInputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      'IPTC-IIM input exceeds maxInputBytes.'
    );
  }
  const datasets: Array<IptcDataset> = [];
  let cursor = 0;
  while (cursor < bytes.byteLength) {
    const offset = cursor;
    if (cursor + 5 > bytes.byteLength || bytes[cursor] !== 0x1c) {
      return errorResult(
        'IPTC_IIM_INVALID',
        'IPTC-IIM dataset marker 0x1C is missing or truncated.'
      );
    }
    const record = bytes[cursor + 1]!;
    const dataset = bytes[cursor + 2]!;
    const encodedLength = (bytes[cursor + 3]! << 8) | bytes[cursor + 4]!;
    cursor += 5;
    let length: number;
    if ((encodedLength & 0x80_00) === 0) {
      length = encodedLength;
    } else {
      const lengthBytes = encodedLength & 0x7f_ff;
      if (lengthBytes < 1 || lengthBytes > 4) {
        return errorResult(
          'IPTC_IIM_INVALID',
          'Extended IPTC dataset length-of-length is outside 1..4.'
        );
      }
      if (cursor + lengthBytes > bytes.byteLength) {
        return errorResult(
          'IPTC_IIM_INVALID',
          'Extended IPTC dataset length is truncated.'
        );
      }
      length = 0;
      for (let index = 0; index < lengthBytes; index += 1) {
        length = length * 256 + bytes[cursor + index]!;
      }
      cursor += lengthBytes;
    }
    if (
      length > limits.maxSingleDecodedValueBytes ||
      cursor + length > bytes.byteLength
    ) {
      return errorResult(
        length > limits.maxSingleDecodedValueBytes
          ? 'LIMIT_EXCEEDED'
          : 'IPTC_IIM_INVALID',
        'IPTC-IIM dataset data exceeds its limit or the input bounds.'
      );
    }
    datasets.push({
      record,
      dataset,
      data: bytes.subarray(cursor, cursor + length),
      offset,
    });
    cursor += length;
    if (datasets.length > limits.maxContainerEntries) {
      return errorResult(
        'LIMIT_EXCEEDED',
        'IPTC-IIM dataset count exceeds maxContainerEntries.'
      );
    }
  }
  return ok(datasets);
}

export function serializeIptcIim(
  datasets: ReadonlyArray<Omit<IptcDataset, 'offset'>>
): Result<Uint8Array> {
  const chunks: Array<Uint8Array> = [];
  for (const dataset of datasets) {
    if (
      !Number.isInteger(dataset.record) ||
      dataset.record < 0 ||
      dataset.record > 0xff ||
      !Number.isInteger(dataset.dataset) ||
      dataset.dataset < 0 ||
      dataset.dataset > 0xff
    ) {
      return errorResult(
        'IPTC_IIM_INVALID',
        'IPTC record and dataset numbers must be bytes.'
      );
    }
    const length = dataset.data.length;
    let prefix: Uint8Array;
    if (length <= 0x7f_ff) {
      prefix = new Uint8Array(5);
      prefix[0] = 0x1c;
      prefix[1] = dataset.record;
      prefix[2] = dataset.dataset;
      prefix[3] = (length >>> 8) & 0xff;
      prefix[4] = length & 0xff;
    } else {
      const lengthBytes =
        length <= 0xff
          ? 1
          : length <= 0xff_ff
            ? 2
            : length <= 0xff_ff_ff
              ? 3
              : 4;
      prefix = new Uint8Array(5 + lengthBytes);
      prefix[0] = 0x1c;
      prefix[1] = dataset.record;
      prefix[2] = dataset.dataset;
      prefix[3] = 0x80 | (lengthBytes >>> 8);
      prefix[4] = lengthBytes & 0xff;
      for (let index = 0; index < lengthBytes; index += 1) {
        prefix[5 + index] = (length >>> (8 * (lengthBytes - index - 1))) & 0xff;
      }
    }
    chunks.push(prefix, dataset.data);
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

export function iptcCodedCharacterSet(
  datasets: ReadonlyArray<IptcDataset>
): 'utf8' | 'iso646' | 'unsupported' {
  const declaration = datasets.find(
    (dataset) => dataset.record === 1 && dataset.dataset === 90
  );
  if (!declaration) {
    return 'iso646';
  }
  if (
    declaration.data.length === 3 &&
    declaration.data[0] === 0x1b &&
    declaration.data[1] === 0x25 &&
    declaration.data[2] === 0x47
  ) {
    return 'utf8';
  }
  return 'unsupported';
}

export function decodeIptcText(
  datasets: ReadonlyArray<IptcDataset>,
  data: Uint8Array
): Result<TextValue> {
  const charset = iptcCodedCharacterSet(datasets);
  if (charset === 'utf8') {
    const decoded = decodeUtf8(data);
    return decoded.ok
      ? ok({kind: 'text', text: decoded.value})
      : {ok: false, error: decoded.error};
  }
  if (charset === 'iso646') {
    let text = '';
    for (const byte of data) {
      if (byte > 0x7f) {
        return errorResult(
          'TEXT_ENCODING_INVALID',
          'IPTC text uses the ISO 646 default but contains a byte above 0x7F; no encoding declaration is present.'
        );
      }
      text += String.fromCharCode(byte);
    }
    return ok({kind: 'text', text});
  }
  return errorResult(
    'TEXT_ENCODING_INVALID',
    'IPTC CodedCharacterSet 1:90 declares an unsupported character set.'
  );
}

export function encodeIptcText(
  text: string,
  charset: 'utf8' | 'iso646'
): Result<Uint8Array> {
  if (charset === 'utf8') {
    return ok(encodeUtf8(text));
  }
  try {
    return ok(encodeAscii(text));
  } catch {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      'Non-ASCII IPTC text needs the ESC % G UTF-8 declaration.'
    );
  }
}

function encodeAscii(text: string): Uint8Array {
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) > 0x7f) {
      throw new Error('Non-ASCII text');
    }
  }
  const output = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) {
    output[index] = text.charCodeAt(index);
  }
  return output;
}

export const IPTC_CODED_CHARACTER_SET_UTF8 = new Uint8Array([0x1b, 0x25, 0x47]);

export function withIptcUtf8Declaration(
  datasets: ReadonlyArray<Omit<IptcDataset, 'offset'>>
): Array<Omit<IptcDataset, 'offset'>> {
  const others = datasets.filter(
    (dataset) => !(dataset.record === 1 && dataset.dataset === 90)
  );
  return [
    {
      record: 1,
      dataset: 90,
      data: IPTC_CODED_CHARACTER_SET_UTF8,
    },
    ...others,
  ];
}
