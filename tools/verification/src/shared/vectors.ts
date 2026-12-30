import type {
  ApplyOptions,
  CleanPlanOptions,
  EditPlan,
  EditRequest,
  Inspection,
  InspectOptions,
  PlanOptions,
  Result,
  WriteResult,
} from '../../../../packages/library/src/index.ts';

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | Array<JsonValue>
  | {[key: string]: JsonValue};

export interface PublicApi {
  applyPlan(
    input: Uint8Array,
    plan: EditPlan,
    options?: ApplyOptions
  ): Promise<Result<WriteResult>>;
  inspect(
    input: Uint8Array,
    options?: InspectOptions
  ): Promise<Result<Inspection>>;
  planClean(
    input: Uint8Array,
    options?: CleanPlanOptions
  ): Promise<Result<EditPlan>>;
  planEdit(
    input: Uint8Array,
    request: EditRequest,
    options?: PlanOptions
  ): Promise<Result<EditPlan>>;
}

export interface VectorEntries {
  root: PublicApi;
  images: PublicApi;
  documents: PublicApi;
}

export interface VectorContext {
  entries: VectorEntries;
  fixtures: Record<string, Uint8Array>;
}

export interface VectorCase {
  id: string;
  description: string;
  expected: JsonValue;
  run(context: VectorContext): Promise<JsonValue>;
}

export interface VectorOutcome {
  id: string;
  result: JsonValue;
}

export interface OutputCase {
  id: string;
  description: string;
  fixtureId: string;
  run(context: VectorContext): Promise<Uint8Array>;
}

export const VECTOR_FIXTURE_IDS = [
  'jpeg-baseline-exif-rich',
  'jpeg-c2pa-ai-claim',
  'jpeg-malformed-truncated-exif',
  'jpeg-adversarial-structures',
  'jpeg-invalid-unknown-values',
] as const;

export const PIXEL_FIXTURE_IDS = [
  'jpeg-baseline-plain',
  'jpeg-progressive-xmp-iptc-com',
  'jpeg-camera-canon-eos-600d',
  'jpeg-phone-iphone-7-plus',
  'jpeg-imagemagick-photo',
  'jpeg-restart-progressive',
] as const;

function acknowledgedCodes(plan: EditPlan): Array<string> {
  return [
    ...new Set(
      plan.effects
        .filter((effect) => effect.requiresAcknowledgement)
        .map((effect) => effect.code)
    ),
  ];
}

async function applyWithAcknowledgements(
  api: PublicApi,
  input: Uint8Array,
  plan: EditPlan,
  label: string
): Promise<Uint8Array> {
  if (!plan.applicable) {
    throw new Error(`Output case ${label} produced a blocked plan.`);
  }
  const codes = acknowledgedCodes(plan);
  const applied = await api.applyPlan(
    input,
    plan,
    codes.length === 0 ? undefined : {acknowledged: codes}
  );
  if (!applied.ok) {
    throw new Error(`Output case ${label} failed: ${applied.error.code}`);
  }
  return applied.value.output;
}

