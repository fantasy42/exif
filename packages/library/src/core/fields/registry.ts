import type {UnitId, ValueKind} from '../contracts/model.ts';

export type ExifIfdKind =
  | 'ifd0'
  | 'ifd1'
  | 'subifd'
  | 'exif'
  | 'gps'
  | 'interop';

export interface ExifMapping {
  ifd: ExifIfdKind;
  tag: number;
  role: 'value' | 'companion';
}

export interface XmpMapping {
  namespace: string;
  localName: string;
}

export interface IptcMapping {
  record: number;
  dataset: number;
}

export type ImageAddFamily = 'exif' | 'xmp' | 'iptc';

export type ImageAddHome =
  | {family: 'exif'; mapping: ExifMapping}
  | {family: 'xmp'; mapping: XmpMapping}
  | {family: 'iptc'; mapping: IptcMapping};

export interface FieldDefinition {
  id: string;
  valueKind: ValueKind;
  unit?: UnitId;
  codeScheme?: string;
  baselineImage: boolean;
  image: {addable: boolean; primaryFamily?: ImageAddFamily};
  document?: {pdfInfo?: string; officeCore?: string; officeExtended?: string};
  exif?: ReadonlyArray<ExifMapping>;
  xmp?: ReadonlyArray<XmpMapping>;
  iptc?: ReadonlyArray<IptcMapping>;
}

export const XMP_NAMESPACES = {
  dc: 'http://purl.org/dc/elements/1.1/',
  exif: 'http://ns.adobe.com/exif/1.0/',
  exifEX: 'http://cipa.jp/exif/1.0/',
  pdf: 'http://ns.adobe.com/pdf/1.3/',
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  tiff: 'http://ns.adobe.com/tiff/1.0/',
  xmp: 'http://ns.adobe.com/xap/1.0/',
  xmpMM: 'http://ns.adobe.com/xap/1.0/mm/',
  xml: 'http://www.w3.org/XML/1998/namespace',
} as const;

const EXIF_NS = XMP_NAMESPACES.exif;
const EXIFEX_NS = XMP_NAMESPACES.exifEX;
const TIFF_NS = XMP_NAMESPACES.tiff;
const XMP_NS = XMP_NAMESPACES.xmp;
const DC_NS = XMP_NAMESPACES.dc;
const PDF_NS = XMP_NAMESPACES.pdf;

const at = (
  ifd: ExifMapping['ifd'],
  tag: number,
  role: ExifMapping['role'] = 'value'
): ExifMapping => ({ifd, tag, role});
const xmp = (namespace: string, localName: string): XmpMapping => ({
  namespace,
  localName,
});
const iptc = (record: number, dataset: number): IptcMapping => ({
  record,
  dataset,
});

