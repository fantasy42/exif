# exif

A TypeScript library for inspecting, editing, and cleaning metadata in image and document files. It preserves the primary content, works on bytes in Node.js and modern browsers, and ships typed ESM and CommonJS builds.

JPEG is implemented: inspection, targeted field edits, full clean, EXIF/XMP/IPTC/ICC/MPF/COM carriers, and C2PA proof reporting and invalidation. PNG is the next format.

## Repository

- `packages/library` — the library source and its public entries (`index.ts`, `images.ts`, `documents.ts`).
- `packages/library/test` — behavior, fixture, and architecture tests.
- `tools/verification` — independent-reader and cross-runtime verification gates.
- `guides` — the tracked guide to concepts, structure, conventions, testing, and adding formats.
- `apps/website` — the client-side React website scaffold, built with Vite+ and styled with StyleX.

## Commands

Run from the repository root unless noted:

- `vp install` — install the workspace.
- `vp run ready` — format, lint, type-check, test, and build everything.
- `vp run -r test` — run workspace tests.
- `vp run -r build` — build the workspace packages.
- From `packages/library`: `vp test` — run only the library tests.

## Start with

- [AGENTS.md](AGENTS.md) — the short entry point for agents.
- [Concepts](guides/concepts.md) — the library model and one call's flow.
- [Architecture](guides/architecture.md) — ownership, layers, adapters, and adding a format.
- [Conventions](guides/conventions.md) — runtime, imports, naming, comments, and files.
- [Testing](guides/testing.md) — tests, fixtures, and validation.
- [Verification harness](tools/verification/README.md) — independent-reader and consumer gates.
