import type {
  ProofClaim,
  ProofInfo,
  ResourceInfo,
} from '../../src/core/contracts/model.ts';
import type {UnknownRecord} from '../../src/core/primitives/unknown.ts';

import {encode as cborEncode} from 'cborg';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {describe, expect, test} from 'vite-plus/test';

import {
  createC2paReadState,
  readC2paStore,
} from '../../src/codecs/c2pa/index.ts';
import {parseJumbf} from '../../src/codecs/jumbf/index.ts';
import {DEFAULT_LIMITS} from '../../src/core/primitives/limits.ts';
import {sha256Hex} from '../../src/core/primitives/sha256.ts';
import {isUnknownRecord} from '../../src/core/primitives/unknown.ts';
import {parseJpeg, spliceJpeg} from '../../src/formats/jpeg/container/index.ts';
import {inspectJpeg} from '../../src/formats/jpeg/inspect/jpeg.ts';

const FIXTURE_DIRECTORY = join(import.meta.dirname, '..', 'fixtures', 'files');
const encoder = new TextEncoder();

const C2PA_UUID = '63327061-0011-0010-8000-00aa00389b71';
const MANIFEST_UUID = '63326d61-0011-0010-8000-00aa00389b71';
const ASSERTION_STORE_UUID = '63326173-0011-0010-8000-00aa00389b71';
const CLAIM_UUID = '6332636c-0011-0010-8000-00aa00389b71';
const SIGNATURE_UUID = '63326373-0011-0010-8000-00aa00389b71';
const CBOR_UUID = '63626f72-0011-0010-8000-00aa00389b71';

function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURE_DIRECTORY, name)));
}

function concat(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const output = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    output.set(part, cursor);
    cursor += part.byteLength;
  }
  return output;
}

function jumbfBox(type: string, payload: Uint8Array): Uint8Array {
  const output = new Uint8Array(8 + payload.byteLength);
  const view = new DataView(output.buffer);
  view.setUint32(0, output.byteLength, false);
  for (let index = 0; index < 4; index += 1) {
    output[4 + index] = type.charCodeAt(index);
  }
  output.set(payload, 8);
  return output;
}

function uuidBytes(hex: string): Uint8Array {
  const clean = hex.replaceAll('-', '');
  return Uint8Array.from({length: 16}, (_, index) =>
    Number.parseInt(clean.slice(index * 2, index * 2 + 2), 16)
  );
}

function descriptionBox(uuid: string, label: string): Uint8Array {
  const labelBytes = encoder.encode(`${label}\0`);
  const payload = new Uint8Array(16 + 1 + labelBytes.length);
  payload.set(uuidBytes(uuid), 0);
  payload[16] = 0x03;
  payload.set(labelBytes, 17);
  return jumbfBox('jumd', payload);
}

function cborContent(value: unknown): Uint8Array {
  return jumbfBox('cbor', cborEncode(value));
}

function assertionBox(
  label: string,
  value: unknown,
  uuid = CBOR_UUID
): Uint8Array {
  return jumbfBox(
    'jumb',
    concat([descriptionBox(uuid, label), cborContent(value)])
  );
}

function minimalClaim(
  manifestLabel: string,
  overrides: UnknownRecord = {}
): UnknownRecord {
  return {
    instanceID: '',
    claim_generator_info: {name: 'Test Generator', version: '1.0'},
    signature: `self#jumbf=/c2pa/${manifestLabel}/c2pa.signature`,
    created_assertions: [],
    alg: 'sha256',
    ...overrides,
  };
}

function minimalSignature(): Uint8Array {
  const protectedHeader = cborEncode(new Map());
  return cborEncode([protectedHeader, new Map(), null, Uint8Array.of(0)]);
}

interface SyntheticManifest {
  label: string;
  claim: UnknownRecord;
  assertions?: Array<{label: string; value: unknown}>;
  signature?: Uint8Array;
  omitClaim?: boolean;
  invalidClaimCbor?: Uint8Array;
  invalidSignature?: boolean;
  uuid?: string;
}

