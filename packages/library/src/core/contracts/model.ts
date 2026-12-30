import type {FieldId} from '../fields/registry.ts';

export type Bytes = Uint8Array;

export type FormatId =
  | 'jpeg'
  | 'png'
  | 'webp'
  | 'tiff'
  | 'pdf'
  | 'docx'
  | 'xlsx'
  | 'pptx';

export type Result<T> = {ok: true; value: T} | {ok: false; error: Diagnostic};

export interface Diagnostic {
  code: string;
  severity: 'info' | 'warning' | 'error';
  message: string;
  path?: string;
  subject?: string;
  scope?: string;
}

export type ValueKind =
  | 'text'
  | 'text-list'
  | 'measure'
  | 'integer-list'
  | 'code'
  | 'coordinate'
  | 'temporal'
  | 'flash'
  | 'boolean'
  | 'bytes';

export type UnitId =
  | 's'
  | 'f-number'
  | 'ISO'
  | 'mm'
  | 'ratio'
  | 'px/in'
  | 'm'
  | 'deg';

export interface TextValue {
  kind: 'text';
  text: string;
  lang?: string;
}

export interface TextListValue {
  kind: 'text-list';
  items: Array<TextValue>;
}

export interface MeasureValue {
  kind: 'measure';
  value: number;
  unit: UnitId;
  exact?: {numerator: number; denominator: number};
  derived?: true;
}

export interface IntegerListValue {
  kind: 'integer-list';
  values: Array<number>;
}

export interface CodeValue {
  kind: 'code';
  scheme: string;
  code: string;
  label?: string;
}

export interface CoordinateValue {
  kind: 'coordinate';
  axis: 'latitude' | 'longitude';
  degrees: number;
}

export interface TemporalValue {
  kind: 'temporal';
  includesDate: boolean;
  includesTime: boolean;
  year?: number;
  month?: number;
  day?: number;
  hour?: number;
  minute?: number;
  second?: number;
  fractionalSecond?: string;
  zone: 'stated' | 'defined-utc' | 'floating' | 'unknown';
  utcOffsetMinutes: number | null;
  precision:
    | 'year'
    | 'month'
    | 'day'
    | 'hour'
    | 'minute'
    | 'second'
    | 'subsecond';
}

export interface FlashValue {
  kind: 'flash';
  fired: boolean | null;
  mode: 'auto' | 'on' | 'off' | 'unknown' | null;
  redEye: boolean | null;
  returnDetected: boolean | null;
}

export interface BooleanValue {
  kind: 'boolean';
  value: boolean;
}

export interface BytesValue {
  kind: 'bytes';
  bytes: Uint8Array;
}

export type TypedValue =
  | TextValue
  | TextListValue
  | MeasureValue
  | IntegerListValue
  | CodeValue
  | CoordinateValue
  | TemporalValue
  | FlashValue
  | BooleanValue
  | BytesValue;

export type ValueInput =
  | string
  | number
  | boolean
  | Array<string>
  | Array<number>
  | TextValue
  | TextListValue
  | MeasureValue
  | IntegerListValue
  | CodeValue
  | CoordinateValue
  | TemporalValue
  | FlashValue
  | BooleanValue
  | BytesValue;

export interface RawValue {
  type: string;
  data: unknown;
  bytes?: Uint8Array;
  text?: string;
}

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | Array<JsonValue>
  | {[key: string]: JsonValue};

export type CborValue =
  | null
  | boolean
  | number
  | string
  | Uint8Array
  | Array<CborValue>
  | {[key: string]: CborValue};

export type ProofKind = 'c2pa-store' | 'signature';

export interface Limits {
  maxInputBytes: number;
  maxDecodedMetadataBytes: number;
  maxSingleDecodedValueBytes: number;
  maxContainerEntries: number;
  maxTreeDepth: number;
  maxXmlDepth: number;
  maxCollectionItems: number;
  maxStringCodeUnits: number;
  maxC2paManifests: number;
  maxPdfRevisions: number;
  maxOutputBytes: number;
  maxAddedMetadataBytes: number;
  maxPlanOperations: number;
}

export interface InspectOptions {
  limits?: Partial<Limits>;
  diagnosticsLevel?: 'default' | 'all';
}

export interface PlanOptions {
  limits?: Partial<Limits>;
  diagnosticsLevel?: 'default' | 'all';
  keepInvalidatedProofs?: boolean;
}

export interface CleanPlanOptions extends PlanOptions {
  stripInterpretation?: boolean;
  revisionPolicy?: 'final-view' | 'preserve';
}

export interface ApplyOptions {
  acknowledged?: ReadonlyArray<string>;
}

export interface ResolvedPlanOptions {
  limits: Limits;
  diagnosticsLevel: 'default' | 'all';
  keepInvalidatedProofs: boolean;
  stripInterpretation?: boolean;
  revisionPolicy?: 'final-view' | 'preserve';
}

export type FamilyId =
  | 'exif'
  | 'xmp'
  | 'iptc'
  | 'icc'
  | 'c2pa'
  | 'container'
  | 'pdf'
  | 'ooxml'
  | 'signature'
  | 'other';

export interface FormatInfo {
  id: FormatId;
  mimeType: string;
  variant?: string;
}

export interface FieldCapability {
  read: boolean;
  add: boolean;
  edit: boolean;
  delete: boolean;
  reason?: string;
}

export interface FormatCapabilities {
  operations: {edit: boolean; clean: boolean};
  fields: Partial<Record<FieldId, FieldCapability>>;
}

