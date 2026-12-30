import type {
  TiffEdit,
  TiffIfdAddition,
  TiffIfdRemoval,
} from '../../../codecs/exif-tiff/index.ts';
import type {
  Diagnostic,
  Limits,
  Occurrence,
  PlannedOperation,
  Result,
} from '../../../core/contracts/model.ts';
import type {ExifIfdKind} from '../../../core/fields/registry.ts';
import type {EncodedExifAtom} from '../../../image/exif/index.ts';
import type {JpegFile} from '../container/types.ts';
import type {RootExifCarrier} from './exif-carriers.ts';
import type {
  CarrierState,
  CompanionTarget,
  NewCarrierState,
  WriteIntent,
} from './exif-state.ts';

import {
  decodeTiffIntegers,
  encodeTiffNumbers,
} from '../../../codecs/exif-tiff/index.ts';
import {errorResult, ok} from '../../../core/contracts/result.ts';
import {getFieldDefinition} from '../../../core/fields/registry.ts';
import {
  companionMappingsOf,
  desiredExifCompanions,
  encodeExifFieldValue,
} from '../../../image/exif/index.ts';
import {
  resolveExifAddHome,
  resolvePrimaryExifOccurrence,
} from './exif-carriers.ts';
import {
  RESOLUTION_UNIT_TAG,
  byteOrderOf,
  findCompanionTarget,
  findOccurrence,
  originalResolutionPresence,
  putCreatedEntry,
  putExistingEdit,
  putNewEntry,
  resolutionKey,
  resolveAddCompanions,
  rootIfdOffset,
} from './exif-state.ts';

