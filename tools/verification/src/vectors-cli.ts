import type {JsonValue} from './json.ts';
import type {
  PublicApi,
  VectorEntries,
  VectorOutcome,
} from './shared/vectors.ts';

import {deepStrictEqual} from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {createServer} from 'node:http';
import {createServer as createNetServer} from 'node:net';
import {stripTypeScriptTypes} from 'node:module';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

import {chromium, firefox, webkit} from 'playwright';
import {webkit as webkitPrevious} from 'playwright-previous';

import {LIBRARY_DIRECTORY, REPOSITORY_ROOT, loadFixtures} from './fixtures.ts';
import {errorMessage, isJsonObject, isJsonValue, parseJson} from './json.ts';
import {PINNED_RUNTIMES} from './pins.ts';
import {decodeWithSharp} from './readers.ts';
import {
  OUTPUT_CASES,
  OUTPUT_FIXTURE_IDS,
  PIXEL_FIXTURE_IDS,
  VECTORS,
  VECTOR_FIXTURE_IDS,
  runOutputCases,
  runVectors,
} from './shared/vectors.ts';

const HERE = import.meta.dirname;
const SHARED_VECTORS = join(HERE, 'shared', 'vectors.ts');
const DIST_DIRECTORY = join(LIBRARY_DIRECTORY, 'dist');

type BrowserName = 'chrome' | 'msedge' | 'firefox' | 'webkit';

const ALL_BROWSERS: Array<BrowserName> = [
  'chrome',
  'msedge',
  'firefox',
  'webkit',
];

interface CanvasDecode {
  width: number;
  height: number;
  pixelSha256: string;
}

interface BrowserResult {
  name: BrowserName;
  version: string;
  canvas: {[key: string]: CanvasDecode};
  outputs: {[key: string]: OutputDecode};
}

interface OutputDecode {
  sha256: string;
  pixels: CanvasDecode;
}

interface RouteFulfill {
  status: number;
  contentType?: string;
  body: string | Buffer;
}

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

function loadFixtureData(): {
  fixtureHex: {[key: string]: string};
  fixturePaths: {[key: string]: string};
} {
  const loaded = loadFixtures();
  if (loaded.errors.length > 0) {
    throw new Error(`Fixture ledger errors:\n${loaded.errors.join('\n')}`);
  }
  const fixtureHex: {[key: string]: string} = {};
  const fixturePaths: {[key: string]: string} = {};
  const ids = new Set<string>([
    ...VECTOR_FIXTURE_IDS,
    ...PIXEL_FIXTURE_IDS,
    ...OUTPUT_FIXTURE_IDS,
  ]);
  for (const id of ids) {
    const fixture = loaded.fixtures.find((item) => item.record.id === id);
    if (!fixture) {
      throw new Error(`Vector fixture ${id} is missing from the ledger.`);
    }
    fixtureHex[id] = toHex(fixture.bytes);
    if (fixture.filePath !== undefined) {
      fixturePaths[id] = fixture.filePath;
    }
  }
  return {fixtureHex, fixturePaths};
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
    "import {runOutputCases, runVectors} from '/harness/vectors.js';",
    'async function decodePixels(bytes) {',
    "  const blob = new Blob([bytes], {type: 'image/jpeg'});",
    "  const bitmap = await createImageBitmap(blob, {imageOrientation: 'none'});",
    "  const canvas = document.createElement('canvas');",
    '  canvas.width = bitmap.width;',
    '  canvas.height = bitmap.height;',
    "  const context = canvas.getContext('2d');",
    "  if (!context) throw new Error('No 2D canvas context.');",
    '  context.drawImage(bitmap, 0, 0);',
    '  const image = context.getImageData(0, 0, bitmap.width, bitmap.height);',
    '  const rgb = new Uint8Array(bitmap.width * bitmap.height * 3);',
    '  for (let index = 0, output = 0; index < image.data.length; index += 4) {',
    '    rgb[output++] = image.data[index];',
    '    rgb[output++] = image.data[index + 1];',
    '    rgb[output++] = image.data[index + 2];',
    '  }',
    "  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', rgb));",
    "  let hex = '';",
    '  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");',
    '  return {width: bitmap.width, height: bitmap.height, pixelSha256: hex};',
    '}',
    'async function sha256Hex(bytes) {',
    "  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));",
    "  let hex = '';",
    '  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");',
    '  return hex;',
    '}',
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
    '  const canvas = {};',
    '  for (const id of window.__PIXEL_FIXTURE_IDS) {',
    '    canvas[id] = await decodePixels(fixtures[id]);',
    '  }',
    '  const outputRuns = await runOutputCases({root, images, documents}, fixtures);',
    '  const outputs = {};',
    '  for (const item of outputRuns) {',
    '    outputs[item.id] = {',
    '      sha256: await sha256Hex(item.output),',
    '      pixels: await decodePixels(item.output),',
    '    };',
    '  }',
    '  window.__RESULT = {ok: true, result, canvas, outputs};',
    '} catch (error) {',
    '  window.__RESULT = {ok: false, error: String((error && error.stack) || error)};',
    '}',
  ].join('\n');
  return [
    '<!doctype html>',
    '<meta charset="utf-8">',
    `<script>window.__FIXTURES = ${JSON.stringify(fixtureHex)}; window.__PIXEL_FIXTURE_IDS = ${JSON.stringify(PIXEL_FIXTURE_IDS)};</script>`,
    `<script type="module">\n${script}\n</script>`,
  ].join('\n');
}

