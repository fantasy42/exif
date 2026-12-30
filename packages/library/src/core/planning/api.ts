import type {
  FormatAdapter,
  InspectContext,
  PlanContext,
} from '../contracts/adapter.ts';
import type {
  ApplyOptions,
  Bytes,
  CleanPlanOptions,
  EditPlan,
  EditRequest,
  Inspection,
  InspectOptions,
  PlanOptions,
  ResolvedPlanOptions,
  Result,
  WriteResult,
} from '../contracts/model.ts';

import {LIBRARY_VERSION} from '../../version.ts';
import {errorResult, ok} from '../contracts/result.ts';
import {isUint8Array} from '../primitives/bytes.ts';
import {canonicalJson} from '../primitives/canonical.ts';
import {sha256Hex} from '../primitives/sha256.ts';
import {
  checkInputForPlan,
  makeEditPlan,
  normalizeEditRequest,
  resolveInspectOptions,
  resolvePlanOptions,
} from './plan.ts';

export interface FormatApi {
  inspect: (
    input: Bytes,
    options?: InspectOptions
  ) => Promise<Result<Inspection>>;
  planEdit: (
    input: Bytes,
    request: EditRequest,
    options?: PlanOptions
  ) => Promise<Result<EditPlan>>;
  planClean: (
    input: Bytes,
    options?: CleanPlanOptions
  ) => Promise<Result<EditPlan>>;
  applyPlan: (
    input: Bytes,
    plan: EditPlan,
    options?: ApplyOptions
  ) => Promise<Result<WriteResult>>;
}

function resolveInspectionContext(
  input: Bytes,
  options: InspectOptions | undefined
): Result<InspectContext> {
  const resolved = resolveInspectOptions(options);
  if (!resolved.ok) {
    return resolved;
  }
  if (input.byteLength > resolved.value.limits.maxInputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `Input is ${input.byteLength} bytes; maxInputBytes is ${resolved.value.limits.maxInputBytes}.`
    );
  }
  return ok(resolved.value);
}

interface ValidatedEditPlanInput {
  options: ResolvedPlanOptions;
  request: EditRequest;
}

function validateEditPlanInput(
  input: Bytes,
  request: EditRequest,
  options: PlanOptions | undefined
): Result<ValidatedEditPlanInput> {
  const resolved = resolvePlanOptions('edit', options);
  if (!resolved.ok) {
    return resolved;
  }
  const inputCheck = checkInputForPlan(input, resolved.value.limits);
  if (!inputCheck.ok) {
    return inputCheck;
  }
  const normalized = normalizeEditRequest(request);
  if (!normalized.ok) {
    return normalized;
  }
  return ok({options: resolved.value, request: normalized.value});
}

function resolveCleanPlanOptions(
  input: Bytes,
  options: CleanPlanOptions | undefined
): Result<ResolvedPlanOptions> {
  const resolved = resolvePlanOptions('clean', options);
  if (!resolved.ok) {
    return resolved;
  }
  const inputCheck = checkInputForPlan(input, resolved.value.limits);
  if (!inputCheck.ok) {
    return inputCheck;
  }
  return resolved;
}

export async function inspectWithAdapter(
  input: Bytes,
  options: InspectOptions | undefined,
  adapter: FormatAdapter
): Promise<Result<Inspection>> {
  const resolved = resolveInspectionContext(input, options);
  if (!resolved.ok) {
    return resolved;
  }
  return adapter.inspect(input, resolved.value);
}

function detectAdapter(
  input: Bytes,
  adapters: ReadonlyArray<FormatAdapter>
): FormatAdapter | null {
  for (const adapter of adapters) {
    if (adapter.detect(input) !== null) {
      return adapter;
    }
  }
  return null;
}

export async function inspectWithAdapters(
  input: Bytes,
  options: InspectOptions | undefined,
  adapters: ReadonlyArray<FormatAdapter>
): Promise<Result<Inspection>> {
  const resolved = resolveInspectionContext(input, options);
  if (!resolved.ok) {
    return resolved;
  }
  const adapter = detectAdapter(input, adapters);
  if (adapter === null) {
    return errorResult(
      'UNSUPPORTED_FEATURE',
      'No registered adapter recognises this input format.'
    );
  }
  return adapter.inspect(input, resolved.value);
}