export const OUTPUT_CASES: Array<OutputCase> = [
  {
    id: 'edit-camera-make',
    description: 'public edit replaces camera.make and returns valid bytes',
    fixtureId: 'jpeg-baseline-exif-rich',
    async run(context): Promise<Uint8Array> {
      const input = fixture(context, 'jpeg-baseline-exif-rich');
      const plan = await context.entries.root.planEdit(input, {
        changes: [
          {op: 'set', field: 'camera.make', value: 'Vector Output Camera'},
        ],
      });
      if (!plan.ok) {
        throw new Error(
          `Output case edit-camera-make failed: ${plan.error.code}`
        );
      }
      return applyWithAcknowledgements(
        context.entries.root,
        input,
        plan.value,
        'edit-camera-make'
      );
    },
  },
  {
    id: 'clean-strip-interpretation',
    description:
      'public clean with stripInterpretation returns pixels without orientation',
    fixtureId: 'jpeg-baseline-exif-rich',
    async run(context): Promise<Uint8Array> {
      const input = fixture(context, 'jpeg-baseline-exif-rich');
      const plan = await context.entries.root.planClean(input, {
        stripInterpretation: true,
      });
      if (!plan.ok) {
        throw new Error(
          `Output case clean-strip-interpretation failed: ${plan.error.code}`
        );
      }
      return applyWithAcknowledgements(
        context.entries.root,
        input,
        plan.value,
        'clean-strip-interpretation'
      );
    },
  },
  {
    id: 'delete-comment-copies',
    description:
      'public delete removes XMP and repeated COM comment occurrences',
    fixtureId: 'jpeg-progressive-xmp-iptc-com',
    async run(context): Promise<Uint8Array> {
      const input = fixture(context, 'jpeg-progressive-xmp-iptc-com');
      const plan = await context.entries.root.planEdit(input, {
        changes: [{op: 'delete', field: 'comment'}],
      });
      if (!plan.ok) {
        throw new Error(
          `Output case delete-comment-copies failed: ${plan.error.code}`
        );
      }
      return applyWithAcknowledgements(
        context.entries.root,
        input,
        plan.value,
        'delete-comment-copies'
      );
    },
  },
  {
    id: 'edit-all-copies',
    description:
      'public edit rewrites EXIF, XMP and IFD1 preview copies of camera.make',
    fixtureId: 'jpeg-baseline-conflicting-copies',
    async run(context): Promise<Uint8Array> {
      const input = fixture(context, 'jpeg-baseline-conflicting-copies');
      const plan = await context.entries.root.planEdit(input, {
        changes: [
          {op: 'set', field: 'camera.make', value: 'Vector Copy Camera'},
        ],
      });
      if (!plan.ok) {
        throw new Error(
          `Output case edit-all-copies failed: ${plan.error.code}`
        );
      }
      return applyWithAcknowledgements(
        context.entries.root,
        input,
        plan.value,
        'edit-all-copies'
      );
    },
  },
  {
    id: 'clean-signed',
    description:
      'public clean removes the C2PA store after acknowledging invalidation',
    fixtureId: 'jpeg-c2pa-ai-claim',
    async run(context): Promise<Uint8Array> {
      const input = fixture(context, 'jpeg-c2pa-ai-claim');
      const plan = await context.entries.root.planClean(input);
      if (!plan.ok) {
        throw new Error(`Output case clean-signed failed: ${plan.error.code}`);
      }
      return applyWithAcknowledgements(
        context.entries.root,
        input,
        plan.value,
        'clean-signed'
      );
    },
  },
];

export const OUTPUT_FIXTURE_IDS = [
  ...new Set(OUTPUT_CASES.map((item) => item.fixtureId)),
];

const UNSUPPORTED_MESSAGE =
  'No registered adapter recognises this input format.';

function isBytes(value: unknown): value is Uint8Array {
  return Object.prototype.toString.call(value) === '[object Uint8Array]';
}

function isJsonObject(value: unknown): value is {[key: string]: JsonValue} {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hex(bytes: Uint8Array): string {
  let output = '';
  for (const byte of bytes) {
    output += byte.toString(16).padStart(2, '0');
  }
  return output;
}

function normalize(value: unknown): JsonValue {
  if (isBytes(value)) {
    return {bytes: value.byteLength, hex: hex(value)};
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalize(item));
  }
  if (isJsonObject(value)) {
    const output: {[key: string]: JsonValue} = {};
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item !== undefined) {
        output[key] = normalize(item);
      }
    }
    return output;
  }
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  return null;
}

async function settle(
  value: () => Promise<Result<Inspection | EditPlan | WriteResult>>
): Promise<JsonValue> {
  try {
    return normalize(await value());
  } catch (error) {
    if (typeof error === 'object' && error !== null) {
      return {
        threw:
          'name' in error && typeof error.name === 'string'
            ? error.name
            : typeof error,
        message:
          'message' in error && typeof error.message === 'string'
            ? error.message
            : String(error),
      };
    }
    return {threw: typeof error, message: String(error)};
  }
}

function unsupportedResult(): JsonValue {
  return {
    ok: false,
    error: {
      code: 'UNSUPPORTED_FEATURE',
      severity: 'error',
      message: UNSUPPORTED_MESSAGE,
    },
  };
}

