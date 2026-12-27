import type {
  Diagnostic,
  EditRequest,
  Effect,
  ItemRef,
  Occurrence,
  PlannedOperation,
  ResolvedPlanOptions,
  Result,
  TypedValue,
} from '../core/model.ts';
import type {PlanContext, PlanDraft} from '../core/adapter.ts';
import type {JpegFile} from '../codecs/jpeg-types.ts';

import {
  coordinateToExifParts,
  parseExifCoordinate,
} from '../core/coordinate-values.ts';
import {error} from '../core/diagnostics.ts';
import {
  normalizeValueInput,
  selectOccurrences,
  typedValuesEqual,
} from '../core/planning.ts';
import {getFieldDefinition} from '../core/registry.ts';
import {errorResult, ok} from '../core/result.ts';
import {parseJpeg} from '../codecs/jpeg.ts';
import {JPEG_MARKER_APP2} from '../codecs/jpeg-types.ts';
import {inspectJpeg} from './jpeg-inspect.ts';
import {
  collectRootExifCarriers,
  resolveExifAddHome,
  resolvePrimaryExifOccurrence,
} from './jpeg-exif-carriers.ts';
import {compileJpegExifEdits} from './jpeg-exif-compile.ts';
import {buildJpegExifOutput} from './jpeg-exif-output.ts';
import {startsWithBytes} from './jpeg-carrier-types.ts';

