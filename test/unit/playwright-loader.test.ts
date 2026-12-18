import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createPlaywrightLoader, resolvePlaywrightEntry } from '../../src/core/playwright-loader.js';

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-autotest-playwright-loader-'));
  roots.push(root);
  return root;
}

function writePackage(dir: string, name = 'playwright'): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name, version: '1.0.0', main: 'index.cjs' }),
    'utf8',
  );
  writeFileSync(join(dir, 'index.cjs'), 'module.exports = { chromium: {} };\n', 'utf8');
  return dir;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Playwright multi-anchor loader', () => {
  it('prefers an explicit DSH_AUTOTEST_PLAYWRIGHT_MODULE directory override', async () => {
    const root = tempRoot();
    const pkg = writePackage(join(root, 'custom-playwright'));
    const calls: string[] = [];
    const loader = createPlaywrightLoader({
      env: { DSH_AUTOTEST_PLAYWRIGHT_MODULE: pkg },
      cwd: root,
      packageRoot: join(root, 'plugin'),
      execPath: join(root, 'node.exe'),
      scanLinkedSiblings: false,
      importer: async (specifier) => {
        calls.push(specifier);
        return { chromium: { launch: async () => null } };
      },
    });
    const loaded = await loader();
    expect(loaded.chromium).toBeDefined();
    expect(calls).toEqual([pathToFileURL(join(pkg, 'index.cjs')).href]);
    expect(resolvePlaywrightEntry({ env: { DSH_AUTOTEST_PLAYWRIGHT_MODULE: pkg }, cwd: root })).toBe(
      pathToFileURL(join(pkg, 'index.cjs')).href,
    );
  });

  it('resolves Playwright from the DSH profile when the installed plugin copy cannot see it', async () => {
    const root = tempRoot();
    const profile = join(root, 'profile');
    writePackage(join(profile, 'node_modules', 'playwright'));
    const calls: string[] = [];
    const loader = createPlaywrightLoader({
      env: { DSH_PROFILE_DIR: profile },
      cwd: join(root, 'unrelated'),
      packageRoot: join(root, 'installed', 'dsh-autotest'),
      execPath: join(root, 'node.exe'),
      scanLinkedSiblings: false,
      importer: async (specifier) => {
        calls.push(specifier);
        // 裸 import 在安装副本中会失败；锚点解析到的文件 URL 才能成功。
        if (specifier === 'playwright') throw new Error("Cannot find package 'playwright'");
        return { chromium: { marker: 'profile' } };
      },
    });
    const loaded = await loader();
    expect(loaded.chromium.marker).toBe('profile');
    expect(calls[0]).toBe('playwright');
    expect(calls[1]).toBe(pathToFileURL(join(profile, 'node_modules', 'playwright', 'index.cjs')).href);
  });

  it('follows symlinked sibling packages to a linked workspace node_modules', async () => {
    const root = tempRoot();
    const nodeModules = join(root, 'node_modules');
    writePackage(join(nodeModules, 'dsh-autotest'));
    const workspace = join(root, 'workspace-link');
    writePackage(join(workspace, 'node_modules', 'playwright'), 'playwright');
    writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: 'dsh-automation' }), 'utf8');
    symlinkSync(workspace, join(nodeModules, 'dsh-automation'), 'junction');
    const calls: string[] = [];
    const loader = createPlaywrightLoader({
      env: {},
      cwd: root,
      packageRoot: join(nodeModules, 'dsh-autotest'),
      execPath: join(root, 'node.exe'),
      importer: async (specifier) => {
        calls.push(specifier);
        if (specifier === 'playwright') throw new Error('bare import cannot resolve');
        return { chromium: { marker: 'linked-sibling' } };
      },
    });
    const loaded = await loader();
    expect(loaded.chromium.marker).toBe('linked-sibling');
    expect(calls.some((specifier) => specifier.startsWith('file:'))).toBe(true);
  });

  it('normalizes default exports and retries after a failed load once the environment is fixed', async () => {
    const root = tempRoot();
    let available = false;
    let attempts = 0;
    const loader = createPlaywrightLoader({
      env: {},
      cwd: root,
      packageRoot: join(root, 'plugin'),
      execPath: join(root, 'node.exe'),
      scanLinkedSiblings: false,
      importer: async () => {
        attempts += 1;
        if (!available) throw new Error('not installed');
        return { default: { chromium: { marker: 'wrapped' } } };
      },
    });
    await expect(loader()).rejects.toMatchObject({
      safe: {
        code: 'ADAPTER_UNAVAILABLE',
        details: { reason: 'playwright_unavailable' },
        hint: expect.stringContaining('DSH_AUTOTEST_PLAYWRIGHT_MODULE'),
      },
    });
    await Promise.resolve();
    available = true;
    const loaded = await loader();
    expect(loaded.chromium.marker).toBe('wrapped');
    expect(attempts).toBe(2);
    // 成功结果被缓存，不再重复执行 importer。
    await loader();
    expect(attempts).toBe(2);
    expect(
      resolvePlaywrightEntry({
        env: {},
        cwd: root,
        packageRoot: join(root, 'plugin'),
        execPath: join(root, 'node.exe'),
        scanLinkedSiblings: false,
      }),
    ).toBeNull();
  });

  it('ignores path-like override values that do not exist and falls back to bare import', async () => {
    const root = tempRoot();
    const calls: string[] = [];
    const loader = createPlaywrightLoader({
      env: { DSH_AUTOTEST_PLAYWRIGHT_MODULE: './missing-playwright' },
      cwd: root,
      packageRoot: join(root, 'plugin'),
      execPath: join(root, 'node.exe'),
      scanLinkedSiblings: false,
      importer: async (specifier) => {
        calls.push(specifier);
        return { firefox: {} };
      },
    });
    const loaded = await loader();
    expect(loaded.firefox).toBeDefined();
    expect(calls).toEqual(['playwright']);
  });
});
