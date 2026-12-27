import type {JsonValue} from './json.ts';
import type {C2paRead, OpenSslCertificateRead, SharpDecode} from './readers.ts';

import {join} from 'node:path';

import {REPOSITORY_ROOT, loadFixtures} from './fixtures.ts';
import {errorMessage} from './json.ts';
import {PINNED_TOOLS} from './pins.ts';
import {
  decodeWithSharp,
  readCertificateWithOpenSsl,
  readWithC2pa,
  readWithExifTool,
  sharpVersions,
} from './readers.ts';

interface ExifToolSummary {
  tool: 'exiftool';
  version: string;
  command: string;
  width?: JsonValue;
  height?: JsonValue;
  encoding?: JsonValue;
  make?: JsonValue;
  model?: JsonValue;
  comment?: JsonValue;
  thumbnailLength?: JsonValue;
  warning?: Array<string>;
}

interface ToolError {
  tool: string;
  version: string;
  error: string;
}

interface FixtureReport {
  id: string;
  path: string | undefined;
  exiftool: ExifToolSummary | ToolError;
  sharp: SharpDecode | ToolError;
  c2pa: C2paRead;
}

function errorSummary(
  tool: string,
  version: string,
  error: unknown
): ToolError {
  return {
    tool,
    version,
    error: errorMessage(error),
  };
}

function exifToolSummary(
  read: Awaited<ReturnType<typeof readWithExifTool>>
): ExifToolSummary {
  const pick = (key: string): JsonValue | undefined => read.tags[key];
  return {
    tool: read.tool,
    version: read.version,
    command: read.command,
    width: pick('File:ImageWidth'),
    height: pick('File:ImageHeight'),
    encoding: pick('File:EncodingProcess'),
    make: pick('IFD0:Make') ?? pick('XMP-tiff:Make'),
    model: pick('IFD0:Model') ?? pick('XMP-tiff:Model'),
    comment: pick('File:Comment'),
    thumbnailLength: pick('IFD1:ThumbnailLength'),
    ...(read.warnings.length === 0 ? null : {warning: read.warnings}),
  };
}

async function main(): Promise<void> {
  const loaded = loadFixtures();
  if (loaded.errors.length > 0) {
    throw new Error(`Fixture ledger errors:\n${loaded.errors.join('\n')}`);
  }
  const fileFixtures = loaded.fixtures.filter(
    (fixture) => fixture.filePath !== undefined
  );
  const pinErrors: Array<string> = [];
  const fixtureReports: Array<FixtureReport> = [];
  let reportedExifToolVersion: string | undefined;
  let reportedSharp: ReturnType<typeof sharpVersions> | undefined;
  let reportedC2paVersion: string | undefined;

  for (const fixture of fileFixtures) {
    let exiftool: ExifToolSummary | ToolError;
    try {
      const read = await readWithExifTool(fixture.filePath!);
      reportedExifToolVersion ??= read.version;
      exiftool = exifToolSummary(read);
    } catch (error) {
      exiftool = errorSummary(
        'exiftool',
        reportedExifToolVersion ?? 'unknown',
        error
      );
      if (reportedExifToolVersion === undefined) {
        pinErrors.push(`exiftool version unavailable: ${String(error)}`);
      }
    }
    let sharpReport: SharpDecode | ToolError;
    try {
      sharpReport = await decodeWithSharp(fixture.filePath!);
      reportedSharp ??= sharpVersions();
    } catch (error) {
      reportedSharp ??= sharpVersions();
      sharpReport = errorSummary(
        'libjpeg-turbo (sharp)',
        reportedSharp.version,
        error
      );
    }
    const c2pa = await readWithC2pa(fixture.filePath!);
    reportedC2paVersion ??= c2pa.version;
    fixtureReports.push({
      id: fixture.record.id,
      path: fixture.record.path,
      exiftool,
      sharp: sharpReport,
      c2pa,
    });
  }

  if (
    reportedExifToolVersion !== undefined &&
    reportedExifToolVersion !== PINNED_TOOLS.exiftool
  ) {
    pinErrors.push(
      `exiftool version ${reportedExifToolVersion} does not match pinned ${PINNED_TOOLS.exiftool}.`
    );
  }
  if (
    reportedSharp !== undefined &&
    (reportedSharp.version !== PINNED_TOOLS.sharp ||
      reportedSharp.libvips !== PINNED_TOOLS.libvips)
  ) {
    pinErrors.push(
      `sharp/libvips ${reportedSharp.version}/${reportedSharp.libvips} does not match pinned ${PINNED_TOOLS.sharp}/${PINNED_TOOLS.libvips}.`
    );
  }
  if (
    reportedC2paVersion !== undefined &&
    reportedC2paVersion !== PINNED_TOOLS.c2paNode
  ) {
    pinErrors.push(
      `@contentauth/c2pa-node ${reportedC2paVersion} does not match pinned ${PINNED_TOOLS.c2paNode}.`
    );
  }

  const certificate: OpenSslCertificateRead = readCertificateWithOpenSsl(
    join(
      REPOSITORY_ROOT,
      'tools',
      'verification',
      'fixtures',
      'c2pa',
      'test-signer-cert.pem'
    )
  );

  const report = {
    runtime: {node: process.version},
    pinnedTools: {
      exiftool: PINNED_TOOLS.exiftool,
      libvips: PINNED_TOOLS.libvips,
      sharp: PINNED_TOOLS.sharp,
      c2paNode: PINNED_TOOLS.c2paNode,
      openssl: PINNED_TOOLS.openssl,
    },
    tools: {
      exiftool: {version: reportedExifToolVersion},
      sharp: reportedSharp,
      c2paNode: {version: reportedC2paVersion},
      openssl: {version: certificate.version},
    },
    fixtures: fixtureReports,
    certificate,
    pinErrors,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (pinErrors.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${errorMessage(error)}\n`);
  process.exitCode = 1;
});
