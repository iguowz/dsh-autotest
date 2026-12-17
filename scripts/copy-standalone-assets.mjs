import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

// 把独立 UI 需要的 vendor 与宿主客户端 bundle 放到 dist/standalone，npm 包即可脱离仓库运行。
const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, 'dist', 'standalone');
await mkdir(out, { recursive: true });
const vendor = await readFile(path.join(root, '.client-build', 'standalone', 'vendor.js'));
// 独立 vendor 内嵌 React/ReactDOM/scheduler；banner 与包内 MIT 全文共同履行再分发声明义务。
const banner = [
  '/*!',
  ' * dsh-autotest standalone browser vendor',
  ' * Contains React, ReactDOM and scheduler runtime code.',
  ' * Copyright (c) Meta Platforms, Inc. and affiliates. Licensed under MIT.',
  ' * Full notices: assets/licenses/React-LICENSE.txt and assets/licenses/scheduler-LICENSE.txt',
  ' */',
  '',
].join('\n');
await writeFile(path.join(out, 'vendor.js'), Buffer.concat([Buffer.from(banner, 'utf8'), vendor]));
await copyFile(path.join(root, 'dist', 'client.js'), path.join(out, 'client.js'));
process.stdout.write('standalone browser assets copied to dist/standalone\n');
