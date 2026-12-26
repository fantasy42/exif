import type {Diagnostic, Limits, Result} from '../core/model.ts';

import {DEFAULT_LIMITS} from '../core/limits.ts';
import {errorResult, ok} from '../core/result.ts';
import {decodeAscii, decodeUtf16} from '../core/values.ts';

export const ICC_HEADER_SIZE = 128;
export const JPEG_ICC_PROFILE_HEADER = 'ICC_PROFILE\u0000';

export interface IccHeader {
  profileSize: number;
  cmmType: string;
  versionMajor: number;
  versionMinor: number;
  profileClass: string;
  colorSpace: string;
  pcs: string;
  signature: string;
  platform: string;
  flags: number;
  manufacturer: string;
  model: string;
  renderingIntent: number;
  creator: string;
  profileId: string;
}

export interface IccTag {
  signature: string;
  offset: number;
  size: number;
  data: Uint8Array;
}

export interface IccProfile {
  bytes: Uint8Array;
  header: IccHeader;
  tags: Array<IccTag>;
  description?: string;
  descriptionLanguage?: string;
  diagnostics: Array<Diagnostic>;
}

function ascii4(bytes: Uint8Array): string {
  const decoded = decodeAscii(bytes.subarray(0, 4));
  return decoded.ok ? decoded.value : '';
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(
    ''
  );
}

