import {readFileSync, readdirSync} from 'node:fs';
import {join, relative, sep} from 'node:path';

import {sha256Hex} from '../../src/core/primitives/sha256.ts';

export interface FixtureRecord {
  id: string;
  generator?: string;
  path?: string;
  source: string;
  license: string;
  permission: string;
  sha256: string;
  format: string;
  variant: string;
  producer: string;
  synthetic: boolean;
  exercises: Array<string>;
}

export interface FixtureLedger {
  version: number;
  fixtures: Array<FixtureRecord>;
}

function isSafeRelativePath(path: string): boolean {
  return (
    path.length > 0 &&
    !path.startsWith('/') &&
    !path.includes('\\') &&
    !path.includes('\0') &&
    path
      .split('/')
      .every(
        (segment) =>
          segment.length > 0 &&
          segment !== '.' &&
          segment !== '..' &&
          !segment.includes(':')
      )
  );
}

export function readFixtureFiles(
  directory: string
): Readonly<Record<string, Uint8Array>> {
  const files: Record<string, Uint8Array> = {};
  const visit = (current: string): void => {
    for (const entry of readdirSync(current, {withFileTypes: true})) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const key = relative(directory, fullPath).split(sep).join('/');
      files[key] = new Uint8Array(readFileSync(fullPath));
    }
  };
  visit(directory);
  return files;
}

/**
 * Verifies every fixture record against its deterministic generator or
 * committed file bytes. The harness never treats a fixture as reviewed data
 * without the ledger fields required by the testing and validation contract.
 */
export function verifyFixtureLedger(
  ledger: FixtureLedger,
  generators: Readonly<Record<string, () => Uint8Array>>,
  files: Readonly<Record<string, Uint8Array>> = {}
): Array<string> {
  const errors: Array<string> = [];
  if (ledger.version !== 2) {
    errors.push(
      `Unsupported fixture ledger version ${String(ledger.version)}.`
    );
  }
  const ids = new Set<string>();
  for (const record of ledger.fixtures) {
    if (ids.has(record.id)) {
      errors.push(`Duplicate fixture id "${record.id}".`);
    }
    ids.add(record.id);
    for (const field of [
      'id',
      'source',
      'license',
      'permission',
      'sha256',
      'format',
      'variant',
      'producer',
    ] as const) {
      const value: unknown = record[field];
      if (typeof value !== 'string' || value.trim().length === 0) {
        errors.push(`Fixture ${record.id} has a missing or empty ${field}.`);
      }
    }
    if (typeof record.synthetic !== 'boolean') {
      errors.push(`Fixture ${record.id} has a non-boolean synthetic flag.`);
    }
    if (
      typeof record.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(record.sha256)
    ) {
      errors.push(`Fixture ${record.id} has a non-lowercase SHA-256.`);
    }
    if (
      !Array.isArray(record.exercises) ||
      record.exercises.length === 0 ||
      record.exercises.some(
        (item) => typeof item !== 'string' || item.trim().length === 0
      )
    ) {
      errors.push(`Fixture ${record.id} has no non-empty exercise notes.`);
    }
    const generatorName =
      typeof record.generator === 'string' && record.generator.trim() !== ''
        ? record.generator
        : undefined;
    const fixturePath =
      typeof record.path === 'string' && record.path.trim() !== ''
        ? record.path
        : undefined;
    if (generatorName === undefined && fixturePath === undefined) {
      errors.push(
        `Fixture ${record.id} has neither a generator nor a fixture path.`
      );
      continue;
    }
    if (generatorName !== undefined && fixturePath !== undefined) {
      errors.push(
        `Fixture ${record.id} has both a generator and a fixture path.`
      );
      continue;
    }
    let bytes: Uint8Array | undefined;
    if (generatorName !== undefined) {
      const generator = generators[generatorName];
      if (!generator) {
        errors.push(
          `Fixture ${record.id} names missing generator "${generatorName}".`
        );
        continue;
      }
      bytes = generator();
    } else if (fixturePath !== undefined) {
      if (!isSafeRelativePath(fixturePath)) {
        errors.push(
          `Fixture ${record.id} has an unsafe fixture path "${fixturePath}".`
        );
        continue;
      }
      bytes = files[fixturePath];
      if (!bytes) {
        errors.push(
          `Fixture ${record.id} names missing fixture file "${fixturePath}".`
        );
        continue;
      }
    }
    if (!bytes) {
      continue;
    }
    const actual = sha256Hex(bytes);
    if (actual !== record.sha256) {
      errors.push(
        `Fixture ${record.id} SHA-256 mismatch: ledger ${record.sha256}, generated ${actual}.`
      );
    }
  }
  return errors;
}
