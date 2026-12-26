import {describe, expect, test} from 'vite-plus/test';
import {
  applyPlanWithAdapter,
  inspectWithAdapter,
  planCleanWithAdapter,
  planEditWithAdapter,
} from '../../src/core/api.ts';
import type {FormatAdapter, PlanDraft} from '../../src/core/adapter.ts';
import {canonicalJson} from '../../src/core/canonical.ts';
import {makeOccurrenceId} from '../../src/core/ids.ts';
import {
  SLICE_SCOPE,
  JPEG_SLICE_ADAPTER,
  buildSliceJpeg,
} from '../support/jpeg-slice.ts';
import {decodeTiffIntegers, parseTiff} from '../../src/codecs/exif-tiff.ts';
import {errorResult, ok} from '../../src/core/result.ts';
import type {EditPlan, Inspection, WriteReport} from '../../src/core/model.ts';

function exifTiff(bytes: Uint8Array): Uint8Array {
  for (let index = 0; index + 10 < bytes.length; index += 1) {
    if (
      bytes[index] === 0xff &&
      bytes[index + 1] === 0xe1 &&
      bytes[index + 4] === 0x45 &&
      bytes[index + 5] === 0x78 &&
      bytes[index + 6] === 0x69 &&
      bytes[index + 7] === 0x66 &&
      bytes[index + 8] === 0 &&
      bytes[index + 9] === 0
    ) {
      const length = (bytes[index + 2]! << 8) | bytes[index + 3]!;
      return bytes.subarray(index + 10, index + 2 + length);
    }
  }
  throw new Error('EXIF APP1 not found');
}

function orientationOf(bytes: Uint8Array): number | undefined {
  const graph = parseTiff(exifTiff(bytes));
  if (!graph.ok) {
    throw new Error(graph.error.message);
  }
  const ifd0 = graph.value.ifds.find((ifd) => ifd.role === 'ifd0')!;
  const entry = ifd0.entries.find((candidate) => candidate.tag === 0x01_12)!;
  const decoded = decodeTiffIntegers(entry, graph.value.byteOrder);
  if (!decoded.ok) {
    throw new Error(decoded.error.message);
  }
  return decoded.value[0];
}

