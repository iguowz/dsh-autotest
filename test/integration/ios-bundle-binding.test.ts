import { describe, expect, it } from 'vitest';
import { FakeAdapter } from '../support/fakes.js';
import { createTestHarness, type Harness } from '../support/engine-harness.js';

const IOS_CAPABILITIES = [
  'screenshot',
  'ui_tree',
  'input',
  'gesture',
  'text_input',
  'set_text',
  'foreground_app',
  'coordinate_transform',
] as const;

function iosAdapter(): FakeAdapter {
  return new FakeAdapter({
    kind: 'ios',
    transport: 'appium',
    target_ids: ['ios-fake'],
    serial: 'IOS-SERIAL',
    capabilities: [...IOS_CAPABILITIES],
    omitScopePackage: true,
  });
}

async function withHarness(
  allowedPackages: string[],
  run: (h: Harness, adapter: FakeAdapter) => Promise<void>,
): Promise<void> {
  const adapter = iosAdapter();
  const h = await createTestHarness({
    adapterInstance: adapter,
    config: { safety: { allowed_packages: allowedPackages } },
  });
  try {
    await run(h, adapter);
  } finally {
    await h.close();
  }
}

/**
 * iOS Appium 发现阶段没有标准的前台 bundle 接口，目标 scope 可能为空。
 * 核心必须允许通过 selector 显式绑定 bundle、在白名单唯一时自动绑定，
 * 并在真正调用 attach 前按 iOS 黑白名单完成授权判定。
 */
describe('iOS Appium bundle binding compatibility', () => {
  it('auto-binds the only whitelisted iOS bundle for target_id attach', async () => {
    await withHarness(['com.example.allowed'], async (h, adapter) => {
      const signal = new AbortController().signal;
      const listed = await h.engine.discovery.listTargets({ timeout_ms: 2_000 }, 'p1', signal);
      const target = listed.targets.find((entry) => entry.target_id === 'ios-fake')!;
      // 原始发现结果不伪造前台 bundle。
      expect(target.scope.package).toBeUndefined();
      expect(target.scope.app).toBeUndefined();

      const attached = await h.engine.sessions.attach('p1', { target_id: 'ios-fake' }, signal);
      expect(attached.state).toBe('active');
      const runtime = h.engine.core.runtimes.get('ios-fake')!;
      expect(runtime.target.scope).toMatchObject({
        serial: 'IOS-SERIAL',
        package: 'com.example.allowed',
        app: 'com.example.allowed',
      });
      // 适配器 openSession 必须收到绑定的 expected_scope，Appium 才会写入 bundleId。
      expect(adapter.openSessionRequests[0]?.expected_scope).toMatchObject({
        app: 'com.example.allowed',
        package: 'com.example.allowed',
        serial: 'IOS-SERIAL',
      });
      await h.engine.sessions.detach('p1', { target_id: 'ios-fake' }, signal);
    });
  });

  it('requires an explicit selector bundle when multiple iOS bundles are whitelisted', async () => {
    await withHarness(['com.example.a', 'com.example.b'], async (h, adapter) => {
      const signal = new AbortController().signal;
      await expect(h.engine.sessions.attach('p1', { target_id: 'ios-fake' }, signal)).rejects.toMatchObject({
        safe: { code: 'PERMISSION_DENIED', details: { reason: 'package_not_allowed' } },
      });

      // 不在白名单内的 bundle 绑定后由策略拒绝。
      await expect(
        h.engine.sessions.attach('p1', { selector: { kind: 'ios', app: 'com.example.c' } }, signal),
      ).rejects.toMatchObject({
        safe: { code: 'PERMISSION_DENIED', details: { reason: 'package_not_allowed' } },
      });
      // app 与 package 冲突的选择器属于非法参数，不做静默取舍。
      await expect(
        h.engine.sessions.attach(
          'p1',
          { selector: { kind: 'ios', app: 'com.example.a', package: 'com.example.b' } },
          signal,
        ),
      ).rejects.toMatchObject({
        safe: { code: 'INVALID_ARGUMENT', details: { reason: 'bundle_conflict' } },
      });

      const attached = await h.engine.sessions.attach(
        'p1',
        { selector: { kind: 'ios', app: 'com.example.a' } },
        signal,
      );
      expect(attached.target_id).toBe('ios-fake');
      const runtime = h.engine.core.runtimes.get('ios-fake')!;
      expect(runtime.target.scope).toMatchObject({
        package: 'com.example.a',
        app: 'com.example.a',
      });
      expect(adapter.openSessionRequests[0]?.expected_scope.app).toBe('com.example.a');

      // 活跃 Appium 会话已绑定 bundle a，不能被同一 target_id 重新绑定到 b。
      await expect(
        h.engine.sessions.attach('p1', { selector: { kind: 'ios', app: 'com.example.b' } }, signal),
      ).rejects.toMatchObject({
        safe: { code: 'TARGET_AMBIGUOUS', details: { reason: 'bundle_scope_mismatch' } },
      });
    });
  });

  it('allows unbound attach only when the iOS terminal has no white or black list', async () => {
    await withHarness([], async (h, adapter) => {
      const signal = new AbortController().signal;
      const attached = await h.engine.sessions.attach('p1', { target_id: 'ios-fake' }, signal);
      expect(attached.state).toBe('active');
      const runtime = h.engine.core.runtimes.get('ios-fake')!;
      expect(runtime.target.scope.package).toBeUndefined();
      expect(runtime.target.scope.app).toBeUndefined();
      expect(adapter.openSessionRequests[0]?.expected_scope.app).toBeUndefined();
    });
  });
});
