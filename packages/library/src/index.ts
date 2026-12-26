import {
  applyPlanWithAdapters,
  inspectWithAdapters,
  planCleanWithAdapters,
  planEditWithAdapters,
} from './core/api.ts';
import type {FormatAdapter} from './core/adapter.ts';
import type {
  ApplyOptions,
  Bytes,
  CleanPlanOptions,
  EditPlan,
  EditRequest,
  Inspection,
  InspectOptions,
  PlanOptions,
  Result,
  WriteResult,
} from './core/model.ts';

/**
 * Stage 2-pre registers no format adapter. The functions keep the accepted
 * public contract; 2.1 supplies the JPEG adapter and later stages add the
 * remaining formats. No format capability is claimed here.
 */
const FORMAT_ADAPTERS: ReadonlyArray<FormatAdapter> = [];

export async function inspect(
  input: Bytes,
  options?: InspectOptions
): Promise<Result<Inspection>> {
  return inspectWithAdapters(input, options, FORMAT_ADAPTERS);
}

export async function planEdit(
  input: Bytes,
  request: EditRequest,
  options?: PlanOptions
): Promise<Result<EditPlan>> {
  return planEditWithAdapters(input, request, options, FORMAT_ADAPTERS);
}

export async function planClean(
  input: Bytes,
  options?: CleanPlanOptions
): Promise<Result<EditPlan>> {
  return planCleanWithAdapters(input, options, FORMAT_ADAPTERS);
}

export async function applyPlan(
  input: Bytes,
  plan: EditPlan,
  options?: ApplyOptions
): Promise<Result<WriteResult>> {
  return applyPlanWithAdapters(input, plan, options, FORMAT_ADAPTERS);
}

export type * from './core/model.ts';
export type {FieldId} from './core/registry.ts';
