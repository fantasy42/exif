import type {CborValue} from '../../core/contracts/model.ts';
import type {DecodedCbor} from '../cbor/index.ts';
import type {
  ParsedReferenceUrl,
  ReferenceResolution,
  ResolutionContext,
} from './types.ts';

import {
  asCborRecord,
  getCborString,
  getCborValue,
  isCborMap,
  setCborField,
  toCborValue,
} from './cbor.ts';

export function parseReferenceUrl(
  url: string,
  currentManifestLabel: string | undefined,
  storeLabel: string
): ParsedReferenceUrl | ReferenceResolution {
  if (!url.startsWith('self#jumbf=')) {
    return {availability: 'unavailable', reason: 'remote'};
  }
  const rawPath = url.slice('self#jumbf='.length);
  if (rawPath.length === 0) {
    return {availability: 'unavailable', reason: 'malformed'};
  }
  let manifestLabel: string | undefined;
  let rest: Array<string>;
  if (rawPath.startsWith('/')) {
    const segments = rawPath.slice(1).split('/');
    if (segments[0] !== storeLabel) {
      return {availability: 'unavailable', reason: 'malformed'};
    }
    manifestLabel = segments[1];
    rest = segments.slice(2);
  } else {
    if (currentManifestLabel === undefined) {
      return {availability: 'unavailable', reason: 'malformed'};
    }
    manifestLabel = currentManifestLabel;
    rest = rawPath.split('/');
  }
  if (
    manifestLabel === undefined ||
    manifestLabel.length === 0 ||
    rest.some((segment) => segment.length === 0)
  ) {
    return {availability: 'unavailable', reason: 'malformed'};
  }
  return {
    key: `/${storeLabel}/${manifestLabel}/${rest.join('/')}`,
    manifestLabel,
    rest,
  };
}

function resolveReference(
  url: string,
  currentManifestLabel: string | undefined,
  context: ResolutionContext
): ReferenceResolution {
  const parsed = parseReferenceUrl(
    url,
    currentManifestLabel,
    context.storeLabel
  );
  if ('availability' in parsed) {
    return parsed;
  }
  if (context.redacted.has(parsed.key)) {
    return {availability: 'unavailable', reason: 'redacted'};
  }
  const candidates = context.manifests.get(parsed.manifestLabel);
  if (!candidates || candidates.length === 0) {
    return {availability: 'unavailable', reason: 'absent'};
  }
  if (candidates.length > 1) {
    return {availability: 'unavailable', reason: 'ambiguous'};
  }
  const manifest = candidates[0]!;
  if (parsed.rest.length === 0) {
    return {
      availability: 'available',
      kind: 'manifest',
      manifest: manifest.label,
    };
  }
  if (parsed.rest[0] === 'c2pa.assertions') {
    if (parsed.rest.length === 1) {
      return manifest.assertionBox
        ? {
            availability: 'available',
            kind: 'assertion-store',
            manifest: manifest.label,
          }
        : {availability: 'unavailable', reason: 'absent'};
    }
    if (parsed.rest.length !== 2) {
      return {availability: 'unavailable', reason: 'malformed'};
    }
    const assertionLabel = parsed.rest[1]!;
    const assertions = manifest.assertions.filter(
      (assertion) => assertion.label === assertionLabel
    );
    if (assertions.length === 0) {
      return {availability: 'unavailable', reason: 'absent'};
    }
    if (assertions.length > 1) {
      return {availability: 'unavailable', reason: 'ambiguous'};
    }
    return {
      availability: 'available',
      kind: 'assertion',
      manifest: manifest.label,
      assertion: assertionLabel,
    };
  }
  if (parsed.rest.length !== 1) {
    return {availability: 'unavailable', reason: 'malformed'};
  }
  const boxLabel = parsed.rest[0]!;
  if (boxLabel === manifest.claimLabel) {
    return {
      availability: 'available',
      kind: 'claim',
      manifest: manifest.label,
    };
  }
  if (boxLabel === manifest.signatureLabel) {
    return {
      availability: 'available',
      kind: 'signature',
      manifest: manifest.label,
    };
  }
  return {availability: 'unavailable', reason: 'absent'};
}

