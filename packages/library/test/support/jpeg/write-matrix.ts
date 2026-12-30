import type {XmpBuildProperty} from '../../../src/codecs/xmp/index.ts';
import type {ValueInput} from '../../../src/core/contracts/model.ts';
import type {
  FieldDefinition,
  XmpMapping,
} from '../../../src/core/fields/registry.ts';

import {
  IPTC_IIM_RESOURCE_ID,
  serializeIptcIim,
  serializePhotoshopIrb,
} from '../../../src/codecs/iptc/index.ts';
import {buildXmpPacket} from '../../../src/codecs/xmp/index.ts';
import {XMP_NAMESPACES} from '../../../src/core/fields/registry.ts';
import {PHOTOSHOP_APP13_HEADER} from '../../../src/formats/jpeg/carriers/photoshop.ts';
import {
  parseJpeg,
  spliceJpeg,
} from '../../../src/formats/jpeg/container/index.ts';
import {
  JPEG_MARKER_APP0,
  JPEG_MARKER_APP1,
  JPEG_MARKER_APP13,
  JPEG_MARKER_COM,
  JPEG_MARKER_SOS,
} from '../../../src/formats/jpeg/container/types.ts';
import {IMAGE_FIELD_DEFINITIONS} from '../../../src/image/inspection/index.ts';
import {
  GPS_DATE_TIME_SAMPLE,
  IPTC_DATE_SAMPLE,
  SAMPLE_VALUES,
} from './write-samples.ts';

const encoder = new TextEncoder();

export const XMP_MATRIX_SAMPLES: Readonly<Record<string, ValueInput>> = {
  ...SAMPLE_VALUES,
  'gps.dateTime': GPS_DATE_TIME_SAMPLE,
  'lens.serialNumber': 'REPLACEMENT-LENS-9',
  'exposure.sceneType': {kind: 'code', scheme: 'exif.sceneType', code: '1'},
  'exposure.aperture': 11,
  'exposure.iso': 640,
  'lens.focalLength': 28,
  'lens.focalLength35mm': 105,
  'exposure.sceneCaptureType': {
    kind: 'code',
    scheme: 'exif.sceneCaptureType',
    code: '2',
  },
};

export function matrixSample(
  field: string,
  home: 'xmp' | 'iptc' | 'com'
): ValueInput {
  if (field === 'date.created' && home === 'iptc') {
    return IPTC_DATE_SAMPLE;
  }
  const sample = XMP_MATRIX_SAMPLES[field];
  if (sample === undefined) {
    throw new Error(`No matrix sample exists for ${field}.`);
  }
  return sample;
}

interface MatrixSeed {
  text: string;
  items?: Array<string>;
}

const XMP_SEEDS: Readonly<Record<string, MatrixSeed>> = {
  'gps.latitude': {text: '48,51.498N'},
  'gps.longitude': {text: '2,17.67E'},
  'gps.altitude': {text: '355/10'},
  'camera.make': {text: 'Initial Matrix Make'},
  'camera.model': {text: 'Initial Matrix Model'},
  'camera.software': {text: 'Initial Matrix Software'},
  'lens.model': {text: 'Initial Matrix Lens Model'},
  'lens.make': {text: 'Initial Matrix Lens Make'},
  'camera.serialNumber': {text: 'INITIAL-MATRIX-SERIAL'},
  'exposure.shutterSpeed': {text: '1/100'},
  'exposure.aperture': {text: '2/1'},
  'exposure.iso': {text: '200', items: ['200']},
  'lens.focalLength': {text: '35/1'},
  'lens.focalLength35mm': {text: '50'},
  'exposure.whiteBalance': {text: '0'},
  'exposure.meteringMode': {text: '5'},
  'exposure.mode': {text: '1'},
  'exposure.digitalZoom': {text: '0/1'},
  'exposure.contrast': {text: '1'},
  'exposure.saturation': {text: '2'},
  'exposure.sharpness': {text: '1'},
  'exposure.sceneType': {text: 'Uncontrolled scene value'},
  'exposure.flash': {text: ''},
  'date.taken': {text: '2024-01-02T03:04:05+01:00'},
  'date.created': {text: '2024-01-02T03:04:05+01:00'},
  'date.modified': {text: '2024-01-02T04:05:06Z'},
  description: {text: 'Initial Matrix description'},
  author: {text: '', items: ['Initial Author A', 'Initial Author B']},
  copyright: {text: 'Initial Matrix copyright'},
  comment: {text: 'Initial Matrix comment'},
  'technical.colorSpace': {text: '1'},
  'technical.orientation': {text: '6'},
  'technical.xResolution': {text: '300/1'},
  'technical.yResolution': {text: '300/1'},
  'gps.dateTime': {text: '2024-01-02T03:04:05Z'},
  'lens.serialNumber': {text: 'INITIAL-MATRIX-LENS-SERIAL'},
  'exposure.sceneCaptureType': {text: 'Standard'},
};

export function isXmpCompanionMapping(
  field: string,
  mapping: XmpMapping
): boolean {
  if (field === 'gps.altitude') {
    return (
      mapping.namespace === XMP_NAMESPACES.exif &&
      mapping.localName === 'GPSAltitudeRef'
    );
  }
  if (field === 'technical.xResolution' || field === 'technical.yResolution') {
    return (
      mapping.namespace === XMP_NAMESPACES.tiff &&
      mapping.localName === 'ResolutionUnit'
    );
  }
  return false;
}

