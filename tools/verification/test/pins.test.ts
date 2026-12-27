import {readFileSync} from 'node:fs';
import {join} from 'node:path';

import {expect, test} from 'vite-plus/test';

import {REPOSITORY_ROOT} from '../src/fixtures.ts';
import {isJsonObject, parseJson} from '../src/json.ts';
import {PINNED_RUNTIMES, PINNED_TOOLS} from '../src/pins.ts';

test('CI pins every supported Node and browser version', () => {
  const workflow = readFileSync(
    join(REPOSITORY_ROOT, '.github', 'workflows', 'ci.yml'),
    'utf8'
  );
  for (const version of PINNED_RUNTIMES.node) {
    expect(workflow, version).toContain(version);
  }
  for (const [browser, versions] of Object.entries(PINNED_RUNTIMES.browsers)) {
    for (const version of versions) {
      expect(workflow, `${browser} ${version}`).toContain(version);
    }
  }
  expect(workflow).toContain(PINNED_RUNTIMES.geckodriver);
  const verificationPackage = parseJson(
    readFileSync(
      join(REPOSITORY_ROOT, 'tools', 'verification', 'package.json'),
      'utf8'
    )
  );
  if (
    !isJsonObject(verificationPackage) ||
    !isJsonObject(verificationPackage.devDependencies)
  ) {
    throw new Error('Verification package.json has no devDependencies.');
  }
  const devDependencies = verificationPackage.devDependencies;
  expect(devDependencies.playwright).toBe(PINNED_TOOLS.playwright);
  const previous = devDependencies['playwright-previous'];
  expect(typeof previous === 'string' ? previous : '').toContain(
    PINNED_RUNTIMES.playwrightPrevious
  );
});
