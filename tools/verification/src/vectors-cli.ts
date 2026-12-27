import type {
  PublicApi,
  VectorEntries,
  VectorOutcome,
} from './shared/vectors.ts';

import {deepStrictEqual} from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

import {chromium, firefox, webkit} from 'playwright';

import {LIBRARY_DIRECTORY, REPOSITORY_ROOT, loadFixtures} from './fixtures.ts';
import {errorMessage, isJsonObject, isJsonValue, parseJson} from './json.ts';
import {VECTORS, VECTOR_FIXTURE_IDS, runVectors} from './shared/vectors.ts';

const HERE = import.meta.dirname;
const SHARED_VECTORS = join(HERE, 'shared', 'vectors.ts');
const DIST_DIRECTORY = join(LIBRARY_DIRECTORY, 'dist');

type BrowserName = 'chromium' | 'firefox' | 'webkit' | 'chrome' | 'msedge';

const ALL_BROWSERS: Array<BrowserName> = [
  'chromium',
  'firefox',
  'webkit',
  'chrome',
  'msedge',
];

function parseArguments(): {
  browsers: Array<BrowserName>;
  nodeBinaries: Array<string>;
} {
  let browsers: Array<BrowserName> = [...ALL_BROWSERS];
  const nodeBinaries: Array<string> = [];
  for (const argument of process.argv.slice(2)) {
    if (argument.startsWith('--browsers=')) {
      browsers = argument
        .slice('--browsers='.length)
        .split(',')
        .filter((name): name is BrowserName =>
          (ALL_BROWSERS as Array<string>).includes(name)
        );
    } else if (argument.startsWith('--node-bin=')) {
      nodeBinaries.push(argument.slice('--node-bin='.length));
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return {browsers, nodeBinaries};
}

function toHex(bytes: Uint8Array): string {
  let output = '';
  for (const byte of bytes) {
    output += byte.toString(16).padStart(2, '0');
  }
  return output;
}

function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) {
    throw new Error('Fixture hex has an odd length.');
  }
  const output = new Uint8Array(hex.length / 2);
  for (let index = 0; index < output.length; index += 1) {
    output[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return output;
}

function loadFixtureHex(): {[key: string]: string} {
  const loaded = loadFixtures();
  if (loaded.errors.length > 0) {
    throw new Error(`Fixture ledger errors:\n${loaded.errors.join('\n')}`);
  }
  const fixtures: {[key: string]: string} = {};
  for (const id of VECTOR_FIXTURE_IDS) {
    const fixture = loaded.fixtures.find((item) => item.record.id === id);
    if (!fixture) {
      throw new Error(`Vector fixture ${id} is missing from the ledger.`);
    }
    fixtures[id] = toHex(fixture.bytes);
  }
  return fixtures;
}

function verifyOutcomes(
  outcomes: Array<VectorOutcome>,
  label: string
): {[key: string]: VectorOutcome} {
  const byId = new Map(outcomes.map((outcome) => [outcome.id, outcome]));
  for (const vector of VECTORS) {
    const outcome = byId.get(vector.id);
    if (!outcome) {
      throw new Error(`${label} did not run vector ${vector.id}.`);
    }
    try {
      deepStrictEqual(outcome.result, vector.expected);
    } catch (error) {
      throw new Error(
        `${label} vector ${vector.id} failed:\n${errorMessage(error)}\nresult: ${JSON.stringify(outcome.result)}\nexpected: ${JSON.stringify(vector.expected)}`,
        {cause: error}
      );
    }
  }
  if (byId.size !== VECTORS.length) {
    throw new Error(
      `${label} ran ${byId.size} vectors; expected ${VECTORS.length}.`
    );
  }
  return Object.fromEntries(byId);
}

function isPublicApi(value: unknown): value is PublicApi {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  return (
    'applyPlan' in value &&
    typeof value.applyPlan === 'function' &&
    'inspect' in value &&
    typeof value.inspect === 'function' &&
    'planClean' in value &&
    typeof value.planClean === 'function' &&
    'planEdit' in value &&
    typeof value.planEdit === 'function'
  );
}

function builtFileUrl(name: string): string {
  const file = join(DIST_DIRECTORY, name);
  if (!existsSync(file)) {
    throw new Error(
      `Built artifact ${file} is missing; run "vp run -r build" first.`
    );
  }
  return pathToFileURL(file).href;
}

async function importPublicApi(name: string): Promise<PublicApi> {
  const loaded: unknown = await import(builtFileUrl(name));
  if (!isPublicApi(loaded)) {
    throw new Error(`Built entry ${name} does not expose the public API.`);
  }
  return loaded;
}

async function loadBuiltEntries(): Promise<VectorEntries> {
  return {
    root: await importPublicApi('index.js'),
    images: await importPublicApi('images.js'),
    documents: await importPublicApi('documents.js'),
  };
}

function browserPageHtml(fixtureHex: {[key: string]: string}): string {
  const script = [
    "import * as root from '/dist/index.js';",
    "import * as images from '/dist/images.js';",
    "import * as documents from '/dist/documents.js';",
    "import {runVectors} from '/harness/vectors.js';",
    'try {',
    '  const fixtures = {};',
    '  for (const [id, hex] of Object.entries(window.__FIXTURES)) {',
    '    const bytes = new Uint8Array(hex.length / 2);',
    '    for (let index = 0; index < bytes.length; index += 1) {',
    '      bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);',
    '    }',
    '    fixtures[id] = bytes;',
    '  }',
    '  const result = await runVectors({root, images, documents}, fixtures);',
    '  window.__RESULT = {ok: true, result};',
    '} catch (error) {',
    '  window.__RESULT = {ok: false, error: String((error && error.stack) || error)};',
    '}',
  ].join('\n');
  return [
    '<!doctype html>',
    '<meta charset="utf-8">',
    `<script>window.__FIXTURES = ${JSON.stringify(fixtureHex)};</script>`,
    `<script type="module">\n${script}\n</script>`,
  ].join('\n');
}

function isVectorOutcomeArray(value: unknown): value is Array<VectorOutcome> {
  if (!Array.isArray(value)) {
    return false;
  }
  return value.every((item: unknown) => {
    if (!isJsonObject(item)) {
      return false;
    }
    return (
      typeof item.id === 'string' &&
      item.result !== undefined &&
      isJsonValue(item.result)
    );
  });
}

function parseBrowserResult(
  value: unknown
): {ok: true; result: Array<VectorOutcome>} | {ok: false; error: string} {
  if (!isJsonObject(value)) {
    throw new Error('Browser returned a non-object result.');
  }
  if (value.ok === true) {
    if (!isVectorOutcomeArray(value.result)) {
      throw new Error('Browser returned malformed vector outcomes.');
    }
    return {ok: true, result: value.result};
  }
  if (value.ok === false && typeof value.error === 'string') {
    return {ok: false, error: value.error};
  }
  throw new Error('Browser returned an unknown result shape.');
}

async function launchBrowser(name: BrowserName) {
  if (name === 'firefox') {
    return firefox.launch();
  }
  if (name === 'webkit') {
    return webkit.launch();
  }
  if (name === 'chrome' || name === 'msedge') {
    return chromium.launch({channel: name});
  }
  return chromium.launch();
}

async function runInBrowser(
  name: BrowserName,
  fixtureHex: {[key: string]: string},
  sharedJavaScript: string,
  nodeOutcomes: {[key: string]: VectorOutcome}
): Promise<{name: string; version: string}> {
  const browser = await launchBrowser(name);
  try {
    const page = await browser.newPage();
    const pageErrors: Array<string> = [];
    page.on('pageerror', (error) => pageErrors.push(String(error)));
    const html = browserPageHtml(fixtureHex);
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== 'http://verification.test') {
        await route.abort();
        return;
      }
      if (url.pathname === '/') {
        await route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: html,
        });
        return;
      }
      if (url.pathname === '/harness/vectors.js') {
        await route.fulfill({
          status: 200,
          contentType: 'text/javascript',
          body: sharedJavaScript,
        });
        return;
      }
      if (url.pathname.startsWith('/dist/')) {
        const requested = decodeURIComponent(
          url.pathname.slice('/dist/'.length)
        );
        if (
          requested.length === 0 ||
          requested.includes('/') ||
          requested.includes('\\') ||
          requested.includes('..')
        ) {
          await route.fulfill({status: 404, body: ''});
          return;
        }
        const file = join(DIST_DIRECTORY, requested);
        if (!existsSync(file)) {
          await route.fulfill({status: 404, body: ''});
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: requested.endsWith('.js')
            ? 'text/javascript'
            : 'application/octet-stream',
          body: readFileSync(file),
        });
        return;
      }
      await route.fulfill({status: 404, body: ''});
    });
    await page.goto('http://verification.test/', {waitUntil: 'load'});
    await page.waitForFunction('globalThis.__RESULT !== undefined', undefined, {
      timeout: 60_000,
    });
    const rawResult: unknown = await page.evaluate('globalThis.__RESULT');
    const result = parseBrowserResult(rawResult);
    if (!result.ok) {
      throw new Error(`Browser ${name} failed: ${result.error}`);
    }
    if (pageErrors.length > 0) {
      throw new Error(`Browser ${name} reported: ${pageErrors.join('; ')}`);
    }
    const browserOutcomes = verifyOutcomes(result.result, `Browser ${name}`);
    for (const vector of VECTORS) {
      deepStrictEqual(
        browserOutcomes[vector.id]!.result,
        nodeOutcomes[vector.id]!.result
      );
    }
    return {name, version: browser.version()};
  } finally {
    await browser.close();
  }
}

