import {spawnSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';

import {LIBRARY_DIRECTORY} from './fixtures.ts';

interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function run(
  command: string,
  args: ReadonlyArray<string>,
  workingDirectory: string
): CommandResult {
  const result = spawnSync(command, args, {
    cwd: workingDirectory,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed (${String(result.status)}):\n${result.stdout}\n${result.stderr}`
    );
  }
  return {status: result.status, stdout: result.stdout, stderr: result.stderr};
}

function main(): void {
  run('vp', ['pack'], LIBRARY_DIRECTORY);
  const tempRoot = mkdtempSync(join(tmpdir(), 'exif-library-consumer-'));
  try {
    const fixtureBase64 = readFileSync(
      join(
        LIBRARY_DIRECTORY,
        'test',
        'fixtures',
        'files',
        'jpeg-baseline-exif-rich.jpg'
      )
    ).toString('base64');
    const signedFixtureBase64 = readFileSync(
      join(
        LIBRARY_DIRECTORY,
        'test',
        'fixtures',
        'files',
        'jpeg-c2pa-ai-claim.jpg'
      )
    ).toString('base64');
    const packDestination = join(tempRoot, 'pack');
    mkdirSync(packDestination);
    run(
      'pnpm',
      ['pack', '--pack-destination', packDestination],
      LIBRARY_DIRECTORY
    );
    const tarballs = readdirSync(packDestination).filter((name) =>
      name.endsWith('.tgz')
    );
    if (tarballs.length !== 1) {
      throw new Error(
        `Expected one packed tarball, found ${String(tarballs.length)}.`
      );
    }
    const tarball = join(packDestination, tarballs[0]!);
    const consumerDirectory = join(tempRoot, 'consumer');
    mkdirSync(consumerDirectory);
    writeFileSync(
      join(consumerDirectory, 'package.json'),
      `${JSON.stringify({name: 'consumer', private: true, type: 'module'}, null, 2)}\n`
    );
    run(
      'npm',
      [
        'install',
        '--no-audit',
        '--no-fund',
        '--ignore-scripts',
        '--prefer-offline',
        tarball,
      ],
      consumerDirectory
    );

    const installedDist = join(
      consumerDirectory,
      'node_modules',
      'library',
      'dist'
    );
    for (const file of [
      'index.d.ts',
      'index.d.cts',
      'images.d.ts',
      'images.d.cts',
      'documents.d.ts',
      'documents.d.cts',
    ]) {
      if (!existsSync(join(installedDist, file))) {
        throw new Error(`The packed package is missing dist/${file}.`);
      }
    }

    writeFileSync(
      join(consumerDirectory, 'esm.mjs'),
      [
        "import assert from 'node:assert/strict';",
        "import * as root from 'library';",
        "import * as images from 'library/images';",
        "import * as documents from 'library/documents';",
        "const expected = ['applyPlan', 'inspect', 'planClean', 'planEdit'];",
        `const fixture = new Uint8Array(Buffer.from('${fixtureBase64}', 'base64'));`,
        `const signedFixture = new Uint8Array(Buffer.from('${signedFixtureBase64}', 'base64'));`,
        'for (const [name, entry] of Object.entries({root, images, documents})) {',
        '  assert.deepStrictEqual(Object.keys(entry).sort(), expected, name);',
        '  for (const key of expected) assert.equal(typeof entry[key], "function", name + key);',
        '  const result = await entry.inspect(new Uint8Array([0, 1, 2, 3]));',
        '  assert.equal(result.ok, false, name);',
        '  assert.equal(result.error.code, "UNSUPPORTED_FEATURE", name);',
        '  assert.equal(result.error.severity, "error", name);',
        '  const inspected = await entry.inspect(fixture);',
        '  assert.equal(inspected.ok, true, name + " jpeg inspect");',
        '  assert.equal(inspected.value.format.id, "jpeg", name + " jpeg format");',
        '  const planned = await entry.planEdit(fixture, {changes: [{op: "set", field: "camera.make", value: "Consumer Camera"}]});',
        '  assert.equal(planned.ok, true, name + " jpeg plan");',
        '  assert.equal(planned.value.applicable, true, name + " jpeg applicable");',
        '  const applied = await entry.applyPlan(fixture, planned.value);',
        '  assert.equal(applied.ok, true, name + " jpeg apply");',
        '  const after = await entry.inspect(applied.value.output);',
        '  assert.equal(after.ok, true, name + " jpeg re-inspect");',
        '  const make = after.value.subjects[0].fields.find((field) => field.field === "camera.make");',
        '  assert.equal(make.occurrences[0].value.text, "Consumer Camera", name + " jpeg value");',
        '  const cleanedPlan = await entry.planClean(fixture);',
        '  assert.equal(cleanedPlan.ok, true, name + " jpeg clean plan");',
        '  const cleaned = await entry.applyPlan(fixture, cleanedPlan.value);',
        '  assert.equal(cleaned.ok, true, name + " jpeg clean apply");',
        '  const signedInspection = await entry.inspect(signedFixture);',
        '  assert.equal(signedInspection.ok, true, name + " c2pa inspect");',
        '  assert.equal(signedInspection.value.proofs.length, 1, name + " c2pa proof");',
        '  assert.equal(signedInspection.value.proofs[0].format, "c2pa", name + " c2pa format");',
        '  assert.equal(signedInspection.value.proofs[0].verification, "not-performed", name + " c2pa verification");',
        '  const signedPlan = await entry.planClean(signedFixture);',
        '  assert.equal(signedPlan.ok, true, name + " c2pa clean plan");',
        '  const signedAcks = [...new Set(signedPlan.value.effects.filter((effect) => effect.requiresAcknowledgement).map((effect) => effect.code))];',
        '  const signedClean = await entry.applyPlan(signedFixture, signedPlan.value, signedAcks.length === 0 ? undefined : {acknowledged: signedAcks});',
        '  assert.equal(signedClean.ok, true, name + " c2pa clean apply");',
        '  const signedAfter = await entry.inspect(signedClean.value.output);',
        '  assert.equal(signedAfter.ok, true, name + " c2pa re-inspect");',
        '  assert.equal(signedAfter.value.proofs.length, 0, name + " c2pa removed");',
        String.raw`  const pdf = new Uint8Array(Buffer.from("%PDF-1.7\n"));`,
        '  const pdfResult = await entry.inspect(pdf);',
        '  assert.equal(pdfResult.ok, false, name + " no document capability");',
        '}',
      ].join('\n')
    );
    writeFileSync(
      join(consumerDirectory, 'cjs.cjs'),
      [
        "const assert = require('node:assert/strict');",
        "const root = require('library');",
        "const images = require('library/images');",
        "const documents = require('library/documents');",
        "const expected = ['applyPlan', 'inspect', 'planClean', 'planEdit'];",
        `const fixture = new Uint8Array(Buffer.from('${fixtureBase64}', 'base64'));`,
        `const signedFixture = new Uint8Array(Buffer.from('${signedFixtureBase64}', 'base64'));`,
        '(async () => {',
        '  for (const [name, entry] of Object.entries({root, images, documents})) {',
        '    assert.deepStrictEqual(Object.keys(entry).sort(), expected, name);',
        '    for (const key of expected) assert.equal(typeof entry[key], "function", name + key);',
        '    const result = await entry.inspect(new Uint8Array([0, 1, 2, 3]));',
        '    assert.equal(result.ok, false, name);',
        '    assert.equal(result.error.code, "UNSUPPORTED_FEATURE", name);',
        '    assert.equal(result.error.severity, "error", name);',
        '    const inspected = await entry.inspect(fixture);',
        '    assert.equal(inspected.ok, true, name + " jpeg inspect");',
        '    assert.equal(inspected.value.format.id, "jpeg", name + " jpeg format");',
        '    const planned = await entry.planEdit(fixture, {changes: [{op: "set", field: "camera.make", value: "Consumer Camera"}]});',
        '    assert.equal(planned.ok, true, name + " jpeg plan");',
        '    assert.equal(planned.value.applicable, true, name + " jpeg applicable");',
        '    const applied = await entry.applyPlan(fixture, planned.value);',
        '    assert.equal(applied.ok, true, name + " jpeg apply");',
        '    const after = await entry.inspect(applied.value.output);',
        '    assert.equal(after.ok, true, name + " jpeg re-inspect");',
        '    const make = after.value.subjects[0].fields.find((field) => field.field === "camera.make");',
        '    assert.equal(make.occurrences[0].value.text, "Consumer Camera", name + " jpeg value");',
        '    const cleanedPlan = await entry.planClean(fixture);',
        '    assert.equal(cleanedPlan.ok, true, name + " jpeg clean plan");',
        '    const cleaned = await entry.applyPlan(fixture, cleanedPlan.value);',
        '    assert.equal(cleaned.ok, true, name + " jpeg clean apply");',
        '    const signedInspection = await entry.inspect(signedFixture);',
        '    assert.equal(signedInspection.ok, true, name + " c2pa inspect");',
        '    assert.equal(signedInspection.value.proofs.length, 1, name + " c2pa proof");',
        '    assert.equal(signedInspection.value.proofs[0].format, "c2pa", name + " c2pa format");',
        '    assert.equal(signedInspection.value.proofs[0].verification, "not-performed", name + " c2pa verification");',
        '    const signedPlan = await entry.planClean(signedFixture);',
        '    assert.equal(signedPlan.ok, true, name + " c2pa clean plan");',
        '    const signedAcks = [...new Set(signedPlan.value.effects.filter((effect) => effect.requiresAcknowledgement).map((effect) => effect.code))];',
        '    const signedClean = await entry.applyPlan(signedFixture, signedPlan.value, signedAcks.length === 0 ? undefined : {acknowledged: signedAcks});',
        '    assert.equal(signedClean.ok, true, name + " c2pa clean apply");',
        '    const signedAfter = await entry.inspect(signedClean.value.output);',
        '    assert.equal(signedAfter.ok, true, name + " c2pa re-inspect");',
        '    assert.equal(signedAfter.value.proofs.length, 0, name + " c2pa removed");',
        '  }',
        '})().catch((error) => {',
        '  console.error(error);',
        '  process.exit(1);',
        '});',
      ].join('\n')
    );
    writeFileSync(
      join(consumerDirectory, 'types.mts'),
      [
        "import type {EditPlan, Inspection, Result, WriteResult} from 'library';",
        "import type {EditPlan as ImagesEditPlan} from 'library/images';",
        "import type {EditPlan as DocumentsEditPlan} from 'library/documents';",
        "import {applyPlan, inspect, planClean, planEdit} from 'library';",
        "import * as images from 'library/images';",
        "import * as documents from 'library/documents';",
        'type IsAny<T> = 0 extends 1 & T ? true : false;',
        'type NotAny<T> = IsAny<T> extends true ? never : T;',
        'const input: Uint8Array = new Uint8Array([0]);',
        'const inspection: NotAny<Promise<Result<Inspection>>> = inspect(input);',
        'const edit: NotAny<Promise<Result<EditPlan>>> = planEdit(input, {changes: []});',
        'const clean: NotAny<Promise<Result<EditPlan>>> = planClean(input);',
        'async function apply(plan: EditPlan): Promise<void> {',
        '  const result: Result<WriteResult> = await applyPlan(input, plan);',
        '  const rootPlan: EditPlan = plan;',
        '  const imagePlan: ImagesEditPlan = plan;',
        '  const documentPlan: DocumentsEditPlan = plan;',
        '  const sameInspect: typeof images.inspect = inspect;',
        '  const sameEdit: typeof documents.planEdit = planEdit;',
        '  void result; void rootPlan; void imagePlan; void documentPlan;',
        '  void sameInspect; void sameEdit;',
        '}',
        'void inspection; void edit; void clean; void apply;',
        '// @ts-expect-error inspect requires bytes',
        "void inspect('not bytes');",
        '// @ts-expect-error planEdit requires the request argument',
        'void planEdit(input);',
      ].join('\n')
    );
    writeFileSync(
      join(consumerDirectory, 'types.cts'),
      [
        "import library = require('library');",
        "import type {Inspection, Result} from 'library';",
        'const input: Uint8Array = new Uint8Array([0]);',
        'const inspection: Promise<Result<Inspection>> = library.inspect(input);',
        'const {inspect} = library;',
        'const again: Promise<Result<Inspection>> = inspect(input);',
        'void inspection; void again;',
      ].join('\n')
    );

    run(process.execPath, ['esm.mjs'], consumerDirectory);
    run(process.execPath, ['cjs.cjs'], consumerDirectory);
    const require = createRequire(import.meta.url);
    const tscPath = join(
      dirname(require.resolve('typescript/package.json')),
      'bin',
      'tsc'
    );
    const typeCheck = run(
      process.execPath,
      [
        tscPath,
        '--noEmit',
        '--strict',
        '--module',
        'nodenext',
        '--moduleResolution',
        'nodenext',
        '--target',
        'es2022',
        'types.mts',
        'types.cts',
      ],
      consumerDirectory
    );
    const typescriptVersion = run(
      process.execPath,
      [tscPath, '--version'],
      consumerDirectory
    ).stdout.trim();
    void typeCheck;
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          package: 'library',
          entries: ['.', './images', './documents'],
          esm: true,
          cjs: true,
          types: true,
          c2pa: true,
          node: process.version,
          typescript: typescriptVersion,
        },
        null,
        2
      )}\n`
    );
  } finally {
    rmSync(tempRoot, {recursive: true, force: true});
  }
}

main();
