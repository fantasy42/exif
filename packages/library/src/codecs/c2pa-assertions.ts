import type {CborValue, ProofClaim, RawValue} from '../core/model.ts';
import type {
  ManifestRecord,
  ReferenceResolution,
  ResolutionContext,
} from './c2pa-types.ts';

import {
  asCborRecord,
  getCborString,
  getCborValue,
  isCborMap,
  setCborField,
  toCborValue,
} from './c2pa-cbor.ts';
import {
  isActionsLabel,
  isIngredientLabel,
  isTrainingLabel,
} from './c2pa-parse.ts';
import {
  annotateAction,
  annotateReference,
  manifestResolutionForIngredient,
} from './c2pa-references.ts';
import {REFERENCE_FIELDS} from './c2pa-types.ts';

export function buildAssertionNodes(
  manifest: ManifestRecord,
  context: ResolutionContext,
  reportReference: (url: string, resolution: ReferenceResolution) => void,
  addDiagnostic: (code: string, message: string, path?: string) => void
): Array<ProofClaim> {
  const nodes: Array<ProofClaim> = [];
  for (const assertion of manifest.assertions) {
    const children: Array<ProofClaim> = [];
    let decoded: CborValue | undefined;
    if (assertion.contentKind === 'cbor') {
      decoded =
        assertion.decoded === undefined
          ? undefined
          : toCborValue(assertion.decoded);
    } else if (assertion.contentKind === 'json') {
      decoded = assertion.decodedJson;
    } else if (assertion.contentKind === 'embedded-file') {
      const embedded = assertion.embedded;
      if (embedded) {
        const object: Record<string, CborValue> = {};
        setCborField(
          object,
          'mediaType',
          embedded.mediaType === undefined ? null : embedded.mediaType
        );
        setCborField(
          object,
          'fileName',
          embedded.fileName === undefined ? null : embedded.fileName
        );
        setCborField(object, 'byteLength', embedded.bytes.byteLength);
        decoded = object;
      }
    }
    if (
      (assertion.contentKind === 'cbor' || assertion.contentKind === 'json') &&
      isActionsLabel(assertion.label) &&
      isCborMap(assertion.decoded)
    ) {
      const actions = getCborValue(assertion.decoded, 'actions');
      if (Array.isArray(actions)) {
        actions.forEach((action, index) => {
          const actionRecord = isCborMap(action)
            ? getCborString(action, 'action')
            : undefined;
          const actionLabel =
            actionRecord === undefined ? `action:${index + 1}` : actionRecord;
          children.push({
            label: actionLabel,
            raw: {type: 'c2pa.action', data: action},
            decoded: annotateAction(
              action,
              manifest.label,
              context,
              reportReference
            ),
          });
        });
      }
    } else if (
      (assertion.contentKind === 'cbor' || assertion.contentKind === 'json') &&
      isIngredientLabel(assertion.label) &&
      isCborMap(assertion.decoded)
    ) {
      const ingredientMap = assertion.decoded;
      const manifestReference = manifestResolutionForIngredient(
        ingredientMap,
        manifest.label,
        context
      );
      if (manifestReference.found && manifestReference.resolution) {
        if (manifestReference.resolution.availability === 'unavailable') {
          const reason = manifestReference.resolution.reason ?? 'absent';
          addDiagnostic(
            'C2PA_INGREDIENT_UNAVAILABLE',
            `C2PA ingredient in ${manifest.label} has an unavailable manifest reference (${reason}).`,
            `${manifest.label}/${assertion.label}`
          );
          if (reason === 'remote') {
            addDiagnostic(
              'C2PA_REMOTE_REFERENCE',
              'C2PA ingredient references a remote manifest; it was not fetched.',
              `${manifest.label}/${assertion.label}`
            );
          }
        }
      }
      for (const [key, value] of ingredientMap) {
        if (typeof key !== 'string' || !REFERENCE_FIELDS.has(key)) {
          continue;
        }
        children.push({
          label: key,
          raw: {type: 'c2pa.hashed-uri', data: value},
          decoded: annotateReference(
            value,
            manifest.label,
            context,
            reportReference
          ),
        });
      }
      const ingredientView = asCborRecord(decoded);
      if (ingredientView) {
        if (!manifestReference.found) {
          setCborField(ingredientView, 'availability', 'available');
        } else if (manifestReference.resolution?.availability === 'available') {
          setCborField(ingredientView, 'availability', 'available');
          if (manifestReference.resolution.manifest !== undefined) {
            setCborField(
              ingredientView,
              'resolvedManifest',
              manifestReference.resolution.manifest
            );
          }
        } else {
          setCborField(ingredientView, 'availability', 'unavailable');
          setCborField(
            ingredientView,
            'unavailableReason',
            manifestReference.resolution?.reason ?? 'absent'
          );
        }
      }
    } else if (
      assertion.contentKind === 'cbor' &&
      isTrainingLabel(assertion.label) &&
      isCborMap(assertion.decoded)
    ) {
      const entries = getCborValue(assertion.decoded, 'entries');
      if (isCborMap(entries)) {
        for (const [key, value] of entries) {
          if (typeof key !== 'string') {
            continue;
          }
          children.push({
            label: key,
            raw: {type: 'c2pa.training-entry', data: value},
            decoded: toCborValue(value),
          });
        }
      }
    }
    const rawType =
      assertion.contentKind === 'embedded-file'
        ? 'c2pa.assertion.embedded-file'
        : assertion.contentKind === 'json'
          ? 'c2pa.assertion.json'
          : assertion.contentKind === 'cbor'
            ? 'c2pa.assertion'
            : 'c2pa.assertion.raw';
    const raw: RawValue = {
      type: rawType,
      data:
        assertion.contentKind === 'cbor'
          ? (assertion.decoded ?? null)
          : assertion.contentKind === 'json'
            ? (assertion.decodedJson ?? null)
            : assertion.contentKind === 'embedded-file'
              ? {
                  ...(assertion.embedded?.mediaType === undefined
                    ? null
                    : {mediaType: assertion.embedded.mediaType}),
                  ...(assertion.embedded?.fileName === undefined
                    ? null
                    : {fileName: assertion.embedded.fileName}),
                }
              : null,
      ...(assertion.rawBytes === undefined
        ? null
        : {bytes: assertion.rawBytes}),
    };
    nodes.push({
      label: assertion.label,
      raw,
      ...(decoded === undefined ? null : {decoded}),
      ...(children.length === 0 ? null : {assertions: children}),
    });
  }
  return nodes;
}
