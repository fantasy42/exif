import {sha256Hex} from '../../src/core/sha256.ts';

export interface FixtureRecord {
  id: string;
  generator: string;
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

/**
 * Verifies every fixture record against a deterministic generator. The
 * harness never treats a fixture as reviewed data without the ledger fields
 * required by the testing and validation contract.
 */
export function verifyFixtureLedger(
  ledger: FixtureLedger,
  generators: Readonly<Record<string, () => Uint8Array>>
): Array<string> {
  const errors: Array<string> = [];
  if (ledger.version !== 1) {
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
      'generator',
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
    const generator = generators[record.generator];
    if (!generator) {
      errors.push(
        `Fixture ${record.id} names missing generator "${record.generator}".`
      );
      continue;
    }
    const bytes = generator();
    const actual = sha256Hex(bytes);
    if (actual !== record.sha256) {
      errors.push(
        `Fixture ${record.id} SHA-256 mismatch: ledger ${record.sha256}, generated ${actual}.`
      );
    }
  }
  return errors;
}