function buildManifestBox(manifest: SyntheticManifest): Uint8Array {
  const children: Array<Uint8Array> = [
    descriptionBox(manifest.uuid ?? MANIFEST_UUID, manifest.label),
  ];
  if (manifest.assertions && manifest.assertions.length > 0) {
    const assertionBoxes = manifest.assertions.map((assertion) =>
      assertionBox(assertion.label, assertion.value)
    );
    children.push(
      jumbfBox(
        'jumb',
        concat([
          descriptionBox(ASSERTION_STORE_UUID, 'c2pa.assertions'),
          ...assertionBoxes,
        ])
      )
    );
  }
  if (!manifest.omitClaim) {
    const claimContent = manifest.invalidClaimCbor
      ? jumbfBox('cbor', manifest.invalidClaimCbor)
      : cborContent(manifest.claim);
    children.push(
      jumbfBox(
        'jumb',
        concat([descriptionBox(CLAIM_UUID, 'c2pa.claim.v2'), claimContent])
      )
    );
  }
  const signatureContent = manifest.invalidSignature
    ? jumbfBox('cbor', Uint8Array.of(0xff))
    : jumbfBox('cbor', manifest.signature ?? minimalSignature());
  children.push(
    jumbfBox(
      'jumb',
      concat([
        descriptionBox(SIGNATURE_UUID, 'c2pa.signature'),
        signatureContent,
      ])
    )
  );
  return jumbfBox('jumb', concat(children));
}

function buildStore(
  manifests: ReadonlyArray<SyntheticManifest>,
  top?: {uuid?: string; label?: string; type?: string}
): Uint8Array {
  const manifestBoxes = manifests.map((manifest) => buildManifestBox(manifest));
  const content = concat([
    descriptionBox(top?.uuid ?? C2PA_UUID, top?.label ?? 'c2pa'),
    ...manifestBoxes,
  ]);
  return jumbfBox(top?.type ?? 'jumb', content);
}

function app11Payloads(storeBytes: Uint8Array): Array<Uint8Array> {
  const boxHeader = storeBytes.subarray(0, 8);
  const data = storeBytes.subarray(8);
  const maximumChunk = 65_533 - 16;
  const payloads: Array<Uint8Array> = [];
  let offset = 0;
  let sequence = 1;
  do {
    const end = Math.min(data.byteLength, offset + maximumChunk);
    const jpegHeader = new Uint8Array(8);
    jpegHeader[0] = 0x4a;
    jpegHeader[1] = 0x50;
    jpegHeader[2] = 0x02;
    jpegHeader[3] = 0x11;
    new DataView(jpegHeader.buffer).setUint32(4, sequence, false);
    payloads.push(concat([jpegHeader, boxHeader, data.subarray(offset, end)]));
    offset = end;
    sequence += 1;
  } while (offset < data.byteLength);
  return payloads;
}

function jpegWithApp11(
  payloads: ReadonlyArray<Uint8Array>,
  base: Uint8Array = fixtureBytes('jpeg-baseline-plain.jpg')
): Uint8Array {
  const parsed = parseJpeg(base);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  const sosIndex = parsed.value.markers.findIndex(
    (marker) => marker.marker === 0xda
  );
  const edited = spliceJpeg(
    base,
    payloads.map((payload) => ({
      op: 'insert' as const,
      beforeIndex: sosIndex,
      marker: 0xeb,
      payload,
    }))
  );
  if (!edited.ok) {
    throw new Error(edited.error.message);
  }
  return edited.value;
}

function jpegWithStore(storeBytes: Uint8Array): Uint8Array {
  return jpegWithApp11(app11Payloads(storeBytes));
}

