import type {
  CborValue,
  CertificateInfo,
  Diagnostic,
  Limits,
  ProofClaim,
  ProofInfo,
  RawValue,
  Result,
  ResourceInfo,
} from '../../core/contracts/model.ts';
import type {JumbfBox} from '../jumbf/index.ts';
import type {
  AssertionRecord,
  C2paReadState,
  C2paStoreInput,
  ManifestRecord,
  ReferenceResolution,
  ResolutionContext,
  SignatureRecord,
} from './types.ts';

import {warning} from '../../core/contracts/diagnostics.ts';
import {diagnosticError, errorResult, ok} from '../../core/contracts/result.ts';
import {base64} from '../../core/primitives/canonical.ts';
import {makeProofId} from '../../core/primitives/ids.ts';
import {createBudget} from '../../core/primitives/limits.ts';
import {decodeCborWithBudget} from '../cbor/index.ts';
import {
  coseAlgorithmName,
  coseCertificates,
  findJumbfDescription,
  jumbfUuidName,
  parseCoseSign1,
} from '../jumbf/index.ts';
import {parseX509Certificate} from '../x509/index.ts';
import {buildAssertionNodes} from './assertions.ts';
import {getCborValue, isCborMap, setCborField, toCborValue} from './cbor.ts';
import {
  C2paLimitSignal,
  boxBytesOf,
  boxDescriptionLabel,
  boxUuidName,
  consumeBytes,
  consumeItems,
  isC2paLimitSignal,
  readAssertionContent,
} from './parse.ts';
import {annotateReference, parseReferenceUrl} from './references.ts';
import {MANIFEST_TYPE_NAMES} from './types.ts';

export type {C2paReadState, C2paStoreInput};

export function createC2paReadState(limits: Limits): C2paReadState {
  return {manifestCount: 0, budget: createBudget(limits)};
}

export function readC2paStore(input: C2paStoreInput): Result<ProofInfo> {
  const {boxes, bytes, limits} = input;
  if (bytes.byteLength > limits.maxInputBytes) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `C2PA store is ${bytes.byteLength} bytes; maxInputBytes is ${limits.maxInputBytes}.`
    );
  }
  const top = boxes.length === 1 ? boxes[0] : undefined;
  const topDescription = top ? findJumbfDescription(top) : undefined;
  if (
    top === undefined ||
    top.type !== 'jumb' ||
    topDescription === undefined ||
    jumbfUuidName(topDescription.uuid) !== 'c2pa' ||
    topDescription.label !== 'c2pa'
  ) {
    return errorResult(
      'C2PA_STORE_INVALID',
      'The JUMBF box is not a C2PA manifest store.'
    );
  }
  const storeLabel = topDescription.label;
  try {
    return readC2paStoreUnchecked(input, top, storeLabel);
  } catch (error) {
    if (isC2paLimitSignal(error)) {
      return diagnosticError(error.diagnostic);
    }
    throw error;
  }
}

