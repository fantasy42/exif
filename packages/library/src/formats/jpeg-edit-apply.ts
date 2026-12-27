import type {JpegFile} from '../codecs/jpeg-types.ts';
import type {
  AppliedChange,
  EditPlan,
  Inspection,
  PlannedOperation,
  Result,
  TypedValue,
  WriteReport,
} from '../core/model.ts';
import type {ApplyDraft, PlanContext} from '../core/adapter.ts';
import type {FieldDefinition, FieldId} from '../core/registry.ts';

import {canonicalJson} from '../core/canonical.ts';
import {
  coordinateToExifParts,
  parseExifCoordinate,
} from '../core/coordinate-values.ts';
import {makeOccurrenceId} from '../core/ids.ts';
import {typedValuesEqual} from '../core/planning.ts';
import {getFieldDefinition} from '../core/registry.ts';
import {errorResult, ok} from '../core/result.ts';
import {parseJpeg} from '../codecs/jpeg.ts';
import {JPEG_MARKER_APP1} from '../codecs/jpeg-types.ts';
import {hexTag} from './exif-fields.ts';
import {inspectJpeg} from './jpeg-inspect.ts';
import {collectRootExifCarriers} from './jpeg-exif-carriers.ts';
import {compileJpegExifEdits} from './jpeg-exif-compile.ts';
import {buildJpegExifOutput} from './jpeg-exif-output.ts';
import {startsWithBytes} from './jpeg-carrier-types.ts';

const EXIF_HEADER = 'Exif\u0000\u0000';

function isRootExifMarker(marker: {
  marker: number;
  hasLength: boolean;
  payload: Uint8Array;
}): boolean {
  return (
    marker.marker === JPEG_MARKER_APP1 &&
    marker.hasLength &&
    startsWithBytes(marker.payload, EXIF_HEADER)
  );
}

