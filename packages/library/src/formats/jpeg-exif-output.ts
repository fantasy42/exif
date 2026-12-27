import type {TiffBuildChild, TiffBuildIfd} from '../codecs/exif-tiff.ts';
import type {JpegFile} from '../codecs/jpeg-types.ts';
import type {Limits, Result} from '../core/model.ts';
import type {ExifIfdKind} from '../core/registry.ts';
import type {CompiledExifEdits} from './jpeg-exif-compile.ts';
import type {RootExifCarrier} from './jpeg-exif-carriers.ts';

import {buildTiff, editTiffGraph, parseTiff} from '../codecs/exif-tiff.ts';
import {
  TIFF_POINTER_TAGS,
  TIFF_ROLE_BY_POINTER,
} from '../codecs/exif-tiff-types.ts';
import {
  JPEG_MARKER_APP1,
  MAX_JPEG_SEGMENT_PAYLOAD,
} from '../codecs/jpeg-types.ts';
import {spliceJpeg} from '../codecs/jpeg-write.ts';
import {errorResult, ok} from '../core/result.ts';
import {startsWithBytes} from './jpeg-carrier-types.ts';
import {JFIF_HEADER} from './jpeg-misc-carriers.ts';

const EXIF_HEADER = new TextEncoder().encode('Exif\u0000\u0000');

function concatBytes(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const output = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    output.set(part, cursor);
    cursor += part.byteLength;
  }
  return output;
}

function pointerTagForKind(kind: ExifIfdKind): number | undefined {
  for (const [tag, role] of TIFF_ROLE_BY_POINTER) {
    if (role === kind && role !== 'subifd') {
      return tag;
    }
  }
  return undefined;
}

function isEmptyExifTiff(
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

function buildNewExifTiff(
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

export function buildJpegExifOutput(input: {
  input: Uint8Array;
  jpeg: JpegFile;
  carriers: ReadonlyArray<RootExifCarrier>;
  compiled: CompiledExifEdits;
  limits: Limits;
}): Result<Uint8Array> {
  const {input: bytes, jpeg, carriers, compiled, limits} = input;
  const edits: Array<
    | {op: 'replace'; index: number; payload: Uint8Array}
    | {op: 'remove'; index: number}
    | {op: 'insert'; beforeIndex: number; marker: number; payload: Uint8Array}
  > = [];
  if (compiled.newCarrierEntries.size > 0 && carriers.length > 0) {
    return errorResult(
      'TIFF_EDIT_INVALID',
      'Refusing to create a second EXIF APP1 while an EXIF carrier already exists.'
    );
  }
  for (const [ordinal, carrierEdits] of compiled.existing) {
    const carrier = carriers.find((candidate) => candidate.ordinal === ordinal);
    if (!carrier || !carrier.graph) {
      return errorResult(
        'TIFF_INVALID',
        `EXIF carrier ${ordinal} is missing or invalid.`
      );
    }
    const edited = editTiffGraph(
      carrier.graph,
      carrierEdits.edits,
      {
        additions: carrierEdits.additions,
        removals: carrierEdits.removals,
      },
      limits
    );
    if (!edited.ok) {
      return edited;
    }
    const empty = isEmptyExifTiff(edited.value, limits);
    if (!empty.ok) {
      return errorResult(
        'TIFF_WRITE_INVALID',
        `Edited EXIF block does not re-parse: ${empty.error.message}`
      );
    }
    if (empty.value) {
      edits.push({op: 'remove', index: carrier.markerIndex});
      continue;
    }
    const payload = concatBytes([EXIF_HEADER, edited.value]);
    if (payload.byteLength > MAX_JPEG_SEGMENT_PAYLOAD) {
      return errorResult(
        'METADATA_TOO_LARGE',
        `EXIF APP1 payload is ${payload.byteLength} bytes; the JPEG limit is ${MAX_JPEG_SEGMENT_PAYLOAD}.`
      );
    }
    edits.push({op: 'replace', index: carrier.markerIndex, payload});
  }
  if (compiled.newCarrierEntries.size > 0) {
    const tiff = buildNewExifTiff(compiled, limits);
    if (!tiff.ok) {
      return tiff;
    }
    const payload = concatBytes([EXIF_HEADER, tiff.value]);
    if (payload.byteLength > MAX_JPEG_SEGMENT_PAYLOAD) {
      return errorResult(
        'METADATA_TOO_LARGE',
        `EXIF APP1 payload is ${payload.byteLength} bytes; the JPEG limit is ${MAX_JPEG_SEGMENT_PAYLOAD}.`
      );
    }
    let beforeIndex = 1;
    const first = jpeg.markers[1];
    if (
      first &&
      first.marker === 0xe0 &&
      first.hasLength &&
      startsWithBytes(first.payload, JFIF_HEADER)
    ) {
      beforeIndex = 2;
    }
    edits.push({
      op: 'insert',
      beforeIndex,
      marker: JPEG_MARKER_APP1,
      payload,
    });
  }
  if (edits.length === 0) {
    return ok(bytes.slice());
  }
  return spliceJpeg(bytes, edits, limits);
}
