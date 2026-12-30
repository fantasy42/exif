import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {expect, test} from 'vite-plus/test';

import {isOraclePackageName, scanBundleText} from '../src/bundle-cli.ts';
import {LIBRARY_DIRECTORY} from '../src/fixtures.ts';
import {isJsonObject, parseJson} from '../src/json.ts';

const packageJson = parseJson(
  readFileSync(join(LIBRARY_DIRECTORY, 'package.json'), 'utf8')
);

test('library package declares no oracle dependencies', () => {
  if (!isJsonObject(packageJson)) {
    throw new Error('Library package.json is not a JSON object.');
  }
  for (const section of [
    'dependencies',
    'optionalDependencies',
    'peerDependencies',
    'devDependencies',
  ] as const) {
    const entries = packageJson[section];
    if (!isJsonObject(entries)) {
      continue;
    }
    for (const name of Object.keys(entries)) {
      expect(isOraclePackageName(name), `${section}:${name}`).toBe(false);
    }
  }
  const dependencies = packageJson.dependencies;
  if (isJsonObject(dependencies)) {
    for (const name of Object.keys(dependencies)) {
      expect(['fflate', 'cborg']).toContain(name);
    }
  }
});

test('bundle policy rejects Node built-ins, network APIs and unapproved imports', () => {
  expect(scanBundleText("import {readFileSync} from 'node:fs';")).toContain(
    'imports Node built-in "node:fs"'
  );
  expect(scanBundleText("const fs = require('fs');")).toContain(
    'imports Node built-in "fs"'
  );
  expect(
    scanBundleText("const response = await fetch('https://example.test');")
  ).toContain('uses fetch()');
  expect(scanBundleText('const value = window.document;')).toContain(
    'uses DOM or storage globals'
  );
  expect(scanBundleText("import cborg from 'cborg';")).toContain(
    'imports cborg instead of bundling it into the artifacts'
  );
  expect(scanBundleText("import sharp from 'sharp';")).toContain(
    'imports oracle package "sharp"'
  );
  expect(scanBundleText("import x from 'unknown-package';")).toContain(
    'imports unapproved bare module "unknown-package"'
  );
});

test('bundle policy allows approved imports and ignores string literals', () => {
  expect(scanBundleText("import {unzlibSync} from 'fflate/browser';")).toEqual(
    []
  );
  expect(scanBundleText("const title = 'document.title';")).toEqual([]);
  expect(scanBundleText("const url = 'https://example.test';")).toEqual([]);
  expect(
    scanBundleText('// src/codecs/xml/document.ts\nconst value = 1;')
  ).toEqual([]);
});
