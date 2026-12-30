import type {
  ProofClaim,
  ProofInfo,
} from '../../../packages/library/src/core/contracts/model.ts';
import type {UnknownRecord} from '../../../packages/library/src/core/primitives/unknown.ts';

import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {describe, expect, test} from 'vite-plus/test';

import {isUnknownRecord} from '../../../packages/library/src/core/primitives/unknown.ts';
import {inspectJpeg} from '../../../packages/library/src/formats/jpeg/inspect/jpeg.ts';
import {REPOSITORY_ROOT, loadFixtures} from '../src/fixtures.ts';
import {PINNED_TOOLS} from '../src/pins.ts';
import {
  readCertificateWithOpenSsl,
  readWithC2paFull,
  readWithC2paResource,
} from '../src/readers.ts';

const loaded = loadFixtures();
const byId = new Map(
  loaded.fixtures.map((fixture) => [fixture.record.id, fixture])
);

const C2PA_FIXTURE_IDS = [
  'jpeg-c2pa-ai-claim',
  'jpeg-c2pa-capture-signed',
  'jpeg-c2pa-edit-chain',
  'jpeg-c2pa-update-chain',
] as const;

function fixture(id: string) {
  const found = byId.get(id);
  if (!found) {
    throw new Error(`Fixture ${id} is missing.`);
  }
  return found;
}

function asRecord(value: unknown): UnknownRecord {
  if (!isUnknownRecord(value)) {
    throw new Error('Expected an object value.');
  }
  return value;
}

