import type {
  EditPlan,
  Inspection,
} from '../../../packages/library/src/core/model.ts';

import {mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

import {describe, expect, test} from 'vite-plus/test';

import {parseJpeg} from '../../../packages/library/src/codecs/jpeg.ts';
import {BASELINE_IMAGE_FIELD_IDS} from '../../../packages/library/src/core/registry.ts';
import {isUnknownRecord} from '../../../packages/library/src/core/unknown.ts';
import {
  applyPlan,
  inspect,
  planClean,
} from '../../../packages/library/src/index.ts';
import {REPOSITORY_ROOT, loadFixtures} from '../src/fixtures.ts';
import {PINNED_TOOLS} from '../src/pins.ts';
import {
  decodeWithPillow,
  decodeWithSharp,
  readWithC2pa,
  readWithExifToolNumeric,
} from '../src/readers.ts';

const loaded = loadFixtures();
const byId = new Map(
  loaded.fixtures.map((fixture) => [fixture.record.id, fixture])
);

function fixtureBytes(id: string): Uint8Array {
  const found = byId.get(id);
  if (!found) {
    throw new Error(`Fixture ${id} is missing.`);
  }
  return found.bytes;
}

function diagnosticCodes(inspection: Inspection): Set<string> {
  return new Set(
    inspection.entries.flatMap((entry) =>
      entry.diagnostics.map((diagnostic) => diagnostic.code)
    )
  );
}

function acknowledgementCodes(plan: EditPlan): Array<string> {
  return [
    ...new Set(
      plan.effects
        .filter((effect) => effect.requiresAcknowledgement)
        .map((effect) => effect.code)
    ),
  ];
}

describe('JPEG gate corpus', () => {
  test('covers every required field, carrier and failure scenario', async () => {
    expect(loaded.errors).toEqual([]);
    const fieldIds = new Set<string>();
    const disagreementIds = new Set<string>();
    for (const fixture of loaded.fixtures) {
      const inspected = await inspect(fixture.bytes);
      if (!inspected.ok) {
        continue;
      }
      for (const field of inspected.value.subjects[0]?.fields ?? []) {
        fieldIds.add(field.field);
        if (field.disagreement) {
          disagreementIds.add(field.field);
        }
      }
    }
    for (const fieldId of BASELINE_IMAGE_FIELD_IDS) {
      expect(fieldIds.has(fieldId), fieldId).toBe(true);
    }
    expect(disagreementIds.size).toBeGreaterThan(0);

    const restart = parseJpeg(fixtureBytes('jpeg-restart-progressive'));
    expect(restart.ok).toBe(true);
    if (restart.ok) {
      expect(
        restart.value.markers.filter((marker) => marker.marker === 0xdd)
      ).toHaveLength(1);
      expect(
        restart.value.markers.filter((marker) => marker.marker === 0xc2)
      ).toHaveLength(1);
      expect(restart.value.scans).toHaveLength(10);
      expect(
        restart.value.scans.every((scan) => scan.restartMarkerCount > 0)
      ).toBe(true);
    }
    const progressive = parseJpeg(
      fixtureBytes('jpeg-progressive-xmp-iptc-com')
    );
    expect(progressive.ok).toBe(true);
    if (progressive.ok) {
      expect(progressive.value.scans.length).toBeGreaterThan(1);
    }

    const comprehensive = await inspect(
      fixtureBytes('jpeg-carriers-comprehensive')
    );
    expect(comprehensive.ok).toBe(true);
    if (comprehensive.ok) {
      expect(
        comprehensive.value.resources.some(
          (resource) => resource.kind === 'preview'
        )
      ).toBe(true);
      expect(
        comprehensive.value.resources.some(
          (resource) => resource.kind === 'embedded-image'
        )
      ).toBe(true);
      expect(
        comprehensive.value.entries.filter(
          (entry) => entry.key === 'container:MPF/MPEntry'
        )
      ).toHaveLength(3);
      const occurrences = comprehensive.value.subjects[0]!.fields.flatMap(
        (field) => field.occurrences
      );
      expect(
        occurrences.some((occurrence) =>
          occurrence.scope.includes('xmp-extended')
        )
      ).toBe(true);
    }
    const progressiveInspection = await inspect(
      fixtureBytes('jpeg-progressive-xmp-iptc-com')
    );
    expect(progressiveInspection.ok).toBe(true);
    if (progressiveInspection.ok) {
      const comments =
        progressiveInspection.value.subjects[0]!.fields.find(
          (field) => field.field === 'comment'
        )?.occurrences.filter((occurrence) =>
          occurrence.scope.includes('jpeg:com:')
        ) ?? [];
      expect(comments.length).toBeGreaterThanOrEqual(2);
    }

    const multiChunkIcc = parseJpeg(fixtureBytes('jpeg-multi-chunk-icc'));
    expect(multiChunkIcc.ok).toBe(true);
    if (multiChunkIcc.ok) {
      expect(
        multiChunkIcc.value.markers.filter(
          (marker) =>
            marker.marker === 0xe2 &&
            marker.hasLength &&
            new TextDecoder().decode(marker.payload.subarray(0, 12)) ===
              'ICC_PROFILE\0'
        )
      ).toHaveLength(2);
    }
    const iccInspection = await inspect(fixtureBytes('jpeg-multi-chunk-icc'));
    expect(iccInspection.ok).toBe(true);
    if (iccInspection.ok) {
      expect(
        iccInspection.value.entries.find((entry) => entry.key === 'icc:profile')
          ?.raw.bytes?.byteLength
      ).toBe(588);
    }

    const invalid = await inspect(fixtureBytes('jpeg-invalid-unknown-values'));
    expect(invalid.ok).toBe(true);
    if (invalid.ok) {
      const codes = diagnosticCodes(invalid.value);
      expect(codes.has('EXIF_DATE_INVALID')).toBe(true);
      expect(codes.has('COORDINATE_COMPANION_MISSING')).toBe(true);
      expect(codes.has('VALUE_INVALID')).toBe(true);
    }
    const adversarial = await inspect(
      fixtureBytes('jpeg-adversarial-structures')
    );
    expect(adversarial.ok).toBe(true);
    if (adversarial.ok) {
      const codes = diagnosticCodes(adversarial.value);
      expect(codes.has('TIFF_INVALID')).toBe(true);
      expect(codes.has('XML_DTD_FORBIDDEN')).toBe(true);
    }
    const malformedFamily = await inspect(
      fixtureBytes('jpeg-malformed-exif-family')
    );
    expect(malformedFamily.ok).toBe(true);
    if (malformedFamily.ok) {
      expect(diagnosticCodes(malformedFamily.value).size).toBeGreaterThan(0);
    }
    const malformedOptional = await inspect(
      fixtureBytes('jpeg-malformed-optional-families')
    );
    expect(malformedOptional.ok).toBe(true);
    if (malformedOptional.ok) {
      expect(diagnosticCodes(malformedOptional.value).size).toBeGreaterThan(0);
    }
    const truncated = await inspect(
      fixtureBytes('jpeg-malformed-truncated-exif')
    );
    expect(truncated.ok).toBe(false);
    if (!truncated.ok) {
      expect(truncated.error.code).toBe('JPEG_INVALID');
    }

    const c2paFixtures: Record<string, number> = {
      'jpeg-c2pa-ai-claim': 1,
      'jpeg-c2pa-capture-signed': 1,
      'jpeg-c2pa-edit-chain': 2,
      'jpeg-c2pa-update-chain': 3,
    };
    for (const [id, manifestCount] of Object.entries(c2paFixtures)) {
      const c2pa = await inspect(fixtureBytes(id));
      expect(c2pa.ok, id).toBe(true);
      if (!c2pa.ok) {
        continue;
      }
      const proof = c2pa.value.proofs.find(
        (candidate) => candidate.kind === 'c2pa-store'
      );
      expect(proof, id).toBeDefined();
      if (!proof) {
        continue;
      }
      expect(
        proof.claims.filter((claim) => claim.raw.type === 'c2pa.manifest')
          .length,
        id
      ).toBe(manifestCount);
      expect(proof.verification, id).toBe('not-performed');
      expect(
        proof.resources.some(
          (resource) =>
            resource.kind === 'preview' &&
            resource.preview !== undefined &&
            resource.preview.byteLength > 0
        ),
        id
      ).toBe(true);
    }
    const editChain = await inspect(fixtureBytes('jpeg-c2pa-edit-chain'));
    expect(editChain.ok).toBe(true);
    if (editChain.ok) {
      const proof = editChain.value.proofs.find(
        (candidate) => candidate.kind === 'c2pa-store'
      );
      const serialized = JSON.stringify(proof?.claims);
      expect(serialized).toContain('trainedAlgorithmicMedia');
      expect(serialized).toContain('parentOf');
      expect(serialized).toContain('componentOf');
      const ingredientLabels = (proof?.claims ?? [])
        .flatMap((claim) => claim.assertions ?? [])
        .filter((claim) => claim.label.startsWith('c2pa.ingredient'));
      expect(ingredientLabels.length).toBeGreaterThan(0);
      for (const ingredient of ingredientLabels) {
        expect(isUnknownRecord(ingredient.decoded)).toBe(true);
      }
    }
  });
});

describe('JPEG gate documentation', () => {
  test('matches the registry, capability matrix and documented effect codes', async () => {
    const registryDoc = readFileSync(
      join(REPOSITORY_ROOT, 'docs', 'tech-design', 'core', 'field-registry.md'),
      'utf8'
    );
    const documentedFields = new Set(
      [...registryDoc.matchAll(/^\| `([^`]+)`/gmu)].map((match) => match[1])
    );
    for (const fieldId of BASELINE_IMAGE_FIELD_IDS) {
      expect(documentedFields.has(fieldId), fieldId).toBe(true);
    }
    const matrixDoc = readFileSync(
      join(
        REPOSITORY_ROOT,
        'docs',
        'tech-design',
        'assurance',
        'capability-matrix.md'
      ),
      'utf8'
    );
    const jpegRow = matrixDoc
      .split(/\r?\n/u)
      .find((line) => line.startsWith('| JPEG |'));
    expect(jpegRow).toBeDefined();
    expect(jpegRow).toContain('all 37');
    expect(jpegRow).toContain(
      '`technical.bitsPerChannel` is structural read-only'
    );
    expect(jpegRow).toContain('yes (APP11)');
    expect(jpegRow).toContain('no native signature family');
    expect(jpegRow).toContain('EXIF/IFD1/JFXX/MPF/C2PA previews');

    const inspected = await inspect(fixtureBytes('jpeg-baseline-exif-rich'));
    expect(inspected.ok).toBe(true);
    if (inspected.ok) {
      expect(inspected.value.capabilities.operations).toEqual({
        edit: true,
        clean: true,
      });
      for (const fieldId of BASELINE_IMAGE_FIELD_IDS) {
        const capability = inspected.value.capabilities.fields[fieldId];
        expect(capability?.read, fieldId).toBe(true);
        if (fieldId === 'technical.bitsPerChannel') {
          expect(capability, fieldId).toEqual({
            read: true,
            add: false,
            edit: false,
            delete: false,
            reason: 'STRUCTURAL_READ_ONLY',
          });
        } else {
          expect(capability, fieldId).toEqual({
            read: true,
            add: true,
            edit: true,
            delete: true,
          });
        }
      }
    }

    const dossier = readFileSync(
      join(REPOSITORY_ROOT, 'docs', 'tech-design', 'formats', 'jpeg.md'),
      'utf8'
    );
    for (const code of [
      'COPY_REMAINS',
      'INTERPRETATION_CHANGED',
      'RESIDUE_REMOVED',
      'MANIFEST_INVALIDATED',
    ]) {
      expect(dossier.includes(code), code).toBe(true);
    }
  });
});

describe('JPEG gate independent validation', () => {
  test('clean outputs open in ExifTool, sharp and Pillow with equal pixels and no proofs', async () => {
    const ids = [
      'jpeg-baseline-exif-rich',
      'jpeg-camera-canon-eos-600d',
      'jpeg-phone-iphone-7-plus',
      'jpeg-imagemagick-photo',
      'jpeg-progressive-xmp-iptc-com',
      'jpeg-restart-progressive',
      'jpeg-baseline-conflicting-copies',
      'jpeg-c2pa-ai-claim',
      'jpeg-trailing-residue',
    ];
    const directory = join(
      REPOSITORY_ROOT,
      '.temp',
      `gate-clean-${String(Date.now())}`
    );
    mkdirSync(directory, {recursive: true});
    try {
      for (const id of ids) {
        const fixture = byId.get(id);
        expect(fixture, id).toBeDefined();
        if (!fixture?.filePath) {
          throw new Error(`Gate fixture ${id} has no committed file.`);
        }
        const planned = await planClean(fixture.bytes);
        expect(planned.ok, id).toBe(true);
        if (!planned.ok) {
          continue;
        }
        expect(planned.value.applicable, id).toBe(true);
        const acknowledgements = acknowledgementCodes(planned.value);
        const applied = await applyPlan(
          fixture.bytes,
          planned.value,
          acknowledgements.length === 0
            ? undefined
            : {acknowledged: acknowledgements}
        );
        expect(applied.ok, id).toBe(true);
        if (!applied.ok) {
          continue;
        }
        const afterPath = join(directory, `${id}.jpg`);
        writeFileSync(afterPath, applied.value.output);
        const [sharpBefore, sharpAfter, pillowBefore, pillowAfter] =
          await Promise.all([
            decodeWithSharp(fixture.filePath, {applyOrientation: false}),
            decodeWithSharp(afterPath, {applyOrientation: false}),
            decodeWithPillow(fixture.filePath, {applyOrientation: false}),
            decodeWithPillow(afterPath, {applyOrientation: false}),
          ]);
        expect(sharpAfter.width, id).toBe(sharpBefore.width);
        expect(sharpAfter.height, id).toBe(sharpBefore.height);
        expect(sharpAfter.pixelSha256, id).toBe(sharpBefore.pixelSha256);
        expect(pillowAfter.pixelSha256, id).toBe(pillowBefore.pixelSha256);
        expect(sharpAfter.pixelSha256, id).toBe(pillowAfter.pixelSha256);
        const exifTool = await readWithExifToolNumeric(afterPath);
        expect(exifTool.version, id).toBe(PINNED_TOOLS.exiftool);
        expect(exifTool.warnings, id).toEqual([]);
        const c2pa = await readWithC2pa(afterPath);
        expect(c2pa.manifestCount, id).toBe(0);
        const inspected = await inspect(applied.value.output);
        expect(inspected.ok, id).toBe(true);
      }
    } finally {
      rmSync(directory, {recursive: true, force: true});
    }
  }, 120_000);
});
