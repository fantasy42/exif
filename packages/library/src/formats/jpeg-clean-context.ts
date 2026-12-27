import type {
  Diagnostic,
  Effect,
  Entry,
  Inspection,
  ItemRef,
  PlannedOperation,
  ProofRef,
  ResolvedPlanOptions,
  Result,
  RetainedItem,
  SubjectView,
} from '../core/model.ts';
import type {CleanMpfCarrier} from './jpeg-clean-assemble.ts';
import type {CleanKeptImage} from './jpeg-clean-assemble.ts';
import type {JpegUnitStructure} from './jpeg-edit-structure.ts';
import type {InsertEdit, MarkerEdit} from './jpeg-edit-support.ts';

export interface CleanFacts {
  interpretationTargets: Array<string>;
  residueTargets: Array<string>;
  invalidatedRemoved: Array<ProofRef>;
  invalidatedKept: Array<ProofRef>;
}

export interface CleanUnit {
  subjectId: string;
  kind: SubjectView['kind'];
  label: string;
  depth: number;
  scopePrefix: string;
}

export interface CleanUnitResult {
  output?: Uint8Array;
  operations: Array<PlannedOperation>;
  plannedRemoved: Array<ItemRef>;
  plannedRetained: Array<RetainedItem>;
  effects: Array<Effect>;
  diagnostics: Array<Diagnostic>;
  blockers: Array<Diagnostic>;
  invalidated: Array<ProofRef>;
  facts: CleanFacts;
}

export interface CleanSession {
  unit: CleanUnit;
  options: ResolvedPlanOptions;
  limits: ResolvedPlanOptions['limits'];
  structure: JpegUnitStructure;
  inspection: Inspection;
  subjectId: string;
  rootSubject: SubjectView;
  strip: boolean;
  facts: CleanFacts;
  removed: Array<ItemRef>;
  retained: Array<RetainedItem>;
  diagnostics: Array<Diagnostic>;
  blockers: Array<Diagnostic>;
  markerEdits: Map<number, MarkerEdit>;
  inserts: Array<InsertEdit>;
  keptImages: Array<CleanKeptImage>;
  cleanMpfCarriers: Array<CleanMpfCarrier>;
  previewResourceIds: Array<string>;
  keptProofMarkers: Set<number>;
  handledProofMarkers: Set<number>;
  addRemoved(item: ItemRef): void;
  addRetained(item: RetainedItem): void;
  addMarkerEdit(index: number, edit: MarkerEdit): Result<void>;
  syntheticId(scope: string, kind: string): string;
  entriesInScope(scope: string): Array<Entry>;
  orientationOccurrences(scope: string): Array<{
    id: string;
    scope: string;
  }>;
  cleanChild(
    bytes: Uint8Array,
    unit: CleanUnit,
    options: ResolvedPlanOptions,
    depthLimit: number
  ): Result<CleanUnitResult>;
}

export function uniqueStrings(values: Iterable<string>): Array<string> {
  return [...new Set(values)];
}

export function mergeFacts(target: CleanFacts, source: CleanFacts): void {
  target.interpretationTargets.push(...source.interpretationTargets);
  target.residueTargets.push(...source.residueTargets);
  target.invalidatedRemoved.push(...source.invalidatedRemoved);
  target.invalidatedKept.push(...source.invalidatedKept);
}

export function uniqueProofs(proofs: ReadonlyArray<ProofRef>): Array<ProofRef> {
  const seen = new Set<string>();
  const result: Array<ProofRef> = [];
  for (const proof of proofs) {
    if (seen.has(proof.id)) {
      continue;
    }
    seen.add(proof.id);
    result.push(proof);
  }
  return result;
}

export function jpegCleanReason(kind: string): string {
  if (kind === 'c2pa-store') {
    return 'PROOF_REMOVED';
  }
  if (kind === 'preview') {
    return 'PREVIEW_REMOVED';
  }
  if (kind === 'residue') {
    return 'RESIDUE_REMOVED';
  }
  if (kind === 'icc' || kind === 'orientation') {
    return 'INTERPRETATION_REMOVED';
  }
  return 'METADATA_REMOVED';
}

export function isUnderPreview(session: CleanSession, scope: string): boolean {
  return session.previewResourceIds.some(
    (resourceId) => scope === resourceId || scope.startsWith(`${resourceId}/`)
  );
}

export function addOrientationRetained(
  session: CleanSession,
  scope: string,
  label: string
): void {
  for (const occurrence of session.orientationOccurrences(scope)) {
    session.addRetained({
      id: occurrence.id,
      kind: 'orientation',
      label,
      subject: session.subjectId,
      scope,
      reason: 'interpretation',
      detail: 'Kept by default; stripInterpretation removes it.',
    });
  }
}

export function addOrientationRemoved(
  session: CleanSession,
  scope: string
): void {
  for (const occurrence of session.orientationOccurrences(scope)) {
    session.facts.interpretationTargets.push(occurrence.id);
    session.addRemoved({
      id: occurrence.id,
      kind: 'orientation',
      label: 'Appearance orientation',
      subject: session.subjectId,
      scope,
      reason: 'interpretation removed',
    });
  }
}

export function addEntryRemoved(
  session: CleanSession,
  scope: string,
  filter: (entry: Entry) => boolean,
  kind: string,
  label: string,
  reason: string
): void {
  let found = false;
  for (const entry of session.entriesInScope(scope)) {
    if (!filter(entry)) {
      continue;
    }
    found = true;
    session.addRemoved({
      id: entry.id,
      kind,
      label,
      subject: entry.subject,
      scope: entry.scope,
      reason,
    });
  }
  if (!found) {
    session.addRemoved({
      id: session.syntheticId(scope, kind),
      kind,
      label,
      subject: session.subjectId,
      scope,
      reason,
    });
  }
}
