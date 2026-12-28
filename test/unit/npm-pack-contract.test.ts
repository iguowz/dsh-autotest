import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error 发布辅助脚本为原生 ESM，不随 TypeScript 构建生成声明文件。
import { evaluatePackContents, evaluateVendorBanner } from '../../scripts/npm-pack-contract.mjs';

const pkg = JSON.parse(readFileSync(path.resolve('package.json'), 'utf8')) as {
  bin: Record<string, string>;
  files: string[];
  version: string;
  engines: Record<string, string>;
  peerDependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};

const validFiles = [
  'package/package.json',
  'package/LICENSE',
  'package/README.md',
  'package/README.en.md',
  'package/cordis.patch.yml',
  'package/icon.svg',
  'package/locale/en.json',
  'package/locale/zh.json',
  'package/dist/index.js',
  'package/dist/client.js',
  'package/dist/standalone/vendor.js',
  'package/dist/standalone/client.js',
  'package/dist/transports/cli/main.js',
  'package/assets/readme/workbench-overview.png',
  'package/assets/readme/donation.jpg',
  'package/assets/licenses/React-LICENSE.txt',
  'package/assets/licenses/scheduler-LICENSE.txt',
  'package/skills/dsh-autotest/SKILL.md',
];

describe('npm pack contract', () => {
  it('aligns the declared DSH 0.4 host baseline with the development toolchain', () => {
    // 升级宿主基线时必须同时调整 engines、peer 与 dev 依赖，避免清单放行但
    // 编译/运行在实际 DSH 版本上使用旧契约。
    expect(pkg.engines.dsh).toBe('^0.4.0-rc.1');
    expect(pkg.peerDependencies['@deepseek-ai/dsh-tools']).toBe('^0.4.0-rc.1');
    expect(pkg.devDependencies['@deepseek-ai/dsh-tools']).toBe('0.4.0-rc.1');
    expect(pkg.devDependencies['@deepseek-ai/dsh-user-approval']).toBe('0.4.0-rc.1');
  });

  it('requires the embedded React runtime to carry third-party license markers', () => {
    const banner =
      '/*! dsh-autotest standalone browser vendor · Contains React, ReactDOM and scheduler runtime code. ' +
      'Copyright (c) Meta Platforms, Inc. and affiliates. Licensed under MIT. ' +
      'Full notices: assets/licenses/React-LICENSE.txt */';
    expect(evaluateVendorBanner(banner)).toEqual([]);
    expect(evaluateVendorBanner('/*! minified code */').length).toBeGreaterThan(0);
  });
  it('accepts the minimal runtime package and requires every exports/bin target', () => {
    const result = evaluatePackContents(validFiles, pkg);
    expect(result.problems).toEqual([]);
    expect(result.files).toContain('dist/transports/cli/main.js');
    expect(result.files.every((file: string) => !file.endsWith('.map'))).toBe(true);
  });

  it('rejects source maps, source/tests/coverage and missing runtime targets', () => {
    const result = evaluatePackContents(
      [
        'package/package.json',
        'package/dist/index.js.map',
        'package/src/index.ts',
        'package/test/unit/example.test.ts',
        'package/coverage/index.html',
        'package/test-results/run.log',
      ],
      pkg,
    );
    expect(result.problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining('缺少 exports 目标'),
        expect.stringContaining('缺少 bin 目标'),
        expect.stringContaining('发布包缺少必要文件'),
        expect.stringContaining('发布包包含不应发布的文件：dist/index.js.map'),
        expect.stringContaining('发布包包含不应发布的文件：src/index.ts'),
        expect.stringContaining('发布包包含不应发布的文件：test/unit/example.test.ts'),
        expect.stringContaining('发布包包含不应发布的文件：coverage/index.html'),
        expect.stringContaining('发布包包含不应发布的文件：test-results/run.log'),
      ]),
    );
  });

  it('requires the English README shipped by npm alongside README.md', () => {
    const result = evaluatePackContents(
      validFiles.filter((file) => file !== 'package/README.en.md'),
      pkg,
    );
    expect(result.problems).toContain('发布包缺少必要文件：README.en.md');
  });

  it('publishes the runtime skill and never declares local-only README as mandatory', () => {
    expect(pkg.files).toContain('dist');
    expect(pkg.files).toContain('skills/dsh-autotest/SKILL.md');
    expect(pkg.files).toContain('assets/readme/*.png');
    expect(pkg.files).toContain('assets/readme/*.jpg');
    expect(pkg.files).not.toContain('README.md');
    expect(pkg.files).not.toContain('docs');
  });
});
