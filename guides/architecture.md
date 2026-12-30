# Architecture

Use this page when you add, move, rename, or split a source module; change an import boundary, a public entry, or adapter wiring; or add a format. [Concepts](concepts.md) explains the runtime model these modules implement; [Conventions](conventions.md) covers how they are written.

The layer matrix, family-index rule, entry isolation, and value-import acyclicity are enforced by `test/architecture.test.ts`; the public entry contract is enforced by the package exports and contract tests. Change the architecture check only when the boundary itself changes deliberately. The remaining placement and naming guidance is the house default: follow it unless the code gives a reason to differ.

## Source map

```text
packages/library/src/
  index.ts images.ts documents.ts version.ts

  core/
    contracts/   public model, Result, diagnostics, adapter contract
    fields/      field ids and declarative EXIF/XMP/IPTC mappings
    values/      typed-value semantics, validation and conversion
    planning/    request validation, plans, plan identity, API binder
    primitives/  bytes, canonical JSON, hashing, ids, limits

  codecs/
    c2pa/ cbor/ der/ exif-tiff/ icc/ iptc/ jumbf/ opc/ x509/ xml/ xmp/ zip/

  image/
    inspection/ exif/ xmp/ iptc/ values/

  formats/
    image-adapters.ts     image adapter set
    document-adapters.ts  document adapter set
    jpeg/
      index.ts adapter.ts
      container/            markers, parse, splice, write
      carriers/             carrier mechanics by owned metadata home
      inspect/ edit/ clean/ phase orchestration and policy
```

## Layers and imports

| Source                   | May import                                |
| ------------------------ | ----------------------------------------- |
| `core`                   | `core`, `version.ts`                      |
| `codecs`                 | `codecs`, `core`                          |
| `image`                  | `image`, `codecs`, `core`                 |
| `formats/<format>`       | its own folder, `image`, `codecs`, `core` |
| format adapter manifests | format folders, `image`, `core`           |
| public entries           | `core`, format adapter manifests          |

- Imports may cross a layer boundary only downward. They never point upward.
- Imports within a layer are allowed where the ownership is real. C2PA consumes JUMBF, CBOR and X.509; XMP consumes XML. Do not flatten those dependencies into one folder to avoid an intra-layer import.
- Different `formats/<format>` folders never import each other. A document format consumes the image adapter set for embedded images; it does not import an image format folder.
- Value-import cycles are invalid. Type-only cycles are allowed where the type model needs them; the architecture check follows the value-import graph.

## Ownership rules

- **Core** owns the public model, the semantic field registry, typed values, limits, planning, and primitives. It may own declarative EXIF/XMP/IPTC mapping data because the field registry needs it. It imports no codecs, image support, or formats and contains no container parser.
- **Codecs** own reusable engines that are independent of the supported container formats: metadata families (EXIF/TIFF, XMP, IPTC-IIM, Photoshop IRB, ICC, XML, CBOR, DER, X.509, JUMBF/COSE, C2PA) and shared archive or package structures (ZIP, OPC). A codec knows no JPEG, PNG, PDF, DOCX, XLSX, or PPTX layout.
- **Image** owns semantics shared by image adapters: image capability and inspection assembly, image-field value decoding, and image-field mappings to EXIF/XMP/IPTC. It knows fields and codecs, not containers.
- **Formats** own one container format each: marker and chunk structure, carrier mechanics, capabilities, and the inspect/edit/clean policies for that format. If code cannot be reused by another container without change, it stays in the format folder.
- **Entries** bind an adapter set to the four public functions. They contain no format detection, policy, or adapter logic.

Container-specific details belong in the format folder, not in a codec. The JPEG marker parser and ICC chunk reassembly, for example, live under `formats/jpeg`.

## Placement

| What the code owns                                             | Where it lives                                              |
| -------------------------------------------------------------- | ----------------------------------------------------------- |
| Public types, Result, diagnostics, adapter contract            | `core/contracts`                                            |
| Field ids and declarative family mappings                      | `core/fields`                                               |
| Typed-value units, dates, numbers, text, coordinates, codes    | `core/values`                                               |
| Request normalization, planning, plan identity, API binding    | `core/planning`                                             |
| Generic bytes, JSON, hashes, ids, budgets                      | `core/primitives`                                           |
| A metadata family or package structure independent of a format | `codecs/<family>`                                           |
| Image-field behavior shared by image formats                   | `image/<subject>`                                           |
| A container, its carriers, or one phase of its adapter         | `formats/<format>/<subject>`                                |
| Adapter composition                                            | `formats/image-adapters.ts`, `formats/document-adapters.ts` |

