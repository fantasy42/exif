# Conventions

Use this page before writing or editing library code. Ownership and placement are in [Architecture](architecture.md); tests and validation are in [Testing](testing.md).

## Imports

Group import declarations in this order, with one blank line between groups:

1. `import type` declarations: library imports first, then relative imports.
2. Library value imports.
3. Relative value imports.

Library imports are packages, `node:` built-ins, and configured aliases. Alphabetize by the full module path inside each part, so `../version.ts` precedes `./exif.ts`. Keep side-effect imports in the matching value group.

Write type-only imports as their own `import type` declaration, even when a value comes from the same module. Never mix a `type` specifier into a value import. Relative imports keep their `.ts` extension.

```ts
import type {FormatOptions} from 'some-library';
import type {Bytes} from '../core/contracts/model.ts';
import type {Result} from './result.ts';

import {createHash} from 'node:crypto';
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

Default to no comment: the code states the rule. Write one only when the reason is non-obvious and the code cannot express it: a hidden constraint, a workaround anchored to something verifiable, an invariant the type system cannot express, or an external protocol quirk.

State the constraint that holds now, in present tense and in English. Do not narrate how the code got here, recount an incident, or explain past behavior; that belongs in the commit message. An external protocol's history is allowed when it is the constraint.

- Doc comments: at most 5 lines. Other comments: at most 3 lines.
- Interface-field and trailing comments: 1 line.
- Do not write restatements of the code, stage or phase narratives, section banners, commented-out code, or `@param` lists.

## Files

One file has one responsibility. Keep non-test source files at or below 800 lines. Keep a new or substantially changed file near 500 lines; a file above that needs one cohesive responsibility, not a mechanical split.

Split along ownership boundaries, never for a line target alone. Tests are exempt: their length follows the cases they cover. A file already over the limit is debt; do not add to it or copy its shape into a new file.

Move declarations with their owner. Do not leave forwarding files, dead barrels, or comments describing the old location. A move keeps the exported function and type names unchanged.
