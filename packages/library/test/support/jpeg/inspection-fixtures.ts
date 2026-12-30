import {readFileSync} from 'node:fs';
import {join} from 'node:path';

import {
  buildTiff,
  encodeTiffNumbers,
} from '../../../src/codecs/exif-tiff/index.ts';
import {
  encodeTiffAscii,
  encodeTiffRationals,
} from '../../../src/codecs/exif-tiff/values.ts';
import {
  IPTC_IIM_RESOURCE_ID,
  serializeIptcIim,
  serializePhotoshopIrb,
  withIptcUtf8Declaration,
} from '../../../src/codecs/iptc/index.ts';
import {
  buildXmpPacket,
  splitExtendedXmp,
} from '../../../src/codecs/xmp/index.ts';
import {XMP_NAMESPACES} from '../../../src/core/fields/registry.ts';
import {PHOTOSHOP_APP13_HEADER} from '../../../src/formats/jpeg/carriers/photoshop.ts';
import {
  parseJpeg,
  spliceJpeg,
} from '../../../src/formats/jpeg/container/index.ts';
import {
  JPEG_MARKER_APP1,
  JPEG_MARKER_APP2,
  JPEG_MARKER_APP13,
} from '../../../src/formats/jpeg/container/types.ts';
import {buildSliceJpeg} from './slice.ts';
import {buildMetadataMatrixFixture} from './write-matrix.ts';

const FIXTURE_FILES = join(
  import.meta.dirname,
  '..',
  '..',
  'fixtures',
  'files'
);
const encoder = new TextEncoder();

function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURE_FILES, name)));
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

function uint32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}

