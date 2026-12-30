import type {IptcDataset} from '../../../codecs/iptc/index.ts';
import type {
  Diagnostic,
  Entry,
  Limits,
  Occurrence,
  PlannedOperation,
  Result,
  TemporalValue,
} from '../../../core/contracts/model.ts';
import type {FieldDefinition} from '../../../core/fields/registry.ts';

import {
  IPTC_CODED_CHARACTER_SET_UTF8,
  encodeIptcText,
  iptcCodedCharacterSet,
  serializeIptcIim,
} from '../../../codecs/iptc/index.ts';
import {error} from '../../../core/contracts/diagnostics.ts';
import {errorResult, ok} from '../../../core/contracts/result.ts';
import {getFieldDefinition} from '../../../core/fields/registry.ts';
import {makeEntryId} from '../../../core/primitives/ids.ts';

export interface IptcCarrierWriteInput {
  scope: string;
  datasets: ReadonlyArray<IptcDataset>;
  operations: ReadonlyArray<{index: number; operation: PlannedOperation}>;
  occurrences: ReadonlyMap<string, Occurrence>;
  entries: ReadonlyMap<string, Entry>;
  limits: Limits;
}

export interface IptcCarrierWriteResult {
  resourceData: Uint8Array;
  operationErrors: Map<number, Diagnostic>;
  changed: boolean;
}

interface WorkingDataset {
  record: number;
  dataset: number;
  data: Uint8Array;
  originIndex?: number;
}

function isAscii(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) > 0x7f) {
      return false;
    }
  }
  return true;
}

function pad2(value: number): string {
  return value.toString().padStart(2, '0');
}

function pad4(value: number): string {
  return value.toString().padStart(4, '0');
}

function encodeTemporal(
  value: TemporalValue,
  includeTime: boolean
): Result<{date: Uint8Array; time?: Uint8Array}> {
  if (
    !value.includesDate ||
    value.year === undefined ||
    value.month === undefined ||
    value.day === undefined
  ) {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      'IPTC DateCreated needs a complete calendar date.'
    );
  }
  if (includeTime !== value.includesTime) {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      'IPTC date and time datasets do not match the requested precision.'
    );
  }
  const dateText = `${pad4(value.year)}${pad2(value.month)}${pad2(value.day)}`;
  const encoder = new TextEncoder();
  if (!value.includesTime) {
    if (value.zone !== 'floating' && value.zone !== 'unknown') {
      return errorResult(
        'VALUE_NOT_REPRESENTABLE',
        'IPTC DateCreated without a time has no time zone.'
      );
    }
    return ok({date: encoder.encode(dateText)});
  }
  if (
    value.hour === undefined ||
    value.minute === undefined ||
    value.second === undefined
  ) {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      'IPTC TimeCreated needs hour, minute and second.'
    );
  }
  if (value.fractionalSecond !== undefined) {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      'IPTC TimeCreated has no subsecond field.'
    );
  }
  let zone = '';
  if (value.zone === 'stated') {
    if (value.utcOffsetMinutes === null) {
      return errorResult(
        'VALUE_NOT_REPRESENTABLE',
        'Stated IPTC time needs an offset.'
      );
    }
    const offset = value.utcOffsetMinutes;
    const sign = offset < 0 ? '-' : '+';
    const absolute = Math.abs(offset);
    zone = `${sign}${pad2(Math.floor(absolute / 60))}${pad2(absolute % 60)}`;
  } else if (value.zone !== 'floating') {
    return errorResult(
      'VALUE_NOT_REPRESENTABLE',
      'IPTC TimeCreated cannot represent this time zone.'
    );
  }
  const timeText = `${pad2(value.hour)}${pad2(value.minute)}${pad2(value.second)}${zone}`;
  return ok({
    date: encoder.encode(dateText),
    time: encoder.encode(timeText),
  });
}

function originalEntryIds(
  input: IptcCarrierWriteInput,
  occurrence: Occurrence
): Map<number, string> {
  const ids = new Map<number, string>();
  input.datasets.forEach((dataset, index) => {
    ids.set(
      index,
      makeEntryId(
        occurrence.subject,
        input.scope,
        'iptc',
        `iptc:${dataset.record}:${dataset.dataset}`,
        `dataset:${index}`
      )
    );
  });
  return ids;
}

function mapOriginalIndexes(
  input: IptcCarrierWriteInput,
  occurrence: Occurrence
): Array<number> {
  const wanted = new Set(occurrence.entries);
  const indexes: Array<number> = [];
  for (const [index, id] of originalEntryIds(input, occurrence)) {
    if (wanted.has(id)) {
      indexes.push(index);
    }
  }
  return indexes.sort((left, right) => left - right);
}

function currentCharset(working: ReadonlyArray<WorkingDataset>) {
  return iptcCodedCharacterSet(
    working.map((dataset) => ({
      record: dataset.record,
      dataset: dataset.dataset,
      data: dataset.data,
      offset: 0,
    }))
  );
}