function readSynthetic(storeBytes: Uint8Array): ProofInfo {
  const parsed = parseJumbf(storeBytes);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  const read = readC2paStore({
    boxes: parsed.value,
    bytes: storeBytes,
    subject: 'root',
    scope: 'jpeg:app11:jumbf:1',
    limits: DEFAULT_LIMITS,
    state: createC2paReadState(DEFAULT_LIMITS),
  });
  if (!read.ok) {
    throw new Error(read.error.message);
  }
  return read.value;
}

function inspectOrThrow(bytes: Uint8Array): ProofInfo {
  const inspected = inspectJpeg(bytes);
  if (!inspected.ok) {
    throw new Error(inspected.error.message);
  }
  const proof = inspected.value.proofs[0];
  if (!proof) {
    throw new Error('Inspection returned no C2PA proof.');
  }
  return proof;
}

function assertionNodes(manifest: ProofClaim): Array<ProofClaim> {
  return (manifest.assertions ?? []).filter((child) =>
    child.raw.type.startsWith('c2pa.assertion')
  );
}

function asRecord(value: unknown): UnknownRecord {
  if (!isUnknownRecord(value)) {
    throw new Error('Expected an object value.');
  }
  return value;
}

function previews(proof: ProofInfo): Array<ResourceInfo> {
  return proof.resources.filter((resource) => resource.kind === 'preview');
}

