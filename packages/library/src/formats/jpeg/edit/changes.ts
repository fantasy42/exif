import type {
  Change,
  EditRequest,
  Occurrence,
  PlannedOperation,
  Result,
  TypedValue,
} from '../../../core/contracts/model.ts';
import type {FieldDefinition} from '../../../core/fields/registry.ts';
import type {JpegUnitStructure} from './structure.ts';

import {errorResult, ok} from '../../../core/contracts/result.ts';
import {typedValuesEqual} from '../../../core/planning/plan.ts';
import {
  coordinateToExifParts,
  parseExifCoordinate,
} from '../../../core/values/coordinate.ts';
import {resolveExifAddHome} from './exif-carriers.ts';

export function valuesEquivalent(
  definition: {valueKind: string},
  current: TypedValue | null,
  requested: TypedValue
): boolean {
  if (typedValuesEqual(current, requested)) {
    return true;
  }
  if (
    current?.kind === 'measure' &&
    requested.kind === 'measure' &&
    current.unit === requested.unit &&
    (current.derived === true || requested.derived === true)
  ) {
    const scale = Math.max(
      1,
      Math.abs(current.value),
      Math.abs(requested.value)
    );
    if (Math.abs(current.value - requested.value) <= scale * 1e-11) {
      return true;
    }
  }
  if (
    definition.valueKind === 'coordinate' &&
    current?.kind === 'coordinate' &&
    requested.kind === 'coordinate' &&
    current.axis === requested.axis
  ) {
    const parts = coordinateToExifParts(requested);
    if (!parts.ok) {
      return false;
    }
    const parsed = parseExifCoordinate(
      parts.value.degrees,
      parts.value.reference,
      requested.axis
    );
    return parsed.value !== null && typedValuesEqual(current, parsed.value);
  }
  return false;
}

export function effectiveValue(
  definition: FieldDefinition,
  occurrence: Occurrence,
  requested: TypedValue
): Result<TypedValue> {
  if (requested.kind === 'text' && occurrence.value?.kind === 'text') {
    if (
      requested.lang !== undefined &&
      requested.lang !== occurrence.value.lang
    ) {
      return errorResult(
        'VALUE_NOT_REPRESENTABLE',
        'The requested language conflicts with this occurrence.'
      );
    }
    if (requested.lang === undefined && occurrence.value.lang !== undefined) {
      return ok({...requested, lang: occurrence.value.lang});
    }
    return ok(requested);
  }
  if (
    requested.kind === 'text-list' &&
    occurrence.value?.kind === 'text-list'
  ) {
    const items = [];
    for (const [index, item] of requested.items.entries()) {
      const existing = occurrence.value.items[index];
      if (
        item.lang !== undefined &&
        existing !== undefined &&
        item.lang !== existing.lang
      ) {
        return errorResult(
          'VALUE_NOT_REPRESENTABLE',
          'The requested language conflicts with this occurrence.'
        );
      }
      if (item.lang === undefined && existing?.lang !== undefined) {
        items.push({...item, lang: existing.lang});
      } else {
        items.push(item);
      }
    }
    void definition;
    return ok({kind: 'text-list', items});
  }
  return ok(requested);
}

export function buildPreviewChildRequest(
  request: EditRequest,
  operations: Array<PlannedOperation>,
  slotId: string,
  occurrences: ReadonlyMap<string, Occurrence>
): EditRequest {
  const changes: Array<Change> = [];
  const byChange = new Map<number, Array<string>>();
  for (const operation of operations) {
    if (operation.outcome !== 'replace' && operation.outcome !== 'remove') {
      continue;
    }
    const occurrence =
      operation.occurrence === undefined
        ? undefined
        : occurrences.get(operation.occurrence);
    if (!occurrence || !occurrence.scope.startsWith(`${slotId}/`)) {
      continue;
    }
    const list = byChange.get(operation.change) ?? [];
    if (operation.occurrence !== undefined) {
      list.push(operation.occurrence);
    }
    byChange.set(operation.change, list);
  }
  const indexes = [...byChange.keys()].sort((left, right) => left - right);
  for (const changeIndex of indexes) {
    const parentChange = request.changes[changeIndex];
    const ids = byChange.get(changeIndex);
    if (!parentChange || !ids || ids.length === 0) {
      continue;
    }
    if (parentChange.op === 'set') {
      changes.push({
        op: 'set',
        subject: 'root',
        field: parentChange.field,
        value: parentChange.value,
        targets: {mode: 'only', occurrences: ids},
      });
    } else if (parentChange.op === 'delete') {
      changes.push({
        op: 'delete',
        subject: 'root',
        field: parentChange.field,
        targets: {mode: 'only', occurrences: ids},
      });
    }
  }
  return {changes};
}

export function operationAddScope(
  definition: FieldDefinition,
  structure: JpegUnitStructure,
  scopePrefix: string
): Result<string> {
  if (definition.image.primaryFamily === 'exif') {
    const rootCarriers = structure.exifCarriers.filter(
      (carrier) => carrier.rootApp1
    );
    const home = resolveExifAddHome(definition, rootCarriers, scopePrefix);
    if (!home.ok) {
      return errorResult(home.error.code, home.error.message);
    }
    return ok(home.value.ifdScope);
  }
  if (definition.image.primaryFamily === 'xmp') {
    const standard = structure.xmpCarriers.find(
      (carrier) => carrier.kind === 'standard'
    );
    return ok(standard?.scope ?? `${scopePrefix}jpeg:app1:xmp:1`);
  }
  return errorResult(
    'OPERATION_UNSUPPORTED',
    `Field ${definition.id} has no default add home.`
  );
}