function valuesEquivalent(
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

function addLeftoverEffect(
  effects: Array<Effect>,
  changeIndex: number,
  field: string,
  left: Array<string>
): void {
  if (left.length === 0) {
    return;
  }
  effects.push({
    code: 'COPY_REMAINS',
    message: `Change ${changeIndex} leaves ${left.length} ${field} occurrence${left.length === 1 ? '' : 's'} unchanged.`,
    requiresAcknowledgement: true,
    targets: [...left],
  });
}

function isMpfPresent(jpeg: JpegFile): boolean {
  return jpeg.markers.some(
    (marker) =>
      marker.marker === JPEG_MARKER_APP2 &&
      marker.hasLength &&
      startsWithBytes(marker.payload, 'MPF\u0000')
  );
}

export function planJpegEdit(
  input: Uint8Array,
  request: EditRequest,
  options: ResolvedPlanOptions,
  _context: PlanContext
): Result<PlanDraft> {
  void _context;
  const limits = options.limits;
  if (input.byteLength > limits.maxInputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `Input is ${input.byteLength} bytes; maxInputBytes is ${limits.maxInputBytes}.`
    );
  }
  const parsedJpeg = parseJpeg(input, limits);
  if (!parsedJpeg.ok) {
    return errorResult(parsedJpeg.error.code, parsedJpeg.error.message);
  }
  const jpeg = parsedJpeg.value;
  const inspected = inspectJpeg(input, {
    limits,
    diagnosticsLevel: options.diagnosticsLevel,
  });
  if (!inspected.ok) {
    return errorResult(inspected.error.code, inspected.error.message);
  }
  const inspection = inspected.value;
  const carriersResult = collectRootExifCarriers(input, jpeg, limits);
  if (!carriersResult.ok) {
    return errorResult(carriersResult.error.code, carriersResult.error.message);
  }
  const carriers = carriersResult.value;
  const operations: Array<PlannedOperation> = [];
  const effects: Array<Effect> = [];
  const blockers: Array<Diagnostic> = [];
  const diagnostics: Array<Diagnostic> = [];
  const rootSubject = inspection.subjects[0];
  if (!rootSubject) {
    return errorResult('JPEG_INVALID', 'Inspection has no root subject.');
  }
  request.changes.forEach((change, changeIndex) => {
    if (change.op === 'remove') {
      blockers.push(
        error(
          'OPERATION_UNSUPPORTED',
          'Proof removal is not implemented for JPEG in this build.'
        )
      );
      return;
    }
    const definition = getFieldDefinition(change.field);
    if (!definition) {
      blockers.push(
        error(
          'OPERATION_UNSUPPORTED',
          `Field ${change.field} is not in the field registry.`
        )
      );
      return;
    }
    const subject = change.subject ?? 'root';
    if (subject !== 'root') {
      const known = inspection.subjects.some(
        (candidate) => candidate.id === subject
      );
      blockers.push(
        known
          ? error(
              'OPERATION_UNSUPPORTED',
              `Subject ${subject} is not editable in this build.`
            )
          : error('SUBJECT_UNKNOWN', `Subject ${subject} does not exist.`)
      );
      return;
    }
    const view = rootSubject.fields.find(
      (candidate) => candidate.field === change.field
    ) ?? {
      field: change.field,
      valueKind: definition.valueKind,
      occurrences: [] as Array<Occurrence>,
      disagreement: false,
    };
    const selection = selectOccurrences(view, change.targets ?? {mode: 'all'});
    if (!selection.ok) {
      blockers.push(error(selection.error.code, selection.error.message));
      return;
    }
    const {selected, excluded} = selection.value;
    if (change.op === 'set') {
      const normalized = normalizeValueInput(definition, change.value);
      if (!normalized.ok) {
        blockers.push(error(normalized.error.code, normalized.error.message));
        return;
      }
      const typed = normalized.value;
      if (view.occurrences.length === 0) {
        if ((change.targets ?? {mode: 'all'}).mode === 'only') {
          blockers.push(
            error(
              'TARGET_INVALID',
              `The selected occurrence does not exist for ${change.field}.`
            )
          );
          return;
        }
        if (definition.id === 'technical.bitsPerChannel') {
          blockers.push(
            error(
              'STRUCTURAL_READ_ONLY',
              'Structural bits-per-channel values are read-only.'
            )
          );
          return;
        }
        const home = resolveExifAddHome(definition, carriers);
        if (!home.ok) {
          blockers.push(error(home.error.code, home.error.message));
          return;
        }
        operations.push({
          change: changeIndex,
          op: 'set',
          outcome: 'add',
          subject,
          field: change.field,
          scope: home.value.ifdScope,
          value: typed,
        });
        return;
      }
      const leftover: Array<string> = [];
      for (const occurrence of selected) {
        if (
          !occurrence.editable ||
          definition.id === 'technical.bitsPerChannel'
        ) {
          const reason =
            definition.id === 'technical.bitsPerChannel'
              ? 'STRUCTURAL_READ_ONLY'
              : 'OCCURRENCE_READ_ONLY';
          operations.push({
            change: changeIndex,
            op: 'set',
            outcome: 'blocked',
            subject,
            field: change.field,
            occurrence: occurrence.id,
            scope: occurrence.scope,
            value: typed,
            reason,
          });
          blockers.push(
            error(reason, `Occurrence ${occurrence.id} cannot be replaced.`)
          );
          continue;
        }
        if (valuesEquivalent(definition, occurrence.value, typed)) {
          operations.push({
            change: changeIndex,
            op: 'set',
            outcome: 'unchanged',
            subject,
            field: change.field,
            occurrence: occurrence.id,
            scope: occurrence.scope,
            value: typed,
          });
          continue;
        }
        const resolved = resolvePrimaryExifOccurrence(
          occurrence,
          definition,
          carriers
        );
        if (!resolved.ok) {
          const reason =
            resolved.reason === 'UNSUPPORTED_HOME'
              ? 'OPERATION_UNSUPPORTED'
              : resolved.reason;
          const message =
            resolved.reason === 'UNSUPPORTED_HOME'
              ? `Occurrence ${occurrence.id} uses a home whose write is not implemented in this build.`
              : resolved.reason === 'EXIF_COMPANION_AMBIGUOUS'
                ? `Occurrence ${occurrence.id} has an ambiguous EXIF companion.`
                : resolved.message;
          operations.push({
            change: changeIndex,
            op: 'set',
            outcome: 'blocked',
            subject,
            field: change.field,
            occurrence: occurrence.id,
            scope: occurrence.scope,
            value: typed,
            reason,
          });
          blockers.push(error(reason, message));
          continue;
        }
        if (resolved.value.ambiguousCompanionTags.length > 0) {
          operations.push({
            change: changeIndex,
            op: 'set',
            outcome: 'blocked',
            subject,
            field: change.field,
            occurrence: occurrence.id,
            scope: occurrence.scope,
            value: typed,
            reason: 'EXIF_COMPANION_AMBIGUOUS',
          });
          blockers.push(
            error(
              'EXIF_COMPANION_AMBIGUOUS',
              `Occurrence ${occurrence.id} has an ambiguous EXIF companion.`
            )
          );
          continue;
        }
        operations.push({
          change: changeIndex,
          op: 'set',
          outcome: 'replace',
          subject,
          field: change.field,
          occurrence: occurrence.id,
          scope: occurrence.scope,
          value: typed,
        });
      }
      for (const occurrence of excluded) {
        operations.push({
          change: changeIndex,
          op: 'set',
          outcome: 'excluded',
          subject,
          field: change.field,
          occurrence: occurrence.id,
          scope: occurrence.scope,
          reason: 'EXCLUDED_BY_REQUEST',
        });
        leftover.push(occurrence.id);
      }
      addLeftoverEffect(effects, changeIndex, change.field, leftover);
    } else {
      const leftover: Array<string> = [];
      for (const occurrence of selected) {
        if (
          !occurrence.deletable ||
          definition.id === 'technical.bitsPerChannel'
        ) {
          const reason =
            definition.id === 'technical.bitsPerChannel'
              ? 'STRUCTURAL_READ_ONLY'
              : 'OCCURRENCE_READ_ONLY';
          operations.push({
            change: changeIndex,
            op: 'delete',
            outcome: 'remaining',
            subject,
            field: change.field,
            occurrence: occurrence.id,
            scope: occurrence.scope,
            reason,
          });
          leftover.push(occurrence.id);
          continue;
        }
        const resolved = resolvePrimaryExifOccurrence(
          occurrence,
          definition,
          carriers
        );
        if (!resolved.ok || resolved.value.ambiguousCompanionTags.length > 0) {
          const reason = !resolved.ok
            ? resolved.reason === 'UNSUPPORTED_HOME'
              ? 'OPERATION_UNSUPPORTED'
              : resolved.reason
            : 'EXIF_COMPANION_AMBIGUOUS';
          operations.push({
            change: changeIndex,
            op: 'delete',
            outcome: 'remaining',
            subject,
            field: change.field,
            occurrence: occurrence.id,
            scope: occurrence.scope,
            reason,
          });
          leftover.push(occurrence.id);
          continue;
        }
        operations.push({
          change: changeIndex,
          op: 'delete',
          outcome: 'remove',
          subject,
          field: change.field,
          occurrence: occurrence.id,
          scope: occurrence.scope,
        });
      }
      for (const occurrence of excluded) {
        operations.push({
          change: changeIndex,
          op: 'delete',
          outcome: 'excluded',
          subject,
          field: change.field,
          occurrence: occurrence.id,
          scope: occurrence.scope,
          reason: 'EXCLUDED_BY_REQUEST',
        });
        leftover.push(occurrence.id);
      }
      addLeftoverEffect(effects, changeIndex, change.field, leftover);
    }
    if (definition.id === 'technical.orientation') {
      const changed = operations.some(
        (operation) =>
          operation.change === changeIndex &&
          (operation.outcome === 'add' ||
            operation.outcome === 'replace' ||
            operation.outcome === 'remove')
      );
      if (changed) {
        const targets: Array<string> = [];
        for (const operation of operations) {
          if (
            operation.change === changeIndex &&
            operation.occurrence !== undefined
          ) {
            targets.push(operation.occurrence);
          }
        }
        effects.push({
          code: 'INTERPRETATION_CHANGED',
          message:
            'Changing or removing orientation changes how the image is displayed.',
          requiresAcknowledgement: false,
          targets,
        });
      }
    }
  });
  const compiled = compileJpegExifEdits({
    jpeg,
    carriers,
    inspection,
    operations,
    limits,
  });
  if (!compiled.ok) {
    return errorResult(compiled.error.code, compiled.error.message);
  }
  for (const [operationIndex, diagnostic] of compiled.value.operationErrors) {
    const operation = operations[operationIndex];
    if (operation) {
      operation.outcome = 'blocked';
      operation.reason = diagnostic.code;
    }
    blockers.push({...diagnostic, severity: 'error'});
  }
  let projectedOutputBytes: number | undefined;
  let addedMetadataBytes: number | undefined;
  const hasWrites = operations.some(
    (operation) =>
      operation.outcome === 'add' ||
      operation.outcome === 'replace' ||
      operation.outcome === 'remove'
  );
  if (
    hasWrites &&
    (inspection.proofs.length > 0 ||
      inspection.entries.some((entry) => entry.family === 'c2pa'))
  ) {
    blockers.push(
      error(
        'OPERATION_UNSUPPORTED',
        'Proof invalidation and removal are not implemented for JPEG in this build.'
      )
    );
    for (const operation of operations) {
      if (
        operation.outcome === 'add' ||
        operation.outcome === 'replace' ||
        operation.outcome === 'remove'
      ) {
        operation.outcome = 'blocked';
        operation.reason = 'OPERATION_UNSUPPORTED';
      }
    }
  }
  if (hasWrites && isMpfPresent(jpeg)) {
    const firstMpf = jpeg.markers.find(
      (marker) =>
        marker.marker === JPEG_MARKER_APP2 &&
        marker.hasLength &&
        startsWithBytes(marker.payload, 'MPF\u0000')
    )!;
    const unsafe = [...compiled.value.existing.keys()].some((ordinal) => {
      const carrier = carriers.find(
        (candidate) => candidate.ordinal === ordinal
      );
      return (
        carrier !== undefined &&
        firstMpf.start < (jpeg.markers[carrier.markerIndex]?.start ?? Infinity)
      );
    });
    if (unsafe) {
      blockers.push(
        error(
          'OPERATION_UNSUPPORTED',
          'Editing EXIF after an MPF index would invalidate MPF-relative image offsets.'
        )
      );
      for (const operation of operations) {
        if (
          operation.outcome === 'add' ||
          operation.outcome === 'replace' ||
          operation.outcome === 'remove'
        ) {
          operation.outcome = 'blocked';
          operation.reason = 'OPERATION_UNSUPPORTED';
        }
      }
    }
  }
  if (blockers.length === 0 && hasWrites) {
    const built = buildJpegExifOutput({
      input,
      jpeg,
      carriers,
      compiled: compiled.value,
      limits,
    });
    if (!built.ok) {
      blockers.push(error(built.error.code, built.error.message));
      for (const operation of operations) {
        if (
          operation.outcome === 'add' ||
          operation.outcome === 'replace' ||
          operation.outcome === 'remove'
        ) {
          operation.outcome = 'blocked';
          operation.reason = built.error.code;
        }
      }
    } else {
      projectedOutputBytes = built.value.byteLength;
      addedMetadataBytes = Math.max(
        0,
        built.value.byteLength - input.byteLength
      );
    }
  }
  const plannedRemoved: Array<ItemRef> = operations
    .filter(
      (operation) => operation.op === 'delete' && operation.outcome === 'remove'
    )
    .flatMap((operation) =>
      operation.occurrence === undefined
        ? []
        : [
            {
              id: operation.occurrence,
              kind: 'occurrence',
              label: operation.field,
              subject: operation.subject,
              scope: operation.scope,
              reason: 'deleted by request',
            },
          ]
    );
  void diagnostics;
  return ok({
    operations,
    plannedRemoved,
    plannedRetained: [],
    effects,
    diagnostics,
    blockers,
    ...(projectedOutputBytes === undefined ? null : {projectedOutputBytes}),
    ...(addedMetadataBytes === undefined ? null : {addedMetadataBytes}),
  });
}
