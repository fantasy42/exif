# Testing

Use this page before adding or changing tests, test support, fixtures, or validation. [Concepts](concepts.md) explains the library model; [Architecture](architecture.md) owns module placement; [Conventions](conventions.md) owns how code is written.

The completion gate and the architecture test are hard requirements. The test-design rules below are defaults for judgement: follow them unless the case has a clear reason to differ.

The test API is `vite-plus/test`; test configuration is `vite.config.ts`, and `vp test` runs the suite. Do not add another test runner.

## What a test protects

Each test protects a real behavior: a contract, a boundary case, or a regression that happened. Cover representative scenarios and assert the outcome that matters.

- Do not add a test for a behavior already covered. Search the suite first; extend the existing case when it fits.
- Do not add tests that only restate the implementation, raise a coverage number, or exercise the language or a dependency.
- Name a test by the behavior it checks: `rejects a truncated EXIF directory`, not `should work`.
- A bug fix includes one focused regression test that fails without the fix.
- Keep the test oracle independent of the implementation where the behavior allows it. Use known bytes, an independent reader, or an asserted output, not a call back into the function under test.

## Placement

Tests follow layer and format ownership:

```text
test/architecture.test.ts      cross-cutting import and entry isolation
test/core/                     public contract, planning, values
test/properties/               cross-layer seeded property checks
test/codecs/                   metadata-family engines
test/image/                    shared image behavior when it needs direct coverage
test/formats/<format>/         one adapter's behavior
test/fixtures/                 committed bytes, generators, ledger, snapshots
test/support/                  test-only builders and helpers, grouped by domain
```

Mirror the layer and format domain, not every source file. Name test files `<subject>.test.ts`. One test file may cover a related family pair when that is how the behavior is exercised. Move a test with the domain it exercises and keep its fixture paths relative to the new location.

Test support is not production code. Split a support file when it owns more than one domain; keep JPEG builders under `test/support/jpeg/` and shared snapshot/ledger helpers at `test/support/`. Do not move a helper into `src/` to avoid a test-support import.

## Fixtures and snapshots

- The fixture ledger records source, license, permission, producer, and SHA-256 for every committed fixture. Keep the ledger and bytes aligned.
- Fixtures and snapshots are behavior oracles. A structural refactor leaves their bytes and expected output unchanged.
- Change a fixture or snapshot only when the task explicitly changes behavior, and regenerate it from the recorded source when the ledger requires it.
- Add a fixture when a real producer or a boundary case is not represented. Do not add one just to increase the file count.
- Tests and tooling may read Node APIs; the published library may not. Do not import test-only helpers or oracle packages from `src/`.

## Validation

Run from the repository root unless a directory is noted:

- `vp run ready` — the normal completion gate: formatting, lint, type checks, workspace tests, and builds.
- `vp check` — formatting, lint, and type checks only.
- From `packages/library`: `vp test` — the library suite. Add a path to run a focused test, for example `vp test test/formats/jpeg`.
- For a change to a format, codec, public output, or proof lifecycle, also run the applicable gates in [Verification harness](../tools/verification/README.md): independent readers, fixtures, packed consumer, bundle policy, and cross-runtime vectors.

`test/architecture.test.ts` is part of the gate. It resolves the source import graph and rejects upward layer imports, cross-format imports, unresolved relative imports, imports that bypass a codec or image family index, value-import cycles, and image-entry leakage into document adapter wiring. An architecture failure means the code or the test's recorded boundary is wrong; do not weaken the rule to make a move pass.
