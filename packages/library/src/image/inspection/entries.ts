import type {
  Diagnostic,
  Entry,
  Inspection,
  Occurrence,
} from '../../core/contracts/model.ts';
import type {ImageInspectionDraft} from './draft.ts';

import {warning} from '../../core/contracts/diagnostics.ts';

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

export function rootOccurrenceMap(
  inspection: Inspection
): Map<string, Occurrence> {
  const map = new Map<string, Occurrence>();
  for (const field of inspection.subjects[0]?.fields ?? []) {
    for (const occurrence of field.occurrences) {
      map.set(occurrence.id, occurrence);
    }
  }
  return map;
}

export function entryMap(inspection: Inspection): Map<string, Entry> {
  const map = new Map<string, Entry>();
  for (const entry of inspection.entries) {
    map.set(entry.id, entry);
  }
  return map;
}