const BASELINE: Array<FieldDefinition> = [
  {
    id: 'gps.latitude',
    valueKind: 'coordinate',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('gps', 0x00_02), at('gps', 0x00_01, 'companion')],
    xmp: [xmp(EXIF_NS, 'GPSLatitude')],
  },
  {
    id: 'gps.longitude',
    valueKind: 'coordinate',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('gps', 0x00_04), at('gps', 0x00_03, 'companion')],
    xmp: [xmp(EXIF_NS, 'GPSLongitude')],
  },
  {
    id: 'gps.altitude',
    valueKind: 'measure',
    unit: 'm',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('gps', 0x00_06), at('gps', 0x00_05, 'companion')],
    xmp: [xmp(EXIF_NS, 'GPSAltitude'), xmp(EXIF_NS, 'GPSAltitudeRef')],
  },
  {
    id: 'gps.date',
    valueKind: 'temporal',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('gps', 0x00_1d)],
  },
  {
    id: 'gps.time',
    valueKind: 'temporal',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('gps', 0x00_07)],
  },
  {
    id: 'camera.make',
    valueKind: 'text',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('ifd0', 0x01_0f)],
    xmp: [xmp(TIFF_NS, 'Make')],
  },
  {
    id: 'camera.model',
    valueKind: 'text',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('ifd0', 0x01_10)],
    xmp: [xmp(TIFF_NS, 'Model')],
  },
  {
    id: 'camera.software',
    valueKind: 'text',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('ifd0', 0x01_31)],
    xmp: [xmp(TIFF_NS, 'Software'), xmp(XMP_NS, 'CreatorTool')],
  },
  {
    id: 'lens.model',
    valueKind: 'text',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0xa4_34)],
    xmp: [xmp(EXIFEX_NS, 'LensModel')],
  },
  {
    id: 'lens.make',
    valueKind: 'text',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0xa4_33)],
    xmp: [xmp(EXIFEX_NS, 'LensMake')],
  },
  {
    id: 'camera.serialNumber',
    valueKind: 'text',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0xa4_31)],
    xmp: [xmp(EXIFEX_NS, 'BodySerialNumber')],
  },
  {
    id: 'exposure.shutterSpeed',
    valueKind: 'measure',
    unit: 's',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0x82_9a), at('exif', 0x92_01)],
    xmp: [xmp(EXIF_NS, 'ExposureTime'), xmp(EXIF_NS, 'ShutterSpeedValue')],
  },
  {
    id: 'exposure.aperture',
    valueKind: 'measure',
    unit: 'f-number',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0x82_9d), at('exif', 0x92_02)],
    xmp: [xmp(EXIF_NS, 'FNumber'), xmp(EXIF_NS, 'ApertureValue')],
  },
  {
    id: 'exposure.iso',
    valueKind: 'measure',
    unit: 'ISO',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0x88_27)],
    xmp: [
      xmp(EXIFEX_NS, 'PhotographicSensitivity'),
      xmp(EXIF_NS, 'ISOSpeedRatings'),
    ],
  },
  {
    id: 'lens.focalLength',
    valueKind: 'measure',
    unit: 'mm',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0x92_0a)],
    xmp: [xmp(EXIF_NS, 'FocalLength')],
  },
  {
    id: 'lens.focalLength35mm',
    valueKind: 'measure',
    unit: 'mm',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0xa4_05)],
    xmp: [xmp(EXIF_NS, 'FocalLengthIn35mmFilm')],
  },
  {
    id: 'exposure.flash',
    valueKind: 'flash',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0x92_09)],
    xmp: [xmp(EXIF_NS, 'Flash')],
  },
  {
    id: 'exposure.whiteBalance',
    valueKind: 'code',
    codeScheme: 'exif.whiteBalance',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0xa4_03)],
    xmp: [xmp(EXIF_NS, 'WhiteBalance')],
  },
  {
    id: 'exposure.meteringMode',
    valueKind: 'code',
    codeScheme: 'exif.meteringMode',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0x92_07)],
    xmp: [xmp(EXIF_NS, 'MeteringMode')],
  },
  {
    id: 'exposure.mode',
    valueKind: 'code',
    codeScheme: 'exif.exposureMode',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0xa4_02)],
    xmp: [xmp(EXIF_NS, 'ExposureMode')],
  },
  {
    id: 'exposure.digitalZoom',
    valueKind: 'measure',
    unit: 'ratio',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0xa4_04)],
    xmp: [xmp(EXIF_NS, 'DigitalZoomRatio')],
  },
  {
    id: 'exposure.contrast',
    valueKind: 'code',
    codeScheme: 'exif.contrast',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0xa4_08)],
    xmp: [xmp(EXIF_NS, 'Contrast')],
  },
  {
    id: 'exposure.saturation',
    valueKind: 'code',
    codeScheme: 'exif.saturation',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0xa4_09)],
    xmp: [xmp(EXIF_NS, 'Saturation')],
  },
  {
    id: 'exposure.sharpness',
    valueKind: 'code',
    codeScheme: 'exif.sharpness',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0xa4_0a)],
    xmp: [xmp(EXIF_NS, 'Sharpness')],
  },
  {
    id: 'exposure.sceneType',
    valueKind: 'code',
    codeScheme: 'exif.sceneType',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0xa3_01)],
    xmp: [xmp(EXIF_NS, 'SceneType')],
  },
  {
    id: 'date.taken',
    valueKind: 'temporal',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [
      at('exif', 0x90_03),
      at('exif', 0x92_91, 'companion'),
      at('exif', 0x90_11, 'companion'),
    ],
    xmp: [xmp(EXIF_NS, 'DateTimeOriginal')],
  },
  {
    id: 'date.created',
    valueKind: 'temporal',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [
      at('exif', 0x90_04),
      at('exif', 0x92_92, 'companion'),
      at('exif', 0x90_12, 'companion'),
    ],
    xmp: [xmp(EXIF_NS, 'DateTimeDigitized'), xmp(XMP_NS, 'CreateDate')],
    iptc: [iptc(2, 55), iptc(2, 60)],
  },
  {
    id: 'date.modified',
    valueKind: 'temporal',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [
      at('ifd0', 0x01_32),
      at('exif', 0x92_90, 'companion'),
      at('exif', 0x90_10, 'companion'),
    ],
    xmp: [xmp(XMP_NS, 'ModifyDate')],
  },
  {
    id: 'description',
    valueKind: 'text',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('ifd0', 0x01_0e)],
    xmp: [xmp(DC_NS, 'description')],
    iptc: [iptc(2, 120)],
  },
  {
    id: 'author',
    valueKind: 'text-list',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('ifd0', 0x01_3b)],
    xmp: [xmp(DC_NS, 'creator')],
    iptc: [iptc(2, 80)],
  },
  {
    id: 'copyright',
    valueKind: 'text',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('ifd0', 0x82_98)],
    xmp: [xmp(DC_NS, 'rights')],
    iptc: [iptc(2, 116)],
  },
  {
    id: 'comment',
    valueKind: 'text',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0x92_86)],
    xmp: [xmp(EXIF_NS, 'UserComment')],
  },
  {
    id: 'technical.colorSpace',
    valueKind: 'code',
    codeScheme: 'exif.colorSpace',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0xa0_01)],
    xmp: [xmp(EXIF_NS, 'ColorSpace')],
  },
  {
    id: 'technical.orientation',
    valueKind: 'code',
    codeScheme: 'exif.orientation',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('ifd0', 0x01_12)],
    xmp: [xmp(TIFF_NS, 'Orientation')],
  },
  {
    id: 'technical.bitsPerChannel',
    valueKind: 'integer-list',
    baselineImage: true,
    image: {addable: false},
    exif: [at('ifd0', 0x01_02)],
    xmp: [xmp(TIFF_NS, 'BitsPerSample')],
  },
  {
    id: 'technical.xResolution',
    valueKind: 'measure',
    unit: 'px/in',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('ifd0', 0x01_1a), at('ifd0', 0x01_28, 'companion')],
    xmp: [xmp(TIFF_NS, 'XResolution'), xmp(TIFF_NS, 'ResolutionUnit')],
  },
  {
    id: 'technical.yResolution',
    valueKind: 'measure',
    unit: 'px/in',
    baselineImage: true,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('ifd0', 0x01_1b), at('ifd0', 0x01_28, 'companion')],
    xmp: [xmp(TIFF_NS, 'YResolution'), xmp(TIFF_NS, 'ResolutionUnit')],
  },
];

