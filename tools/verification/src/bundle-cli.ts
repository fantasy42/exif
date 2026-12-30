import {existsSync, readFileSync, readdirSync, statSync} from 'node:fs';
import {builtinModules} from 'node:module';
import {join, relative, resolve, sep} from 'node:path';

import {LIBRARY_DIRECTORY, REPOSITORY_ROOT} from './fixtures.ts';
import {isJsonObject, parseJson} from './json.ts';

const PACKAGE_JSON = join(LIBRARY_DIRECTORY, 'package.json');
const DIST_DIRECTORY = join(LIBRARY_DIRECTORY, 'dist');
const APPROVED_RUNTIME_DEPENDENCIES = new Set(['fflate', 'cborg']);
const APPROVED_BUNDLE_IMPORTS = new Set(['fflate', 'fflate/browser']);
const ORACLE_PACKAGE_PATTERNS = [
  /^exiftool/,
  /^sharp$/,
  /^@contentauth\//,
  /^playwright$/,
  /^c2pa/,
];

interface Finding {
  file: string;
  message: string;
}

function walk(directory: string): Array<string> {
  const files: Array<string> = [];
  for (const entry of readdirSync(directory, {withFileTypes: true})) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...walk(fullPath));
    } else if (entry.isFile() && /\.(?:js|cjs|mjs)$/.test(entry.name)) {
      files.push(fullPath);
    }
  }
  return files;
}

function isBuiltin(specifier: string): boolean {
  if (specifier.startsWith('node:')) {
    return true;
  }
  const base = specifier.split('/')[0]!;
  return builtinModules.includes(specifier) || builtinModules.includes(base);
}

export function isOraclePackageName(specifier: string): boolean {
  return ORACLE_PACKAGE_PATTERNS.some((pattern) => pattern.test(specifier));
}

function stripStringLiterals(source: string): string {
  return source.replaceAll(
    /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g,
    "''"
  );
}

function stripComments(source: string): string {
  return source.replaceAll(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '');
}

export function scanBundleText(text: string): Array<string> {
  const findings: Array<string> = [];
  const specifierPattern =
    /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g;
  for (const match of text.matchAll(specifierPattern)) {
    const specifier = match[1]!;
    if (specifier.startsWith('.')) {
      continue;
    }
    if (isBuiltin(specifier)) {
      findings.push(`imports Node built-in "${specifier}"`);
      continue;
    }
    if (isOraclePackageName(specifier)) {
      findings.push(`imports oracle package "${specifier}"`);
      continue;
    }
    if (specifier === 'cborg' || specifier.startsWith('cborg/')) {
      findings.push('imports cborg instead of bundling it into the artifacts');
      continue;
    }
    if (!APPROVED_BUNDLE_IMPORTS.has(specifier)) {
      findings.push(`imports unapproved bare module "${specifier}"`);
    }
  }
  const withoutStrings = stripComments(stripStringLiterals(text));
  const forbidden: Array<[string, RegExp]> = [
    ['uses the Node process global', /\bprocess\s*\./],
    ['uses the Node Buffer global', /\bBuffer\b/],
    ['uses __dirname/__filename', /\b__dirname\b|\b__filename\b/],
    ['uses fetch()', /\bfetch\s*\(/],
    ['uses XMLHttpRequest', /\bXMLHttpRequest\b/],
    ['uses WebSocket', /\bWebSocket\b/],
    ['uses EventSource', /\bEventSource\b/],
    ['uses sendBeacon', /\bsendBeacon\b/],
    ['uses importScripts', /\bimportScripts\b/],
    ['starts a Worker', /\bnew\s+(?:Shared)?Worker\s*\(/],
    [
      'uses DOM or storage globals',
      /\b(?:window|document|navigator|localStorage|sessionStorage|indexedDB)\s*\./,
    ],
    ['uses eval()', /\beval\s*\(/],
    ['uses new Function()', /\bnew\s+Function\s*\(/],
    ['uses WebAssembly', /\bWebAssembly\b/],
  ];
  for (const [message, pattern] of forbidden) {
    if (pattern.test(withoutStrings)) {
      findings.push(message);
    }
  }
  return findings;
}

function scanBundle(
  file: string,
  text: string,
  findings: Array<Finding>
): void {
  const display = relative(REPOSITORY_ROOT, file).split(sep).join('/');
  for (const message of scanBundleText(text)) {
    findings.push({file: display, message});
  }
}

function main(): void {
  const findings: Array<Finding> = [];
  const packageJson = parseJson(readFileSync(PACKAGE_JSON, 'utf8'));
  if (!isJsonObject(packageJson)) {
    throw new Error('packages/library/package.json is not a JSON object.');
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
      if (isOraclePackageName(name)) {
        findings.push({
          file: 'packages/library/package.json',
          message: `lists oracle package "${name}" in ${section}`,
        });
      }
    }
  }
  const dependencies = packageJson.dependencies;
  const dependencyNames = isJsonObject(dependencies)
    ? Object.keys(dependencies)
    : [];
  for (const name of dependencyNames) {
    if (!APPROVED_RUNTIME_DEPENDENCIES.has(name)) {
      findings.push({
        file: 'packages/library/package.json',
        message: `declares unapproved runtime dependency "${name}"`,
      });
    }
  }
  const exportedFiles = new Set<string>();
  const collectExports = (value: unknown): void => {
    if (typeof value === 'string') {
      if (value === './package.json') {
        return;
      }
      if (!value.startsWith('./dist/')) {
        findings.push({
          file: 'packages/library/package.json',
          message: `export path "${value}" is not under ./dist/`,
        });
      } else {
        exportedFiles.add(value.slice(2));
      }
      return;
    }
    if (isJsonObject(value)) {
      for (const child of Object.values(value)) {
        collectExports(child);
      }
    }
  };
  collectExports(packageJson.exports);
  for (const exported of exportedFiles) {
    if (!existsSync(join(LIBRARY_DIRECTORY, exported))) {
      findings.push({
        file: 'packages/library/package.json',
        message: `export target "${exported}" is missing`,
      });
    }
  }
  if (!existsSync(DIST_DIRECTORY) || !statSync(DIST_DIRECTORY).isDirectory()) {
    throw new Error(
      `Built artifacts are missing at ${DIST_DIRECTORY}; run "vp run -r build" first.`
    );
  }
  const files = walk(DIST_DIRECTORY);
  for (const file of files) {
    scanBundle(file, readFileSync(file, 'utf8'), findings);
  }
  const report = {
    ok: findings.length === 0,
    filesScanned: files.map((file) =>
      relative(REPOSITORY_ROOT, file).split(sep).join('/')
    ),
    runtimeDependencies: dependencyNames,
    findings,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (findings.length > 0) {
    process.exitCode = 1;
  }
}

if (
  process.argv[1] !== undefined &&
  resolve(import.meta.filename) === resolve(process.argv[1])
) {
  main();
}