function asArray(value: unknown): Array<unknown> {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function manifestNodes(proof: ProofInfo): Array<ProofClaim> {
  return proof.claims.filter((claim) => claim.raw.type === 'c2pa.manifest');
}

function assertionNodes(manifest: ProofClaim): Array<ProofClaim> {
  return (manifest.assertions ?? []).filter((child) =>
    child.raw.type.startsWith('c2pa.assertion')
  );
}

function stripInstanceSuffix(label: string): string {
  const marker = label.lastIndexOf('__');
  if (marker > 0 && /^[1-9]\d*$/.test(label.slice(marker + 2))) {
    return label.slice(0, marker);
  }
  return label;
}

function actionKeysFromOracle(manifest: UnknownRecord): Array<string> {
  const keys: Array<string> = [];
  for (const assertion of asArray(manifest.assertions)) {
    const assertionRecord = asRecord(assertion);
    const label = asString(assertionRecord.label);
    if (
      label === undefined ||
      !stripInstanceSuffix(label).startsWith('c2pa.actions')
    ) {
      continue;
    }
    const data = asRecord(assertionRecord.data);
    for (const action of asArray(data.actions)) {
      const record = asRecord(action);
      keys.push(
        JSON.stringify({
          action: record.action,
          digitalSourceType: record.digitalSourceType,
          softwareAgent: record.softwareAgent,
        })
      );
    }
  }
  return keys.sort();
}

function actionKeysFromProof(manifest: ProofClaim): Array<string> {
  const keys: Array<string> = [];
  for (const assertion of assertionNodes(manifest)) {
    if (!stripInstanceSuffix(assertion.label).startsWith('c2pa.actions')) {
      continue;
    }
    for (const action of assertion.assertions ?? []) {
      const record = asRecord(action.decoded);
      keys.push(
        JSON.stringify({
          action: record.action,
          digitalSourceType: record.digitalSourceType,
          softwareAgent: record.softwareAgent,
        })
      );
    }
  }
  return keys.sort();
}

function ingredientKeysFromOracle(manifest: UnknownRecord): Array<string> {
  return asArray(manifest.ingredients)
    .map((ingredient) => {
      const record = asRecord(ingredient);
      return JSON.stringify({
        relationship: record.relationship,
        title: record.title ?? null,
        format: record.format ?? null,
        activeManifest: record.active_manifest ?? null,
      });
    })
    .sort();
}

function activeManifestLabel(node: ProofClaim | undefined): string | null {
  if (!node) {
    return null;
  }
  for (const reference of node.assertions ?? []) {
    if (
      reference.label !== 'activeManifest' &&
      reference.label !== 'c2pa_manifest'
    ) {
      continue;
    }
    const decoded = asRecord(reference.decoded);
    const target = asString(decoded.targetManifest) ?? null;
    return target;
  }
  return null;
}

function ingredientKeysFromProof(manifest: ProofClaim): Array<string> {
  return assertionNodes(manifest)
    .filter((node) =>
      stripInstanceSuffix(node.label).startsWith('c2pa.ingredient')
    )
    .map((node) => {
      const decoded = asRecord(node.decoded);
      return JSON.stringify({
        relationship: decoded.relationship,
        title: decoded['dc:title'] ?? decoded.title ?? null,
        format: decoded['dc:format'] ?? decoded.format ?? null,
        activeManifest: activeManifestLabel(node),
      });
    })
    .sort();
}

function certificateHasher(proof: ProofInfo): (expectedHex: string) => boolean {
  const hashes = new Set(
    proof.certificates.map((certificate) =>
      createHash('sha256').update(certificate.der).digest('hex')
    )
  );
  return (expectedHex) => hashes.has(expectedHex);
}

describe('C2PA reader oracle agreement', () => {
  test('agrees with the official C2PA SDK on manifests, claims, ingredients, previews and certificates', async () => {
    const certificatePath = join(
      REPOSITORY_ROOT,
      'tools',
      'verification',
      'fixtures',
      'c2pa',
      'test-signer-cert.pem'
    );
    const certificate = readCertificateWithOpenSsl(certificatePath);
    for (const id of C2PA_FIXTURE_IDS) {
      const loadedFixture = fixture(id);
      const inspected = inspectJpeg(loadedFixture.bytes);
      expect(inspected.ok, id).toBe(true);
      if (!inspected.ok) {
        continue;
      }
      const proof = inspected.value.proofs.find(
        (candidate) => candidate.kind === 'c2pa-store'
      );
      expect(proof, id).toBeDefined();
      if (!proof) {
        continue;
      }
      expect(proof.verification, id).toBe('not-performed');
      expect('valid' in proof, id).toBe(false);
      const oracle = await readWithC2paFull(loadedFixture.filePath!);
      expect(oracle.version, id).toBe(PINNED_TOOLS.c2paNode);
      const store = asRecord(oracle.store);
      const oracleManifests = asRecord(store.manifests);
      const nodes = manifestNodes(proof);
      expect(
        nodes.map((node) => node.label),
        id
      ).toEqual(oracle.manifestLabels);
      expect(nodes.length, id).toBeGreaterThan(0);
      const activeNode = nodes.at(-1);
      expect(activeNode?.label, id).toBe(oracle.activeLabel);
      expect(asRecord(activeNode?.decoded).active, id).toBe(true);
      for (const node of nodes.slice(0, -1)) {
        expect(asRecord(node.decoded).active, id).toBe(false);
      }
      const certificateMatches = certificateHasher(proof);
      expect(certificateMatches(certificate.derSha256), id).toBe(true);
      const previews = new Map<
        string,
        {format: string | undefined; identifier: string}
      >();
      for (const node of nodes) {
        const oracleManifest = asRecord(oracleManifests[node.label]);
        const claimNode = node.assertions?.find(
          (child) => child.raw.type === 'c2pa.claim'
        );
        const claimDecoded = asRecord(claimNode?.decoded);
        const oracleGenerators = asArray(oracleManifest.claim_generator_info);
        const ourGeneratorRaw = claimDecoded.claim_generator_info;
        const ourGenerator = asRecord(
          Array.isArray(ourGeneratorRaw) ? ourGeneratorRaw[0] : ourGeneratorRaw
        );
        const oracleGenerator = asRecord(oracleGenerators[0]);
        expect(ourGenerator.name, `${id}/${node.label}`).toBe(
          oracleGenerator.name
        );
        expect(ourGenerator.version, `${id}/${node.label}`).toBe(
          oracleGenerator.version
        );
        const ourAssertionLabels = assertionNodes(node).map(
          (assertion) => assertion.label
        );
        for (const oracleAssertion of asArray(oracleManifest.assertions)) {
          const label = asString(asRecord(oracleAssertion).label);
          if (label !== undefined) {
            expect(ourAssertionLabels, `${id}/${node.label}`).toContain(label);
          }
        }
        expect(actionKeysFromProof(node), `${id}/${node.label}`).toEqual(
          actionKeysFromOracle(oracleManifest)
        );
        expect(ingredientKeysFromProof(node), `${id}/${node.label}`).toEqual(
          ingredientKeysFromOracle(oracleManifest)
        );
        const signatureNode = node.assertions?.find(
          (child) => child.raw.type === 'c2pa.cose-sign1'
        );
        const signatureDecoded = asRecord(signatureNode?.decoded);
        const signatureInfo =
          oracleManifest.signature_info === undefined
            ? {}
            : asRecord(oracleManifest.signature_info);
        if (signatureInfo !== undefined && signatureInfo.alg !== undefined) {
          const expectedAlgorithm = asString(signatureInfo.alg);
          if (expectedAlgorithm !== undefined) {
            expect(
              asString(signatureDecoded.algorithm)?.toLowerCase(),
              `${id}/${node.label}`
            ).toBe(expectedAlgorithm.toLowerCase());
          }
        }
        const commonName = asString(signatureInfo.common_name);
        if (commonName !== undefined) {
          expect(
            proof.certificates.some((candidate) =>
              candidate.subject?.includes(commonName)
            ),
            `${id}/${node.label}`
          ).toBe(true);
        }
        const issuer = asString(signatureInfo.issuer);
        if (issuer !== undefined) {
          expect(
            proof.certificates.some((candidate) =>
              candidate.issuer?.includes(issuer)
            ),
            `${id}/${node.label}`
          ).toBe(true);
        }
        const serial = asString(signatureInfo.cert_serial_number);
        if (serial !== undefined) {
          expect(
            proof.certificates.some(
              (candidate) =>
                candidate.serialNumber !== undefined &&
                BigInt(`0x${candidate.serialNumber}`).toString() === serial
            ),
            `${id}/${node.label}`
          ).toBe(true);
        }
        const thumbnail =
          oracleManifest.thumbnail === undefined
            ? {}
            : asRecord(oracleManifest.thumbnail);
        const thumbnailIdentifier = asString(thumbnail.identifier);
        if (thumbnailIdentifier !== undefined) {
          previews.set(thumbnailIdentifier, {
            format: asString(thumbnail.format),
            identifier: thumbnailIdentifier,
          });
        }
        for (const ingredient of asArray(oracleManifest.ingredients)) {
          const ingredientThumbnail = asRecord(asRecord(ingredient).thumbnail);
          const identifier = asString(ingredientThumbnail.identifier);
          if (identifier !== undefined) {
            previews.set(identifier, {
              format: asString(ingredientThumbnail.format),
              identifier,
            });
          }
        }
      }
      if (proof.signer !== undefined) {
        expect(proof.signer, id).toContain('Verification Test Signer');
      }
      for (const preview of previews.values()) {
        const expectedBytes = await readWithC2paResource(
          loadedFixture.filePath!,
          preview.identifier
        );
        const match = proof.resources.find(
          (resource) =>
            resource.preview !== undefined &&
            Buffer.from(resource.preview).equals(Buffer.from(expectedBytes))
        );
        expect(match, `${id} ${preview.identifier}`).toBeDefined();
        expect(match?.kind, `${id} ${preview.identifier}`).toBe('preview');
        expect(match?.mediaType, `${id} ${preview.identifier}`).toBe(
          preview.format
        );
      }
    }
  });
});
