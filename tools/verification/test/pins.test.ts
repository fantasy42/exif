import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

import {expect, test} from 'vite-plus/test';

import {REPOSITORY_ROOT} from '../src/fixtures.ts';
import {isJsonObject, parseJson} from '../src/json.ts';
import {PINNED_RUNTIMES, PINNED_TOOLS} from '../src/pins.ts';

const VP_CLI = join(REPOSITORY_ROOT, 'node_modules', 'vite-plus', 'bin', 'vp');

function readWorkflow(): string {
  return readFileSync(
    join(REPOSITORY_ROOT, '.github', 'workflows', 'ci.yml'),
    'utf8'
  );
}

function workflowJob(workflow: string, jobName: string): string {
  const match = new RegExp(
    `\\n  ${jobName}:\\n([\\s\\S]*?)(?=\\n  [A-Za-z0-9_-]+:|$)`
  ).exec(workflow);
  if (match === null) {
    throw new Error(`Workflow job ${jobName} is missing.`);
  }
  return match[0];
}

function workflowStep(jobText: string, stepName: string): string {
  const marker = `- name: ${stepName}`;
  const start = jobText.indexOf(marker);
  if (start === -1) {
    throw new Error(`Workflow step ${stepName} is missing.`);
  }
  const nextStep = jobText.indexOf('\n      - ', start + marker.length);
  return nextStep === -1
    ? jobText.slice(start)
    : jobText.slice(start, nextStep);
}

test('CI pins every supported Node and browser version', () => {
  const workflow = readWorkflow();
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

test('CI provides the pinned OpenSSL to the ready and reader checks', () => {
  const workflow = readWorkflow();
  const readyJob = workflow.slice(
    workflow.indexOf('\n  ready:'),
    workflow.indexOf('\n  vectors-node:')
  );
  const version = PINNED_TOOLS.openssl.replace(/^OpenSSL /, '');
  expect(readyJob).toContain(`openssl-${version}.tar.gz`);
  expect(readyJob).toContain('OPENSSL_PATH=');
  expect(readyJob.indexOf('OPENSSL_PATH=')).toBeLessThan(
    readyJob.indexOf('run: pnpm run ready')
  );
});

test('CI installs the pinned Edge build with downgrades allowed', () => {
  const workflow = readWorkflow();
  const browsersJob = workflowJob(workflow, 'vectors-browsers');
  const edgeStep = workflowStep(
    browsersJob,
    'Install Edge ${{ matrix.version }}'
  );
  expect(edgeStep).toContain("if: matrix.kind == 'msedge'");
  expect(edgeStep).toContain(
    'microsoft-edge-stable_${{ matrix.version }}-1_amd64.deb'
  );
  const installLines = edgeStep
    .split('\n')
    .filter((line) => /apt-get (?:-f )?install/.test(line));
  expect(installLines.length).toBeGreaterThan(0);
  for (const line of installLines) {
    expect(line, line).toContain('--allow-downgrades');
  }
});

test('vp run passes the CI environment to the verification test script', () => {
  const marker = `environment-probe-${String(process.pid)}-${String(Date.now())}`;
  const result = spawnSync(
    process.execPath,
    [VP_CLI, 'run', '-r', 'environment-probe', marker],
    {
      cwd: REPOSITORY_ROOT,
      encoding: 'utf8',
      env: {...process.env, OPENSSL_PATH: marker},
      maxBuffer: 16 * 1024 * 1024,
    }
  );
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
});