function makeUtf8(working: Array<WorkingDataset>): void {
  const declarationIndex = working.findIndex(
    (dataset) => dataset.record === 1 && dataset.dataset === 90
  );
  const existing =
    declarationIndex === -1 ? undefined : working[declarationIndex];
  const declaration: WorkingDataset = {
    record: 1,
    dataset: 90,
    data: IPTC_CODED_CHARACTER_SET_UTF8.slice(),
    ...(existing?.originIndex === undefined
      ? null
      : {originIndex: existing.originIndex}),
  };
  if (declarationIndex !== -1) {
    working.splice(declarationIndex, 1);
  }
  working.unshift(declaration);
}

function requireTextItems(
  definition: FieldDefinition,
  value: PlannedOperation['value']
): Result<Array<string>> {
  if (definition.valueKind === 'text') {
    if (value?.kind !== 'text' || value.lang !== undefined) {
      return errorResult(
        'VALUE_NOT_REPRESENTABLE',
        'IPTC text has no language tag.'
      );
    }
    return ok([value.text]);
  }
  if (value?.kind !== 'text-list') {
    return errorResult('VALUE_INVALID', 'IPTC text-list requires a list.');
  }
  const items: Array<string> = [];
  for (const item of value.items) {
    if (item.lang !== undefined) {
      return errorResult(
        'VALUE_NOT_REPRESENTABLE',
        'IPTC text has no language tag.'
      );
    }
    items.push(item.text);
  }
  return ok(items);
}