Helper code starts local. Promote it to a named module in the same domain when that domain uses it more than once. Move it to a lower shared layer only when an independent domain needs the same behavior. Merge only implementations with the same contract; a similar helper with different null handling, error, or encoding behavior is not the same helper.

Name the owner instead of creating a generic `utils/`, `common/`, `helpers/`, `misc/`, or `support/` folder: bytes and hashes belong to `core/primitives`, value behavior to `core/values`, and format mechanics to the format folder.

## Naming and boundaries

- Folder names name the subject; file names name the role. Examples: `codecs/exif-tiff/edit.ts`, `image/exif/read.ts`, `formats/jpeg/carriers/icc.ts`, `formats/jpeg/edit/plan.ts`.
- Omit the folder name from its files when the folder already supplies it. Prefer `packet.ts`, `edit.ts`, and `parse.ts` inside `codecs/xmp` over `xmp-packet.ts`.
- Create an `index.ts` only where another folder imports that folder as one API. Codec families and image subdomains expose their `index.ts` as the boundary other families import through; callers inside the same family import the owning file directly. Core modules are imported by file, except the value-codec boundary at `core/values/index.ts`.
- Keep index files as re-exports. Do not add a package-wide internal barrel that hides the dependency graph.
- After a move, remove the old shim or re-export. A compatibility re-export at an internal path keeps the ownership problem alive.
- Name a function for what it does or returns, and a predicate with `is` or `has`. See [Conventions](conventions.md).

## Entry points and adapters

- `formats/image-adapters.ts` lists image adapters. `formats/document-adapters.ts` lists document adapters. A new format is added to exactly one list.
- `index.ts` combines both sets. `images.ts` receives only the image set. `documents.ts` receives image and document sets so a document can handle embedded images.
- Each entry receives the four public functions from `bindFormatApi` in `core/planning/api.ts`. Adapter lists are passed in; the binder and entries do not import a format directly.
- The public API remains three entries and four functions. Do not add a public subpath per format or export parser internals.
- `formats/jpeg/index.ts` is an internal adapter boundary, not a package subpath.
- Re-export the same public model types from every entry. Runtime functions alone do not preserve the typed entry contract.

## Format folder shape

```text
formats/<format>/
  index.ts       internal adapter boundary
  adapter.ts     FormatAdapter implementation
  container/     the format's bytes: structure, parse, splice, write
  carriers/      metadata-carrier mechanics used by this format
  inspect/       inspection orchestration and capability policy
  edit/          plan, compile, apply, verify
  clean/         clean plan, apply, verify
```

Create only the folders and files a format needs. A folder is a subject, not a quota. Keep carrier mechanics in `carriers/` and phase policy in the phase folder; when two phases share a helper, place it with the shared owner instead of copying it into both phases.

## Adding a format

The behavior contract — supported operations, fields and families, editable and removable homes, clean and proof policy, unsupported variants — comes from the task, not from this guide. JPEG is the worked example: `formats/jpeg/` and `test/formats/jpeg/`.

1. Read [Concepts](concepts.md) for the adapter and plan contract.
2. Create `src/formats/<format>/` with only the folders it needs and re-export the adapter from its `index.ts`; see [Format folder shape](#format-folder-shape).
3. Add the adapter to exactly one manifest; see [Entry points and adapters](#entry-points-and-adapters).
4. Put shared additions at their owner: a new field and its family homes in `core/fields/registry.ts`, new value behavior in `core/values`, a missing family engine in `codecs/<family>`, and the new format id in `FormatId` (`core/contracts/model.ts`). Keep the four public function signatures and the shapes of `Inspection`, `EditPlan`, and `WriteResult` unchanged.
5. Add adapter tests under `test/formats/<format>/` and test-only builders under `test/support/<format>/`; [Testing](testing.md) owns test content, fixtures, and commands.

Done when the adapter is registered in one manifest, the public entry contract is unchanged, every capability claimed in `Inspection.capabilities` is implemented and exercised, and the repository and applicable verification gates pass.

## Tests

Tests follow layer and format ownership, not one-to-one file mirroring. [Testing](testing.md) owns their content, placement, fixtures, and commands.