export function parseIccProfile(
  bytes: Uint8Array,
  limits: Limits = DEFAULT_LIMITS
): Result<IccProfile> {
  if (bytes.byteLength > limits.maxInputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `ICC profile is ${bytes.byteLength} bytes; maxInputBytes is ${limits.maxInputBytes}.`
    );
  }
  if (bytes.byteLength < ICC_HEADER_SIZE + 4) {
    return errorResult(
      'ICC_INVALID',
      'ICC profile is shorter than its header and tag count.'
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const profileSize = view.getUint32(0, false);
  if (profileSize < ICC_HEADER_SIZE + 4 || profileSize > bytes.byteLength) {
    return errorResult(
      'ICC_INVALID',
      'ICC header profile size is invalid for this buffer.'
    );
  }
  if (ascii4(bytes.subarray(36, 40)) !== 'acsp') {
    return errorResult('ICC_INVALID', 'ICC header signature is not acsp.');
  }
  const diagnostics: Array<Diagnostic> = [];
  if (profileSize !== bytes.byteLength) {
    diagnostics.push({
      code: 'ICC_SIZE_MISMATCH',
      severity: 'warning',
      message: `ICC header declares ${profileSize} bytes but the container supplied ${bytes.byteLength}.`,
    });
  }
  const header: IccHeader = {
    profileSize,
    cmmType: ascii4(bytes.subarray(4, 8)),
    versionMajor: bytes[8]!,
    versionMinor: bytes[9]!,
    profileClass: ascii4(bytes.subarray(12, 16)),
    colorSpace: ascii4(bytes.subarray(16, 20)),
    pcs: ascii4(bytes.subarray(20, 24)),
    signature: ascii4(bytes.subarray(36, 40)),
    platform: ascii4(bytes.subarray(40, 44)),
    flags: view.getUint32(44, false),
    manufacturer: ascii4(bytes.subarray(48, 52)),
    model: ascii4(bytes.subarray(52, 56)),
    renderingIntent: view.getUint32(64, false),
    creator: ascii4(bytes.subarray(80, 84)),
    profileId: hex(bytes.subarray(84, 100)),
  };
  const tagCount = view.getUint32(ICC_HEADER_SIZE, false);
  if (tagCount > limits.maxCollectionItems) {
    return errorResult(
      'LIMIT_EXCEEDED',
      'ICC tag count exceeds maxCollectionItems.'
    );
  }
  const tableEnd = ICC_HEADER_SIZE + 4 + tagCount * 12;
  if (tableEnd > bytes.byteLength) {
    return errorResult(
      'ICC_INVALID',
      'ICC tag table extends beyond the input.'
    );
  }
  const tags: Array<IccTag> = [];
  const ranges: Array<{start: number; end: number; label: string}> = [];
  for (let index = 0; index < tagCount; index += 1) {
    const entry = ICC_HEADER_SIZE + 4 + index * 12;
    const signature = ascii4(bytes.subarray(entry, entry + 4));
    const offset = view.getUint32(entry + 4, false);
    const size = view.getUint32(entry + 8, false);
    if (
      size > limits.maxSingleDecodedValueBytes ||
      offset < tableEnd ||
      offset + size > bytes.byteLength ||
      !Number.isSafeInteger(offset + size)
    ) {
      return errorResult(
        size > limits.maxSingleDecodedValueBytes
          ? 'LIMIT_EXCEEDED'
          : 'ICC_INVALID',
        `ICC tag ${signature || index} is outside the input bounds.`
      );
    }
    tags.push({
      signature,
      offset,
      size,
      data: bytes.subarray(offset, offset + size),
    });
    ranges.push({start: offset, end: offset + size, label: signature});
  }
  ranges.sort((left, right) => left.start - right.start);
  for (let index = 0; index < ranges.length - 1; index += 1) {
    const current = ranges[index]!;
    const next = ranges[index + 1]!;
    if (next.start < current.end && current.start !== next.start) {
      diagnostics.push({
        code: 'ICC_TAG_OVERLAP',
        severity: 'warning',
        message: `ICC tag data ranges overlap: ${current.label} and ${next.label}.`,
      });
    }
  }
  let description: string | undefined;
  let descriptionLanguage: string | undefined;
  const descriptionTag =
    tags.find((tag) => tag.signature === 'desc') ??
    tags.find((tag) => tag.signature === 'mluc');
  if (descriptionTag) {
    const decoded = decodeIccDescription(descriptionTag.data);
    if (decoded.ok) {
      description = decoded.value.text;
      descriptionLanguage = decoded.value.language;
    } else {
      diagnostics.push(decoded.error);
    }
  }
  return ok({
    bytes,
    header,
    tags,
    ...(description === undefined ? null : {description}),
    ...(descriptionLanguage === undefined ? null : {descriptionLanguage}),
    diagnostics,
  });
}

function decodeIccDescription(
  data: Uint8Array
): Result<{text: string; language?: string}> {
  if (data.byteLength < 12) {
    return {
      ok: false,
      error: {
        code: 'ICC_DESCRIPTION_INVALID',
        severity: 'warning',
        message: 'ICC description tag is truncated.',
      },
    };
  }
  const signature = decodeAscii(data.subarray(0, 4));
  if (!signature.ok) {
    return {
      ok: false,
      error: {
        code: 'ICC_DESCRIPTION_INVALID',
        severity: 'warning',
        message: 'ICC description type signature is not ASCII.',
      },
    };
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (signature.value === 'desc') {
    const count = view.getUint32(8, false);
    if (count > data.byteLength - 12) {
      return {
        ok: false,
        error: {
          code: 'ICC_DESCRIPTION_INVALID',
          severity: 'warning',
          message: 'ICC desc text length exceeds the tag.',
        },
      };
    }
    const textBytes = data.subarray(12, 12 + count);
    const decoded = decodeAscii(textBytes);
    return decoded.ok
      ? ok({text: decoded.value})
      : {
          ok: false,
          error: {
            code: 'ICC_DESCRIPTION_INVALID',
            severity: 'warning',
            message: decoded.error.message,
          },
        };
  }
  if (signature.value === 'mluc') {
    if (data.byteLength < 16) {
      return {
        ok: false,
        error: {
          code: 'ICC_DESCRIPTION_INVALID',
          severity: 'warning',
          message: 'ICC mluc tag is truncated.',
        },
      };
    }
    const count = view.getUint32(8, false);
    const recordSize = view.getUint32(12, false);
    if (recordSize < 12 || count > 1024) {
      return {
        ok: false,
        error: {
          code: 'ICC_DESCRIPTION_INVALID',
          severity: 'warning',
          message: 'ICC mluc record table is malformed.',
        },
      };
    }
    for (let index = 0; index < count; index += 1) {
      const record = 16 + index * recordSize;
      if (record + 12 > data.byteLength) {
        break;
      }
      const language = String.fromCharCode(data[record]!, data[record + 1]!);
      const country = String.fromCharCode(data[record + 2]!, data[record + 3]!);
      const length = view.getUint32(record + 4, false);
      const offset = view.getUint32(record + 8, false);
      if (offset + length > data.byteLength || length > 4_000_000) {
        continue;
      }
      const decoded = decodeUtf16(
        data.subarray(offset, offset + length),
        false
      );
      if (!decoded.ok) {
        continue;
      }
      return ok({
        text: decoded.value.replace(/\0+$/u, ''),
        language: `${language}-${country}`,
      });
    }
    return {
      ok: false,
      error: {
        code: 'ICC_DESCRIPTION_INVALID',
        severity: 'warning',
        message: 'ICC mluc tag has no readable text record.',
      },
    };
  }
  return {
    ok: false,
    error: {
      code: 'ICC_DESCRIPTION_UNSUPPORTED',
      severity: 'info',
      message: `ICC description type ${signature.value} is not decoded.`,
    },
  };
}

export interface JpegIccChunk {
  sequence: number;
  total: number;
  data: Uint8Array;
}

export function parseJpegIccChunk(payload: Uint8Array): Result<JpegIccChunk> {
  const header = JPEG_ICC_PROFILE_HEADER;
  if (payload.byteLength < header.length + 2) {
    return errorResult(
      'ICC_CHUNK_INVALID',
      'JPEG ICC_PROFILE payload is shorter than its header.'
    );
  }
  for (let index = 0; index < header.length; index += 1) {
    if (payload[index] !== header.charCodeAt(index)) {
      return errorResult(
        'ICC_CHUNK_INVALID',
        'JPEG ICC_PROFILE signature is missing.'
      );
    }
  }
  const sequence = payload[header.length]!;
  const total = payload[header.length + 1]!;
  if (
    sequence < 1 ||
    total < 1 ||
    sequence > total ||
    payload.byteLength <= header.length + 2
  ) {
    return errorResult(
      'ICC_CHUNK_INVALID',
      'JPEG ICC_PROFILE sequence or total is invalid.'
    );
  }
  return ok({
    sequence,
    total,
    data: payload.subarray(header.length + 2),
  });
}

export function reassembleJpegIccChunks(
  payloads: ReadonlyArray<Uint8Array>,
  limits: Limits = DEFAULT_LIMITS
): Result<Uint8Array> {
  if (payloads.length === 0) {
    return errorResult(
      'ICC_CHUNK_INVALID',
      'No JPEG ICC_PROFILE chunks were supplied.'
    );
  }
  const chunks: Array<JpegIccChunk> = [];
  let total = -1;
  for (const payload of payloads) {
    const parsed = parseJpegIccChunk(payload);
    if (!parsed.ok) {
      return parsed;
    }
    if (total === -1) {
      total = parsed.value.total;
    } else if (parsed.value.total !== total) {
      return errorResult(
        'ICC_CHUNK_INVALID',
        'JPEG ICC_PROFILE chunks disagree about the total.'
      );
    }
    chunks.push(parsed.value);
  }
  if (chunks.length !== total) {
    return errorResult(
      'ICC_CHUNK_INVALID',
      'JPEG ICC_PROFILE chunk sequence is incomplete.'
    );
  }
  chunks.sort((left, right) => left.sequence - right.sequence);
  let size = 0;
  for (let index = 0; index < chunks.length; index += 1) {
    if (chunks[index]!.sequence !== index + 1) {
      return errorResult(
        'ICC_CHUNK_INVALID',
        'JPEG ICC_PROFILE sequence numbers are not contiguous.'
      );
    }
    size += chunks[index]!.data.byteLength;
    if (size > limits.maxSingleDecodedValueBytes) {
      return errorResult(
        'LIMIT_EXCEEDED',
        'Reassembled ICC profile exceeds maxSingleDecodedValueBytes.'
      );
    }
  }
  const output = new Uint8Array(size);
  let cursor = 0;
  for (const chunk of chunks) {
    output.set(chunk.data, cursor);
    cursor += chunk.data.byteLength;
  }
  return ok(output);
}
