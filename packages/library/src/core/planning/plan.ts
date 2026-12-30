import type {PlanDraft} from '../contracts/adapter.ts';
import type {
  Bytes,
  Change,
  CleanPlanOptions,
  Diagnostic,
  EditPlan,
  EditRequest,
  Effect,
  FieldView,
  ItemRef,
  Limits,
  Occurrence,
  PlanOptions,
  PlannedOperation,
  ResolvedPlanOptions,
  Result,
  TargetSelector,
  TypedValue,
} from '../contracts/model.ts';

import {error} from '../contracts/diagnostics.ts';
import {errorResult, ok} from '../contracts/result.ts';
import {isFieldId} from '../fields/registry.ts';
import {canonicalJson} from '../primitives/canonical.ts';
import {resolveLimits} from '../primitives/limits.ts';
import {sha256Hex} from '../primitives/sha256.ts';
import {isUnknownRecord} from '../primitives/unknown.ts';
import {encodeUtf8} from '../values/index.ts';
import {cloneValueInput, typedValuesEqual} from '../values/normalize.ts';

export {
  cloneTypedValue,
  cloneValueInput,
  normalizeValueInput,
  typedValuesEqual,
} from '../values/normalize.ts';

function isStringArray(value: unknown): value is Array<string> {
  if (!Array.isArray(value)) {
    return false;
  }
  for (const item of value) {
    if (typeof item !== 'string') {
      return false;
    }
  }
  return true;
}

/**
 * Returns the request in its plan form: every field change has a subject and
 * an explicit target selector. The change order is preserved because
 * PlannedOperation.change indexes into it.
 */
export function normalizeEditRequest(
  request: EditRequest
): Result<EditRequest> {
  if (!isUnknownRecord(request) || !Array.isArray(request.changes)) {
    throw new TypeError('EditRequest must contain a changes array.');
  }
  const changes: Array<Change> = [];
  const seen = new Set<string>();
  for (const raw of request.changes) {
    if (!isUnknownRecord(raw) || typeof raw.op !== 'string') {
      throw new TypeError('Each change must be an object with an op.');
    }
    if (raw.op === 'remove') {
      const target = raw.target;
      if (
        !isUnknownRecord(target) ||
        typeof target.id !== 'string' ||
        (target.kind !== 'c2pa-store' && target.kind !== 'signature')
      ) {
        throw new TypeError('A remove change requires target {kind, id}.');
      }
      changes.push({
        op: 'remove',
        target: {kind: target.kind, id: target.id},
      });
      continue;
    }
    const op = raw.op;
    if (op !== 'set' && op !== 'delete') {
      return errorResult(
        'OPERATION_UNSUPPORTED',
        `Unsupported change op "${String(op)}".`
      );
    }
    if (typeof raw.field !== 'string') {
      throw new TypeError('A field change requires a field string.');
    }
    if (!isFieldId(raw.field)) {
      return errorResult(
        'OPERATION_UNSUPPORTED',
        `Field "${raw.field}" is not in the field registry.`
      );
    }
    if (raw.subject !== undefined && typeof raw.subject !== 'string') {
      throw new TypeError('Change subject must be a string when present.');
    }
    const subject = raw.subject ?? 'root';
    const key = `${subject}\u0000${raw.field}`;
    if (seen.has(key)) {
      return errorResult(
        'INVALID_REQUEST',
        `More than one change targets (${subject}, ${raw.field}).`
      );
    }
    seen.add(key);
    let targets: TargetSelector;
    if (raw.targets === undefined) {
      targets = {mode: 'all'};
    } else {
      const rawTargets = raw.targets;
      if (!isUnknownRecord(rawTargets) || typeof rawTargets.mode !== 'string') {
        throw new TypeError('targets must be a TargetSelector.');
      }
      const mode = rawTargets.mode;
      if (mode === 'all') {
        targets = {mode: 'all'};
      } else if (mode === 'only') {
        if (!isStringArray(rawTargets.occurrences)) {
          throw new TypeError('only requires an occurrences string array.');
        }
        targets = {
          mode: 'only',
          occurrences: [...rawTargets.occurrences],
        };
      } else if (mode === 'allExcept') {
        if (!isStringArray(rawTargets.exclude)) {
          throw new TypeError('allExcept requires an exclude string array.');
        }
        targets = {mode: 'allExcept', exclude: [...rawTargets.exclude]};
      } else {
        return errorResult(
          'VALUE_INVALID',
          `Unknown target selector mode "${String(mode)}".`
        );
      }
    }
    if (op === 'set') {
      if (!('value' in raw) || raw.value === null || raw.value === undefined) {
        return errorResult(
          'VALUE_INVALID',
          'A set change requires a non-null value.'
        );
      }
      const cloned = cloneValueInput(raw.value);
      if (!cloned.ok) {
        return cloned;
      }
      changes.push({
        op: 'set',
        subject,
        field: raw.field,
        value: cloned.value,
        targets,
      });
    } else {
      changes.push({op: 'delete', subject, field: raw.field, targets});
    }
  }
  return ok({changes});
}