describe('C2PA reader', () => {
  test('exposes the active manifest claim, assertions, certificates and preview as recorded', () => {
    const proof = inspectOrThrow(fixtureBytes('jpeg-c2pa-ai-claim.jpg'));
    expect(proof.kind).toBe('c2pa-store');
    expect(proof.format).toBe('c2pa');
    expect(proof.verification).toBe('not-performed');
    expect(proof.scope).toBe('jpeg:app11:jumbf:1');
    expect(proof.diagnostics).toEqual([]);
    expect('valid' in proof).toBe(false);
    expect(proof.signer).toBe('CN=Verification Test Signer, O=Library Test');
    expect(proof.certificates).toHaveLength(1);
    const certificate = proof.certificates[0]!;
    expect(certificate.subject).toBe(
      'CN=Verification Test Signer, O=Library Test'
    );
    expect(certificate.issuer).toBe('CN=Verification Test CA, O=Library Test');
    expect(certificate.serialNumber).toBe(
      '02604fe9cd6cec0e9e2384b21e3dd07f435a204e'
    );
    expect(certificate.der.byteLength).toBe(491);
    const pem = readFileSync(
      join(
        import.meta.dirname,
        '..',
        '..',
        '..',
        '..',
        'tools',
        'verification',
        'fixtures',
        'c2pa',
        'test-signer-cert.pem'
      ),
      'utf8'
    );
    const der = Buffer.from(
      pem.replaceAll(/-----[^-]+-----/g, '').replaceAll(/\s+/g, ''),
      'base64'
    );
    expect(certificate.der).toEqual(new Uint8Array(der));
    expect(proof.claims).toHaveLength(1);
    const manifest = proof.claims[0]!;
    expect(manifest.raw.type).toBe('c2pa.manifest');
    expect(manifest.decoded).toMatchObject({active: true, type: 'c2ma'});
    const claim = manifest.assertions?.find(
      (child) => child.raw.type === 'c2pa.claim'
    );
    expect(claim?.raw.bytes?.byteLength).toBeGreaterThan(0);
    expect(claim?.decoded).toMatchObject({
      claim_generator_info: {name: 'c2pa-rs', version: '0.92.9'},
    });
    const assertions = assertionNodes(manifest);
    expect(assertions.map((node) => node.label)).toEqual([
      'c2pa.actions.v2',
      'c2pa.thumbnail.claim',
      'c2pa.hash.data',
    ]);
    const actions = assertions.find((node) => node.label === 'c2pa.actions.v2');
    expect(actions?.assertions?.[0]?.decoded).toEqual({
      action: 'c2pa.created',
      softwareAgent: 'Library verification fixture builder',
      digitalSourceType:
        'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia',
    });
    const hash = assertions.find((node) => node.label === 'c2pa.hash.data');
    const hashRecord = asRecord(hash?.decoded);
    expect(hashRecord.alg).toBe('sha256');
    expect(hashRecord.hash).toBeInstanceOf(Uint8Array);
    const thumbnail = assertions.find(
      (node) => node.label === 'c2pa.thumbnail.claim'
    );
    expect(thumbnail?.decoded).toMatchObject({
      mediaType: 'image/jpeg',
      byteLength: thumbnail?.raw.bytes?.byteLength,
    });
    const preview = previews(proof);
    expect(preview).toHaveLength(1);
    expect(preview[0]?.mediaType).toBe('image/jpeg');
    expect(preview[0]?.preview).toEqual(thumbnail?.raw.bytes);
    expect(preview[0]?.byteLength).toBe(thumbnail?.raw.bytes?.byteLength);
  });

  test('reads multiple manifests, ingredients, update references and unknown assertions', () => {
    const editProof = inspectOrThrow(fixtureBytes('jpeg-c2pa-edit-chain.jpg'));
    expect(editProof.claims).toHaveLength(2);
    const prior = editProof.claims[0]!;
    const active = editProof.claims[1]!;
    expect(asRecord(prior.decoded)).toMatchObject({
      active: false,
      type: 'c2ma',
    });
    expect(asRecord(active.decoded)).toMatchObject({
      active: true,
      type: 'c2ma',
    });
    const activeAssertions = assertionNodes(active);
    const ingredients = activeAssertions.filter((node) =>
      node.label.startsWith('c2pa.ingredient')
    );
    expect(ingredients).toHaveLength(2);
    const parent = ingredients.find(
      (node) => asRecord(node.decoded).relationship === 'parentOf'
    );
    const parentDecoded = asRecord(parent?.decoded);
    expect(parentDecoded.availability).toBe('available');
    expect(parentDecoded.resolvedManifest).toBe(prior.label);
    const manifestReference = parent?.assertions?.find(
      (child) => child.label === 'activeManifest'
    );
    expect(manifestReference?.decoded).toMatchObject({
      availability: 'available',
      targetKind: 'manifest',
      targetManifest: prior.label,
    });
    const signatureReference = parent?.assertions?.find(
      (child) => child.label === 'claimSignature'
    );
    expect(signatureReference?.decoded).toMatchObject({
      availability: 'available',
      targetKind: 'signature',
      targetManifest: prior.label,
    });
    const component = ingredients.find(
      (node) => asRecord(node.decoded).relationship === 'componentOf'
    );
    expect(asRecord(component?.decoded).availability).toBe('available');
    const componentThumbnail = component?.assertions?.find(
      (child) => child.label === 'thumbnail'
    );
    expect(componentThumbnail?.decoded).toMatchObject({
      availability: 'available',
      targetKind: 'assertion',
    });
    const priorCreated = assertionNodes(prior).find((node) =>
      node.label.startsWith('c2pa.actions')
    );
    expect(priorCreated?.assertions?.[0]?.decoded).toMatchObject({
      action: 'c2pa.created',
      digitalSourceType:
        'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia',
    });
    const edited = activeAssertions.find(
      (node) =>
        node.label.startsWith('c2pa.actions') &&
        node.assertions?.[0]?.label === 'c2pa.edited'
    );
    expect(edited).toBeDefined();
    const opened = activeAssertions.find(
      (node) =>
        node.label.startsWith('c2pa.actions') &&
        node.assertions?.[0]?.label === 'c2pa.opened'
    );
    expect(opened?.assertions?.[0]?.decoded).toMatchObject({
      action: 'c2pa.opened',
    });
    const device = activeAssertions.find(
      (node) => node.label === 'org.example.capture-device'
    );
    expect(device?.decoded).toEqual({
      make: 'Example Phone Co.',
      model: 'EP-1',
      deviceId: 'DEVICE-0001',
      phoneModel: 'EP-1',
    });
    const training = activeAssertions.find(
      (node) => node.label === 'c2pa.training-mining'
    );
    expect(
      training?.assertions?.map((child) => [child.label, child.decoded])
    ).toEqual([
      ['c2pa.ai_inference', {use: 'allowed'}],
      ['c2pa.ai_training', {use: 'notAllowed'}],
    ]);
    expect(previews(editProof).length).toBeGreaterThanOrEqual(4);
    const updateProof = inspectOrThrow(
      fixtureBytes('jpeg-c2pa-update-chain.jpg')
    );
    expect(updateProof.claims).toHaveLength(3);
    const updated = updateProof.claims[2]!;
    expect(asRecord(updated.decoded)).toMatchObject({
      active: true,
      type: 'c2um',
    });
    const updateIngredient = assertionNodes(updated).find((node) =>
      node.label.startsWith('c2pa.ingredient')
    );
    expect(asRecord(updateIngredient?.decoded)).toMatchObject({
      relationship: 'parentOf',
      availability: 'available',
      resolvedManifest: editProof.claims[1]?.label,
    });
    const updateSignature = updateIngredient?.assertions?.find(
      (child) => child.label === 'claimSignature'
    );
    expect(updateSignature?.decoded).toMatchObject({
      availability: 'available',
      targetKind: 'signature',
      targetManifest: editProof.claims[1]?.label,
    });
  });

  test('marks absent, remote and redacted ingredient references unavailable', () => {
    const absentStore = buildStore([
      {
        label: 'urn:c2pa:base',
        claim: minimalClaim('urn:c2pa:base'),
      },
      {
        label: 'urn:c2pa:active',
        claim: minimalClaim('urn:c2pa:active'),
        assertions: [
          {
            label: 'c2pa.ingredient.v3',
            value: {
              relationship: 'parentOf',
              activeManifest: {
                url: 'self#jumbf=/c2pa/urn:c2pa:missing',
                alg: 'sha256',
                hash: new Uint8Array(32),
              },
            },
          },
        ],
      },
    ]);
    const absentProof = readSynthetic(absentStore);
    const absentIngredient = assertionNodes(absentProof.claims[1]!).find(
      (node) => node.label === 'c2pa.ingredient.v3'
    );
    expect(asRecord(absentIngredient?.decoded)).toMatchObject({
      availability: 'unavailable',
      unavailableReason: 'absent',
    });
    expect(
      absentIngredient?.assertions?.find(
        (child) => child.label === 'activeManifest'
      )?.decoded
    ).toMatchObject({
      availability: 'unavailable',
      unavailableReason: 'absent',
    });
    expect(
      absentProof.diagnostics.some(
        (diagnostic) => diagnostic.code === 'C2PA_INGREDIENT_UNAVAILABLE'
      )
    ).toBe(true);

    const remoteStore = buildStore([
      {
        label: 'urn:c2pa:active',
        claim: minimalClaim('urn:c2pa:active'),
        assertions: [
          {
            label: 'c2pa.ingredient.v3',
            value: {
              relationship: 'parentOf',
              activeManifest: {
                url: 'https://example.invalid/manifest',
                alg: 'sha256',
                hash: new Uint8Array(32),
              },
            },
          },
        ],
      },
    ]);
    const remoteProof = readSynthetic(remoteStore);
    const remoteIngredient = assertionNodes(remoteProof.claims[0]!).find(
      (node) => node.label === 'c2pa.ingredient.v3'
    );
    expect(asRecord(remoteIngredient?.decoded)).toMatchObject({
      availability: 'unavailable',
      unavailableReason: 'remote',
    });
    expect(
      remoteProof.diagnostics.some(
        (diagnostic) => diagnostic.code === 'C2PA_INGREDIENT_UNAVAILABLE'
      )
    ).toBe(true);
    expect(
      remoteProof.diagnostics.some(
        (diagnostic) => diagnostic.code === 'C2PA_REMOTE_REFERENCE'
      )
    ).toBe(true);

    const redactedStore = buildStore([
      {
        label: 'urn:c2pa:prior',
        claim: minimalClaim('urn:c2pa:prior'),
        assertions: [
          {
            label: 'c2pa.ingredient.v3',
            value: {relationship: 'parentOf'},
          },
        ],
      },
      {
        label: 'urn:c2pa:active',
        claim: minimalClaim('urn:c2pa:active', {
          redacted_assertions: [
            'self#jumbf=/c2pa/urn:c2pa:prior/c2pa.assertions/c2pa.ingredient.v3',
          ],
          created_assertions: [
            {
              url: 'self#jumbf=/c2pa/urn:c2pa:prior/c2pa.assertions/c2pa.ingredient.v3',
              hash: new Uint8Array(32),
            },
          ],
        }),
        assertions: [
          {
            label: 'c2pa.actions.v2',
            value: {
              actions: [
                {
                  action: 'c2pa.opened',
                  parameters: {
                    ingredients: [
                      {
                        url: 'self#jumbf=/c2pa/urn:c2pa:prior/c2pa.assertions/c2pa.ingredient.v3',
                        hash: new Uint8Array(32),
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
      },
    ]);
    const redactedProof = readSynthetic(redactedStore);
    const activeClaim = redactedProof.claims[1]?.assertions?.find(
      (child) => child.raw.type === 'c2pa.claim'
    );
    const created = activeClaim?.assertions?.find(
      (child) => child.label === 'created_assertions'
    );
    expect(created?.decoded).toEqual([
      expect.objectContaining({
        availability: 'unavailable',
        unavailableReason: 'redacted',
      }),
    ]);
    const actionAssertion = assertionNodes(redactedProof.claims[1]!).find(
      (node) => node.label === 'c2pa.actions.v2'
    );
    const action = actionAssertion?.assertions?.[0];
    const parameters = asRecord(asRecord(action?.decoded).parameters);
    expect(parameters.ingredients).toEqual([
      expect.objectContaining({
        availability: 'unavailable',
        unavailableReason: 'redacted',
      }),
    ]);
  });

  test('keeps unknown assertion labels and malformed claim or signature content', () => {
    const unknownStore = buildStore([
      {
        label: 'urn:c2pa:unknown',
        claim: minimalClaim('urn:c2pa:unknown'),
        assertions: [
          {
            label: 'com.example.device',
            value: {make: 'Test Phone', serial: 'DEVICE-1'},
          },
        ],
      },
    ]);
    const unknownProof = readSynthetic(unknownStore);
    const unknown = assertionNodes(unknownProof.claims[0]!).find(
      (node) => node.label === 'com.example.device'
    );
    expect(unknown?.decoded).toEqual({
      make: 'Test Phone',
      serial: 'DEVICE-1',
    });
    expect(unknown?.raw.bytes?.byteLength).toBeGreaterThan(0);

    const malformedStore = buildStore([
      {
        label: 'urn:c2pa:malformed',
        claim: minimalClaim('urn:c2pa:malformed'),
        invalidClaimCbor: Uint8Array.of(0xff),
        invalidSignature: true,
      },
    ]);
    const malformedProof = readSynthetic(malformedStore);
    expect(
      malformedProof.diagnostics.some(
        (diagnostic) => diagnostic.code === 'C2PA_CLAIM_INVALID'
      )
    ).toBe(true);
    expect(
      malformedProof.diagnostics.some(
        (diagnostic) => diagnostic.code === 'C2PA_SIGNATURE_INVALID'
      )
    ).toBe(true);
    expect(malformedProof.verification).toBe('not-performed');
    expect(malformedProof.certificates).toEqual([]);
    expect(malformedProof.signer).toBeUndefined();
    const claimNode = malformedProof.claims[0]?.assertions?.find(
      (child) => child.raw.type === 'c2pa.claim'
    );
    expect(claimNode?.raw.bytes).toEqual(Uint8Array.of(0xff));
  });

  test('does not treat arbitrary JUMBF or ordinary APP11 data as C2PA', () => {
    const wrongLabelStore = buildStore(
      [{label: 'urn:c2pa:x', claim: minimalClaim('urn:c2pa:x')}],
      {label: 'not-c2pa'}
    );
    const wrongUuidStore = buildStore(
      [{label: 'urn:c2pa:x', claim: minimalClaim('urn:c2pa:x')}],
      {uuid: CBOR_UUID, label: 'c2pa'}
    );
    for (const storeBytes of [wrongLabelStore, wrongUuidStore]) {
      const parsed = parseJumbf(storeBytes);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        const read = readC2paStore({
          boxes: parsed.value,
          bytes: storeBytes,
          subject: 'root',
          scope: 'jpeg:app11:jumbf:1',
          limits: DEFAULT_LIMITS,
          state: createC2paReadState(DEFAULT_LIMITS),
        });
        expect(read.ok).toBe(false);
        if (!read.ok) {
          expect(read.error.code).toBe('C2PA_STORE_INVALID');
        }
      }
    }
    const cases: Array<Uint8Array> = [
      jpegWithStore(wrongLabelStore),
      jpegWithStore(wrongUuidStore),
      jpegWithApp11([Uint8Array.of(0x4a, 0x50, 0x02, 0x11, 1)]),
      jpegWithApp11([encoder.encode('ordinary APP11 data')]),
    ];
    for (const bytes of cases) {
      const inspected = inspectJpeg(bytes);
      expect(inspected.ok).toBe(true);
      if (inspected.ok) {
        expect(inspected.value.proofs).toEqual([]);
      }
    }
  });

  test('handles truncated, oversized, malformed and cyclic stores without crashing', () => {
    const signed = fixtureBytes('jpeg-c2pa-ai-claim.jpg');
    const parsed = parseJpeg(signed);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const app11Indexes = parsed.value.markers
      .map((marker, index) => ({marker, index}))
      .filter(({marker}) => marker.marker === 0xeb)
      .map(({index}) => index);
    expect(app11Indexes.length).toBeGreaterThan(1);
    const truncatedSegments = spliceJpeg(signed, [
      {op: 'remove', index: app11Indexes.at(-1)!},
    ]);
    expect(truncatedSegments.ok).toBe(true);
    if (truncatedSegments.ok) {
      const inspected = inspectJpeg(truncatedSegments.value);
      expect(inspected.ok).toBe(true);
      if (inspected.ok) {
        expect(inspected.value.proofs).toEqual([]);
        expect(
          inspected.value.entries.some((entry) =>
            entry.diagnostics.some(
              (diagnostic) => diagnostic.code === 'JUMBF_INVALID'
            )
          )
        ).toBe(true);
      }
    }
    const firstApp11 = parsed.value.markers.find(
      (marker) => marker.marker === 0xeb
    );
    if (firstApp11) {
      const payload = firstApp11.payload.slice(0, 30);
      const truncated = jpegWithApp11([payload]);
      const inspected = inspectJpeg(truncated);
      expect(inspected.ok).toBe(true);
      if (inspected.ok) {
        expect(inspected.value.proofs).toEqual([]);
      }
    }

    const malformedStoreBytes = jumbfBox(
      'jumb',
      concat([
        descriptionBox(C2PA_UUID, 'c2pa'),
        jumbfBox('jumb', descriptionBox(MANIFEST_UUID, 'urn:c2pa:broken')),
      ])
    );
    const malformedProof = readSynthetic(malformedStoreBytes);
    expect(
      malformedProof.diagnostics.some(
        (diagnostic) => diagnostic.code === 'C2PA_MANIFEST_INVALID'
      )
    ).toBe(true);
    expect(malformedProof.claims[0]?.label).toBe('urn:c2pa:broken');

    const duplicateStore = buildStore([
      {label: 'urn:c2pa:same', claim: minimalClaim('urn:c2pa:same')},
      {label: 'urn:c2pa:same', claim: minimalClaim('urn:c2pa:same')},
    ]);
    const duplicateProof = readSynthetic(duplicateStore);
    expect(
      duplicateProof.diagnostics.some(
        (diagnostic) => diagnostic.code === 'C2PA_MANIFEST_DUPLICATE'
      )
    ).toBe(true);

    const cyclicStore = buildStore([
      {
        label: 'urn:c2pa:a',
        claim: minimalClaim('urn:c2pa:a'),
        assertions: [
          {
            label: 'c2pa.ingredient.v3',
            value: {
              relationship: 'componentOf',
              activeManifest: {
                url: 'self#jumbf=/c2pa/urn:c2pa:b',
                hash: new Uint8Array(32),
              },
            },
          },
        ],
      },
      {
        label: 'urn:c2pa:b',
        claim: minimalClaim('urn:c2pa:b'),
        assertions: [
          {
            label: 'c2pa.ingredient.v3',
            value: {
              relationship: 'componentOf',
              activeManifest: {
                url: 'self#jumbf=/c2pa/urn:c2pa:a',
                hash: new Uint8Array(32),
              },
            },
          },
        ],
      },
    ]);
    const cyclicProof = readSynthetic(cyclicStore);
    expect(cyclicProof.claims).toHaveLength(2);
    expect(
      assertionNodes(cyclicProof.claims[0]!).find(
        (node) => node.label === 'c2pa.ingredient.v3'
      )?.decoded
    ).toMatchObject({
      availability: 'available',
      resolvedManifest: 'urn:c2pa:b',
    });

    const edit = fixtureBytes('jpeg-c2pa-edit-chain.jpg');
    const limitedManifests = inspectJpeg(edit, {
      limits: {maxC2paManifests: 1},
    });
    expect(limitedManifests.ok).toBe(false);
    if (!limitedManifests.ok) {
      expect(limitedManifests.error.code).toBe('LIMIT_EXCEEDED');
    }
    const limitedValue = inspectJpeg(signed, {
      limits: {maxSingleDecodedValueBytes: 100},
    });
    expect(limitedValue.ok).toBe(false);
    if (!limitedValue.ok) {
      expect(limitedValue.error.code).toBe('LIMIT_EXCEEDED');
    }
    const limitedEntries = inspectJpeg(signed, {
      limits: {maxContainerEntries: 4},
    });
    expect(limitedEntries.ok).toBe(false);
    if (!limitedEntries.ok) {
      expect(limitedEntries.error.code).toBe('LIMIT_EXCEEDED');
    }

    let seed = 0x12_34_56_78;
    const nextRandom = (): number => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return seed;
    };
    for (let iteration = 0; iteration < 80; iteration += 1) {
      const bytes = signed.slice();
      const position = 2 + (nextRandom() % (bytes.byteLength - 2));
      bytes[position] = nextRandom() & 0xff;
      expect(() => inspectJpeg(bytes)).not.toThrow();
    }
  });

  test('keeps inspection read-only and leaves input bytes unchanged', () => {
    const bytes = fixtureBytes('jpeg-c2pa-edit-chain.jpg');
    const digest = sha256Hex(bytes);
    const proof = inspectOrThrow(bytes);
    expect(sha256Hex(bytes)).toBe(digest);
    expect(proof.verification).toBe('not-performed');
    expect(
      proof.resources.every((resource) => resource.preview !== undefined)
    ).toBe(true);
  });
});
