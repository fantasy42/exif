import * as stylex from '@stylexjs/stylex';

// Keys are the equivalent pixel value on the 4px grid; values are rem so
// spacing follows the user's text-size setting. Read space[24] as 24px.
export const space = stylex.defineConsts({
  0: '0',
  4: '0.25rem',
  8: '0.5rem',
  12: '0.75rem',
  16: '1rem',
  24: '1.5rem',
  32: '2rem',
  40: '2.5rem',
  48: '3rem',
  64: '4rem',
  80: '5rem',
  96: '6rem',
  128: '8rem',
});
