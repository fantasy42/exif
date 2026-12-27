import type {
  FixtureLedger,
  FixtureRecord,
} from '../../../packages/library/test/support/fixture-ledger.ts';

import {join} from 'node:path';

import {FIXTURE_GENERATORS} from '../../../packages/library/test/fixtures/generators.ts';
import ledgerData from '../../../packages/library/test/fixtures/ledger.json' with {type: 'json'};
import {
  readFixtureFiles,
  verifyFixtureLedger,
} from '../../../packages/library/test/support/fixture-ledger.ts';

const HERE = import.meta.dirname;
export const REPOSITORY_ROOT = join(HERE, '..', '..', '..');
export const LIBRARY_DIRECTORY = join(REPOSITORY_ROOT, 'packages', 'library');
export const FIXTURE_DIRECTORY = join(LIBRARY_DIRECTORY, 'test', 'fixtures');

export interface LoadedFixture {
  record: FixtureRecord;
  bytes: Uint8Array;
  filePath?: string;
}

export interface LoadedLedger {
  ledger: FixtureLedger;
  fixtures: Array<LoadedFixture>;
  errors: Array<string>;
}

export function loadFixtures(): LoadedLedger {
  const ledger = ledgerData as FixtureLedger;
  const files = readFixtureFiles(FIXTURE_DIRECTORY);
  const errors = verifyFixtureLedger(ledger, FIXTURE_GENERATORS, files);
  const fixtures = ledger.fixtures.map((record) => {
    const bytes =
      record.generator !== undefined
        ? FIXTURE_GENERATORS[record.generator]!()
        : files[record.path!]!;
    return {
      record,
      bytes,
      ...(record.path === undefined
        ? null
        : {filePath: join(FIXTURE_DIRECTORY, record.path)}),
    };
  });
  return {ledger, fixtures, errors};
}
