import * as stylex from '@stylexjs/stylex';

// Blue and Slate are Radix Colors 3.0.0 light scales (MIT),
// https://www.radix-ui.com/colors.
// Replace these raw values when the brand palette changes. Components read
// semantic tokens from colors.stylex.ts.
export const palette = stylex.defineVars({
  blue1: '#fbfdff',
  blue2: '#f4faff',
  blue3: '#e6f4fe',
  blue4: '#d5efff',
  blue5: '#c2e5ff',
  blue6: '#acd8fc',
  blue7: '#8ec8f6',
  blue8: '#5eb1ef',
  blue9: '#0090ff',
  blue10: '#0588f0',
  blue11: '#0d74ce',
  blue12: '#113264',
  slate1: '#fcfcfd',
  slate2: '#f9f9fb',
  slate3: '#f0f0f3',
  slate4: '#e8e8ec',
  slate5: '#e0e1e6',
  slate6: '#d9d9e0',
  slate7: '#cdced6',
  slate8: '#b9bbc6',
  slate9: '#8b8d98',
  slate10: '#80838d',
  slate11: '#60646c',
  slate12: '#1c2024',
  white: '#ffffff',
});