const EXTRA_IMAGE: Array<FieldDefinition> = [
  {
    id: 'gps.dateTime',
    valueKind: 'temporal',
    baselineImage: false,
    image: {addable: true, primaryFamily: 'xmp'},
    xmp: [xmp(EXIF_NS, 'GPSTimeStamp')],
  },
  {
    id: 'lens.serialNumber',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0xa4_35)],
    xmp: [xmp(EXIFEX_NS, 'LensSerialNumber')],
  },
  {
    id: 'exposure.sensitivityType',
    valueKind: 'code',
    codeScheme: 'exif.sensitivityType',
    baselineImage: false,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0x88_30)],
  },
  {
    id: 'exposure.standardOutputSensitivity',
    valueKind: 'measure',
    unit: 'ISO',
    baselineImage: false,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0x88_31)],
  },
  {
    id: 'exposure.recommendedExposureIndex',
    valueKind: 'measure',
    unit: 'ISO',
    baselineImage: false,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0x88_32)],
  },
  {
    id: 'exposure.isoSpeed',
    valueKind: 'measure',
    unit: 'ISO',
    baselineImage: false,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0x88_33)],
  },
  {
    id: 'exposure.exposureProgram',
    valueKind: 'code',
    codeScheme: 'exif.exposureProgram',
    baselineImage: false,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0x88_22)],
  },
  {
    id: 'exposure.sceneCaptureType',
    valueKind: 'code',
    codeScheme: 'exif.sceneCaptureType',
    baselineImage: false,
    image: {addable: true, primaryFamily: 'exif'},
    exif: [at('exif', 0xa4_06)],
    xmp: [xmp(EXIF_NS, 'SceneCaptureType')],
  },
];

