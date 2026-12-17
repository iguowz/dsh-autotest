import { resolve } from 'node:path';

// Browser bundle for the optional Target Explorer panel. React and the JSX
// runtime are external: DSH's browser module table supplies both.
export default {
  logLevel: 'info',
  build: {
    target: 'es2022',
    minify: true,
    outDir: '.client-build',
    emptyOutDir: true,
    lib: {
      entry: resolve(import.meta.dirname, 'src/client/index.tsx'),
      formats: ['cjs'],
      fileName: () => 'client.bundle.cjs',
    },
    rollupOptions: {
      external: ['react', 'react/jsx-runtime'],
    },
  },
};
