import type {FlashValue, Result} from '../contracts/model.ts';

import {error} from '../contracts/diagnostics.ts';
import {ok} from '../contracts/result.ts';

const EXIF_FLASH_VALUES = new Set<number>([
  0x00_00, 0x00_01, 0x00_05, 0x00_07, 0x00_08, 0x00_09, 0x00_0d, 0x00_0f,
  0x00_10, 0x00_14, 0x00_18, 0x00_19, 0x00_1d, 0x00_1f, 0x00_20, 0x00_30,
  0x00_41, 0x00_45, 0x00_47, 0x00_49, 0x00_4d, 0x00_4f, 0x00_59, 0x00_5d,
  0x00_5f,
]);

export function decodeExifFlash(input: number): Result<FlashValue> {
  if (!Number.isInteger(input) || !EXIF_FLASH_VALUES.has(input)) {
    return {
      ok: false,
      error: error(
        'FLASH_INVALID',
        'EXIF Flash value is not one of the standard numeric codes.'
      ),
    };
  }
  const returnBits = (input >> 1) & 3;
  const modeBits = (input >> 3) & 3;
  const fired = (input & 1) === 1;
  const mode =
    modeBits === 1
      ? 'on'
      : modeBits === 2
        ? 'off'
        : modeBits === 3
          ? 'auto'
          : 'unknown';
  return ok({
    kind: 'flash',
    fired,
    mode,
    redEye: (input & 0x40) !== 0,
    returnDetected: returnBits === 2 ? false : returnBits === 3 ? true : null,
  });
}

export function encodeExifFlash(value: FlashValue): Result<number> {
  for (const candidate of EXIF_FLASH_VALUES) {
    const decoded = decodeExifFlash(candidate);
    if (!decoded.ok) {
      continue;
    }
    const current = decoded.value;
    if (
      current.fired === value.fired &&
      current.mode === value.mode &&
      current.redEye === value.redEye &&
      current.returnDetected === value.returnDetected
    ) {
      return ok(candidate);
    }
  }
  return {
    ok: false,
    error: error(
      'VALUE_NOT_REPRESENTABLE',
      'Flash value has no exact standard EXIF numeric representation.'
    ),
  };
}
