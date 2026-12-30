import {
  buildAdversarialFixture,
  buildFieldMatrixFixture,
  buildInvalidUnknownFixture,
  buildJpegCarrierFixture,
  buildMalformedExifFixture,
  buildMalformedOptionalFamiliesFixture,
  buildMultiChunkIccFixture,
} from '../support/jpeg/inspection-fixtures.ts';
import {buildSliceJpeg} from '../support/jpeg/slice.ts';

export const FIXTURE_GENERATORS: Readonly<Record<string, () => Uint8Array>> = {
  jpegSliceBasic: () => buildSliceJpeg({make: 'Slice Camera', orientation: 6}),
  jpegSliceWithoutExif: () => buildSliceJpeg({}),
  jpegFieldMatrix: () => buildFieldMatrixFixture(),
  jpegCarriersComprehensive: () => buildJpegCarrierFixture(),
  jpegMultiChunkIcc: () => buildMultiChunkIccFixture(),
  jpegInvalidUnknownValues: () => buildInvalidUnknownFixture(),
  jpegAdversarialStructures: () => buildAdversarialFixture(),
  jpegMalformedExifFamily: () => buildMalformedExifFixture(),
  jpegMalformedOptionalFamilies: () => buildMalformedOptionalFamiliesFixture(),
};