export interface OccurrenceSelection {
  selected: Array<Occurrence>;
  excluded: Array<Occurrence>;
}

export function selectOccurrences(
  view: FieldView,
  targets: TargetSelector
): Result<OccurrenceSelection> {
  if (targets.mode === 'all') {
    return ok({selected: [...view.occurrences], excluded: []});
  }
  if (targets.mode === 'only') {
    const wanted = new Set(targets.occurrences);
    const known = new Set(view.occurrences.map((occurrence) => occurrence.id));
    for (const id of wanted) {
      if (!known.has(id)) {
        return errorResult(
          'TARGET_INVALID',
          `Occurrence "${id}" does not belong to field ${view.field} in this subject.`
        );
      }
    }
    return ok({
      selected: view.occurrences.filter((occurrence) =>
        wanted.has(occurrence.id)
      ),
      excluded: view.occurrences.filter(
        (occurrence) => !wanted.has(occurrence.id)
      ),
    });
  }
  const excludedIds = new Set(targets.exclude);
  const known = new Set(view.occurrences.map((occurrence) => occurrence.id));
  for (const id of excludedIds) {
    if (!known.has(id)) {
      return errorResult(
        'TARGET_INVALID',
        `Excluded occurrence "${id}" does not belong to field ${view.field} in this subject.`
      );
    }
  }
  return ok({
    selected: view.occurrences.filter(
      (occurrence) => !excludedIds.has(occurrence.id)
    ),
    excluded: view.occurrences.filter((occurrence) =>
      excludedIds.has(occurrence.id)
    ),
  });
}

export interface FieldChangeInput {
  change: number;
  op: 'set' | 'delete';
  view: FieldView;
  subject: string;
  targets: TargetSelector;
  value?: TypedValue;
  addScope?: string;
  isRepresentable?: (occurrence: Occurrence, value: TypedValue) => boolean;
}

export interface FieldChangePlan {
  operations: Array<PlannedOperation>;
  effects: Array<Effect>;
  blockers: Array<Diagnostic>;
  plannedRemoved: Array<ItemRef>;
}

