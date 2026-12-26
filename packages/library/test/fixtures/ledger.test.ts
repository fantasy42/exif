import {expect, test} from 'vite-plus/test';
import ledgerData from './ledger.json' with {type: 'json'};
import {FIXTURE_GENERATORS} from './generators.ts';
import {verifyFixtureLedger} from '../support/fixture-ledger.ts';
import type {FixtureLedger} from '../support/fixture-ledger.ts';

test('every fixture has a complete record and matches its deterministic generator', () => {
  const ledger: FixtureLedger = ledgerData;
  expect(verifyFixtureLedger(ledger, FIXTURE_GENERATORS)).toEqual([]);
  expect(ledger.fixtures.map((fixture) => fixture.id)).toEqual([
    'jpeg-slice-basic',
    'jpeg-slice-without-exif',
  ]);
});

test('the harness rejects a missing hash field or a changed generator', () => {
  const ledger: FixtureLedger = structuredClone(ledgerData);
  ledger.fixtures[0]!.sha256 = '0'.repeat(64);
  const errors = verifyFixtureLedger(ledger, FIXTURE_GENERATORS);
  expect(errors.join('\n')).toContain('SHA-256 mismatch');
  const incomplete: FixtureLedger = structuredClone(ledgerData);
  incomplete.fixtures[0]!.producer = '';
  expect(
    verifyFixtureLedger(incomplete, FIXTURE_GENERATORS).join('\n')
  ).toContain('empty producer');
});
