# Website

- Style components with StyleX. Before defining or applying styles, read
  [StyleX authoring](guides/stylex-authoring.md).
- Put formatting and lint configuration, including StyleX rule changes, in
  the root Vite+ config. Keep this package's Vite config for bundler wiring.
  `src/index.css` is only the global reset and Vite's StyleX stylesheet entry.
- The authoring guide is an upstream snapshot from
  `facebook/stylex@8aad6b615170471684021562e3898a2e0df594c9`, excluded from
  formatting. Refresh it from upstream instead of editing it.
- Site features stay in the browser and use only the library's public API.
