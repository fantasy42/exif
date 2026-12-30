import type {
  Diagnostic,
  Entry,
  FamilyId,
  FieldCapability,
  FieldView,
  FormatCapabilities,
  FormatInfo,
  Inspection,
  Limits,
  Occurrence,
  ProofInfo,
  RawValue,
  ResourceInfo,
  SubjectView,
  TypedValue,
  ValueKind,
} from '../../core/contracts/model.ts';
import type {FieldDefinition, FieldId} from '../../core/fields/registry.ts';

import {error} from '../../core/contracts/diagnostics.ts';
import {FIELD_DEFINITIONS} from '../../core/fields/registry.ts';
import {makeEntryId, makeOccurrenceId} from '../../core/primitives/ids.ts';
import {
  consumeCollectionItem,
  consumeDecodedBytes,
  consumeEntry,
  consumeStringCodeUnits,
  createBudget,
} from '../../core/primitives/limits.ts';
import {isUnknownRecord} from '../../core/primitives/unknown.ts';
import {typedValuesEqual} from '../../core/values/normalize.ts';

export class InspectionLimitSignal extends Error {
  readonly diagnostic: Diagnostic;
  readonly inspectionLimitSignal = true;

  constructor(diagnostic: Diagnostic) {
    super(diagnostic.message);
    this.name = 'InspectionLimitSignal';
    this.diagnostic = diagnostic;
  }
}

export function isImageFieldDefinition(definition: FieldDefinition): boolean {
  return (
    definition.baselineImage ||
    definition.image.addable ||
    definition.image.primaryFamily !== undefined ||
    definition.exif !== undefined ||
    definition.iptc !== undefined
  );
}

export const IMAGE_FIELD_DEFINITIONS: ReadonlyArray<FieldDefinition> =
  FIELD_DEFINITIONS.filter(isImageFieldDefinition);

export function createImageCapabilities(): FormatCapabilities {
  const fields: Partial<Record<FieldId, FieldCapability>> = {};
  for (const definition of IMAGE_FIELD_DEFINITIONS) {
    const structural = definition.id === 'technical.bitsPerChannel';
    fields[definition.id] = structural
      ? {
          read: true,
          add: false,
          edit: false,
          delete: false,
          reason: 'STRUCTURAL_READ_ONLY',
        }
      : {
          read: true,
          add: definition.image.addable,
          edit: true,
          delete: true,
        };
  }
  return {operations: {edit: true, clean: true}, fields};
}

interface SubjectDraft {
  view: Omit<SubjectView, 'fields'>;
  occurrences: Map<FieldId, Array<Occurrence>>;
}

export interface AddEntryInput {
  subject: string;
  scope: string;
  family: FamilyId;
  key: string;
  part?: string;
  raw: RawValue;
  role: Entry['role'];
  editable: boolean;
  deletable: boolean;
  value?: TypedValue | null;
  valueState?: Entry['valueState'];
  diagnostics?: Array<Diagnostic>;
}

export interface AddOccurrenceInput {
  subject: string;
  field: FieldId;
  valueKind: ValueKind;
  location: string;
  part?: string;
  scope: string;
  entries: Array<string>;
  value: TypedValue | null;
  state: Occurrence['state'];
  editable: boolean;
  deletable: boolean;
}

function languageBucket(value: TypedValue | null): string {
  if (value?.kind === 'text') {
    if (value.lang === undefined || value.lang === 'x-default') {
      return 'default';
    }
    return `lang:${value.lang}`;
  }
  return 'default';
}

function computeDisagreement(occurrences: Array<Occurrence>): boolean {
  const buckets = new Map<string, TypedValue | null>();
  for (const occurrence of occurrences) {
    const bucket = languageBucket(occurrence.value);
    if (!buckets.has(bucket)) {
      buckets.set(bucket, occurrence.value);
      continue;
    }
    if (!typedValuesEqual(buckets.get(bucket), occurrence.value)) {
      return true;
    }
  }
  return false;
}

export class ImageInspectionDraft {
  readonly entries: Array<Entry> = [];
  readonly resources: Array<ResourceInfo> = [];
  readonly proofs: Array<ProofInfo> = [];
  readonly diagnostics: Array<Diagnostic> = [];
  readonly subjects: Array<SubjectDraft> = [];
  private readonly limits: Limits;
  private readonly budget;
  private readonly subjectIndex = new Map<string, SubjectDraft>();
  private readonly entryIds = new Set<string>();
  private readonly entriesById = new Map<string, Entry>();
  private readonly occurrenceIds = new Set<string>();
  private readonly resourceIds = new Set<string>();
  private readonly proofIds = new Set<string>();

  constructor(limits: Limits) {
    this.limits = limits;
    this.budget = createBudget(limits);
  }

  establishSubject(
    id: string,
    kind: SubjectView['kind'],
    label: string,
    format?: FormatInfo
  ): void {
    if (this.subjectIndex.has(id)) {
      return;
    }
    const capabilities = format ? createImageCapabilities() : undefined;
    const view: Omit<SubjectView, 'fields'> = {
      id,
      kind,
      label,
      ...(format === undefined ? null : {format}),
      ...(capabilities === undefined ? null : {capabilities}),
    };
    const subject: SubjectDraft = {view, occurrences: new Map()};
    this.subjects.push(subject);
    this.subjectIndex.set(id, subject);
  }

