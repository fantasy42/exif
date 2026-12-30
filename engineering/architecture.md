# Architecture

Use this page when you add, move, rename, or split source modules, change an import boundary, or wire an adapter.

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
- The `test/architecture.test.ts` check enforces the matrix, family-index usage, image-entry isolation, and acyclic value imports. Change it only when the boundary itself is being changed deliberately.

## Ownership rules

- **Core** owns the public model, the semantic field registry, typed values, limits, planning, and primitives. It may own declarative EXIF/XMP/IPTC mapping data because the field registry needs it. It imports no codecs, image support, or formats and contains no container parser.
- **Codecs** own complete metadata-family engines that do not depend on a container. EXIF/TIFF, XMP, IPTC-IIM, Photoshop IRB, ICC profiles, XML, ZIP, OPC, CBOR, DER, X.509, JUMBF/COSE and C2PA belong here.
- **Image** owns semantics shared by image adapters: image capability and inspection assembly, image-field value decoding, and image-field mappings to EXIF/XMP/IPTC. It knows fields and codecs, not containers.
- **Formats** own one container format each: marker and chunk structure, carrier mechanics, capabilities, and the inspect/edit/clean policies for that format. If code cannot be reused by another container without change, it stays in the format folder.
- **Entries** bind an adapter set to the four public functions. They contain no format detection, policy, or adapter logic.

Container-specific details do not leak into a codec. JPEG ICC chunk reassembly, the Photoshop APP13 header, and the JPEG marker parser live under `formats/jpeg`, not under `codecs/`.

## Placement

| What the code owns                                          | Where it lives                                              |
| ----------------------------------------------------------- | ----------------------------------------------------------- |
| Public types, Result, diagnostics, adapter contract         | `core/contracts`                                            |
| Field ids and declarative family mappings                   | `core/fields`                                               |
| Typed-value units, dates, numbers, text, coordinates, codes | `core/values`                                               |
| Request normalization, planning, plan identity, API binding | `core/planning`                                             |
| Generic bytes, JSON, hashes, ids, budgets                   | `core/primitives`                                           |
| A metadata family independent of a container                | `codecs/<family>`                                           |
| Image-field behavior shared by image formats                | `image/<subject>`                                           |
| A container, its carriers, or one phase of its adapter      | `formats/<format>/<subject>`                                |
| Adapter composition                                         | `formats/image-adapters.ts`, `formats/document-adapters.ts` |

Helper code starts local. Promote it to a named module in the same domain when that domain uses it more than once. Move it to a lower shared layer only when an independent domain needs the same behavior. Merge only implementations with the same contract; a similar helper with different null handling, error, or encoding behavior is not the same helper.

There is no generic `utils/`, `common/`, `helpers/`, `misc/`, or `support/` folder. Name the owner instead: bytes and hashes belong to `core/primitives`, value behavior to `core/values`, and format mechanics to the format folder.

## Naming and boundaries

- The folder names the subject; the file names the role. Examples: `codecs/exif-tiff/edit.ts`, `image/exif/read.ts`, `formats/jpeg/carriers/icc.ts`, `formats/jpeg/edit/plan.ts`.
- Omit the folder name from its files when the folder already supplies it. Use `packet.ts`, `edit.ts`, and `parse.ts` inside `codecs/xmp`, not `xmp-packet.ts`.
- Create an `index.ts` only where another folder imports that folder as one API. Codec families and image subdomains expose their `index.ts` to other layers; callers inside the same subdomain import the owning file directly. Core modules are imported by file, except the value-codec boundary at `core/values/index.ts`.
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

Create only the folders and files a format needs. A folder is a subject, not a quota. Keep carrier mechanics in `carriers/` and phase policy in the phase folder; when two phases share a helper, place it with the shared owner instead of copying it into both phases. See [Adding a format](adding-a-format.md).

## Tests and docs

- Tests follow layer and format ownership, not one-to-one file mirroring. See [Testing](testing.md).
- This page and the other files under `engineering/` are self-contained. Local notes under `docs/` are untracked and may be absent; do not make tracked code or docs depend on them.
