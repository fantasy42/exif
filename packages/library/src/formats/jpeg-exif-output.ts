import type {TiffBuildChild, TiffBuildIfd} from '../codecs/exif-tiff.ts';
import type {Limits, Result} from '../core/model.ts';
import type {ExifIfdKind} from '../core/registry.ts';
import type {CompiledExifEdits} from './jpeg-exif-compile.ts';

import {buildTiff, parseTiff} from '../codecs/exif-tiff.ts';
import {
  TIFF_POINTER_TAGS,
  TIFF_ROLE_BY_POINTER,
} from '../codecs/exif-tiff-types.ts';
import {errorResult, ok} from '../core/result.ts';

function pointerTagForKind(kind: ExifIfdKind): number | undefined {
  for (const [tag, role] of TIFF_ROLE_BY_POINTER) {
    if (role === kind && role !== 'subifd') {
      return tag;
    }
  }
  return undefined;
}

export function isEmptyExifTiff(
  tiffBytes: Uint8Array,
  limits: Limits
): Result<boolean> {
  const parsed = parseTiff(tiffBytes, limits);
  if (!parsed.ok) {
    return parsed;
  }
  const empty = parsed.value.ifds.every((ifd) =>
    ifd.entries.every((entry) => TIFF_POINTER_TAGS.has(entry.tag))
  );
  return ok(empty);
}

export function buildNewExifTiff(
  edits: CompiledExifEdits,
  limits: Limits
): Result<Uint8Array> {
  const entriesFor = (kind: ExifIfdKind) =>
    (edits.newCarrierEntries.get(kind) ?? []).map((atom) => ({
      tag: atom.tag,
      type: atom.type,
      valueBytes: atom.valueBytes,
    }));
  const children: Array<TiffBuildChild> = [];
  for (const [kind, atoms] of edits.newCarrierEntries) {
    if (kind === 'ifd0' || atoms.length === 0) {
      continue;
    }
    const pointerTag = pointerTagForKind(kind);
    if (pointerTag === undefined) {
      return errorResult(
        'TIFF_BUILD_INVALID',
        `EXIF field kind ${kind} cannot be a child IFD.`
      );
    }
    const child: TiffBuildIfd = {entries: entriesFor(kind)};
    children.push({tag: pointerTag, ifd: child});
  }
  const root: TiffBuildIfd = {
    entries: entriesFor('ifd0'),
    ...(children.length === 0 ? null : {children}),
  };
  return buildTiff(root, {limits});
}
