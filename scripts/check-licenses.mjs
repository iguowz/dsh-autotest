#!/usr/bin/env node
// 审计安装图许可证并区分生产/开发闭包；同时阻止 copyleft 或外部工具产物被提交。
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { WEAK_BUILD_ONLY, validatePackages, validateTrackedPaths } from './license-policy.mjs';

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
  found.set(`${pkg.name}@${pkg.version}`, { name: pkg.name, version: pkg.version, license });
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
const packages = [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
const counts = new Map();
for (const item of packages) counts.set(item.license, (counts.get(item.license) ?? 0) + 1);
// 生产闭包由 pnpm 实际解析结果决定，不能只靠包名猜测；拿不到生产图时 fail-closed。
let runtimeNames = new Set();
let runtimeError = null;
try {
  const raw = execSync('pnpm list --prod --depth Infinity --json', {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const parsed = JSON.parse(raw);
  const roots = Array.isArray(parsed) ? parsed : [parsed];
  for (const project of roots) {
    const walk = (deps) => {
      if (deps === null || typeof deps !== 'object') return;
      for (const [name, value] of Object.entries(deps)) {
        runtimeNames.add(name);
        if (value !== null && typeof value === 'object') walk(value.dependencies);
      }
    };
    walk(project.dependencies);
  }
  if (runtimeNames.size === 0) runtimeError = '生产依赖闭包为空，疑似 pnpm list 解析失败';
} catch (error) {
  runtimeError = `无法读取 pnpm 生产闭包: ${error instanceof Error ? error.message : 'unknown'}`;
}
const problems = validatePackages(packages, runtimeNames);
if (runtimeError !== null)
  problems.push({ name: 'workspace', version: '-', license: '-', reason: runtimeError });
let trackedProblems;
try {
  const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  trackedProblems = validateTrackedPaths(tracked);
} catch {
  trackedProblems = ['git metadata unavailable'];
}
const ok = problems.length === 0 && trackedProblems.length === 0;
if (process.argv.includes('--json')) {
  console.log(
    JSON.stringify(
      {
        ok,
        total: packages.length,
        runtimePackages: runtimeNames.size,
        counts: Object.fromEntries([...counts].sort()),
        problems,
        trackedProblems,
      },
      null,
      2,
    ),
  );
} else {
  console.log(
    `license:check · ${packages.length} packages · production closure ${runtimeNames.size} packages`,
  );
  for (const [license, count] of [...counts].sort()) console.log(`  ${license}: ${count}`);
  console.log(
    `  Weak-copyleft dev-only reviewed versions: ${[...WEAK_BUILD_ONLY].map(([name, info]) => `${name}@${info.version}`).join(', ')}`,
  );
  if (problems.length > 0)
    console.error(
      `许可证问题: ${problems.map((p) => `${p.name}@${p.version} (${p.license}) [${p.reason}]`).join(', ')}`,
    );
  if (trackedProblems.length > 0)
    console.error(`禁止入库的 copyleft/外部工具文件: ${trackedProblems.join(', ')}`);
  if (ok)
    console.log(
      'OK: production closure contains only approved licenses; no copyleft/third-party binaries tracked.',
    );
}
process.exitCode = ok ? 0 : 1;
