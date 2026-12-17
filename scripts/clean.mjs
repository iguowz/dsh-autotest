#!/usr/bin/env node
import { rm } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const root = process.cwd();
const allowed = new Set(['dist', '.client-build', 'coverage', 'test-results', 'artifacts']);
const targets = process.argv.slice(2);
if (targets.length === 0) {
  console.error('用法：node scripts/clean.mjs <dist|.client-build|coverage|test-results|artifacts>...');
  process.exit(2);
}
for (const target of targets) {
  if (!allowed.has(target)) throw new Error(`拒绝清理未登记目录：${target}`);
}
for (const target of [...new Set(targets)]) {
  const resolved = path.resolve(root, target);
  if (path.dirname(resolved) !== path.resolve(root)) throw new Error(`清理路径越界：${resolved}`);
  await rm(resolved, { recursive: true, force: true });
  console.log(`cleaned ${target}`);
}
