import * as stylex from '@stylexjs/stylex';

const styles = stylex.create({
  page: {
    display: 'grid',
    placeItems: 'center',
    minHeight: '100svh',
    padding: 24,
    fontFamily: 'system-ui, sans-serif',
    color: '#1f2328',
    backgroundColor: '#f5f5f2',
  },
  panel: {
    display: 'grid',
    rowGap: 8,
    maxWidth: 520,
    padding: 32,
    backgroundColor: '#ffffff',
    borderColor: '#d8d8d2',
    borderStyle: 'solid',
    borderWidth: 1,
    borderRadius: 16,
  },
  title: {
    margin: 0,
    fontSize: 28,
    fontWeight: 600,
    lineHeight: 1.2,
  },
  text: {
    margin: 0,
    fontSize: 16,
    lineHeight: 1.5,
    color: '#59636e',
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
