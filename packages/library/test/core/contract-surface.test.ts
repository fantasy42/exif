import type {
  EditPlan,
  ProofInfo,
  ProofKind,
  ProofRef,
} from '../../src/index.ts';

import {runInNewContext} from 'node:vm';
import {describe, expect, test} from 'vite-plus/test';

import {error, info, warning} from '../../src/core/contracts/diagnostics.ts';
import {
  diagnosticError,
  errorResult,
  isOk,
  ok,
} from '../../src/core/contracts/result.ts';
import {isUint8Array} from '../../src/core/primitives/bytes.ts';
import {DEFAULT_LIMITS} from '../../src/core/primitives/limits.ts';
import {isUnknownRecord} from '../../src/core/primitives/unknown.ts';
import {LIBRARY_VERSION} from '../../src/version.ts';

function makeEmptyPlan(): EditPlan {
  return {
    kind: 'edit',
    planVersion: 1,
    format: 'jpeg',
    inputDigest: '0'.repeat(64),
    libraryVersion: LIBRARY_VERSION,
    request: {changes: []},
    options: {
      limits: DEFAULT_LIMITS,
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
}

describe('diagnostic helpers', () => {
  test('build plain-text diagnostics at each severity', () => {
    const message = 'Value "<b>x</b>" is literal text, not markup.';
    const details = {path: 'subject:root', subject: 'root', scope: 'scope'};
    expect(info('SAMPLE_INFO', message, details)).toEqual({
      code: 'SAMPLE_INFO',
      severity: 'info',
      message,
      ...details,
    });
    expect(warning('SAMPLE_WARNING', message)).toEqual({
      code: 'SAMPLE_WARNING',
      severity: 'warning',
      message,
    });
    expect(error('SAMPLE_ERROR', message)).toEqual({
      code: 'SAMPLE_ERROR',
      severity: 'error',
      message,
    });
  });
});

describe('result helpers', () => {
  test('ok wraps a value and isOk narrows a successful result', () => {
    const result = ok(42);
    expect(result).toEqual({ok: true, value: 42});
    expect(isOk(result)).toBe(true);
    expect(isOk(errorResult('SAMPLE_ERROR', 'failed'))).toBe(false);
  });

  test('errorResult builds an error result with optional diagnostic details', () => {
    expect(
      errorResult('SAMPLE_ERROR', 'failed', {path: 'subject:root'})
    ).toEqual({
      ok: false,
      error: {
        code: 'SAMPLE_ERROR',
        severity: 'error',
        message: 'failed',
        path: 'subject:root',
      },
    });
  });

  test('diagnosticError keeps the diagnostic unchanged', () => {
    const diagnostic = info('SAMPLE_INFO', 'plain text');
    const result = diagnosticError(diagnostic);
    expect(result).toEqual({ok: false, error: diagnostic});
    if (!result.ok) {
      expect(result.error).toBe(diagnostic);
    }
  });
});

describe('value guards', () => {
  test('isUint8Array accepts only Uint8Array objects', () => {
    expect(isUint8Array(new Uint8Array([1, 2]))).toBe(true);
    expect(isUint8Array(new Uint8Array())).toBe(true);
    const rejected = [
      null,
      undefined,
      [],
      [1, 2],
      new Uint16Array(1),
      new DataView(new ArrayBuffer(1)),
      new ArrayBuffer(1),
      {},
      'bytes',
      1,
      true,
      () => {},
    ];
    for (const value of rejected) {
      expect(isUint8Array(value)).toBe(false);
    }
  });

  test('isUint8Array rejects values that only spoof the Uint8Array tag', () => {
    const taggedObject = {[Symbol.toStringTag]: 'Uint8Array', length: 0};
    expect(Object.prototype.toString.call(taggedObject)).toBe(
      '[object Uint8Array]'
    );
    expect(isUint8Array(taggedObject)).toBe(false);

    const spoofedClamped = Object.defineProperty(
      new Uint8ClampedArray(1),
      Symbol.toStringTag,
      {value: 'Uint8Array'}
    );
    expect(isUint8Array(spoofedClamped)).toBe(false);

    const spoofedView = Object.defineProperty(
      new DataView(new ArrayBuffer(1)),
      Symbol.toStringTag,
      {value: 'Uint8Array'}
    );
    expect(isUint8Array(spoofedView)).toBe(false);
  });

  test('isUint8Array accepts a Uint8Array from another realm', () => {
    const foreign: unknown = runInNewContext('new Uint8Array([1, 2, 3])');
    expect(foreign).not.toBeInstanceOf(Uint8Array);
    expect(isUint8Array(foreign)).toBe(true);
  });

  test('isUnknownRecord rejects null, arrays and non-objects', () => {
    expect(isUnknownRecord({})).toBe(true);
    expect(isUnknownRecord({field: 1})).toBe(true);
    const rejected = [
      null,
      undefined,
      [],
      [{field: 1}],
      'record',
      0,
      true,
      () => {},
    ];
    for (const value of rejected) {
      expect(isUnknownRecord(value)).toBe(false);
    }
  });
});

describe('public entry surface', () => {
  test('root, images and documents expose the same four functions only', async () => {
    const entries = await Promise.all([
      import('../../src/index.ts'),
      import('../../src/images.ts'),
      import('../../src/documents.ts'),
    ]);
    const expected = ['applyPlan', 'inspect', 'planClean', 'planEdit'];
    for (const entry of entries) {
      expect(Object.keys(entry).sort()).toEqual(expected);
      expect(
        Object.values(entry).every((value) => typeof value === 'function')
      ).toBe(true);
    }
  });

  test('every entry function is async and returns its Result without an adapter', async () => {
    const entries = await Promise.all([
      import('../../src/index.ts'),
      import('../../src/images.ts'),
      import('../../src/documents.ts'),
    ]);
    const input = new Uint8Array([1, 2, 3]);
    const unsupported = {
      ok: false,
      error: {code: 'UNSUPPORTED_FEATURE', severity: 'error'},
    };
    for (const entry of entries) {
      const inspection = entry.inspect(input);
      expect(inspection).toBeInstanceOf(Promise);
      await expect(inspection).resolves.toMatchObject(unsupported);
      await expect(entry.planEdit(input, {changes: []})).resolves.toMatchObject(
        unsupported
      );
      await expect(entry.planClean(input)).resolves.toMatchObject(unsupported);
      await expect(
        entry.applyPlan(input, makeEmptyPlan())
      ).resolves.toMatchObject({
        ok: false,
        error: {code: 'PLAN_STALE', severity: 'error'},
      });
    }
  });

  test('ProofKind is the kind of both proof fields', () => {
    const kind: ProofKind = 'signature';
    const infoKind: ProofInfo['kind'] = kind;
    const referenceKind: ProofRef['kind'] = infoKind;
    const roundTrip: ProofKind = referenceKind;
    expect(roundTrip).toBe('signature');
  });
});
