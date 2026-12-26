# Repository conventions

These conventions apply to the whole repository.

## Imports

Group import declarations in this order, with exactly one blank line between
groups:

1. `import type` declarations: library imports first, then relative imports.
2. Library value imports.
3. Relative value imports.

Write type-only imports as their own `import type` declarations, even when a
value comes from the same module. Never mix `type` specifiers into a value
import.

Library imports are packages, `node:` built-ins and configured aliases.
Alphabetize by module path inside each library or relative part; the full path
counts, so `../version.ts` precedes `./exif.ts`. Keep side-effect imports in
the matching value group.

```ts
import type {FormatOptions} from 'some-library';
import type {Format} from '../formats.ts';
import type {Result} from './result.ts';

import {createHash} from 'node:crypto';
import {parse} from 'some-library';

import {LIBRARY_VERSION} from '../version.ts';
import {decodeExif} from './exif.ts';
```

## Naming

Use full, clear words for every identifier: functions, parameters, locals and
types. Write `error` instead of `err`, `value` instead of `val`, `index`
instead of `idx`, and `previous` instead of `prev`.

Name a function for what it does or returns. Use a verb for actions and
`is`/`has` for boolean predicates; avoid vague names such as `handle`,
`process` or `temp` when a more specific name exists.

## Comments

Default to no comment: the code states the rules. Write one only when the why
is non-obvious and the code cannot express it: a hidden constraint, a
workaround anchored to something verifiable, an invariant the type system
cannot express, or an external protocol quirk.

State the constraint that holds now, in present tense and in English. Do not
narrate how this code got here, recount an incident or explain its past
behavior; that belongs in the commit message. An external protocol's history
is allowed when it is the constraint.

- Doc comments: at most 5 lines. Other comments: at most 3 lines.
  Interface-field and trailing comments: 1 line.
- Write no restatements of the code, stage or phase narratives, section
  banners, commented-out code or `@param` lists.

## Tests

Each test must protect a real behavior: a contract, a boundary case or a
regression that actually happened. Cover representative scenarios and assert
the outcome that matters. Do not add tests just to raise coverage, to restate
the implementation, or to exercise the language or a dependency.

Do not add a test for a behavior already covered. Search the suite first; if a
case exists, extend it instead.

Name a test by the behavior it checks: `rejects a truncated EXIF directory`,
not `should work`.

A bug fix includes one focused regression test that fails without the fix.

## Files

One file has one responsibility. Keep non-test source files at or below 800
lines. Tests are exempt: their length follows the number of cases they cover.
A file already above the ceiling is debt to resolve, not a precedent for
adding more.

<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

## Imports

Import `defineConfig` from `vite-plus` in `vite.config.ts`. Import test APIs (`describe`, `it`/`test`, `expect`, `vi`, hooks) from `vite-plus/test`, not from `vitest` or `@jest/globals`. A single `vite-plus` install provides them; `vp test` resolves its bundled Vitest 5 even if `vitest` is not in `package.json`, so run `tsc` and `vp lint` to catch leftover `vitest` imports that npm hoisting masks.

- Keep test configuration in the `test` block of `vite.config.ts` and remove `vitest.config.*` — Vitest loads `vitest.config.*` before `vite.config.ts` and ignores `test` settings in `vite.config.ts` while it exists.
- Custom matchers (`expect.extend`): declare methods directly on `interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown>` inside `declare module 'vite-plus/test'` with `import 'vite-plus/test'`. Keeping `declare module 'vitest'` requires a direct `vitest` dependency pinned to Vite+'s exact bundled version. Return `R` for synchronous matchers and `Promise<void>` for asynchronous matchers. Avoid legacy `Assertion<T>` declarations that return the received type, `unknown` or `any`. Keep generic defaults identical or `tsc` reports `TS2428`.
- Register jest-dom matchers with `import '@testing-library/jest-dom/vitest'` in a file listed in `test.setupFiles` or in each test file that uses them. The root entry targets Jest. For type checking, include the TypeScript setup file in `tsconfig.json` or add `@testing-library/jest-dom/vitest` to `compilerOptions.types`. The `types` entry loads declarations only. With jest-dom `<8` or `TS2428`/`TS2320` in `node_modules` `.d.ts` files, set `skipLibCheck: true` and verify matcher types in `.ts` files with `@ts-expect-error` probes. For global test types without a direct `vitest` dependency, use `"vite-plus/test/globals"` in `tsconfig.json` `types` instead of `"vitest/globals"`.
- Migrating from Jest? Follow `node_modules/vite-plus/docs/guide/migrate-jest.md`: `vp migrate` does not convert Jest tests or config. Move `jest.config.*` into `test` in `vite.config.ts` (merge `setupFiles` + `setupFilesAfterEnv` into `test.setupFiles`), convert `jest.*` to `vi` from `vite-plus/test`, rewrite `moduleNameMapper` aliases/extension regexes (anchor with `^.*` and absolute paths), remove `'jest'` from `tsconfig` `types`, and uninstall `jest`, `ts-jest`/`babel-jest`, `@types/jest`, and `jest-environment-*`.

## Running Scripts

Run TypeScript and JavaScript files with `vpx <file>`, for example `vpx ./scripts/seed.ts --dry-run`. It handles enums, decorators, JSX, and tsconfig `paths`, so do not add `tsx` or `ts-node` to run scripts. `vpx --watch <file>` reruns the file when a file it uses changes, in place of `tsx watch`. `vp node <file>` runs plain Node.js.

## Tool Versions

Run `vp toolchain` to show versions and relationships in the active Vite+
release. Add a tool name to select part of the graph. For example, run
`vp toolchain vite`. Use `--global` to ignore the local `vite-plus` package. Use
`vp why <package>` to show the package-manager dependency graph.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->