function resolvePlaywrightRoute(
  url: URL,
  html: string,
  sharedJavaScript: string
): RouteFulfill | null {
  if (url.origin !== 'http://localhost') {
    return null;
  }
  if (url.pathname === '/') {
    return {status: 200, contentType: 'text/html', body: html};
  }
  if (url.pathname === '/harness/vectors.js') {
    return {
      status: 200,
      contentType: 'text/javascript',
      body: sharedJavaScript,
    };
  }
  if (url.pathname.startsWith('/dist/')) {
    const requested = decodeURIComponent(url.pathname.slice('/dist/'.length));
    if (
      requested.length === 0 ||
      requested.includes('/') ||
      requested.includes('\\') ||
      requested.includes('..')
    ) {
      return {status: 404, body: ''};
    }
    const file = join(DIST_DIRECTORY, requested);
    if (!existsSync(file)) {
      return {status: 404, body: ''};
    }
    return {
      status: 200,
      contentType: requested.endsWith('.js')
        ? 'text/javascript'
        : 'application/octet-stream',
      body: readFileSync(file),
    };
  }
  return {status: 404, body: ''};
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

function isCanvasDecode(value: unknown): value is CanvasDecode {
  return (
    isJsonObject(value) &&
    typeof value.width === 'number' &&
    typeof value.height === 'number' &&
    typeof value.pixelSha256 === 'string'
  );
}

function isOutputDecode(value: unknown): value is OutputDecode {
  return (
    isJsonObject(value) &&
    typeof value.sha256 === 'string' &&
    isCanvasDecode(value.pixels)
  );
}

function parseBrowserResult(value: unknown):
  | {
      ok: true;
      result: Array<VectorOutcome>;
      canvas: {[key: string]: CanvasDecode};
      outputs: {[key: string]: OutputDecode};
    }
  | {ok: false; error: string} {
  if (!isJsonObject(value)) {
    throw new Error('Browser returned a non-object result.');
  }
  if (value.ok === true) {
    if (!isVectorOutcomeArray(value.result)) {
      throw new Error('Browser returned malformed vector outcomes.');
    }
    if (!isJsonObject(value.canvas)) {
      throw new Error('Browser returned no canvas decode results.');
    }
    const canvas: {[key: string]: CanvasDecode} = {};
    for (const [id, item] of Object.entries(value.canvas)) {
      if (!isCanvasDecode(item)) {
        throw new Error(
          `Browser returned a malformed canvas result for ${id}.`
        );
      }
      canvas[id] = item;
    }
    if (!isJsonObject(value.outputs)) {
      throw new Error('Browser returned no output decode results.');
    }
    const outputs: {[key: string]: OutputDecode} = {};
    for (const [id, item] of Object.entries(value.outputs)) {
      if (!isOutputDecode(item)) {
        throw new Error(
          `Browser returned a malformed output result for ${id}.`
        );
      }
      outputs[id] = item;
    }
    return {ok: true, result: value.result, canvas, outputs};
  }
  if (value.ok === false && typeof value.error === 'string') {
    return {ok: false, error: value.error};
  }
  throw new Error('Browser returned an unknown result shape.');
}

function verifyBrowserPin(name: BrowserName, version: string): void {
  const pinned = PINNED_RUNTIMES.browsers[name] as ReadonlyArray<string>;
  if (!pinned.includes(version)) {
    throw new Error(
      `Browser ${name} version ${version} is not pinned; expected ${pinned.join(' or ')}.`
    );
  }
}

function verifyNodePin(version: string): void {
  const normalized = version.replace(/^v/, '');
  if (!(PINNED_RUNTIMES.node as ReadonlyArray<string>).includes(normalized)) {
    throw new Error(
      `Node ${version} is not pinned; expected ${PINNED_RUNTIMES.node.join(' or ')}.`
    );
  }
}

function verifyCanvas(
  label: string,
  canvas: {[key: string]: CanvasDecode},
  nodePixels: {[key: string]: CanvasDecode}
): {[key: string]: CanvasDecode} {
  const verified: {[key: string]: CanvasDecode} = {};
  for (const id of PIXEL_FIXTURE_IDS) {
    const expected = nodePixels[id];
    if (!expected) {
      throw new Error(`No Node pixel oracle was computed for ${id}.`);
    }
    const actual = canvas[id];
    if (!actual) {
      throw new Error(`${label} did not decode pixels for ${id}.`);
    }
    if (
      actual.width !== expected.width ||
      actual.height !== expected.height ||
      actual.pixelSha256 !== expected.pixelSha256
    ) {
      throw new Error(
        `${label} canvas pixels for ${id} differ from the sharp oracle.`
      );
    }
    verified[id] = actual;
  }
  return verified;
}

function verifyOutputs(
  label: string,
  outputs: {[key: string]: OutputDecode},
  nodeOutputs: {[key: string]: OutputDecode}
): {[key: string]: OutputDecode} {
  const verified: {[key: string]: OutputDecode} = {};
  for (const outputCase of OUTPUT_CASES) {
    const expected = nodeOutputs[outputCase.id];
    if (!expected) {
      throw new Error(
        `No Node output oracle was computed for ${outputCase.id}.`
      );
    }
    const actual = outputs[outputCase.id];
    if (!actual) {
      throw new Error(`${label} did not decode output ${outputCase.id}.`);
    }
    if (actual.sha256 !== expected.sha256) {
      throw new Error(
        `${label} output ${outputCase.id} bytes differ from the Node output.`
      );
    }
    if (
      actual.pixels.width !== expected.pixels.width ||
      actual.pixels.height !== expected.pixels.height ||
      actual.pixels.pixelSha256 !== expected.pixels.pixelSha256
    ) {
      throw new Error(
        `${label} canvas pixels for output ${outputCase.id} differ from the sharp oracle.`
      );
    }
    verified[outputCase.id] = actual;
  }
  return verified;
}

async function launchPlaywrightBrowser(name: BrowserName) {
  if (name === 'chrome') {
    const executablePath = process.env.CHROME_BIN;
    return executablePath
      ? chromium.launch({executablePath})
      : chromium.launch({channel: 'chrome'});
  }
  if (name === 'msedge') {
    const executablePath = process.env.MSEDGE_BIN;
    return executablePath
      ? chromium.launch({executablePath})
      : chromium.launch({channel: 'msedge'});
  }
  if (name === 'webkit') {
    return webkit.launch();
  }
  return firefox.launch();
}

function verifyBrowserPageResult(
  label: string,
  rawResult: unknown,
  nodeOutcomes: {[key: string]: VectorOutcome},
  nodePixels: {[key: string]: CanvasDecode},
  nodeOutputs: {[key: string]: OutputDecode}
): {
  canvas: {[key: string]: CanvasDecode};
  outputs: {[key: string]: OutputDecode};
} {
  const result = parseBrowserResult(rawResult);
  if (!result.ok) {
    throw new Error(`Browser ${label} failed: ${result.error}`);
  }
  const browserOutcomes = verifyOutcomes(result.result, `Browser ${label}`);
  for (const vector of VECTORS) {
    deepStrictEqual(
      browserOutcomes[vector.id]!.result,
      nodeOutcomes[vector.id]!.result
    );
  }
  return {
    canvas: verifyCanvas(`Browser ${label}`, result.canvas, nodePixels),
    outputs: verifyOutputs(`Browser ${label}`, result.outputs, nodeOutputs),
  };
}

async function runInBrowser(
  name: BrowserName,
  fixtureHex: {[key: string]: string},
  sharedJavaScript: string,
  nodeOutcomes: {[key: string]: VectorOutcome},
  nodePixels: {[key: string]: CanvasDecode},
  nodeOutputs: {[key: string]: OutputDecode}
): Promise<BrowserResult> {
  if (name === 'firefox' && process.env.FIREFOX_BIN !== undefined) {
    return runInFirefoxWebDriver(
      fixtureHex,
      sharedJavaScript,
      nodeOutcomes,
      nodePixels,
      nodeOutputs
    );
  }
  if (name === 'webkit' && process.env.WEBKIT_PREVIOUS === '1') {
    return runInPreviousWebKit(
      fixtureHex,
      sharedJavaScript,
      nodeOutcomes,
      nodePixels,
      nodeOutputs
    );
  }
  const browser = await launchPlaywrightBrowser(name);
  try {
    const page = await browser.newPage();
    const pageErrors: Array<string> = [];
    page.on('pageerror', (error) => pageErrors.push(String(error)));
    const html = browserPageHtml(fixtureHex);
    await page.route('**/*', async (route) => {
      const fulfilled = resolvePlaywrightRoute(
        new URL(route.request().url()),
        html,
        sharedJavaScript
      );
      if (fulfilled === null) {
        await route.abort();
        return;
      }
      await route.fulfill(fulfilled);
    });
    await page.goto('http://localhost/', {waitUntil: 'load'});
    await page.waitForFunction('globalThis.__RESULT !== undefined', undefined, {
      timeout: 120_000,
    });
    const rawResult: unknown = await page.evaluate('globalThis.__RESULT');
    if (pageErrors.length > 0) {
      throw new Error(`Browser ${name} reported: ${pageErrors.join('; ')}`);
    }
    const verified = verifyBrowserPageResult(
      name,
      rawResult,
      nodeOutcomes,
      nodePixels,
      nodeOutputs
    );
    const version = browser.version();
    verifyBrowserPin(name, version);
    return {name, version, canvas: verified.canvas, outputs: verified.outputs};
  } finally {
    await browser.close();
  }
}

async function runInPreviousWebKit(
  fixtureHex: {[key: string]: string},
  sharedJavaScript: string,
  nodeOutcomes: {[key: string]: VectorOutcome},
  nodePixels: {[key: string]: CanvasDecode},
  nodeOutputs: {[key: string]: OutputDecode}
): Promise<BrowserResult> {
  const browser = await webkitPrevious.launch();
  try {
    const page = await browser.newPage();
    const pageErrors: Array<string> = [];
    page.on('pageerror', (error) => pageErrors.push(String(error)));
    const html = browserPageHtml(fixtureHex);
    await page.route('**/*', async (route) => {
      const fulfilled = resolvePlaywrightRoute(
        new URL(route.request().url()),
        html,
        sharedJavaScript
      );
      if (fulfilled === null) {
        await route.abort();
        return;
      }
      await route.fulfill(fulfilled);
    });
    await page.goto('http://localhost/', {waitUntil: 'load'});
    await page.waitForFunction('globalThis.__RESULT !== undefined', undefined, {
      timeout: 120_000,
    });
    const rawResult: unknown = await page.evaluate('globalThis.__RESULT');
    if (pageErrors.length > 0) {
      throw new Error(`Browser webkit reported: ${pageErrors.join('; ')}`);
    }
    const verified = verifyBrowserPageResult(
      'webkit',
      rawResult,
      nodeOutcomes,
      nodePixels,
      nodeOutputs
    );
    const version = browser.version();
    verifyBrowserPin('webkit', version);
    return {
      name: 'webkit',
      version,
      canvas: verified.canvas,
      outputs: verified.outputs,
    };
  } finally {
    await browser.close();
  }
}

function startPageServer(
  fixtureHex: {[key: string]: string},
  sharedJavaScript: string
): Promise<{url: string; close: () => Promise<void>}> {
  const html = browserPageHtml(fixtureHex);
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/') {
      response.writeHead(200, {'content-type': 'text/html'});
      response.end(html);
      return;
    }
    if (url.pathname === '/harness/vectors.js') {
      response.writeHead(200, {'content-type': 'text/javascript'});
      response.end(sharedJavaScript);
      return;
    }
    if (url.pathname.startsWith('/dist/')) {
      const requested = decodeURIComponent(url.pathname.slice('/dist/'.length));
      if (
        requested.length === 0 ||
        requested.includes('/') ||
        requested.includes('\\') ||
        requested.includes('..')
      ) {
        response.writeHead(404);
        response.end();
        return;
      }
      const file = join(DIST_DIRECTORY, requested);
      if (!existsSync(file)) {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(200, {
        'content-type': requested.endsWith('.js')
          ? 'text/javascript'
          : 'application/octet-stream',
      });
      response.end(readFileSync(file));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Could not determine the page server port.'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${String(address.port)}/`,
        close: () =>
          new Promise<void>((closeResolve) => {
            server.close(() => closeResolve());
          }),
      });
    });
  });
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Could not determine a free port.'));
        return;
      }
      const port = address.port;
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(port);
      });
    });
  });
}

