import {expect, test} from 'vite-plus/test';

import {
  applyPlan,
  inspect,
  planClean,
  planEdit,
} from '../../../packages/library/src/index.ts';
import {loadFixtures} from '../src/fixtures.ts';
import {
  OUTPUT_CASES,
  OUTPUT_FIXTURE_IDS,
  PIXEL_FIXTURE_IDS,
  VECTORS,
  VECTOR_FIXTURE_IDS,
  runOutputCases,
  runVectors,
} from '../src/shared/vectors.ts';

const root = {applyPlan, inspect, planClean, planEdit};
const images = {applyPlan, inspect, planClean, planEdit};
const documents = {applyPlan, inspect, planClean, planEdit};

function loadVectorFixtures(): Record<string, Uint8Array> {
  const loaded = loadFixtures();
  expect(loaded.errors).toEqual([]);
  const fixtures: Record<string, Uint8Array> = {};
  for (const id of new Set([
    ...VECTOR_FIXTURE_IDS,
    ...PIXEL_FIXTURE_IDS,
    ...OUTPUT_FIXTURE_IDS,
  ])) {
    const fixture = loaded.fixtures.find((item) => item.record.id === id);
    if (!fixture) {
      throw new Error(`Missing vector fixture ${id}.`);
    }
    fixtures[id] = fixture.bytes;
  }
  return fixtures;
}

test('shared vector definitions match their expected results in Node', async () => {
  const outcomes = await runVectors(
    {root, images, documents},
    loadVectorFixtures()
  );
  expect(outcomes.map((outcome) => outcome.id)).toEqual(
    VECTORS.map((vector) => vector.id)
  );
  for (const vector of VECTORS) {
    const outcome = outcomes.find((item) => item.id === vector.id);
    expect(outcome?.result, vector.id).toEqual(vector.expected);
  }
});

test('vector ids and fixture ids are unique and present in the ledger', () => {
  expect(new Set(VECTORS.map((vector) => vector.id)).size).toBe(VECTORS.length);
  const loaded = loadFixtures();
  for (const id of [
    ...VECTOR_FIXTURE_IDS,
    ...PIXEL_FIXTURE_IDS,
    ...OUTPUT_FIXTURE_IDS,
  ]) {
    expect(
      loaded.fixtures.some((fixture) => fixture.record.id === id),
      id
    ).toBe(true);
  }
});

test('output cases produce deterministic valid edit and clean outputs in Node', async () => {
  const fixtures = loadVectorFixtures();
  const first = await runOutputCases({root, images, documents}, fixtures);
  const second = await runOutputCases({root, images, documents}, fixtures);
  expect(first.map((item) => item.id)).toEqual(
    OUTPUT_CASES.map((item) => item.id)
  );
  expect(second.map((item) => item.id)).toEqual(
    OUTPUT_CASES.map((item) => item.id)
  );
  for (const [index, item] of first.entries()) {
    expect(item.output.byteLength, item.id).toBeGreaterThan(0);
    expect(Buffer.from(item.output), item.id).toEqual(
      Buffer.from(second[index]!.output)
    );
    const inspected = await inspect(item.output);
    expect(inspected.ok, item.id).toBe(true);
  }
});