function readC2paStoreUnchecked(
  input: C2paStoreInput,
  top: JumbfBox,
  storeLabel: string
): Result<ProofInfo> {
  const {bytes, subject, scope, limits, state} = input;
  const diagnostics: Array<Diagnostic> = [];
  const reportedReferences = new Set<string>();
  const addDiagnostic = (
    code: string,
    message: string,
    path?: string
  ): void => {
    diagnostics.push(
      warning(code, message, {
        subject,
        scope,
        ...(path === undefined ? null : {path}),
      })
    );
  };
  const reportReference = (
    url: string,
    resolution: ReferenceResolution
  ): void => {
    if (
      resolution.availability === 'unavailable' &&
      resolution.reason !== undefined &&
      resolution.reason !== 'redacted'
    ) {
      const key = `${resolution.reason}:${url}`;
      if (!reportedReferences.has(key)) {
        reportedReferences.add(key);
        addDiagnostic(
          'C2PA_REFERENCE_UNAVAILABLE',
          `C2PA reference is unavailable (${resolution.reason}): ${url}`,
          url
        );
      }
    }
  };
  const manifestBoxes = (top.children ?? []).filter((child) => {
    const uuidName = boxUuidName(child);
    return uuidName !== undefined && MANIFEST_TYPE_NAMES.has(uuidName);
  });
  if (manifestBoxes.length === 0) {
    addDiagnostic(
      'C2PA_MANIFEST_MISSING',
      'The C2PA manifest store contains no manifest superboxes.'
    );
  }
  if (state.manifestCount + manifestBoxes.length > limits.maxC2paManifests) {
    return errorResult(
      'LIMIT_EXCEEDED',
      `C2PA manifest count exceeds maxC2paManifests (${limits.maxC2paManifests}).`
    );
  }
  state.manifestCount += manifestBoxes.length;
  const manifests: Array<ManifestRecord> = [];
  const redacted = new Set<string>();
  const certificatesByDer = new Map<string, CertificateInfo>();
  const resources: Array<ResourceInfo> = [];
  const resourceIds = new Set<string>();

  const makeResource = (
    manifest: ManifestRecord,
    assertion: AssertionRecord
  ): ResourceInfo | undefined => {
    if (!assertion.embedded) {
      return undefined;
    }
    const embedded = assertion.embedded;
    const manifestPath =
      manifest.label.length > 0
        ? manifest.label
        : `manifest:${manifest.index + 1}`;
    let id = `${scope}/c2pa/${manifestPath}/${assertion.label}`;
    let ordinal = 1;
    while (resourceIds.has(id)) {
      ordinal += 1;
      id = `${scope}/c2pa/${manifestPath}/${assertion.label}:${ordinal}`;
    }
    resourceIds.add(id);
    const kind = /thumbnail/i.test(assertion.label)
      ? 'preview'
      : 'c2pa-resource';
    const resource: ResourceInfo = {
      id,
      kind,
      subject,
      label: `${assertion.label} (${manifestPath})`,
      ...(embedded.mediaType === undefined
        ? null
        : {mediaType: embedded.mediaType}),
      byteLength: embedded.bytes.byteLength,
      preview: embedded.bytes,
    };
    assertion.resource = resource;
    resources.push(resource);
    consumeItems(state.budget);
    return resource;
  };

  for (let index = 0; index < manifestBoxes.length; index += 1) {
    const manifestBox = manifestBoxes[index]!;
    const uuidName = boxUuidName(manifestBox) ?? 'c2ma';
    const descriptionLabel = boxDescriptionLabel(manifestBox);
    const label =
      descriptionLabel !== undefined && descriptionLabel.length > 0
        ? descriptionLabel
        : `manifest:${index + 1}`;
    if (descriptionLabel === undefined || descriptionLabel.length === 0) {
      addDiagnostic(
        'C2PA_MANIFEST_INVALID',
        `C2PA manifest ${index + 1} has no description label.`,
        label
      );
    }
    consumeItems(state.budget);
    const manifest: ManifestRecord = {
      index,
      box: manifestBox,
      label,
      uuidName,
      active: index === manifestBoxes.length - 1,
      assertions: [],
    };
    const children = (manifestBox.children ?? []).filter(
      (child) => child.type !== 'jumd'
    );
    const claimBoxes = children.filter(
      (child) => boxUuidName(child) === 'c2cl'
    );
    const assertionStores = children.filter(
      (child) => boxUuidName(child) === 'c2as'
    );
    const signatureBoxes = children.filter(
      (child) => boxUuidName(child) === 'c2cs'
    );
    if (claimBoxes.length !== 1) {
      addDiagnostic(
        'C2PA_MANIFEST_INVALID',
        `C2PA manifest ${label} has ${claimBoxes.length} claim boxes; exactly one is required.`,
        label
      );
    }
    if (assertionStores.length !== 1) {
      addDiagnostic(
        'C2PA_MANIFEST_INVALID',
        `C2PA manifest ${label} has ${assertionStores.length} assertion stores; exactly one is required.`,
        label
      );
    }
    if (signatureBoxes.length !== 1) {
      addDiagnostic(
        'C2PA_SIGNATURE_INVALID',
        `C2PA manifest ${label} has ${signatureBoxes.length} claim signature boxes; exactly one is required.`,
        label
      );
    }
    manifest.claimBox = claimBoxes[0];
    manifest.assertionBox = assertionStores[0];
    manifest.signatureBox = signatureBoxes[0];

    if (manifest.claimBox) {
      manifest.claimLabel =
        boxDescriptionLabel(manifest.claimBox) ?? 'c2pa.claim.v2';
      const cborBox = (manifest.claimBox.children ?? []).find(
        (child) => child.type === 'cbor'
      );
      if (!cborBox) {
        const claimBoxBytes = boxBytesOf(bytes, manifest.claimBox);
        manifest.claimBytes = claimBoxBytes;
        consumeBytes(state.budget, claimBoxBytes.byteLength);
        addDiagnostic(
          'C2PA_CLAIM_INVALID',
          `C2PA claim ${manifest.claimLabel} has no CBOR content box.`,
          `${label}/${manifest.claimLabel}`
        );
      } else {
        const payload = cborBox.payload ?? new Uint8Array();
        manifest.claimBytes = payload.slice();
        consumeBytes(state.budget, payload.byteLength);
        const decoded = decodeCborWithBudget(payload, limits, state.budget);
        if (!decoded.ok) {
          if (decoded.error.code === 'LIMIT_EXCEEDED') {
            throw new C2paLimitSignal(decoded.error);
          }
          addDiagnostic(
            'C2PA_CLAIM_INVALID',
            `C2PA claim ${manifest.claimLabel} is not valid CBOR: ${decoded.error.message}`,
            `${label}/${manifest.claimLabel}`
          );
        } else {
          manifest.claimDecoded = decoded.value;
          consumeItems(state.budget);
          if (isCborMap(decoded.value)) {
            const redactedValue = getCborValue(
              decoded.value,
              'redacted_assertions'
            );
            if (Array.isArray(redactedValue)) {
              for (const item of redactedValue) {
                if (typeof item !== 'string') {
                  continue;
                }
                const parsed = parseReferenceUrl(item, label, storeLabel);
                if ('key' in parsed) {
                  redacted.add(parsed.key);
                }
              }
            }
          }
        }
      }
    }

    if (manifest.signatureBox) {
      manifest.signatureLabel =
        boxDescriptionLabel(manifest.signatureBox) ?? 'c2pa.signature';
      const cborBox = (manifest.signatureBox.children ?? []).find(
        (child) => child.type === 'cbor'
      );
      if (!cborBox) {
        addDiagnostic(
          'C2PA_SIGNATURE_INVALID',
          `C2PA signature ${manifest.signatureLabel} has no CBOR content box.`,
          `${label}/${manifest.signatureLabel}`
        );
      } else {
        const payload = cborBox.payload ?? new Uint8Array();
        const signatureBytes = payload.slice();
        consumeBytes(state.budget, signatureBytes.byteLength);
        const parsed = parseCoseSign1(payload, limits, state.budget);
        if (!parsed.ok) {
          if (parsed.error.code === 'LIMIT_EXCEEDED') {
            throw new C2paLimitSignal(parsed.error);
          }
          addDiagnostic(
            'C2PA_SIGNATURE_INVALID',
            `C2PA signature ${manifest.signatureLabel} is not valid COSE_Sign1: ${parsed.error.message}`,
            `${label}/${manifest.signatureLabel}`
          );
          const record: SignatureRecord = {
            bytes: signatureBytes,
            rawData: null,
            certificates: [],
          };
          manifest.signature = record;
        } else {
          const cose = parsed.value;
          const records: Array<CertificateInfo> = [];
          for (const certificateBytes of coseCertificates(cose)) {
            consumeBytes(state.budget, certificateBytes.byteLength);
            const parsedCertificate = parseX509Certificate(
              certificateBytes,
              limits
            );
            let certificate: CertificateInfo;
            if (parsedCertificate.ok) {
              certificate = parsedCertificate.value;
            } else {
              if (parsedCertificate.error.code === 'LIMIT_EXCEEDED') {
                throw new C2paLimitSignal(parsedCertificate.error);
              }
              certificate = {
                der: certificateBytes.slice(),
                diagnostics: [
                  warning(
                    parsedCertificate.error.code,
                    parsedCertificate.error.message
                  ),
                ],
              };
            }
            records.push(certificate);
            const key = base64(certificate.der);
            if (!certificatesByDer.has(key)) {
              certificatesByDer.set(key, certificate);
            }
          }
          const signer = records[0]?.subject;
          const recordedCose = {
            protectedHeader: cose.protectedHeader.raw,
            unprotectedHeader: cose.unprotectedHeader.raw,
            payload: cose.payload,
            signature: cose.signature,
          };
          const decodedSignature: Record<string, CborValue> = {};
          setCborField(
            decodedSignature,
            'protectedHeader',
            toCborValue(cose.protectedHeader.raw)
          );
          setCborField(
            decodedSignature,
            'unprotectedHeader',
            toCborValue(cose.unprotectedHeader.raw)
          );
          const algorithm = cose.protectedHeader.algorithm;
          setCborField(
            decodedSignature,
            'algorithm',
            algorithm === undefined ? null : coseAlgorithmName(algorithm)
          );
          setCborField(
            decodedSignature,
            'payload',
            cose.payload === null ? null : cose.payload.slice()
          );
          setCborField(decodedSignature, 'signature', cose.signature.slice());
          const certificateSubjects: Array<CborValue> = records.map(
            (certificate) => certificate.subject ?? null
          );
          setCborField(
            decodedSignature,
            'certificateSubjects',
            certificateSubjects
          );
          manifest.signature = {
            bytes: signatureBytes,
            cose,
            rawData: recordedCose,
            decoded: decodedSignature,
            certificates: records,
            ...(signer === undefined ? null : {signer}),
          };
          if (signer !== undefined) {
            manifest.signer = signer;
          }
        }
      }
    }

    if (manifest.assertionBox) {
      const assertionChildren = (manifest.assertionBox.children ?? []).filter(
        (child) => child.type !== 'jumd'
      );
      for (
        let assertionIndex = 0;
        assertionIndex < assertionChildren.length;
        assertionIndex += 1
      ) {
        const assertionBox = assertionChildren[assertionIndex]!;
        consumeItems(state.budget);
        const assertionLabel =
          boxDescriptionLabel(assertionBox) ??
          `assertion:${assertionIndex + 1}`;
        if (boxDescriptionLabel(assertionBox) === undefined) {
          addDiagnostic(
            'C2PA_ASSERTION_INVALID',
            `C2PA assertion ${assertionIndex + 1} in ${label} has no label.`,
            label
          );
        }
        const record: AssertionRecord = {
          label: assertionLabel,
          box: assertionBox,
          contentKind: 'raw',
        };
        if (assertionBox.type === 'jumb') {
          readAssertionContent(record, input, (code, message, path) => {
            addDiagnostic(code, message, `${label}/${path ?? assertionLabel}`);
          });
        } else {
          const payload = assertionBox.payload ?? new Uint8Array();
          record.rawBytes = payload.slice();
          consumeBytes(state.budget, payload.byteLength);
          addDiagnostic(
            'C2PA_ASSERTION_INVALID',
            `C2PA assertion store in ${label} contains a non-superbox entry.`,
            label
          );
        }
        if (record.rawBytes === undefined) {
          const assertionBytes = boxBytesOf(bytes, assertionBox);
          record.rawBytes = assertionBytes;
          consumeBytes(state.budget, assertionBytes.byteLength);
        }
        manifest.assertions.push(record);
        makeResource(manifest, record);
      }
    }
    manifests.push(manifest);
  }

  const manifestsByLabel = new Map<string, Array<ManifestRecord>>();
  for (const manifest of manifests) {
    const existing = manifestsByLabel.get(manifest.label);
    if (existing && manifest.label.startsWith('manifest:') === false) {
      addDiagnostic(
        'C2PA_MANIFEST_DUPLICATE',
        `C2PA manifest label ${manifest.label} occurs more than once.`,
        manifest.label
      );
    }
    if (existing) {
      existing.push(manifest);
    } else {
      manifestsByLabel.set(manifest.label, [manifest]);
    }
  }
  const resolutionContext: ResolutionContext = {
    storeLabel,
    manifests: manifestsByLabel,
    redacted,
  };

  const manifestNodes: Array<ProofClaim> = [];
  let activeSigner: string | undefined;
  for (const manifest of manifests) {
    const manifestNodeAsserts: Array<ProofClaim> = [];
    if (manifest.claimBox) {
      const claimLabel = manifest.claimLabel ?? 'c2pa.claim.v2';
      const claimRaw: RawValue = {
        type: 'c2pa.claim',
        data: manifest.claimDecoded ?? null,
        ...(manifest.claimBytes === undefined
          ? null
          : {bytes: manifest.claimBytes}),
      };
      const claimNode: ProofClaim = {
        label: claimLabel,
        raw: claimRaw,
        ...(manifest.claimDecoded === undefined ||
        !isCborMap(manifest.claimDecoded)
          ? null
          : {decoded: toCborValue(manifest.claimDecoded)}),
      };
      if (isCborMap(manifest.claimDecoded)) {
        const fieldNodes: Array<ProofClaim> = [];
        for (const [key, value] of manifest.claimDecoded) {
          const label = typeof key === 'string' ? key : String(key);
          let decoded: CborValue;
          if (
            label === 'created_assertions' ||
            label === 'gathered_assertions'
          ) {
            decoded = annotateReference(
              value,
              manifest.label,
              resolutionContext,
              reportReference
            );
          } else {
            decoded = toCborValue(value);
          }
          fieldNodes.push({
            label,
            raw: {type: 'c2pa.claim-field', data: value},
            decoded,
          });
        }
        claimNode.assertions = fieldNodes;
      }
      manifestNodeAsserts.push(claimNode);
    }
    const assertionNodes = buildAssertionNodes(
      manifest,
      resolutionContext,
      reportReference,
      addDiagnostic
    );
    manifestNodeAsserts.push(...assertionNodes);
    if (manifest.signatureBox || manifest.signature) {
      const signatureLabel = manifest.signatureLabel ?? 'c2pa.signature';
      const signature = manifest.signature;
      manifestNodeAsserts.push({
        label: signatureLabel,
        raw: {
          type: 'c2pa.cose-sign1',
          data: signature?.rawData ?? null,
          ...(signature === undefined
            ? {bytes: boxBytesOf(bytes, manifest.signatureBox!)}
            : {bytes: signature.bytes}),
        },
        ...(signature?.decoded === undefined
          ? null
          : {decoded: signature.decoded}),
      });
    }
    const knownChildren = new Set<JumbfBox>(
      [manifest.claimBox, manifest.assertionBox, manifest.signatureBox].filter(
        (box): box is JumbfBox => box !== undefined
      )
    );
    for (const child of manifest.box.children ?? []) {
      if (child.type === 'jumd' || knownChildren.has(child)) {
        continue;
      }
      const childLabel = boxDescriptionLabel(child) ?? child.type;
      const childData: Record<string, CborValue> = {};
      setCborField(childData, 'type', child.type);
      const label = boxDescriptionLabel(child);
      if (label !== undefined) {
        setCborField(childData, 'label', label);
      }
      manifestNodeAsserts.push({
        label: childLabel,
        raw: {
          type: 'c2pa.box',
          data: childData,
          bytes: boxBytesOf(bytes, child),
        },
        decoded: childData,
      });
      consumeBytes(state.budget, child.length);
    }
    const manifestData: Record<string, CborValue> = {};
    setCborField(manifestData, 'label', manifest.label);
    setCborField(manifestData, 'type', manifest.uuidName);
    setCborField(manifestData, 'active', manifest.active);
    manifestNodes.push({
      label: manifest.label,
      raw: {type: 'c2pa.manifest', data: manifestData},
      decoded: manifestData,
      assertions: manifestNodeAsserts,
    });
    if (manifest.active) {
      activeSigner = manifest.signer;
    }
    if (manifest.signature) {
      consumeItems(state.budget, manifest.signature.certificates.length);
    }
  }

  const proof: ProofInfo = {
    id: makeProofId(subject, scope),
    kind: 'c2pa-store',
    subject,
    scope,
    format: 'c2pa',
    verification: 'not-performed',
    ...(activeSigner === undefined ? null : {signer: activeSigner}),
    certificates: [...certificatesByDer.values()],
    claims: manifestNodes,
    resources,
    diagnostics,
  };
  return ok(proof);
}
