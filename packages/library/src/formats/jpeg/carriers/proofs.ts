import type {Limits, Result} from '../../../core/contracts/model.ts';
import type {JpegFile} from '../container/types.ts';
import type {JpegJumbfStore} from './jumbf.ts';

import {errorResult} from '../../../core/contracts/result.ts';
import {parseJpeg} from '../container/index.ts';
import {spliceJpeg} from '../container/write.ts';
import {collectJpegJumbfStores} from './jumbf.ts';

export const MANIFEST_INVALIDATED = 'MANIFEST_INVALIDATED';

export interface JpegProofStore {
  scope: string;
  store: JpegJumbfStore;
}

export function jpegProofStoreScope(
  scopePrefix: string,
  ordinal: number
): string {
  return `${scopePrefix}jpeg:app11:jumbf:${ordinal}`;
}

export function collectJpegProofStores(
  jpeg: JpegFile,
  scopePrefix: string,
  limits: Limits
): Array<JpegProofStore> {
  return collectJpegJumbfStores(jpeg, limits).map((store, index) => ({
    scope: jpegProofStoreScope(scopePrefix, index + 1),
    store,
  }));
}

export function removeJpegProofStoresFromBytes(
  bytes: Uint8Array,
  scopePrefix: string,
  scopes: ReadonlySet<string>,
  limits: Limits
): Result<Uint8Array> {
  const parsed = parseJpeg(bytes, limits);
  if (!parsed.ok) {
    return parsed;
  }
  const stores = collectJpegProofStores(
    parsed.value,
    scopePrefix,
    limits
  ).filter((entry) => scopes.has(entry.scope));
  if (stores.length === 0) {
    return errorResult(
      'TARGET_INVALID',
      'The proof store does not exist in this carrier.'
    );
  }
  const edits = stores.flatMap((entry) =>
    [...new Set(entry.store.markerIndexes)].map((index) => ({
      op: 'remove' as const,
      index,
    }))
  );
  return spliceJpeg(bytes, edits, limits);
}
