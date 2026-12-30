import * as stylex from '@stylexjs/stylex';

import {colors} from './theme/colors.stylex';
import {radius} from './theme/radii.stylex';
import {space} from './theme/space.stylex';
import {
  fontFamily,
  fontSize,
  fontWeight,
  letterSpacing,
  lineHeight,
} from './theme/typography.stylex';

const styles = stylex.create({
  page: {
    display: 'grid',
    placeItems: 'center',
    minHeight: '100svh',
    padding: space[24],
    fontFamily: fontFamily.text,
    color: colors.text,
    backgroundColor: colors.surfaceSubtle,
  },
  panel: {
    display: 'grid',
    rowGap: space[8],
    maxWidth: '32.5rem',
    padding: space[32],
    backgroundColor: colors.canvas,
    borderColor: colors.border,
    borderStyle: 'solid',
    borderRadius: radius[16],
  },
  title: {
    margin: 0,
    fontFamily: fontFamily.display,
    fontSize: fontSize['3xl'],
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight['3xl'],
    color: colors.text,
    letterSpacing: letterSpacing['3xl'],
  },
  text: {
    margin: 0,
    fontSize: fontSize.md,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.md,
    color: colors.textMuted,
    letterSpacing: letterSpacing.md,
  },
});

export function App() {
  return (
    <main {...stylex.props(styles.page)}>
      <section {...stylex.props(styles.panel)}>
        <h1 {...stylex.props(styles.title)}>Website scaffold</h1>
        <p {...stylex.props(styles.text)}>
          React, TypeScript, Vite+, and StyleX are ready.
        </p>
      </section>
    </main>
  );
}
