import react from '@vitejs/plugin-react';
import stylex from '@stylexjs/unplugin/vite';
import {defineConfig} from 'vite-plus';

export default defineConfig({
  plugins: [
    stylex({
      useCSSLayers: {before: ['reset']},
    }),
    react(),
  ],
});