export function planFieldChange(input: FieldChangeInput): FieldChangePlan {
  const operations: Array<PlannedOperation> = [];
  const effects: Array<Effect> = [];
  const blockers: Array<Diagnostic> = [];
  const plannedRemoved: Array<ItemRef> = [];
  const finish = (): FieldChangePlan => ({
    operations,
    effects,
    blockers,
    plannedRemoved,
  });
  if (
    input.view.occurrences.some(
      (occurrence) => occurrence.subject !== input.subject
    )
  ) {
    blockers.push(
      error(
        'TARGET_INVALID',
        `The field view contains an occurrence outside subject ${input.subject}.`
      )
    );
    return finish();
  }
  const selection = selectOccurrences(input.view, input.targets);
  if (!selection.ok) {
    blockers.push(error(selection.error.code, selection.error.message));
    return finish();
  }
  const {selected, excluded} = selection.value;
  const {change, op, view, subject} = input;
  const leftoverTargets: Array<string> = [];
  if (op === 'set') {
    const value = input.value;
    if (!value) {
      blockers.push(
        error('VALUE_INVALID', 'A set plan needs a normalized value.')
      );
      return finish();
    }
    if (view.occurrences.length === 0) {
      if (input.targets.mode === 'only') {
        blockers.push(
          error(
            'TARGET_INVALID',
            `The selected occurrence does not exist for ${view.field}.`
          )
        );
        return finish();
      }
      if (input.addScope === undefined) {
        blockers.push(
          error(
            'OPERATION_UNSUPPORTED',
            `Field ${view.field} has no writable add home.`
          )
        );
        return finish();
      }
      operations.push({
        change,
        op: 'set',
        outcome: 'add',
        subject,
        field: view.field,
        scope: input.addScope,
        value,
      });
      return finish();
    }
    for (const occurrence of selected) {
      if (!occurrence.editable) {
        operations.push({
          change,
          op: 'set',
          outcome: 'blocked',
          subject: occurrence.subject,
          field: view.field,
          occurrence: occurrence.id,
          scope: occurrence.scope,
          value,
          reason: 'OCCURRENCE_READ_ONLY',
        });
        blockers.push(
          error(
            'OCCURRENCE_READ_ONLY',
            `Occurrence ${occurrence.id} cannot be replaced.`
          )
        );
        continue;
      }
      if (input.isRepresentable && !input.isRepresentable(occurrence, value)) {
        operations.push({
          change,
          op: 'set',
          outcome: 'blocked',
          subject: occurrence.subject,
          field: view.field,
          occurrence: occurrence.id,
          scope: occurrence.scope,
          value,
          reason: 'VALUE_NOT_REPRESENTABLE',
        });
        blockers.push(
          error(
            'VALUE_NOT_REPRESENTABLE',
            `Occurrence ${occurrence.id} cannot represent the requested ${view.field} value.`
          )
        );
        continue;
      }
      operations.push({
        change,
        op: 'set',
        outcome: typedValuesEqual(occurrence.value, value)
          ? 'unchanged'
          : 'replace',
        subject: occurrence.subject,
        field: view.field,
        occurrence: occurrence.id,
        scope: occurrence.scope,
        value,
      });
    }
    for (const occurrence of excluded) {
      operations.push({
        change,
        op: 'set',
        outcome: 'excluded',
        subject: occurrence.subject,
        field: view.field,
        occurrence: occurrence.id,
        scope: occurrence.scope,
        reason: 'EXCLUDED_BY_REQUEST',
      });
      leftoverTargets.push(occurrence.id);
    }
  } else {
    for (const occurrence of selected) {
      if (!occurrence.deletable) {
        operations.push({
          change,
          op: 'delete',
          outcome: 'remaining',
          subject: occurrence.subject,
          field: view.field,
          occurrence: occurrence.id,
          scope: occurrence.scope,
          reason: 'OCCURRENCE_READ_ONLY',
        });
        leftoverTargets.push(occurrence.id);
        continue;
      }
      operations.push({
        change,
        op: 'delete',
        outcome: 'remove',
        subject: occurrence.subject,
        field: view.field,
        occurrence: occurrence.id,
        scope: occurrence.scope,
      });
      plannedRemoved.push({
        id: occurrence.id,
        kind: 'occurrence',
        label: view.field,
        subject: occurrence.subject,
        scope: occurrence.scope,
        reason: 'deleted by request',
      });
    }
    for (const occurrence of excluded) {
      operations.push({
        change,
        op: 'delete',
        outcome: 'excluded',
        subject: occurrence.subject,
        field: view.field,
        occurrence: occurrence.id,
        scope: occurrence.scope,
        reason: 'EXCLUDED_BY_REQUEST',
      });
      leftoverTargets.push(occurrence.id);
    }
  }
  if (leftoverTargets.length > 0) {
    effects.push({
      code: 'COPY_REMAINS',
      message: `Change ${change} deliberately leaves ${leftoverTargets.length} ${view.field} occurrence${leftoverTargets.length === 1 ? '' : 's'}.`,
      requiresAcknowledgement: true,
      targets: leftoverTargets,
    });
  }
  return finish();
}

export function resolveInspectOptions(options?: {
  limits?: Partial<Limits>;
  diagnosticsLevel?: 'default' | 'all';
}): Result<{limits: Limits; diagnosticsLevel: 'default' | 'all'}> {
  const limits = resolveLimits(options?.limits);
  if (!limits.ok) {
    return limits;
  }
  const diagnosticsLevel =
    options?.diagnosticsLevel === undefined
      ? 'default'
      : options.diagnosticsLevel;
  if (diagnosticsLevel !== 'default' && diagnosticsLevel !== 'all') {
    return errorResult(
      'INVALID_OPTION',
      'diagnosticsLevel must be default or all.'
    );
  }
  return ok({limits: limits.value, diagnosticsLevel});
}

