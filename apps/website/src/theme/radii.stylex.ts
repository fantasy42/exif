import * as stylex from '@stylexjs/stylex';

// Numeric keys name the radius in pixels at the default root size; values are
// rem. Use full for pills.
export const radius = stylex.defineConsts({
  0: '0',
  4: '0.25rem',
  8: '0.5rem',
  12: '0.75rem',
  16: '1rem',
  24: '1.5rem',
  full: '9999px',
});