  addEntry(input: AddEntryInput): Entry {
    const consumedEntry = consumeEntry(this.budget);
    if (!consumedEntry.ok) {
      throw new InspectionLimitSignal(consumedEntry.error);
    }
    if (input.raw.bytes !== undefined) {
      const consumedBytes = consumeDecodedBytes(
        this.budget,
        input.raw.bytes.byteLength
      );
      if (!consumedBytes.ok) {
        throw new InspectionLimitSignal(consumedBytes.error);
      }
    }
    if (input.raw.text !== undefined) {
      const consumedText = consumeStringCodeUnits(this.budget, input.raw.text);
      if (!consumedText.ok) {
        throw new InspectionLimitSignal(consumedText.error);
      }
    }
    const id = makeEntryId(
      input.subject,
      input.scope,
      input.family,
      input.key,
      input.part
    );
    if (this.entryIds.has(id)) {
      throw new TypeError(`Duplicate entry id at ${input.key}.`);
    }
    this.entryIds.add(id);
    const entry: Entry = {
      id,
      subject: input.subject,
      scope: input.scope,
      family: input.family,
      key: input.key,
      raw: input.raw,
      role: input.role,
      editable: input.editable,
      deletable: input.deletable,
      ...(input.value === undefined ? null : {value: input.value}),
      ...(input.valueState === undefined
        ? null
        : {valueState: input.valueState}),
      diagnostics: input.diagnostics ? [...input.diagnostics] : [],
    };
    this.entries.push(entry);
    this.entriesById.set(id, entry);
    return entry;
  }

  findEntry(id: string): Entry | undefined {
    return this.entriesById.get(id);
  }

  addOccurrence(input: AddOccurrenceInput): Occurrence {
    const subject = this.subjectIndex.get(input.subject);
    if (!subject) {
      throw new TypeError(`Subject ${input.subject} is not established.`);
    }
    const id = makeOccurrenceId(
      input.subject,
      input.field,
      input.location,
      input.part
    );
    const occurrence: Occurrence = {
      id,
      subject: input.subject,
      scope: input.scope,
      entries: [...input.entries],
      value: input.value,
      state: input.state,
      editable: input.editable,
      deletable: input.deletable,
    };
    if (this.occurrenceIds.has(id)) {
      throw new TypeError(`Duplicate occurrence id for ${input.field}.`);
    }
    const consumed = consumeCollectionItem(this.budget);
    if (!consumed.ok) {
      throw new InspectionLimitSignal(consumed.error);
    }
    this.occurrenceIds.add(id);
    const existing = subject.occurrences.get(input.field);
    if (existing) {
      existing.push(occurrence);
    } else {
      subject.occurrences.set(input.field, [occurrence]);
    }
    return occurrence;
  }

  addResource(resource: ResourceInfo): ResourceInfo {
    const consumed = consumeCollectionItem(this.budget);
    if (!consumed.ok) {
      throw new InspectionLimitSignal(consumed.error);
    }
    if (this.resourceIds.has(resource.id)) {
      throw new TypeError(`Duplicate resource id ${resource.id}.`);
    }
    this.resourceIds.add(resource.id);
    this.resources.push(resource);
    return resource;
  }

  addProof(proof: ProofInfo): ProofInfo {
    const consumed = consumeCollectionItem(this.budget);
    if (!consumed.ok) {
      throw new InspectionLimitSignal(consumed.error);
    }
    if (this.proofIds.has(proof.id)) {
      throw new TypeError(`Duplicate proof id ${proof.id}.`);
    }
    this.proofIds.add(proof.id);
    this.proofs.push(proof);
    return proof;
  }

  addDiagnostic(diagnostic: Diagnostic): void {
    this.diagnostics.push(diagnostic);
  }

  getLimits(): Limits {
    return this.limits;
  }

  build(format: FormatInfo): Inspection {
    const fieldsBySubject = new Map<string, Array<FieldView>>();
    for (const subject of this.subjects) {
      const fields: Array<FieldView> = [];
      for (const definition of IMAGE_FIELD_DEFINITIONS) {
        const occurrences = subject.occurrences.get(definition.id);
        if (!occurrences || occurrences.length === 0) {
          continue;
        }
        fields.push({
          field: definition.id,
          valueKind: definition.valueKind,
          occurrences,
          disagreement: computeDisagreement(occurrences),
        });
      }
      fieldsBySubject.set(subject.view.id, fields);
    }
    const subjects: Array<SubjectView> = this.subjects.map((subject) => ({
      ...subject.view,
      fields: fieldsBySubject.get(subject.view.id) ?? [],
    }));
    const root = subjects[0];
    if (!root?.capabilities) {
      throw new TypeError('Root subject capabilities are missing.');
    }
    const entryDiagnostics = this.entries.flatMap((entry) => entry.diagnostics);
    return {
      format,
      subjects,
      resources: this.resources,
      entries: this.entries,
      proofs: this.proofs,
      diagnostics: [...this.diagnostics, ...entryDiagnostics],
      capabilities: root.capabilities,
    };
  }
}

export function limitDiagnostic(signal: unknown): Diagnostic | null {
  if (
    !isUnknownRecord(signal) ||
    signal.inspectionLimitSignal !== true ||
    !('diagnostic' in signal)
  ) {
    return null;
  }
  return isDiagnostic(signal.diagnostic) ? signal.diagnostic : null;
}

function isDiagnostic(value: unknown): value is Diagnostic {
  return (
    isUnknownRecord(value) &&
    typeof value.code === 'string' &&
    typeof value.message === 'string' &&
    (value.severity === 'info' ||
      value.severity === 'warning' ||
      value.severity === 'error')
  );
}

export function structuralReadOnlyDiagnostic(
  subject: string,
  scope: string
): Diagnostic {
  return error(
    'STRUCTURAL_READ_ONLY',
    'Structural bits-per-channel values are read-only.',
    {subject, scope}
  );
}
