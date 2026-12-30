import {spawnSync} from 'node:child_process';
import {mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

import {describe, expect, test} from 'vite-plus/test';

import {REPOSITORY_ROOT, loadFixtures} from '../src/fixtures.ts';
import {PINNED_TOOLS} from '../src/pins.ts';
import {
  decodeWithPillow,
  decodeWithSharp,
  extractExifToolBinary,
  findOpenSsl,
  readCertificateWithOpenSsl,
  readWithC2pa,
  readWithExifTool,
  sharpVersions,
} from '../src/readers.ts';

const loaded = loadFixtures();
const byId = new Map(
  loaded.fixtures.map((fixture) => [fixture.record.id, fixture])
);

function fixturePath(id: string): string {
  const fixture = byId.get(id);
  if (!fixture?.filePath) {
    throw new Error(`Fixture ${id} has no committed file.`);
  }
  return fixture.filePath;
}

describe('fixture ledger loading', () => {
  test('loads all committed and generated fixtures without ledger errors', () => {
    expect(loaded.errors).toEqual([]);
    expect(loaded.fixtures).toHaveLength(23);
    expect(loaded.fixtures.filter((fixture) => fixture.filePath).length).toBe(
      14
    );
    for (const id of [
      'jpeg-baseline-plain',
      'jpeg-baseline-exif-rich',
      'jpeg-progressive-xmp-iptc-com',
      'jpeg-restart-progressive',
      'jpeg-baseline-conflicting-copies',
      'jpeg-c2pa-ai-claim',
      'jpeg-c2pa-capture-signed',
      'jpeg-malformed-truncated-exif',
      'jpeg-trailing-residue',
      'jpeg-camera-canon-eos-600d',
      'jpeg-phone-iphone-7-plus',
      'jpeg-imagemagick-photo',
    ]) {
      expect(byId.get(id)?.record.variant).toMatch(/^jpeg-1-/);
      expect(byId.get(id)?.record.exercises.length).toBeGreaterThan(0);
    }
  });
});

describe('ExifTool oracle', () => {
  test('reports its pinned version and the rich EXIF fixture facts', async () => {
    const read = await readWithExifTool(fixturePath('jpeg-baseline-exif-rich'));
    expect(read.version).toBe(PINNED_TOOLS.exiftool);
    expect(read.tags['File:EncodingProcess']).toBe(
      'Baseline DCT, Huffman coding'
    );
    expect(read.tags['IFD0:Make']).toBe('Library Camera Co.');
    expect(read.tags['IFD0:Model']).toBe('LC-2000 Pro');
    expect(read.tags['IFD0:Orientation']).toBe('Rotate 90 CW');
    expect(read.tags['ExifIFD:ExposureTime']).toBe('1/125');
    expect(read.tags['ExifIFD:FNumber']).toBe(2.8);
    expect(read.tags['ExifIFD:SerialNumber']).toBe('SN-0001');
    expect(read.tags['ExifIFD:Flash']).toBe('Auto, Fired, Return detected');
    expect(read.tags['ExifIFD:UserComment']).toBe('Rich synthetic comment');
    expect(read.tags['GPS:GPSLatitude']).toContain('48 deg 51');
    expect(read.tags['GPS:GPSAltitude']).toBe('35.5 m');
    expect(read.tags['IFD1:ThumbnailLength']).toBe(697);
    expect(read.tags['File:Comment']).toBe('Primary COM comment');
    expect(
      Object.keys(read.tags).some(
        (key) => key.startsWith('XMP') || key.startsWith('IPTC')
      )
    ).toBe(false);
    expect(read.warnings).toEqual([]);
  });

  test('reads progressive XMP, IPTC and COM copies without an EXIF APP1', async () => {
    const read = await readWithExifTool(
      fixturePath('jpeg-progressive-xmp-iptc-com')
    );
    expect(read.version).toBe(PINNED_TOOLS.exiftool);
    expect(read.tags['File:EncodingProcess']).toBe(
      'Progressive DCT, Huffman coding'
    );
    expect(read.tags['XMP-tiff:Make']).toBe('Progressive Camera Co.');
    expect(read.tags['XMP-dc:Description']).toBe(
      'Progressive synthetic description'
    );
    expect(read.tags['XMP-dc:Creator']).toBe('Progressive Author');
    expect(read.tags['XMP-exif:UserComment']).toBe('Progressive XMP comment');
    expect(read.tags['IPTC:Caption-Abstract']).toBe(
      'Progressive synthetic IPTC caption'
    );
    expect(read.tags['IPTC:By-line']).toBe('Progressive Author');
    expect(read.tags['File:Comment']).toBe('Progressive COM comment');
    expect(Object.keys(read.tags).some((key) => key.startsWith('IFD0:'))).toBe(
      false
    );
  });

  test('reads conflicting copies and the thumbnail EXIF as separate values', async () => {
    const path = fixturePath('jpeg-baseline-conflicting-copies');
    const read = await readWithExifTool(path);
    expect(read.tags['IFD0:Make']).toBe('Conflict EXIF Cam');
    expect(read.tags['XMP-tiff:Make']).toBe('Conflict XMP Cam');
    expect(read.tags['IFD0:ImageDescription']).toBe('EXIF description');
    expect(read.tags['XMP-dc:Description']).toBe('XMP description');
    expect(read.tags['IPTC:By-line']).toBe('IPTC Author');
    expect(read.tags['File:Comment']).toBe('COM comment');
    expect(read.tags['IFD1:ThumbnailLength']).toBe(923);
    const thumbnail = await extractExifToolBinary(path, 'ThumbnailImage');
    const directory = join(
      REPOSITORY_ROOT,
      '.temp',
      `thumbnail-read-${String(Date.now())}`
    );
    mkdirSync(directory, {recursive: true});
    try {
      const thumbnailPath = join(directory, 'thumbnail.jpg');
      writeFileSync(thumbnailPath, thumbnail);
      const thumbnailRead = await readWithExifTool(thumbnailPath);
      expect(thumbnailRead.tags['IFD0:Make']).toBe('Conflict Thumb Cam');
      expect(thumbnailRead.tags['IFD0:Model']).toBe('CT-3');
      expect(thumbnailRead.tags['ExifIFD:UserComment']).toBe('Thumb comment');
    } finally {
      rmSync(directory, {recursive: true, force: true});
    }
  });

  test('reports the truncated fixture as a JPEG format error', async () => {
    const read = await readWithExifTool(
      fixturePath('jpeg-malformed-truncated-exif')
    );
    expect(read.warnings.join('\n')).toContain('JPEG format error');
    expect(read.tags['File:ImageWidth']).toBeUndefined();
  });
});

describe('libjpeg-turbo (sharp) oracle', () => {
  test('reports its pinned version and decodes the fixture dimensions', async () => {
    const versions = sharpVersions();
    expect(versions.version).toBe(PINNED_TOOLS.sharp);
    expect(versions.libvips).toBe(PINNED_TOOLS.libvips);
    const decoded = await decodeWithSharp(fixturePath('jpeg-baseline-plain'));
    expect(decoded.version).toBe(PINNED_TOOLS.sharp);
    expect(decoded.libvips).toBe(PINNED_TOOLS.libvips);
    expect(decoded.width).toBe(64);
    expect(decoded.height).toBe(48);
    expect(decoded.channels).toBe(3);
  });

  test('decodes identical pixels from copies that only add metadata', async () => {
    const ids = [
      'jpeg-baseline-plain',
      'jpeg-baseline-exif-rich',
      'jpeg-baseline-conflicting-copies',
      'jpeg-c2pa-ai-claim',
      'jpeg-trailing-residue',
    ];
    const hashes = await Promise.all(
      ids.map(
        async (id) =>
          (await decodeWithSharp(fixturePath(id), {applyOrientation: false}))
            .pixelSha256
      )
    );
    expect(new Set(hashes).size).toBe(1);
    const progressive = await decodeWithSharp(
      fixturePath('jpeg-progressive-xmp-iptc-com'),
      {applyOrientation: false}
    );
    const progressiveCapture = await decodeWithSharp(
      fixturePath('jpeg-c2pa-capture-signed'),
      {applyOrientation: false}
    );
    expect(progressive.pixelSha256).toBe(progressiveCapture.pixelSha256);
    expect(progressive.pixelSha256).not.toBe(hashes[0]);
  });

  test('rejects the truncated JPEG instead of decoding an image', async () => {
    await expect(
      decodeWithSharp(fixturePath('jpeg-malformed-truncated-exif'))
    ).rejects.toThrow();
  });
});

describe('Pillow (libjpeg-turbo) oracle', () => {
  test('reports its pinned versions and decodes the fixture dimensions', async () => {
    const decoded = await decodeWithPillow(fixturePath('jpeg-baseline-plain'));
    expect(decoded.version).toBe(PINNED_TOOLS.pillow);
    expect(decoded.libjpegTurbo).toBe(PINNED_TOOLS.libjpegTurbo);
    expect(decoded.width).toBe(64);
    expect(decoded.height).toBe(48);
    expect(decoded.channels).toBe(3);
  });

  test('decodes the same pixels as sharp for every committed JPEG', async () => {
    const committed = loaded.fixtures.filter(
      (fixture) =>
        fixture.filePath !== undefined &&
        fixture.record.id !== 'jpeg-malformed-truncated-exif'
    );
    for (const fixture of committed) {
      const [sharp, pillow] = await Promise.all([
        decodeWithSharp(fixture.filePath!),
        decodeWithPillow(fixture.filePath!),
      ]);
      expect(pillow.pixelSha256, fixture.record.id).toBe(sharp.pixelSha256);
      expect(pillow.width, fixture.record.id).toBe(sharp.width);
      expect(pillow.height, fixture.record.id).toBe(sharp.height);
    }
  }, 60_000);

  test('rejects the truncated JPEG instead of decoding an image', async () => {
    await expect(
      decodeWithPillow(fixturePath('jpeg-malformed-truncated-exif'))
    ).rejects.toThrow();
  });
});

describe('C2PA SDK oracle', () => {
  test('reads the AI claim manifest and reports its pinned version', async () => {
    const read = await readWithC2pa(fixturePath('jpeg-c2pa-ai-claim'));
    expect(read.version).toBe(PINNED_TOOLS.c2paNode);
    expect(read.manifestCount).toBe(1);
    expect(read.activeManifest?.claimVersion).toBe(2);
    expect(read.activeManifest?.claimGenerator).toBe('c2pa-rs 0.92.9');
    expect(read.activeManifest?.actions).toEqual([
      {
        action: 'c2pa.created',
        digitalSourceType:
          'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia',
        softwareAgent: 'Library verification fixture builder',
      },
    ]);
    expect(read.activeManifest?.signatureInfo).toEqual({
      alg: 'Es256',
      commonName: 'Verification Test Signer',
      issuer: 'Library Test',
      serialNumber: '13565814510144015511632609880731298132708171854',
    });
    expect(read.activeManifest?.hasThumbnail).toBe(true);
  });

  test('reads the capture manifest and reports no manifest for plain JPEGs', async () => {
    const capture = await readWithC2pa(fixturePath('jpeg-c2pa-capture-signed'));
    expect(capture.manifestCount).toBe(1);
    expect(capture.activeManifest?.actions[0]?.digitalSourceType).toBe(
      'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture'
    );
    for (const id of [
      'jpeg-baseline-plain',
      'jpeg-baseline-exif-rich',
      'jpeg-progressive-xmp-iptc-com',
      'jpeg-baseline-conflicting-copies',
      'jpeg-trailing-residue',
    ]) {
      const read = await readWithC2pa(fixturePath(id));
      expect(read.manifestCount, id).toBe(0);
      expect(read.error, id).toBeUndefined();
    }
  });

  test('reports a parse error for the truncated JPEG without throwing', async () => {
    const read = await readWithC2pa(
      fixturePath('jpeg-malformed-truncated-exif')
    );
    expect(read.manifestCount).toBe(0);
    expect(read.error).toContain('Could not parse input JPEG');
  });
});

describe('OpenSSL oracle', () => {
  const certificatePath = join(
    REPOSITORY_ROOT,
    'tools',
    'verification',
    'fixtures',
    'c2pa',
    'test-signer-cert.pem'
  );

  test('reports its version and the pinned signer certificate fields', () => {
    const read = readCertificateWithOpenSsl(certificatePath);
    expect(read.version.startsWith(PINNED_TOOLS.openssl)).toBe(true);
    expect(read.subject).toContain('CN=Verification Test Signer');
    expect(read.subject).toContain('O=Library Test');
    expect(read.issuer).toContain('CN=Verification Test CA');
    expect(read.serial).toBe('02604FE9CD6CEC0E9E2384B21E3DD07F435A204E');
    expect(read.derBytes).toBe(491);
    expect(read.derSha256).toBe(
      'b3c9ed04e40196f4b1ad6ffa165ab423a3a0cb3350ac5bd4fd2563fa0025f763'
    );
  });

  test('reads the same certificate from DER input', () => {
    const directory = join(
      REPOSITORY_ROOT,
      '.temp',
      `openssl-der-${String(Date.now())}`
    );
    mkdirSync(directory, {recursive: true});
    try {
      const derPath = join(directory, 'signer.der');
      const converted = spawnSync(
        findOpenSsl(),
        ['x509', '-in', certificatePath, '-outform', 'DER', '-out', derPath],
        {encoding: 'utf8'}
      );
      expect(converted.status).toBe(0);
      const read = readCertificateWithOpenSsl(derPath, 'DER');
      expect(read.subject).toContain('CN=Verification Test Signer');
      expect(read.derSha256).toBe(
        'b3c9ed04e40196f4b1ad6ffa165ab423a3a0cb3350ac5bd4fd2563fa0025f763'
      );
    } finally {
      rmSync(directory, {recursive: true, force: true});
    }
  });
});
