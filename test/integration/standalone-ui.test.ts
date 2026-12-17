import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startStandaloneUi } from '../../src/standalone/server.js';
import { createTestHarness } from '../support/engine-harness.js';

describe('standalone browser workbench', () => {
  const cleanup: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });
  it('serves the real explorer API and shell on loopback without DSH host', async () => {
    const assets = await mkdtemp(path.join(os.tmpdir(), 'dsh-autotest-ui-assets-'));
    cleanup.push(() => rm(assets, { recursive: true, force: true }));
    await writeFile(path.join(assets, 'vendor.js'), 'window.HarnessVendor={};');
    await writeFile(path.join(assets, 'client.js'), 'window.__pluginDefinition={};');
    const h = await createTestHarness({ config: { features: { target_explorer_ui: true } } });
    cleanup.push(() => h.close());
    const ui = await startStandaloneUi({ engine: h.engine, config: h.config, assetsDir: assets, port: 0 });
    cleanup.push(() => ui.close());
    expect(ui.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    const root = await fetch(ui.url);
    expect(root.status).toBe(200);
    expect(await root.text()).toContain('dsh-autotest');
    expect((await fetch(new URL('/vendor.js', ui.url))).status).toBe(200);
    const connect = await fetch(new URL('/api/automation/explorer/connect', ui.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(connect.status).toBe(200);
    const body = (await connect.json()) as { ok: boolean; data: { connection_id: string } };
    expect(body.ok).toBe(true);
    expect(body.data.connection_id.length).toBeGreaterThan(0);
    const missing = await fetch(new URL('/api/automation/explorer/missing', ui.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(missing.status).toBe(404);
    await expect(
      startStandaloneUi({ engine: h.engine, config: h.config, assetsDir: assets, host: '0.0.0.0', port: 0 }),
    ).rejects.toThrow('回环地址');
  });
});
