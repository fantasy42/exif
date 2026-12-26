import {buildSliceJpeg} from '../support/jpeg-slice.ts';

export const FIXTURE_GENERATORS: Readonly<Record<string, () => Uint8Array>> = {
  jpegSliceBasic: () => buildSliceJpeg({make: 'Slice Camera', orientation: 6}),
  jpegSliceWithoutExif: () => buildSliceJpeg({}),
};