async function waitForDriver(baseUrl: string, deadline: number): Promise<void> {
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/status`);
      if (response.ok) {
        return;
      }
    } catch {
      // The driver is still starting.
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 100);
    });
  }
  throw new Error('geckodriver did not become ready.');
}

async function postJson(
  url: string,
  body: unknown
): Promise<{[key: string]: JsonValue}> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `WebDriver ${url} failed (${String(response.status)}): ${text}`
    );
  }
  const parsed = parseJson(text);
  if (!isJsonObject(parsed)) {
    throw new Error(`WebDriver ${url} returned a non-object response.`);
  }
  return parsed;
}

async function runInFirefoxWebDriver(
  fixtureHex: {[key: string]: string},
  sharedJavaScript: string,
  nodeOutcomes: {[key: string]: VectorOutcome},
  nodePixels: {[key: string]: CanvasDecode},
  nodeOutputs: {[key: string]: OutputDecode}
): Promise<BrowserResult> {
  const firefoxBinary = process.env.FIREFOX_BIN;
  if (firefoxBinary === undefined) {
    throw new Error('FIREFOX_BIN is required for the stock Firefox runner.');
  }
  const geckoDriver = process.env.GECKODRIVER_PATH ?? 'geckodriver';
  const versionResult = spawnSync(geckoDriver, ['--version'], {
    encoding: 'utf8',
  });
  if (versionResult.status !== 0) {
    throw new Error(
      `geckodriver --version failed: ${versionResult.stderr ?? ''}`
    );
  }
  const driverLine = versionResult.stdout.split(/\r?\n/)[0]?.trim() ?? '';
  if (!driverLine.startsWith(`geckodriver ${PINNED_RUNTIMES.geckodriver}`)) {
    throw new Error(
      `${driverLine || 'Unknown geckodriver version'} does not match pinned ${PINNED_RUNTIMES.geckodriver}.`
    );
  }
  const port = await findFreePort();
  const pageServer = await startPageServer(fixtureHex, sharedJavaScript);
  const driverLogs: Array<string> = [];
  const driverProcess = spawn(
    geckoDriver,
    ['--host', '127.0.0.1', '--port', String(port)],
    {stdio: ['ignore', 'ignore', 'pipe']}
  );
  driverProcess.stderr.on('data', (chunk) => {
    driverLogs.push(String(chunk));
  });
  const baseUrl = `http://127.0.0.1:${String(port)}`;
  let sessionId: string | undefined;
  try {
    await waitForDriver(baseUrl, Date.now() + 30_000);
    const session = await postJson(`${baseUrl}/session`, {
      capabilities: {
        alwaysMatch: {
          browserName: 'firefox',
          'moz:firefoxOptions': {
            binary: firefoxBinary,
            args: ['-headless'],
          },
        },
      },
    });
    const sessionValue = session.value;
    if (!isJsonObject(sessionValue)) {
      throw new Error('WebDriver returned no session.');
    }
    if (typeof sessionValue.sessionId !== 'string') {
      throw new Error('WebDriver returned no session id.');
    }
    sessionId = sessionValue.sessionId;
    const capabilities = isJsonObject(sessionValue.capabilities)
      ? sessionValue.capabilities
      : {};
    const version =
      typeof capabilities.browserVersion === 'string'
        ? capabilities.browserVersion
        : '';
    await postJson(`${baseUrl}/session/${sessionId}/url`, {
      url: pageServer.url,
    });
    let rawResult: JsonValue | undefined;
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const response = await postJson(
        `${baseUrl}/session/${sessionId}/execute/sync`,
        {
          script:
            'return globalThis.__RESULT === undefined ? null : globalThis.__RESULT;',
          args: [],
        }
      );
      if (response.value !== null && response.value !== undefined) {
        rawResult = response.value;
        break;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 100);
      });
    }
    if (rawResult === undefined) {
      throw new Error('Firefox did not return a result before the timeout.');
    }
    const result = parseBrowserResult(rawResult);
    if (!result.ok) {
      throw new Error(`Browser firefox failed: ${result.error}`);
    }
    const firefoxOutcomes = verifyOutcomes(result.result, 'Browser firefox');
    for (const vector of VECTORS) {
      deepStrictEqual(
        firefoxOutcomes[vector.id]!.result,
        nodeOutcomes[vector.id]!.result
      );
    }
    const canvas = verifyCanvas('Browser firefox', result.canvas, nodePixels);
    const outputs = verifyOutputs(
      'Browser firefox',
      result.outputs,
      nodeOutputs
    );
    verifyBrowserPin('firefox', version);
    return {name: 'firefox', version, canvas, outputs};
  } catch (error) {
    throw new Error(
      `${errorMessage(error)}\n${driverLogs.join('').slice(-4096)}`,
      {cause: error}
    );
  } finally {
    if (sessionId !== undefined) {
      await fetch(`${baseUrl}/session/${sessionId}`, {method: 'DELETE'}).catch(
        () => undefined
      );
    }
    driverProcess.kill();
    await pageServer.close();
  }
}

