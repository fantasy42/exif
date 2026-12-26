import {error} from './diagnostics.ts';
import {canonicalJson} from './canonical.ts';
import {isUint8Array} from './bytes.ts';
import {resolveLimits} from './limits.ts';
import {isFieldId} from './registry.ts';
import type {FieldDefinition} from './registry.ts';
import {errorResult, ok} from './result.ts';
import {encodeUtf8} from './values.ts';
import {sha256Hex} from './sha256.ts';
import {temporalValuesEqual} from './values.ts';
import type {ExactRational} from './values.ts';
import {isUnknownRecord} from './unknown.ts';
import type {PlanDraft} from './adapter.ts';
import type {
  Bytes,
  Change,
  CleanPlanOptions,
  CoordinateValue,
  EditPlan,
  EditRequest,
  FieldView,
  Limits,
  MeasureValue,
  Occurrence,
  PlanOptions,
  PlannedOperation,
  ResolvedPlanOptions,
  Result,
  TargetSelector,
  TemporalValue,
  TextValue,
  TypedValue,
  ValueInput,
} from './model.ts';

function isTypedValue(value: unknown): value is TypedValue {
  return isUnknownRecord(value) && typeof value.kind === 'string';
}

function cloneTextValue(value: TextValue): TextValue {
  return {...value};
}

export function cloneTypedValue(value: TypedValue): TypedValue {
  switch (value.kind) {
    case 'text':
      return cloneTextValue(value);
    case 'text-list':
      return {...value, items: value.items.map(cloneTextValue)};
    case 'measure':
      return {
        ...value,
        ...(value.exact ? {exact: {...value.exact}} : null),
      };
    case 'integer-list':
      return {...value, values: [...value.values]};
    case 'code':
      return {...value};
    case 'coordinate':
      return {...value};
    case 'temporal':
      return {...value};
    case 'flash':
      return {...value};
    case 'boolean':
      return {...value};
    case 'bytes':
      return {...value, bytes: new Uint8Array(value.bytes)};
  }
}