export interface Occurrence {
  id: string;
  subject: string;
  scope: string;
  entries: Array<string>;
  value: TypedValue | null;
  state: 'known' | 'incomplete' | 'invalid';
  editable: boolean;
  deletable: boolean;
}

export interface FieldView {
  field: FieldId;
  valueKind: ValueKind;
  occurrences: Array<Occurrence>;
  disagreement: boolean;
}

export interface Entry {
  id: string;
  subject: string;
  scope: string;
  family: FamilyId;
  key: string;
  raw: RawValue;
  role: 'metadata' | 'interpretation' | 'structure' | 'provenance';
  editable: boolean;
  deletable: boolean;
  value?: TypedValue | null;
  valueState?: 'known' | 'incomplete' | 'invalid';
  diagnostics: Array<Diagnostic>;
}

export interface SubjectView {
  id: string;
  kind: 'root' | 'embedded-image' | 'attachment' | 'other';
  label: string;
  format?: FormatInfo;
  capabilities?: FormatCapabilities;
  fields: Array<FieldView>;
}

export interface ResourceInfo {
  id: string;
  kind:
    | 'preview'
    | 'page'
    | 'font'
    | 'attachment'
    | 'embedded-image'
    | (string & {});
  subject: string;
  label: string;
  mediaType?: string;
  byteLength?: number;
  preview?: Bytes;
}

export interface CertificateInfo {
  der: Bytes;
  subject?: string;
  issuer?: string;
  serialNumber?: string;
  notBefore?: TemporalValue;
  notAfter?: TemporalValue;
  subjectAltName?: Array<string>;
  publicKeyAlgorithm?: string;
  diagnostics: Array<Diagnostic>;
}

export interface ProofClaim {
  label: string;
  raw: RawValue;
  decoded?: CborValue;
  assertions?: Array<ProofClaim>;
}

export interface ProofInfo {
  id: string;
  kind: ProofKind;
  subject: string;
  scope: string;
  format: string;
  verification: 'not-performed';
  signer?: string;
  signingTime?: TemporalValue;
  signingLocation?: string;
  reason?: string;
  byteRange?: ReadonlyArray<number>;
  certificates: Array<CertificateInfo>;
  claims: Array<ProofClaim>;
  resources: Array<ResourceInfo>;
  diagnostics: Array<Diagnostic>;
}

export interface Inspection {
  format: FormatInfo;
  subjects: Array<SubjectView>;
  resources: Array<ResourceInfo>;
  entries: Array<Entry>;
  proofs: Array<ProofInfo>;
  diagnostics: Array<Diagnostic>;
  capabilities: FormatCapabilities;
}

export type TargetSelector =
  | {mode: 'all'}
  | {mode: 'only'; occurrences: Array<string>}
  | {mode: 'allExcept'; exclude: Array<string>};

export type Change =
  | {
      op: 'set';
      subject?: string;
      field: FieldId;
      value: ValueInput;
      targets?: TargetSelector;
    }
  | {
      op: 'delete';
      subject?: string;
      field: FieldId;
      targets?: TargetSelector;
    }
  | {
      op: 'remove';
      target: {kind: 'c2pa-store' | 'signature'; id: string};
    };

export interface EditRequest {
  changes: Array<Change>;
}

export interface Effect {
  code: string;
  message: string;
  requiresAcknowledgement: boolean;
  targets?: Array<string>;
}

export interface PlannedOperation {
  change: number;
  op: 'set' | 'delete' | 'remove' | 'clean';
  outcome:
    | 'add'
    | 'replace'
    | 'remove'
    | 'unchanged'
    | 'excluded'
    | 'remaining'
    | 'blocked';
  subject: string;
  field?: FieldId;
  occurrence?: string;
  proof?: string;
  scope?: string;
  value?: TypedValue;
  reason?: string;
}

export interface AppliedChange {
  change: number;
  op: 'set' | 'delete' | 'remove' | 'clean';
  outcome:
    | 'added'
    | 'replaced'
    | 'removed'
    | 'unchanged'
    | 'excluded'
    | 'remaining';
  subject: string;
  field?: FieldId;
  occurrence?: string;
  value?: TypedValue;
}

export interface OccurrenceRef {
  id: string;
  subject: string;
  field: FieldId;
  scope: string;
  reason?: string;
}

export interface ItemRef {
  id: string;
  kind: string;
  label?: string;
  subject?: string;
  scope?: string;
  reason?: string;
}

export interface RetainedItem extends ItemRef {
  reason:
    | 'validity'
    | 'rendering'
    | 'normal-use'
    | 'interpretation'
    | 'unknown';
  detail?: string;
}

export interface ProofRef {
  id: string;
  kind: ProofKind;
  subject: string;
  scope: string;
}

export interface WriteReport {
  applied: Array<AppliedChange>;
  remaining: Array<OccurrenceRef>;
  removed: Array<ItemRef>;
  retained: Array<RetainedItem>;
  invalidated: Array<ProofRef>;
  diagnostics: Array<Diagnostic>;
}

export interface WriteResult {
  output: Uint8Array;
  report: WriteReport;
}

export interface EditPlan {
  kind: 'edit' | 'clean';
  planVersion: 1;
  format: FormatId;
  inputDigest: string;
  libraryVersion: string;
  request: EditRequest | null;
  options: ResolvedPlanOptions;
  planDigest: string;
  applicable: boolean;
  blockers: Array<Diagnostic>;
  operations: Array<PlannedOperation>;
  plannedRemoved: Array<ItemRef>;
  plannedRetained: Array<RetainedItem>;
  effects: Array<Effect>;
  diagnostics: Array<Diagnostic>;
}