async function planEditFromValidated(
  input: Bytes,
  request: EditRequest,
  options: ResolvedPlanOptions,
  adapter: FormatAdapter
): Promise<Result<EditPlan>> {
  if (!adapter.planEdit) {
    return errorResult(
      'OPERATION_UNSUPPORTED',
      `Adapter ${adapter.id} does not implement field edits.`
    );
  }
  const context: PlanContext = {...options};
  const draft = await adapter.planEdit(input, request, options, context);
  if (!draft.ok) {
    return draft;
  }
  return ok(
    makeEditPlan({
      kind: 'edit',
      format: adapter.id,
      inputDigest: sha256Hex(input),
      libraryVersion: LIBRARY_VERSION,
      request,
      options,
      draft: draft.value,
    })
  );
}

export async function planEditWithAdapter(
  input: Bytes,
  request: EditRequest,
  options: PlanOptions | undefined,
  adapter: FormatAdapter
): Promise<Result<EditPlan>> {
  const validated = validateEditPlanInput(input, request, options);
  if (!validated.ok) {
    return validated;
  }
  return planEditFromValidated(
    input,
    validated.value.request,
    validated.value.options,
    adapter
  );
}

export async function planEditWithAdapters(
  input: Bytes,
  request: EditRequest,
  options: PlanOptions | undefined,
  adapters: ReadonlyArray<FormatAdapter>
): Promise<Result<EditPlan>> {
  const validated = validateEditPlanInput(input, request, options);
  if (!validated.ok) {
    return validated;
  }
  const adapter = detectAdapter(input, adapters);
  if (adapter === null) {
    return errorResult(
      'UNSUPPORTED_FEATURE',
      'No registered adapter recognises this input format.'
    );
  }
  return planEditFromValidated(
    input,
    validated.value.request,
    validated.value.options,
    adapter
  );
}

async function planCleanFromValidated(
  input: Bytes,
  options: ResolvedPlanOptions,
  adapter: FormatAdapter
): Promise<Result<EditPlan>> {
  if (!adapter.planClean) {
    return errorResult(
      'OPERATION_UNSUPPORTED',
      `Adapter ${adapter.id} does not implement full clean.`
    );
  }
  const context: PlanContext = {...options};
  const draft = await adapter.planClean(input, options, context);
  if (!draft.ok) {
    return draft;
  }
  return ok(
    makeEditPlan({
      kind: 'clean',
      format: adapter.id,
      inputDigest: sha256Hex(input),
      libraryVersion: LIBRARY_VERSION,
      request: null,
      options,
      draft: draft.value,
    })
  );
}

export async function planCleanWithAdapter(
  input: Bytes,
  options: CleanPlanOptions | undefined,
  adapter: FormatAdapter
): Promise<Result<EditPlan>> {
  const resolved = resolveCleanPlanOptions(input, options);
  if (!resolved.ok) {
    return resolved;
  }
  return planCleanFromValidated(input, resolved.value, adapter);
}

export async function planCleanWithAdapters(
  input: Bytes,
  options: CleanPlanOptions | undefined,
  adapters: ReadonlyArray<FormatAdapter>
): Promise<Result<EditPlan>> {
  const resolved = resolveCleanPlanOptions(input, options);
  if (!resolved.ok) {
    return resolved;
  }
  const adapter = detectAdapter(input, adapters);
  if (adapter === null) {
    return errorResult(
      'UNSUPPORTED_FEATURE',
      'No registered adapter recognises this input format.'
    );
  }
  return planCleanFromValidated(input, resolved.value, adapter);
}

function contextFromPlan(plan: EditPlan): PlanContext {
  return {
    limits: plan.options.limits,
    diagnosticsLevel: plan.options.diagnosticsLevel,
    keepInvalidatedProofs: plan.options.keepInvalidatedProofs,
    ...(plan.options.stripInterpretation === undefined
      ? null
      : {stripInterpretation: plan.options.stripInterpretation}),
    ...(plan.options.revisionPolicy === undefined
      ? null
      : {revisionPolicy: plan.options.revisionPolicy}),
  };
}

