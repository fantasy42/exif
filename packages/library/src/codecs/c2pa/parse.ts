import type {CborValue, Diagnostic} from '../../core/contracts/model.ts';
import type {LimitBudget} from '../../core/primitives/limits.ts';
import type {JumbfBox} from '../jumbf/index.ts';
import type {AssertionRecord, C2paStoreInput} from './types.ts';

import {
  consumeCollectionItem,
  consumeDecodedBytes,
  consumeStringCodeUnits,
} from '../../core/primitives/limits.ts';
import {isUnknownRecord} from '../../core/primitives/unknown.ts';
import {decodeUtf8} from '../../core/values/index.ts';
import {decodeCborWithBudget} from '../cbor/index.ts';
import {findJumbfDescription, jumbfUuidName} from '../jumbf/index.ts';
import {setCborField} from './cbor.ts';

export class C2paLimitSignal extends Error {
  readonly diagnostic: Diagnostic;
  readonly c2paLimitSignal = true;

  constructor(diagnostic: Diagnostic) {
    super(diagnostic.message);
    this.name = 'C2paLimitSignal';
    this.diagnostic = diagnostic;
  }
}

export function isC2paLimitSignal(value: unknown): value is C2paLimitSignal {
  return (
    isUnknownRecord(value) &&
    value.c2paLimitSignal === true &&
    'diagnostic' in value
  );
}

export function boxDescriptionLabel(box: JumbfBox): string | undefined {
  return findJumbfDescription(box)?.label;
}

export function boxUuidName(box: JumbfBox): string | undefined {
  const description = findJumbfDescription(box);
  return description ? jumbfUuidName(description.uuid) : undefined;
}

export function boxBytesOf(bytes: Uint8Array, box: JumbfBox): Uint8Array {
  return bytes.slice(box.offset, box.offset + box.length);
}

export function consumeBytes(budget: LimitBudget, length: number): void {
  const consumed = consumeDecodedBytes(budget, length, true);
  if (!consumed.ok) {
    throw new C2paLimitSignal(consumed.error);
  }
}

export function consumeItems(budget: LimitBudget, count = 1): void {
  const consumed = consumeCollectionItem(budget, count);
  if (!consumed.ok) {
    throw new C2paLimitSignal(consumed.error);
  }
}

function consumeText(budget: LimitBudget, text: string): void {
  const consumed = consumeStringCodeUnits(budget, text);
  if (!consumed.ok) {
    throw new C2paLimitSignal(consumed.error);
  }
}

export function stripInstanceSuffix(label: string): string {
  const marker = label.lastIndexOf('__');
  if (marker > 0 && /^[1-9]\d*$/.test(label.slice(marker + 2))) {
    return label.slice(0, marker);
  }
  return label;
}

export function isActionsLabel(label: string): boolean {
  const base = stripInstanceSuffix(label);
  return base === 'c2pa.actions' || base === 'c2pa.actions.v2';
}

export function isIngredientLabel(label: string): boolean {
  const base = stripInstanceSuffix(label);
  return (
    base === 'c2pa.ingredient' ||
    base === 'c2pa.ingredient.v2' ||
    base === 'c2pa.ingredient.v3'
  );
}

export function isTrainingLabel(label: string): boolean {
  return stripInstanceSuffix(label).startsWith('c2pa.training-mining');
}

function parseEmbeddedFileDescription(payload: Uint8Array): {
  mediaType?: string;
  fileName?: string;
} {
  if (payload.byteLength < 1) {
    return {};
  }
  const toggles = payload[0]!;
  let cursor = 1;
  const strings: Array<string> = [];
  while (cursor < payload.byteLength && strings.length < 2) {
    const nul = payload.indexOf(0, cursor);
    const end = nul === -1 ? payload.byteLength : nul;
    const decoded = decodeUtf8(payload.subarray(cursor, end));
    if (decoded.ok && decoded.value.length > 0) {
      strings.push(decoded.value);
    }
    if (nul === -1) {
      break;
    }
    cursor = nul + 1;
    if (toggles !== 1) {
      break;
    }
  }
  return {
    ...(strings[0] === undefined ? null : {mediaType: strings[0]}),
    ...(toggles === 1 && strings[1] !== undefined
      ? {fileName: strings[1]}
      : null),
  };
}

function jsonToCborValue(value: unknown): CborValue {
  if (value === null || typeof value !== 'object') {
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'boolean'
    ) {
      return value;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    return null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => jsonToCborValue(item));
  }
  const output: Record<string, CborValue> = {};
  for (const [key, item] of Object.entries(value)) {
    setCborField(output, key, jsonToCborValue(item));
  }
  return output;
}

export function readAssertionContent(
  record: AssertionRecord,
  input: C2paStoreInput,
  addDiagnostic: (code: string, message: string, path?: string) => void
): void {
  const children = (record.box.children ?? []).filter(
    (child) => child.type !== 'jumd'
  );
  const cborBox = children.find((child) => child.type === 'cbor');
  const jsonBox = children.find((child) => child.type === 'json');
  const descriptionBox = children.find((child) => child.type === 'bfdb');
  const dataBox = children.find((child) => child.type === 'bidb');
  if (cborBox) {
    record.contentKind = 'cbor';
    const payload = cborBox.payload ?? new Uint8Array();
    record.rawBytes = payload.slice();
    consumeBytes(input.state.budget, payload.byteLength);
    const decoded = decodeCborWithBudget(
      payload,
      input.limits,
      input.state.budget
    );
    if (!decoded.ok) {
      if (decoded.error.code === 'LIMIT_EXCEEDED') {
        throw new C2paLimitSignal(decoded.error);
      }
      addDiagnostic(
        'C2PA_ASSERTION_INVALID',
        `C2PA assertion ${record.label} is not valid CBOR: ${decoded.error.message}`,
        record.label
      );
      return;
    }
    record.decoded = decoded.value;
    return;
  }
  if (jsonBox) {
    record.contentKind = 'json';
    const payload = jsonBox.payload ?? new Uint8Array();
    record.rawBytes = payload.slice();
    consumeBytes(input.state.budget, payload.byteLength);
    const text = decodeUtf8(payload);
    if (!text.ok) {
      addDiagnostic(
        'C2PA_ASSERTION_INVALID',
        `C2PA assertion ${record.label} is not valid UTF-8 JSON: ${text.error.message}`,
        record.label
      );
      return;
    }
    consumeText(input.state.budget, text.value);
    try {
      record.decodedJson = jsonToCborValue(JSON.parse(text.value));
    } catch {
      addDiagnostic(
        'C2PA_ASSERTION_INVALID',
        `C2PA assertion ${record.label} is not valid JSON.`,
        record.label
      );
    }
    return;
  }
  if (dataBox || descriptionBox) {
    record.contentKind = 'embedded-file';
    const bytes = (dataBox?.payload ?? new Uint8Array()).slice();
    record.rawBytes = bytes;
    consumeBytes(input.state.budget, bytes.byteLength);
    const description = descriptionBox
      ? parseEmbeddedFileDescription(descriptionBox.payload ?? new Uint8Array())
      : {};
    record.embedded = {
      ...description,
      bytes,
    };
    return;
  }
  record.contentKind = 'raw';
  if (children.length > 0) {
    const payload = children[0]!.payload ?? new Uint8Array();
    record.rawBytes = payload.slice();
    consumeBytes(input.state.budget, payload.byteLength);
  }
}