export function resolvePlanOptions(
  kind: 'edit',
  options?: PlanOptions
): Result<ResolvedPlanOptions>;
export function resolvePlanOptions(
  kind: 'clean',
  options?: CleanPlanOptions
): Result<ResolvedPlanOptions>;
export function resolvePlanOptions(
  kind: 'edit' | 'clean',
  options?: PlanOptions | CleanPlanOptions
): Result<ResolvedPlanOptions> {
  const inspect = resolveInspectOptions(options);
  if (!inspect.ok) {
    return inspect;
  }
  const keep =
    options?.keepInvalidatedProofs === undefined
      ? false
      : options.keepInvalidatedProofs;
  if (typeof keep !== 'boolean') {
    return errorResult(
      'INVALID_OPTION',
      'keepInvalidatedProofs must be a boolean.'
    );
  }
  const resolved: ResolvedPlanOptions = {
    ...inspect.value,
    keepInvalidatedProofs: keep,
  };
  if (kind === 'clean') {
    let strip = false;
    if (
      options &&
      'stripInterpretation' in options &&
      options.stripInterpretation !== undefined
    ) {
      if (typeof options.stripInterpretation !== 'boolean') {
        return errorResult(
          'INVALID_OPTION',
          'stripInterpretation must be a boolean.'
        );
      }
      strip = options.stripInterpretation;
    }
    let revision: 'final-view' | 'preserve' = 'final-view';
    if (
      options &&
      'revisionPolicy' in options &&
      options.revisionPolicy !== undefined
    ) {
      if (
        options.revisionPolicy !== 'final-view' &&
        options.revisionPolicy !== 'preserve'
      ) {
        return errorResult(
          'INVALID_OPTION',
          'revisionPolicy must be final-view or preserve.'
        );
      }
      revision = options.revisionPolicy;
    }
    resolved.stripInterpretation = strip;
    resolved.revisionPolicy = revision;
  }
  return ok(resolved);
}

export interface MakePlanInput {
  kind: 'edit' | 'clean';
  format: EditPlan['format'];
  inputDigest: string;
  libraryVersion: string;
  request: EditRequest | null;
  options: ResolvedPlanOptions;
  draft: PlanDraft;
}

export function computePlanDigest(plan: Omit<EditPlan, 'planDigest'>): string {
  return sha256Hex(encodeUtf8(canonicalJson(plan)));
}

export function makeEditPlan(input: MakePlanInput): EditPlan {
  const blockers = [...input.draft.blockers];
  if (input.draft.operations.length > input.options.limits.maxPlanOperations) {
    blockers.push(
      error(
        'LIMIT_EXCEEDED',
        `Plan has ${input.draft.operations.length} operations; maxPlanOperations is ${input.options.limits.maxPlanOperations}.`
      )
    );
  }
  if (
    input.draft.addedMetadataBytes !== undefined &&
    input.draft.addedMetadataBytes > input.options.limits.maxAddedMetadataBytes
  ) {
    blockers.push(
      error(
        'LIMIT_EXCEEDED',
        `Added metadata is ${input.draft.addedMetadataBytes} bytes; maxAddedMetadataBytes is ${input.options.limits.maxAddedMetadataBytes}.`
      )
    );
  }
  if (
    input.draft.projectedOutputBytes !== undefined &&
    input.draft.projectedOutputBytes > input.options.limits.maxOutputBytes
  ) {
    blockers.push(
      error(
        'LIMIT_EXCEEDED',
        `Projected output is ${input.draft.projectedOutputBytes} bytes; maxOutputBytes is ${input.options.limits.maxOutputBytes}.`
      )
    );
  }
  const withoutDigest: Omit<EditPlan, 'planDigest'> = {
    kind: input.kind,
    planVersion: 1,
    format: input.format,
    inputDigest: input.inputDigest,
    libraryVersion: input.libraryVersion,
    request: input.request,
    options: input.options,
    applicable: blockers.length === 0,
    blockers,
    operations: input.draft.operations,
    plannedRemoved: input.draft.plannedRemoved,
    plannedRetained: input.draft.plannedRetained,
    effects: input.draft.effects,
    diagnostics: input.draft.diagnostics,
  };
  return {...withoutDigest, planDigest: computePlanDigest(withoutDigest)};
}

export function checkInputForPlan(input: Bytes, limits: Limits): Result<void> {
  if (input.byteLength > limits.maxInputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `Input is ${input.byteLength} bytes; maxInputBytes is ${limits.maxInputBytes}.`
    );
  }
  return ok(undefined);
}