function fixture(context: VectorContext, id: string): Uint8Array {
  const bytes = context.fixtures[id];
  if (!bytes) {
    throw new Error(`Vector fixture ${id} is missing.`);
  }
  return bytes;
}

const DEFAULT_LIMITS = {
  maxInputBytes: 536_870_912,
  maxDecodedMetadataBytes: 134_217_728,
  maxSingleDecodedValueBytes: 67_108_864,
  maxContainerEntries: 200_000,
  maxTreeDepth: 64,
  maxXmlDepth: 256,
  maxCollectionItems: 1_000_000,
  maxStringCodeUnits: 8_000_000,
  maxC2paManifests: 256,
  maxPdfRevisions: 10_000,
  maxOutputBytes: 786_432_000,
  maxAddedMetadataBytes: 134_217_728,
  maxPlanOperations: 250_000,
};

function keys(api: PublicApi): Array<string> {
  return Object.keys(api).sort();
}

export const VECTORS: Array<VectorCase> = [
  {
    id: 'entry-surface',
    description:
      'root, images and documents entries expose the same four functions',
    expected: {
      rootKeys: ['applyPlan', 'inspect', 'planClean', 'planEdit'],
      imagesKeys: ['applyPlan', 'inspect', 'planClean', 'planEdit'],
      documentsKeys: ['applyPlan', 'inspect', 'planClean', 'planEdit'],
      allFunctions: true,
    },
    async run(context): Promise<JsonValue> {
      const entries = [
        context.entries.root,
        context.entries.images,
        context.entries.documents,
      ];
      return {
        rootKeys: keys(context.entries.root),
        imagesKeys: keys(context.entries.images),
        documentsKeys: keys(context.entries.documents),
        allFunctions: entries.every(
          (api) =>
            typeof api.applyPlan === 'function' &&
            typeof api.inspect === 'function' &&
            typeof api.planClean === 'function' &&
            typeof api.planEdit === 'function'
        ),
      };
    },
  },
  {
    id: 'inspect-unknown-format',
    description: 'inspect reports UNSUPPORTED_FEATURE for unknown bytes',
    expected: unsupportedResult(),
    async run(context): Promise<JsonValue> {
      return settle(() =>
        context.entries.root.inspect(new Uint8Array([0, 1, 2, 3]))
      );
    },
  },
  {
    id: 'inspect-invalid-limit',
    description: 'inspect rejects a zero limit with INVALID_LIMIT',
    expected: {
      ok: false,
      error: {
        code: 'INVALID_LIMIT',
        severity: 'error',
        message: 'Limit "maxInputBytes" must be a positive safe integer.',
      },
    },
    async run(context): Promise<JsonValue> {
      return settle(() =>
        context.entries.root.inspect(new Uint8Array([0]), {
          limits: {maxInputBytes: 0},
        })
      );
    },
  },
  {
    id: 'inspect-input-limit',
    description: 'inspect enforces maxInputBytes before format detection',
    expected: {
      ok: false,
      error: {
        code: 'LIMIT_EXCEEDED',
        severity: 'error',
        message: 'Input is 2 bytes; maxInputBytes is 1.',
      },
    },
    async run(context): Promise<JsonValue> {
      return settle(() =>
        context.entries.root.inspect(new Uint8Array([0, 1]), {
          limits: {maxInputBytes: 1},
        })
      );
    },
  },
  {
    id: 'plan-edit-duplicate-change',
    description: 'planEdit rejects two changes for the same subject and field',
    expected: {
      ok: false,
      error: {
        code: 'INVALID_REQUEST',
        severity: 'error',
        message: 'More than one change targets (root, camera.make).',
      },
    },
    async run(context): Promise<JsonValue> {
      return settle(() =>
        context.entries.root.planEdit(new Uint8Array([0, 1, 2, 3]), {
          changes: [
            {op: 'set', field: 'camera.make', value: 'A'},
            {op: 'delete', field: 'camera.make'},
          ],
        })
      );
    },
  },
  {
    id: 'plan-edit-unknown-field',
    description: 'planEdit rejects a field that is not in the registry',
    expected: {
      ok: false,
      error: {
        code: 'OPERATION_UNSUPPORTED',
        severity: 'error',
        message: 'Field "not.a.field" is not in the field registry.',
      },
    },
    async run(context): Promise<JsonValue> {
      return settle(() =>
        context.entries.root.planEdit(new Uint8Array([0, 1, 2, 3]), {
          changes: [{op: 'set', field: 'not.a.field', value: 'A'}],
        })
      );
    },
  },
  {
    id: 'plan-clean-invalid-limit',
    description: 'planClean rejects a zero limit with INVALID_LIMIT',
    expected: {
      ok: false,
      error: {
        code: 'INVALID_LIMIT',
        severity: 'error',
        message: 'Limit "maxInputBytes" must be a positive safe integer.',
      },
    },
    async run(context): Promise<JsonValue> {
      return settle(() =>
        context.entries.root.planClean(new Uint8Array([0]), {
          limits: {maxInputBytes: 0},
        })
      );
    },
  },
  {
    id: 'apply-plan-fake-digest',
    description:
      'applyPlan refuses a plan whose input digest does not match the bytes',
    expected: {
      ok: false,
      error: {
        code: 'PLAN_STALE',
        severity: 'error',
        message:
          'The input bytes do not match the bytes this plan was made from.',
      },
    },
    async run(context): Promise<JsonValue> {
      const plan: EditPlan = {
        kind: 'edit',
        planVersion: 1,
        format: 'jpeg',
        inputDigest: '0'.repeat(64),
        libraryVersion: '0.0.0',
        request: {changes: []},
        options: {
          limits: {...DEFAULT_LIMITS},
          diagnosticsLevel: 'default',
          keepInvalidatedProofs: false,
        },
        planDigest: '0'.repeat(64),
        applicable: true,
        blockers: [],
        operations: [],
        plannedRemoved: [],
        plannedRetained: [],
        effects: [],
        diagnostics: [],
      };
      return settle(() =>
        context.entries.root.applyPlan(new Uint8Array([0]), plan)
      );
    },
  },
  {
    id: 'jpeg-public-inspect',
    description:
      'public inspect reports the registered JPEG format and capabilities',
    expected: {
      ok: true,
      format: 'jpeg',
      mimeType: 'image/jpeg',
      variant: 'jpeg-1-baseline-8bit-huffman',
      subjectCount: 1,
      fieldCount: 40,
      occurrenceCount: 44,
      proofCount: 0,
      capabilitiesEdit: true,
      capabilitiesClean: true,
    },
    async run(context): Promise<JsonValue> {
      const result = await context.entries.root.inspect(
        fixture(context, 'jpeg-baseline-exif-rich')
      );
      if (!result.ok) {
        return {ok: false, error: result.error.code};
      }
      const fields = result.value.subjects[0]?.fields ?? [];
      return {
        ok: true,
        format: result.value.format.id,
        mimeType: result.value.format.mimeType,
        variant: result.value.format.variant ?? null,
        subjectCount: result.value.subjects.length,
        fieldCount: fields.length,
        occurrenceCount: fields.reduce(
          (total, field) => total + field.occurrences.length,
          0
        ),
        proofCount: result.value.proofs.length,
        capabilitiesEdit: result.value.capabilities.operations.edit,
        capabilitiesClean: result.value.capabilities.operations.clean,
      };
    },
  },
  {
    id: 'jpeg-public-edit-apply',
    description: 'public planEdit and applyPlan replace a JPEG field value',
    expected: {
      ok: true,
      applicable: true,
      applyOk: true,
      outcome: 'replaced',
      makeText: 'Vector Camera',
    },
    async run(context): Promise<JsonValue> {
      const input = fixture(context, 'jpeg-baseline-exif-rich');
      const plan = await context.entries.root.planEdit(input, {
        changes: [{op: 'set', field: 'camera.make', value: 'Vector Camera'}],
      });
      if (!plan.ok) {
        return {ok: false, error: plan.error.code};
      }
      const applied = await context.entries.root.applyPlan(input, plan.value);
      if (!applied.ok) {
        return {
          ok: true,
          applicable: plan.value.applicable,
          applyOk: false,
          error: applied.error.code,
        };
      }
      const after = await context.entries.root.inspect(applied.value.output);
      if (!after.ok) {
        return {
          ok: true,
          applicable: plan.value.applicable,
          applyOk: true,
          error: after.error.code,
        };
      }
      const make = after.value.subjects[0]?.fields.find(
        (field) => field.field === 'camera.make'
      );
      return {
        ok: true,
        applicable: plan.value.applicable,
        applyOk: true,
        outcome: applied.value.report.applied[0]?.outcome ?? null,
        makeText:
          make?.occurrences[0]?.value?.kind === 'text'
            ? make.occurrences[0].value.text
            : null,
      };
    },
  },
  {
    id: 'jpeg-public-clean',
    description: 'public planClean and applyPlan remove JPEG metadata',
    expected: {
      ok: true,
      applicable: true,
      effects: [],
      applyOk: true,
      fieldIds: ['technical.bitsPerChannel', 'technical.orientation'],
      resourceCount: 0,
      proofCount: 0,
    },
    async run(context): Promise<JsonValue> {
      const input = fixture(context, 'jpeg-baseline-exif-rich');
      const plan = await context.entries.root.planClean(input);
      if (!plan.ok) {
        return {ok: false, error: plan.error.code};
      }
      const applied = await context.entries.root.applyPlan(input, plan.value);
      if (!applied.ok) {
        return {
          ok: true,
          applicable: plan.value.applicable,
          effects: plan.value.effects.map((effect) => effect.code),
          applyOk: false,
          error: applied.error.code,
        };
      }
      const after = await context.entries.root.inspect(applied.value.output);
      if (!after.ok) {
        return {
          ok: true,
          applicable: plan.value.applicable,
          effects: plan.value.effects.map((effect) => effect.code),
          applyOk: true,
          error: after.error.code,
        };
      }
      return {
        ok: true,
        applicable: plan.value.applicable,
        effects: plan.value.effects.map((effect) => effect.code),
        applyOk: true,
        fieldIds: (after.value.subjects[0]?.fields ?? [])
          .map((field) => field.field)
          .sort(),
        resourceCount: after.value.resources.length,
        proofCount: after.value.proofs.length,
      };
    },
  },
  {
    id: 'jpeg-proof-acknowledgement',
    description:
      'public edit of a signed JPEG requires invalidation acknowledgement and removes the store',
    expected: {
      ok: true,
      applicable: true,
      effectCodes: ['MANIFEST_INVALIDATED'],
      missing: 'ACKNOWLEDGEMENT_REQUIRED',
      applyOk: true,
      proofsAfter: 0,
    },
    async run(context): Promise<JsonValue> {
      const input = fixture(context, 'jpeg-c2pa-ai-claim');
      const plan = await context.entries.root.planEdit(input, {
        changes: [{op: 'set', field: 'camera.make', value: 'Vector Signed'}],
      });
      if (!plan.ok) {
        return {ok: false, error: plan.error.code};
      }
      const missing = await context.entries.root.applyPlan(input, plan.value);
      const applied = await context.entries.root.applyPlan(input, plan.value, {
        acknowledged: ['MANIFEST_INVALIDATED'],
      });
      if (!applied.ok) {
        return {
          ok: true,
          applicable: plan.value.applicable,
          effectCodes: plan.value.effects.map((effect) => effect.code),
          missing: missing.ok ? 'ok' : missing.error.code,
          applyOk: false,
          error: applied.error.code,
        };
      }
      const after = await context.entries.root.inspect(applied.value.output);
      if (!after.ok) {
        return {
          ok: true,
          applicable: plan.value.applicable,
          effectCodes: plan.value.effects.map((effect) => effect.code),
          missing: missing.ok ? 'ok' : missing.error.code,
          applyOk: true,
          error: after.error.code,
        };
      }
      return {
        ok: true,
        applicable: plan.value.applicable,
        effectCodes: plan.value.effects.map((effect) => effect.code),
        missing: missing.ok ? 'ok' : missing.error.code,
        applyOk: true,
        proofsAfter: after.value.proofs.length,
      };
    },
  },
  {
    id: 'jpeg-public-malformed-inspect',
    description: 'public inspect rejects a truncated JPEG with JPEG_INVALID',
    expected: {ok: false, code: 'JPEG_INVALID'},
    async run(context): Promise<JsonValue> {
      const result = await context.entries.root.inspect(
        fixture(context, 'jpeg-malformed-truncated-exif')
      );
      return {ok: result.ok, code: result.ok ? null : result.error.code};
    },
  },
  {
    id: 'jpeg-public-adversarial-inspect',
    description:
      'public inspect keeps adversarial optional carriers bounded and diagnostic',
    expected: {
      ok: true,
      fieldIds: ['technical.bitsPerChannel'],
      proofCount: 0,
      diagnosticCodes: ['TIFF_INVALID', 'XML_DTD_FORBIDDEN'],
    },
    async run(context): Promise<JsonValue> {
      const result = await context.entries.root.inspect(
        fixture(context, 'jpeg-adversarial-structures')
      );
      if (!result.ok) {
        return {ok: false, code: result.error.code};
      }
      const codes = new Set(
        result.value.entries.flatMap((entry) =>
          entry.diagnostics.map((diagnostic) => diagnostic.code)
        )
      );
      return {
        ok: true,
        fieldIds: (result.value.subjects[0]?.fields ?? [])
          .map((field) => field.field)
          .sort(),
        proofCount: result.value.proofs.length,
        diagnosticCodes: [...codes].sort(),
      };
    },
  },
  {
    id: 'jpeg-public-invalid-values',
    description:
      'public inspect keeps invalid and incomplete values visible without guessing',
    expected: {
      ok: true,
      whiteBalanceXmp: 'invalid',
      dateModified: 'invalid',
      gpsLatitude: 'incomplete',
      unknownTagEntry: true,
      unknownIptcEntry: true,
      unknownXmpEntry: true,
    },
    async run(context): Promise<JsonValue> {
      const result = await context.entries.root.inspect(
        fixture(context, 'jpeg-invalid-unknown-values')
      );
      if (!result.ok) {
        return {ok: false, code: result.error.code};
      }
      const fields = result.value.subjects[0]?.fields ?? [];
      const fieldState = (
        fieldId: string,
        scopeIncludes?: string
      ): string | null =>
        fields
          .find((field) => field.field === fieldId)
          ?.occurrences.find(
            (occurrence) =>
              scopeIncludes === undefined ||
              occurrence.scope.includes(scopeIncludes)
          )?.state ?? null;
      const entryKeys = new Set(result.value.entries.map((entry) => entry.key));
      return {
        ok: true,
        whiteBalanceXmp: fieldState('exposure.whiteBalance', 'xmp'),
        dateModified: fieldState('date.modified'),
        gpsLatitude: fieldState('gps.latitude'),
        unknownTagEntry: entryKeys.has('exif:IFD0/0xC123'),
        unknownIptcEntry: entryKeys.has('iptc:2:199'),
        unknownXmpEntry: entryKeys.has(
          'xmp:http://ns.adobe.com/xap/1.0/|UnknownCustomProperty'
        ),
      };
    },
  },
];

export async function runVectors(
  entries: VectorEntries,
  fixtures: Record<string, Uint8Array>
): Promise<Array<VectorOutcome>> {
  const outcomes: Array<VectorOutcome> = [];
  for (const vector of VECTORS) {
    outcomes.push({
      id: vector.id,
      result: await vector.run({entries, fixtures}),
    });
  }
  return outcomes;
}

export async function runOutputCases(
  entries: VectorEntries,
  fixtures: Record<string, Uint8Array>
): Promise<Array<{id: string; output: Uint8Array}>> {
  const outputs: Array<{id: string; output: Uint8Array}> = [];
  for (const item of OUTPUT_CASES) {
    outputs.push({
      id: item.id,
      output: await item.run({entries, fixtures}),
    });
  }
  return outputs;
}
