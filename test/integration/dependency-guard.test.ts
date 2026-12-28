import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/validate-config.js';
import { collectDependencyReport } from '../../src/core/dependency-doctor.js';
import type { DependencyServiceOptions } from '../../src/core/dependency-service.js';
import { createTestHarness } from '../support/engine-harness.js';
import { FakeAdapter } from '../support/fakes.js';

const adbMissing: DependencyServiceOptions = {
  probeAdb: () => false,
  probeModule: () => true,
  probeService: async () => true,
  probeIphoneControl: () => false,
};

describe('channel-specific dependency guard', () => {
  it('discovers and attaches Web Playwright even when ADB is unavailable', async () => {
    const adapter = new FakeAdapter({
      kind: 'web',
      transport: 'playwright',
      screen: { url: 'https://example.com/home' },
    });
    const h = await createTestHarness({ adapterInstance: adapter, dependencyOptions: adbMissing });
    try {
      const principal = 'dependency-web';
      const discovered = await h.engine.core.listTargets({ platform: 'web' }, principal);
      expect(discovered.targets.map((item) => item.target_id)).toContain('web-fake-1');
      const attached = await h.engine.core.attach(principal, { target_id: 'web-fake-1' });
      expect(attached).toMatchObject({ action: 'attach', target_id: 'web-fake-1' });
      await h.engine.core.detach(principal, { target_id: 'web-fake-1' });
    } finally {
      await h.close();
    }
  });

  it('keeps Android discovery read-only but blocks Android attach when ADB is missing', async () => {
    const h = await createTestHarness({ dependencyOptions: adbMissing });
    try {
      const principal = 'dependency-android';
      const discovered = await h.engine.core.listTargets({ platform: 'android' }, principal);
      expect(discovered.targets.map((item) => item.target_id)).toContain('android-fake-1');
      await expect(h.engine.core.attach(principal, { target_id: 'android-fake-1' })).rejects.toMatchObject({
        safe: {
          code: 'ADAPTER_UNAVAILABLE',
          details: { dependency: 'adb' },
        },
      });
    } finally {
      await h.close();
    }
  });

  it('requires ADB for WebView CDP but not for WebView Playwright targets', async () => {
    const cdp = new FakeAdapter({
      kind: 'webview',
      transport: 'cdp',
      screen: { url: 'https://example.com/page' },
    });
    const hCdp = await createTestHarness({ adapterInstance: cdp, dependencyOptions: adbMissing });
    try {
      const principal = 'dependency-cdp';
      const discovered = await hCdp.engine.core.listTargets({ platform: 'webview' }, principal);
      expect(discovered.targets).toHaveLength(1);
      await expect(hCdp.engine.core.attach(principal, { target_id: 'webview-fake-1' })).rejects.toMatchObject(
        {
          safe: { details: { dependency: 'adb' } },
        },
      );
    } finally {
      await hCdp.close();
    }
    const pw = new FakeAdapter({
      kind: 'webview',
      transport: 'playwright',
      screen: { url: 'https://example.com/page' },
    });
    const hPw = await createTestHarness({ adapterInstance: pw, dependencyOptions: adbMissing });
    try {
      const principal = 'dependency-webview-pw';
      const attached = await hPw.engine.core.attach(principal, { target_id: 'webview-fake-1' });
      expect(attached).toMatchObject({ action: 'attach', target_id: 'webview-fake-1' });
      await hPw.engine.core.detach(principal, { target_id: 'webview-fake-1' });
    } finally {
      await hPw.close();
    }
  });

  it('caches command probing for hot dependency checks and refreshes on explicit status or TTL expiry', async () => {
    let reportCalls = 0;
    const report = collectDependencyReport({
      config: validateConfig({}),
      nodeVersion: '26.13.1',
      probe: true,
      resolveModule: () => true,
      commandProbe: () => ({ ok: true, detail: 'ok' }),
    });
    const h = await createTestHarness({
      dependencyOptions: {
        probeReport: () => {
          reportCalls += 1;
          return report;
        },
      },
    });
    try {
      await h.engine.dependencies.ensure('web', 'playwright');
      expect(reportCalls).toBe(1);
      await h.engine.dependencies.ensure('web', 'playwright');
      expect(reportCalls).toBe(1);
      await h.engine.dependencies.status(true);
      expect(reportCalls).toBe(2);
      h.clock.advance(30_001);
      await h.engine.dependencies.ensure('web', 'playwright');
      expect(reportCalls).toBe(3);
    } finally {
      await h.close();
    }
  });
});