function runInNodeRuntime(
  nodeBinary: string,
  fixtureHex: {[key: string]: string},
  sharedJavaScript: string,
  index: number
): Array<VectorOutcome> {
  const tempDirectory = join(
    REPOSITORY_ROOT,
    '.temp',
    `vectors-node-${String(index)}`
  );
  mkdirSync(tempDirectory, {recursive: true});
  writeFileSync(join(tempDirectory, 'vectors.mjs'), sharedJavaScript);
  const fixturePath = join(tempDirectory, 'fixtures.json');
  writeFileSync(fixturePath, JSON.stringify(fixtureHex));
  const paths = ['index.js', 'images.js', 'documents.js'].map(
    (name) => pathToFileURL(join(DIST_DIRECTORY, name)).href
  );
  const runner = [
    "import {readFileSync} from 'node:fs';",
    "import {runVectors} from './vectors.mjs';",
    'const fixtureHex = JSON.parse(readFileSync(process.argv[2], "utf8"));',
    'const decode = (hex) => {',
    '  const bytes = new Uint8Array(hex.length / 2);',
    '  for (let index = 0; index < bytes.length; index += 1) {',
    '    bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);',
    '  }',
    '  return bytes;',
    '};',
    'const fixtures = {};',
    'for (const [id, hex] of Object.entries(fixtureHex)) fixtures[id] = decode(hex);',
    'const root = await import(process.argv[3]);',
    'const images = await import(process.argv[4]);',
    'const documents = await import(process.argv[5]);',
    'const outcomes = await runVectors({root, images, documents}, fixtures);',
    'process.stdout.write(JSON.stringify(outcomes));',
  ].join('\n');
  const runnerPath = join(tempDirectory, 'runner.mjs');
  writeFileSync(runnerPath, runner);
  const result = spawnSync(
    nodeBinary,
    [runnerPath, fixturePath, paths[0]!, paths[1]!, paths[2]!],
    {encoding: 'utf8', maxBuffer: 32 * 1024 * 1024}
  );
  if (result.status !== 0) {
    throw new Error(
      `Node runtime ${nodeBinary} failed (${String(result.status)}):\n${result.stdout}\n${result.stderr}`
    );
  }
  const parsed = parseJson(result.stdout);
  if (!isVectorOutcomeArray(parsed)) {
    throw new Error(
      `Node runtime ${nodeBinary} returned malformed vector outcomes.`
    );
  }
  return parsed;
}

