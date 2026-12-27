# Verification harness

Test-only oracles for the image gates. Nothing here is imported by
`packages/library` or published; the published package lists no oracle
dependency.

## Commands

Run from the repository root after `pnpm install`:

- `vp run ready` — repository format, lint, type, test and build check.
- `pnpm --dir tools/verification run readers` — run ExifTool, sharp/libjpeg-turbo,
  the official C2PA SDK and OpenSSL over the committed JPEG corpus and report
  each pinned tool version with its result.
- `pnpm --dir tools/verification run vectors` — run the shared public-API
  vectors against the built package in Node and in Chromium, Firefox, WebKit,
  Chrome and Edge. Install the pinned browser engines once with
  `pnpm --dir tools/verification exec playwright install chromium firefox webkit`;
  Chrome and Edge use their installed channels. Pass
  `--browsers=chromium,firefox,webkit` or
  `--node-bin=<path-to-node>` by invoking
  `pnpm --dir tools/verification exec vpx ./src/vectors-cli.ts ...`.
- `pnpm --dir tools/verification run consumer` — build, pack, install the
  tarball into a temp consumer, and check ESM, CJS and strict declarations for
  `.`, `./images` and `./documents`.
- `pnpm --dir tools/verification run bundle` — scan the built artifacts and
  package manifest for oracle dependencies, Node built-ins, DOM/storage globals
  and network APIs.
- `pnpm --dir tools/verification run fixtures` — verify every ledger record and
  list its source, provenance and expected-fact count.
- `pnpm --dir tools/verification run fixtures:build` — regenerate the JPEG
  corpus with the pinned producers. Create the Python environment first under
  the gitignored `.temp/verification-venv` from
  `python/requirements.txt`. Unsigned outputs are deterministic; C2PA outputs
  are not byte-reproducible because the manifest label and ECDSA signature
  change, so the committed files and their ledger hashes are authoritative.

## Pinned tools

Versions live in `package.json`, `python/requirements.txt` and `src/pins.ts`.
The C2PA credentials under `fixtures/c2pa/` are synthetic test-only keys; they
are never used by the library or published.

## Layout

- `src/readers.ts` — ExifTool, sharp, C2PA SDK and OpenSSL adapters.
- `src/fixtures.ts` — ledger loading; fixture builders live in
  `packages/library/test/fixtures/generators.ts` and `fixtures/files/`.
- `src/shared/vectors.ts` — the Node/browser-shared public-API vectors.
- `src/vectors-cli.ts`, `src/consumer-cli.ts`, `src/bundle-cli.ts` — the
  cross-runtime, clean-consumer and bundle-policy checks.
