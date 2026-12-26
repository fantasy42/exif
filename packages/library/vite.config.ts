import {defineConfig} from 'vite-plus';

export default defineConfig({
  pack: {
    entry: ['src/index.ts', 'src/images.ts', 'src/documents.ts'],
    format: ['esm', 'cjs'],
    fixedExtension: false,
    deps: {
      resolveDepSubpath: true,
    },
    dts: {
      generator: 'tsrs',
    },
  },
});
