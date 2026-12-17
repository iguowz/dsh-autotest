import { resolve } from 'node:path';

// Builds the test-only browser vendor (React + ReactDOM) used by the gated
// Explorer panel e2e harness. Production code never loads this artifact.
export default {
  logLevel: 'warn',
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  build: {
    target: 'es2022',
    minify: false,
    outDir: '.client-build/harness',
    emptyOutDir: true,
    lib: {
      entry: resolve(import.meta.dirname, 'test/e2e/explorer-harness/vendor-entry.ts'),
      name: 'HarnessVendorBundle',
      formats: ['iife'],
      fileName: () => 'vendor.js',
    },
  },
};
