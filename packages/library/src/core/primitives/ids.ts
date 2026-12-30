import type {FieldId} from '../fields/registry.ts';

import {LIBRARY_VERSION} from '../../version.ts';
import {encodeUtf8} from '../values/index.ts';
import {canonicalJson} from './canonical.ts';
import {sha256Hex} from './sha256.ts';

/**
 * Canonical-location ids depend on library version, subject, field and the
 * adapter's stable location string, never on byte offsets or input digests.
 * `part` distinguishes several atoms in the same location (for example a
 * language item) without exposing its display text in the id.
 */
export function makeOccurrenceId(
  subject: string,
  field: FieldId,
  location: string,
  part?: string
): string {
  const digest = sha256Hex(
    encodeUtf8(
      canonicalJson({
        libraryVersion: LIBRARY_VERSION,
        subject,
        field,
        location,
        ...(part === undefined ? null : {part}),
      })
    )
  );
  return `occ_${digest}`;
}

export function makeEntryId(
  subject: string,
  scope: string,
  family: string,
  key: string,
  part?: string
): string {
  const digest = sha256Hex(
    encodeUtf8(
      canonicalJson({
        libraryVersion: LIBRARY_VERSION,
        subject,
        scope,
        family,
        key,
        ...(part === undefined ? null : {part}),
      })
    )
  );
  return `entry_${digest}`;
}

export function makeProofId(subject: string, scope: string): string {
  const digest = sha256Hex(
    encodeUtf8(
      canonicalJson({
        libraryVersion: LIBRARY_VERSION,
        subject,
        scope,
      })
    )
  );
  return `proof_${digest}`;
}
