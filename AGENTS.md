# Repository guide

These rules apply to the whole repository.

## Reading route

- Editing code: read `engineering/conventions.md`.
- Moving, adding, or splitting a source module, or changing an import boundary: read `engineering/architecture.md`.
- Editing tests, fixtures, or validation: read `engineering/testing.md`.
- Starting a new format: follow `engineering/adding-a-format.md`.
- Each rule has one home in `engineering/`. Link to it instead of repeating it.

## Boundaries

- The only public package entries are `.`, `./images`, and `./documents`. Each exposes exactly `inspect`, `planEdit`, `planClean`, and `applyPlan` with the same types.
- Adapter composition lives in `formats/image-adapters.ts` and `formats/document-adapters.ts`. `./images` receives only image adapters; `./documents` receives image adapters plus document adapters; `.` receives both. Entries only bind the shared API in `core/planning/api.ts`.
- Source imports follow the layer matrix in `engineering/architecture.md`. No upward imports and no imports between different format folders.
- Core owns the field registry, including declarative EXIF/XMP/IPTC mappings. Core imports no codecs, image support, or formats and contains no container parser.
- Behavior contracts are the public API, plan shape, output bytes, tests, and fixtures. Preserve them unless the task explicitly changes behavior.
- Local working notes under `docs/` are untracked and may be absent. Tracked files must not depend on or link to them. Leave `docs/implementation` history unchanged unless asked.

## Completion

- Run `vp run ready` from the repository root. It covers formatting, lint, type checks, tests, and builds.
- When a format or public output changes, also run the applicable verification gates in `tools/verification/README.md`.
- Fix an architecture violation in the code or the owning test; never weaken the check to accept it.

Vite+ is the toolchain (`vp`). Test APIs come from `vite-plus/test`, and test configuration lives in `vite.config.ts`. For command details, read `node_modules/vite-plus/docs`.
