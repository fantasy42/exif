# Library concepts

Use this page before changing the public model, planning or apply behaviour, the `FormatAdapter` contract, or the shape of an `Inspection`. It explains how a call moves through the code. [Architecture](architecture.md) owns where modules live; [Conventions](conventions.md) owns how they are written.

## Public surface

Three entries — `src/index.ts`, `src/images.ts`, `src/documents.ts` — bind the same four functions (`inspect`, `planEdit`, `planClean`, `applyPlan`) to different adapter sets through `bindFormatApi` in `core/planning/api.ts`. Public types are in `core/contracts/model.ts`; the adapter contract is in `core/contracts/adapter.ts`. Inputs are `Uint8Array`; a successful write returns a new buffer and never changes the input.

## Call flow

```text
entry (bindFormatApi)
  inspect              resolve options ─ detect ─ adapter.inspect ─────────────────────▶ Inspection
  planEdit / planClean normalize ─ detect ─ adapter.plan* ─ PlanDraft ─ makeEditPlan ─▶ EditPlan
  applyPlan            find adapter ─ check plan identity ─ re-plan ─ compare ─ adapter.apply
                       ─ output checks ─ adapter.verifyWrite ──────────────────────────▶ WriteResult
```

- `inspect` resolves options and input limits, calls `adapter.detect`, then returns `adapter.inspect`.
- `planEdit` and `planClean` resolve and normalize the request and options in `core/planning/plan.ts`, detect the adapter, call its planning hook, and wrap the returned `PlanDraft` with `makeEditPlan`. The wrapper adds plan identity (`kind`, `format`, `inputDigest`, `libraryVersion`, `planVersion`), the normalized request, and the resolved options, turns limit violations into blockers, and computes `planDigest`.
- `applyPlan` finds the adapter by `plan.format`, rejects a plan whose version, format, library version, or input digest does not match, and re-runs planning from the same input, request, and options. The fresh plan must equal the supplied plan. Blockers, missing acknowledgements for required effects, and output limits stop the write with a failed `Result`; otherwise `adapter.apply` runs, the binder checks the returned buffer (new allocation, unchanged input, limits), optional `adapter.verifyWrite` runs, and the call returns `{output, report}`.

Read `core/planning/api.ts` for the exact checks; adapters do not repeat them. Three consequences shape adapter code:

- **Planning is deterministic.** The same input, request, options, and library version must produce the same plan, so planning never reads a clock, locale, random source, or environment.
- **`apply` receives the freshly derived plan.** It owns the format's validation, output construction, and `ApplyDraft` (`output` plus `report`).
- **`verifyWrite` re-reads the output** and checks the intended change and preserved content. When an adapter omits it, the binder still checks input immutability, buffer allocation, and limits.

## Adapter contract

`FormatAdapter` (`core/contracts/adapter.ts`) has `id`, `mimeType`, `detect`, `inspect`, optional `planEdit`, optional `planClean`, `apply`, and optional `verifyWrite`. Hooks may be sync or async (`MaybePromise`); the public API is always async. A missing `planEdit` or `planClean` yields `OPERATION_UNSUPPORTED`.

A planning hook returns a `PlanDraft`: `operations`, `plannedRemoved`, `plannedRetained`, `effects`, `diagnostics`, `blockers`, and optional byte estimates (`addedMetadataBytes`, `projectedOutputBytes`). The binder turns that draft into the plan; an adapter does not build an `EditPlan`. `formats/jpeg/adapter.ts` shows a complete wiring: `inspectJpeg`, `planJpegEdit`, `applyJpegEdit`, `verifyJpegEdit`, `planJpegClean`, and `applyJpegClean`.

## Inspection vocabulary

Inspection has two layers, and an adapter fills both through `ImageInspectionDraft` (`image/inspection/draft.ts`) for image formats:

- **Entry** — one item as the file stores it: its `family` and `key`, `raw` value, `role` (metadata, interpretation, structure, or provenance), editability, and diagnostics. Entries are the factual layer and also cover items that have no field yet.
- **Occurrence** — one place where a semantic field's value is realized. It references the entries that carry it, has a typed `value` and state, and may be editable and deletable. A `FieldView` groups the occurrences of one `FieldId` and reports `disagreement` when copies differ; copies and conflicts are separate occurrences.

`Inspection` also carries `format`, `subjects`, `resources`, `entries`, `proofs`, `diagnostics`, and `capabilities`. `SubjectView` describes a subject — the root file, an embedded image, an attachment, or another kind — with its own fields and optionally its own format and capabilities. `resources` list previews, pages, fonts, attachments, and embedded images. `ProofInfo` records claims and certificates; its `verification` is always `'not-performed'` — the model reports a claim, not a truth verdict. `FormatCapabilities` declares the format's supported operations and per-field read/add/edit/delete; keep those claims aligned with the implementation and tests.

## Field registry owns semantics

`core/fields/registry.ts` is the vocabulary every adapter reports through. A `FieldDefinition` states the field's value kind, unit or code scheme, image add policy and primary family, document mappings, and EXIF/XMP/IPTC homes (`ExifMapping`, `XmpMapping`, `IptcMapping`). `FieldId` is derived from it; document custom ids follow `document.custom.*`.

Shared image code turns decoded family values into field occurrences using those mappings: `image/exif/read.ts`, `image/xmp/read.ts`, `image/iptc/read.ts`, and the value decoding in `image/values/decode.ts`. A new field or home is a registry change, with a value-layer change when the value shape is new — not a private mapping table inside a format.

## JPEG path

- **Inspect** — `inspectJpeg` (`formats/jpeg/inspect/jpeg.ts`) parses the marker stream with `container/parse.ts`; the `carriers/*` modules read each metadata home (EXIF, XMP, IPTC, COM, ICC, MPF, APP13, C2PA, unknown APPn) into an `ImageInspectionDraft`. Image readers add field occurrences, and `inspectJpegUnit` returns the `Inspection`.
- **Edit** — `planJpegEdit` and `applyJpegEdit` (`formats/jpeg/edit/operations.ts`) delegate to `edit/plan.ts` and `edit/apply.ts`. Planning resolves the normalized request against inspected occurrences and add homes and returns a `PlanDraft`; apply compiles it with the EXIF, XMP, IPTC, thumbnail, and proof helpers, assembles new bytes through `edit/assemble.ts` and `container/write.ts`, and `verifyJpegEdit` re-inspects the result.
- **Clean** — `planJpegClean` and `applyJpegClean` (`formats/jpeg/clean/operation.ts`) decide what must remain for validity, rendering, and interpretation, remove the rest, and verify the output; `clean/*` holds the per-carrier rules.

The codecs under `src/codecs/*` supply the family engines those phases call; `src/image/*` supplies behavior shared with future image formats.

## Reading the model in code

Start at `formats/jpeg/adapter.ts` and follow its imports. The plan and apply checks are in `core/planning/api.ts`; the shapes are in `core/contracts/model.ts` and `core/contracts/adapter.ts`. [Architecture](architecture.md) says where a new piece belongs.
