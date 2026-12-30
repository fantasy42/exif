import type {
  FormatAdapter,
  PlanDraft,
} from '../../src/core/contracts/adapter.ts';
import type {
  EditPlan,
  Inspection,
  WriteReport,
} from '../../src/core/contracts/model.ts';

import {describe, expect, test} from 'vite-plus/test';

import {
  decodeTiffIntegers,
  parseTiff,
} from '../../src/codecs/exif-tiff/index.ts';
import {errorResult, ok} from '../../src/core/contracts/result.ts';
import {
  applyPlanWithAdapter,
  applyPlanWithAdapters,
  inspectWithAdapter,
  inspectWithAdapters,
  planCleanWithAdapter,
  planCleanWithAdapters,
  planEditWithAdapter,
  planEditWithAdapters,
} from '../../src/core/planning/api.ts';
import {canonicalJson} from '../../src/core/primitives/canonical.ts';
import {makeOccurrenceId} from '../../src/core/primitives/ids.ts';
import {
  SLICE_SCOPE,
  JPEG_SLICE_ADAPTER,
  buildSliceJpeg,
} from '../support/jpeg/slice.ts';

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

function inspectWithInvalidOptions(
  input: Uint8Array,
  options: unknown,
  adapters: ReadonlyArray<FormatAdapter>
) {
  // @ts-expect-error Runtime-invalid options must reach the validation boundary.
  return inspectWithAdapters(input, options, adapters);
}

function planEditWithInvalidOptions(
  input: Uint8Array,
  request: Parameters<typeof planEditWithAdapters>[1],
  options: unknown,
  adapters: ReadonlyArray<FormatAdapter>
) {
  // @ts-expect-error Runtime-invalid options must reach the validation boundary.
  return planEditWithAdapters(input, request, options, adapters);
}