function uint32Little(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function photometricThumbnail(jpeg: Uint8Array): Uint8Array {
  const header = new Uint8Array(28);
  const view = new DataView(header.buffer);
  view.setUint32(0, 1, false);
  view.setUint32(4, 64, false);
  view.setUint32(8, 48, false);
  view.setUint32(12, 64 * 3, false);
  view.setUint32(16, jpeg.byteLength, false);
  view.setUint32(20, jpeg.byteLength, false);
  view.setUint16(24, 24, false);
  view.setUint16(26, 1, false);
  return concat([header, jpeg]);
}

function xmpStandard(
  properties: Parameters<typeof buildXmpPacket>[0]
): Uint8Array {
  const packet = buildXmpPacket(properties);
  if (!packet.ok) {
    throw new Error(packet.error.message);
  }
  return concat([
    encoder.encode('http://ns.adobe.com/xap/1.0/\0'),
    packet.value,
  ]);
}

function xmpExtendedPacket(): Uint8Array {
  const body = [
    '<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>',
    '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
    '<rdf:Description rdf:about=""',
    ' xmlns:tiff="http://ns.adobe.com/tiff/1.0/"',
    ' xmlns:exif="http://ns.adobe.com/exif/1.0/"',
    ' xmlns:dc="http://purl.org/dc/elements/1.1/">',
    '<tiff:Make>Extended XMP Make</tiff:Make>',
    '<dc:description><rdf:Alt><rdf:li xml:lang="x-default">Extended description</rdf:li><rdf:li xml:lang="fr">Description francaise</rdf:li></rdf:Alt></dc:description>',
    '<dc:creator><rdf:Seq><rdf:li>Ext Author A</rdf:li><rdf:li>Ext Author B</rdf:li></rdf:Seq></dc:creator>',
    '<exif:ExposureTime>1/250</exif:ExposureTime>',
    '<exif:FNumber>4/1</exif:FNumber>',
    '<exif:ISOSpeedRatings><rdf:Seq><rdf:li>400</rdf:li></rdf:Seq></exif:ISOSpeedRatings>',
    '<exif:WhiteBalance>0</exif:WhiteBalance>',
    '<exif:MeteringMode>5</exif:MeteringMode>',
    '<exif:ExposureMode>1</exif:ExposureMode>',
    '<exif:Contrast>1</exif:Contrast>',
    '<exif:Saturation>2</exif:Saturation>',
    '<exif:Sharpness>1</exif:Sharpness>',
    '<exif:SceneType>1</exif:SceneType>',
    '<exif:ColorSpace>1</exif:ColorSpace>',
    '<exif:FocalLength>50/1</exif:FocalLength>',
    '<exif:FocalLengthIn35mmFilm>75</exif:FocalLengthIn35mmFilm>',
    '<exif:DigitalZoomRatio>0/1</exif:DigitalZoomRatio>',
    '<exif:GPSTimeStamp>2024-01-02T03:04:05Z</exif:GPSTimeStamp>',
    '<exif:GPSLatitude>48,51.498N</exif:GPSLatitude>',
    '<exif:GPSLongitude>2,17.67E</exif:GPSLongitude>',
    '<exif:GPSAltitude>355/10</exif:GPSAltitude>',
    '<exif:GPSAltitudeRef>0</exif:GPSAltitudeRef>',
    '<exif:Flash rdf:parseType="Resource"><exif:Fired>True</exif:Fired><exif:Return>3</exif:Return><exif:Mode>3</exif:Mode><exif:Function>True</exif:Function><exif:RedEyeMode>False</exif:RedEyeMode></exif:Flash>',
    '<tiff:Orientation>6</tiff:Orientation>',
    '<tiff:XResolution>300/1</tiff:XResolution>',
    '<tiff:YResolution>300/1</tiff:YResolution>',
    '<tiff:ResolutionUnit>2</tiff:ResolutionUnit>',
    '<tiff:BitsPerSample><rdf:Seq><rdf:li>8</rdf:li><rdf:li>8</rdf:li><rdf:li>8</rdf:li></rdf:Seq></tiff:BitsPerSample>',
    '<exif:DateTimeOriginal>2024-01-02T03:04:05+01:00</exif:DateTimeOriginal>',
    '<xmp:ModifyDate xmlns:xmp="http://ns.adobe.com/xap/1.0/">2024-01-02T04:05:06Z</xmp:ModifyDate>',
    '</rdf:Description></rdf:RDF></x:xmpmeta>',
    ' '.repeat(70_000),
    '<?xpacket end="w"?>',
  ].join('');
  return encoder.encode(body);
}

function extendedXmpSegments(guid: string): Array<Uint8Array> {
  const packet = xmpExtendedPacket();
  const chunks = splitExtendedXmp(guid, packet, 65_458);
  if (!chunks.ok) {
    throw new Error(chunks.error.message);
  }
  return chunks.value.map((chunk) =>
    concat([
      encoder.encode('http://ns.adobe.com/xmp/extension/\0'),
      encoder.encode(guid),
      uint32(chunk.totalLength),
      uint32(chunk.offset),
      chunk.data,
    ])
  );
}

function photoshopSegment(): Uint8Array {
  const iptcDatasets = withIptcUtf8Declaration([
    {record: 2, dataset: 80, data: encoder.encode('PS Author One')},
    {record: 2, dataset: 80, data: encoder.encode('PS Author Two')},
    {record: 2, dataset: 120, data: encoder.encode('PS Caption')},
    {record: 2, dataset: 116, data: encoder.encode('PS Copyright')},
    {record: 2, dataset: 55, data: encoder.encode('20240102')},
    {record: 2, dataset: 60, data: encoder.encode('030405+0100')},
  ]);
  const iptc = serializeIptcIim(iptcDatasets);
  if (!iptc.ok) {
    throw new Error(iptc.error.message);
  }
  const exifEntries = [
    {tag: 0x01_0f, type: 2, valueBytes: ascii('PS EXIF Make')},
    {tag: 0x01_0e, type: 2, valueBytes: ascii('PS EXIF description')},
    {
      tag: 0x01_12,
      type: 3,
      valueBytes: (() => {
        const encoded = encodeTiffNumbers(3, [6], 'little');
        if (!encoded.ok) {
          throw new Error(encoded.error.message);
        }
        return encoded.value;
      })(),
    },
  ];
  const exif = buildTiff({entries: exifEntries});
  if (!exif.ok) {
    throw new Error(exif.error.message);
  }
  const xmp = buildXmpPacket([
    {
      prefix: 'tiff',
      namespaceUri: 'http://ns.adobe.com/tiff/1.0/',
      localName: 'Make',
      kind: 'simple',
      text: 'PS XMP Make',
    },
    {
      prefix: 'dc',
      namespaceUri: 'http://purl.org/dc/elements/1.1/',
      localName: 'description',
      kind: 'alt',
      items: [{text: 'PS XMP description', lang: 'x-default'}],
    },
  ]);
  if (!xmp.ok) {
    throw new Error(xmp.error.message);
  }
  const thumbnail = buildSliceJpeg({make: 'PS Thumb Cam', orientation: 6});
  const irb = serializePhotoshopIrb([
    {id: 0x04_04, name: '', data: iptc.value},
    {id: 0x04_0c, name: '', data: photometricThumbnail(thumbnail)},
    {id: 0x04_22, name: '', data: exif.value},
    {id: 0x04_24, name: '', data: xmp.value},
    {
      id: 0x04_25,
      name: '',
      data: Uint8Array.from({length: 16}, (_, index) => index + 1),
    },
    {id: 0x12_34, name: 'Custom', data: encoder.encode('custom resource')},
  ]);
  if (!irb.ok) {
    throw new Error(irb.error.message);
  }
  return concat([encoder.encode('Photoshop 3.0\0'), irb.value]);
}

function ascii(value: string): Uint8Array {
  return encoder.encode(value);
}

function mpfTiff(records: ReadonlyArray<Uint8Array>): Uint8Array {
  const entries = [
    {
      tag: 0xb0_00,
      type: 7,
      valueBytes: Uint8Array.of(0x30, 0x31, 0x30, 0x30),
    },
    {
      tag: 0xb0_01,
      type: 4,
      valueBytes: uint32Little(records.length),
    },
    {
      tag: 0xb0_02,
      type: 7,
      valueBytes: concat(records),
    },
  ];
  const built = buildTiff({entries}, {byteOrder: 'little'});
  if (!built.ok) {
    throw new Error(built.error.message);
  }
  return built.value;
}

function mpfRecord(
  typeCode: number,
  length: number,
  start: number
): Uint8Array {
  const record = new Uint8Array(16);
  const view = new DataView(record.buffer);
  view.setUint32(0, typeCode, true);
  view.setUint32(4, length, true);
  view.setUint32(8, start, true);
  view.setUint16(12, 0, true);
  view.setUint16(14, 0, true);
  return record;
}

export function buildJpegCarrierFixture(): Uint8Array {
  const base = fixtureBytes('jpeg-baseline-plain.jpg');
  const parsed = parseJpeg(base);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  const sosIndex = parsed.value.markers.findIndex(
    (marker) => marker.marker === 0xda
  );
  if (sosIndex < 0) {
    throw new Error('Base JPEG has no SOS marker.');
  }
  const preview = buildSliceJpeg({make: 'MPF Preview Cam'});
  const auxiliary = buildSliceJpeg({make: 'MPF Aux Cam', orientation: 8});
  const placeholder = concat([
    encoder.encode('MPF\0'),
    mpfTiff([
      mpfRecord(0x03_00_00, 0, 0),
      mpfRecord(0x01_00_01, preview.byteLength, 0),
      mpfRecord(0x05_00_00, auxiliary.byteLength, 0),
    ]),
  ]);
  const standardXmp = xmpStandard([
    {
      prefix: 'tiff',
      namespaceUri: 'http://ns.adobe.com/tiff/1.0/',
      localName: 'Model',
      kind: 'simple',
      text: 'Standard XMP Model',
    },
    {
      prefix: 'dc',
      namespaceUri: 'http://purl.org/dc/elements/1.1/',
      localName: 'rights',
      kind: 'alt',
      items: [{text: 'Standard XMP Rights', lang: 'x-default'}],
    },
  ]);
  const extended = extendedXmpSegments('A1B2C3D4E5F60718293A4B5C6D7E8F90');
  const jfxx = concat([
    encoder.encode('JFXX\0'),
    Uint8Array.of(0x10),
    buildSliceJpeg({make: 'JFXX Cam', orientation: 3}),
  ]);
  const adobe = Uint8Array.of(
    0x41,
    0x64,
    0x6f,
    0x62,
    0x65,
    0,
    100,
    0,
    0,
    0,
    0,
    0
  );
  const edits: Array<
    | {
        op: 'insert';
        beforeIndex: number;
        marker: number;
        payload: Uint8Array;
      }
    | {op: 'replace'; index: number; payload: Uint8Array}
  > = [];
  const insert = (marker: number, payload: Uint8Array): void => {
    edits.push({op: 'insert', beforeIndex: sosIndex, marker, payload});
  };
  insert(0xe0, jfxx);
  insert(JPEG_MARKER_APP1, standardXmp);
  for (const chunk of extended) {
    insert(JPEG_MARKER_APP1, chunk);
  }
  insert(JPEG_MARKER_APP2, placeholder);
  insert(0xed, photoshopSegment());
  insert(0xee, adobe);
  insert(0xfe, encoder.encode('COM one'));
  insert(0xfe, encoder.encode('COM two'));
  insert(0xfe, Uint8Array.of(0x80, 0x81, 0x82));
  insert(0xe3, encoder.encode('VENDOR APP3'));
  const firstPass = spliceJpeg(base, edits);
  if (!firstPass.ok) {
    throw new Error(firstPass.error.message);
  }
  const firstParsed = parseJpeg(firstPass.value);
  if (!firstParsed.ok) {
    throw new Error(firstParsed.error.message);
  }
  const mpfMarker = firstParsed.value.markers.find(
    (marker) =>
      marker.marker === JPEG_MARKER_APP2 &&
      marker.hasLength &&
      marker.payload.byteLength >= 4 &&
      marker.payload[0] === 0x4d &&
      marker.payload[1] === 0x50 &&
      marker.payload[2] === 0x46 &&
      marker.payload[3] === 0
  );
  if (!mpfMarker) {
    throw new Error('Inserted MPF marker was not found.');
  }
  const mpfEndianStart = mpfMarker.payloadStart + 4;
  const previewStart = firstPass.value.byteLength;
  const auxiliaryStart = previewStart + preview.byteLength;
  const finalMpf = concat([
    encoder.encode('MPF\0'),
    mpfTiff([
      mpfRecord(0x03_00_00, 0, 0),
      mpfRecord(0x01_00_01, preview.byteLength, previewStart - mpfEndianStart),
      mpfRecord(
        0x05_00_00,
        auxiliary.byteLength,
        auxiliaryStart - mpfEndianStart
      ),
    ]),
  ]);
  const mpfMarkerIndex = firstParsed.value.markers.indexOf(mpfMarker);
  const replaced = spliceJpeg(firstPass.value, [
    {op: 'replace', index: mpfMarkerIndex, payload: finalMpf},
  ]);
  if (!replaced.ok) {
    throw new Error(replaced.error.message);
  }
  return concat([
    replaced.value,
    preview,
    auxiliary,
    encoder.encode('UNREFERENCED-TAIL'),
  ]);
}

export function buildMalformedExifFixture(): Uint8Array {
  const base = fixtureBytes('jpeg-baseline-exif-rich.jpg');
  const parsed = parseJpeg(base);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  const exifMarker = parsed.value.markers.find(
    (marker) =>
      marker.marker === JPEG_MARKER_APP1 &&
      marker.hasLength &&
      marker.payload.byteLength >= 6 &&
      marker.payload[0] === 0x45 &&
      marker.payload[1] === 0x78
  );
  if (!exifMarker) {
    throw new Error('Base EXIF APP1 was not found.');
  }
  const corrupted = base.slice();
  const tiffStart = exifMarker.payloadStart + 6;
  corrupted[tiffStart + 2] = 0;
  corrupted[tiffStart + 3] = 0;
  return corrupted;
}

export function buildMultiChunkIccFixture(): Uint8Array {
  const base = fixtureBytes('jpeg-baseline-exif-rich.jpg');
  const parsed = parseJpeg(base);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  const iccIndex = parsed.value.markers.findIndex(
    (marker) =>
      marker.marker === JPEG_MARKER_APP2 &&
      marker.hasLength &&
      marker.payload.byteLength > 14 &&
      new TextDecoder().decode(marker.payload.subarray(0, 12)) ===
        'ICC_PROFILE\0'
  );
  if (iccIndex < 0) {
    throw new Error('Rich fixture has no ICC_PROFILE APP2 marker.');
  }
  const icc = parsed.value.markers[iccIndex]!;
  const header = icc.payload.subarray(0, 12);
  const data = icc.payload.subarray(14);
  const half = Math.max(1, Math.floor(data.byteLength / 2));
  const firstPayload = concat([
    header,
    Uint8Array.of(1, 2),
    data.subarray(0, half),
  ]);
  const secondPayload = concat([
    header,
    Uint8Array.of(2, 2),
    data.subarray(half),
  ]);
  const firstPass = spliceJpeg(base, [
    {op: 'replace', index: iccIndex, payload: firstPayload},
  ]);
  if (!firstPass.ok) {
    throw new Error(firstPass.error.message);
  }
  const reparsed = parseJpeg(firstPass.value);
  if (!reparsed.ok) {
    throw new Error(reparsed.error.message);
  }
  const firstIndex = reparsed.value.markers.findIndex(
    (marker) =>
      marker.marker === JPEG_MARKER_APP2 &&
      marker.hasLength &&
      marker.payload.byteLength > 14 &&
      marker.payload[12] === 1 &&
      marker.payload[13] === 2
  );
  if (firstIndex < 0) {
    throw new Error('Split ICC first chunk was not found.');
  }
  const secondPass = spliceJpeg(firstPass.value, [
    {
      op: 'insert',
      beforeIndex: firstIndex + 1,
      marker: JPEG_MARKER_APP2,
      payload: secondPayload,
    },
  ]);
  if (!secondPass.ok) {
    throw new Error(secondPass.error.message);
  }
  return secondPass.value;
}

function encodeAscii(value: string): Uint8Array {
  const encoded = encodeTiffAscii(value);
  if (!encoded.ok) {
    throw new Error(encoded.error.message);
  }
  return encoded.value;
}

function encodeNumbers(
  type: number,
  values: ReadonlyArray<number>
): Uint8Array {
  const encoded = encodeTiffNumbers(type, values, 'little');
  if (!encoded.ok) {
    throw new Error(encoded.error.message);
  }
  return encoded.value;
}

function encodeRationals(
  values: ReadonlyArray<{numerator: number; denominator: number}>
): Uint8Array {
  const encoded = encodeTiffRationals(values, false, 'little');
  if (!encoded.ok) {
    throw new Error(encoded.error.message);
  }
  return encoded.value;
}

export function buildInvalidUnknownFixture(): Uint8Array {
  const base = fixtureBytes('jpeg-baseline-plain.jpg');
  const parsedBase = parseJpeg(base);
  if (!parsedBase.ok) {
    throw new Error(parsedBase.error.message);
  }
  const sosIndex = parsedBase.value.markers.findIndex(
    (marker) => marker.marker === 0xda
  );
  if (sosIndex < 0) {
    throw new Error('Base JPEG has no SOS marker.');
  }
  const tiff = buildTiff({
    entries: [
      {
        tag: 0x01_0f,
        type: 2,
        valueBytes: encodeAscii('Invalid Unknown Camera'),
      },
      {tag: 0x01_10, type: 2, valueBytes: encodeAscii('IU-1')},
      {tag: 0x01_12, type: 3, valueBytes: encodeNumbers(3, [99])},
      {tag: 0x01_31, type: 2, valueBytes: encodeAscii('Invalid Fixture Tool')},
      {tag: 0x01_32, type: 2, valueBytes: encodeAscii('not-a-date')},
      {
        tag: 0xc1_23,
        type: 2,
        valueBytes: encodeAscii('Unknown private tag token'),
      },
    ],
    children: [
      {
        tag: 0x87_69,
        ifd: {
          entries: [
            {
              tag: 0xa4_03,
              type: 3,
              valueBytes: encodeNumbers(3, [77]),
            },
            {
              tag: 0x92_07,
              type: 3,
              valueBytes: encodeNumbers(3, [255]),
            },
            {
              tag: 0xa3_01,
              type: 1,
              valueBytes: encodeNumbers(1, [7]),
            },
            {
              tag: 0xa0_01,
              type: 3,
              valueBytes: encodeNumbers(3, [999]),
            },
            {
              tag: 0x90_03,
              type: 2,
              valueBytes: encodeAscii('2024:99:99 25:61:61'),
            },
            {
              tag: 0x92_86,
              type: 7,
              valueBytes: concat([
                encoder.encode('ASCII\0\0\0'),
                ascii('Invalid fixture comment'),
              ]),
            },
          ],
        },
      },
      {
        tag: 0x88_25,
        ifd: {
          entries: [
            {
              tag: 0x00_02,
              type: 5,
              valueBytes: encodeRationals([
                {numerator: 48, denominator: 1},
                {numerator: 51, denominator: 1},
                {numerator: 29, denominator: 1},
              ]),
            },
          ],
        },
      },
    ],
  });
  if (!tiff.ok) {
    throw new Error(tiff.error.message);
  }
  const exifPayload = concat([encoder.encode('Exif\0\0'), tiff.value]);
  const xmp = buildXmpPacket([
    {
      prefix: 'exif',
      namespaceUri: XMP_NAMESPACES.exif,
      localName: 'WhiteBalance',
      kind: 'simple',
      text: 'Nonstandard prose',
    },
    {
      prefix: 'xmp',
      namespaceUri: XMP_NAMESPACES.xmp,
      localName: 'UnknownCustomProperty',
      kind: 'simple',
      text: 'Unknown XMP token',
    },
  ]);
  if (!xmp.ok) {
    throw new Error(xmp.error.message);
  }
  const iptc = serializeIptcIim([
    {record: 2, dataset: 120, data: ascii('Known caption')},
    {record: 2, dataset: 199, data: ascii('UNKNOWN-IPTC-DATASET')},
  ]);
  if (!iptc.ok) {
    throw new Error(iptc.error.message);
  }
  const irb = serializePhotoshopIrb([
    {id: IPTC_IIM_RESOURCE_ID, name: '', data: iptc.value},
  ]);
  if (!irb.ok) {
    throw new Error(irb.error.message);
  }
  const inserted = spliceJpeg(base, [
    {
      op: 'insert',
      beforeIndex: sosIndex,
      marker: JPEG_MARKER_APP1,
      payload: exifPayload,
    },
    {
      op: 'insert',
      beforeIndex: sosIndex,
      marker: JPEG_MARKER_APP1,
      payload: concat([
        encoder.encode('http://ns.adobe.com/xap/1.0/\0'),
        xmp.value,
      ]),
    },
    {
      op: 'insert',
      beforeIndex: sosIndex,
      marker: JPEG_MARKER_APP13,
      payload: concat([encoder.encode(PHOTOSHOP_APP13_HEADER), irb.value]),
    },
  ]);
  if (!inserted.ok) {
    throw new Error(inserted.error.message);
  }
  return inserted.value;
}

export function buildAdversarialFixture(): Uint8Array {
  const base = fixtureBytes('jpeg-baseline-plain.jpg');
  const parsedBase = parseJpeg(base);
  if (!parsedBase.ok) {
    throw new Error(parsedBase.error.message);
  }
  const sosIndex = parsedBase.value.markers.findIndex(
    (marker) => marker.marker === 0xda
  );
  if (sosIndex < 0) {
    throw new Error('Base JPEG has no SOS marker.');
  }
  const cyclicTiff = new Uint8Array(26);
  const view = new DataView(cyclicTiff.buffer);
  cyclicTiff[0] = 0x49;
  cyclicTiff[1] = 0x49;
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);
  view.setUint16(8, 1, true);
  view.setUint16(10, 0x01_0f, true);
  view.setUint16(12, 2, true);
  view.setUint32(14, 4, true);
  cyclicTiff.set(encoder.encode('ABC\0'), 18);
  view.setUint32(22, 8, true);
  const dtdPacket = encoder.encode(
    [
      '<?xml version="1.0"?>',
      '<!DOCTYPE x [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>',
      '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
      '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
      '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">',
      '<dc:description>&xxe;</dc:description>',
      '</rdf:Description></rdf:RDF></x:xmpmeta>',
    ].join('')
  );
  const fakeJumbf = new Uint8Array(24);
  const jumbfView = new DataView(fakeJumbf.buffer);
  jumbfView.setUint32(0, 0xff_ff_ff_ff, false);
  fakeJumbf.set(encoder.encode('jumb'), 4);
  const inserted = spliceJpeg(base, [
    {
      op: 'insert',
      beforeIndex: sosIndex,
      marker: JPEG_MARKER_APP1,
      payload: concat([encoder.encode('Exif\0\0'), cyclicTiff]),
    },
    {
      op: 'insert',
      beforeIndex: sosIndex,
      marker: JPEG_MARKER_APP1,
      payload: concat([
        encoder.encode('http://ns.adobe.com/xap/1.0/\0'),
        dtdPacket,
      ]),
    },
    {op: 'insert', beforeIndex: sosIndex, marker: 0xeb, payload: fakeJumbf},
  ]);
  if (!inserted.ok) {
    throw new Error(inserted.error.message);
  }
  return inserted.value;
}

