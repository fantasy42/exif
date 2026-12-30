import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {describe, expect, test} from 'vite-plus/test';

import {BASELINE_IMAGE_FIELD_IDS} from '../../../src/core/fields/registry.ts';
import {
  applyPlan as documentsApplyPlan,
  inspect as documentsInspect,
  planClean as documentsPlanClean,
  planEdit as documentsPlanEdit,
} from '../../../src/documents.ts';
import {
  applyPlan as imagesApplyPlan,
  inspect as imagesInspect,
  planClean as imagesPlanClean,
  planEdit as imagesPlanEdit,
} from '../../../src/images.ts';
import {
  applyPlan as rootApplyPlan,
  inspect as rootInspect,
  planClean as rootPlanClean,
  planEdit as rootPlanEdit,
} from '../../../src/index.ts';
import {FIXTURE_GENERATORS} from '../../fixtures/generators.ts';

const FIXTURE_DIRECTORY = join(
  import.meta.dirname,
  '..',
  '..',
  'fixtures',
  'files'
);
const RICH = new Uint8Array(
  readFileSync(join(FIXTURE_DIRECTORY, 'jpeg-baseline-exif-rich.jpg'))
);
const C2PA = new Uint8Array(
  readFileSync(join(FIXTURE_DIRECTORY, 'jpeg-c2pa-ai-claim.jpg'))
);
const ENTRIES = [
  {
    applyPlan: rootApplyPlan,
    inspect: rootInspect,
    planClean: rootPlanClean,
    planEdit: rootPlanEdit,
  },
  {
    applyPlan: imagesApplyPlan,
    inspect: imagesInspect,
    planClean: imagesPlanClean,
    planEdit: imagesPlanEdit,
  },
  {
    applyPlan: documentsApplyPlan,
    inspect: documentsInspect,
    planClean: documentsPlanClean,
    planEdit: documentsPlanEdit,
  },
];

describe('public JPEG integration', () => {
  test('all three entries inspect, plan and apply the same JPEG flows', async () => {
    for (const entry of ENTRIES) {
      const inspected = await entry.inspect(RICH);
      expect(inspected.ok).toBe(true);
      if (!inspected.ok) {
        continue;
      }
      expect(inspected.value.format.id).toBe('jpeg');
      expect(inspected.value.capabilities.operations).toEqual({
        edit: true,
        clean: true,
      });
      for (const field of BASELINE_IMAGE_FIELD_IDS) {
        const capability = inspected.value.capabilities.fields[field];
        expect(capability, field).toBeDefined();
        expect(capability?.read, field).toBe(true);
        if (field === 'technical.bitsPerChannel') {
          expect(capability).toEqual({
            read: true,
            add: false,
            edit: false,
            delete: false,
            reason: 'STRUCTURAL_READ_ONLY',
          });
        } else {
          expect(capability, field).toEqual({
            read: true,
            add: true,
            edit: true,
            delete: true,
          });
        }
      }
      const edit = await entry.planEdit(RICH, {
        changes: [{op: 'set', field: 'camera.make', value: 'Public Camera'}],
      });
      expect(edit.ok).toBe(true);
      if (!edit.ok) {
        continue;
      }
      expect(edit.value.applicable).toBe(true);
      const applied = await entry.applyPlan(RICH, edit.value);
      expect(applied.ok).toBe(true);
      if (applied.ok) {
        const after = await entry.inspect(applied.value.output);
        expect(after.ok).toBe(true);
        if (after.ok) {
          const make = after.value.subjects[0]?.fields.find(
            (field) => field.field === 'camera.make'
          );
          expect(make?.occurrences[0]?.value).toEqual({
            kind: 'text',
            text: 'Public Camera',
          });
        }
      }
      const clean = await entry.planClean(RICH);
      expect(clean).toMatchObject({ok: true, value: {applicable: true}});
      if (clean.ok) {
        const cleaned = await entry.applyPlan(RICH, clean.value);
        expect(cleaned.ok).toBe(true);
        if (cleaned.ok) {
          const after = await entry.inspect(cleaned.value.output);
          expect(after.ok).toBe(true);
          if (after.ok) {
            expect(
              after.value.subjects[0]?.fields.some(
                (field) => field.field === 'camera.make'
              )
            ).toBe(false);
            expect(
              after.value.subjects[0]?.fields.some(
                (field) => field.field === 'technical.orientation'
              )
            ).toBe(true);
          }
        }
      }
    }
  });

  test('all three entries run the public proof acknowledgement flow', async () => {
    for (const entry of ENTRIES) {
      const plan = await entry.planEdit(C2PA, {
        changes: [{op: 'set', field: 'camera.make', value: 'Public Signed'}],
      });
      expect(plan.ok).toBe(true);
      if (!plan.ok) {
        continue;
      }
      expect(plan.value.effects).toEqual([
        expect.objectContaining({
          code: 'MANIFEST_INVALIDATED',
          requiresAcknowledgement: true,
        }),
      ]);
      const missing = await entry.applyPlan(C2PA, plan.value);
      expect(missing).toMatchObject({
        ok: false,
        error: {code: 'ACKNOWLEDGEMENT_REQUIRED'},
      });
      const applied = await entry.applyPlan(C2PA, plan.value, {
        acknowledged: ['MANIFEST_INVALIDATED'],
      });
      expect(applied.ok).toBe(true);
      if (applied.ok) {
        const after = await entry.inspect(applied.value.output);
        expect(after.ok).toBe(true);
        if (after.ok) {
          expect(after.value.proofs).toEqual([]);
        }
      }
    }
  });

  test('image entry does not claim document formats', async () => {
    for (const entry of ENTRIES) {
      await expect(
        entry.inspect(new TextEncoder().encode('%PDF-1.7\n'))
      ).resolves.toMatchObject({
        ok: false,
        error: {code: 'UNSUPPORTED_FEATURE'},
      });
    }
  });

  test('cleans a comprehensive carrier file through the public entry', async () => {
    const comprehensive = FIXTURE_GENERATORS.jpegCarriersComprehensive!();
    const plan = await imagesPlanClean(comprehensive);
    expect(plan).toMatchObject({ok: true, value: {applicable: true}});
    if (plan.ok) {
      const acknowledged = [
        ...new Set(
          plan.value.effects
            .filter((effect) => effect.requiresAcknowledgement)
            .map((effect) => effect.code)
        ),
      ];
      const applied = await imagesApplyPlan(
        comprehensive,
        plan.value,
        acknowledged.length === 0 ? undefined : {acknowledged}
      );
      expect(applied.ok).toBe(true);
      if (applied.ok) {
        const inspected = await imagesInspect(applied.value.output);
        expect(inspected.ok).toBe(true);
        if (inspected.ok) {
          expect(inspected.value.proofs).toEqual([]);
          expect(
            inspected.value.resources.some(
              (resource) => resource.kind === 'preview'
            )
          ).toBe(false);
        }
      }
    }
  });
});
