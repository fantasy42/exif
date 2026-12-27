import type {JsonValue} from './json.ts';

import {Reader} from '@contentauth/c2pa-node';
import {exiftoolPath} from 'exiftool-vendored';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import sharp from 'sharp';

import {errorMessage, isJsonObject, parseJson} from './json.ts';
import {findPython} from './python.ts';

export interface ExifToolRead {
  tool: 'exiftool';
  version: string;
  command: string;
  tags: {[key: string]: JsonValue};
  warnings: Array<string>;
}

export interface SharpDecode {
  tool: 'libjpeg-turbo (sharp)';
  version: string;
  libvips: string;
  codec: string;
  command: string;
  width: number;
  height: number;
  channels: number;
  pixelSha256: string;
}

export interface PillowDecode {
  tool: 'Pillow (libjpeg-turbo)';
  version: string;
  libjpegTurbo: string;
  command: string;
  width: number;
  height: number;
  channels: number;
  pixelSha256: string;
}

export interface DecodeOptions {
  applyOrientation?: boolean;
}

export interface C2paAction {
  action?: string;
  digitalSourceType?: string;
  softwareAgent?: string;
}

export interface C2paRead {
  tool: '@contentauth/c2pa-node';
  version: string;
  command: string;
  manifestCount: number;
  activeLabel?: string;
  activeManifest?: {
    claimVersion?: number;
    claimGenerator?: string;
    actions: Array<C2paAction>;
    signatureInfo?: {
      alg?: string;
      commonName?: string;
      issuer?: string;
      serialNumber?: string;
    };
    hasThumbnail: boolean;
  };
  error?: string;
}

export interface C2paFullRead {
  tool: '@contentauth/c2pa-node';
  version: string;
  command: string;
  store: JsonValue;
  activeLabel?: string;
  manifestLabels: Array<string>;
}

export interface OpenSslCertificateRead {
  tool: 'openssl';
  version: string;
  command: string;
  subject?: string;
  issuer?: string;
  serial?: string;
  notBefore?: string;
  notAfter?: string;
  derSha256: string;
  derBytes: number;
}

function hashBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function outputText(value: string | Buffer | null | undefined): string {
  if (value === null || value === undefined) {
    return '';
  }
  return typeof value === 'string' ? value : value.toString('utf8');
}

async function runExifTool(
  filePath: string,
  displayPath: string,
  numeric: boolean
): Promise<ExifToolRead> {
  const executable = await exiftoolPath();
  const versionResult = spawnSync(executable, ['-ver'], {encoding: 'utf8'});
  if (versionResult.status !== 0) {
    throw new Error(
      `exiftool -ver failed: ${outputText(versionResult.stderr)}`
    );
  }
  const readResult = spawnSync(
    executable,
    ['-json', '-G1', '-a', '-s', ...(numeric ? ['-n'] : []), filePath],
    {encoding: 'utf8'}
  );
  if (readResult.status !== 0) {
    throw new Error(`exiftool read failed: ${outputText(readResult.stderr)}`);
  }
  const parsed = parseJson(readResult.stdout);
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    !isJsonObject(parsed[0])
  ) {
    throw new Error('exiftool returned no JSON object for the fixture.');
  }
  const tags = parsed[0];
  const warnings: Array<string> = [];
  for (const key of ['ExifTool:Warning', 'ExifTool:Error']) {
    const value = tags[key];
    if (Array.isArray(value)) {
      warnings.push(...value.map(String));
    } else if (typeof value === 'string') {
      warnings.push(value);
    }
  }
  return {
    tool: 'exiftool',
    version: versionResult.stdout.trim(),
    command: `exiftool -json -G1 -a -s${numeric ? ' -n' : ''} ${displayPath}`,
    tags,
    warnings,
  };
}

export async function readWithExifTool(
  filePath: string,
  displayPath = filePath
): Promise<ExifToolRead> {
  return runExifTool(filePath, displayPath, false);
}

export async function readWithExifToolNumeric(
  filePath: string,
  displayPath = filePath
): Promise<ExifToolRead> {
  return runExifTool(filePath, displayPath, true);
}

export async function extractExifToolBinary(
  filePath: string,
  tag: string
): Promise<Uint8Array> {
  const executable = await exiftoolPath();
  const result = spawnSync(executable, ['-b', `-${tag}`, filePath], {
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`exiftool -b -${tag} failed: ${outputText(result.stderr)}`);
  }
  return new Uint8Array(result.stdout);
}

export async function decodeWithSharp(
  filePath: string,
  options: DecodeOptions = {}
): Promise<SharpDecode> {
  let pipeline = sharp(filePath, {
    failOn: 'error',
    limitInputPixels: 100_000_000,
  }).removeAlpha();
  if (options.applyOrientation !== false) {
    pipeline = pipeline.rotate();
  }
  const {data, info} = await pipeline.raw().toBuffer({resolveWithObject: true});
  const versions = sharpVersions();
  return {
    tool: 'libjpeg-turbo (sharp)',
    version: versions.version,
    libvips: versions.libvips,
    codec: versions.codec,
    command: `sharp(${filePath})${options.applyOrientation === false ? '' : '.rotate()'}.removeAlpha().raw()`,
    width: info.width,
    height: info.height,
    channels: info.channels,
    pixelSha256: hashBytes(new Uint8Array(data)),
  };
}