async function inspectRoot(input: Uint8Array, adapter = JPEG_SLICE_ADAPTER) {
  const result = await inspectWithAdapter(input, undefined, adapter);
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

function assumeOk<T>(
  result: {ok: true; value: T} | {ok: false; error: {message: string}}
): T {
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

function cleanReport(plan: EditPlan): WriteReport {
  return {
    applied: [],
    remaining: [],
    removed: plan.plannedRemoved,
    retained: plan.plannedRetained,
    invalidated: [],
    diagnostics: [],
  };
}

const CLEAN_ADAPTER: FormatAdapter = {
  id: 'jpeg',
  mimeType: 'image/jpeg',
  detect: () => null,
  inspect: async () =>
    errorResult<Inspection>('UNSUPPORTED_FEATURE', 'not used'),
  planClean: async (_input, options) => {
    const draft: PlanDraft = {
      operations: [
        {
          change: 0,
          op: 'clean',
          outcome: 'remove',
          subject: 'root',
          reason: 'METADATA_REMOVED',
        },
      ],
      plannedRemoved: [
        {
          id: 'metadata-1',
          kind: 'metadata',
          label: 'optional metadata',
          subject: 'root',
        },
      ],
      plannedRetained: [
        {
          id: 'profile-1',
          kind: 'icc',
          label: 'color profile',
          subject: 'root',
          reason: options.stripInterpretation ? 'unknown' : 'interpretation',
        },
      ],
      effects: options.stripInterpretation
        ? [
            {
              code: 'INTERPRETATION_CHANGED',
              message: 'Removing the profile changes color interpretation.',
              requiresAcknowledgement: true,
            },
          ]
        : [],
      diagnostics: [],
      blockers: [],
    };
    return ok(draft);
  },
  apply: async (input, plan) =>
    ok({output: input.slice(), report: cleanReport(plan)}),
};

describe('plan lifecycle with the disposable JPEG slice', () => {
  const input = buildSliceJpeg({make: 'Slice Camera', orientation: 6});

  test('inspect -> planEdit -> applyPlan -> inspect is deterministic and stable', async () => {
    const inspection = await inspectRoot(input);
    expect(inspection.subjects[0]!.fields).toHaveLength(1);
    const occurrence = inspection.subjects[0]!.fields[0]!.occurrences[0]!;
    expect(occurrence.value).toEqual({kind: 'text', text: 'Slice Camera'});
    const planResult = await planEditWithAdapter(
      input,
      {changes: [{op: 'set', field: 'camera.make', value: 'New Camera'}]},
      undefined,
      JPEG_SLICE_ADAPTER
    );
    const plan = assumeOk(planResult);
    expect(plan).toMatchObject({
      kind: 'edit',
      planVersion: 1,
      format: 'jpeg',
      libraryVersion: '0.0.0',
      applicable: true,
      blockers: [],
      request: {
        changes: [
          {
            op: 'set',
            subject: 'root',
            field: 'camera.make',
            targets: {mode: 'all'},
          },
        ],
      },
    });
    expect(plan.planDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(plan.operations).toHaveLength(1);
    expect(plan.operations[0]).toMatchObject({
      change: 0,
      op: 'set',
      outcome: 'replace',
      subject: 'root',
      field: 'camera.make',
      occurrence: occurrence.id,
      value: {kind: 'text', text: 'New Camera'},
    });
    const planAgain = assumeOk(
      await planEditWithAdapter(
        input,
        {changes: [{op: 'set', field: 'camera.make', value: 'New Camera'}]},
        undefined,
        JPEG_SLICE_ADAPTER
      )
    );
    expect(canonicalJson(planAgain)).toBe(canonicalJson(plan));
    const result = assumeOk(
      await applyPlanWithAdapter(input, plan, undefined, JPEG_SLICE_ADAPTER)
    );
    expect(result.output).not.toBe(input);
    expect(result.output.byteLength).toBeGreaterThan(0);
    expect(result.report.applied).toEqual([
      {
        change: 0,
        op: 'set',
        outcome: 'replaced',
        subject: 'root',
        field: 'camera.make',
        occurrence: occurrence.id,
        value: {kind: 'text', text: 'New Camera'},
      },
    ]);
    const after = await inspectRoot(result.output);
    expect(after.subjects[0]!.fields[0]!.occurrences[0]!.id).toBe(
      occurrence.id
    );
    expect(after.subjects[0]!.fields[0]!.occurrences[0]!.value).toEqual({
      kind: 'text',
      text: 'New Camera',
    });
    const decoded = new TextDecoder().decode(result.output);
    expect(decoded).not.toContain('Slice Camera');
    expect(orientationOf(result.output)).toBe(6);
  });

  test('set on an absent field allocates the future occurrence id and writes EXIF APP1', async () => {
    const empty = buildSliceJpeg({});
    const before = await inspectRoot(empty);
    expect(before.subjects[0]!.fields).toEqual([]);
    const plan = assumeOk(
      await planEditWithAdapter(
        empty,
        {changes: [{op: 'set', field: 'camera.make', value: 'Added Camera'}]},
        undefined,
        JPEG_SLICE_ADAPTER
      )
    );
    expect(plan.operations[0]).toMatchObject({
      op: 'set',
      outcome: 'add',
      scope: SLICE_SCOPE,
    });
    expect(plan.operations[0]!.occurrence).toBeUndefined();
    const result = assumeOk(
      await applyPlanWithAdapter(empty, plan, undefined, JPEG_SLICE_ADAPTER)
    );
    const allocated = makeOccurrenceId('root', 'camera.make', SLICE_SCOPE);
    expect(result.report.applied[0]!.occurrence).toBe(allocated);
    const after = await inspectRoot(result.output);
    expect(after.subjects[0]!.fields[0]!.occurrences[0]!.id).toBe(allocated);
    expect(after.subjects[0]!.fields[0]!.occurrences[0]!.value).toEqual({
      kind: 'text',
      text: 'Added Camera',
    });
  });

  test('delete removes the selected occurrence and keeps unrelated EXIF tags', async () => {
    const plan = assumeOk(
      await planEditWithAdapter(
        input,
        {changes: [{op: 'delete', field: 'camera.make'}]},
        undefined,
        JPEG_SLICE_ADAPTER
      )
    );
    expect(plan.operations[0]).toMatchObject({op: 'delete', outcome: 'remove'});
    expect(plan.plannedRemoved).toHaveLength(1);
    const result = assumeOk(
      await applyPlanWithAdapter(input, plan, undefined, JPEG_SLICE_ADAPTER)
    );
    expect(new TextDecoder().decode(result.output)).not.toContain(
      'Slice Camera'
    );
    const after = await inspectRoot(result.output);
    expect(after.subjects[0]!.fields).toEqual([]);
    expect(orientationOf(result.output)).toBe(6);
    expect(result.report.removed).toEqual(plan.plannedRemoved);
  });

  test('allExcept leaves an acknowledged copy and changing it is explicit', async () => {
    const inspection = await inspectRoot(input);
    const occurrenceId = inspection.subjects[0]!.fields[0]!.occurrences[0]!.id;
    const plan = assumeOk(
      await planEditWithAdapter(
        input,
        {
          changes: [
            {
              op: 'set',
              field: 'camera.make',
              value: 'Ignored',
              targets: {mode: 'allExcept', exclude: [occurrenceId]},
            },
          ],
        },
        undefined,
        JPEG_SLICE_ADAPTER
      )
    );
    expect(plan.operations).toEqual([
      {
        change: 0,
        op: 'set',
        outcome: 'excluded',
        subject: 'root',
        field: 'camera.make',
        occurrence: occurrenceId,
        scope: plan.operations[0]!.scope,
        reason: 'EXCLUDED_BY_REQUEST',
      },
    ]);
    expect(plan.effects).toMatchObject([
      {
        code: 'COPY_REMAINS',
        requiresAcknowledgement: true,
        targets: [occurrenceId],
      },
    ]);
    const blocked = await applyPlanWithAdapter(
      input,
      plan,
      undefined,
      JPEG_SLICE_ADAPTER
    );
    expect(blocked).toMatchObject({
      ok: false,
      error: {code: 'ACKNOWLEDGEMENT_REQUIRED'},
    });
    const applied = assumeOk(
      await applyPlanWithAdapter(
        input,
        plan,
        {acknowledged: ['COPY_REMAINS']},
        JPEG_SLICE_ADAPTER
      )
    );
    expect(applied.report.remaining[0]).toMatchObject({
      id: occurrenceId,
      reason: 'EXCLUDED_BY_REQUEST',
    });
    const after = await inspectRoot(applied.output);
    expect(after.subjects[0]!.fields[0]!.occurrences[0]!.value).toEqual({
      kind: 'text',
      text: 'Slice Camera',
    });
  });

  test('refuses tampered, mismatched, stale and blocked plans', async () => {
    const plan = assumeOk(
      await planEditWithAdapter(
        input,
        {changes: [{op: 'set', field: 'camera.make', value: 'Planned'}]},
        undefined,
        JPEG_SLICE_ADAPTER
      )
    );
    const tampered = structuredClone(plan);
    tampered.operations[0]!.value = {kind: 'text', text: 'Tampered'};
    expect(
      await applyPlanWithAdapter(input, tampered, undefined, JPEG_SLICE_ADAPTER)
    ).toMatchObject({ok: false, error: {code: 'PLAN_STALE'}});
    const staleInput = buildSliceJpeg({make: 'Different Camera'});
    expect(
      await applyPlanWithAdapter(
        staleInput,
        plan,
        undefined,
        JPEG_SLICE_ADAPTER
      )
    ).toMatchObject({ok: false, error: {code: 'PLAN_STALE'}});
    const oldVersion = structuredClone(plan);
    oldVersion.libraryVersion = '0.0.1';
    expect(
      await applyPlanWithAdapter(
        input,
        oldVersion,
        undefined,
        JPEG_SLICE_ADAPTER
      )
    ).toMatchObject({ok: false, error: {code: 'PLAN_STALE'}});
    const blockedPlan = assumeOk(
      await planEditWithAdapter(
        input,
        {
          changes: [
            {op: 'set', field: 'description', value: 'not supported here'},
          ],
        },
        undefined,
        JPEG_SLICE_ADAPTER
      )
    );
    expect(blockedPlan.applicable).toBe(false);
    expect(blockedPlan.blockers[0]!.code).toBe('OPERATION_UNSUPPORTED');
    expect(
      await applyPlanWithAdapter(
        input,
        blockedPlan,
        undefined,
        JPEG_SLICE_ADAPTER
      )
    ).toMatchObject({ok: false, error: {code: 'PLAN_BLOCKED'}});
  });

  test('limit failures are Result errors or explicit plan blockers', async () => {
    expect(
      await planEditWithAdapter(
        input,
        {changes: [{op: 'set', field: 'camera.make', value: 'X'}]},
        {limits: {maxInputBytes: 0}},
        JPEG_SLICE_ADAPTER
      )
    ).toMatchObject({ok: false, error: {code: 'INVALID_LIMIT'}});
    expect(
      await planEditWithAdapter(
        input,
        {changes: [{op: 'set', field: 'camera.make', value: 'X'}]},
        {limits: {maxInputBytes: 5}},
        JPEG_SLICE_ADAPTER
      )
    ).toMatchObject({ok: false, error: {code: 'LIMIT_EXCEEDED'}});
    const limited = assumeOk(
      await planEditWithAdapter(
        input,
        {changes: [{op: 'set', field: 'camera.make', value: 'X'}]},
        {limits: {maxOutputBytes: 190}},
        JPEG_SLICE_ADAPTER
      )
    );
    expect(limited.applicable).toBe(false);
    expect(limited.blockers.map((item) => item.code)).toContain(
      'LIMIT_EXCEEDED'
    );
    expect(
      await applyPlanWithAdapter(input, limited, undefined, JPEG_SLICE_ADAPTER)
    ).toMatchObject({ok: false, error: {code: 'PLAN_BLOCKED'}});
  });
});

describe('clean planning pipeline', () => {
  test('stores clean defaults, requires effects acknowledgement and re-checks the plan', async () => {
    const input = Uint8Array.of(1, 2, 3);
    const plan = assumeOk(
      await planCleanWithAdapter(
        input,
        {stripInterpretation: true},
        CLEAN_ADAPTER
      )
    );
    expect(plan).toMatchObject({
      kind: 'clean',
      request: null,
      applicable: true,
      options: {
        keepInvalidatedProofs: false,
        stripInterpretation: true,
        revisionPolicy: 'final-view',
      },
    });
    expect(plan.operations[0]).toMatchObject({
      change: 0,
      op: 'clean',
      outcome: 'remove',
    });
    expect(plan.plannedRetained[0]).toMatchObject({
      reason: 'unknown',
      id: 'profile-1',
    });
    expect(
      await applyPlanWithAdapter(
        input,
        plan,
        {acknowledged: ['SIGNATURE_INVALIDATED']},
        CLEAN_ADAPTER
      )
    ).toMatchObject({ok: false, error: {code: 'ACKNOWLEDGEMENT_REQUIRED'}});
    const output = assumeOk(
      await applyPlanWithAdapter(
        input,
        plan,
        {acknowledged: ['INTERPRETATION_CHANGED']},
        CLEAN_ADAPTER
      )
    );
    expect(output.output).not.toBe(input);
    expect(output.report.retained).toEqual(plan.plannedRetained);
    const tampered = structuredClone(plan);
    tampered.plannedRetained[0]!.reason = 'rendering';
    expect(
      await applyPlanWithAdapter(
        input,
        tampered,
        {acknowledged: ['INTERPRETATION_CHANGED']},
        CLEAN_ADAPTER
      )
    ).toMatchObject({ok: false, error: {code: 'PLAN_STALE'}});
    const defaults = assumeOk(
      await planCleanWithAdapter(input, undefined, CLEAN_ADAPTER)
    );
    expect(defaults.options).toMatchObject({
      stripInterpretation: false,
      revisionPolicy: 'final-view',
    });
  });
});
