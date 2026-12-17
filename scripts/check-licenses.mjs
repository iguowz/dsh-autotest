#!/usr/bin/env node
// 审计已安装上游包的许可证元数据：宽松许可通过，MPL-2.0 仅允许开发期 CSS 工具，其余需人工复核。
import fs from 'node:fs';
import path from 'node:path';

const PERMISSIVE = new Set(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', 'BlueOak-1.0.0']);
// MPL-2.0 是文件级弱 copyleft：仅用于 devDependency 构建工具，不进入发布 dist 的运行依赖闭包。
const WEAK_BUILD_ONLY = new Map([
  ['lightningcss', 'MPL-2.0'],
  ['lightningcss-win32-x64-msvc', 'MPL-2.0'],
]);
const root = 'node_modules/.pnpm';
if (!fs.existsSync(root)) {
  console.error('license:check 需要已安装依赖（pnpm install --frozen-lockfile）');
  process.exit(2);
}
const found = new Map();
function inspect(file) {
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return;
  }
  if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string') return;
  const license = typeof pkg.license === 'string' ? pkg.license : 'MISSING';
  const key = `${pkg.name}@${pkg.version}`;
  found.set(key, { name: pkg.name, version: pkg.version, license });
}
for (const dir of fs.readdirSync(root)) {
  const modules = path.join(root, dir, 'node_modules');
  if (!fs.existsSync(modules)) continue;
  for (const entry of fs.readdirSync(modules)) {
    if (entry.startsWith('@')) {
      for (const child of fs.readdirSync(path.join(modules, entry)))
        inspect(path.join(modules, entry, child, 'package.json'));
    } else inspect(path.join(modules, entry, 'package.json'));
  }
}
const problems = [];
const counts = new Map();
for (const item of found.values()) {
  const normalized = item.license.replace(/^\((.*)\)$/, '$1');
  counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
  if (PERMISSIVE.has(normalized)) continue;
  if (WEAK_BUILD_ONLY.get(item.name) === normalized) continue;
  problems.push(item);
}
const packages = [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
if (process.argv.includes('--json')) {
  console.log(
    JSON.stringify(
      {
        ok: problems.length === 0,
        total: packages.length,
        counts: Object.fromEntries([...counts].sort()),
        problems,
      },
      null,
      2,
    ),
  );
} else {
  console.log(`license:check · ${packages.length} packages`);
  for (const [license, count] of [...counts].sort()) console.log(`  ${license}: ${count}`);
  console.log(`  Weak-copyleft build-only reviewed: ${[...WEAK_BUILD_ONLY.keys()].join(', ')}`);
  if (problems.length > 0)
    console.error(
      `未批准的许可证元数据: ${problems.map((p) => `${p.name}@${p.version} (${p.license})`).join(', ')}`,
    );
  else console.log('OK: no unreviewed license expressions; no GPL/AGPL/SSPL in installed graph.');
}
process.exitCode = problems.length === 0 ? 0 : 1;
