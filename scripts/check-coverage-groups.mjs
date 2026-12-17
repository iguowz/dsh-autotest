// Enforces the module-group coverage gates from docs/development-testing.md §9.2.
// Vitest's global threshold cannot express separate groups, so test:coverage runs
// this deterministic checker over coverage/coverage-summary.json after the suite.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const summaryPath = path.join(root, 'coverage', 'coverage-summary.json');
let summary;
try {
  summary = JSON.parse(await readFile(summaryPath, 'utf8'));
} catch {
  console.error('coverage/coverage-summary.json 不存在；请先运行带 JSON summary reporter 的覆盖率测试');
  process.exit(1);
}

function rel(file) {
  return path.relative(root, file).split(path.sep).join('/');
}

const entries = Object.entries(summary)
  .filter(([file]) => file !== 'total')
  .map(([file, data]) => ({ rel: rel(file), data }));

function aggregate(filter) {
  const rows = entries.filter((entry) => filter(entry.rel));
  const sum = (metric, key) => rows.reduce((acc, row) => acc + row.data[metric][key], 0);
  const metric = (name) => {
    const total = sum(name, 'total');
    const covered = sum(name, 'covered');
    return { pct: total === 0 ? 100 : (covered / total) * 100, covered, total };
  };
  return {
    rows: rows.length,
    lines: metric('lines'),
    branches: metric('branches'),
    functions: metric('functions'),
    statements: metric('statements'),
  };
}

const groups = [
  {
    name: '核心合并总体（src/core + src/config + src/transports）',
    filter: (file) =>
      file.startsWith('src/core/') || file.startsWith('src/config/') || file.startsWith('src/transports/'),
    thresholds: { lines: 80, branches: 75, functions: 80 },
  },
  {
    name: '离线适配器（adb / playwright / webview-cdp）',
    filter: (file) => /^src\/adapters\/(adb|playwright|webview-cdp)\//.test(file),
    thresholds: { lines: 80, branches: 70, functions: 80 },
  },
  {
    name: '可选模块（src/optional/**）',
    filter: (file) => file.startsWith('src/optional/'),
    thresholds: { lines: 80, branches: 75, functions: 80 },
  },
];

// The table in §9.2 names standalone core pure-logic files individually. Modules
// whose logic lives inside service orchestrators (command ledger / case retry)
// are covered by the core group aggregate above and are listed here as notes.
const pureFiles = [
  'src/core/frame-gate.ts',
  'src/core/frame-diff.ts',
  'src/core/lease-manager.ts',
  'src/core/redactor.ts',
  'src/core/safety-policy.ts',
  'src/core/element-resolver.ts',
  'src/core/assertion-engine.ts',
  'src/core/summary-builder.ts',
  'src/core/case-dsl.ts',
  'src/core/metrics-ring.ts',
];
const pureThresholds = { lines: 90, branches: 85, functions: 90 };

let failed = false;
function check(label, metrics, thresholds) {
  const parts = [];
  for (const [name, minimum] of Object.entries(thresholds)) {
    const actual = metrics[name].pct;
    const ok = actual >= minimum;
    if (!ok) failed = true;
    parts.push(`${name} ${actual.toFixed(2)}% ${ok ? '≥' : '<'} ${minimum}%`);
  }
  console.log(
    `${failed && parts.some((p) => p.includes('<')) ? 'FAIL' : 'PASS'} ${label}: ${parts.join(' | ')}`,
  );
}

for (const group of groups) {
  const stats = aggregate(group.filter);
  if (stats.rows === 0) {
    console.error(`FAIL ${group.name}: 未找到任何已覆盖文件`);
    failed = true;
    continue;
  }
  check(`${group.name} [${stats.rows} files]`, stats, group.thresholds);
}
for (const file of pureFiles) {
  const entry = entries.find((item) => item.rel === file);
  if (!entry) {
    console.error(`FAIL 单文件核心纯逻辑 ${file}: 未找到覆盖率条目`);
    failed = true;
    continue;
  }
  check(`单文件核心纯逻辑 ${file}`, entry.data, pureThresholds);
}
if (failed) process.exit(1);
console.log('All documented coverage gates passed.');