function hashedUriUrl(value: DecodedCbor): string | undefined {
  if (!isCborMap(value)) {
    return undefined;
  }
  return getCborString(value, 'url');
}

export function annotateReference(
  value: DecodedCbor,
  currentManifestLabel: string | undefined,
  context: ResolutionContext,
  report?: (url: string, resolution: ReferenceResolution) => void
): CborValue {
  if (Array.isArray(value)) {
    return value.map((item) =>
      annotateReference(item, currentManifestLabel, context, report)
    );
  }
  if (isCborMap(value)) {
    const url = getCborString(value, 'url');
    const base = toCborValue(value);
    if (url === undefined) {
      return base;
    }
    const resolution = resolveReference(url, currentManifestLabel, context);
    report?.(url, resolution);
    const record = asCborRecord(base);
    if (!record) {
      return base;
    }
    const annotated: Record<string, CborValue> = {};
    for (const [key, item] of Object.entries(record)) {
      setCborField(annotated, key, item);
    }
    setCborField(annotated, 'availability', resolution.availability);
    if (resolution.reason !== undefined) {
      setCborField(annotated, 'unavailableReason', resolution.reason);
    }
    if (resolution.kind !== undefined) {
      setCborField(annotated, 'targetKind', resolution.kind);
    }
    if (resolution.manifest !== undefined) {
      setCborField(annotated, 'targetManifest', resolution.manifest);
    }
    if (resolution.assertion !== undefined) {
      setCborField(annotated, 'targetAssertion', resolution.assertion);
    }
    return annotated;
  }
  return toCborValue(value);
}

export function manifestResolutionForIngredient(
  decoded: DecodedCbor | undefined,
  manifestLabel: string | undefined,
  context: ResolutionContext
): {found: boolean; resolution?: ReferenceResolution} {
  if (!isCborMap(decoded)) {
    return {found: false};
  }
  for (const key of ['activeManifest', 'c2pa_manifest']) {
    const value = getCborValue(decoded, key);
    if (value === undefined) {
      continue;
    }
    const url = hashedUriUrl(value);
    if (url === undefined) {
      return {
        found: true,
        resolution: {availability: 'unavailable', reason: 'malformed'},
      };
    }
    return {
      found: true,
      resolution: resolveReference(url, manifestLabel, context),
    };
  }
  return {found: false};
}

export function annotateAction(
  action: DecodedCbor,
  manifestLabel: string | undefined,
  context: ResolutionContext,
  report: (url: string, resolution: ReferenceResolution) => void
): CborValue {
  const base = toCborValue(action);
  if (!isCborMap(action)) {
    return base;
  }
  const record = asCborRecord(base);
  if (!record) {
    return base;
  }
  const output: Record<string, CborValue> = {};
  for (const [key, item] of Object.entries(record)) {
    setCborField(output, key, item);
  }
  const parameters = getCborValue(action, 'parameters');
  if (isCborMap(parameters)) {
    const baseParameters = asCborRecord(toCborValue(parameters));
    if (baseParameters) {
      const annotatedParameters: Record<string, CborValue> = {};
      for (const [key, item] of Object.entries(baseParameters)) {
        setCborField(annotatedParameters, key, item);
      }
      for (const key of ['ingredients', 'ingredient']) {
        const value = getCborValue(parameters, key);
        if (value !== undefined) {
          setCborField(
            annotatedParameters,
            key,
            annotateReference(value, manifestLabel, context, report)
          );
        }
      }
      setCborField(output, 'parameters', annotatedParameters);
    }
  }
  for (const key of ['ingredients', 'ingredient']) {
    const value = getCborValue(action, key);
    if (value !== undefined) {
      setCborField(
        output,
        key,
        annotateReference(value, manifestLabel, context, report)
      );
    }
  }
  return output;
}
