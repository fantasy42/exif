import type {
  ApplyDraft,
  PlanContext,
  PlanDraft,
} from '../../../core/contracts/adapter.ts';
import type {
  Diagnostic,
  EditRequest,
  Effect,
  ItemRef,
  PlannedOperation,
  ResolvedPlanOptions,
  RetainedItem,
  Result,
} from '../../../core/contracts/model.ts';

export interface JpegApplyPlan {
  request: EditRequest | null;
  options: ResolvedPlanOptions;
  operations: ReadonlyArray<PlannedOperation>;
  plannedRemoved: ReadonlyArray<ItemRef>;
  plannedRetained: ReadonlyArray<RetainedItem>;
  effects: ReadonlyArray<Effect>;
  diagnostics: ReadonlyArray<Diagnostic>;
}

export type ApplyJpegChild = (
  input: Uint8Array,
  plan: JpegApplyPlan,
  context: PlanContext,
  scopePrefix: string
) => Result<ApplyDraft>;

export type PlanJpegChild = (
  input: Uint8Array,
  request: EditRequest,
  options: ResolvedPlanOptions,
  context: PlanContext,
  scopePrefix: string,
  handleProofs?: boolean
) => Result<PlanDraft>;
