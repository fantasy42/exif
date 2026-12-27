import {buildSliceJpeg} from '../support/jpeg-slice.ts';
import {
  buildJpegCarrierFixture,
  buildMalformedExifFixture,
  buildMalformedOptionalFamiliesFixture,
} from '../support/jpeg-inspection-fixtures.ts';

export const FIXTURE_GENERATORS: Readonly<Record<string, () => Uint8Array>> = {
  jpegSliceBasic: () => buildSliceJpeg({make: 'Slice Camera', orientation: 6}),
  jpegSliceWithoutExif: () => buildSliceJpeg({}),
  jpegCarriersComprehensive: () => buildJpegCarrierFixture(),
  jpegMalformedExifFamily: () => buildMalformedExifFixture(),
  jpegMalformedOptionalFamilies: () => buildMalformedOptionalFamiliesFixture(),
};
