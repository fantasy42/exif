import type {FixtureLedger} from '../support/fixture-ledger.ts';

import {expect, test} from 'vite-plus/test';

import {verifyFixtureLedger} from '../support/fixture-ledger.ts';
import {FIXTURE_GENERATORS} from './generators.ts';
import ledgerData from './ledger.json' with {type: 'json'};

test('every fixture has a complete record and matches its deterministic generator', () => {
  const ledger: FixtureLedger = ledgerData;
  expect(verifyFixtureLedger(ledger, FIXTURE_GENERATORS)).toEqual([]);
  expect(ledger.fixtures.map((fixture) => fixture.id)).toEqual([
    'jpeg-slice-basic',
    'jpeg-slice-without-exif',
  ]);
});

test('rejects a record missing a required field without throwing', () => {
  const ledger: FixtureLedger = structuredClone(ledgerData);
  Reflect.deleteProperty(ledger.fixtures[0]!, 'sha256');
  const errors = verifyFixtureLedger(ledger, FIXTURE_GENERATORS);
  expect(errors.join('\n')).toContain('missing or empty sha256');

  const withoutSynthetic: FixtureLedger = structuredClone(ledgerData);
  Reflect.deleteProperty(withoutSynthetic.fixtures[0]!, 'synthetic');
  const syntheticErrors = verifyFixtureLedger(
    withoutSynthetic,
    FIXTURE_GENERATORS
  );
  expect(syntheticErrors.join('\n')).toContain('non-boolean synthetic flag');
});

test('rejects a generator whose bytes differ from the recorded hash', () => {
  const changedGenerators = {
    ...FIXTURE_GENERATORS,
    jpegSliceBasic: () => new Uint8Array([0]),
  };
  const errors = verifyFixtureLedger(ledgerData, changedGenerators);
  expect(errors.join('\n')).toContain('SHA-256 mismatch');
});