export function sharpVersions(): {
  version: string;
  libvips: string;
  codec: string;
} {
  return {
    version: sharp.versions.sharp,
    libvips: sharp.versions.vips,
    codec: sharp.versions.mozjpeg ?? 'unknown',
  };
}

export async function decodeWithPillow(
  filePath: string,
  options: DecodeOptions = {}
): Promise<PillowDecode> {
  const python = findPython();
  const script = join(import.meta.dirname, '..', 'python', 'decode_pixels.py');
  const args = [script, filePath];
  if (options.applyOrientation === false) {
    args.push('--ignore-orientation');
  }
  const result = spawnSync(python, args, {encoding: 'utf8'});
  if (result.status !== 0) {
    throw new Error(
      `Pillow decode failed: ${outputText(result.stderr) || outputText(result.stdout)}`
    );
  }
  const parsed = parseJson(result.stdout);
  if (
    !isJsonObject(parsed) ||
    typeof parsed.pillow !== 'string' ||
    typeof parsed.libjpegTurbo !== 'string' ||
    typeof parsed.width !== 'number' ||
    typeof parsed.height !== 'number' ||
    typeof parsed.channels !== 'number' ||
    typeof parsed.pixelSha256 !== 'string'
  ) {
    throw new Error('Pillow decode returned no usable pixel result.');
  }
  return {
    tool: 'Pillow (libjpeg-turbo)',
    version: parsed.pillow,
    libjpegTurbo: parsed.libjpegTurbo,
    command: `Pillow(${filePath})${options.applyOrientation === false ? '' : '.exif_transpose()'}.convert('RGB')`,
    width: parsed.width,
    height: parsed.height,
    channels: parsed.channels,
    pixelSha256: parsed.pixelSha256,
  };
}

function c2paNodeVersion(): string {
  const require = createRequire(import.meta.url);
  const packagePath = require.resolve('@contentauth/c2pa-node/package.json');
  const packageJson = parseJson(readFileSync(packagePath, 'utf8'));
  if (!isJsonObject(packageJson) || typeof packageJson.version !== 'string') {
    throw new Error('Could not read the @contentauth/c2pa-node version.');
  }
  return packageJson.version;
}

function readAction(value: JsonValue): C2paAction | null {
  if (!isJsonObject(value)) {
    return null;
  }
  return {
    ...(typeof value.action === 'string' ? {action: value.action} : null),
    ...(typeof value.digitalSourceType === 'string'
      ? {digitalSourceType: value.digitalSourceType}
      : null),
    ...(typeof value.softwareAgent === 'string'
      ? {softwareAgent: value.softwareAgent}
      : null),
  };
}

export async function readWithC2pa(filePath: string): Promise<C2paRead> {
  const version = c2paNodeVersion();
  const command = `Reader.fromAsset({path: ${filePath}, mimeType: 'image/jpeg'})`;
  try {
    const reader = await Reader.fromAsset({
      path: filePath,
      mimeType: 'image/jpeg',
    });
    if (reader === null) {
      return {
        tool: '@contentauth/c2pa-node',
        version,
        command,
        manifestCount: 0,
      };
    }
    const store = reader.json();
    const manifests = store.manifests ?? {};
    const activeLabel = reader.activeLabel();
    const active =
      activeLabel === undefined ? undefined : manifests[activeLabel];
    const actions: Array<C2paAction> = [];
    for (const assertion of active?.assertions ?? []) {
      if (!isJsonObject(assertion.data)) {
        continue;
      }
      const rawActions = assertion.data.actions;
      if (!Array.isArray(rawActions)) {
        continue;
      }
      for (const action of rawActions) {
        const parsed = readAction(action);
        if (parsed !== null) {
          actions.push(parsed);
        }
      }
    }
    const generator = active?.claim_generator_info?.[0];
    const signatureInfo = active?.signature_info ?? undefined;
    return {
      tool: '@contentauth/c2pa-node',
      version,
      command,
      manifestCount: Object.keys(manifests).length,
      ...(activeLabel === undefined ? null : {activeLabel}),
      ...(active === undefined
        ? null
        : {
            activeManifest: {
              ...(typeof active.claim_version === 'number'
                ? {claimVersion: active.claim_version}
                : null),
              ...(typeof generator?.version === 'string'
                ? {claimGenerator: `c2pa-rs ${generator.version}`}
                : null),
              actions,
              ...(signatureInfo === undefined
                ? null
                : {
                    signatureInfo: {
                      ...(typeof signatureInfo.alg === 'string'
                        ? {alg: signatureInfo.alg}
                        : null),
                      ...(typeof signatureInfo.common_name === 'string'
                        ? {commonName: signatureInfo.common_name}
                        : null),
                      ...(typeof signatureInfo.issuer === 'string'
                        ? {issuer: signatureInfo.issuer}
                        : null),
                      ...(typeof signatureInfo.cert_serial_number === 'string'
                        ? {
                            serialNumber: signatureInfo.cert_serial_number,
                          }
                        : null),
                    },
                  }),
              hasThumbnail: active.thumbnail !== undefined,
            },
          }),
    };
  } catch (error) {
    return {
      tool: '@contentauth/c2pa-node',
      version,
      command,
      manifestCount: 0,
      error: errorMessage(error),
    };
  }
}