export function cloneValueInput(value: ValueInput): ValueInput {
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === 'string')) {
      return [...value];
    }
    if (value.every((item) => typeof item === 'number')) {
      return [...value];
    }
    throw new TypeError('Value is not a supported array ValueInput.');
  }
  if (isTypedValue(value)) {
    return cloneTypedValue(value);
  }
  throw new TypeError('Value is not a supported ValueInput.');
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
        if (
          !Array.isArray(rawTargets.occurrences) ||
          !rawTargets.occurrences.every((id) => typeof id === 'string')
        ) {
          throw new TypeError('only requires an occurrences string array.');
        }
        targets = {
          mode: 'only',
          occurrences: [...rawTargets.occurrences],
        };
      } else if (mode === 'allExcept') {
        if (
          !Array.isArray(rawTargets.exclude) ||
          !rawTargets.exclude.every((id) => typeof id === 'string')
        ) {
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
      changes.push({
        op: 'set',
        subject,
        field: raw.field,
        value: cloneValueInput(raw.value),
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
      excluded: [],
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

function validateTextItem(value: TextValue): Result<TextValue> {
  if (typeof value.text !== 'string') {
    return errorResult('VALUE_INVALID', 'TextValue.text must be a string.');
  }
  if (value.lang !== undefined && typeof value.lang !== 'string') {
    return errorResult(
      'VALUE_INVALID',
      'TextValue.lang must be a string when present.'
    );
  }
  return ok(cloneTextValue(value));
}

function validateMeasure(
  value: MeasureValue,
  definition: FieldDefinition
): Result<MeasureValue> {
  if (
    typeof value.value !== 'number' ||
    !Number.isFinite(value.value) ||
    value.unit !== definition.unit
  ) {
    return errorResult(
      'VALUE_INVALID',
      `Measure must be finite and use unit ${definition.unit ?? '(none)'}.`
    );
  }
  if (value.exact) {
    if (
      !Number.isSafeInteger(value.exact.numerator) ||
      !Number.isSafeInteger(value.exact.denominator) ||
      value.exact.denominator === 0
    ) {
      return errorResult('VALUE_INVALID', 'Measure exact rational is invalid.');
    }
  }
  return ok({
    ...value,
    ...(value.exact ? {exact: {...value.exact}} : null),
  });
}

function validateTemporal(value: TemporalValue): Result<TemporalValue> {
  if (value.kind !== 'temporal') {
    return errorResult(
      'VALUE_INVALID',
      'Temporal input must be a TemporalValue.'
    );
  }
  const dateValues = [value.year, value.month, value.day];
  for (const part of dateValues) {
    if (part !== undefined && (!Number.isInteger(part) || part < 0)) {
      return errorResult(
        'VALUE_INVALID',
        'Temporal date components are invalid.'
      );
    }
  }
  if (value.month !== undefined && (value.month < 1 || value.month > 12)) {
    return errorResult('VALUE_INVALID', 'Temporal month must be 1 through 12.');
  }
  if (value.day !== undefined && (value.day < 1 || value.day > 31)) {
    return errorResult('VALUE_INVALID', 'Temporal day must be 1 through 31.');
  }
  const timeValues = [value.hour, value.minute, value.second];
  for (const part of timeValues) {
    if (part !== undefined && (!Number.isInteger(part) || part < 0)) {
      return errorResult(
        'VALUE_INVALID',
        'Temporal time components are invalid.'
      );
    }
  }
  if (value.hour !== undefined && value.hour > 23) {
    return errorResult('VALUE_INVALID', 'Temporal hour must be 0 through 23.');
  }
  if (value.minute !== undefined && value.minute > 59) {
    return errorResult(
      'VALUE_INVALID',
      'Temporal minute must be 0 through 59.'
    );
  }
  if (value.second !== undefined && value.second > 59) {
    return errorResult(
      'VALUE_INVALID',
      'Temporal second must be 0 through 59.'
    );
  }
  if (
    value.fractionalSecond !== undefined &&
    !/^\d+$/.test(value.fractionalSecond)
  ) {
    return errorResult(
      'VALUE_INVALID',
      'Temporal fractionalSecond must be decimal digits.'
    );
  }
  if (value.includesDate && value.year === undefined) {
    return errorResult(
      'VALUE_INVALID',
      'A date-bearing temporal value needs a year.'
    );
  }
  if (
    value.includesTime &&
    (value.hour === undefined || value.minute === undefined)
  ) {
    return errorResult(
      'VALUE_INVALID',
      'A time-bearing temporal value needs an hour and minute.'
    );
  }
  if (value.zone === 'stated') {
    if (
      !Number.isInteger(value.utcOffsetMinutes) ||
      Math.abs(value.utcOffsetMinutes!) > 23 * 60 + 59
    ) {
      return errorResult(
        'VALUE_INVALID',
        'A stated zone needs a valid utcOffsetMinutes.'
      );
    }
  } else if (value.zone === 'defined-utc') {
    if (value.utcOffsetMinutes !== 0) {
      return errorResult(
        'VALUE_INVALID',
        'A defined-utc value must have offset 0.'
      );
    }
  } else if (value.utcOffsetMinutes !== null) {
    return errorResult(
      'VALUE_INVALID',
      'A non-stated zone must have a null offset.'
    );
  }
  return ok({...value});
}

export function normalizeValueInput(
  definition: FieldDefinition,
  input: ValueInput
): Result<TypedValue> {
  switch (definition.valueKind) {
    case 'text': {
      if (typeof input === 'string') {
        return ok({kind: 'text', text: input});
      }
      if (isTypedValue(input) && input.kind === 'text') {
        return validateTextItem(input);
      }
      return errorResult('VALUE_INVALID', `${definition.id} requires text.`);
    }
    case 'text-list': {
      if (Array.isArray(input)) {
        if (!input.every((item) => typeof item === 'string')) {
          return errorResult(
            'VALUE_INVALID',
            `${definition.id} requires string items.`
          );
        }
        return ok({
          kind: 'text-list',
          items: input.map((text) => ({kind: 'text', text})),
        });
      }
      if (isTypedValue(input) && input.kind === 'text-list') {
        const items: Array<TextValue> = [];
        for (const item of input.items) {
          const validated = validateTextItem(item);
          if (!validated.ok) {
            return validated;
          }
          items.push(validated.value);
        }
        return ok({kind: 'text-list', items});
      }
      return errorResult(
        'VALUE_INVALID',
        `${definition.id} requires a text list.`
      );
    }
    case 'measure': {
      if (typeof input === 'number') {
        if (!Number.isFinite(input)) {
          return errorResult('VALUE_INVALID', 'Measure value must be finite.');
        }
        return ok({
          kind: 'measure',
          value: input,
          unit: definition.unit!,
        });
      }
      if (isTypedValue(input) && input.kind === 'measure') {
        return validateMeasure(input, definition);
      }
      return errorResult(
        'VALUE_INVALID',
        `${definition.id} requires a measure.`
      );
    }
    case 'integer-list': {
      let values: Array<number> | null = null;
      if (Array.isArray(input)) {
        const numeric: Array<number> = [];
        for (const item of input) {
          if (typeof item !== 'number') {
            return errorResult(
              'VALUE_INVALID',
              'Integer-list items must be safe integers.'
            );
          }
          numeric.push(item);
        }
        values = numeric;
      } else if (isTypedValue(input) && input.kind === 'integer-list') {
        values = input.values;
      }
      if (values === null) {
        return errorResult(
          'VALUE_INVALID',
          `${definition.id} requires an integer list.`
        );
      }
      if (!values.every((value) => Number.isSafeInteger(value))) {
        return errorResult(
          'VALUE_INVALID',
          'Integer-list items must be safe integers.'
        );
      }
      return ok(
        cloneTypedValue({
          kind: 'integer-list',
          values,
        })
      );
    }
    case 'code': {
      if (!isTypedValue(input) || input.kind !== 'code') {
        return errorResult(
          'VALUE_INVALID',
          `${definition.id} requires a CodeValue.`
        );
      }
      if (input.scheme !== definition.codeScheme) {
        return errorResult(
          'VALUE_INVALID',
          `${definition.id} requires code scheme ${definition.codeScheme}.`
        );
      }
      return ok(cloneTypedValue(input));
    }
    case 'coordinate': {
      let coordinate: CoordinateValue;
      if (typeof input === 'number') {
        coordinate = {
          kind: 'coordinate',
          axis: definition.id === 'gps.latitude' ? 'latitude' : 'longitude',
          degrees: input,
        };
      } else if (isTypedValue(input) && input.kind === 'coordinate') {
        coordinate = input;
      } else {
        return errorResult(
          'VALUE_INVALID',
          `${definition.id} requires a coordinate.`
        );
      }
      const expectedAxis =
        definition.id === 'gps.latitude'
          ? 'latitude'
          : definition.id === 'gps.longitude'
            ? 'longitude'
            : coordinate.axis;
      const limit = expectedAxis === 'latitude' ? 90 : 180;
      if (
        coordinate.axis !== expectedAxis ||
        !Number.isFinite(coordinate.degrees) ||
        Math.abs(coordinate.degrees) > limit
      ) {
        return errorResult(
          'VALUE_INVALID',
          `${definition.id} requires a ${expectedAxis} coordinate in [-${limit}, ${limit}].`
        );
      }
      return ok(cloneTypedValue(coordinate));
    }
    case 'temporal': {
      if (!isTypedValue(input) || input.kind !== 'temporal') {
        return errorResult(
          'VALUE_INVALID',
          `${definition.id} requires a TemporalValue.`
        );
      }
      return validateTemporal(input);
    }
    case 'flash': {
      if (!isTypedValue(input) || input.kind !== 'flash') {
        return errorResult(
          'VALUE_INVALID',
          `${definition.id} requires a FlashValue.`
        );
      }
      if (
        !(input.fired === null || typeof input.fired === 'boolean') ||
        !(input.redEye === null || typeof input.redEye === 'boolean') ||
        !(
          input.returnDetected === null ||
          typeof input.returnDetected === 'boolean'
        ) ||
        !(
          input.mode === null ||
          input.mode === 'unknown' ||
          input.mode === 'auto' ||
          input.mode === 'on' ||
          input.mode === 'off'
        )
      ) {
        return errorResult('VALUE_INVALID', 'FlashValue has an invalid field.');
      }
      return ok(cloneTypedValue(input));
    }
    case 'boolean': {
      if (typeof input === 'boolean') {
        return ok({kind: 'boolean', value: input});
      }
      if (isTypedValue(input) && input.kind === 'boolean') {
        return ok(cloneTypedValue(input));
      }
      return errorResult(
        'VALUE_INVALID',
        `${definition.id} requires a boolean.`
      );
    }
    case 'bytes': {
      if (
        !isTypedValue(input) ||
        input.kind !== 'bytes' ||
        !isUint8Array(input.bytes)
      ) {
        return errorResult(
          'VALUE_INVALID',
          `${definition.id} requires BytesValue.`
        );
      }
      return ok(cloneTypedValue(input));
    }
  }
}

function rationalsEqual(left: ExactRational, right: ExactRational): boolean {
  const a = BigInt(left.numerator) * BigInt(right.denominator);
  const b = BigInt(right.numerator) * BigInt(left.denominator);
  return a === b;
}

export function typedValuesEqual(
  left: TypedValue | null | undefined,
  right: TypedValue | null | undefined
): boolean {
  if (!left || !right) {
    return left === right;
  }
  if (left.kind !== right.kind) {
    return false;
  }
  switch (left.kind) {
    case 'text':
      return (
        right.kind === 'text' &&
        left.text === right.text &&
        left.lang === right.lang
      );
    case 'text-list':
      return (
        right.kind === 'text-list' &&
        left.items.length === right.items.length &&
        left.items.every((item, index) => {
          const other = right.items[index];
          return (
            other !== undefined &&
            item.text === other.text &&
            item.lang === other.lang
          );
        })
      );
    case 'measure':
      if (right.kind !== 'measure' || left.unit !== right.unit) {
        return false;
      }
      if (left.exact && right.exact) {
        return rationalsEqual(left.exact, right.exact);
      }
      return left.value === right.value;
    case 'integer-list':
      return (
        right.kind === 'integer-list' &&
        left.values.length === right.values.length &&
        left.values.every((value, index) => value === right.values[index])
      );
    case 'code':
      return (
        right.kind === 'code' &&
        left.scheme === right.scheme &&
        left.code === right.code
      );
    case 'coordinate':
      return (
        right.kind === 'coordinate' &&
        left.axis === right.axis &&
        left.degrees === right.degrees
      );
    case 'temporal':
      return right.kind === 'temporal' && temporalValuesEqual(left, right);
    case 'flash':
      return (
        right.kind === 'flash' &&
        left.fired === right.fired &&
        left.mode === right.mode &&
        left.redEye === right.redEye &&
        left.returnDetected === right.returnDetected
      );
    case 'boolean':
      return right.kind === 'boolean' && left.value === right.value;
    case 'bytes':
      return (
        right.kind === 'bytes' &&
        left.bytes.length === right.bytes.length &&
        left.bytes.every((byte, index) => byte === right.bytes[index])
      );
  }
}

export function resolveInspectOptions(options?: {
  limits?: Partial<Limits>;
  diagnosticsLevel?: 'default' | 'all';
}): Result<{limits: Limits; diagnosticsLevel: 'default' | 'all'}> {
  const limits = resolveLimits(options?.limits);
  if (!limits.ok) {
    return limits;
  }
  const diagnosticsLevel = options?.diagnosticsLevel ?? 'default';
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
  const keep = options?.keepInvalidatedProofs ?? false;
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
    let revision: 'final-view' | 'preserve' = 'final-view';
    if (options && 'stripInterpretation' in options) {
      strip = options.stripInterpretation ?? false;
    }
    if (options && 'revisionPolicy' in options) {
      revision = options.revisionPolicy ?? 'final-view';
    }
    if (typeof strip !== 'boolean') {
      return errorResult(
        'INVALID_OPTION',
        'stripInterpretation must be a boolean.'
      );
    }
    if (revision !== 'final-view' && revision !== 'preserve') {
      return errorResult(
        'INVALID_OPTION',
        'revisionPolicy must be final-view or preserve.'
      );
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

export function recordFromSelection(
  view: FieldView,
  selection: OccurrenceSelection,
  outcome: 'excluded' | 'remaining',
  change: number,
  reason: string
): Array<PlannedOperation> {
  return [...selection.selected, ...selection.excluded].map((occurrence) => ({
    change,
    op: 'set',
    outcome,
    subject: occurrence.subject,
    field: view.field,
    occurrence: occurrence.id,
    scope: occurrence.scope,
    reason,
  }));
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