export interface CompiledExifEdits {
  existing: Map<
    number,
    {
      edits: Array<TiffEdit>;
      additions: Array<TiffIfdAddition>;
      removals: Array<TiffIfdRemoval>;
    }
  >;
  newCarrierEntries: Map<ExifIfdKind, Array<EncodedExifAtom>>;
  operationErrors: Map<number, Diagnostic>;
}
export function compileJpegExifEdits(input: {
  jpeg: JpegFile;
  carriers: ReadonlyArray<RootExifCarrier>;
  addCarriers?: ReadonlyArray<RootExifCarrier>;
  scopePrefix?: string;
  inspection: {
    subjects: ReadonlyArray<{
      id: string;
      fields: ReadonlyArray<{
        field: string;
        occurrences: ReadonlyArray<Occurrence>;
      }>;
    }>;
  };
  operations: ReadonlyArray<PlannedOperation>;
  limits: Limits;
}): Result<CompiledExifEdits> {
  const {carriers, inspection, operations} = input;
  const addCarriers = input.addCarriers ?? carriers;
  const operationErrors = new Map<number, Diagnostic>();
  const intents: Array<WriteIntent> = [];
  for (let opIndex = 0; opIndex < operations.length; opIndex += 1) {
    const operation = operations[opIndex]!;
    if (
      (operation.outcome !== 'add' &&
        operation.outcome !== 'replace' &&
        operation.outcome !== 'remove') ||
      operation.field === undefined ||
      operation.subject !== 'root'
    ) {
      continue;
    }
    const definition = getFieldDefinition(operation.field);
    if (!definition) {
      operationErrors.set(opIndex, {
        code: 'OPERATION_UNSUPPORTED',
        severity: 'error',
        message: `Field ${operation.field} is not in the registry.`,
      });
      continue;
    }
    if (operation.outcome === 'add') {
      if (operation.value === undefined) {
        operationErrors.set(opIndex, {
          code: 'VALUE_INVALID',
          severity: 'error',
          message: 'An add operation needs its value.',
        });
        continue;
      }
      const home = resolveExifAddHome(
        definition,
        addCarriers,
        input.scopePrefix
      );
      if (!home.ok) {
        operationErrors.set(opIndex, home.error);
        continue;
      }
      const addCompanions = resolveAddCompanions(definition, home.value);
      if (!addCompanions.ok) {
        operationErrors.set(opIndex, addCompanions.error);
        continue;
      }
      intents.push({
        opIndex,
        kind: 'set',
        definition,
        value: operation.value,
        isAdd: true,
        mapping: home.value.mapping,
        carrier: home.value.carrier ?? null,
        ...(home.value.ifd === undefined ? null : {valueIfd: home.value.ifd}),
        valueIfdKind: home.value.ifdKind,
        valueCreate: home.value.createIfd || home.value.isNewCarrier,
        carriers,
        companions: addCompanions.value.companions,
        ambiguousCompanions: addCompanions.value.ambiguous,
      });
      continue;
    }
    if (operation.occurrence === undefined) {
      operationErrors.set(opIndex, {
        code: 'TARGET_INVALID',
        severity: 'error',
        message: 'A replace or delete operation needs an occurrence id.',
      });
      continue;
    }
    const found = findOccurrence(inspection, operation.occurrence);
    if (!found || found.field !== operation.field) {
      operationErrors.set(opIndex, {
        code: 'TARGET_INVALID',
        severity: 'error',
        message: `Occurrence ${operation.occurrence} does not exist for ${operation.field}.`,
      });
      continue;
    }
    const resolved = resolvePrimaryExifOccurrence(
      found.occurrence,
      definition,
      carriers
    );
    if (!resolved.ok) {
      operationErrors.set(opIndex, {
        code:
          resolved.reason === 'UNSUPPORTED_HOME'
            ? 'OPERATION_UNSUPPORTED'
            : resolved.reason,
        severity: 'error',
        message:
          resolved.reason === 'UNSUPPORTED_HOME'
            ? `Occurrence ${found.occurrence.id} is not in a writable root EXIF home.`
            : resolved.reason === 'EXIF_COMPANION_AMBIGUOUS'
              ? 'EXIF companion ownership is ambiguous.'
              : resolved.message,
      });
      continue;
    }
    if (resolved.value.ambiguousCompanionTags.length > 0) {
      operationErrors.set(opIndex, {
        code: 'EXIF_COMPANION_AMBIGUOUS',
        severity: 'error',
        message: `Companion tag 0x${resolved.value.ambiguousCompanionTags[0]!.toString(16)} is ambiguous.`,
      });
      continue;
    }
    if (operation.outcome === 'replace') {
      if (operation.value === undefined) {
        operationErrors.set(opIndex, {
          code: 'VALUE_INVALID',
          severity: 'error',
          message: 'A replace operation needs its value.',
        });
        continue;
      }
      intents.push({
        opIndex,
        kind: 'set',
        definition,
        value: operation.value,
        isAdd: false,
        mapping: resolved.value.mapping,
        carrier: resolved.value.carrier,
        valueIfd: resolved.value.ifd,
        valueIfdKind: resolved.value.mapping.ifd,
        valueCreate: false,
        carriers,
        companions: resolved.value.companions,
        ambiguousCompanions: [],
      });
    } else {
      intents.push({
        opIndex,
        kind: 'delete',
        definition,
        isAdd: false,
        mapping: resolved.value.mapping,
        carrier: resolved.value.carrier,
        valueIfd: resolved.value.ifd,
        valueIfdKind: resolved.value.mapping.ifd,
        valueCreate: false,
        carriers,
        companions: resolved.value.companions,
        ambiguousCompanions: [],
      });
    }
  }
  const resolutionFinal = new Map<string, {x: boolean; y: boolean}>();
  for (const intent of intents) {
    if (
      intent.definition.id !== 'technical.xResolution' &&
      intent.definition.id !== 'technical.yResolution'
    ) {
      continue;
    }
    const key = resolutionKey(intent);
    if (key === null) {
      continue;
    }
    const presence =
      resolutionFinal.get(key) ?? originalResolutionPresence(intent);
    if (intent.definition.id === 'technical.xResolution') {
      presence.x = intent.kind === 'set';
    } else {
      presence.y = intent.kind === 'set';
    }
    resolutionFinal.set(key, presence);
  }
  const existingStates = new Map<number, CarrierState>();
  const newCarrier: NewCarrierState = {entries: new Map()};
  const carrierFor = (intent: WriteIntent): CarrierState | null => {
    if (!intent.carrier) {
      return null;
    }
    const state = existingStates.get(intent.carrier.ordinal) ?? {
      edits: new Map(),
      created: new Map(),
    };
    existingStates.set(intent.carrier.ordinal, state);
    return state;
  };
  for (const intent of intents) {
    if (intent.ambiguousCompanions.length > 0) {
      operationErrors.set(intent.opIndex, {
        code: 'EXIF_COMPANION_AMBIGUOUS',
        severity: 'error',
        message: `Companion tag 0x${intent.ambiguousCompanions[0]!.toString(16)} is ambiguous.`,
      });
      continue;
    }
    const byteOrder = byteOrderOf(intent);
    const state = carrierFor(intent);
    const targetValue = (): Result<
      | {kind: 'existing'; ifdOffset: number}
      | {kind: 'created'; parentIfdOffset: number; ifdKind: ExifIfdKind}
      | {kind: 'new'; ifdKind: ExifIfdKind}
    > => {
      if (intent.carrier === null) {
        return ok({kind: 'new', ifdKind: intent.valueIfdKind});
      }
      if (intent.valueIfd) {
        return ok({kind: 'existing', ifdOffset: intent.valueIfd.offset});
      }
      const rootOffset = rootIfdOffset(intent.carrier);
      if (rootOffset === undefined) {
        return errorResult(
          'TIFF_EDIT_INVALID',
          'EXIF carrier has no IFD0 to own a new child IFD.'
        );
      }
      if (intent.valueIfdKind === 'ifd0') {
        return ok({kind: 'existing', ifdOffset: rootOffset});
      }
      return ok({
        kind: 'created',
        parentIfdOffset: rootOffset,
        ifdKind: intent.valueIfdKind,
      });
    };
    const putAtom = (
      target: {kind: 'existing'; ifdOffset: number} | CompanionTarget,
      atom: EncodedExifAtom,
      replace: boolean
    ): Result<void> => {
      if (target.kind === 'existing') {
        if (state === null) {
          return errorResult(
            'TIFF_EDIT_INVALID',
            'An existing IFD target needs an existing carrier.'
          );
        }
        return putExistingEdit(state, target.ifdOffset, atom.tag, {
          valueBytes: atom.valueBytes,
          type: atom.type,
          allowTypeChange: replace,
        });
      }
      if (target.kind === 'created') {
        if (state === null) {
          return errorResult(
            'TIFF_EDIT_INVALID',
            'A created IFD target needs an existing carrier.'
          );
        }
        return putCreatedEntry(
          state,
          target.parentIfdOffset,
          target.ifdKind,
          atom
        );
      }
      return putNewEntry(newCarrier, target.ifdKind, atom);
    };
    const putDelete = (ifdOffset: number, tag: number): Result<void> => {
      if (state === null) {
        return errorResult(
          'TIFF_EDIT_INVALID',
          'A delete target needs an existing carrier.'
        );
      }
      return putExistingEdit(state, ifdOffset, tag, {valueBytes: null});
    };
    if (intent.kind === 'delete') {
      const valueIfd = intent.valueIfd;
      if (!valueIfd) {
        operationErrors.set(intent.opIndex, {
          code: 'TIFF_EDIT_INVALID',
          severity: 'error',
          message: 'Delete operation has no existing IFD.',
        });
        continue;
      }
      const deleted = putDelete(valueIfd.offset, intent.mapping.tag);
      if (!deleted.ok) {
        operationErrors.set(intent.opIndex, deleted.error);
        continue;
      }
      let failed = false;
      for (const companionMapping of companionMappingsOf(intent.definition)) {
        if (companionMapping.tag === RESOLUTION_UNIT_TAG) {
          continue;
        }
        const companion = intent.companions.get(companionMapping.tag);
        if (!companion) {
          continue;
        }
        const removed = putDelete(companion.ifd.offset, companionMapping.tag);
        if (!removed.ok) {
          operationErrors.set(intent.opIndex, removed.error);
          failed = true;
          break;
        }
      }
      if (failed) {
        continue;
      }
      if (
        intent.definition.id === 'technical.xResolution' ||
        intent.definition.id === 'technical.yResolution'
      ) {
        const key = resolutionKey(intent);
        const presence = key === null ? undefined : resolutionFinal.get(key);
        if (key !== null && presence && !presence.x && !presence.y) {
          const unit = intent.companions.get(RESOLUTION_UNIT_TAG);
          if (unit) {
            const removedUnit = putDelete(unit.ifd.offset, RESOLUTION_UNIT_TAG);
            if (!removedUnit.ok) {
              operationErrors.set(intent.opIndex, removedUnit.error);
            }
          }
        }
      }
      continue;
    }
    const value = intent.value;
    if (value === undefined) {
      operationErrors.set(intent.opIndex, {
        code: 'VALUE_INVALID',
        severity: 'error',
        message: 'A set operation needs its value.',
      });
      continue;
    }
    const isResolution =
      intent.definition.id === 'technical.xResolution' ||
      intent.definition.id === 'technical.yResolution';
    let resolutionUnit: 2 | 3 = 2;
    let writeUnit = false;
    if (isResolution) {
      const unitEntry = intent.companions.get(RESOLUTION_UNIT_TAG);
      const key = resolutionKey(intent);
      const presence = key === null ? undefined : resolutionFinal.get(key);
      const sibling =
        intent.definition.id === 'technical.xResolution'
          ? (presence?.y ?? false)
          : (presence?.x ?? false);
      if (unitEntry) {
        const decoded = decodeTiffIntegers(unitEntry.entry, byteOrder);
        if (
          decoded.ok &&
          decoded.value.length === 1 &&
          (decoded.value[0] === 2 || decoded.value[0] === 3)
        ) {
          resolutionUnit = decoded.value[0];
        } else {
          if (sibling) {
            operationErrors.set(intent.opIndex, {
              code: 'VALUE_NOT_REPRESENTABLE',
              severity: 'error',
              message:
                'ResolutionUnit is invalid and another resolution occurrence shares it.',
            });
            continue;
          }
          resolutionUnit = 2;
          writeUnit = true;
        }
      } else {
        writeUnit = intent.isAdd || intent.carrier === null || !intent.valueIfd;
      }
    }
    const encoded = encodeExifFieldValue({
      definition: intent.definition,
      tag: intent.mapping.tag,
      value,
      byteOrder,
      ...(isResolution ? {resolutionUnit} : null),
    });
    if (!encoded.ok) {
      operationErrors.set(intent.opIndex, encoded.error);
      continue;
    }
    const valueTarget = targetValue();
    if (!valueTarget.ok) {
      operationErrors.set(intent.opIndex, valueTarget.error);
      continue;
    }
    const placedValue = putAtom(
      valueTarget.value,
      encoded.value,
      !intent.isAdd
    );
    if (!placedValue.ok) {
      operationErrors.set(intent.opIndex, placedValue.error);
      continue;
    }
    if (isResolution && writeUnit) {
      const unitBytes = encodeTiffNumbers(3, [resolutionUnit], byteOrder);
      if (!unitBytes.ok) {
        operationErrors.set(intent.opIndex, unitBytes.error);
        continue;
      }
      const placedUnit = putAtom(
        valueTarget.value,
        {tag: RESOLUTION_UNIT_TAG, type: 3, valueBytes: unitBytes.value},
        Boolean(intent.companions.get(RESOLUTION_UNIT_TAG))
      );
      if (!placedUnit.ok) {
        operationErrors.set(intent.opIndex, placedUnit.error);
        continue;
      }
    }
    const desired = desiredExifCompanions({
      definition: intent.definition,
      value,
      byteOrder,
    });
    if (!desired.ok) {
      operationErrors.set(intent.opIndex, desired.error);
      continue;
    }
    const desiredTags = new Set<number>(desired.value.map((atom) => atom.tag));
    if (isResolution) {
      desiredTags.add(RESOLUTION_UNIT_TAG);
    }
    let companionFailed = false;
    for (const atom of desired.value) {
      const target = findCompanionTarget(intent, atom.ifd, atom.tag);
      if (!target.ok) {
        operationErrors.set(intent.opIndex, target.error);
        companionFailed = true;
        break;
      }
      const existing = intent.companions.get(atom.tag);
      const placed = putAtom(target.value, atom, Boolean(existing));
      if (!placed.ok) {
        operationErrors.set(intent.opIndex, placed.error);
        companionFailed = true;
        break;
      }
    }
    if (companionFailed) {
      continue;
    }
    for (const companionMapping of companionMappingsOf(intent.definition)) {
      if (
        companionMapping.tag === RESOLUTION_UNIT_TAG ||
        desiredTags.has(companionMapping.tag)
      ) {
        continue;
      }
      const existing = intent.companions.get(companionMapping.tag);
      if (!existing) {
        continue;
      }
      const removed = putDelete(existing.ifd.offset, companionMapping.tag);
      if (!removed.ok) {
        operationErrors.set(intent.opIndex, removed.error);
      }
    }
  }
  const existing = new Map<
    number,
    {
      edits: Array<TiffEdit>;
      additions: Array<TiffIfdAddition>;
      removals: Array<TiffIfdRemoval>;
    }
  >();
  for (const [ordinal, state] of existingStates) {
    const edits: Array<TiffEdit> = [];
    for (const ifdOffset of [...state.edits.keys()].sort(
      (left, right) => left - right
    )) {
      const byTag = state.edits.get(ifdOffset)!;
      for (const tag of [...byTag.keys()].sort((left, right) => left - right)) {
        const spec = byTag.get(tag)!;
        edits.push({
          ifdOffset,
          tag,
          valueBytes: spec.valueBytes,
          ...(spec.type === undefined ? null : {type: spec.type}),
          ...(spec.allowTypeChange === true ? {allowTypeChange: true} : null),
        });
      }
    }
    const additions: Array<TiffIfdAddition> = [];
    for (const created of [...state.created.values()].sort(
      (left, right) =>
        left.parentIfdOffset - right.parentIfdOffset ||
        left.pointerTag - right.pointerTag
    )) {
      if (created.entries.size === 0) {
        continue;
      }
      additions.push({
        parentIfdOffset: created.parentIfdOffset,
        pointerTag: created.pointerTag,
        entries: [...created.entries.values()]
          .sort((left, right) => left.tag - right.tag)
          .map((atom) => ({
            tag: atom.tag,
            type: atom.type,
            valueBytes: atom.valueBytes,
          })),
      });
    }
    if (edits.length > 0 || additions.length > 0) {
      existing.set(ordinal, {edits, additions, removals: []});
    }
  }
  const newCarrierEntries = new Map<ExifIfdKind, Array<EncodedExifAtom>>();
  for (const [kind, entries] of newCarrier.entries) {
    if (entries.size > 0) {
      newCarrierEntries.set(
        kind,
        [...entries.values()].sort((left, right) => left.tag - right.tag)
      );
    }
  }
  return ok({existing, newCarrierEntries, operationErrors});
}
