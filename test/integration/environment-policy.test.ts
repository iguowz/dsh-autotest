import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/validate-config.js';
import { runtimeSafetyFor } from '../../src/core/runtime-safety.js';
import type { ExplorerConnContext } from '../../src/optional/explorer/explorer-service.js';
import {
  ExplorerHttpHost,
  type ExplorerFetchRegistry,
  type ExplorerFetchRoute,
} from '../../src/optional/explorer/http-host.js';
import { createTestHarness, settle, type Harness } from '../support/engine-harness.js';

const BASE_CONFIG = {
  features: { target_explorer_ui: true },
  safety: {
    allowed_packages: ['com.example.app'],
    allowed_origins: ['https://example.com'],
    allow_system_keys: false,
  },
  session: { preview_ttl_ms: 300_000, idle_timeout_ms: 600_000 },
};

function conn(): ExplorerConnContext {
  return {
    signal: new AbortController().signal,
    principal: { id: 'policy-user' },
    connection_id: 'conn-policy',
  };
}

async function drive<T>(harness: Harness, promise: Promise<T>, maxSteps = 200): Promise<T> {
  let done = false;
  let value: T | undefined;
  let failure: unknown;
  void promise.then(
    (result) => {
      value = result;
      done = true;
    },
    (error) => {
      failure = error;
      done = true;
    },
  );
  for (let i = 0; i < maxSteps && !done; i += 1) {
    await settle(8);
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
    if (!done) harness.clock.advance(100);
  }
  if (!done) throw new Error('drive timed out waiting for promise');
  if (failure !== undefined) throw failure;
  return value as T;
}

