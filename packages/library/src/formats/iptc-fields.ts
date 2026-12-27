import type {Diagnostic, Entry, TextValue, TypedValue} from '../core/model.ts';
import type {IptcDataset} from '../codecs/iptc-photoshop.ts';
import type {ImageInspectionDraft} from './image-inspection.ts';

import {decodeIptcText} from '../codecs/iptc-photoshop.ts';
import {error, warning} from '../core/diagnostics.ts';
import {decodeAscii} from '../core/values.ts';
import {IMAGE_FIELD_DEFINITIONS} from './image-inspection.ts';
import {parseIptcTemporal} from './image-value-codecs.ts';

interface IptcDatasetEntry {
  dataset: IptcDataset;
  entry: Entry;
  index: number;
}

function entryWarning(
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

function datasetAscii(dataset: IptcDataset): string | null {
  const decoded = decodeAscii(dataset.data);
  return decoded.ok ? decoded.value : null;
}

export interface ReadIptcCarrierInput {
  draft: ImageInspectionDraft;
  subject: string;
  carrierScope: string;
  datasets: ReadonlyArray<IptcDataset>;
}

export function readIptcCarrier(input: ReadIptcCarrierInput): void {
  const {draft, subject, carrierScope, datasets} = input;
  const mappedKeys = new Set<string>();
  for (const definition of IMAGE_FIELD_DEFINITIONS) {
    for (const mapping of definition.iptc ?? []) {
      mappedKeys.add(`${mapping.record}:${mapping.dataset}`);
    }
  }
  const entries: Array<IptcDatasetEntry> = datasets.map((dataset, index) => {
    const key = `${dataset.record}:${dataset.dataset}`;
    const mapped = mappedKeys.has(key);
    const entry = draft.addEntry({
      subject,
      scope: carrierScope,
      family: 'iptc',
      key: `iptc:${key}`,
      part: `dataset:${index}`,
      raw: {
        type: 'iptc.dataset',
        data: {record: dataset.record, dataset: dataset.dataset},
        bytes: dataset.data.slice(),
      },
      role: 'metadata',
      editable: mapped,
      deletable: mapped,
    });
    return {dataset, entry, index};
  });
  const matching = (record: number, dataset: number): Array<IptcDatasetEntry> =>
    entries.filter(
      (candidate) =>
        candidate.dataset.record === record &&
        candidate.dataset.dataset === dataset
    );

  const applyTextEntry = (
    candidate: IptcDatasetEntry,
    value: TypedValue | null,
    diagnostic: Diagnostic | null
  ): void => {
    if (diagnostic !== null) {
      candidate.entry.value = null;
      candidate.entry.valueState = 'invalid';
      candidate.entry.diagnostics.push(
        entryWarning(diagnostic, subject, carrierScope)
      );
    } else if (value !== null) {
      candidate.entry.value = value;
      candidate.entry.valueState = 'known';
    }
  };

  for (const definition of IMAGE_FIELD_DEFINITIONS) {
    if ((definition.iptc?.length ?? 0) === 0) {
      continue;
    }
    if (definition.id === 'date.created') {
      const dateEntries = matching(2, 55);
      const timeEntries = matching(2, 60);
      if (dateEntries.length === 1 && timeEntries.length === 1) {
        const dateEntry = dateEntries[0]!;
        const timeEntry = timeEntries[0]!;
        const dateText = datasetAscii(dateEntry.dataset);
        const timeText = datasetAscii(timeEntry.dataset);
        const parsed =
          dateText === null || timeText === null
            ? {
                value: null,
                state: 'invalid' as const,
                diagnostics: [
                  error(
                    'TEMPORAL_INVALID',
                    'IPTC date or time dataset is not ASCII.'
                  ),
                ],
              }
            : parseIptcTemporal(dateText, timeText);
        for (const diagnostic of parsed.diagnostics) {
          dateEntry.entry.diagnostics.push(
            entryWarning(diagnostic, subject, carrierScope)
          );
        }
        draft.addOccurrence({
          subject,
          field: definition.id,
          valueKind: definition.valueKind,
          location: `${carrierScope}/iptc/2:55`,
          scope: carrierScope,
          entries: [dateEntry.entry.id, timeEntry.entry.id],
          value: parsed.value,
          state: parsed.state,
          editable: true,
          deletable: true,
        });
        continue;
      }
      for (const timeEntry of timeEntries) {
        const timeText = datasetAscii(timeEntry.dataset);
        const parsed =
          timeText === null
            ? {
                value: null,
                state: 'invalid' as const,
                diagnostics: [
                  error('TEMPORAL_INVALID', 'IPTC time dataset is not ASCII.'),
                ],
              }
            : parseIptcTemporal(null, timeText);
        for (const diagnostic of parsed.diagnostics) {
          timeEntry.entry.diagnostics.push(
            entryWarning(diagnostic, subject, carrierScope)
          );
        }
        draft.addOccurrence({
          subject,
          field: definition.id,
          valueKind: definition.valueKind,
          location: `${carrierScope}/iptc/2:60`,
          ...(timeEntries.length > 1
            ? {part: `dataset:${timeEntries.indexOf(timeEntry)}`}
            : null),
          scope: carrierScope,
          entries: [timeEntry.entry.id],
          value: parsed.value,
          state: parsed.state,
          editable: true,
          deletable: true,
        });
      }
      for (const dateEntry of dateEntries) {
        const dateText = datasetAscii(dateEntry.dataset);
        const parsed =
          dateText === null
            ? {
                value: null,
                state: 'invalid' as const,
                diagnostics: [
                  error('TEMPORAL_INVALID', 'IPTC date dataset is not ASCII.'),
                ],
              }
            : parseIptcTemporal(dateText, null);
        for (const diagnostic of parsed.diagnostics) {
          dateEntry.entry.diagnostics.push(
            entryWarning(diagnostic, subject, carrierScope)
          );
        }
        draft.addOccurrence({
          subject,
          field: definition.id,
          valueKind: definition.valueKind,
          location: `${carrierScope}/iptc/2:55`,
          ...(dateEntries.length > 1
            ? {part: `dataset:${dateEntries.indexOf(dateEntry)}`}
            : null),
          scope: carrierScope,
          entries: [dateEntry.entry.id],
          value: parsed.value,
          state: parsed.state,
          editable: true,
          deletable: true,
        });
      }
      continue;
    }
    for (const mapping of definition.iptc ?? []) {
      const matches = matching(mapping.record, mapping.dataset);
      if (matches.length === 0) {
        continue;
      }
      if (definition.valueKind === 'text-list') {
        const decodedItems: Array<TextValue> = [];
        const entryIds = matches.map((candidate) => candidate.entry.id);
        let invalid = false;
        for (const candidate of matches) {
          const decoded = decodeIptcText(datasets, candidate.dataset.data);
          if (!decoded.ok) {
            invalid = true;
            applyTextEntry(candidate, null, decoded.error);
            continue;
          }
          applyTextEntry(candidate, decoded.value, null);
          decodedItems.push({
            kind: 'text',
            text: decoded.value.text,
            ...(decoded.value.lang === undefined
              ? null
              : {lang: decoded.value.lang}),
          });
        }
        draft.addOccurrence({
          subject,
          field: definition.id,
          valueKind: definition.valueKind,
          location: `${carrierScope}/iptc/${mapping.record}:${mapping.dataset}`,
          ...(matches.length > 1 ? {part: 'datasets'} : null),
          scope: carrierScope,
          entries: entryIds,
          value: invalid ? null : {kind: 'text-list', items: decodedItems},
          state: invalid ? 'invalid' : 'known',
          editable: true,
          deletable: true,
        });
        continue;
      }
      if (definition.valueKind === 'text') {
        matches.forEach((candidate, matchIndex) => {
          const decoded = decodeIptcText(datasets, candidate.dataset.data);
          applyTextEntry(
            candidate,
            decoded.ok ? decoded.value : null,
            decoded.ok ? null : decoded.error
          );
          draft.addOccurrence({
            subject,
            field: definition.id,
            valueKind: definition.valueKind,
            location: `${carrierScope}/iptc/${mapping.record}:${mapping.dataset}`,
            ...(matches.length > 1 ? {part: `dataset:${matchIndex}`} : null),
            scope: carrierScope,
            entries: [candidate.entry.id],
            value: decoded.ok ? decoded.value : null,
            state: decoded.ok ? 'known' : 'invalid',
            editable: true,
            deletable: true,
          });
        });
        continue;
      }
      if (definition.valueKind === 'temporal') {
        matches.forEach((candidate, matchIndex) => {
          const text = datasetAscii(candidate.dataset);
          const parsed =
            text === null
              ? {
                  value: null,
                  state: 'invalid' as const,
                  diagnostics: [
                    error(
                      'TEMPORAL_INVALID',
                      'IPTC temporal dataset is not ASCII.'
                    ),
                  ],
                }
              : parseIptcTemporal(text, null);
          for (const diagnostic of parsed.diagnostics) {
            candidate.entry.diagnostics.push(
              entryWarning(diagnostic, subject, carrierScope)
            );
          }
          draft.addOccurrence({
            subject,
            field: definition.id,
            valueKind: definition.valueKind,
            location: `${carrierScope}/iptc/${mapping.record}:${mapping.dataset}`,
            ...(matches.length > 1 ? {part: `dataset:${matchIndex}`} : null),
            scope: carrierScope,
            entries: [candidate.entry.id],
            value: parsed.value,
            state: parsed.state,
            editable: true,
            deletable: true,
          });
        });
      }
    }
  }
}
