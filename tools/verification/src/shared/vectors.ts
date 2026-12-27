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

export const VECTOR_FIXTURE_IDS = ['jpeg-baseline-exif-rich'] as const;

export const PIXEL_FIXTURE_IDS = [
  'jpeg-baseline-plain',
  'jpeg-progressive-xmp-iptc-com',
  'jpeg-camera-canon-eos-600d',
  'jpeg-phone-iphone-7-plus',
  'jpeg-imagemagick-photo',
] as const;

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
    async run(context) {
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
    async run(context) {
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
    async run(context) {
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
    async run(context) {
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
    async run(context) {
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
    async run(context) {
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
    async run(context) {
      return settle(() =>
        context.entries.root.planClean(new Uint8Array([0]), {
          limits: {maxInputBytes: 0},
        })
      );
    },
  },
  {
    id: 'apply-plan-without-adapter',
    description:
      'applyPlan refuses a well-formed JPEG plan until a JPEG adapter is registered',
    expected: {
      ok: false,
      error: {
        code: 'PLAN_STALE',
        severity: 'error',
        message: 'No registered adapter can apply a plan for format jpeg.',
      },
    },
    async run(context) {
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
    id: 'jpeg-currently-unsupported',
    description:
      'no JPEG adapter is registered yet: inspect, planEdit and planClean refuse a JPEG',
    expected: {
      inspect: unsupportedResult(),
      planEdit: unsupportedResult(),
      planClean: unsupportedResult(),
    },
    async run(context) {
      const input = fixture(context, 'jpeg-baseline-exif-rich');
      return {
        inspect: await settle(() => context.entries.root.inspect(input)),
        planEdit: await settle(() =>
          context.entries.root.planEdit(input, {changes: []})
        ),
        planClean: await settle(() => context.entries.root.planClean(input)),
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
