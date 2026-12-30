# Conventions

Use this page before writing or editing library code. [Concepts](concepts.md) explains how a call moves through the library; [Architecture](architecture.md) owns placement and imports; [Testing](testing.md) owns tests and validation.

The type checker, formatter, linter, architecture test, and bundle gate enforce the requirements stated here as requirements. The other rules are house defaults: follow them unless the code has a clear reason to differ.

## Runtime

- Published source runs unchanged in Node.js and browsers. Use ECMAScript built-ins and `Uint8Array`, `TextEncoder`, and `TextDecoder`. Keep `node:*` imports, `Buffer`, `process`, filesystem, network, storage, and DOM APIs out of `src/`; tests and tools may use them. The bundle gate scans the built package for these.
- Published code imports only the runtime dependencies declared in `packages/library/package.json`. Adding one is a design change, not a refactor.
- Inspection and planning depend only on their arguments and options: no clock, locale, random source, or environment state. `applyPlan` re-derives and compares a plan, so this is part of the contract. See [Call flow](concepts.md#call-flow).

## Results and errors

Parsing and planning functions return `Result`. Malformed, unsupported, or out-of-limit input becomes a failed `Result` with a `Diagnostic`, built through the helpers in `core/contracts/result.ts` and `core/contracts/diagnostics.ts`; an exception must not escape a public entry for untrusted input. Reserve exceptions for internal control flow caught before the boundary and for caller-contract violations such as passing a non-plan to `applyPlan`.

## Imports

Group import declarations in this order, with one blank line between groups:

1. `import type` declarations: library imports first, then relative imports.
2. Library value imports.
3. Relative value imports.

Library imports are packages, `node:` built-ins (tests and tools), and configured aliases. Alphabetize by the full module path inside each part, so `../version.ts` precedes `./exif.ts`. Keep side-effect imports in the matching value group.

Write type-only imports as their own `import type` declaration, even when a value comes from the same module; the type checker requires them to be marked, and separate declarations keep the import block readable. Keep a `type` specifier out of a value import. Relative imports keep their `.ts` extension.

```ts
import type {FormatOptions} from 'some-library';
import type {Bytes} from '../core/contracts/model.ts';
import type {Result} from './result.ts';

import {parse} from 'some-library';

import {LIBRARY_VERSION} from '../version.ts';
import {decodeText} from './text.ts';
```

Import through a codec or image family's `index.ts` from outside that family. Import direct role files from inside the same family. The layer matrix is in [Architecture](architecture.md).

## Naming

Use full, clear words for identifiers, parameters, and locals: `error` instead of `err`, `value` instead of `val`, `index` instead of `idx`, `previous` instead of `prev`.

Name a function for what it does or returns. Use a verb for actions and `is`/`has` for boolean predicates. Prefer a more specific name over `handle`, `process`, or `temp`.

Folder names describe the owned subject; file names describe the role. Do not repeat the folder name in its files or put a sequence prefix on a non-sequence concept.

## Comments

Default to no comment: the code states the rule. Write one when it explains something the code cannot: a hidden constraint, a workaround anchored to something verifiable, an invariant the type system cannot express, or an external protocol quirk.

State the constraint that holds now, in present tense and in English. The commit message owns history; an external protocol's history is fine when it is the current constraint.

Keep doc comments to five lines and other comments to three; interface-field and trailing comments stay on one line. A longer comment usually means the explanation belongs with the owning module or guide. Skip restatements of the code, stage and phase narratives, section banners, commented-out code, and `@param` lists.

## Files

One file has one responsibility. As a default, keep non-test source files at or below 800 lines and keep a new or substantially changed file near 500 lines; a file above that needs one cohesive responsibility, not a mechanical split. Split along ownership boundaries, never for a line target alone. A file already over the limit is debt: do not add to it or copy its shape into a new file.

Move declarations with their owner. Do not leave forwarding files, dead barrels, or comments describing the old location. A move keeps the exported function and type names unchanged.
