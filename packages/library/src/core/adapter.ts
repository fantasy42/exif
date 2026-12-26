import type {
  Bytes,
  Diagnostic,
  EditPlan,
  EditRequest,
  Effect,
  FormatId,
  Inspection,
  ItemRef,
  Limits,
  PlannedOperation,
  ResolvedPlanOptions,
  Result,
  RetainedItem,
  WriteReport,
} from './model.ts';

export interface InspectContext {
  limits: Limits;
  diagnosticsLevel: 'default' | 'all';
}

export interface PlanContext extends InspectContext {
  keepInvalidatedProofs: boolean;
  stripInterpretation?: boolean;
  revisionPolicy?: 'final-view' | 'preserve';
}

export interface PlanDraft {
  operations: Array<PlannedOperation>;
  plannedRemoved: Array<ItemRef>;
  plannedRetained: Array<RetainedItem>;
  effects: Array<Effect>;
  diagnostics: Array<Diagnostic>;
  blockers: Array<Diagnostic>;
  addedMetadataBytes?: number;
  projectedOutputBytes?: number;
}

export interface ApplyDraft {
  output: Bytes;
  report: WriteReport;
}

type MaybePromise<T> = T | Promise<T>;

export interface FormatAdapter {
  readonly id: FormatId;
  readonly mimeType: string;
  detect(input: Bytes): {variant?: string} | null;
  inspect(
    input: Bytes,
    context: InspectContext
  ): MaybePromise<Result<Inspection>>;
  planEdit?(
    input: Bytes,
    request: EditRequest,
    options: ResolvedPlanOptions,
    context: PlanContext
  ): MaybePromise<Result<PlanDraft>>;
  planClean?(
    input: Bytes,
    options: ResolvedPlanOptions,
    context: PlanContext
  ): MaybePromise<Result<PlanDraft>>;
  apply(
    input: Bytes,
    plan: EditPlan,
    context: PlanContext
  ): MaybePromise<Result<ApplyDraft>>;
  verifyWrite?(
    input: Bytes,
    output: Bytes,
    plan: EditPlan,
    context: PlanContext
  ): MaybePromise<Result<void>>;
}