export async function readWithC2paFull(
  filePath: string
): Promise<C2paFullRead> {
  const version = c2paNodeVersion();
  const command = `Reader.fromAsset({path: ${filePath}, mimeType: 'image/jpeg'})`;
  const reader = await Reader.fromAsset({
    path: filePath,
    mimeType: 'image/jpeg',
  });
  if (reader === null) {
    return {
      tool: '@contentauth/c2pa-node',
      version,
      command,
      store: {manifests: {}},
      manifestLabels: [],
    };
  }
  const store = parseJson(JSON.stringify(reader.json()));
  const manifests =
    isJsonObject(store) && isJsonObject(store.manifests) ? store.manifests : {};
  const activeLabel = reader.activeLabel();
  return {
    tool: '@contentauth/c2pa-node',
    version,
    command,
    store,
    ...(activeLabel === undefined ? null : {activeLabel}),
    manifestLabels: Object.keys(manifests),
  };
}

export async function readWithC2paResource(
  filePath: string,
  identifier: string
): Promise<Uint8Array> {
  const reader = await Reader.fromAsset({
    path: filePath,
    mimeType: 'image/jpeg',
  });
  if (reader === null) {
    throw new Error(`No C2PA manifest store in ${filePath}.`);
  }
  const output = {buffer: null as Buffer | null};
  const resource = await reader.resourceToAsset(identifier, output);
  const buffer = resource.buffer ?? output.buffer;
  if (!buffer) {
    throw new Error(`C2PA resource ${identifier} returned no bytes.`);
  }
  return new Uint8Array(buffer);
}

export function findOpenSsl(): string {
  const candidates = [
    process.env.OPENSSL_PATH,
    'openssl',
    process.platform === 'win32'
      ? String.raw`C:\Program Files\Git\usr\bin\openssl.exe`
      : undefined,
    process.platform === 'win32'
      ? String.raw`C:\Program Files\Git\mingw64\bin\openssl.exe`
      : undefined,
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    if (candidate !== 'openssl' && !existsSync(candidate)) {
      continue;
    }
    const result = spawnSync(candidate, ['version'], {encoding: 'utf8'});
    if (result.status === 0) {
      return candidate;
    }
  }
  throw new Error('OpenSSL was not found; set OPENSSL_PATH.');
}

export function readCertificateWithOpenSsl(
  certificatePath: string,
  inputFormat: 'PEM' | 'DER' = 'PEM'
): OpenSslCertificateRead {
  const executable = findOpenSsl();
  const versionResult = spawnSync(executable, ['version'], {
    encoding: 'utf8',
  });
  if (versionResult.status !== 0) {
    throw new Error(
      `openssl version failed: ${outputText(versionResult.stderr)}`
    );
  }
  const version = versionResult.stdout.trim();
  const inform = inputFormat === 'DER' ? ['-inform', 'DER'] : [];
  const details = spawnSync(
    executable,
    [
      'x509',
      ...inform,
      '-in',
      certificatePath,
      '-noout',
      '-subject',
      '-issuer',
      '-serial',
      '-dates',
      '-nameopt',
      'RFC2253',
    ],
    {encoding: 'utf8'}
  );
  if (details.status !== 0) {
    throw new Error(`openssl x509 failed: ${outputText(details.stderr)}`);
  }
  const fields: {[key: string]: string} = {};
  for (const line of details.stdout.split(/\r?\n/)) {
    const separator = line.indexOf('=');
    if (separator > 0) {
      fields[line.slice(0, separator)] = line.slice(separator + 1);
    }
  }
  const der = spawnSync(
    executable,
    ['x509', ...inform, '-in', certificatePath, '-outform', 'DER'],
    {encoding: 'buffer', maxBuffer: 16_777_216}
  );
  if (der.status !== 0) {
    throw new Error(
      `openssl x509 -outform DER failed: ${outputText(der.stderr)}`
    );
  }
  const derBytes = new Uint8Array(der.stdout);
  return {
    tool: 'openssl',
    version,
    command: `openssl x509 -in ${certificatePath} -noout -subject -issuer -serial -dates`,
    ...(fields.subject === undefined ? null : {subject: fields.subject}),
    ...(fields.issuer === undefined ? null : {issuer: fields.issuer}),
    ...(fields.serial === undefined ? null : {serial: fields.serial}),
    ...(fields.notBefore === undefined ? null : {notBefore: fields.notBefore}),
    ...(fields.notAfter === undefined ? null : {notAfter: fields.notAfter}),
    derSha256: hashBytes(derBytes),
    derBytes: derBytes.byteLength,
  };
}
