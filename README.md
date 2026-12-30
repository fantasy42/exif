# exif

A TypeScript library for inspecting, editing, and cleaning metadata in image and document files. It preserves the primary content, works on bytes in Node.js and modern browsers, and ships typed ESM and CommonJS builds.

JPEG is implemented: inspection, targeted field edits, full clean, EXIF/XMP/IPTC/ICC/MPF/COM carriers, and C2PA proof reporting and invalidation. PNG is the next format.

## Repository

- `packages/library` — the library source and its public entries (`index.ts`, `images.ts`, `documents.ts`).
- `packages/library/test` — behavior, fixture, and architecture tests.
- `tools/verification` — independent-reader and cross-runtime verification gates.
- `engineering` — the tracked guide to structure, conventions, testing, and adding formats.
- `apps/website` — the website app.

## Commands

Run from the repository root unless noted:

- `vp install` — install the workspace.
- `vp run ready` — format, lint, type-check, test, and build everything.
- `vp run -r test` — run workspace tests.
- `vp run -r build` — build the workspace packages.
- From `packages/library`: `vp test` — run only the library tests.

## Start with

- [AGENTS.md](AGENTS.md) — the short entry point for agents.
- [Architecture](engineering/architecture.md) — ownership, layers, and adapter wiring.
- [Conventions](engineering/conventions.md) — how code is written.
- [Testing](engineering/testing.md) — tests, fixtures, and validation.
- [Adding a format](engineering/adding-a-format.md) — the structural checklist.
- [Verification harness](tools/verification/README.md) — independent-reader and consumer gates.
