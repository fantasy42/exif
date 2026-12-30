import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import {join, resolve} from 'node:path';

import {Builder, LocalSigner} from '@contentauth/c2pa-node';
import {exiftoolPath} from 'exiftool-vendored';
import sharp from 'sharp';

import {findPython} from './python.ts';

const HERE = import.meta.dirname;
const REPOSITORY_ROOT = resolve(HERE, '..', '..', '..');
const TEMP_DIRECTORY = join(REPOSITORY_ROOT, '.temp', 'fixture-build');
const OUTPUT_DIRECTORY = join(
  REPOSITORY_ROOT,
  'packages',
  'library',
  'test',
  'fixtures',
  'files'
);
const CERTIFICATE_DIRECTORY = join(HERE, '..', 'fixtures', 'c2pa');
const PYTHON_SCRIPT = join(HERE, '..', 'python', 'make_base_images.py');
const AI_SOURCE_TYPE =
  'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia';
const CAPTURE_SOURCE_TYPE =
  'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture';

interface Segment {
  marker: number;
  start: number;
  payloadStart: number;
  payloadEnd: number;
  end: number;
}

function run(
  executable: string,
  args: ReadonlyArray<string>,
  workingDirectory?: string
): void {
  const result = spawnSync(executable, args, {
    cwd: workingDirectory,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(
      `${executable} ${args.join(' ')} failed (${String(result.status)}):\n${result.stdout}\n${result.stderr}`
    );
  }
}

function runExifTool(
  executable: string,
  filePath: string,
  args: ReadonlyArray<string>
): void {
  run(executable, [
    '-overwrite_original',
    '-ignoreMinorErrors',
    ...args,
    filePath,
  ]);
}

function writeExifToolTags(
  executable: string,
  filePath: string,
  tags: ReadonlyArray<string>
): void {
  runExifTool(executable, filePath, tags);
}

function segment(marker: number, payload: Uint8Array): Uint8Array {
  const output = new Uint8Array(4 + payload.byteLength);
  output[0] = 0xff;
  output[1] = marker;
  new DataView(output.buffer).setUint16(2, payload.byteLength + 2, false);
  output.set(payload, 4);
  return output;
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

function readHeaderSegments(bytes: Uint8Array): Array<Segment> {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new Error('Fixture is not a JPEG.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const segments: Array<Segment> = [];
  let cursor = 2;
  while (cursor < bytes.byteLength) {
    if (bytes[cursor] !== 0xff) {
      throw new Error('Expected a JPEG marker introducer.');
    }
    const start = cursor;
    while (cursor < bytes.byteLength && bytes[cursor] === 0xff) {
      cursor += 1;
    }
    const marker = bytes[cursor]!;
    cursor += 1;
    if (marker === 0xda || marker === 0xd9) {
      segments.push({
        marker,
        start,
        payloadStart: cursor,
        payloadEnd: cursor,
        end: cursor,
      });
      break;
    }
    const length = view.getUint16(cursor, false);
    const payloadStart = cursor + 2;
    const payloadEnd = cursor + length;
    segments.push({marker, start, payloadStart, payloadEnd, end: payloadEnd});
    cursor = payloadEnd;
  }
  return segments;
}

function insertBeforeSos(bytes: Uint8Array, insert: Uint8Array): Uint8Array {
  const sos = readHeaderSegments(bytes).find((item) => item.marker === 0xda);
  if (!sos) {
    throw new Error('JPEG has no SOS marker.');
  }
  return concat([
    bytes.subarray(0, sos.start),
    insert,
    bytes.subarray(sos.start),
  ]);
}

function exifSegmentStart(bytes: Uint8Array): Segment | undefined {
  return readHeaderSegments(bytes).find(
    (item) =>
      item.marker === 0xe1 &&
      bytes
        .subarray(item.payloadStart, item.payloadStart + 6)
        .every(
          (byte, index) => byte === [0x45, 0x78, 0x69, 0x66, 0x00, 0x00][index]
        )
  );
}

function addComSegment(bytes: Uint8Array, text: string): Uint8Array {
  return insertBeforeSos(bytes, segment(0xfe, new TextEncoder().encode(text)));
}

function buildSharpBase(): Promise<Uint8Array> {
  const width = 64;
  const height = 48;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 3;
      const value = (x * 3 + y * 5 + ((x * y) % 7) * 11) % 256;
      raw[index] = (value * 7) % 256;
      raw[index + 1] = (x * 11 + 40) % 256;
      raw[index + 2] = (y * 13 + 90) % 256;
    }
  }
  return sharp(raw, {raw: {width, height, channels: 3}})
    .jpeg({quality: 78, progressive: true, mozjpeg: false})
    .toBuffer();
}

const RICH_EXIF_TAGS: Array<string> = [
  '-IFD0:Make=Library Camera Co.',
  '-IFD0:Model=LC-2000 Pro',
  '-IFD0:Software=Fixture Tool 1.0',
  '-IFD0:Orientation#=6',
  '-IFD0:ImageDescription=A synthetic verification image',
  '-IFD0:Artist=Fixture Author',
  '-IFD0:Copyright=Copyright 2024 Library Test',
  '-IFD0:ModifyDate=2024:12:26 16:25:51',
  '-IFD0:XResolution=300',
  '-IFD0:YResolution=300',
  '-IFD0:ResolutionUnit=inches',
  '-ExifIFD:ExposureTime=1/125',
  '-ExifIFD:FNumber=2.8',
  '-ExifIFD:ISO=200',
  '-ExifIFD:FocalLength=35',
  '-ExifIFD:FocalLengthIn35mmFormat=52',
  '-ExifIFD:Flash#=31',
  '-ExifIFD:WhiteBalance#=0',
  '-ExifIFD:MeteringMode#=5',
  '-ExifIFD:ExposureMode#=1',
  '-ExifIFD:ExposureProgram#=3',
  '-ExifIFD:DigitalZoomRatio=0',
  '-ExifIFD:Contrast#=1',
  '-ExifIFD:Saturation#=2',
  '-ExifIFD:Sharpness#=1',
  '-ExifIFD:SceneType#=1',
  '-ExifIFD:SceneCaptureType#=2',
  '-ExifIFD:DateTimeOriginal=2024:12:26 14:25:51',
  '-ExifIFD:CreateDate=2024:12:26 14:25:52',
  '-ExifIFD:OffsetTimeOriginal=+01:00',
  '-ExifIFD:SubSecTimeOriginal=0420',
  '-ExifIFD:OffsetTimeDigitized=+01:00',
  '-ExifIFD:SubSecTimeDigitized=0520',
  '-ExifIFD:OffsetTime=+01:00',
  '-ExifIFD:SubSecTime=0720',
  '-ExifIFD:UserComment=Rich synthetic comment',
  '-ExifIFD:ColorSpace#=1',
  '-ExifIFD:LensMake=Lens Maker',
  '-ExifIFD:LensModel=LC 35mm f/2.8',
  '-ExifIFD:SerialNumber=SN-0001',
  '-ExifIFD:LensSerialNumber=LS-0002',
  '-GPS:GPSLatitude=48 51 29.88',
  '-GPS:GPSLatitudeRef=N',
  '-GPS:GPSLongitude=2 17 40.2',
  '-GPS:GPSLongitudeRef=E',
  '-GPS:GPSAltitude=35.5',
  '-GPS:GPSAltitudeRef#=0',
  '-GPS:GPSDateStamp=2024:12:26',
  '-GPS:GPSTimeStamp=14:25:51',
  '-Comment=Primary COM comment',
];

const PROGRESSIVE_XMP_IPTC_TAGS: Array<string> = [
  '-XMP-xmp:CreatorTool=Progressive XMP Tool',
  '-XMP-xmp:CreateDate=2024-12-26T14:25:52+01:00',
  '-XMP-xmp:ModifyDate=2024-12-26T16:25:51+01:00',
  '-XMP-dc:Description=Progressive synthetic description',
  '-XMP-dc:Creator=Progressive Author',
  '-XMP-dc:Rights=Copyright 2024 Library Test',
  '-XMP-tiff:Make=Progressive Camera Co.',
  '-XMP-tiff:Model=PC-300',
  '-XMP-exif:UserComment=Progressive XMP comment',
  '-IPTC:Caption-Abstract=Progressive synthetic IPTC caption',
  '-IPTC:By-line=Progressive Author',
  '-IPTC:CopyrightNotice=Copyright 2024 Library Test',
  '-Comment=Progressive COM comment',
];

const RESTART_PROGRESSIVE_TAGS: Array<string> = [
  '-IFD0:Make=Restart Camera Co.',
  '-IFD0:Model=RP-128',
  '-IFD0:Software=Restart Fixture Tool',
  '-IFD0:Orientation#=6',
  '-ExifIFD:UserComment=Restart scan comment',
  '-XMP-dc:Description=Restart progressive description',
];

const CONFLICT_TAGS: Array<string> = [
  '-IFD0:Make=Conflict EXIF Cam',
  '-IFD0:Model=CE-1',
  '-IFD0:ImageDescription=EXIF description',
  '-IFD0:Artist=EXIF Author',
  '-IFD0:Copyright=EXIF copyright',
  '-IFD0:Software=EXIF Software',
  '-IFD0:Orientation#=1',
  '-ExifIFD:UserComment=EXIF comment',
  '-ExifIFD:DateTimeOriginal=2024:12:26 14:25:51',
  '-XMP-tiff:Make=Conflict XMP Cam',
  '-XMP-tiff:Model=CX-2',
  '-XMP-tiff:Software=XMP Software',
  '-XMP-tiff:Orientation=Rotate 90 CW',
  '-XMP-dc:Description=XMP description',
  '-XMP-dc:Creator=XMP Author',
  '-XMP-dc:Rights=XMP copyright',
  '-XMP-exif:UserComment=XMP comment',
  '-XMP-xmp:CreatorTool=XMP Creator Tool',
  '-IPTC:Caption-Abstract=IPTC caption',
  '-IPTC:By-line=IPTC Author',
  '-IPTC:CopyrightNotice=IPTC copyright',
  '-Comment=COM comment',
];

function metadataTagsForC2pa(
  make: string,
  model: string,
  comment: string
): Array<string> {
  return [
    `-IFD0:Make=${make}`,
    `-IFD0:Model=${model}`,
    '-IFD0:Software=C2PA Fixture Builder',
    '-ExifIFD:UserComment=' + comment,
    '-XMP-dc:Description=Signed synthetic verification image',
    '-XMP-dc:Creator=C2PA Test Author',
  ];
}

async function signJpeg(
  input: Uint8Array,
  sourceType: string,
  certificate: Buffer,
  privateKey: Buffer
): Promise<Uint8Array> {
  const builder = await Builder.newAsync();
  builder.setIntent({create: sourceType});
  builder.addAssertion('c2pa.actions', {
    actions: [
      {
        action: 'c2pa.created',
        digitalSourceType: sourceType,
        softwareAgent: 'Library verification fixture builder',
      },
    ],
  });
  const signer = LocalSigner.newSigner(certificate, privateKey, 'es256');
  const output = {buffer: null as Buffer | null};
  builder.sign(
    signer,
    {buffer: Buffer.from(input), mimeType: 'image/jpeg'},
    output
  );
  if (!output.buffer) {
    throw new Error('C2PA signing returned no bytes.');
  }
  return new Uint8Array(output.buffer);
}

async function signWithBuilder(
  builder: Builder,
  input: Uint8Array,
  certificate: Buffer,
  privateKey: Buffer
): Promise<Uint8Array> {
  const signer = LocalSigner.newSigner(certificate, privateKey, 'es256');
  const output = {buffer: null as Buffer | null};
  builder.sign(
    signer,
    {buffer: Buffer.from(input), mimeType: 'image/jpeg'},
    output
  );
  if (!output.buffer) {
    throw new Error('C2PA signing returned no bytes.');
  }
  return new Uint8Array(output.buffer);
}

function readTestCertificate(): {certificate: Buffer; privateKey: Buffer} {
  return {
    certificate: readFileSync(
      join(CERTIFICATE_DIRECTORY, 'test-signer-cert.pem')
    ),
    privateKey: readFileSync(
      join(CERTIFICATE_DIRECTORY, 'test-signer-key.pk8.pem')
    ),
  };
}

export async function buildC2paEditChain(
  signedAiBytes: Uint8Array,
  plainBytes: Uint8Array
): Promise<Uint8Array> {
  const builder = await Builder.newAsync();
  builder.setIntent('edit');
  builder.addAssertion('c2pa.actions', {
    actions: [
      {
        action: 'c2pa.edited',
        softwareAgent: 'Library verification fixture builder',
      },
    ],
  });
  builder.addAssertion('org.example.capture-device', {
    make: 'Example Phone Co.',
    model: 'EP-1',
    deviceId: 'DEVICE-0001',
    phoneModel: 'EP-1',
  });
  builder.addAssertion('c2pa.training-mining', {
    entries: {
      'c2pa.ai_training': {use: 'notAllowed'},
      'c2pa.ai_inference': {use: 'allowed'},
    },
  });
  await builder.addIngredient(
    JSON.stringify({
      title: 'component-source.jpg',
      format: 'image/jpeg',
      instance_id: 'component-source-1',
      relationship: 'componentOf',
    }),
    {buffer: Buffer.from(plainBytes), mimeType: 'image/jpeg'}
  );
  const {certificate, privateKey} = readTestCertificate();
  return signWithBuilder(builder, signedAiBytes, certificate, privateKey);
}

export async function buildC2paUpdateChain(
  editChainBytes: Uint8Array
): Promise<Uint8Array> {
  const builder = await Builder.newAsync();
  builder.setIntent('update');
  const {certificate, privateKey} = readTestCertificate();
  return signWithBuilder(builder, editChainBytes, certificate, privateKey);
}

export interface BuiltFixture {
  id: string;
  path: string;
  bytes: number;
  sha256: string;
}

export async function buildFixtures(): Promise<Array<BuiltFixture>> {
  for (const directory of [TEMP_DIRECTORY, OUTPUT_DIRECTORY]) {
    mkdirSync(directory, {recursive: true});
  }
  const python = findPython();
  run(python, [PYTHON_SCRIPT, TEMP_DIRECTORY]);
  const exiftool = await exiftoolPath();
  const basePillow = join(TEMP_DIRECTORY, 'base-pillow-baseline.jpg');
  const basePillowNoIcc = join(
    TEMP_DIRECTORY,
    'base-pillow-baseline-no-icc.jpg'
  );
  const baseThumbnail = join(TEMP_DIRECTORY, 'base-thumbnail.jpg');
  const baseRestart = join(TEMP_DIRECTORY, 'base-pillow-restart.jpg');
  const sharpProgressive = join(TEMP_DIRECTORY, 'base-sharp-progressive.jpg');
  writeFileSync(sharpProgressive, await buildSharpBase());

  const out = (name: string): string => join(OUTPUT_DIRECTORY, name);
  copyFileSync(basePillowNoIcc, out('jpeg-baseline-plain.jpg'));

  const richPath = out('jpeg-baseline-exif-rich.jpg');
  copyFileSync(basePillow, richPath);
  writeExifToolTags(exiftool, richPath, RICH_EXIF_TAGS);
  writeExifToolTags(exiftool, richPath, [
    `-ThumbnailImage<=${baseThumbnail.replaceAll('\\', '/')}`,
  ]);

  const progressivePath = out('jpeg-progressive-xmp-iptc-com.jpg');
  copyFileSync(sharpProgressive, progressivePath);
  writeExifToolTags(exiftool, progressivePath, PROGRESSIVE_XMP_IPTC_TAGS);
  writeFileSync(
    progressivePath,
    addComSegment(readFileSync(progressivePath), 'Second COM segment')
  );

  const restartPath = out('jpeg-restart-progressive.jpg');
  copyFileSync(baseRestart, restartPath);
  writeExifToolTags(exiftool, restartPath, RESTART_PROGRESSIVE_TAGS);

  const conflictPath = out('jpeg-baseline-conflicting-copies.jpg');
  copyFileSync(basePillow, conflictPath);
  writeExifToolTags(exiftool, conflictPath, CONFLICT_TAGS);
  const nestedThumbnail = join(TEMP_DIRECTORY, 'nested-thumbnail.jpg');
  copyFileSync(baseThumbnail, nestedThumbnail);
  writeExifToolTags(exiftool, nestedThumbnail, [
    '-IFD0:Make=Conflict Thumb Cam',
    '-IFD0:Model=CT-3',
    '-ExifIFD:UserComment=Thumb comment',
  ]);
  writeExifToolTags(exiftool, conflictPath, [
    `-ThumbnailImage<=${nestedThumbnail.replaceAll('\\', '/')}`,
  ]);

  const certificate = readFileSync(
    join(CERTIFICATE_DIRECTORY, 'test-signer-cert.pem')
  );
  const privateKey = readFileSync(
    join(CERTIFICATE_DIRECTORY, 'test-signer-key.pk8.pem')
  );
  const aiPath = out('jpeg-c2pa-ai-claim.jpg');
  copyFileSync(basePillow, aiPath);
  writeExifToolTags(
    exiftool,
    aiPath,
    metadataTagsForC2pa('C2PA AI Generator', 'AI-1', 'Signed AI-claimed image')
  );
  writeFileSync(
    aiPath,
    await signJpeg(
      readFileSync(aiPath),
      AI_SOURCE_TYPE,
      certificate,
      privateKey
    )
  );

  const capturePath = out('jpeg-c2pa-capture-signed.jpg');
  copyFileSync(sharpProgressive, capturePath);
  writeExifToolTags(
    exiftool,
    capturePath,
    metadataTagsForC2pa('Capture Camera Co.', 'CC-500', 'Signed capture')
  );
  writeFileSync(
    capturePath,
    await signJpeg(
      readFileSync(capturePath),
      CAPTURE_SOURCE_TYPE,
      certificate,
      privateKey
    )
  );

  const editChainPath = out('jpeg-c2pa-edit-chain.jpg');
  const editChainBytes = await buildC2paEditChain(
    readFileSync(aiPath),
    readFileSync(out('jpeg-baseline-plain.jpg'))
  );
  writeFileSync(editChainPath, editChainBytes);
  writeFileSync(
    out('jpeg-c2pa-update-chain.jpg'),
    await buildC2paUpdateChain(editChainBytes)
  );

  const richBytes = readFileSync(richPath);
  const exifSegment = exifSegmentStart(richBytes);
  if (!exifSegment) {
    throw new Error('Rich fixture has no EXIF APP1 segment.');
  }
  writeFileSync(
    out('jpeg-malformed-truncated-exif.jpg'),
    richBytes.subarray(0, exifSegment.payloadStart + 16)
  );

  const stalePath = join(TEMP_DIRECTORY, 'stale-generation.jpg');
  copyFileSync(basePillowNoIcc, stalePath);
  writeExifToolTags(exiftool, stalePath, [
    '-IFD0:Make=STALE-GENERATION-TOKEN',
    '-IFD0:Model=Old Generation Camera',
    '-ExifIFD:UserComment=stale metadata copy',
  ]);
  writeFileSync(
    out('jpeg-trailing-residue.jpg'),
    concat([richBytes, readFileSync(stalePath)])
  );

  return readdirSync(OUTPUT_DIRECTORY)
    .filter((name) => name.endsWith('.jpg'))
    .sort()
    .map((name) => {
      const bytes = readFileSync(join(OUTPUT_DIRECTORY, name));
      return {
        id: name.replace(/\.jpg$/, ''),
        path: `files/${name}`,
        bytes: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    });
}

if (process.argv[1] === import.meta.filename) {
  buildFixtures().then(
    (fixtures) => {
      process.stdout.write(`${JSON.stringify(fixtures, null, 2)}\n`);
    },
    (error: unknown) => {
      process.stderr.write(`${String(error)}\n`);
      process.exitCode = 1;
    }
  );
}
