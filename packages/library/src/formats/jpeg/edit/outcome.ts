import type {
  AppliedChange,
  Inspection,
  PlannedOperation,
  TypedValue,
} from '../../../core/contracts/model.ts';
import type {FieldDefinition} from '../../../core/fields/registry.ts';

import {getFieldDefinition} from '../../../core/fields/registry.ts';
import {typedValuesEqual} from '../../../core/planning/plan.ts';
import {canonicalJson} from '../../../core/primitives/canonical.ts';
import {
  coordinateToExifParts,
  parseExifCoordinate,
} from '../../../core/values/coordinate.ts';

export function appliedOutcome(
  outcome: PlannedOperation['outcome']
): AppliedChange['outcome'] | null {
  switch (outcome) {
    case 'add':
      return 'added';
    case 'replace':
      return 'replaced';
    case 'remove':
      return 'removed';
    case 'unchanged':
      return 'unchanged';
    case 'excluded':
      return 'excluded';
    case 'remaining':
      return 'remaining';
    case 'blocked':
      return null;
  }
}

export function writtenValueMatches(
  definition: FieldDefinition,
  actual: TypedValue | null,
  requested: TypedValue | undefined
): boolean {
  if (requested === undefined) {
    return false;
  }
  if (typedValuesEqual(actual, requested)) {
    return true;
  }
  if (
    actual?.kind === 'measure' &&
    requested.kind === 'measure' &&
    actual.unit === requested.unit &&
    (actual.derived === true || requested.derived === true)
  ) {
    const scale = Math.max(
      1,
      Math.abs(actual.value),
      Math.abs(requested.value)
    );
    if (Math.abs(actual.value - requested.value) <= scale * 1e-11) {
      return true;
    }
  }
  if (
    definition.valueKind === 'coordinate' &&
    actual?.kind === 'coordinate' &&
    requested.kind === 'coordinate' &&
    actual.axis === requested.axis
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
    return parsed.value !== null && typedValuesEqual(actual, parsed.value);
  }
  return false;
}

export function fieldSignature(view: {
  occurrences: ReadonlyArray<{
    value: TypedValue | null;
    state: string;
  }>;
}): string {
  return view.occurrences
    .map((occurrence) =>
      canonicalJson({value: occurrence.value, state: occurrence.state})
    )
    .sort()
    .join('|');
}

export function rootFields(inspection: Inspection) {
  return inspection.subjects[0]?.fields ?? [];
}

export function findOccurrenceById(
  inspection: Inspection,
  id: string
):
  | Inspection['subjects'][number]['fields'][number]['occurrences'][number]
  | undefined {
  for (const view of rootFields(inspection)) {
    const found = view.occurrences.find((occurrence) => occurrence.id === id);
    if (found) {
      return found;
    }
  }
  return undefined;
}

export function findAddedOccurrence(
  inspection: Inspection,
  operation: PlannedOperation
):
  | Inspection['subjects'][number]['fields'][number]['occurrences'][number]
  | undefined {
  if (operation.field === undefined || operation.value === undefined) {
    return undefined;
  }
  const definition = getFieldDefinition(operation.field);
  if (!definition) {
    return undefined;
  }
  const view = rootFields(inspection).find(
    (candidate) => candidate.field === operation.field
  );
  if (!view) {
    return undefined;
  }
  const matching = view.occurrences.filter((occurrence) =>
    writtenValueMatches(definition, occurrence.value, operation.value)
  );
  return (
    matching.find(
      (occurrence) =>
        operation.scope === undefined || occurrence.scope === operation.scope
    ) ?? matching[0]
  );
}
