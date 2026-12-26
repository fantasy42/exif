import type {
  AppliedChange,
  Bytes,
  Diagnostic,
  EditPlan,
  EditRequest,
  Effect,
  Entry,
  FieldCapability,
  FieldView,
  Inspection,
  Occurrence,
  PlannedOperation,
  ResolvedPlanOptions,
  Result,
  WriteReport,
} from '../../src/core/model.ts';

import type {
  FormatAdapter,
  PlanContext,
  PlanDraft,
} from '../../src/core/adapter.ts';
import {getFieldDefinition} from '../../src/core/registry.ts';
import type {FieldId} from '../../src/core/registry.ts';
import {
  normalizeValueInput,
  selectOccurrences,
  typedValuesEqual,
} from '../../src/core/planning.ts';
import {errorResult, ok} from '../../src/core/result.ts';
import {makeOccurrenceId} from '../../src/core/ids.ts';
import {sha256Hex} from '../../src/core/sha256.ts';
import {
  buildTiff,
  decodeTiffEntryValue,
  editTiffEntries,
  encodeTiffAscii,
  parseTiff,
} from '../../src/codecs/exif-tiff.ts';
import type {TiffEntry, TiffGraph} from '../../src/codecs/exif-tiff.ts';

export const SLICE_SCOPE = 'jpeg:app1:exif/ifd0/0x010F';
export const SLICE_ENTRY_SCOPE = 'jpeg:app1:exif';
const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00];
const MAX_APP1_PAYLOAD = 65_533;

interface JpegSegment {
  marker: number;
  start: number;
  payloadStart: number;
  payloadEnd: number;
  end: number;
}

interface JpegStructure {
  segments: Array<JpegSegment>;
  scanRanges: Array<{start: number; end: number}>;
  hasEoi: boolean;
}