describe('environment safety policy over the workbench', () => {
  it('persists per-terminal lists, applies blacklist priority and enables system keys without restart', async () => {
    const h = await createTestHarness({ config: BASE_CONFIG });
    try {
      const explorer = h.engine.explorer!;
      const ctx = conn();
      await drive(h, explorer.listTargets({}, ctx));
      const baseline = await drive(h, explorer.getSafetyPolicy(ctx));
      expect(baseline).toMatchObject({
        customized: false,
        allow_system_keys: false,
        terminals: {
          android: { whitelist: ['com.example.app'], blacklist: [] },
          web: { whitelist: ['https://example.com'], blacklist: [] },
          ios: { whitelist: ['com.example.app'], blacklist: [] },
        },
      });

      // 1) 系统键默认关闭：即使持有有效租约，Home 仍被 SafetyPolicy 拒绝。
      const lease = await drive(
        h,
        explorer.acquireLease({ target_id: 'android-fake-1', mode: 'exclusive', ttl_ms: 30_000 }, ctx),
      );
      const baseAction = {
        target_id: 'android-fake-1',
        lease_id: String(lease.lease_id),
        wait: { stable: false },
      } as const;
      await expect(drive(h, explorer.act({ ...baseAction, action: 'home' }, ctx))).rejects.toMatchObject({
        safe: { code: 'PERMISSION_DENIED', details: { reason: 'system_keys_disabled' } },
      });

      // 2) 保存分终端白/黑名单 + 系统键开关；包名与 origin 去重并规范化。
      const saved = await drive(
        h,
        explorer.saveSafetyPolicy(
          {
            allow_system_keys: true,
            terminals: {
              android: {
                whitelist: ['com.example.app', 'com.blocked.app', 'com.example.app'],
                blacklist: ['com.blocked.app'],
              },
              web: {
                whitelist: ['https://Allowed.test', 'https://*.blocked.test'],
                blacklist: ['https://*.blocked.test'],
              },
              ios: {
                whitelist: ['com.example.ios'],
                blacklist: ['com.blocked.ios'],
              },
            },
          },
          ctx,
        ),
      );
      expect(saved).toMatchObject({
        customized: true,
        allow_system_keys: true,
        terminals: {
          android: {
            whitelist: ['com.blocked.app', 'com.example.app'],
            blacklist: ['com.blocked.app'],
          },
          web: {
            whitelist: ['https://*.blocked.test', 'https://allowed.test'],
            blacklist: ['https://*.blocked.test'],
          },
          ios: { whitelist: ['com.example.ios'], blacklist: ['com.blocked.ios'] },
        },
      });
      const runtime = runtimeSafetyFor(h.config);
      // 黑名单优先：同时出现在白名单的条目仍被拒绝；未列入黑名单的白名单条目允许。
      expect(runtime.isPackageAllowed('android', 'com.blocked.app')).toBe(false);
      expect(runtime.isPackageBlacklisted('android', 'com.blocked.app')).toBe(true);
      expect(runtime.isPackageAllowed('android', 'com.example.app')).toBe(true);
      expect(runtime.isPackageAllowed('ios', 'com.blocked.ios')).toBe(false);
      expect(runtime.isPackageAllowed('ios', 'com.example.ios')).toBe(true);
      expect(runtime.isOriginAllowed('https://allowed.test/a')).toBe(true);
      expect(runtime.isOriginAllowed('https://sub.blocked.test/a')).toBe(false);
      expect(runtime.allowSystemKeys()).toBe(true);

      // 3) 同一进程内无需重启/重建 Engine：原租约下 Home 立即从拒绝变为可派发。
      const home = await drive(h, explorer.act({ ...baseAction, action: 'home' }, ctx));
      expect(home).toMatchObject({ status: 'applied', frame_independent: true });

      // 4) 持久化覆盖能在新 RuntimeSafety 实例上 hydrate；即使新配置基线不同也以覆盖为准。
      const freshConfig = validateConfig({
        safety: { allowed_packages: [], allowed_origins: [], allow_system_keys: false },
      });
      const freshRuntime = runtimeSafetyFor(freshConfig);
      await freshRuntime.hydrate(h.stateStore);
      expect(freshRuntime.snapshot().customized).toBe(true);
      expect(freshRuntime.allowSystemKeys()).toBe(true);
      expect(freshRuntime.isPackageAllowed('android', 'com.example.app')).toBe(true);
      expect(freshRuntime.isOriginAllowed('https://allowed.test/a')).toBe(true);

      // 5) 恢复启动默认：立即回到原配置基线，系统键再次被拒绝。
      const reset = await drive(h, explorer.resetSafetyPolicy(ctx));
      expect(reset).toMatchObject({
        customized: false,
        allow_system_keys: false,
        terminals: {
          android: { whitelist: ['com.example.app'], blacklist: [] },
          web: { whitelist: ['https://example.com'], blacklist: [] },
          ios: { whitelist: ['com.example.app'], blacklist: [] },
        },
      });
      await expect(drive(h, explorer.act({ ...baseAction, action: 'home' }, ctx))).rejects.toMatchObject({
        safe: { code: 'PERMISSION_DENIED', details: { reason: 'system_keys_disabled' } },
      });
      const reloaded = runtimeSafetyFor(freshConfig);
      await reloaded.hydrate(h.stateStore);
      expect(reloaded.snapshot().customized).toBe(false);
      expect(reloaded.allowSystemKeys()).toBe(false);
      // 启动基线为空黑白名单：按“白名单为空视为无限制”的规则，任意合法包均允许。
      expect(reloaded.isPackageAllowed('android', 'com.example.app')).toBe(true);
      expect(reloaded.isOriginAllowed('https://allowed.test/a')).toBe(true);
      await drive(h, explorer.releaseLease(String(lease.lease_id), ctx));
    } finally {
      await h.close();
    }
  });

  it('round-trips get/save/reset over the exact-Fetch HTTP channel', async () => {
    const h = await createTestHarness({ config: BASE_CONFIG });
    try {
      const routes = new Map<string, ExplorerFetchRoute>();
      const registry: ExplorerFetchRegistry = {
        register(route) {
          routes.set(route.path, route);
          return () => {
            routes.delete(route.path);
          };
        },
      };
      const host = new ExplorerHttpHost({
        explorer: h.engine.explorer!,
        registry,
        config: h.config,
        clock: h.clock,
        idleTimeoutMs: 10_000,
      });
      const dispose = await host.start();
      const post = (path: string, body: unknown, connection?: string) =>
        drive(
          h,
          routes.get(`/api/automation/explorer${path}`)!.fetch(
            new Request(`http://127.0.0.1:3080/api/automation/explorer${path}`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                ...(connection !== undefined ? { 'x-automation-connection': connection } : {}),
              },
              body: JSON.stringify(body),
            }),
          ),
        );
      try {
        const connect = await post('/connect', {});
        const connectedBody = (await connect.json()) as { data: { connection_id: string } };
        const cid = connectedBody.data.connection_id;
        const saved = await post(
          '/settings/safety/save',
          {
            allow_system_keys: true,
            terminals: {
              android: { whitelist: ['com.example.app', 'com.example.extra'], blacklist: [] },
              web: { whitelist: ['https://allowed.test'], blacklist: [] },
              ios: { whitelist: ['com.example.ios'], blacklist: [] },
            },
          },
          cid,
        );
        expect(saved.status).toBe(200);
        expect(runtimeSafetyFor(h.config).allowSystemKeys()).toBe(true);
        const reset = await post('/settings/safety/reset', {}, cid);
        expect(reset.status).toBe(200);
        const resetBody = (await reset.json()) as {
          data: { allow_system_keys: boolean; customized: boolean };
        };
        expect(resetBody.data).toMatchObject({ allow_system_keys: false, customized: false });
        expect(runtimeSafetyFor(h.config).allowSystemKeys()).toBe(false);
        expect(runtimeSafetyFor(h.config).isPackageAllowed('android', 'com.example.extra')).toBe(false);
      } finally {
        await dispose();
      }
    } finally {
      await h.close();
    }
  });
});