function stripRootExifSegments(bytes: Uint8Array, jpeg: JpegFile): Uint8Array {
  const parts: Array<Uint8Array> = [];
  let cursor = 0;
  for (const marker of jpeg.markers) {
    if (!isRootExifMarker(marker)) {
      continue;
    }
    parts.push(bytes.subarray(cursor, marker.start));
    cursor = marker.end;
  }
  parts.push(bytes.subarray(cursor));
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

function allocateAddOccurrenceId(
  operation: PlannedOperation
): string | undefined {
  if (operation.field === undefined || operation.scope === undefined) {
    return undefined;
  }
  const definition = getFieldDefinition(operation.field);
  const mapping = definition?.exif?.find(
    (candidate) => candidate.role === 'value'
  );
  if (!definition || !mapping) {
    return undefined;
  }
  return makeOccurrenceId(
    operation.subject,
    operation.field,
    `${operation.scope}/${hexTag(mapping.tag)}`
  );
}

function appliedOutcome(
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

export function applyJpegEdit(
  input: Uint8Array,
  plan: EditPlan,
  context: PlanContext
): Result<ApplyDraft> {
  const limits = context.limits;
  const parsed = parseJpeg(input, limits);
  if (!parsed.ok) {
    return errorResult(parsed.error.code, parsed.error.message);
  }
  const inspected = inspectJpeg(input, {
    limits,
    diagnosticsLevel: context.diagnosticsLevel,
  });
  if (!inspected.ok) {
    return errorResult(inspected.error.code, inspected.error.message);
  }
  const carriers = collectRootExifCarriers(input, parsed.value, limits);
  if (!carriers.ok) {
    return errorResult(carriers.error.code, carriers.error.message);
  }
  const compiled = compileJpegExifEdits({
    jpeg: parsed.value,
    carriers: carriers.value,
    inspection: inspected.value,
    operations: plan.operations,
    limits,
  });
  if (!compiled.ok) {
    return errorResult(compiled.error.code, compiled.error.message);
  }
  if (compiled.value.operationErrors.size > 0) {
    const first = [...compiled.value.operationErrors.values()][0]!;
    return errorResult(
      first.code,
      `The plan no longer compiles against the input: ${first.message}`
    );
  }
  const built = buildJpegExifOutput({
    input,
    jpeg: parsed.value,
    carriers: carriers.value,
    compiled: compiled.value,
    limits,
  });
  if (!built.ok) {
    return errorResult(built.error.code, built.error.message);
  }
  const report: WriteReport = {
    applied: plan.operations.flatMap((operation) => {
      const outcome = appliedOutcome(operation.outcome);
      if (outcome === null) {
        return [];
      }
      const occurrence =
        operation.op === 'set' && operation.outcome === 'add'
          ? allocateAddOccurrenceId(operation)
          : operation.occurrence;
      return [
        {
          change: operation.change,
          op: operation.op,
          outcome,
          subject: operation.subject,
          ...(operation.field === undefined ? null : {field: operation.field}),
          ...(occurrence === undefined ? null : {occurrence}),
          ...(operation.value === undefined ? null : {value: operation.value}),
        },
      ];
    }),
    remaining: plan.operations
      .filter(
        (operation) =>
          operation.outcome === 'remaining' || operation.outcome === 'excluded'
      )
      .flatMap((operation) =>
        operation.field && operation.occurrence
          ? [
              {
                id: operation.occurrence,
                subject: operation.subject,
                field: operation.field,
                scope: operation.scope ?? '',
                ...(operation.reason === undefined
                  ? null
                  : {reason: operation.reason}),
              },
            ]
          : []
      ),
    removed: plan.plannedRemoved.map((item) => ({...item})),
    retained: plan.plannedRetained.map((item) => ({...item})),
    invalidated: [],
    diagnostics: [...plan.diagnostics],
  };
  return ok({output: built.value, report});
}

function rootFieldsById(inspection: Inspection): Map<
  FieldId,
  {
    field: FieldId;
    occurrences: Inspection['subjects'][number]['fields'][number]['occurrences'];
  }
> {
  const root = inspection.subjects.find((subject) => subject.id === 'root');
  const map = new Map<
    FieldId,
    {
      field: FieldId;
      occurrences: Inspection['subjects'][number]['fields'][number]['occurrences'];
    }
  >();
  for (const field of root?.fields ?? []) {
    map.set(field.field, {
      field: field.field,
      occurrences: field.occurrences,
    });
  }
  return map;
}

function writtenValueMatches(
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

function fieldSignature(view: {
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

function findOccurrenceById(
  fields: Map<
    FieldId,
    {
      occurrences: Inspection['subjects'][number]['fields'][number]['occurrences'];
    }
  >,
  id: string
) {
  for (const view of fields.values()) {
    const found = view.occurrences.find((occurrence) => occurrence.id === id);
    if (found) {
      return found;
    }
  }
  return undefined;
}

export function verifyJpegEdit(
  input: Uint8Array,
  output: Uint8Array,
  plan: EditPlan,
  context: PlanContext
): Result<void> {
  const beforeParsed = parseJpeg(input, context.limits);
  const afterParsed = parseJpeg(output, context.limits);
  if (!afterParsed.ok) {
    return errorResult(
      'OUTPUT_INVALID',
      `Output does not re-parse as JPEG: ${afterParsed.error.message}`
    );
  }
  if (!beforeParsed.ok) {
    return errorResult(
      'OUTPUT_INVALID',
      `Input does not parse as JPEG: ${beforeParsed.error.message}`
    );
  }
  const beforeRest = stripRootExifSegments(input, beforeParsed.value);
  const afterRest = stripRootExifSegments(output, afterParsed.value);
  if (
    beforeRest.length !== afterRest.length ||
    !beforeRest.every((byte, index) => byte === afterRest[index])
  ) {
    return errorResult(
      'OUTPUT_INVALID',
      'Bytes outside root EXIF APP1 segments changed.'
    );
  }
  const beforeInspection = inspectJpeg(input, {limits: context.limits});
  const afterInspection = inspectJpeg(output, {limits: context.limits});
  if (!beforeInspection.ok || !afterInspection.ok) {
    return errorResult(
      'OUTPUT_INVALID',
      'Input or output cannot be re-inspected.'
    );
  }
  const beforeFields = rootFieldsById(beforeInspection.value);
  const afterFields = rootFieldsById(afterInspection.value);
  const changedFields = new Set<FieldId>();
  for (const operation of plan.operations) {
    if (operation.field === undefined) {
      return errorResult('OUTPUT_INVALID', 'A planned operation has no field.');
    }
    changedFields.add(operation.field);
    const definition = getFieldDefinition(operation.field);
    if (!definition) {
      return errorResult(
        'OUTPUT_INVALID',
        `Planned field ${operation.field} is not in the registry.`
      );
    }
    if (operation.outcome === 'add') {
      const id = allocateAddOccurrenceId(operation);
      if (id === undefined) {
        return errorResult(
          'OUTPUT_INVALID',
          'An added occurrence has no canonical id.'
        );
      }
      const actual = findOccurrenceById(afterFields, id);
      if (
        !actual ||
        !writtenValueMatches(definition, actual.value, operation.value)
      ) {
        return errorResult(
          'OUTPUT_INVALID',
          `Added ${operation.field} does not re-inspect with its value.`
        );
      }
      continue;
    }
    const occurrenceId = operation.occurrence;
    if (occurrenceId === undefined) {
      continue;
    }
    if (operation.outcome === 'replace' || operation.outcome === 'unchanged') {
      const actual = findOccurrenceById(afterFields, occurrenceId);
      if (
        !actual ||
        !writtenValueMatches(definition, actual.value, operation.value)
      ) {
        return errorResult(
          'OUTPUT_INVALID',
          `${operation.field} occurrence ${occurrenceId} does not re-inspect with its planned value.`
        );
      }
      continue;
    }
    if (operation.outcome === 'remove') {
      if (findOccurrenceById(afterFields, occurrenceId)) {
        return errorResult(
          'OUTPUT_INVALID',
          `Removed ${operation.field} occurrence ${occurrenceId} is still present.`
        );
      }
      continue;
    }
    if (operation.outcome === 'excluded' || operation.outcome === 'remaining') {
      const before = findOccurrenceById(beforeFields, occurrenceId);
      const after = findOccurrenceById(afterFields, occurrenceId);
      if (after) {
        if (before && typedValuesEqual(before.value, after.value)) {
          continue;
        }
        return errorResult(
          'OUTPUT_INVALID',
          `Left-behind ${operation.field} occurrence ${occurrenceId} changed.`
        );
      }
      if (!before) {
        continue;
      }
      const view = afterFields.get(operation.field);
      const matched = view?.occurrences.some((occurrence) =>
        typedValuesEqual(before.value, occurrence.value)
      );
      if (!matched) {
        return errorResult(
          'OUTPUT_INVALID',
          `Left-behind ${operation.field} occurrence ${occurrenceId} changed or disappeared.`
        );
      }
    }
  }
  for (const [field, before] of beforeFields) {
    if (changedFields.has(field)) {
      continue;
    }
    const after = afterFields.get(field);
    if (!after || fieldSignature(before) !== fieldSignature(after)) {
      return errorResult('OUTPUT_INVALID', `Unrelated field ${field} changed.`);
    }
  }
  for (const field of afterFields.keys()) {
    if (!beforeFields.has(field) && !changedFields.has(field)) {
      return errorResult(
        'OUTPUT_INVALID',
        `Unrelated field ${field} appeared.`
      );
    }
  }
  return ok(undefined);
}
