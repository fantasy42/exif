# Verification harness

Test-only oracles for the image gates. Nothing here is imported by
`packages/library` or published; the published package lists no oracle
dependency.

## Commands

Run from the repository root after `pnpm install`:

- `vp run ready` — repository format, lint, type, test and build check.
- `pnpm --dir tools/verification run readers` — run ExifTool,
  sharp/libjpeg-turbo, Pillow/libjpeg-turbo, the official C2PA SDK and OpenSSL
  over the committed JPEG corpus, report each pinned tool version with its
  result, and compare sharp and Pillow decoded pixels.
- `pnpm --dir tools/verification run vectors` — run the shared public-API
  vectors against the built package in Node and the selected pinned Chrome,
  Edge, Firefox and WebKit version, decode the pixel fixtures through browser
  canvas, and compare those pixels with the sharp oracle. The same run executes
  edit and clean output cases, compares their bytes across runtimes, and decodes
  the outputs through canvas against the sharp oracle.
  `.github/workflows/ci.yml` runs the current and previous pinned versions.
  The process must be pinned Node 22.18.0 or 26.15.1; `--node-bin=<path>` runs
  the second pinned Node.
  Pass `--browsers=chrome,msedge,firefox,webkit` (or a subset) by invoking
  `pnpm --dir tools/verification exec vpx ./src/vectors-cli.ts ...`.
- Browser binaries are selected by environment: `CHROME_BIN` (Chrome for
  Testing build), `MSEDGE_BIN` (Edge build), `FIREFOX_BIN` plus
  `GECKODRIVER_PATH` (stock Firefox + geckodriver for the previous Firefox),
  and `WEBKIT_PREVIOUS=1` (Playwright WebKit 26.6 from the pinned previous
  Playwright package). Without overrides the harness uses the installed Chrome
  or Edge channel and Playwright Firefox/WebKit; every reported version must be
  one of the pinned versions in `src/pins.ts`.
- `pnpm --dir tools/verification run consumer` — build, pack, install the
  tarball into a temp consumer, and check ESM, CJS and strict declarations for
  `.`, `./images` and `./documents`, including C2PA reading and removal through
  both module systems.
- `pnpm --dir tools/verification run bundle` — scan the built artifacts and
  package manifest for oracle dependencies, Node built-ins, DOM/storage globals
  and network APIs.
- `pnpm --dir tools/verification run fixtures` — verify every ledger record and
  list its source, provenance and expected-fact count.
- `pnpm --dir tools/verification run test` — run harness tests, including the
  ExifTool comparison of JPEG inspection fields in `test/inspection.test.ts` and
  the C2PA SDK agreement check in `test/c2pa.test.ts` over the single-manifest,
  edit-chain and update-chain fixtures, and the clean/proof independent-reader
  checks (pixels, ExifTool, C2PA SDK) in `test/clean.test.ts`. `test/gate.test.ts`
  checks gate corpus coverage, documented field/capability/effect-code agreement
  and independent-reader validation of clean outputs across the realistic
  fixtures.
- `pnpm --dir tools/verification run fixtures:build` — regenerate the JPEG
  corpus with the pinned producers. Create the Python environment first under
  the gitignored `.temp/verification-venv` from
  `python/requirements.txt`. Unsigned outputs are deterministic; C2PA outputs
  are not byte-reproducible because the manifest label and ECDSA signature
  change; the committed camera/phone samples are upstream files with recorded
  provenance. The committed bytes and ledger hashes are authoritative.

## Pinned tools

Versions live in `package.json`, `python/requirements.txt`, `src/pins.ts`
(`PINNED_TOOLS` and `PINNED_RUNTIMES`) and `.github/workflows/ci.yml`. CI builds
OpenSSL 3.2.2 from the versioned source tarball into `$HOME/openssl-3.2.2` and
sets `OPENSSL_PATH` before the `ready` and `readers` checks. Locally, provide
that version through `OPENSSL_PATH`, `PATH`, or Git for Windows on Windows. The
root `vite.config.ts` leaves package scripts uncached so the CI environment,
including `OPENSSL_PATH`, reaches the verification tests. The
C2PA credentials under `fixtures/c2pa/` are synthetic test-only keys; they are
never used by the library or published.

## Layout

- `src/readers.ts` — ExifTool, sharp, Pillow, C2PA SDK and OpenSSL adapters.
- `python/decode_pixels.py` — Pillow RGB pixel decode with EXIF orientation.
- `src/fixtures.ts` — ledger loading; fixture builders live in
  `packages/library/test/fixtures/generators.ts` and `fixtures/files/`.
- `src/shared/vectors.ts` — the Node/browser-shared public-API vectors.
- `src/vectors-cli.ts`, `src/consumer-cli.ts`, `src/bundle-cli.ts` — the
  cross-runtime, clean-consumer and bundle-policy checks.