function runInNodeRuntime(
  nodeBinary: string,
  fixtureHex: {[key: string]: string},
  sharedJavaScript: string,
  index: number
): {
  outcomes: Array<VectorOutcome>;
  outputSha256: {[key: string]: string};
} {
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
    "import {createHash} from 'node:crypto';",
    "import {runOutputCases, runVectors} from './vectors.mjs';",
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
    'const outputs = await runOutputCases({root, images, documents}, fixtures);',
    'const outputSha256 = {};',
    'for (const item of outputs) outputSha256[item.id] = createHash("sha256").update(item.output).digest("hex");',
    'process.stdout.write(JSON.stringify({outcomes, outputSha256}));',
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
  if (!isJsonObject(parsed) || !isVectorOutcomeArray(parsed.outcomes)) {
    throw new Error(
      `Node runtime ${nodeBinary} returned malformed vector outcomes.`
    );
  }
  if (!isJsonObject(parsed.outputSha256)) {
    throw new Error(
      `Node runtime ${nodeBinary} returned malformed output hashes.`
    );
  }
  const outputSha256: {[key: string]: string} = {};
  for (const [id, value] of Object.entries(parsed.outputSha256)) {
    if (typeof value === 'string') {
      outputSha256[id] = value;
    }
  }
  return {outcomes: parsed.outcomes, outputSha256};
}

