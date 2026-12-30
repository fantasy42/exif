import type {EditPlan} from '../../../src/core/contracts/model.ts';

import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {describe, expect, test} from 'vite-plus/test';

import {sha256Hex} from '../../../src/core/primitives/sha256.ts';
import {
  parseJpeg,
  spliceJpeg,
} from '../../../src/formats/jpeg/container/index.ts';
import {applyPlan, inspect, planClean, planEdit} from '../../../src/index.ts';

const FIXTURE_DIRECTORY = join(
  import.meta.dirname,
  '..',
  '..',
  'fixtures',
  'files'
);
const C2PA = fixture('jpeg-c2pa-ai-claim.jpg');
const EDIT_CHAIN = fixture('jpeg-c2pa-edit-chain.jpg');

function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURE_DIRECTORY, name)));
}

function acknowledged(plan: EditPlan): Array<string> {
  return [
    ...new Set(
      plan.effects
        .filter((effect) => effect.requiresAcknowledgement)
        .map((effect) => effect.code)
    ),
  ];
}

async function applyWithAcks(
  input: Uint8Array,
  plan: EditPlan
): Promise<Uint8Array> {
  const acks = acknowledged(plan);
  const applied = await applyPlan(
    input,
    plan,
    acks.length === 0 ? undefined : {acknowledged: acks}
  );
  if (!applied.ok) {
    throw new Error(`${applied.error.code} ${applied.error.message}`);
  }
  return applied.value.output;
}

function app11Payloads(bytes: Uint8Array): Array<Uint8Array> {
  const parsed = parseJpeg(bytes);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value.markers
    .filter((marker) => marker.marker === 0xeb && marker.hasLength)
    .map((marker) => marker.payload.slice());
}

function withDuplicateC2paStore(input: Uint8Array): Uint8Array {
  const parsed = parseJpeg(input);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  const app11 = parsed.value.markers
    .filter((marker) => marker.marker === 0xeb && marker.hasLength)
    .map((marker) => marker.payload.slice());
  let lastApp11 = -1;
  parsed.value.markers.forEach((marker, index) => {
    if (marker.marker === 0xeb && marker.hasLength) {
      lastApp11 = index;
    }
  });
  if (lastApp11 === -1) {
    throw new Error('The fixture has no APP11 store.');
  }
  const spliced = spliceJpeg(input, [
    {
      op: 'insert',
      beforeIndex: lastApp11 + 1,
      marker: 0xfe,
      payload: new TextEncoder().encode('store separator'),
    },
    ...app11.map((payload) => ({
      op: 'insert' as const,
      beforeIndex: lastApp11 + 1,
      marker: 0xeb,
      payload,
    })),
  ]);
  if (!spliced.ok) {
    throw new Error(spliced.error.message);
  }
  return spliced.value;
}

