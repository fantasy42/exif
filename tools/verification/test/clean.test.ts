import type {EditPlan} from '../../../packages/library/src/core/contracts/model.ts';

import {mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {describe, expect, test} from 'vite-plus/test';

import {
  applyPlan,
  inspect,
  planClean,
  planEdit,
} from '../../../packages/library/src/index.ts';
import {FIXTURE_GENERATORS} from '../../../packages/library/test/fixtures/generators.ts';
import {REPOSITORY_ROOT, loadFixtures} from '../src/fixtures.ts';
import {
  decodeWithPillow,
  decodeWithSharp,
  readWithC2pa,
  readWithExifToolNumeric,
} from '../src/readers.ts';

const loaded = loadFixtures();
const byId = new Map(
  loaded.fixtures.map((fixture) => [fixture.record.id, fixture])
);

function fixture(id: string): Uint8Array {
  const found = byId.get(id);
  if (!found) {
    throw new Error(`Fixture ${id} is missing.`);
  }
  return found.bytes;
}

function ackCodes(plan: EditPlan): Array<string> {
  return [
    ...new Set(
      plan.effects
        .filter((effect) => effect.requiresAcknowledgement)
        .map((effect) => effect.code)
    ),
  ];
}

async function applyClean(
  input: Uint8Array,
  plan: EditPlan
): Promise<Uint8Array> {
  const acks = ackCodes(plan);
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

async function withFiles<T>(
  prefix: string,
  input: Uint8Array,
  output: Uint8Array,
  run: (beforePath: string, afterPath: string) => Promise<T>
): Promise<T> {
  const directory = join(
    REPOSITORY_ROOT,
    '.temp',
    `${prefix}-${String(Date.now())}`
  );
  mkdirSync(directory, {recursive: true});
  try {
    const beforePath = join(directory, 'before.jpg');
    const afterPath = join(directory, 'after.jpg');
    writeFileSync(beforePath, input);
    writeFileSync(afterPath, output);
    return await run(beforePath, afterPath);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
}

describe('JPEG clean against independent readers', () => {
  test('clean keeps decoded pixels and the retained interpretation on the rich fixture', async () => {
    const input = fixture('jpeg-baseline-exif-rich');
    const planned = await planClean(input);
    expect(planned).toMatchObject({ok: true, value: {applicable: true}});
    if (!planned.ok) {
      return;
    }
    const output = await applyClean(input, planned.value);
    await withFiles('clean-rich', input, output, async (before, after) => {
      const beforeTags = await readWithExifToolNumeric(before);
      const afterTags = await readWithExifToolNumeric(after);
      expect(beforeTags.tags['IFD0:Make']).toBe('Library Camera Co.');
      expect(beforeTags.tags['IFD0:Orientation']).toBe(6);
      expect(afterTags.tags['IFD0:Make']).toBeUndefined();
      expect(afterTags.tags['IFD0:Model']).toBeUndefined();
      expect(afterTags.tags['IFD0:Software']).toBeUndefined();
      expect(afterTags.tags['IFD0:Orientation']).toBe(6);
      expect(afterTags.tags['ICC_Profile:ProfileDescription']).toBe(
        'sRGB built-in'
      );
      expect(afterTags.tags['COM:Comment']).toBeUndefined();
      const sharpBefore = await decodeWithSharp(before);
      const sharpAfter = await decodeWithSharp(after);
      const pillowBefore = await decodeWithPillow(before);
      const pillowAfter = await decodeWithPillow(after);
      expect(sharpAfter.pixelSha256).toBe(sharpBefore.pixelSha256);
      expect(pillowAfter.pixelSha256).toBe(pillowBefore.pixelSha256);
      expect(sharpAfter.pixelSha256).toBe(pillowAfter.pixelSha256);
    });
  }, 60_000);

  test('clean preserves the functional MPF auxiliary while removing previews and metadata', async () => {
    const input = FIXTURE_GENERATORS.jpegCarriersComprehensive!();
    const planned = await planClean(input);
    expect(planned).toMatchObject({ok: true, value: {applicable: true}});
    if (!planned.ok) {
      return;
    }
    const output = await applyClean(input, planned.value);
    await withFiles(
      'clean-comprehensive',
      input,
      output,
      async (before, after) => {
        const beforeTags = await readWithExifToolNumeric(before);
        const afterTags = await readWithExifToolNumeric(after);
        expect(beforeTags.tags['IFD0:Make']).toBe('PS EXIF Make');
        expect(beforeTags.tags['XMP-tiff:Make']).toBeDefined();
        expect(beforeTags.tags['XMP-dc:Description']).toBeDefined();
        expect(afterTags.tags['IFD0:Make']).toBeUndefined();
        expect(afterTags.tags['XMP-tiff:Make']).toBeUndefined();
        expect(afterTags.tags['XMP-dc:Description']).toBeUndefined();
        expect(afterTags.tags['IFD0:Orientation']).toBe(6);
        expect(afterTags.tags['XMP-tiff:Orientation']).toBe(6);
        expect(afterTags.tags['MPF0:NumberOfImages']).toBe(2);
        expect(afterTags.tags['MPImage2:MPImageType']).toBe(327_680);
        expect(afterTags.warnings).toEqual([]);
        const sharpBefore = await decodeWithSharp(before);
        const sharpAfter = await decodeWithSharp(after);
        expect(sharpAfter.pixelSha256).toBe(sharpBefore.pixelSha256);
      }
    );
    const beforeInspection = await inspect(input);
    const afterInspection = await inspect(output);
    expect(beforeInspection.ok).toBe(true);
    expect(afterInspection.ok).toBe(true);
    if (!beforeInspection.ok || !afterInspection.ok) {
      return;
    }
    const beforeAux = beforeInspection.value.resources.find(
      (resource) => resource.kind === 'embedded-image'
    )?.preview;
    const afterAux = afterInspection.value.resources.find(
      (resource) => resource.kind === 'embedded-image'
    )?.preview;
    expect(beforeAux).toBeDefined();
    expect(afterAux).toBeDefined();
    if (!beforeAux || !afterAux) {
      return;
    }
    expect(afterAux.byteLength).toBeLessThan(beforeAux.byteLength);
    await withFiles(
      'clean-auxiliary',
      beforeAux,
      afterAux,
      async (beforePath, afterPath) => {
        const sharpBefore = await decodeWithSharp(beforePath);
        const sharpAfter = await decodeWithSharp(afterPath);
        const pillowBefore = await decodeWithPillow(beforePath);
        const pillowAfter = await decodeWithPillow(afterPath);
        expect(sharpAfter.pixelSha256).toBe(sharpBefore.pixelSha256);
        expect(pillowAfter.pixelSha256).toBe(pillowBefore.pixelSha256);
      }
    );
  }, 60_000);

  test('stripInterpretation removes appearance controls without touching encoded pixels', async () => {
    const input = fixture('jpeg-baseline-exif-rich');
    const planned = await planClean(input, {stripInterpretation: true});
    expect(planned).toMatchObject({ok: true, value: {applicable: true}});
    if (!planned.ok) {
      return;
    }
    const output = await applyClean(input, planned.value);
    await withFiles('clean-strip', input, output, async (before, after) => {
      const afterTags = await readWithExifToolNumeric(after);
      expect(afterTags.tags['IFD0:Orientation']).toBeUndefined();
      expect(
        Object.keys(afterTags.tags).some((key) =>
          key.startsWith('ICC_Profile:')
        )
      ).toBe(false);
      const sharpBefore = await decodeWithSharp(before, {
        applyOrientation: false,
      });
      const sharpAfter = await decodeWithSharp(after, {
        applyOrientation: false,
      });
      const pillowBefore = await decodeWithPillow(before, {
        applyOrientation: false,
      });
      const pillowAfter = await decodeWithPillow(after, {
        applyOrientation: false,
      });
      expect(sharpAfter.pixelSha256).toBe(sharpBefore.pixelSha256);
      expect(pillowAfter.pixelSha256).toBe(pillowBefore.pixelSha256);
    });
  }, 60_000);

  test('clean removes the C2PA manifest confirmed by the official SDK and keeps pixels', async () => {
    const input = fixture('jpeg-c2pa-ai-claim');
    const planned = await planClean(input);
    expect(planned).toMatchObject({ok: true, value: {applicable: true}});
    if (!planned.ok) {
      return;
    }
    const output = await applyClean(input, planned.value);
    await withFiles('clean-c2pa', input, output, async (before, after) => {
      expect((await readWithC2pa(before)).manifestCount).toBe(1);
      expect((await readWithC2pa(after)).manifestCount).toBe(0);
      const afterTags = await readWithExifToolNumeric(after);
      expect(afterTags.tags['IFD0:Make']).toBeUndefined();
      expect(afterTags.tags['ICC_Profile:ProfileDescription']).toBe(
        'sRGB built-in'
      );
      const sharpBefore = await decodeWithSharp(before);
      const sharpAfter = await decodeWithSharp(after);
      const pillowBefore = await decodeWithPillow(before);
      const pillowAfter = await decodeWithPillow(after);
      expect(sharpAfter.pixelSha256).toBe(sharpBefore.pixelSha256);
      expect(pillowAfter.pixelSha256).toBe(pillowBefore.pixelSha256);
    });
  }, 60_000);

  test('keepInvalidatedProofs leaves the manifest readable to the official SDK', async () => {
    const input = fixture('jpeg-c2pa-ai-claim');
    const planned = await planClean(input, {keepInvalidatedProofs: true});
    expect(planned).toMatchObject({ok: true, value: {applicable: true}});
    if (!planned.ok) {
      return;
    }
    const output = await applyClean(input, planned.value);
    await withFiles(
      'clean-keep-proof',
      input,
      output,
      async (before, after) => {
        expect((await readWithC2pa(before)).manifestCount).toBe(1);
        expect((await readWithC2pa(after)).manifestCount).toBe(1);
        const afterTags = await readWithExifToolNumeric(after);
        expect(afterTags.tags['IFD0:Make']).toBeUndefined();
        const sharpBefore = await decodeWithSharp(before);
        const sharpAfter = await decodeWithSharp(after);
        expect(sharpAfter.pixelSha256).toBe(sharpBefore.pixelSha256);
      }
    );
  }, 60_000);

  test('a signed edit removes the manifest and updates only the requested value', async () => {
    const input = fixture('jpeg-c2pa-ai-claim');
    const planned = await planEdit(input, {
      changes: [{op: 'set', field: 'camera.make', value: 'Oracle Signed Edit'}],
    });
    expect(planned).toMatchObject({ok: true, value: {applicable: true}});
    if (!planned.ok) {
      return;
    }
    const output = await applyClean(input, planned.value);
    await withFiles('edit-signed', input, output, async (before, after) => {
      expect((await readWithC2pa(before)).manifestCount).toBe(1);
      expect((await readWithC2pa(after)).manifestCount).toBe(0);
      const afterTags = await readWithExifToolNumeric(after);
      expect(afterTags.tags['IFD0:Make']).toBe('Oracle Signed Edit');
      expect(afterTags.tags['XMP-dc:Description']).toBe(
        'Signed synthetic verification image'
      );
      const sharpBefore = await decodeWithSharp(before);
      const sharpAfter = await decodeWithSharp(after);
      const pillowBefore = await decodeWithPillow(before);
      const pillowAfter = await decodeWithPillow(after);
      expect(sharpAfter.pixelSha256).toBe(sharpBefore.pixelSha256);
      expect(pillowAfter.pixelSha256).toBe(pillowBefore.pixelSha256);
    });
  }, 60_000);
});
