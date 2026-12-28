#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REQUIRED_EXPORTS = [
  './dist/index.js',
  './dist/client.js',
  './locale/zh.json',
  './locale/en.json',
  './icon.svg',
];

/** 校验 tarball 文件清单与 package.json 的自洽性，防止发布缺文件或夹带开发/构建污染。 */
export function evaluatePackContents(files, pkg) {
  const normalized = [
    ...new Set(files.map((entry) => entry.replace(/\\/g, '/').replace(/^package\//, ''))),
  ].sort();
  const problems = [];
  for (const required of REQUIRED_EXPORTS) {
    const relative = required.replace(/^\.\//, '');
    if (!normalized.includes(relative)) problems.push(`缺少 exports 目标：${relative}`);
  }
  for (const target of Object.values(pkg.bin ?? {})) {
    const relative = String(target).replace(/^\.\//, '');
    if (!normalized.includes(relative)) problems.push(`缺少 bin 目标：${relative}`);
  }
  for (const required of [
    'package.json',
    'LICENSE',
    'README.md',
    'README.en.md',
    'cordis.patch.yml',
    'skills/dsh-autotest/SKILL.md',
    'assets/readme/workbench-overview.png',
    'assets/readme/donation.jpg',
    'assets/licenses/React-LICENSE.txt',
    'assets/licenses/scheduler-LICENSE.txt',
    'dist/client.js',
    'dist/standalone/vendor.js',
    'dist/standalone/client.js',
    'dist/index.js',
  ]) {
    if (!normalized.includes(required)) problems.push(`发布包缺少必要文件：${required}`);
  }
  for (const file of normalized) {
    if (
      file.startsWith('src/') ||
      file.startsWith('test/') ||
      file.startsWith('docs/') ||
      file.startsWith('coverage/') ||
      file.startsWith('test-results/') ||
      file.startsWith('node_modules/') ||
      /lightningcss/i.test(file) ||
      /\.(?:apk|aab|ipa|class|jar|aar|exe|dll|so|dylib|xcodeproj|xcworkspace|mobileprovision|p12|jks|keystore)$/i.test(
        file,
      ) ||
      /\.(?:map|tsbuildinfo|log|sqlite3)$/i.test(file) ||
      file.startsWith('.client-build/')
    ) {
      problems.push(`发布包包含不应发布的文件：${file}`);
    }
  }
  if (!normalized.includes('README.md') && pkg.files?.includes('README.md')) {
    problems.push('files 声明了 README.md，但发布包中不存在');
  }
  return { files: normalized, problems };
}
export function evaluateVendorBanner(text) {
  const required = [
    'dsh-autotest standalone browser vendor',
    'React, ReactDOM and scheduler runtime code',
    'Copyright (c) Meta Platforms, Inc. and affiliates',
    'Licensed under MIT',
    'assets/licenses/React-LICENSE.txt',
  ];
  return required
    .filter((marker) => !text.includes(marker))
    .map((marker) => `vendor.js 缺少第三方许可声明：${marker}`);
}

async function main() {
  const listFile = process.argv[2];
  if (!listFile) throw new Error('用法：node scripts/npm-pack-contract.mjs <tar-list.txt>');
  const packageJsonPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
  const pkg = JSON.parse(await readFile(packageJsonPath, 'utf8'));
  const listing = await readFile(path.resolve(listFile), 'utf8');
  const files = listing
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.endsWith('/'));
  const result = evaluatePackContents(files, pkg);
  const vendorFile = path.resolve(path.dirname(packageJsonPath), 'dist', 'standalone', 'vendor.js');
  try {
    result.problems.push(...evaluateVendorBanner(await readFile(vendorFile, 'utf8')));
  } catch {
    result.problems.push('无法读取 dist/standalone/vendor.js 验证内嵌第三方声明');
  }
  if (result.problems.length > 0) {
    console.error(result.problems.join('\n'));
    process.exitCode = 1;
    return;
  }
  console.log(`npm pack contract OK: ${result.files.length} files`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
