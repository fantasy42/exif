import type {FixtureLedger} from '../support/fixture-ledger.ts';

import {expect, test} from 'vite-plus/test';

import {
  readFixtureFiles,
  verifyFixtureLedger,
} from '../support/fixture-ledger.ts';
import {FIXTURE_GENERATORS} from './generators.ts';
import ledgerData from './ledger.json' with {type: 'json'};

const FIXTURE_DIRECTORY = import.meta.dirname;
const FIXTURE_FILES = readFixtureFiles(FIXTURE_DIRECTORY);

test('every fixture has a complete record and matches its deterministic source', () => {
  const ledger: FixtureLedger = ledgerData;
  expect(
    verifyFixtureLedger(ledger, FIXTURE_GENERATORS, FIXTURE_FILES)
  ).toEqual([]);
  expect(ledger.fixtures.map((fixture) => fixture.id)).toEqual([
    'jpeg-slice-basic',
    'jpeg-slice-without-exif',
    'jpeg-baseline-plain',
    'jpeg-baseline-exif-rich',
    'jpeg-progressive-xmp-iptc-com',
    'jpeg-restart-progressive',
    'jpeg-baseline-conflicting-copies',
    'jpeg-c2pa-ai-claim',
    'jpeg-c2pa-capture-signed',
    'jpeg-c2pa-edit-chain',
    'jpeg-c2pa-update-chain',
    'jpeg-malformed-truncated-exif',
    'jpeg-trailing-residue',
    'jpeg-camera-canon-eos-600d',
    'jpeg-phone-iphone-7-plus',
    'jpeg-imagemagick-photo',
    'jpeg-carriers-comprehensive',
    'jpeg-field-matrix',
    'jpeg-multi-chunk-icc',
    'jpeg-invalid-unknown-values',
    'jpeg-adversarial-structures',
    'jpeg-malformed-exif-family',
    'jpeg-malformed-optional-families',
  ]);
});

test('rejects a record missing a required field without throwing', () => {
  const ledger: FixtureLedger = structuredClone(ledgerData);
  Reflect.deleteProperty(ledger.fixtures[0]!, 'sha256');
  const errors = verifyFixtureLedger(ledger, FIXTURE_GENERATORS, FIXTURE_FILES);
  expect(errors.join('\n')).toContain('missing or empty sha256');

  const withoutSynthetic: FixtureLedger = structuredClone(ledgerData);
  Reflect.deleteProperty(withoutSynthetic.fixtures[0]!, 'synthetic');
  const syntheticErrors = verifyFixtureLedger(
    withoutSynthetic,
    FIXTURE_GENERATORS,
    FIXTURE_FILES
  );
  expect(syntheticErrors.join('\n')).toContain('non-boolean synthetic flag');

  const emptyFacts: FixtureLedger = structuredClone(ledgerData);
  emptyFacts.fixtures[0]!.exercises = [];
  const factErrors = verifyFixtureLedger(
    emptyFacts,
    FIXTURE_GENERATORS,
    FIXTURE_FILES
  );
  expect(factErrors.join('\n')).toContain('no non-empty exercise notes');
});

test('rejects a generator whose bytes differ from the recorded hash', () => {
  const changedGenerators = {
    ...FIXTURE_GENERATORS,
    jpegSliceBasic: () => new Uint8Array([0]),
  };
  const errors = verifyFixtureLedger(
    ledgerData,
    changedGenerators,
    FIXTURE_FILES
  );
  expect(errors.join('\n')).toContain('SHA-256 mismatch');
});

test('rejects a committed fixture whose bytes differ from the recorded hash', () => {
  const changedFiles = {
    ...FIXTURE_FILES,
    'files/jpeg-baseline-plain.jpg': new Uint8Array([0]),
  };
  const errors = verifyFixtureLedger(
    ledgerData,
    FIXTURE_GENERATORS,
    changedFiles
  );
  expect(errors.join('\n')).toContain(
    'Fixture jpeg-baseline-plain SHA-256 mismatch'
  );
});

test('rejects records with a missing or ambiguous fixture source', () => {
  const withoutGenerator: FixtureLedger = structuredClone(ledgerData);
  Reflect.deleteProperty(withoutGenerator.fixtures[0]!, 'generator');
  expect(
    verifyFixtureLedger(
      withoutGenerator,
      FIXTURE_GENERATORS,
      FIXTURE_FILES
    ).join('\n')
  ).toContain('neither a generator nor a fixture path');

  const bothSources: FixtureLedger = structuredClone(ledgerData);
  bothSources.fixtures[0]!.path = 'files/jpeg-baseline-plain.jpg';
  expect(
    verifyFixtureLedger(bothSources, FIXTURE_GENERATORS, FIXTURE_FILES).join(
      '\n'
    )
  ).toContain('both a generator and a fixture path');

  const missingFile: FixtureLedger = structuredClone(ledgerData);
  missingFile.fixtures[2]!.path = 'files/missing.jpg';
  expect(
    verifyFixtureLedger(missingFile, FIXTURE_GENERATORS, FIXTURE_FILES).join(
      '\n'
    )
  ).toContain('missing fixture file');

  const unsafePath: FixtureLedger = structuredClone(ledgerData);
  unsafePath.fixtures[2]!.path = '../outside.jpg';
  expect(
    verifyFixtureLedger(unsafePath, FIXTURE_GENERATORS, FIXTURE_FILES).join(
      '\n'
    )
  ).toContain('unsafe fixture path');
});
