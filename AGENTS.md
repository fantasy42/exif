# Repository guide

These rules apply to the whole repository.

## Reading route

- Editing library code: read `guides/conventions.md`.
- Adding, moving, renaming, or splitting a source module; changing an import boundary, entry, or adapter wiring; adding a format: read `guides/architecture.md` (and `guides/concepts.md` for a new format).
- Changing the public model, planning, inspection, or adapter behaviour: read `guides/concepts.md`.
- Editing tests, fixtures, or validation: read `guides/testing.md`.
- Editing the website's tooling or styling: read `apps/website/AGENTS.md`.
- Each rule has one home under `guides/`. Link to it instead of repeating it.

## Guardrails

- Behavior contracts are the public API, plan shape, output bytes, tests, and fixtures. Preserve them unless the task explicitly changes behavior.
- Local working notes under `docs/` are untracked and may be absent. Tracked files must not depend on or link to them. Leave `docs/implementation` history unchanged unless asked.
- Fix an architecture violation in the code or the owning test; never weaken the check to accept it.

## Completion

- Run `vp run ready` from the repository root. It covers formatting, lint, type checks, tests, and builds.
- When a format or public output changes, also run the applicable verification gates in `tools/verification/README.md`.