export async function applyPlanWithAdapter(
  input: Bytes,
  plan: EditPlan,
  options: ApplyOptions | undefined,
  adapter: FormatAdapter
): Promise<Result<WriteResult>> {
  if (typeof plan !== 'object' || plan === null) {
    throw new TypeError('applyPlan requires a library EditPlan object.');
  }
  if (
    plan.planVersion !== 1 ||
    plan.format !== adapter.id ||
    plan.libraryVersion !== LIBRARY_VERSION ||
    (plan.kind !== 'edit' && plan.kind !== 'clean')
  ) {
    return errorResult(
      'PLAN_STALE',
      'The plan was produced by a different library version, format or plan version.'
    );
  }
  if (sha256Hex(input) !== plan.inputDigest) {
    return errorResult(
      'PLAN_STALE',
      'The input bytes do not match the bytes this plan was made from.'
    );
  }
  const resolved =
    plan.kind === 'edit'
      ? resolvePlanOptions('edit', plan.options)
      : resolvePlanOptions('clean', plan.options);
  if (!resolved.ok) {
    return errorResult(
      'PLAN_STALE',
      `The plan options are no longer valid: ${resolved.error.message}`
    );
  }
  const fresh =
    plan.kind === 'edit'
      ? plan.request === null
        ? errorResult<EditPlan>(
            'PLAN_STALE',
            'An edit plan must retain its normalized request.'
          )
        : await planEditWithAdapter(
            input,
            plan.request,
            resolved.value,
            adapter
          )
      : plan.request === null
        ? await planCleanWithAdapter(input, resolved.value, adapter)
        : errorResult<EditPlan>(
            'PLAN_STALE',
            'A clean plan must not contain a request.'
          );
  if (!fresh.ok) {
    return errorResult(
      'PLAN_STALE',
      `The plan no longer reproduces from this input: ${fresh.error.message}`
    );
  }
  if (canonicalJson(fresh.value) !== canonicalJson(plan)) {
    return errorResult(
      'PLAN_STALE',
      'The supplied plan differs from a fresh planning run for this input.'
    );
  }
  if (!fresh.value.applicable) {
    return errorResult(
      'PLAN_BLOCKED',
      'The plan has blockers and cannot be applied.'
    );
  }

  const required = new Set(
    fresh.value.effects
      .filter((effect) => effect.requiresAcknowledgement)
      .map((effect) => effect.code)
  );
  const acknowledged = new Set(options?.acknowledged ?? []);
  const missing = [...required].filter((code) => !acknowledged.has(code));
  if (missing.length > 0) {
    return errorResult(
      'ACKNOWLEDGEMENT_REQUIRED',
      `Missing acknowledgement for: ${missing.sort().join(', ')}.`,
      {path: `missing:${missing.sort().join(',')}`}
    );
  }

  const beforeDigest = sha256Hex(input);
  const applied = await adapter.apply(
    input,
    fresh.value,
    contextFromPlan(fresh.value)
  );
  if (!applied.ok) {
    return applied;
  }
  const {output, report} = applied.value;
  if (!isUint8Array(output)) {
    return errorResult(
      'OUTPUT_INVALID',
      'The adapter did not return a Uint8Array.'
    );
  }
  if (output === input || output.buffer === input.buffer) {
    return errorResult(
      'OUTPUT_INVALID',
      'A successful write must return a newly allocated output buffer.'
    );
  }
  if (sha256Hex(input) !== beforeDigest) {
    return errorResult('OUTPUT_INVALID', 'The write mutated the input bytes.');
  }
  if (output.byteLength > fresh.value.options.limits.maxOutputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `Output is ${output.byteLength} bytes; maxOutputBytes is ${fresh.value.options.limits.maxOutputBytes}.`
    );
  }
  const growth = Math.max(0, output.byteLength - input.byteLength);
  if (growth > fresh.value.options.limits.maxAddedMetadataBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `Output grew by ${growth} bytes; maxAddedMetadataBytes is ${fresh.value.options.limits.maxAddedMetadataBytes}.`
    );
  }
  if (adapter.verifyWrite) {
    const verification = await adapter.verifyWrite(
      input,
      output,
      fresh.value,
      contextFromPlan(fresh.value)
    );
    if (!verification.ok) {
      return errorResult(
        'OUTPUT_INVALID',
        `Post-write verification failed: ${verification.error.message}`
      );
    }
  }
  return ok({output, report});
}

export async function applyPlanWithAdapters(
  input: Bytes,
  plan: EditPlan,
  options: ApplyOptions | undefined,
  adapters: ReadonlyArray<FormatAdapter>
): Promise<Result<WriteResult>> {
  if (typeof plan !== 'object' || plan === null) {
    throw new TypeError('applyPlan requires a library EditPlan object.');
  }
  const adapter = adapters.find((candidate) => candidate.id === plan.format);
  if (!adapter) {
    return errorResult(
      'PLAN_STALE',
      `No registered adapter can apply a plan for format ${String(plan.format)}.`
    );
  }
  return applyPlanWithAdapter(input, plan, options, adapter);
}

export function bindFormatApi(
  adapters: ReadonlyArray<FormatAdapter>
): FormatApi {
  return {
    async inspect(input, options) {
      return inspectWithAdapters(input, options, adapters);
    },
    async planEdit(input, request, options) {
      return planEditWithAdapters(input, request, options, adapters);
    },
    async planClean(input, options) {
      return planCleanWithAdapters(input, options, adapters);
    },
    async applyPlan(input, plan, options) {
      return applyPlanWithAdapters(input, plan, options, adapters);
    },
  };
}