async function main(): Promise<void> {
  const {browsers, nodeBinaries} = parseArguments();
  const fixtureHex = loadFixtureHex();
  const fixtures: Record<string, Uint8Array> = {};
  for (const [id, hex] of Object.entries(fixtureHex)) {
    fixtures[id] = fromHex(hex);
  }
  const entries = await loadBuiltEntries();
  const nodeOutcomesList = await runVectors(entries, fixtures);
  const nodeOutcomes = verifyOutcomes(nodeOutcomesList, 'Node');
  const sharedJavaScript = stripTypeScriptTypes(
    readFileSync(SHARED_VECTORS, 'utf8'),
    {mode: 'strip'}
  );

  const browserResults: Array<{name: string; version: string}> = [];
  for (const name of browsers) {
    browserResults.push(
      await runInBrowser(name, fixtureHex, sharedJavaScript, nodeOutcomes)
    );
  }

  const nodeRuntimeResults: Array<{version: string; binary: string}> = [];
  for (let index = 0; index < nodeBinaries.length; index += 1) {
    const binary = nodeBinaries[index]!;
    const versionResult = spawnSync(binary, ['--version'], {
      encoding: 'utf8',
    });
    if (versionResult.status !== 0) {
      throw new Error(`Node binary ${binary} failed: ${versionResult.stderr}`);
    }
    const outcomes = runInNodeRuntime(
      binary,
      fixtureHex,
      sharedJavaScript,
      index
    );
    const runtimeOutcomes = verifyOutcomes(
      outcomes,
      `Node ${versionResult.stdout.trim()}`
    );
    for (const vector of VECTORS) {
      deepStrictEqual(
        runtimeOutcomes[vector.id]!.result,
        nodeOutcomes[vector.id]!.result
      );
    }
    nodeRuntimeResults.push({
      version: versionResult.stdout.trim(),
      binary,
    });
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        runtime: {node: process.version},
        vectors: VECTORS.map((vector) => ({
          id: vector.id,
          description: vector.description,
        })),
        fixtures: VECTOR_FIXTURE_IDS,
        browsers: browserResults,
        nodeRuntimes: nodeRuntimeResults,
      },
      null,
      2
    )}\n`
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`${errorMessage(error)}\n`);
  process.exitCode = 1;
});
