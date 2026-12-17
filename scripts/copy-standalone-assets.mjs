import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

// 把独立 UI 需要的 vendor 与宿主客户端 bundle 放到 dist/standalone，npm 包即可脱离仓库运行。
const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, 'dist', 'standalone');
await mkdir(out, { recursive: true });
await copyFile(path.join(root, '.client-build', 'standalone', 'vendor.js'), path.join(out, 'vendor.js'));
await copyFile(path.join(root, 'dist', 'client.js'), path.join(out, 'client.js'));
process.stdout.write('standalone browser assets copied to dist/standalone\n');
