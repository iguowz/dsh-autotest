import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'coverage/**',
      'node_modules/**',
      'docs/**',
      '.client-build/**',
      'test-results/**',
      '*.md',
      'src/core/image-codec.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    files: ['**/*.ts'],
    languageOptions: {
      globals: { ...globals.node, ...globals.es2024 },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-control-regex': 'off',
      'preserve-caught-error': 'off',
    },
  },
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    // Inner layers never import host plugins, drivers, persistence or transports.
    files: ['src/core/**/*.ts', 'src/ports/**/*.ts', 'src/contracts/**/*.ts', 'src/config/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: '@deepseek-ai/dsh-tools', message: 'inner layers must not import the DSH host adapter' },
            { name: 'playwright', message: 'drivers belong to src/adapters/playwright only' },
            { name: 'node:sqlite', message: 'SQLite is confined to infrastructure/storage' },
            { name: 'react', message: 'UI belongs to optional client' },
          ],
          patterns: [
            {
              group: [
                '**/transports/**',
                '**/infrastructure/**',
                '**/adapters/adb/**',
                '**/adapters/playwright/**',
                '**/adapters/webview-cdp/**',
                '**/client/**',
              ],
              message: 'inner layers depend inward only',
            },
          ],
        },
      ],
    },
  },
  {
    // Core time discipline: only injected Clock for waits/TTLs (infrastructure and tests may use real timers).
    files: ['src/core/**/*.ts', 'src/application/**/*.ts'],
    ignores: ['src/core/image-codec.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        { name: 'setTimeout', message: 'use injected Clock.setTimeout' },
        { name: 'setInterval', message: 'use injected Clock.setTimeout' },
        { name: 'performance', message: 'use injected Clock.mono_now_ms' },
      ],
      'no-restricted-properties': [
        'error',
        { object: 'Date', property: 'now', message: 'use injected Clock.wall_now_ms' },
        {
          object: 'Math',
          property: 'random',
          message: 'use injected IdPort / secure randomness in infrastructure',
        },
      ],
    },
  },
  {
    files: ['test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
    },
  },
);