export function xmpMatrixMappings(): Array<{
  definition: FieldDefinition;
  mapping: XmpMapping;
}> {
  const mappings: Array<{definition: FieldDefinition; mapping: XmpMapping}> =
    [];
  for (const definition of IMAGE_FIELD_DEFINITIONS) {
    if (
      definition.id === 'technical.bitsPerChannel' ||
      definition.xmp === undefined
    ) {
      continue;
    }
    for (const mapping of definition.xmp) {
      if (isXmpCompanionMapping(definition.id, mapping)) {
        continue;
      }
      mappings.push({definition, mapping});
    }
  }
  return mappings;
}

const NAMESPACE_PREFIXES: Readonly<Record<string, string>> = {
  [XMP_NAMESPACES.dc]: 'dc',
  [XMP_NAMESPACES.exif]: 'exif',
  [XMP_NAMESPACES.exifEX]: 'exifEX',
  [XMP_NAMESPACES.tiff]: 'tiff',
  [XMP_NAMESPACES.xmp]: 'xmp',
};

export function buildXmpMatrixPacket(): Uint8Array {
  const properties: Array<XmpBuildProperty> = [
    {
      prefix: 'exif',
      namespaceUri: XMP_NAMESPACES.exif,
      localName: 'GPSAltitudeRef',
      kind: 'simple',
      text: '0',
    },
    {
      prefix: 'tiff',
      namespaceUri: XMP_NAMESPACES.tiff,
      localName: 'ResolutionUnit',
      kind: 'simple',
      text: '2',
    },
  ];
  let flashXml: string | undefined;
  for (const {definition, mapping} of xmpMatrixMappings()) {
    const seed = XMP_SEEDS[definition.id];
    if (seed === undefined) {
      throw new Error(`No matrix seed exists for ${definition.id}.`);
    }
    const prefix = NAMESPACE_PREFIXES[mapping.namespace];
    if (prefix === undefined) {
      throw new Error(`No matrix prefix exists for ${mapping.namespace}.`);
    }
    if (definition.id === 'exposure.flash') {
      flashXml =
        '<exif:Flash rdf:parseType="Resource"><exif:Fired>False</exif:Fired><exif:Return>2</exif:Return><exif:Mode>1</exif:Mode><exif:RedEyeMode>True</exif:RedEyeMode></exif:Flash>';
      continue;
    }
    if (
      definition.valueKind === 'text-list' ||
      mapping.localName === 'ISOSpeedRatings'
    ) {
      properties.push({
        prefix,
        namespaceUri: mapping.namespace,
        localName: mapping.localName,
        kind: 'seq',
        items: (seed.items ?? []).map((text) => ({text})),
      });
    } else {
      properties.push({
        prefix,
        namespaceUri: mapping.namespace,
        localName: mapping.localName,
        kind: 'simple',
        text: seed.text,
      });
    }
  }
  const built = buildXmpPacket(properties);
  if (!built.ok) {
    throw new Error(built.error.message);
  }
  if (flashXml === undefined) {
    return built.value;
  }
  const text = new TextDecoder().decode(built.value);
  const marker = '</rdf:Description>';
  const index = text.lastIndexOf(marker);
  if (index === -1) {
    throw new Error('Matrix XMP packet has no rdf:Description terminator.');
  }
  return encoder.encode(
    `${text.slice(0, index)}${flashXml}${text.slice(index)}`
  );
}

function concat(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const output = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    output.set(part, cursor);
    cursor += part.byteLength;
  }
  return output;
}

function insertBeforeSos(
  base: Uint8Array,
  segments: ReadonlyArray<{marker: number; payload: Uint8Array}>
): Uint8Array {
  const parsed = parseJpeg(base);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  const sosIndex = parsed.value.markers.findIndex(
    (marker) => marker.marker === JPEG_MARKER_SOS
  );
  const spliced = spliceJpeg(
    base,
    segments.map((segment) => ({
      op: 'insert' as const,
      beforeIndex: sosIndex,
      marker: segment.marker,
      payload: segment.payload,
    }))
  );
  if (!spliced.ok) {
    throw new Error(spliced.error.message);
  }
  return spliced.value;
}

function xmpStandardPayload(packet: Uint8Array): Uint8Array {
  return concat([encoder.encode('http://ns.adobe.com/xap/1.0/\0'), packet]);
}

function previewMetadataSegment(): Uint8Array {
  const datasets = serializeIptcIim([
    {record: 2, dataset: 55, data: encoder.encode('20240102')},
    {record: 2, dataset: 60, data: encoder.encode('030405+0100')},
    {record: 2, dataset: 80, data: encoder.encode('Initial IPTC Author')},
    {record: 2, dataset: 116, data: encoder.encode('Initial IPTC Copyright')},
    {record: 2, dataset: 120, data: encoder.encode('Initial IPTC Caption')},
  ]);
  if (!datasets.ok) {
    throw new Error(datasets.error.message);
  }
  const irb = serializePhotoshopIrb([
    {id: IPTC_IIM_RESOURCE_ID, name: '', data: datasets.value},
  ]);
  if (!irb.ok) {
    throw new Error(irb.error.message);
  }
  return concat([encoder.encode(PHOTOSHOP_APP13_HEADER), irb.value]);
}

export function buildMetadataMatrixFixture(base: Uint8Array): Uint8Array {
  const packet = buildXmpMatrixPacket();
  const xmpPayload = xmpStandardPayload(packet);
  const preview = insertBeforeSos(base, [
    {marker: JPEG_MARKER_APP1, payload: xmpPayload},
    {marker: JPEG_MARKER_APP13, payload: previewMetadataSegment()},
    {marker: JPEG_MARKER_COM, payload: encoder.encode('Initial preview COM')},
  ]);
  const jfxx = concat([encoder.encode('JFXX\0'), Uint8Array.of(0x10), preview]);
  return insertBeforeSos(base, [
    {marker: JPEG_MARKER_APP0, payload: jfxx},
    {marker: JPEG_MARKER_APP1, payload: xmpPayload},
  ]);
}
