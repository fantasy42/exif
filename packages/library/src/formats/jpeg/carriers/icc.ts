import type {Limits, Result} from '../../../core/contracts/model.ts';

import {errorResult, ok} from '../../../core/contracts/result.ts';
import {DEFAULT_LIMITS} from '../../../core/primitives/limits.ts';

export const JPEG_ICC_PROFILE_HEADER = 'ICC_PROFILE\u0000';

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