export function buildFieldMatrixFixture(): Uint8Array {
  return buildMetadataMatrixFixture(fixtureBytes('jpeg-baseline-plain.jpg'));
}

export function buildMalformedOptionalFamiliesFixture(): Uint8Array {
  const base = fixtureBytes('jpeg-baseline-exif-rich.jpg');
  const parsed = parseJpeg(base);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  const sosIndex = parsed.value.markers.findIndex(
    (marker) => marker.marker === 0xda
  );
  if (sosIndex < 0) {
    throw new Error('Base JPEG has no SOS marker.');
  }
  const malformedXmp = concat([
    encoder.encode('http://ns.adobe.com/xap/1.0/\0'),
    encoder.encode('<x:xmpmeta><rdf:RDF>'),
  ]);
  const badIptcResource = serializePhotoshopIrb([
    {id: 0x04_04, name: '', data: Uint8Array.of(0x1c, 2, 120, 0, 0x10, 0x41)},
  ]);
  if (!badIptcResource.ok) {
    throw new Error(badIptcResource.error.message);
  }
  const malformedPhotoshop = concat([
    encoder.encode('Photoshop 3.0\0'),
    badIptcResource.value,
  ]);
  const malformedExtended = concat([
    encoder.encode('http://ns.adobe.com/xmp/extension/\0'),
    encoder.encode('ZZZZ'),
  ]);
  const inserted = spliceJpeg(base, [
    {
      op: 'insert',
      beforeIndex: sosIndex,
      marker: JPEG_MARKER_APP1,
      payload: malformedXmp,
    },
    {
      op: 'insert',
      beforeIndex: sosIndex,
      marker: 0xed,
      payload: malformedPhotoshop,
    },
    {
      op: 'insert',
      beforeIndex: sosIndex,
      marker: JPEG_MARKER_APP1,
      payload: malformedExtended,
    },
  ]);
  if (!inserted.ok) {
    throw new Error(inserted.error.message);
  }
  return inserted.value;
}
