import { resolve } from 'node:path';

// 独立浏览器工作台的本地 React 运行时；与 DSH 宿主 bundle 分开构建并随 dist 发布。
export default {
  logLevel: 'warn',
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    target: 'es2022',
    minify: true,
    outDir: '.client-build/standalone',
    emptyOutDir: true,
    lib: {
      entry: resolve(import.meta.dirname, 'src/standalone/vendor-entry.ts'),
      name: 'DshAutotestVendor',
      formats: ['iife'],
      fileName: () => 'vendor.js',
    },
  },
};
