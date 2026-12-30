import type {PlanContext} from '../../../core/contracts/adapter.ts';
import type {ApplyDraft, PlanDraft} from '../../../core/contracts/adapter.ts';
import type {
  EditPlan,
  EditRequest,
  ResolvedPlanOptions,
  Result,
} from '../../../core/contracts/model.ts';
import type {JpegApplyPlan} from './contracts.ts';

import {
  applyJpegEditScoped as applyJpegEditScopedInternal,
  verifyJpegEdit,
} from './apply.ts';
import {planJpegEditScoped as planJpegEditScopedInternal} from './plan.ts';

export {verifyJpegEdit};

export function planJpegEditScoped(
  input: Uint8Array,
  request: EditRequest,
  options: ResolvedPlanOptions,
  context: PlanContext,
  scopePrefix: string,
  handleProofs = true
): Result<PlanDraft> {
  return planJpegEditScopedInternal(
    input,
    request,
    options,
    context,
    scopePrefix,
    applyJpegEditScoped,
    handleProofs
  );
}

export function planJpegEdit(
  input: Uint8Array,
  request: EditRequest,
  options: ResolvedPlanOptions,
  context: PlanContext
): Result<PlanDraft> {
  return planJpegEditScoped(input, request, options, context, '');
}

export function applyJpegEditScoped(
  input: Uint8Array,
  plan: JpegApplyPlan,
  context: PlanContext,
  scopePrefix: string
): Result<ApplyDraft> {
  return applyJpegEditScopedInternal(
    input,
    plan,
    context,
    scopePrefix,
    planJpegEditScoped
  );
}

export function applyJpegEdit(
  input: Uint8Array,
  plan: EditPlan,
  context: PlanContext
): Result<ApplyDraft> {
  return applyJpegEditScoped(input, plan, context, '');
}
