import cloudflare from '@cloudflare/oxlint-config/vite-plus';
import {defineConfig} from 'vite-plus';

export default defineConfig({
  fmt: {
    trailingComma: 'es5',
    semi: true,
    printWidth: 80,
    singleQuote: true,
    bracketSpacing: false,
  },
  lint: {
    extends: [cloudflare],
    env: cloudflare.env,
    ignorePatterns: [
      ...cloudflare.ignorePatterns,
      '**/worker-configuration.d.ts',
    ],
    options: {typeCheck: true},
    jsPlugins: [{name: 'vite-plus', specifier: 'vite-plus/oxlint-plugin'}],
    rules: {
      'no-console': ['error', {allow: ['error']}],
      'react/jsx-no-target-blank': 'off',
      'typescript/no-non-null-assertion': 'off',
      'vite-plus/prefer-vite-plus-imports': 'error',
    },
    overrides: [
      {
        files: ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
        env: {svelte: true},
      },
      {files: ['**/*.vue'], env: {vue: true}},
    ],
  },
  run: {
    // Cached package scripts receive a reduced environment; the verification
    // tests require OPENSSL_PATH from the CI job.
    cache: {scripts: false},
  },
});