function planCleanWithInvalidOptions(
  input: Uint8Array,
  options: unknown,
  adapters: ReadonlyArray<FormatAdapter>
) {
  // @ts-expect-error Runtime-invalid options must reach the validation boundary.
  return planCleanWithAdapters(input, options, adapters);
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

  test('validates options, input limits and edit requests before adapter detection', async () => {
    const invalidInput = Uint8Array.of(1, 2, 3);
    const noAdapters: ReadonlyArray<FormatAdapter> = [];
    let detectCalls = 0;
    const recordingAdapter: FormatAdapter = {
      id: 'jpeg',
      mimeType: 'image/jpeg',
      detect: () => {
        detectCalls += 1;
        return {variant: 'recording'};
      },
      inspect: () => {
        throw new Error('inspect reached before validation');
      },
      planEdit: () => {
        throw new Error('planEdit reached before validation');
      },
      planClean: () => {
        throw new Error('planClean reached before validation');
      },
      apply: () => {
        throw new Error('apply reached before validation');
      },
    };

    await expect(
      inspectWithAdapters(invalidInput, {limits: {maxInputBytes: 2}}, [
        recordingAdapter,
      ])
    ).resolves.toMatchObject({ok: false, error: {code: 'LIMIT_EXCEEDED'}});
    await expect(
      inspectWithInvalidOptions(invalidInput, {diagnosticsLevel: 'verbose'}, [
        recordingAdapter,
      ])
    ).resolves.toMatchObject({ok: false, error: {code: 'INVALID_OPTION'}});
    await expect(
      planEditWithAdapters(
        invalidInput,
        {changes: []},
        {limits: {maxInputBytes: 2}},
        [recordingAdapter]
      )
    ).resolves.toMatchObject({ok: false, error: {code: 'LIMIT_EXCEEDED'}});
    await expect(
      planEditWithInvalidOptions(
        invalidInput,
        {changes: []},
        {diagnosticsLevel: 'verbose'},
        [recordingAdapter]
      )
    ).resolves.toMatchObject({ok: false, error: {code: 'INVALID_OPTION'}});
    await expect(
      planEditWithAdapters(
        invalidInput,
        {
          changes: [
            {op: 'set', field: 'camera.make', value: 'First'},
            {op: 'set', field: 'camera.make', value: 'Second'},
          ],
        },
        undefined,
        [recordingAdapter]
      )
    ).resolves.toMatchObject({ok: false, error: {code: 'INVALID_REQUEST'}});
    await expect(
      planCleanWithAdapters(invalidInput, {limits: {maxInputBytes: 2}}, [
        recordingAdapter,
      ])
    ).resolves.toMatchObject({ok: false, error: {code: 'LIMIT_EXCEEDED'}});
    await expect(
      planCleanWithInvalidOptions(invalidInput, {revisionPolicy: 'latest'}, [
        recordingAdapter,
      ])
    ).resolves.toMatchObject({ok: false, error: {code: 'INVALID_OPTION'}});
    await expect(
      inspectWithAdapters(
        invalidInput,
        {limits: {maxInputBytes: 2}},
        noAdapters
      )
    ).resolves.toMatchObject({ok: false, error: {code: 'LIMIT_EXCEEDED'}});
    await expect(
      planEditWithAdapters(
        invalidInput,
        {changes: []},
        {limits: {maxInputBytes: 2}},
        noAdapters
      )
    ).resolves.toMatchObject({ok: false, error: {code: 'LIMIT_EXCEEDED'}});
    await expect(
      planCleanWithAdapters(
        invalidInput,
        {limits: {maxInputBytes: 2}},
        noAdapters
      )
    ).resolves.toMatchObject({ok: false, error: {code: 'LIMIT_EXCEEDED'}});
    expect(detectCalls).toBe(0);
  });

  test('selects adapters by content and refuses missing adapters or hooks', async () => {
    const selectionInput = buildSliceJpeg({make: 'Selected Camera'});
    let inspectCalls = 0;
    let planEditCalls = 0;
    let planCleanCalls = 0;
    let applyCalls = 0;
    const decoyAdapter: FormatAdapter = {
      id: 'png',
      mimeType: 'image/png',
      detect: () => null,
      inspect: () => {
        throw new Error('decoy adapter was selected');
      },
      planEdit: () => {
        throw new Error('decoy adapter was selected');
      },
      planClean: () => {
        throw new Error('decoy adapter was selected');
      },
      apply: () => {
        throw new Error('decoy adapter was selected');
      },
    };
    const trackedAdapter: FormatAdapter = {
      ...JPEG_SLICE_ADAPTER,
      inspect: (input, context) => {
        inspectCalls += 1;
        return JPEG_SLICE_ADAPTER.inspect(input, context);
      },
      planEdit: (input, request, options, context) => {
        planEditCalls += 1;
        return JPEG_SLICE_ADAPTER.planEdit!(input, request, options, context);
      },
      apply: (input, plan, context) => {
        applyCalls += 1;
        return JPEG_SLICE_ADAPTER.apply(input, plan, context);
      },
    };

    const inspection = assumeOk(
      await inspectWithAdapters(selectionInput, undefined, [
        decoyAdapter,
        trackedAdapter,
      ])
    );
    expect(inspection.subjects[0]!.fields).toHaveLength(1);
    expect(inspectCalls).toBe(1);

    const plan = assumeOk(
      await planEditWithAdapters(
        selectionInput,
        {changes: [{op: 'set', field: 'camera.make', value: 'Selected'}]},
        undefined,
        [decoyAdapter, trackedAdapter]
      )
    );
    expect(plan.format).toBe('jpeg');
    expect(plan.operations[0]).toMatchObject({op: 'set', outcome: 'replace'});
    expect(planEditCalls).toBe(1);

    const applied = assumeOk(
      await applyPlanWithAdapters(selectionInput, plan, undefined, [
        decoyAdapter,
        trackedAdapter,
      ])
    );
    expect(applied.output).not.toBe(selectionInput);
    expect(applyCalls).toBe(1);

    await expect(
      inspectWithAdapters(selectionInput, undefined, [decoyAdapter])
    ).resolves.toMatchObject({ok: false, error: {code: 'UNSUPPORTED_FEATURE'}});
    await expect(
      planEditWithAdapters(selectionInput, {changes: []}, undefined, [
        decoyAdapter,
      ])
    ).resolves.toMatchObject({ok: false, error: {code: 'UNSUPPORTED_FEATURE'}});
    await expect(
      planCleanWithAdapters(selectionInput, undefined, [decoyAdapter])
    ).resolves.toMatchObject({ok: false, error: {code: 'UNSUPPORTED_FEATURE'}});
    await expect(
      applyPlanWithAdapters(selectionInput, plan, undefined, [decoyAdapter])
    ).resolves.toMatchObject({ok: false, error: {code: 'PLAN_STALE'}});

    const detectableCleanAdapter: FormatAdapter = {
      ...CLEAN_ADAPTER,
      detect: () => ({variant: 'clean'}),
      planClean: (input, options, context) => {
        planCleanCalls += 1;
        return CLEAN_ADAPTER.planClean!(input, options, context);
      },
    };
    const cleanPlan = assumeOk(
      await planCleanWithAdapters(Uint8Array.of(1, 2, 3), undefined, [
        decoyAdapter,
        detectableCleanAdapter,
      ])
    );
    expect(cleanPlan.kind).toBe('clean');
    expect(planCleanCalls).toBe(1);

    const inspectOnlyAdapter: FormatAdapter = {
      id: 'jpeg',
      mimeType: 'image/jpeg',
      detect: () => ({variant: 'inspect-only'}),
      inspect: () => {
        throw new Error('inspect hook was not expected');
      },
      apply: () => {
        throw new Error('apply hook was not expected');
      },
    };
    await expect(
      planEditWithAdapters(selectionInput, {changes: []}, undefined, [
        inspectOnlyAdapter,
      ])
    ).resolves.toMatchObject({
      ok: false,
      error: {code: 'OPERATION_UNSUPPORTED'},
    });
    await expect(
      planCleanWithAdapters(selectionInput, undefined, [inspectOnlyAdapter])
    ).resolves.toMatchObject({
      ok: false,
      error: {code: 'OPERATION_UNSUPPORTED'},
    });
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

  test('delete with allExcept requires acknowledgement and leaves the excluded copy', async () => {
    const inspection = await inspectRoot(input);
    const occurrenceId = inspection.subjects[0]!.fields[0]!.occurrences[0]!.id;
    const plan = assumeOk(
      await planEditWithAdapter(
        input,
        {
          changes: [
            {
              op: 'delete',
              field: 'camera.make',
              targets: {mode: 'allExcept', exclude: [occurrenceId]},
            },
          ],
        },
        undefined,
        JPEG_SLICE_ADAPTER
      )
    );
    expect(plan.applicable).toBe(true);
    expect(plan.operations).toEqual([
      {
        change: 0,
        op: 'delete',
        outcome: 'excluded',
        subject: 'root',
        field: 'camera.make',
        occurrence: occurrenceId,
        scope: SLICE_SCOPE,
        reason: 'EXCLUDED_BY_REQUEST',
      },
    ]);
    expect(plan.plannedRemoved).toEqual([]);
    expect(plan.effects).toMatchObject([
      {
        code: 'COPY_REMAINS',
        requiresAcknowledgement: true,
        targets: [occurrenceId],
      },
    ]);
    await expect(
      applyPlanWithAdapter(input, plan, undefined, JPEG_SLICE_ADAPTER)
    ).resolves.toMatchObject({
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
    expect(applied.report.removed).toEqual([]);
    expect(applied.report.remaining).toMatchObject([
      {id: occurrenceId, reason: 'EXCLUDED_BY_REQUEST'},
    ]);
    const after = await inspectRoot(applied.output);
    expect(after.subjects[0]!.fields[0]!.occurrences[0]!.value).toEqual({
      kind: 'text',
      text: 'Slice Camera',
    });
    expect(orientationOf(applied.output)).toBe(6);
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

  test('refuses changed plan version, format and kind before adapter work', async () => {
    let planEditCalls = 0;
    let planCleanCalls = 0;
    let applyCalls = 0;
    const trackedSliceAdapter: FormatAdapter = {
      ...JPEG_SLICE_ADAPTER,
      planEdit: (planInput, request, options, context) => {
        planEditCalls += 1;
        return JPEG_SLICE_ADAPTER.planEdit!(
          planInput,
          request,
          options,
          context
        );
      },
      apply: (planInput, plan, context) => {
        applyCalls += 1;
        return JPEG_SLICE_ADAPTER.apply(planInput, plan, context);
      },
    };
    const editPlan = assumeOk(
      await planEditWithAdapter(
        input,
        {changes: [{op: 'set', field: 'camera.make', value: 'Planned'}]},
        undefined,
        trackedSliceAdapter
      )
    );
    planEditCalls = 0;

    const wrongVersion = structuredClone(editPlan);
    Object.assign(wrongVersion, {planVersion: 2});
    await expect(
      applyPlanWithAdapter(input, wrongVersion, undefined, trackedSliceAdapter)
    ).resolves.toMatchObject({ok: false, error: {code: 'PLAN_STALE'}});
    expect({planEditCalls, applyCalls}).toEqual({
      planEditCalls: 0,
      applyCalls: 0,
    });

    const wrongFormat = structuredClone(editPlan);
    wrongFormat.format = 'png';
    await expect(
      applyPlanWithAdapter(input, wrongFormat, undefined, trackedSliceAdapter)
    ).resolves.toMatchObject({ok: false, error: {code: 'PLAN_STALE'}});
    expect({planEditCalls, applyCalls}).toEqual({
      planEditCalls: 0,
      applyCalls: 0,
    });

    const cleanInput = Uint8Array.of(1, 2, 3);
    const trackedCleanAdapter: FormatAdapter = {
      ...CLEAN_ADAPTER,
      planClean: (cleanInputValue, options, context) => {
        planCleanCalls += 1;
        return CLEAN_ADAPTER.planClean!(cleanInputValue, options, context);
      },
      apply: (applyInput, plan, context) => {
        applyCalls += 1;
        return CLEAN_ADAPTER.apply(applyInput, plan, context);
      },
    };
    const cleanPlan = assumeOk(
      await planCleanWithAdapter(cleanInput, undefined, trackedCleanAdapter)
    );
    planCleanCalls = 0;

    const wrongKind = structuredClone(cleanPlan);
    Object.assign(wrongKind, {kind: 'other'});
    await expect(
      applyPlanWithAdapter(
        cleanInput,
        wrongKind,
        undefined,
        trackedCleanAdapter
      )
    ).resolves.toMatchObject({ok: false, error: {code: 'PLAN_STALE'}});
    expect({planCleanCalls, applyCalls}).toEqual({
      planCleanCalls: 0,
      applyCalls: 0,
    });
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

  test('rejects a non-Uint8Array write result and a shared output buffer', async () => {
    const input = Uint8Array.of(1, 2, 3);
    const plan = assumeOk(
      await planCleanWithAdapter(input, undefined, CLEAN_ADAPTER)
    );
    const invalidOutputAdapter: FormatAdapter = {
      ...CLEAN_ADAPTER,
      // @ts-expect-error A non-Uint8Array output must be rejected at runtime.
      apply: async (_applyInput, applyPlan) => {
        const invalidDraft = {
          output: 'not bytes',
          report: cleanReport(applyPlan),
        };
        return ok(invalidDraft);
      },
    };
    const invalidOutput = await applyPlanWithAdapter(
      input,
      plan,
      undefined,
      invalidOutputAdapter
    );
    expect(invalidOutput).toMatchObject({
      ok: false,
      error: {code: 'OUTPUT_INVALID'},
    });
    expect(invalidOutput).not.toHaveProperty('value');

    const sharedBufferAdapter: FormatAdapter = {
      ...CLEAN_ADAPTER,
      apply: async (applyInput, applyPlan) =>
        ok({
          output: new Uint8Array(
            applyInput.buffer,
            applyInput.byteOffset,
            applyInput.byteLength
          ),
          report: cleanReport(applyPlan),
        }),
    };
    const sharedBuffer = await applyPlanWithAdapter(
      input,
      plan,
      undefined,
      sharedBufferAdapter
    );
    expect(sharedBuffer).toMatchObject({
      ok: false,
      error: {code: 'OUTPUT_INVALID'},
    });
    expect(sharedBuffer).not.toHaveProperty('value');
  });

  test('rejects a write that mutates the input bytes', async () => {
    const input = Uint8Array.of(1, 2, 3);
    const plan = assumeOk(
      await planCleanWithAdapter(input, undefined, CLEAN_ADAPTER)
    );
    const mutatingAdapter: FormatAdapter = {
      ...CLEAN_ADAPTER,
      apply: async (applyInput, applyPlan) => {
        applyInput[0] = 9;
        return ok({
          output: applyInput.slice(),
          report: cleanReport(applyPlan),
        });
      },
    };
    const result = await applyPlanWithAdapter(
      input,
      plan,
      undefined,
      mutatingAdapter
    );
    expect(result).toMatchObject({
      ok: false,
      error: {code: 'OUTPUT_INVALID'},
    });
    expect(result).not.toHaveProperty('value');
  });

  test('rejects an output that exceeds maxOutputBytes', async () => {
    const input = Uint8Array.of(1, 2, 3);
    const plan = assumeOk(
      await planCleanWithAdapter(
        input,
        {limits: {maxOutputBytes: 4}},
        CLEAN_ADAPTER
      )
    );
    const oversizedAdapter: FormatAdapter = {
      ...CLEAN_ADAPTER,
      apply: async (_applyInput, applyPlan) =>
        ok({output: new Uint8Array(5), report: cleanReport(applyPlan)}),
    };
    const result = await applyPlanWithAdapter(
      input,
      plan,
      undefined,
      oversizedAdapter
    );
    expect(result).toMatchObject({
      ok: false,
      error: {code: 'LIMIT_EXCEEDED'},
    });
    expect(result).not.toHaveProperty('value');
  });

  test('rejects an output that exceeds maxAddedMetadataBytes', async () => {
    const input = Uint8Array.of(1, 2, 3);
    const plan = assumeOk(
      await planCleanWithAdapter(
        input,
        {limits: {maxAddedMetadataBytes: 5}},
        CLEAN_ADAPTER
      )
    );
    const growingAdapter: FormatAdapter = {
      ...CLEAN_ADAPTER,
      apply: async (_applyInput, applyPlan) =>
        ok({output: new Uint8Array(9), report: cleanReport(applyPlan)}),
    };
    const result = await applyPlanWithAdapter(
      input,
      plan,
      undefined,
      growingAdapter
    );
    expect(result).toMatchObject({
      ok: false,
      error: {code: 'LIMIT_EXCEEDED'},
    });
    expect(result).not.toHaveProperty('value');
  });

  test('rejects an output that fails post-write verification', async () => {
    const input = Uint8Array.of(1, 2, 3);
    const plan = assumeOk(
      await planCleanWithAdapter(input, undefined, CLEAN_ADAPTER)
    );
    const failingVerificationAdapter: FormatAdapter = {
      ...CLEAN_ADAPTER,
      verifyWrite: async () =>
        errorResult('OUTPUT_INVALID', 'injected verification failure'),
    };
    const result = await applyPlanWithAdapter(
      input,
      plan,
      undefined,
      failingVerificationAdapter
    );
    expect(result).toMatchObject({
      ok: false,
      error: {code: 'OUTPUT_INVALID'},
    });
    expect(result).not.toHaveProperty('value');
  });
});
