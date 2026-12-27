import {buildFixtures} from './fixtures-build.ts';
import {loadFixtures} from './fixtures.ts';
import {errorMessage} from './json.ts';

async function main(): Promise<void> {
  if (process.argv.includes('--build')) {
    const built = await buildFixtures();
    process.stdout.write(`${JSON.stringify({ok: true, built}, null, 2)}\n`);
    return;
  }
  const loaded = loadFixtures();
  if (loaded.errors.length > 0) {
    throw new Error(`Fixture ledger errors:\n${loaded.errors.join('\n')}`);
  }
  const report = {
    ok: true,
    ledgerVersion: loaded.ledger.version,
    fixtureCount: loaded.fixtures.length,
    fileFixtureCount: loaded.fixtures.filter((fixture) => fixture.filePath)
      .length,
    fixtures: loaded.fixtures.map((fixture) => ({
      id: fixture.record.id,
      source: fixture.record.path ?? fixture.record.generator,
      format: fixture.record.format,
      variant: fixture.record.variant,
      producer: fixture.record.producer,
      sha256: fixture.record.sha256,
      synthetic: fixture.record.synthetic,
      expectedFacts: fixture.record.exercises.length,
    })),
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${errorMessage(error)}\n`);
  process.exitCode = 1;
});