export function writeIptcCarrier(
  input: IptcCarrierWriteInput
): Result<IptcCarrierWriteResult> {
  const working: Array<WorkingDataset> = input.datasets.map(
    (dataset, index) => ({
      record: dataset.record,
      dataset: dataset.dataset,
      data: dataset.data.slice(),
      originIndex: index,
    })
  );
  const operationErrors = new Map<number, Diagnostic>();
  let changed = false;
  for (const {index, operation} of input.operations) {
    if (operation.field === undefined) {
      operationErrors.set(
        index,
        error('TARGET_INVALID', 'IPTC operation has no field.')
      );
      continue;
    }
    const definition = getFieldDefinition(operation.field);
    if (!definition) {
      operationErrors.set(
        index,
        error('OPERATION_UNSUPPORTED', 'Field is not in the registry.')
      );
      continue;
    }
    if (operation.outcome === 'add') {
      operationErrors.set(
        index,
        error(
          'OPERATION_UNSUPPORTED',
          'IPTC has no image field add home in this build.'
        )
      );
      continue;
    }
    if (operation.occurrence === undefined) {
      operationErrors.set(
        index,
        error('TARGET_INVALID', 'IPTC operation has no occurrence.')
      );
      continue;
    }
    const occurrence = input.occurrences.get(operation.occurrence);
    if (!occurrence) {
      operationErrors.set(
        index,
        error('TARGET_INVALID', 'IPTC occurrence does not exist.')
      );
      continue;
    }
    const originalIndexes = mapOriginalIndexes(input, occurrence);
    const currentTargets = (): Array<number> =>
      originalIndexes.flatMap((originalIndex) => {
        const found = working.findIndex(
          (dataset) => dataset.originIndex === originalIndex
        );
        return found === -1 ? [] : [found];
      });
    const targets = currentTargets();
    if (targets.length === 0) {
      operationErrors.set(
        index,
        error('TARGET_INVALID', 'IPTC dataset no longer exists.')
      );
      continue;
    }
    if (operation.outcome === 'remove') {
      const removeSet = new Set(targets);
      for (let position = working.length - 1; position >= 0; position -= 1) {
        if (removeSet.has(position)) {
          working.splice(position, 1);
        }
      }
      changed = true;
      continue;
    }
    const value = operation.value;
    if (value === undefined) {
      operationErrors.set(
        index,
        error('VALUE_INVALID', 'IPTC replace needs a value.')
      );
      continue;
    }
    if (definition.id === 'date.created') {
      if (value.kind !== 'temporal' || originalIndexes.length === 0) {
        operationErrors.set(
          index,
          error('VALUE_INVALID', 'IPTC DateCreated requires a temporal value.')
        );
        continue;
      }
      const dateIndexes = originalIndexes.filter(
        (originalIndex) => input.datasets[originalIndex]?.dataset === 55
      );
      const timeIndexes = originalIndexes.filter(
        (originalIndex) => input.datasets[originalIndex]?.dataset === 60
      );
      const dateIndex = dateIndexes[0];
      if (dateIndex === undefined) {
        operationErrors.set(
          index,
          error(
            'VALUE_NOT_REPRESENTABLE',
            'IPTC DateCreated occurrence has no date dataset.'
          )
        );
        continue;
      }
      if (dateIndexes.length > 1 || timeIndexes.length > 1) {
        operationErrors.set(
          index,
          error(
            'VALUE_NOT_REPRESENTABLE',
            'IPTC DateCreated has ambiguous repeated datasets.'
          )
        );
        continue;
      }
      if (!value.includesTime && timeIndexes.length > 0) {
        const encoded = encodeTemporal(value, false);
        if (!encoded.ok) {
          operationErrors.set(index, encoded.error);
          continue;
        }
        const datePosition = working.findIndex(
          (dataset) => dataset.originIndex === dateIndex
        );
        const timePosition =
          timeIndexes[0] === undefined
            ? -1
            : working.findIndex(
                (dataset) => dataset.originIndex === timeIndexes[0]
              );
        if (datePosition === -1 || timePosition === -1) {
          operationErrors.set(
            index,
            error('TARGET_INVALID', 'IPTC date/time dataset is missing.')
          );
          continue;
        }
        working[datePosition]!.data = encoded.value.date;
        working.splice(timePosition, 1);
        changed = true;
        continue;
      }
      if (value.includesTime) {
        const existingTime = working.some(
          (dataset) => dataset.record === 2 && dataset.dataset === 60
        );
        if (!existingTime && timeIndexes.length !== 0) {
          operationErrors.set(
            index,
            error(
              'VALUE_NOT_REPRESENTABLE',
              'IPTC DateCreated time dataset is missing.'
            )
          );
          continue;
        }
        if (timeIndexes.length === 0 && existingTime) {
          operationErrors.set(
            index,
            error(
              'VALUE_NOT_REPRESENTABLE',
              'Adding IPTC TimeCreated beside an unrelated time dataset is ambiguous.'
            )
          );
          continue;
        }
      }
      const encoded = encodeTemporal(value, value.includesTime);
      if (!encoded.ok) {
        operationErrors.set(index, encoded.error);
        continue;
      }
      const datePosition = working.findIndex(
        (dataset) => dataset.originIndex === dateIndex
      );
      if (datePosition === -1) {
        operationErrors.set(
          index,
          error('TARGET_INVALID', 'IPTC date dataset is missing.')
        );
        continue;
      }
      working[datePosition]!.data = encoded.value.date;
      if (value.includesTime && encoded.value.time !== undefined) {
        const timePosition =
          timeIndexes[0] === undefined
            ? -1
            : working.findIndex(
                (dataset) => dataset.originIndex === timeIndexes[0]
              );
        if (timePosition !== -1) {
          working[timePosition]!.data = encoded.value.time;
        } else {
          working.splice(datePosition + 1, 0, {
            record: 2,
            dataset: 60,
            data: encoded.value.time,
          });
        }
      }
      changed = true;
      continue;
    }
    if (definition.id === 'technical.bitsPerChannel') {
      operationErrors.set(
        index,
        error(
          'STRUCTURAL_READ_ONLY',
          'Structural bits-per-channel values are read-only.'
        )
      );
      continue;
    }
    const texts = requireTextItems(definition, value);
    if (!texts.ok) {
      operationErrors.set(index, texts.error);
      continue;
    }
    const charset = currentCharset(working);
    if (charset === 'unsupported') {
      operationErrors.set(
        index,
        error(
          'TEXT_ENCODING_INVALID',
          'IPTC CodedCharacterSet declares an unsupported character encoding.'
        )
      );
      continue;
    }
    const needsUtf8 =
      charset === 'utf8' || texts.value.some((text) => !isAscii(text));
    const encoded: Array<Uint8Array> = [];
    let encodingError: Diagnostic | undefined;
    for (const text of texts.value) {
      const result = encodeIptcText(text, needsUtf8 ? 'utf8' : 'iso646');
      if (!result.ok) {
        encodingError = result.error;
        break;
      }
      encoded.push(result.value);
    }
    if (encodingError) {
      operationErrors.set(index, encodingError);
      continue;
    }
    if (needsUtf8) {
      makeUtf8(working);
    }
    const encodingTargets = currentTargets();
    if (definition.valueKind === 'text-list') {
      const firstTarget = encodingTargets[0]!;
      const record = working[firstTarget]!.record;
      const dataset = working[firstTarget]!.dataset;
      const removeSet = new Set(encodingTargets.slice(1));
      const replacement = encoded.map((data) => ({
        record,
        dataset,
        data,
      }));
      for (let position = working.length - 1; position >= 1; position -= 1) {
        if (removeSet.has(position)) {
          working.splice(position, 1);
        }
      }
      working.splice(encodingTargets[0]!, 1, ...replacement);
      changed = true;
      continue;
    }
    if (encoded.length !== 1 || encodingTargets.length !== 1) {
      operationErrors.set(
        index,
        error(
          'VALUE_NOT_REPRESENTABLE',
          'IPTC scalar text requires one dataset.'
        )
      );
      continue;
    }
    working[encodingTargets[0]!]!.data = encoded[0]!;
    changed = true;
  }
  const serialized = serializeIptcIim(
    working.map((dataset) => ({
      record: dataset.record,
      dataset: dataset.dataset,
      data: dataset.data,
    }))
  );
  if (!serialized.ok) {
    return serialized;
  }
  return ok({
    resourceData: serialized.value,
    operationErrors,
    changed,
  });
}
