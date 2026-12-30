import * as stylex from '@stylexjs/stylex';

import {palette} from './palette.stylex';

// Semantic colors. Components use these roles so a future theme can replace
// the values below without changing component styles.
export const colors = stylex.defineVars({
  canvas: palette.white,
  surfaceSubtle: palette.slate2,
  surfaceMuted: palette.slate3,
  surfaceBrand: palette.blue2,
  surfaceBrandHover: palette.blue3,
  surfaceBrandStrong: palette.blue11,
  surfaceBrandVivid: palette.blue9,
  text: palette.slate12,
  textMuted: palette.slate11,
  textBrand: palette.blue11,
  textBrandStrong: palette.blue12,
  textOnBrand: palette.white,
  borderSubtle: palette.slate6,
  border: palette.slate7,
  borderControl: palette.slate10,
  action: palette.blue11,
  actionHover: palette.blue12,
  actionText: palette.white,
});