describe('JPEG C2PA proof lifecycle', () => {
  test('edit invalidates and removes the affected store after acknowledgement', async () => {
    const inspection = await inspect(C2PA);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) {
      return;
    }
    const proof = inspection.value.proofs[0]!;
    const plan = await planEdit(C2PA, {
      changes: [{op: 'set', field: 'camera.make', value: 'Signed Edit'}],
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.value.applicable).toBe(true);
    expect(plan.value.effects).toEqual([
      {
        code: 'MANIFEST_INVALIDATED',
        message: '1 C2PA manifest store will be invalidated and removed.',
        requiresAcknowledgement: true,
        targets: [proof.id],
      },
    ]);
    expect(plan.value.plannedRemoved).toContainEqual(
      expect.objectContaining({
        id: proof.id,
        kind: 'c2pa-store',
        subject: 'root',
        scope: proof.scope,
      })
    );
    const digest = sha256Hex(C2PA);
    const missing = await applyPlan(C2PA, plan.value);
    expect(missing).toMatchObject({
      ok: false,
      error: {code: 'ACKNOWLEDGEMENT_REQUIRED'},
    });
    const applied = await applyPlan(C2PA, plan.value, {
      acknowledged: ['MANIFEST_INVALIDATED'],
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      return;
    }
    expect(sha256Hex(C2PA)).toBe(digest);
    expect(applied.value.output).not.toBe(C2PA);
    expect(applied.value.report.invalidated).toEqual([
      {
        id: proof.id,
        kind: 'c2pa-store',
        subject: 'root',
        scope: proof.scope,
      },
    ]);
    expect(
      applied.value.report.removed.some((item) => item.kind === 'c2pa-store')
    ).toBe(true);
    expect(app11Payloads(applied.value.output)).toEqual([]);
    const after = await inspect(applied.value.output);
    expect(after.ok).toBe(true);
    if (!after.ok) {
      return;
    }
    expect(after.value.proofs).toEqual([]);
    expect(after.value.entries.some((entry) => entry.family === 'c2pa')).toBe(
      false
    );
    const make = after.value.subjects[0]?.fields.find(
      (field) => field.field === 'camera.make'
    );
    expect(make?.occurrences[0]?.value).toEqual({
      kind: 'text',
      text: 'Signed Edit',
    });
  });

  test('keeps the invalidated store byte-exact when requested', async () => {
    const inspection = await inspect(C2PA);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) {
      return;
    }
    const proof = inspection.value.proofs[0]!;
    const plan = await planEdit(
      C2PA,
      {changes: [{op: 'set', field: 'camera.make', value: 'Keep Proof'}]},
      {keepInvalidatedProofs: true}
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.value.applicable).toBe(true);
    expect(plan.value.effects).toEqual([
      {
        code: 'MANIFEST_INVALIDATED',
        message:
          '1 C2PA manifest store will be invalidated and kept unchanged.',
        requiresAcknowledgement: true,
        targets: [proof.id],
      },
    ]);
    expect(
      plan.value.plannedRemoved.some((item) => item.kind === 'c2pa-store')
    ).toBe(false);
    const missing = await applyPlan(C2PA, plan.value);
    expect(missing).toMatchObject({
      ok: false,
      error: {code: 'ACKNOWLEDGEMENT_REQUIRED'},
    });
    const applied = await applyPlan(C2PA, plan.value, {
      acknowledged: ['MANIFEST_INVALIDATED'],
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      return;
    }
    expect(applied.value.report.invalidated).toEqual([
      {
        id: proof.id,
        kind: 'c2pa-store',
        subject: 'root',
        scope: proof.scope,
      },
    ]);
    const beforePayloads = app11Payloads(C2PA);
    const afterPayloads = app11Payloads(applied.value.output);
    expect(afterPayloads).toEqual(beforePayloads);
    const after = await inspect(applied.value.output);
    expect(after.ok).toBe(true);
    if (!after.ok) {
      return;
    }
    expect(after.value.proofs).toHaveLength(1);
    const keptProof = after.value.proofs[0]!;
    expect(keptProof.id).toBe(proof.id);
    expect(keptProof.verification).toBe('not-performed');
    expect(keptProof.certificates[0]?.der).toEqual(proof.certificates[0]?.der);
    expect(keptProof.claims).toEqual(proof.claims);
    const make = after.value.subjects[0]?.fields.find(
      (field) => field.field === 'camera.make'
    );
    expect(make?.occurrences[0]?.value).toEqual({
      kind: 'text',
      text: 'Keep Proof',
    });
  });

  test('removes exactly the requested store with no invalidation effect', async () => {
    const inspection = await inspect(C2PA);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) {
      return;
    }
    const proof = inspection.value.proofs[0]!;
    const plan = await planEdit(C2PA, {
      changes: [
        {
          op: 'remove',
          target: {kind: 'c2pa-store', id: proof.id},
        },
      ],
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.value.applicable).toBe(true);
    expect(plan.value.effects).toEqual([]);
    expect(plan.value.operations).toEqual([
      expect.objectContaining({
        change: 0,
        op: 'remove',
        outcome: 'remove',
        proof: proof.id,
      }),
    ]);
    expect(plan.value.plannedRemoved).toEqual([
      expect.objectContaining({
        id: proof.id,
        kind: 'c2pa-store',
        subject: 'root',
        scope: proof.scope,
      }),
    ]);
    const applied = await applyPlan(C2PA, plan.value);
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      return;
    }
    expect(applied.value.report.invalidated).toEqual([]);
    expect(app11Payloads(applied.value.output)).toEqual([]);
    const after = await inspect(applied.value.output);
    expect(after.ok).toBe(true);
    if (!after.ok) {
      return;
    }
    expect(after.value.proofs).toEqual([]);
    const make = after.value.subjects[0]?.fields.find(
      (field) => field.field === 'camera.make'
    );
    expect(make?.occurrences[0]?.value).toEqual({
      kind: 'text',
      text: 'C2PA AI Generator',
    });
  });

  test('rejects unknown or non-C2PA proof removal targets', async () => {
    const missing = await planEdit(C2PA, {
      changes: [
        {
          op: 'remove',
          target: {kind: 'c2pa-store', id: 'proof_missing'},
        },
      ],
    });
    expect(missing).toMatchObject({
      ok: true,
      value: {applicable: false},
    });
    if (missing.ok) {
      expect(missing.value.blockers.map((blocker) => blocker.code)).toContain(
        'TARGET_INVALID'
      );
    }
    const signature = await planEdit(C2PA, {
      changes: [
        {
          op: 'remove',
          target: {kind: 'signature', id: 'proof_missing'},
        },
      ],
    });
    expect(signature).toMatchObject({
      ok: true,
      value: {applicable: false},
    });
    if (signature.ok) {
      expect(signature.value.blockers.map((blocker) => blocker.code)).toContain(
        'TARGET_INVALID'
      );
    }
  });

  test('removes a whole multi-manifest store on request', async () => {
    const inspection = await inspect(EDIT_CHAIN);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) {
      return;
    }
    expect(inspection.value.proofs).toHaveLength(1);
    const proof = inspection.value.proofs[0]!;
    expect(proof.claims.length).toBeGreaterThanOrEqual(2);
    const plan = await planEdit(EDIT_CHAIN, {
      changes: [
        {
          op: 'remove',
          target: {kind: 'c2pa-store', id: proof.id},
        },
      ],
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.value.applicable).toBe(true);
    const output = await applyWithAcks(EDIT_CHAIN, plan.value);
    expect(app11Payloads(output)).toEqual([]);
    const after = await inspect(output);
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(after.value.proofs).toEqual([]);
    }
  });

  test('removes only the selected store when another store remains', async () => {
    const input = withDuplicateC2paStore(C2PA);
    const inspection = await inspect(input);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) {
      return;
    }
    expect(inspection.value.proofs).toHaveLength(2);
    const [removedProof, remainingProof] = inspection.value.proofs;
    const plan = await planEdit(input, {
      changes: [
        {
          op: 'remove',
          target: {kind: 'c2pa-store', id: removedProof!.id},
        },
      ],
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.value.applicable).toBe(true);
    expect(plan.value.effects).toEqual([
      {
        code: 'MANIFEST_INVALIDATED',
        message:
          '1 C2PA manifest store will be invalidated and kept unchanged.',
        requiresAcknowledgement: true,
        targets: [remainingProof!.id],
      },
    ]);
    expect(plan.value.plannedRemoved).toEqual([
      expect.objectContaining({
        id: removedProof!.id,
        kind: 'c2pa-store',
      }),
    ]);
    const missing = await applyPlan(input, plan.value);
    expect(missing).toMatchObject({
      ok: false,
      error: {code: 'ACKNOWLEDGEMENT_REQUIRED'},
    });
    const applied = await applyPlan(input, plan.value, {
      acknowledged: ['MANIFEST_INVALIDATED'],
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      return;
    }
    expect(applied.value.report.removed.map((item) => item.id)).toEqual([
      removedProof!.id,
    ]);
    expect(applied.value.report.invalidated).toEqual([
      {
        id: remainingProof!.id,
        kind: 'c2pa-store',
        subject: 'root',
        scope: remainingProof!.scope,
      },
    ]);
    expect(app11Payloads(applied.value.output)).toEqual(app11Payloads(C2PA));
    const after = await inspect(applied.value.output);
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(after.value.proofs).toHaveLength(1);
    }
  });

  test('clean requires invalidation acknowledgement and removes the store', async () => {
    const plan = await planClean(C2PA);
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.value.applicable).toBe(true);
    expect(plan.value.effects).toEqual([
      expect.objectContaining({
        code: 'MANIFEST_INVALIDATED',
        requiresAcknowledgement: true,
      }),
    ]);
    expect(
      plan.value.plannedRemoved.some((item) => item.kind === 'c2pa-store')
    ).toBe(true);
    const missing = await applyPlan(C2PA, plan.value);
    expect(missing).toMatchObject({
      ok: false,
      error: {code: 'ACKNOWLEDGEMENT_REQUIRED'},
    });
    const output = await applyWithAcks(C2PA, plan.value);
    expect(app11Payloads(output)).toEqual([]);
    const after = await inspect(output);
    expect(after.ok).toBe(true);
    if (!after.ok) {
      return;
    }
    expect(after.value.proofs).toEqual([]);
    expect(after.value.entries.some((entry) => entry.family === 'c2pa')).toBe(
      false
    );
    expect(
      after.value.subjects[0]?.fields.some(
        (field) => field.field === 'camera.make'
      )
    ).toBe(false);
    expect(
      after.value.entries.some(
        (entry) => entry.family === 'icc' && entry.role === 'interpretation'
      )
    ).toBe(true);
  });

  test('clean can keep the invalidated store bytes unchanged', async () => {
    const inspection = await inspect(C2PA);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) {
      return;
    }
    const proof = inspection.value.proofs[0]!;
    const plan = await planClean(C2PA, {keepInvalidatedProofs: true});
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.value.applicable).toBe(true);
    expect(plan.value.effects).toEqual([
      expect.objectContaining({
        code: 'MANIFEST_INVALIDATED',
        requiresAcknowledgement: true,
      }),
    ]);
    const output = await applyWithAcks(C2PA, plan.value);
    expect(app11Payloads(output)).toEqual(app11Payloads(C2PA));
    const after = await inspect(output);
    expect(after.ok).toBe(true);
    if (!after.ok) {
      return;
    }
    expect(after.value.proofs).toHaveLength(1);
    expect(after.value.proofs[0]?.id).toBe(proof.id);
    expect(
      after.value.subjects[0]?.fields.some(
        (field) => field.field === 'camera.make'
      )
    ).toBe(false);
    expect(
      after.value.entries.some(
        (entry) => entry.family === 'icc' && entry.role === 'interpretation'
      )
    ).toBe(true);
  });

  test('clean requires both acknowledgements when stripping interpretation on a signed file', async () => {
    const plan = await planClean(C2PA, {stripInterpretation: true});
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    const codes = plan.value.effects.map((effect) => effect.code).sort();
    expect(codes).toEqual(['INTERPRETATION_CHANGED', 'MANIFEST_INVALIDATED']);
    const missing = await applyPlan(C2PA, plan.value, {
      acknowledged: ['MANIFEST_INVALIDATED'],
    });
    expect(missing).toMatchObject({
      ok: false,
      error: {code: 'ACKNOWLEDGEMENT_REQUIRED'},
    });
    if (!missing.ok) {
      expect(missing.error.message).toContain('INTERPRETATION_CHANGED');
    }
    const output = await applyWithAcks(C2PA, plan.value);
    const after = await inspect(output);
    expect(after.ok).toBe(true);
    if (!after.ok) {
      return;
    }
    expect(after.value.proofs).toEqual([]);
    expect(
      after.value.entries.some((entry) => entry.role === 'interpretation')
    ).toBe(false);
  });
});
