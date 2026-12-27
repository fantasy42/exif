import type {Diagnostic, Entry, Limits} from '../core/model.ts';
import type {ImageInspectionDraft} from './image-inspection.ts';

import {warning} from '../core/diagnostics.ts';

export interface JpegPreviewResource {
  id: string;
  label: string;
  mediaType?: string;
  bytes: Uint8Array;
}

export interface JpegCarrierContext {
  draft: ImageInspectionDraft;
  limits: Limits;
  subject: string;
  scopePrefix: string;
  fileBytes: Uint8Array;
  referencedRanges: Array<{start: number; end: number}>;
  inspectPreviewJpeg(resource: JpegPreviewResource): void;
  inspectEmbeddedJpeg(resource: JpegPreviewResource): void;
}

export function entryWarning(
  diagnostic: Diagnostic,
  subject: string,
  scope: string
): Diagnostic {
  return warning(diagnostic.code, diagnostic.message, {
    subject,
    scope,
    ...(diagnostic.path === undefined ? null : {path: diagnostic.path}),
  });
}

export function asciiBytes(value: string): Uint8Array {
  return Uint8Array.from(value, (character) => character.charCodeAt(0));
}

export function startsWithBytes(
  bytes: Uint8Array,
  prefix: string | Uint8Array
): boolean {
  const expected = typeof prefix === 'string' ? asciiBytes(prefix) : prefix;
  if (bytes.byteLength < expected.byteLength) {
    return false;
  }
  for (let index = 0; index < expected.byteLength; index += 1) {
    if (bytes[index] !== expected[index]) {
      return false;
    }
  }
  return true;
}

export function concatBytes(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const output = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    output.set(part, cursor);
    cursor += part.byteLength;
  }
  return output;
}

export function findEntry(
  draft: ImageInspectionDraft,
  subject: string,
  scope: string,
  key: string
): Entry | undefined {
  for (let index = draft.entries.length - 1; index >= 0; index -= 1) {
    const entry = draft.entries[index]!;
    if (
      entry.subject === subject &&
      entry.scope === scope &&
      entry.key === key
    ) {
      return entry;
    }
  }
  return undefined;
}