const DOCUMENT_FIELDS: Array<FieldDefinition> = [
  {
    id: 'document.title',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
    document: {pdfInfo: 'Title', officeCore: 'dc:title'},
    xmp: [xmp(DC_NS, 'title')],
  },
  {
    id: 'document.subject',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
    document: {pdfInfo: 'Subject', officeCore: 'dc:subject'},
    xmp: [xmp(DC_NS, 'description')],
  },
  {
    id: 'document.keywords',
    valueKind: 'text-list',
    baselineImage: false,
    image: {addable: false},
    document: {pdfInfo: 'Keywords', officeCore: 'cp:keywords'},
    xmp: [xmp(PDF_NS, 'Keywords')],
  },
  {
    id: 'document.creator',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
    document: {pdfInfo: 'Creator'},
    xmp: [xmp(XMP_NS, 'CreatorTool')],
  },
  {
    id: 'document.producer',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
    document: {pdfInfo: 'Producer'},
    xmp: [xmp(PDF_NS, 'Producer')],
  },
  {
    id: 'document.id',
    valueKind: 'bytes',
    baselineImage: false,
    image: {addable: false},
    document: {pdfInfo: 'ID'},
  },
  {
    id: 'document.metadataModified',
    valueKind: 'temporal',
    baselineImage: false,
    image: {addable: false},
    xmp: [xmp(XMP_NS, 'MetadataDate')],
  },
  {
    id: 'document.lastModifiedBy',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
    document: {officeCore: 'cp:lastModifiedBy'},
  },
  {
    id: 'document.category',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
    document: {officeCore: 'cp:category'},
  },
  {
    id: 'document.contentStatus',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
    document: {officeCore: 'cp:contentStatus'},
  },
  {
    id: 'document.revision',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
    document: {officeCore: 'cp:revision'},
  },
  {
    id: 'document.identifier',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
    document: {officeCore: 'dc:identifier'},
  },
  {
    id: 'document.language',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
    document: {officeCore: 'dc:language'},
  },
  {
    id: 'document.version',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
    document: {officeCore: 'cp:version'},
  },
  {
    id: 'document.lastPrinted',
    valueKind: 'temporal',
    baselineImage: false,
    image: {addable: false},
    document: {officeCore: 'cp:lastPrinted'},
  },
  {
    id: 'package.application',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
    document: {officeExtended: 'Application'},
  },
  {
    id: 'package.appVersion',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
    document: {officeExtended: 'AppVersion'},
  },
  {
    id: 'package.company',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
    document: {officeExtended: 'Company'},
  },
  {
    id: 'package.manager',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
    document: {officeExtended: 'Manager'},
  },
  {
    id: 'package.template',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
    document: {officeExtended: 'Template'},
  },
  {
    id: 'annotation.author',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
  },
  {
    id: 'annotation.initials',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
  },
  {
    id: 'annotation.date',
    valueKind: 'temporal',
    baselineImage: false,
    image: {addable: false},
  },
  {
    id: 'annotation.subject',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
  },
  {
    id: 'revision.author',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
  },
  {
    id: 'revision.date',
    valueKind: 'temporal',
    baselineImage: false,
    image: {addable: false},
  },
  {
    id: 'person.displayName',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
  },
  {
    id: 'person.id',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
  },
  {
    id: 'person.userId',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
  },
  {
    id: 'person.providerId',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
  },
  {
    id: 'office.sessionId',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
  },
  {
    id: 'office.path',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
  },
  {
    id: 'office.printerName',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
  },
  {
    id: 'office.connectionString',
    valueKind: 'text',
    baselineImage: false,
    image: {addable: false},
  },
];

export const FIELD_DEFINITIONS = [
  ...BASELINE,
  ...EXTRA_IMAGE,
  ...DOCUMENT_FIELDS,
] as const satisfies ReadonlyArray<FieldDefinition>;

export type StaticFieldId = (typeof FIELD_DEFINITIONS)[number]['id'];
export type FieldId = StaticFieldId | `document.custom.${string}`;

export const FIELD_REGISTRY: Readonly<Record<StaticFieldId, FieldDefinition>> =
  Object.fromEntries(
    FIELD_DEFINITIONS.map((definition) => [definition.id, definition])
  ) as Record<StaticFieldId, FieldDefinition>;

const KNOWN_FIELD_IDS = new Set<string>(
  FIELD_DEFINITIONS.map((definition) => definition.id)
);

export const BASELINE_IMAGE_FIELD_IDS = BASELINE.map(
  (definition) => definition.id
) as ReadonlyArray<StaticFieldId>;

export function isFieldId(value: string): value is FieldId {
  return KNOWN_FIELD_IDS.has(value) || value.startsWith('document.custom.');
}

export function getFieldDefinition(id: FieldId): FieldDefinition | undefined {
  if (KNOWN_FIELD_IDS.has(id)) {
    return FIELD_REGISTRY[id];
  }
  return undefined;
}

const IMAGE_ADD_FAMILIES: ReadonlyArray<ImageAddFamily> = [
  'exif',
  'xmp',
  'iptc',
];

export function selectImageAddHome(
  id: FieldId,
  availableFamilies: ReadonlyArray<ImageAddFamily>
): ImageAddHome | undefined {
  const definition = getFieldDefinition(id);
  if (!definition?.image.addable) {
    return undefined;
  }
  const family = definition.image.primaryFamily;
  if (!family || !availableFamilies.includes(family)) {
    return undefined;
  }
  if (family === 'exif') {
    const mapping = definition.exif?.find((entry) => entry.role === 'value');
    return mapping ? {family, mapping} : undefined;
  }
  if (family === 'xmp') {
    const mapping = definition.xmp?.[0];
    return mapping ? {family, mapping} : undefined;
  }
  const mapping = definition.iptc?.[0];
  return mapping ? {family, mapping} : undefined;
}

export function getImageAddHome(id: FieldId): ImageAddHome | undefined {
  return selectImageAddHome(id, IMAGE_ADD_FAMILIES);
}

export function hasImageAddHome(id: FieldId): boolean {
  return getImageAddHome(id) !== undefined;
}
