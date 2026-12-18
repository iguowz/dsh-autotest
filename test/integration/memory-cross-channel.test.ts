import { describe, expect, it } from 'vitest';
import { sha256Jcs } from '../../src/core/canonical.js';
import type { ElementMemoryContext, ElementMemoryRecord } from '../../src/contracts/types.js';
import { registerAutomationTools } from '../../src/transports/dsh-tools/register.js';
import { createTestHarness, settle, type Harness } from '../support/engine-harness.js';

interface Seed {
  key: string;
  kind: 'android' | 'ios' | 'harmony' | 'web' | 'webview';
  transport: 'adb' | 'uiautodev' | 'uiautomator2' | 'appium' | 'playwright' | 'cdp';
  terminal: string;
  app: string | null;
  page: string | null;
  label: string;
  role: string;
}

const SEEDS: readonly Seed[] = [
  {
    key: 'android.adb.login',
    kind: 'android',
    transport: 'adb',
    terminal: 'serial:AND-1',
    app: 'com.example.app',
    page: 'Login',
    label: '登录',
    role: 'button',
  },
  {
    key: 'android.uiauto.login',
    kind: 'android',
    transport: 'uiautodev',
    terminal: 'serial:AND-1',
    app: 'com.example.app',
    page: 'Login',
    label: '登录',
    role: 'button',
  },
  {
    key: 'android.u2.login',
    kind: 'android',
    transport: 'uiautomator2',
    terminal: 'serial:AND-1',
    app: 'com.example.app',
    page: 'Login',
    label: '登录',
    role: 'button',
  },
  {
    key: 'ios.appium.profile',
    kind: 'ios',
    transport: 'appium',
    terminal: 'serial:IOS-1',
    app: 'com.example.ios',
    page: 'Profile',
    label: '个人资料',
    role: 'button',
  },
  {
    key: 'ios.uiauto.profile',
    kind: 'ios',
    transport: 'uiautodev',
    terminal: 'serial:IOS-1',
    app: 'com.example.ios',
    page: 'Profile',
    label: '个人资料',
    role: 'button',
  },
  {
    key: 'harmony.uiauto.login',
    kind: 'harmony',
    transport: 'uiautodev',
    terminal: 'serial:HAR-1',
    app: 'com.example.harmony',
    page: 'MainAbility',
    label: '登录',
    role: 'button',
  },
  {
    key: 'web.home.search',
    kind: 'web',
    transport: 'playwright',
    terminal: 'origin:http://127.0.0.1:43179',
    app: null,
    page: 'http://127.0.0.1:43179/',
    label: '搜索',
    role: 'button',
  },
  {
    key: 'webview.cdp.submit',
    kind: 'webview',
    transport: 'cdp',
    terminal: 'serial:AND-1',
    app: 'com.example.app',
    page: 'WebView',
    label: '提交订单',
    role: 'button',
  },
];

function seedRecord(seed: Seed, index: number): ElementMemoryRecord {
  const context: ElementMemoryContext = {
    terminal: seed.terminal,
    kind: seed.kind,
    transport: seed.transport,
    app: seed.app,
    page: seed.page,
    frame_path: ['main'],
  };
  return {
    memory_key: seed.key,
    context_hash: sha256Jcs({ seed: seed.key, index }).replace(/^sha256:/, ''),
    context,
    role: seed.role,
    label: seed.label,
    candidates: [{ locator: { type: 'id', value: `${seed.key}.locator` }, role: seed.role }],
    created_at: 1_700_000_000_000 + index,
    last_used_at: 1_700_000_100_000 + index,
    hits: index + 1,
    misses: 0,
    last_failure_at: null,
    last_failure_reason: null,
  };
}

function conn(): {
  signal: AbortSignal;
  principal: { id: string };
  connection_id: string;
} {
  return {
    signal: new AbortController().signal,
    principal: { id: 'memory-cross-user' },
    connection_id: 'memory-cross-conn',
  };
}

async function drive<T>(harness: Harness, promise: Promise<T>, maxSteps = 600): Promise<T> {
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
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
    if (!done) harness.clock.advance(100);
  }
  if (!done) throw new Error('drive timed out');
  if (failure !== undefined) throw failure;
  return value as T;
}

function registerTools(harness: Harness): Map<
  string,
  {
    execute: (
      args: Record<string, unknown>,
      exec: { signal: AbortSignal; agent: { id: string } },
    ) => Promise<Record<string, unknown>>;
    parameters: Record<string, unknown>;
  }
> {
  const tools = new Map();
  const ctx = {
    tools: {
      register(tool: unknown) {
        const entry = tool as { name: string; execute: unknown; parameters: Record<string, unknown> };
        tools.set(entry.name, entry);
        return () => {
          tools.delete(entry.name);
        };
      },
    },
  };
  registerAutomationTools(ctx as never, harness.engine, harness.config);
  return tools;
}

async function seedMemories(h: Harness): Promise<void> {
  await h.stateStore.transaction((tx) => {
    SEEDS.forEach((seed, index) => tx.elementMemory.save(seedRecord(seed, index)));
  });
}