async function computeNodeOutputs(
  entries: VectorEntries,
  fixtures: Record<string, Uint8Array>
): Promise<{[key: string]: OutputDecode}> {
  const runs = await runOutputCases(entries, fixtures);
  const directory = join(
    REPOSITORY_ROOT,
    '.temp',
    `vectors-outputs-${String(Date.now())}`
  );
  mkdirSync(directory, {recursive: true});
  try {
    const decoded: {[key: string]: OutputDecode} = {};
    for (const item of runs) {
      const filePath = join(directory, `${item.id}.jpg`);
      writeFileSync(filePath, item.output);
      const sha256 = createHash('sha256').update(item.output).digest('hex');
      const pixels = await decodeWithSharp(filePath);
      decoded[item.id] = {
        sha256,
        pixels: {
          width: pixels.width,
          height: pixels.height,
          pixelSha256: pixels.pixelSha256,
        },
      };
    }
    return decoded;
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
}

async function main(): Promise<void> {
  verifyNodePin(process.version);
  const {browsers, nodeBinaries} = parseArguments();
  const {fixtureHex, fixturePaths} = loadFixtureData();
  const fixtures: Record<string, Uint8Array> = {};
  for (const [id, hex] of Object.entries(fixtureHex)) {
    fixtures[id] = fromHex(hex);
  }
  const nodePixels: {[key: string]: CanvasDecode} = {};
  for (const id of PIXEL_FIXTURE_IDS) {
    const fixturePath = fixturePaths[id];
    if (fixturePath === undefined) {
      throw new Error(`Pixel fixture ${id} has no committed file.`);
    }
    const decoded = await decodeWithSharp(fixturePath);
    nodePixels[id] = {
      width: decoded.width,
      height: decoded.height,
      pixelSha256: decoded.pixelSha256,
    };
  }
  const entries = await loadBuiltEntries();
  const nodeOutcomesList = await runVectors(entries, fixtures);
  const nodeOutcomes = verifyOutcomes(nodeOutcomesList, 'Node');
  const nodeOutputs = await computeNodeOutputs(entries, fixtures);
  const sharedJavaScript = stripTypeScriptTypes(
    readFileSync(SHARED_VECTORS, 'utf8'),
    {mode: 'strip'}
  );

  const browserResults: Array<BrowserResult> = [];
  for (const name of browsers) {
    browserResults.push(
      await runInBrowser(
        name,
        fixtureHex,
        sharedJavaScript,
        nodeOutcomes,
        nodePixels,
        nodeOutputs
      )
    );
  }

  const nodeRuntimeResults: Array<{
    version: string;
    binary: string;
    outputSha256: {[key: string]: string};
  }> = [];
  for (let index = 0; index < nodeBinaries.length; index += 1) {
    const binary = nodeBinaries[index]!;
    const versionResult = spawnSync(binary, ['--version'], {
      encoding: 'utf8',
    });
    if (versionResult.status !== 0) {
      throw new Error(`Node binary ${binary} failed: ${versionResult.stderr}`);
    }
    const version = versionResult.stdout.trim();
    verifyNodePin(version);
    const runtime = runInNodeRuntime(
      binary,
      fixtureHex,
      sharedJavaScript,
      index
    );
    const runtimeOutcomes = verifyOutcomes(runtime.outcomes, `Node ${version}`);
    for (const vector of VECTORS) {
      deepStrictEqual(
        runtimeOutcomes[vector.id]!.result,
        nodeOutcomes[vector.id]!.result
      );
    }
    for (const outputCase of OUTPUT_CASES) {
      deepStrictEqual(
        runtime.outputSha256[outputCase.id],
        nodeOutputs[outputCase.id]!.sha256,
        `Node ${version} output ${outputCase.id}`
      );
    }
    nodeRuntimeResults.push({
      version,
      binary,
      outputSha256: runtime.outputSha256,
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
        fixtures: [
          ...new Set([
            ...VECTOR_FIXTURE_IDS,
            ...PIXEL_FIXTURE_IDS,
            ...OUTPUT_FIXTURE_IDS,
          ]),
        ],
        pixels: nodePixels,
        outputCases: OUTPUT_CASES.map((item) => ({
          id: item.id,
          description: item.description,
          fixtureId: item.fixtureId,
        })),
        outputs: nodeOutputs,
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
