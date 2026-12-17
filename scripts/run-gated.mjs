#!/usr/bin/env node
// Gated suites must fail loudly when their prerequisite environment is absent;
// otherwise an all-skipped run would masquerade as a green release gate.
import { spawnSync } from 'node:child_process';

const [envName, project] = process.argv.slice(2);
if (!envName || !project) {
  process.stderr.write('usage: node scripts/run-gated.mjs <ENV_NAME> <PROJECT>\n');
  process.exit(2);
}
if (process.env[envName] !== '1') {
  process.stderr.write(
    `[gated] ${project} suite requires ${envName}=1 and its documented authorized environment; refusing to run an all-skipped green gate.\n`,
  );
  process.exit(2);
}
const args = ['exec', 'vitest', 'run', '--project', project];
const result = spawnSync('pnpm', args, { stdio: 'inherit', shell: process.platform === 'win32' });
process.exit(result.status ?? 1);
