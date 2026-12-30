# Adding a format

Use this page when adding support for a new container format. It covers structure and wiring; the behavior contract for the format comes from the task, not from this guide.

## 1. Fix the behavior to deliver

Before creating files, record the supported operations (`inspect`, `planEdit`, `planClean`, `applyPlan`), the fields and metadata families to read, the editable and removable homes, the clean policy, the proof or signature behavior, and the unsupported variants. A capability matrix is part of the deliverable, not a later summary.

Done when every capability the adapter will claim has a home and every deliberate exclusion is named.

## 2. Create the format folder

Add `src/formats/<format>/` using only the folders it needs:

```text
formats/<format>/
  index.ts       internal boundary; re-export the adapter
  adapter.ts     FormatAdapter detection and phase hooks
  container/     marker, chunk, page, package, or archive structure
  carriers/      carrier mechanics owned by this container
  inspect/       inspection assembly and capability policy
  edit/          request planning, compilation, application, verification
  clean/         clean planning, application, verification
```

Keep container-specific reader/writer code here. Metadata-family engines belong in `codecs/<family>`; image-field mappings shared with another image format belong in `image/<subject>`. Reuse before copying; promote a helper to a lower shared layer only when an independent domain needs its exact contract.

Done when every file has one named owner and no mixed file joins two independent concepts just because they are both used by the format.

## 3. Implement and register the adapter

Implement `FormatAdapter` from `core/contracts/adapter.ts`. The adapter detects the format and supplies inspection, edit, clean, apply, and verification through the phase modules. Its `index.ts` is the internal adapter boundary.

Register the adapter in exactly one manifest:

- image format: add it to `formats/image-adapters.ts`;
- document format: add it to `formats/document-adapters.ts`.

Do not add a public entry, a public subpath, or a format check to `index.ts`, `images.ts`, or `documents.ts`. The entries already bind the image and document adapter sets. `.` receives both, `./images` receives image adapters only, and `./documents` receives both so document formats can inspect embedded images.

Document formats use the image adapter set for embedded images. They do not import an image format folder directly.

Done when entries still export exactly the four public functions, the two adapter manifests contain the full sets, and `test/architecture.test.ts` passes.

## 4. Extend the shared contracts deliberately

If the format needs a new field, add its stable `FieldId` and declarative homes to `core/fields/registry.ts`; do not put a new mapping table inside the format adapter. If it needs a new value behavior, add it to `core/values`. If a metadata family engine is missing, add it under `codecs/<family>` with an `index.ts` boundary and keep it container-independent.

Extend the public `FormatId` union for the new format. Do not add a public function or change the shape of `Inspection`, `EditPlan`, or `WriteResult` as a shortcut for format-specific data.

Done when no container-specific branch appears in core or a codec, and every new public type or capability is covered by a contract test.

## 5. Add the tests and fixtures

Put adapter tests under `test/formats/<format>/` and test-only builders under `test/support/<format>/`. Cover inspection, targeted edits, clean, proof or signature handling, failure modes, and the public entry paths that apply to the format. Follow [Testing](testing.md) for test purpose, naming, fixture ledger, and snapshot rules.

Use the shared codec and image test suites for shared behavior; do not duplicate their assertions in the format test. Keep existing fixtures and snapshots unchanged unless the task changes behavior.

Done when the format's capability matrix is exercised by tests and the architecture check accepts the new folder and manifest entry.

## 6. Close the gate

Run from the repository root:

1. `vp run ready`.
2. The applicable independent-reader, fixture, packed-consumer, bundle-policy, and cross-runtime vector gates from [Verification harness](../tools/verification/README.md).
3. A fresh inspection of the capability matrix against the code; remove claims with no implementation.

Done when both the repository gate and the format's verification gates pass. A new format is not complete until the public behavior, its excluded variants, and the independent verification all agree.

## Checklist

- [ ] The behavior contract and unsupported variants are recorded.
- [ ] The format has one owner folder and the adapter has an internal `index.ts`.
- [ ] Container mechanics are in `container/` or `carriers/`; phase policy is in its phase folder.
- [ ] Shared image and codec behavior is reused, not copied.
- [ ] The adapter is registered in exactly one manifest.
- [ ] No public entry or public function was added.
- [ ] `FormatId`, field ids, and shared values are extended where they belong.
- [ ] Tests, fixtures, and architecture checks pass.
- [ ] The full gate and applicable verification commands pass.
