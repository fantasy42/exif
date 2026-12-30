import * as stylex from '@stylexjs/stylex';

// A type step is the combination of fontSize, lineHeight and letterSpacing
// under the same key. Values follow Radix Themes' nine-step scale in rem.
// SF Pro Text is the small optical size (below 20pt); SF Pro Display is the
// large one (20pt and above), used from the 3xl step upward.
export const fontFamily = stylex.defineConsts({
  display:
    "'SF Pro Display', ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
  text: "'SF Pro Text', ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
  mono: "'SF Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
});

export const fontWeight = stylex.defineConsts({
  regular: 400,
  medium: 500,
  semibold: 600,
  bold: 700,
});

export const fontSize = stylex.defineConsts({
  xs: '0.75rem',
  sm: '0.875rem',
  md: '1rem',
  lg: '1.125rem',
  xl: '1.25rem',
  '2xl': '1.5rem',
  '3xl': '1.75rem',
  '4xl': '2.1875rem',
  display: '3.75rem',
});

export const lineHeight = stylex.defineConsts({
  xs: '1rem',
  sm: '1.25rem',
  md: '1.5rem',
  lg: '1.625rem',
  xl: '1.75rem',
  '2xl': '1.875rem',
  '3xl': '2.25rem',
  '4xl': '2.5rem',
  display: '3.75rem',
});

export const letterSpacing = stylex.defineConsts({
  xs: '0.0025em',
  sm: '0',
  md: '0',
  lg: '-0.0025em',
  xl: '-0.005em',
  '2xl': '-0.00625em',
  '3xl': '-0.0075em',
  '4xl': '-0.01em',
  display: '-0.025em',
});