describe('cross-channel element memory query, MCP search and export fields', () => {
  it('lists and filters persisted memories across Android/iOS/HarmonyOS/Web/WebView without a live target', async () => {
    const h = await createTestHarness({
      config: { features: { target_explorer_ui: true } },
    });
    try {
      await seedMemories(h);
      const explorer = h.engine.explorer!;
      const ctx = conn();

      const all = await explorer.listMemory({ limit: 500 }, ctx);
      expect(all.scope).toBe('all');
      expect(all.target).toBeNull();
      expect(all.current_context).toBeNull();
      expect(all.terminal).toBeNull();
      expect(all.total).toBe(SEEDS.length);
      expect(all.items).toHaveLength(SEEDS.length);
      expect(all.facets).toEqual(
        expect.arrayContaining([
          { kind: 'android', transport: 'adb', terminal: 'serial:AND-1', count: 1 },
          { kind: 'android', transport: 'uiautodev', terminal: 'serial:AND-1', count: 1 },
          { kind: 'android', transport: 'uiautomator2', terminal: 'serial:AND-1', count: 1 },
          { kind: 'ios', transport: 'appium', terminal: 'serial:IOS-1', count: 1 },
          { kind: 'ios', transport: 'uiautodev', terminal: 'serial:IOS-1', count: 1 },
          { kind: 'harmony', transport: 'uiautodev', terminal: 'serial:HAR-1', count: 1 },
          { kind: 'web', transport: 'playwright', terminal: 'origin:http://127.0.0.1:43179', count: 1 },
          { kind: 'webview', transport: 'cdp', terminal: 'serial:AND-1', count: 1 },
        ]),
      );
      // 每条跨渠道记录都带真实通道元数据，且保持原有 context_hash 不变。
      for (const seed of SEEDS) {
        const item = all.items.find((entry) => entry.memory_key === seed.key)!;
        expect(item.context).toMatchObject({
          terminal: seed.terminal,
          kind: seed.kind,
          transport: seed.transport,
        });
        expect(item.context_hash).toBe(seedRecord(seed, SEEDS.indexOf(seed)).context_hash);
      }

      const android = await explorer.listMemory({ kind: 'android', limit: 500 }, ctx);
      expect(android.total).toBe(3);
      expect(android.items.every((item) => item.context.kind === 'android')).toBe(true);

      const androidUiauto = await explorer.listMemory(
        { kind: 'android', transport: 'uiautodev', limit: 500 },
        ctx,
      );
      expect(androidUiauto.items.map((item) => item.memory_key)).toEqual(['android.uiauto.login']);

      const uiautodev = await explorer.listMemory({ transport: 'uiautodev', limit: 500 }, ctx);
      expect(uiautodev.total).toBe(3);
      expect(new Set(uiautodev.items.map((item) => item.context.kind))).toEqual(
        new Set(['android', 'ios', 'harmony']),
      );

      const ios = await explorer.listMemory({ kind: 'ios', limit: 500 }, ctx);
      expect(ios.items.map((item) => item.memory_key).sort()).toEqual([
        'ios.appium.profile',
        'ios.uiauto.profile',
      ]);

      const sameSerial = await explorer.listMemory({ terminal: 'serial:AND-1', limit: 500 }, ctx);
      expect(sameSerial.total).toBe(4);
      expect(sameSerial.items.map((item) => item.context.kind).sort()).toEqual([
        'android',
        'android',
        'android',
        'webview',
      ]);

      const byLabel = await explorer.listMemory({ query: '提交订单', limit: 500 }, ctx);
      expect(byLabel.items.map((item) => item.memory_key)).toEqual(['webview.cdp.submit']);
      const byChannelText = await explorer.listMemory({ query: 'harmony', limit: 500 }, ctx);
      expect(byChannelText.items.map((item) => item.memory_key)).toEqual(['harmony.uiauto.login']);
      const byPage = await explorer.listMemory({ query: 'Profile', limit: 500 }, ctx);
      expect(byPage.total).toBe(2);

      const page1 = await explorer.listMemory({ limit: 3, offset: 0 }, ctx);
      expect(page1.total).toBe(SEEDS.length);
      expect(page1.returned).toBe(3);
      expect(page1.truncated).toBe(true);
      const page3 = await explorer.listMemory({ limit: 3, offset: 6 }, ctx);
      expect(page3.returned).toBe(2);
      expect(page3.truncated).toBe(false);
      expect(new Set([...page1.items, ...page3.items].map((item) => item.memory_key)).size).toBe(5);

      // 跨渠道删除按精确 context_hash 定位，不要求目标在线；有 target_id 时仍校验终端。
      const victim = all.items.find((item) => item.memory_key === 'ios.appium.profile')!;
      await expect(
        explorer.deleteMemory(
          { target_id: 'android-fake-1', memory_key: victim.memory_key, context_hash: victim.context_hash },
          ctx,
        ),
      ).rejects.toMatchObject({ safe: { code: 'TARGET_NOT_FOUND' } });
      const removed = await explorer.deleteMemory(
        { memory_key: victim.memory_key, context_hash: victim.context_hash },
        ctx,
      );
      expect(removed.removed).toBe(true);
      const afterDelete = await explorer.listMemory({ kind: 'ios', limit: 500 }, ctx);
      expect(afterDelete.items.map((item) => item.memory_key)).toEqual(['ios.uiauto.profile']);

      // 目标模式保持兼容：仍返回 scope=target 与 target 元数据。
      await explorer.listTargets({ refresh: true }, ctx);
      const targetMode = await explorer.listMemory({ target_id: 'android-fake-1' }, ctx);
      expect(targetMode.scope).toBe('target');
      expect(targetMode.target).toMatchObject({ kind: 'android', transport: 'adb' });
      expect(targetMode.terminal).toBe('target:android-fake-1');

      await expect(explorer.listMemory({ kind: 'unknown' as never }, ctx)).rejects.toMatchObject({
        safe: { code: 'INVALID_ARGUMENT' },
      });
      await expect(explorer.listMemory({ transport: 'cdp', kind: 'web' }, ctx)).resolves.toMatchObject({
        total: 0,
      });
    } finally {
      await h.close();
    }
  });

  it('searches all channels through auto_memory without attach and leaves hit counters unchanged', async () => {
    const h = await createTestHarness();
    try {
      await seedMemories(h);
      const tools = registerTools(h);
      const exec = { signal: new AbortController().signal, agent: { id: 'memory-search-session' } };
      const call = (args: Record<string, unknown>) => tools.get('auto_memory')!.execute(args, exec);
      const before = await h.stateStore.transaction((tx) => ({
        ios: tx.elementMemory.get('ios.appium.profile', seedRecord(SEEDS[3]!, 3).context_hash)!,
      }));

      const all = await call({ action: 'search', limit: 100 });
      expect(all).toMatchObject({
        action: 'search',
        scope: 'all',
        total: SEEDS.length,
        returned: SEEDS.length,
      });
      expect(all.facets).toBeInstanceOf(Array);

      const harmony = await call({ action: 'search', kind: 'harmony' });
      expect(harmony.total).toBe(1);
      expect((harmony.items as Array<Record<string, unknown>>)[0]).toMatchObject({
        memory_key: 'harmony.uiauto.login',
        context: { kind: 'harmony', transport: 'uiautodev', terminal: 'serial:HAR-1' },
      });

      const iosUiauto = await call({ action: 'search', kind: 'ios', transport: 'uiautodev' });
      expect(iosUiauto.total).toBe(1);
      const profile = await call({ action: 'search', query: 'profile' });
      expect(profile.total).toBe(2);
      const web = await call({ action: 'search', kind: 'web', transport: 'playwright', query: '搜索' });
      expect(web.total).toBe(1);

      const paged = await call({ action: 'search', limit: 2, offset: 1 });
      expect(paged).toMatchObject({ total: SEEDS.length, returned: 2, truncated: true });

      // 只读查询不能改变命中/未命中计数或最近使用时间。
      const after = await h.stateStore.transaction((tx) =>
        tx.elementMemory.get('ios.appium.profile', seedRecord(SEEDS[3]!, 3).context_hash),
      );
      expect(after?.hits).toBe(before.ios.hits);
      expect(after?.last_used_at).toBe(before.ios.last_used_at);

      await expect(call({ action: 'search', kind: 'bogus' })).rejects.toThrow(/must be one of/);
      await expect(call({ action: 'list' })).rejects.toMatchObject({
        safe: { code: 'INVALID_ARGUMENT' },
      });
    } finally {
      await h.close();
    }
  });

  it('keeps context hash stable when transport metadata is added and stores transport on target saves', async () => {
    const h = await createTestHarness({
      config: { features: { target_explorer_ui: true } },
    });
    try {
      const explorer = h.engine.explorer!;
      const ctx = conn();
      await explorer.listTargets({ refresh: true }, ctx);
      const current = await explorer.listMemory({ target_id: 'android-fake-1' }, ctx);
      const preview = await drive(
        h,
        explorer.subscribePreview({ target_id: 'android-fake-1', mode: 'thumb', include_tree: true }, ctx),
      );
      expect(preview.valid).toBe(true);
      const withFrame = await explorer.listMemory({ target_id: 'android-fake-1' }, ctx);
      expect(withFrame.current_context).not.toBeNull();
      expect(withFrame.current_context?.transport).toBe('adb');
      const { hash: _hash, ...context } = withFrame.current_context!;
      // 旧版客户端不提交 transport 时按目标真实通道补齐，哈希保持不变。
      const legacyContext = {
        terminal: context.terminal,
        kind: context.kind,
        app: context.app,
        page: context.page,
        frame_path: context.frame_path,
      };
      const created = await explorer.saveMemory(
        {
          target_id: 'android-fake-1',
          memory_key: 'legacy.transport.save',
          role: 'button',
          label: '登录',
          candidates: [{ locator: { type: 'id', value: 'btn_login' }, role: 'button' }],
          context: legacyContext,
        },
        ctx,
      );
      expect(created.item.context.transport).toBe('adb');
      expect(created.item.context_hash).toBe(withFrame.current_context!.hash);
      expect(current.scope).toBe('target');
    } finally {
      await h.close();
    }
  });
});
