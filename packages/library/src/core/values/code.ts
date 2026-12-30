import type {CodeValue, Result} from '../contracts/model.ts';

import {error} from '../contracts/diagnostics.ts';
import {ok} from '../contracts/result.ts';

interface CodeSchemeDefinition {
  labels: Readonly<Record<string, string>>;
  xmp: Readonly<Record<string, string>>;
}

export const CODE_SCHEMES: Readonly<Record<string, CodeSchemeDefinition>> = {
  'exif.orientation': {
    labels: {
      '1': 'Horizontal (normal)',
      '2': 'Mirror horizontal',
      '3': 'Rotate 180',
      '4': 'Mirror vertical',
      '5': 'Mirror horizontal and rotate 270 CW',
      '6': 'Rotate 90 CW',
      '7': 'Mirror horizontal and rotate 90 CW',
      '8': 'Rotate 270 CW',
    },
    xmp: {
      'Horizontal (normal)': '1',
      'Mirror horizontal': '2',
      'Rotate 180': '3',
      'Mirror vertical': '4',
      'Mirror horizontal and rotate 270 CW': '5',
      'Rotate 90 CW': '6',
      'Mirror horizontal and rotate 90 CW': '7',
      'Rotate 270 CW': '8',
    },
  },
  'exif.whiteBalance': {
    labels: {'0': 'Auto', '1': 'Manual'},
    xmp: {Auto: '0', Manual: '1'},
  },
  'exif.meteringMode': {
    labels: {
      '0': 'Unknown',
      '1': 'Average',
      '2': 'Center-weighted average',
      '3': 'Spot',
      '4': 'Multi-spot',
      '5': 'Pattern',
      '6': 'Partial',
      '255': 'Other',
    },
    xmp: {
      Unknown: '0',
      Average: '1',
      CenterWeightedAverage: '2',
      Spot: '3',
      MultiSpot: '4',
      Pattern: '5',
      Partial: '6',
      Other: '255',
    },
  },
  'exif.exposureMode': {
    labels: {'0': 'Auto', '1': 'Manual', '2': 'Auto bracket'},
    xmp: {Auto: '0', Manual: '1', 'Auto bracket': '2'},
  },
  'exif.contrast': {
    labels: {'0': 'Normal', '1': 'Soft', '2': 'Hard'},
    xmp: {Normal: '0', Soft: '1', Hard: '2'},
  },
  'exif.saturation': {
    labels: {'0': 'Normal', '1': 'Low', '2': 'High'},
    xmp: {Normal: '0', Low: '1', High: '2'},
  },
  'exif.sharpness': {
    labels: {'0': 'Normal', '1': 'Soft', '2': 'Hard'},
    xmp: {Normal: '0', Soft: '1', Hard: '2'},
  },
  'exif.sceneType': {
    labels: {'1': 'Directly photographed'},
    xmp: {'Directly photographed': '1'},
  },
  'exif.colorSpace': {
    labels: {'1': 'sRGB', '2': 'Adobe RGB', '65535': 'Uncalibrated'},
    xmp: {sRGB: '1', 'Adobe RGB': '2', Uncalibrated: '65535'},
  },
  'exif.exposureProgram': {
    labels: {
      '0': 'Not defined',
      '1': 'Manual',
      '2': 'Program AE',
      '3': 'Aperture priority',
      '4': 'Shutter priority',
      '5': 'Creative program',
      '6': 'Action program',
      '7': 'Portrait mode',
      '8': 'Landscape mode',
    },
    xmp: {},
  },
  'exif.sensitivityType': {
    labels: {
      '0': 'Unknown',
      '1': 'Standard output sensitivity',
      '2': 'Recommended exposure index',
      '3': 'ISO speed',
      '4': 'Standard output sensitivity and recommended exposure index',
      '5': 'Standard output sensitivity and ISO speed',
      '6': 'Recommended exposure index and ISO speed',
      '7': 'Standard output sensitivity, recommended exposure index and ISO speed',
    },
    xmp: {},
  },
  'exif.sceneCaptureType': {
    labels: {
      '0': 'Standard',
      '1': 'Landscape',
      '2': 'Portrait',
      '3': 'Night scene',
    },
    xmp: {Standard: '0', Landscape: '1', Portrait: '2', Night: '3'},
  },
};

export function codeFromExifNumber(
  scheme: string,
  code: number
): Result<CodeValue> {
  const definition = CODE_SCHEMES[scheme];
  if (!definition) {
    return {
      ok: false,
      error: error('VALUE_INVALID', `Unknown code scheme "${scheme}".`),
    };
  }
  if (!Number.isSafeInteger(code) || code < 0) {
    return {
      ok: false,
      error: error(
        'VALUE_INVALID',
        'EXIF code must be a non-negative integer.'
      ),
    };
  }
  const text = String(code);
  const label = definition.labels[text];
  return ok({
    kind: 'code',
    scheme,
    code: text,
    ...(label === undefined ? null : {label}),
  });
}

export function codeFromXmpValue(
  scheme: string,
  text: string
): Result<CodeValue> {
  const definition = CODE_SCHEMES[scheme];
  if (!definition) {
    return {
      ok: false,
      error: error('VALUE_INVALID', `Unknown code scheme "${scheme}".`),
    };
  }
  const code = definition.xmp[text];
  if (code === undefined) {
    return {
      ok: false,
      error: error(
        'VALUE_INVALID',
        `"${text}" is not a controlled XMP value for ${scheme}.`
      ),
    };
  }
  const label = definition.labels[code];
  return ok({
    kind: 'code',
    scheme,
    code,
    ...(label === undefined ? null : {label}),
  });
}

export function codeToExifNumber(value: CodeValue): Result<number> {
  if (!/^(0|[1-9]\d*)$/.test(value.code)) {
    return {
      ok: false,
      error: error(
        'VALUE_NOT_REPRESENTABLE',
        `Code "${value.code}" is not a non-negative EXIF integer.`
      ),
    };
  }
  const number = Number(value.code);
  if (!Number.isSafeInteger(number) || number > 0xff_ff_ff_ff) {
    return {
      ok: false,
      error: error(
        'VALUE_NOT_REPRESENTABLE',
        'Code does not fit in an EXIF integer.'
      ),
    };
  }
  return ok(number);
}

export function codeToXmpValue(value: CodeValue): Result<string> {
  const definition = CODE_SCHEMES[value.scheme];
  if (!definition) {
    return {
      ok: false,
      error: error('VALUE_INVALID', `Unknown code scheme "${value.scheme}".`),
    };
  }
  if (!Object.values(definition.xmp).includes(value.code)) {
    return {
      ok: false,
      error: error(
        'VALUE_NOT_REPRESENTABLE',
        `Code ${value.code} has no controlled XMP value for ${value.scheme}.`
      ),
    };
  }
  return ok(value.code);
}