function parseJpegStructure(bytes: Uint8Array): Result<JpegStructure> {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return errorResult('JPEG_SLICE_INVALID', 'JPEG does not start with SOI.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const segments: Array<JpegSegment> = [];
  const scanRanges: Array<{start: number; end: number}> = [];
  let cursor = 2;
  let hasEoi = false;
  while (cursor < bytes.byteLength) {
    if (bytes[cursor] !== 0xff) {
      return errorResult(
        'JPEG_SLICE_INVALID',
        'Expected a JPEG marker introducer.'
      );
    }
    const markerStart = cursor;
    while (cursor < bytes.byteLength && bytes[cursor] === 0xff) {
      cursor += 1;
    }
    if (cursor >= bytes.byteLength) {
      return errorResult('JPEG_SLICE_INVALID', 'JPEG marker is truncated.');
    }
    const marker = bytes[cursor]!;
    cursor += 1;
    if (marker === 0xd9) {
      segments.push({
        marker,
        start: markerStart,
        payloadStart: cursor,
        payloadEnd: cursor,
        end: cursor,
      });
      hasEoi = true;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      segments.push({
        marker,
        start: markerStart,
        payloadStart: cursor,
        payloadEnd: cursor,
        end: cursor,
      });
      continue;
    }
    if (marker === 0x00 || marker === 0xd8) {
      return errorResult(
        'JPEG_SLICE_INVALID',
        'Unexpected JPEG marker in marker stream.'
      );
    }
    if (cursor + 2 > bytes.byteLength) {
      return errorResult(
        'JPEG_SLICE_INVALID',
        'JPEG segment length is truncated.'
      );
    }
    const length = view.getUint16(cursor, false);
    if (length < 2 || cursor + length > bytes.byteLength) {
      return errorResult(
        'JPEG_SLICE_INVALID',
        'JPEG segment length is out of bounds.'
      );
    }
    const payloadStart = cursor + 2;
    const payloadEnd = cursor + length;
    segments.push({
      marker,
      start: markerStart,
      payloadStart,
      payloadEnd,
      end: payloadEnd,
    });
    cursor = payloadEnd;
    if (marker === 0xda) {
      const scanStart = cursor;
      while (cursor < bytes.byteLength) {
        if (bytes[cursor] !== 0xff) {
          cursor += 1;
          continue;
        }
        let next = cursor + 1;
        while (next < bytes.byteLength && bytes[next] === 0xff) {
          next += 1;
        }
        if (next >= bytes.byteLength) {
          return errorResult('JPEG_SLICE_INVALID', 'JPEG scan is truncated.');
        }
        const nextMarker = bytes[next]!;
        if (nextMarker === 0x00 || (nextMarker >= 0xd0 && nextMarker <= 0xd7)) {
          cursor = next + 1;
          continue;
        }
        break;
      }
      scanRanges.push({start: scanStart, end: cursor});
    }
  }
  if (!hasEoi) {
    return errorResult('JPEG_SLICE_INVALID', 'JPEG has no EOI marker.');
  }
  return ok({segments, scanRanges, hasEoi});
}

function isExifPayload(bytes: Uint8Array, segment: JpegSegment): boolean {
  return (
    segment.marker === 0xe1 &&
    segment.payloadEnd - segment.payloadStart >= EXIF_HEADER.length &&
    EXIF_HEADER.every(
      (byte, index) => bytes[segment.payloadStart + index] === byte
    )
  );
}

interface ExifLocation {
  segment: JpegSegment;
  tiffBytes: Uint8Array;
  graph: TiffGraph;
}

function findExif(
  bytes: Uint8Array,
  structure: JpegStructure
): Result<ExifLocation | null> {
  const candidates = structure.segments.filter((segment) =>
    isExifPayload(bytes, segment)
  );
  if (candidates.length > 1) {
    return errorResult(
      'JPEG_SLICE_MULTIPLE_EXIF',
      'The disposable slice supports one EXIF APP1 segment only.'
    );
  }
  const segment = candidates[0];
  if (!segment) {
    return ok(null);
  }
  const tiffBytes = bytes.subarray(
    segment.payloadStart + EXIF_HEADER.length,
    segment.payloadEnd
  );
  const graph = parseTiff(tiffBytes);
  if (!graph.ok) {
    return errorResult(
      'JPEG_SLICE_EXIF_INVALID',
      `JPEG EXIF TIFF graph is invalid: ${graph.error.message}`
    );
  }
  return ok({segment, tiffBytes, graph: graph.value});
}

function findMakeEntry(graph: TiffGraph): TiffEntry | undefined {
  const ifd0 = graph.ifds.find(
    (ifd) => ifd.role === 'ifd0' && ifd.chainIndex === 0
  );
  return ifd0?.entries.find((entry) => entry.tag === 0x01_0f);
}

function occurrenceForMake(graph: TiffGraph): {
  entry: TiffEntry;
  text?: string;
  state: 'known' | 'invalid';
  diagnostics: Array<Diagnostic>;
} | null {
  const entry = findMakeEntry(graph);
  if (!entry) {
    return null;
  }
  const decoded = decodeTiffEntryValue(entry, graph.byteOrder);
  if (!decoded.ok || decoded.value.kind !== 'ascii') {
    return {
      entry,
      state: 'invalid',
      diagnostics: [
        {
          code: 'JPEG_SLICE_MAKE_INVALID',
          severity: 'warning',
          message: decoded.ok
            ? 'JPEG camera.make is not an ASCII TIFF field.'
            : decoded.error.message,
        },
      ],
    };
  }
  return {
    entry,
    text: decoded.value.text,
    state: 'known',
    diagnostics: [],
  };
}

function entryIdForMake(): string {
  return `entry_${sha256Hex(
    new TextEncoder().encode(`root:camera.make:${SLICE_ENTRY_SCOPE}:atom`)
  )}`;
}

function sliceCapabilities(): Inspection['capabilities'] {
  const cameraMake: FieldCapability = {
    read: true,
    add: true,
    edit: true,
    delete: true,
  };
  return {
    operations: {edit: true, clean: false},
    fields: {'camera.make': cameraMake},
  };
}

async function inspectSlice(
  input: Bytes,
  _context?: unknown
): Promise<Result<Inspection>> {
  const structure = parseJpegStructure(input);
  if (!structure.ok) {
    return structure;
  }
  const exif = findExif(input, structure.value);
  if (!exif.ok) {
    return exif;
  }
  const diagnostics: Array<Diagnostic> = [];
  const entries: Array<Entry> = [];
  const occurrences: Array<Occurrence> = [];
  if (exif.value) {
    const found = occurrenceForMake(exif.value.graph);
    diagnostics.push(...exif.value.graph.diagnostics);
    if (found) {
      diagnostics.push(...found.diagnostics);
      const rawBytes = found.entry.valueBytes?.slice();
      entries.push({
        id: entryIdForMake(),
        subject: 'root',
        scope: SLICE_ENTRY_SCOPE,
        family: 'exif',
        key: 'exif:IFD0/0x010F',
        raw: {
          type: 'exif.ASCII',
          data: found.text ?? Array.from(found.entry.valueBytes ?? []),
          ...(rawBytes ? {bytes: rawBytes} : null),
          ...(found.text === undefined ? null : {text: found.text}),
        },
        role: 'metadata',
        editable: found.state === 'known',
        deletable: true,
        ...(found.state === 'known' && found.text !== undefined
          ? {value: {kind: 'text' as const, text: found.text}}
          : {value: null}),
        valueState: found.state,
        diagnostics: found.diagnostics,
      });
      occurrences.push({
        id: makeOccurrenceId('root', 'camera.make', SLICE_SCOPE),
        subject: 'root',
        scope: SLICE_SCOPE,
        entries: [entryIdForMake()],
        value:
          found.state === 'known' && found.text !== undefined
            ? {kind: 'text', text: found.text}
            : null,
        state: found.state,
        editable: found.state === 'known',
        deletable: true,
      });
    }
  }
  const definition = getFieldDefinition('camera.make');
  if (!definition) {
    return errorResult(
      'JPEG_SLICE_INVALID',
      'camera.make registry definition is missing.'
    );
  }
  const fields: Array<FieldView> =
    occurrences.length > 0
      ? [
          {
            field: 'camera.make',
            valueKind: 'text',
            occurrences,
            disagreement: false,
          },
        ]
      : [];
  const capabilities = sliceCapabilities();
  return ok({
    format: {
      id: 'jpeg',
      mimeType: 'image/jpeg',
      variant: 'jpeg-slice-disposable',
    },
    subjects: [
      {
        id: 'root',
        kind: 'root',
        label: 'JPEG slice root',
        format: {
          id: 'jpeg',
          mimeType: 'image/jpeg',
          variant: 'jpeg-slice-disposable',
        },
        capabilities,
        fields,
      },
    ],
    resources: [],
    entries,
    proofs: [],
    diagnostics,
    capabilities,
  });
}

function diagnosticBlocker(code: string, message: string): Diagnostic {
  return {code, severity: 'error', message};
}

function copyRemains(
  change: number,
  field: FieldId,
  occurrences: Array<Occurrence>
): Effect | null {
  if (occurrences.length === 0) {
    return null;
  }
  return {
    code: 'COPY_REMAINS',
    message: `Change ${change} deliberately leaves ${occurrences.length} camera.make cop${occurrences.length === 1 ? 'y' : 'ies'}.`,
    requiresAcknowledgement: true,
    targets: occurrences.map((occurrence) => occurrence.id),
  };
}

function emptyDraft(): PlanDraft {
  return {
    operations: [],
    plannedRemoved: [],
    plannedRetained: [],
    effects: [],
    diagnostics: [],
    blockers: [],
  };
}

async function planEditSlice(
  input: Bytes,
  request: EditRequest,
  _options: ResolvedPlanOptions,
  _context: PlanContext
): Promise<Result<PlanDraft>> {
  const inspected = await inspectSlice(input);
  if (!inspected.ok) {
    return errorResult(inspected.error.code, inspected.error.message);
  }
  const draft = emptyDraft();
  const definition = getFieldDefinition('camera.make');
  if (!definition) {
    return errorResult(
      'JPEG_SLICE_INVALID',
      'camera.make registry definition is missing.'
    );
  }
  const root = inspected.value.subjects[0]!;
  request.changes.forEach((change, changeIndex) => {
    if (change.op === 'remove') {
      draft.blockers.push(
        diagnosticBlocker(
          'OPERATION_UNSUPPORTED',
          'The disposable slice has no proof-removal path.'
        )
      );
      return;
    }
    if (change.field !== 'camera.make') {
      draft.blockers.push(
        diagnosticBlocker(
          'OPERATION_UNSUPPORTED',
          `The disposable slice supports camera.make only, not ${change.field}.`
        )
      );
      return;
    }
    if (change.subject !== 'root') {
      draft.blockers.push(
        diagnosticBlocker(
          'SUBJECT_UNKNOWN',
          `The disposable slice has only subject root, not ${change.subject ?? 'root'}.`
        )
      );
      return;
    }
    const view: FieldView = root.fields.find(
      (candidate) => candidate.field === 'camera.make'
    ) ?? {
      field: 'camera.make',
      valueKind: 'text',
      occurrences: [],
      disagreement: false,
    };
    const selection = selectOccurrences(view, change.targets ?? {mode: 'all'});
    if (!selection.ok) {
      draft.blockers.push(
        diagnosticBlocker(selection.error.code, selection.error.message)
      );
      return;
    }
    const {selected, excluded} = selection.value;
    if (change.op === 'set') {
      const normalizedValue = normalizeValueInput(definition, change.value);
      if (!normalizedValue.ok) {
        draft.blockers.push(
          diagnosticBlocker(
            normalizedValue.error.code,
            normalizedValue.error.message
          )
        );
        return;
      }
      if (selected.length === 0 && view.occurrences.length === 0) {
        if (change.targets !== undefined && change.targets.mode === 'only') {
          draft.blockers.push(
            diagnosticBlocker(
              'TARGET_INVALID',
              'The selected occurrence does not exist for camera.make.'
            )
          );
          return;
        }
        draft.operations.push({
          change: changeIndex,
          op: 'set',
          outcome: 'add',
          subject: 'root',
          field: 'camera.make',
          scope: SLICE_SCOPE,
          value: normalizedValue.value,
        });
        return;
      }
      for (const occurrence of selected) {
        if (!occurrence.editable) {
          draft.operations.push({
            change: changeIndex,
            op: 'set',
            outcome: 'blocked',
            subject: occurrence.subject,
            field: 'camera.make',
            occurrence: occurrence.id,
            scope: occurrence.scope,
            value: normalizedValue.value,
            reason: 'OCCURRENCE_READ_ONLY',
          });
          draft.blockers.push(
            diagnosticBlocker(
              'OCCURRENCE_READ_ONLY',
              `Occurrence ${occurrence.id} cannot be replaced.`
            )
          );
          continue;
        }
        draft.operations.push({
          change: changeIndex,
          op: 'set',
          outcome: typedValuesEqual(occurrence.value, normalizedValue.value)
            ? 'unchanged'
            : 'replace',
          subject: occurrence.subject,
          field: 'camera.make',
          occurrence: occurrence.id,
          scope: occurrence.scope,
          value: normalizedValue.value,
        });
      }
      for (const occurrence of excluded) {
        draft.operations.push({
          change: changeIndex,
          op: 'set',
          outcome: 'excluded',
          subject: occurrence.subject,
          field: 'camera.make',
          occurrence: occurrence.id,
          scope: occurrence.scope,
          reason: 'EXCLUDED_BY_REQUEST',
        });
      }
      const effect = copyRemains(changeIndex, 'camera.make', excluded);
      if (effect) {
        draft.effects.push(effect);
      }
      return;
    }

    if (selected.length === 0) {
      return;
    }
    for (const occurrence of selected) {
      if (!occurrence.deletable) {
        draft.operations.push({
          change: changeIndex,
          op: 'delete',
          outcome: 'remaining',
          subject: occurrence.subject,
          field: 'camera.make',
          occurrence: occurrence.id,
          scope: occurrence.scope,
          reason: 'OCCURRENCE_READ_ONLY',
        });
        continue;
      }
      draft.operations.push({
        change: changeIndex,
        op: 'delete',
        outcome: 'remove',
        subject: occurrence.subject,
        field: 'camera.make',
        occurrence: occurrence.id,
        scope: occurrence.scope,
      });
      draft.plannedRemoved.push({
        id: occurrence.id,
        kind: 'occurrence',
        label: 'camera.make',
        subject: occurrence.subject,
        scope: occurrence.scope,
        reason: 'deleted by request',
      });
    }
    for (const occurrence of excluded) {
      draft.operations.push({
        change: changeIndex,
        op: 'delete',
        outcome: 'excluded',
        subject: occurrence.subject,
        field: 'camera.make',
        occurrence: occurrence.id,
        scope: occurrence.scope,
        reason: 'EXCLUDED_BY_REQUEST',
      });
      draft.plannedRemoved.push({
        id: occurrence.id,
        kind: 'occurrence',
        label: 'camera.make',
        subject: occurrence.subject,
        scope: occurrence.scope,
        reason: 'left by request',
      });
    }
    if (excluded.length > 0) {
      draft.effects.push({
        code: 'COPY_REMAINS',
        message: `Deletion deliberately leaves ${excluded.length} camera.make occurrence(s).`,
        requiresAcknowledgement: true,
        targets: excluded.map((occurrence) => occurrence.id),
      });
    }
  });
  if (
    draft.operations.some(
      (operation) =>
        operation.outcome === 'add' || operation.outcome === 'replace'
    )
  ) {
    draft.addedMetadataBytes = 128;
    draft.projectedOutputBytes = input.byteLength + 128;
  }
  return ok(draft);
}

function app1Segment(tiff: Uint8Array): Result<Uint8Array> {
  const payloadLength = EXIF_HEADER.length + tiff.byteLength;
  if (payloadLength > MAX_APP1_PAYLOAD) {
    return errorResult(
      'METADATA_TOO_LARGE',
      `EXIF APP1 payload is ${payloadLength} bytes; the JPEG limit is ${MAX_APP1_PAYLOAD}.`
    );
  }
  const segment = new Uint8Array(4 + payloadLength);
  segment[0] = 0xff;
  segment[1] = 0xe1;
  new DataView(segment.buffer).setUint16(2, payloadLength + 2, false);
  segment.set(EXIF_HEADER, 4);
  segment.set(tiff, 4 + EXIF_HEADER.length);
  return ok(segment);
}

function makeTiff(value: string): Result<Uint8Array> {
  const ascii = encodeTiffAscii(value);
  if (!ascii.ok) {
    return ascii;
  }
  return buildTiff({
    entries: [{tag: 0x01_0f, type: 2, valueBytes: ascii.value}],
  });
}

function insertAfterHeader(
  input: Uint8Array,
  structure: JpegStructure,
  segment: Uint8Array
): Uint8Array {
  let insertAt = 2;
  const first = structure.segments[0];
  if (first && first.marker === 0xe0) {
    insertAt = first.end;
  }
  const output = new Uint8Array(input.byteLength + segment.byteLength);
  output.set(input.subarray(0, insertAt), 0);
  output.set(segment, insertAt);
  output.set(input.subarray(insertAt), insertAt + segment.byteLength);
  return output;
}

function appliedOutcome(
  outcome: PlannedOperation['outcome']
): AppliedChange['outcome'] | null {
  switch (outcome) {
    case 'add':
      return 'added';
    case 'replace':
      return 'replaced';
    case 'remove':
      return 'removed';
    case 'unchanged':
      return 'unchanged';
    case 'excluded':
      return 'excluded';
    case 'remaining':
      return 'remaining';
    case 'blocked':
      return null;
  }
}

async function applySlice(
  input: Bytes,
  plan: EditPlan
): Promise<Result<{output: Bytes; report: WriteReport}>> {
  const structure = parseJpegStructure(input);
  if (!structure.ok) {
    return structure;
  }
  const exif = findExif(input, structure.value);
  if (!exif.ok) {
    return exif;
  }
  const applied = plan.operations.filter(
    (operation) =>
      operation.outcome === 'add' ||
      operation.outcome === 'replace' ||
      operation.outcome === 'remove' ||
      operation.outcome === 'unchanged'
  );
  const changedSet = applied.find(
    (operation) =>
      operation.op === 'set' &&
      (operation.outcome === 'add' ||
        operation.outcome === 'replace' ||
        operation.outcome === 'unchanged')
  );
  const changedDelete = applied.find(
    (operation) => operation.op === 'delete' && operation.outcome === 'remove'
  );
  let output: Uint8Array = input.slice();
  if (changedSet?.value) {
    if (changedSet.value.kind !== 'text') {
      return errorResult('VALUE_INVALID', 'Slice camera.make must be text.');
    }
    const valueBytes = encodeTiffAscii(changedSet.value.text);
    if (!valueBytes.ok) {
      return valueBytes;
    }
    if (exif.value) {
      if (changedSet.outcome === 'unchanged') {
        output = input.slice();
      } else {
        const entry = findMakeEntry(exif.value.graph);
        const edited = entry
          ? editTiffEntries(exif.value.graph, [
              {
                ifdOffset: entry.directoryOffset,
                tag: entry.tag,
                valueBytes: valueBytes.value,
              },
            ])
          : (() => {
              const ifd0 = exif.value.graph.ifds.find(
                (candidate) =>
                  candidate.role === 'ifd0' && candidate.chainIndex === 0
              );
              if (!ifd0) {
                return errorResult(
                  'JPEG_SLICE_EXIF_INVALID',
                  'EXIF has no IFD0.'
                );
              }
              return editTiffEntries(exif.value.graph, [
                {
                  ifdOffset: ifd0.offset,
                  tag: 0x01_0f,
                  type: 2,
                  valueBytes: valueBytes.value,
                },
              ]);
            })();
        if (!edited.ok) {
          return edited;
        }
        const segment = app1Segment(edited.value);
        if (!segment.ok) {
          return segment;
        }
        const old = exif.value.segment;
        const newBytes = new Uint8Array(
          input.byteLength - (old.end - old.start) + segment.value.byteLength
        );
        newBytes.set(input.subarray(0, old.start), 0);
        newBytes.set(segment.value, old.start);
        newBytes.set(
          input.subarray(old.end),
          old.start + segment.value.byteLength
        );
        output = newBytes;
      }
    } else if (changedSet.outcome === 'add') {
      const tiff = makeTiff(changedSet.value.text);
      if (!tiff.ok) {
        return tiff;
      }
      const segment = app1Segment(tiff.value);
      if (!segment.ok) {
        return segment;
      }
      output = insertAfterHeader(input, structure.value, segment.value);
    } else {
      return errorResult(
        'PLAN_STALE',
        'Slice set plan is missing its EXIF home.'
      );
    }
  }
  if (changedDelete) {
    if (!exif.value) {
      return errorResult(
        'PLAN_STALE',
        'Slice delete plan has no EXIF segment.'
      );
    }
    const entry = findMakeEntry(exif.value.graph);
    if (!entry) {
      return errorResult(
        'PLAN_STALE',
        'Slice delete plan has no camera.make tag.'
      );
    }
    const edited = editTiffEntries(exif.value.graph, [
      {ifdOffset: entry.directoryOffset, tag: entry.tag, valueBytes: null},
    ]);
    if (!edited.ok) {
      return edited;
    }
    const after = parseTiff(edited.value);
    if (!after.ok) {
      return after;
    }
    const stillHasIfds = after.value.ifds.some((ifd) => ifd.entries.length > 0);
    if (!stillHasIfds) {
      const old = exif.value.segment;
      output = new Uint8Array(input.byteLength - (old.end - old.start));
      output.set(input.subarray(0, old.start), 0);
      output.set(input.subarray(old.end), old.start);
    } else {
      const segment = app1Segment(edited.value);
      if (!segment.ok) {
        return segment;
      }
      const old = exif.value.segment;
      output = new Uint8Array(
        input.byteLength - (old.end - old.start) + segment.value.byteLength
      );
      output.set(input.subarray(0, old.start), 0);
      output.set(segment.value, old.start);
      output.set(input.subarray(old.end), old.start + segment.value.byteLength);
    }
  }
  const report: WriteReport = {
    applied: plan.operations.flatMap((operation) => {
      const outcome = appliedOutcome(operation.outcome);
      if (outcome === null) {
        return [];
      }
      return [
        {
          change: operation.change,
          op: operation.op,
          outcome,
          subject: operation.subject,
          ...(operation.field === undefined ? null : {field: operation.field}),
          occurrence:
            operation.op === 'set' && operation.outcome === 'add'
              ? makeOccurrenceId('root', 'camera.make', SLICE_SCOPE)
              : operation.occurrence,
          ...(operation.value === undefined ? null : {value: operation.value}),
        },
      ];
    }),
    remaining: plan.operations
      .filter(
        (operation) =>
          operation.outcome === 'remaining' || operation.outcome === 'excluded'
      )
      .flatMap((operation) =>
        operation.field && operation.occurrence
          ? [
              {
                id: operation.occurrence,
                subject: operation.subject,
                field: operation.field,
                scope: operation.scope ?? '',
                reason: operation.reason,
              },
            ]
          : []
      ),
    removed: plan.plannedRemoved.map((item) => ({...item})),
    retained: [],
    invalidated: [],
    diagnostics: [...plan.diagnostics],
  };
  return ok({output, report});
}

function protectedPayloads(
  bytes: Uint8Array,
  structure: JpegStructure
): Array<{marker: number; payload: Uint8Array}> {
  return structure.segments
    .filter((segment) => !isExifPayload(bytes, segment))
    .map((segment) => ({
      marker: segment.marker,
      payload: bytes.slice(segment.payloadStart, segment.payloadEnd),
    }));
}

async function verifySliceWrite(
  input: Bytes,
  output: Bytes,
  plan: EditPlan
): Promise<Result<void>> {
  const before = parseJpegStructure(input);
  const after = parseJpegStructure(output);
  if (!before.ok || !after.ok) {
    return errorResult(
      'OUTPUT_INVALID',
      'Slice output does not re-parse as a JPEG marker stream.'
    );
  }
  const beforeSegments = protectedPayloads(input, before.value);
  const afterSegments = protectedPayloads(output, after.value);
  if (beforeSegments.length !== afterSegments.length) {
    return errorResult(
      'OUTPUT_INVALID',
      'An unrelated JPEG segment was added or removed.'
    );
  }
  for (let index = 0; index < beforeSegments.length; index += 1) {
    const left = beforeSegments[index]!;
    const right = afterSegments[index]!;
    if (
      left.marker !== right.marker ||
      left.payload.length !== right.payload.length ||
      !left.payload.every(
        (byte, byteIndex) => byte === right.payload[byteIndex]
      )
    ) {
      return errorResult(
        'OUTPUT_INVALID',
        'A JPEG segment outside EXIF changed.'
      );
    }
  }
  if (before.value.scanRanges.length !== after.value.scanRanges.length) {
    return errorResult('OUTPUT_INVALID', 'The scan count changed.');
  }
  for (let index = 0; index < before.value.scanRanges.length; index += 1) {
    const left = before.value.scanRanges[index]!;
    const right = after.value.scanRanges[index]!;
    if (
      left.end - left.start !== right.end - right.start ||
      !input
        .subarray(left.start, left.end)
        .every((byte, byteIndex) => byte === output[right.start + byteIndex])
    ) {
      return errorResult(
        'OUTPUT_INVALID',
        'JPEG entropy-coded scan bytes changed.'
      );
    }
  }
  const inspected = await inspectSlice(output);
  if (!inspected.ok) {
    return errorResult('OUTPUT_INVALID', inspected.error.message);
  }
  const fields = inspected.value.subjects[0]?.fields ?? [];
  const view = fields.find((field) => field.field === 'camera.make');
  for (const operation of plan.operations) {
    if (operation.op === 'set' && operation.outcome !== 'excluded') {
      const occurrence = view?.occurrences[0];
      if (!occurrence || occurrence.value === null) {
        return errorResult(
          'OUTPUT_INVALID',
          'Expected camera.make is absent after the write.'
        );
      }
      if (!typedValuesEqual(occurrence.value, operation.value)) {
        return errorResult(
          'OUTPUT_INVALID',
          'Written camera.make value does not re-inspect.'
        );
      }
    }
    if (operation.op === 'delete' && operation.outcome === 'remove') {
      if (view && view.occurrences.length > 0) {
        return errorResult(
          'OUTPUT_INVALID',
          'Deleted camera.make is still present.'
        );
      }
    }
  }
  return ok(undefined);
}

export const JPEG_SLICE_ADAPTER: FormatAdapter = {
  id: 'jpeg',
  mimeType: 'image/jpeg',
  detect(input: Bytes) {
    return input.byteLength >= 2 && input[0] === 0xff && input[1] === 0xd8
      ? {variant: 'jpeg-slice-disposable'}
      : null;
  },
  inspect: inspectSlice,
  planEdit: planEditSlice,
  apply: applySlice,
  verifyWrite: verifySliceWrite,
};

function segment(marker: number, payload: Uint8Array): Uint8Array {
  const output = new Uint8Array(4 + payload.byteLength);
  output[0] = 0xff;
  output[1] = marker;
  new DataView(output.buffer).setUint16(2, payload.byteLength + 2, false);
  output.set(payload, 4);
  return output;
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

export interface SliceJpegOptions {
  make?: string;
  orientation?: number;
}

export function buildSliceJpeg(options: SliceJpegOptions = {}): Uint8Array {
  const jfif = new Uint8Array(14);
  jfif.set([0x4a, 0x46, 0x49, 0x46, 0x00], 0);
  jfif[5] = 1;
  jfif[6] = 1;
  jfif[7] = 0;
  jfif[8] = 0;
  jfif[9] = 1;
  jfif[10] = 0;
  jfif[11] = 1;
  jfif[12] = 0;
  jfif[13] = 0;
  const parts: Array<Uint8Array> = [
    Uint8Array.of(0xff, 0xd8),
    segment(0xe0, jfif),
  ];
  if (options.make !== undefined || options.orientation !== undefined) {
    const entries: Array<{tag: number; type: number; valueBytes: Uint8Array}> =
      [];
    if (options.make !== undefined) {
      const ascii = encodeTiffAscii(options.make);
      if (!ascii.ok) {
        throw new Error(ascii.error.message);
      }
      entries.push({tag: 0x01_0f, type: 2, valueBytes: ascii.value});
    }
    if (options.orientation !== undefined) {
      entries.push({
        tag: 0x01_12,
        type: 3,
        valueBytes: Uint8Array.of(
          options.orientation & 0xff,
          options.orientation >>> 8
        ),
      });
    }
    const tiff = buildTiff({entries}, {byteOrder: 'little'});
    if (!tiff.ok) {
      throw new Error(tiff.error.message);
    }
    parts.push(
      segment(
        0xe1,
        concat([Uint8Array.of(0x45, 0x78, 0x69, 0x66, 0, 0), tiff.value])
      )
    );
  }
  const dqt = new Uint8Array(65);
  dqt[0] = 0;
  dqt.fill(1, 1);
  parts.push(
    segment(0xdb, dqt),
    segment(0xc0, Uint8Array.of(8, 0, 1, 0, 1, 1, 1, 0x11, 0)),
    segment(0xda, Uint8Array.of(1, 1, 0, 0, 63, 0)),
    Uint8Array.of(0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78, 0x9a),
    Uint8Array.of(0xff, 0xd9)
  );
  return concat(parts);
}
