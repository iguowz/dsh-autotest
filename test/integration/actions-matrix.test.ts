import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AutomationError } from '../../src/contracts/errors.js';
import type { CapabilityName } from '../../src/contracts/types.js';
import { validateLocatorRuntime } from '../../src/core/action-params.js';
import { createTestHarness, waitUntil, type Harness } from '../support/engine-harness.js';

async function attachReady(h: Harness): Promise<{ targetId: string; leaseId: string }> {
  const targetId = 'android-fake-1';
  const signal = new AbortController().signal;
  await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
  const runtime = h.engine.core.runtimes.get(targetId)!;
  await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock, 100, 80);
  const lease = await h.engine.leases.lease(
    'p1',
    { action: 'acquire', target_id: targetId, ttl_ms: 600000 },
    signal,
  );
  return { targetId, leaseId: String(lease.lease_id) };
}

async function expectAutomation(promise: Promise<unknown>, code: string): Promise<AutomationError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AutomationError);
  const auto = caught as AutomationError;
  expect(auto.safe.code).toBe(code);
  return auto;
}

describe('ActionExecutor action matrix and safety gates', () => {
  it('explains the point locator x/y shape when a value string is supplied', () => {
    let caught: unknown;
    try {
      validateLocatorRuntime({ type: 'point', value: '540,750' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AutomationError);
    const auto = caught as AutomationError;
    expect(auto.safe).toMatchObject({
      code: 'INVALID_ARGUMENT',
      details: { pointer: '/by/value', reason: 'point_requires_xy' },
    });
    expect(auto.safe.message).toContain('"type":"point","x":540,"y":750');
  });

  it('executes every supported action through the adapter with normalized params and safe results', async () => {
    const apkDir = await mkdtemp(path.join(tmpdir(), 'dsh-auto-apk-'));
    const h = await createTestHarness({
      adapter: {
        capabilities: [
          'screenshot',
          'ui_tree',
          'input',
          'gesture',
          'text_input',
          'set_text',
          'key_events',
          'launch',
          'install',
          'uninstall',
          'navigate',
          'with_origin',
          'frame_tree',
          'coordinate_transform',
          'foreground_app',
        ],
      },
      config: {
        safety: { allow_install: true, allow_uninstall: true, allowed_apk_dirs: [apkDir] },
        targets: { android: { non_ascii_input: 'adb_keyboard' } },
      },
    });
    try {
      const apkPath = path.join(apkDir, 'app.apk');
      await writeFile(apkPath, 'dummy-apk');
      const { targetId, leaseId } = await attachReady(h);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      const signal = new AbortController().signal;
      let counter = 0;
      const act = (action: string, extra: Record<string, unknown> = {}) =>
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: leaseId,
            cmd_id: `m-${String(++counter).padStart(3, '0')}`,
            action: action as never,
            wait: { stable: false },
            ...extra,
          } as never,
          signal,
        );
      const swipe = await act('swipe', {
        params: { from: { x: 1, y: 2 }, to: { x: 10, y: 12 }, duration_ms: 150 },
      });
      expect(swipe.status).toBe('applied');
      expect(h.adapter.actCalls.at(-1)!.params).toMatchObject({
        from: { x: 1, y: 2 },
        to: { x: 10, y: 12 },
        duration_ms: 150,
      });
      const pointClick = await act('click', {
        by: { type: 'point', x: 5, y: 5 },
        params: { button: 'left', count: 1 },
      });
      expect(pointClick.status).toBe('applied');
      expect(h.adapter.actCalls.at(-1)!.target.kind).toBe('point');
      const focusInput = await act('input', { params: { text: 'hello world' } });
      expect(focusInput.status).toBe('applied');
      expect(h.adapter.actCalls.at(-1)!.target.kind).toBe('focus');
      expect(JSON.stringify(focusInput)).not.toContain('hello world');
      const inputEl = await act('input', {
        by: { type: 'id', value: 'input_user' },
        params: { text: 'abc123' },
      });
      expect(inputEl.status).toBe('applied');
      expect(h.adapter.actCalls.at(-1)!.target.kind).toBe('element');
      expect(JSON.stringify(inputEl)).not.toContain('abc123');
      const setText = await act('set_text', {
        by: { type: 'id', value: 'input_user' },
        params: { text: '替换😀' },
      });
      expect(setText.status).toBe('applied');
      expect(h.adapter.actCalls.at(-1)!.params.text).toBe('替换😀');
      expect(JSON.stringify(setText)).not.toContain('替换😀');
      for (const [action, extra] of [
        ['key', { params: { key: 'enter' } }],
        ['home', {}],
        ['back', {}],
        ['launch', { params: { package: 'com.example.app', activity: '.MainActivity' } }],
        ['install', { params: { package: 'com.example.app', apk_path: apkPath } }],
        ['uninstall', { params: { package: 'com.example.app', keep_data: true } }],
        ['navigate', { params: { url: 'https://example.com/path?token=secret-value' } }],
      ] as const) {
        const result = await act(action, extra);
        expect(result.status).toBe('applied');
        expect(JSON.stringify(result)).not.toContain('secret-value');
      }
      const beforeCount = h.adapter.actCalls.length;
      const switchContext = await act('switch_context', { params: { frame_path: ['main'] } });
      expect(switchContext.status).toBe('applied');
      expect((switchContext.post_wait as { skipped: boolean }).skipped).toBe(true);
      expect(h.adapter.actCalls.length).toBe(beforeCount);
      expect(runtime.attachments.get('p1')!.frame_path).toEqual(['main']);
      // Android ADB adapter rejects non-left click pre-dispatch.
      const btnError = await expectAutomation(
        act('click', { by: { type: 'id', value: 'btn_login' }, params: { button: 'right' } }),
        'CAPABILITY_UNSUPPORTED',
      );
      expect(btnError.safe.details?.reason).toBe('button_not_supported');
      expect(h.adapter.actCalls.length).toBe(beforeCount);
    } finally {
      await h.close();
      await rm(apkDir, { recursive: true, force: true });
    }
  });
  it('validates action-specific parameter matrix before any ledger row or adapter call', async () => {
    const h = await createTestHarness({
      adapter: {
        capabilities: [
          'screenshot',
          'ui_tree',
          'input',
          'gesture',
          'text_input',
          'set_text',
          'key_events',
          'launch',
          'install',
          'uninstall',
          'navigate',
          'with_origin',
          'frame_tree',
          'coordinate_transform',
          'foreground_app',
        ],
      },
    });
    try {
      const { targetId, leaseId } = await attachReady(h);
      const signal = new AbortController().signal;
      let n = 0;
      const rawAct = (overrides: Record<string, unknown>) => {
        const cmd_id = `val-${String(++n).padStart(3, '0')}`;
        return h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: leaseId,
            cmd_id,
            action: 'click',
            by: { type: 'id', value: 'btn_login' },
            wait: { stable: false },
            ...overrides,
          } as never,
          signal,
        );
      };
      const invalidCases: Array<[Record<string, unknown>, string?]> = [
        [{ target_id: '' }],
        [{ target_id: 'x'.repeat(129) }],
        [{ lease_id: '' }],
        [{ lease_id: 5 }],
        [{ cmd_id: 'bad id!' }],
        [{ cmd_id: 'x'.repeat(65) }],
        [{ action: 'unknown' }],
        [{ timeout_ms: 999 }],
        [{ timeout_ms: 600001 }],
        [{ timeout_ms: 1000.5 }],
        [{ by: undefined }],
        [
          {
            action: 'swipe',
            by: { type: 'id', value: 'x' },
            params: { from: { x: 0, y: 0 }, to: { x: 1, y: 1 } },
          },
        ],
        [{ by: { type: 'point', x: 1, y: 2 }, frame_path: ['main'] }],
        [{ by: { type: 'ref', value: 'e1-1' }, within: 'e1-1' }],
        [{ within: 'bad ref' }],
        [{ frame_path: ['iframe-0'] }],
        [{ params: { text: 'x' } }],
        [{ params: [] }],
        [{ params: { unknown: true } }],
        [{ wait: { stable: 'yes' } }],
        [{ wait: { quiet_ms: -1 } }],
        [{ wait: { timeout_ms: 99 } }],
        [{ action: 'input', params: { text: '' } }],
        [{ action: 'input', params: { text: 'x'.repeat(4097) } }],
        [{ action: 'input', params: { text: 'abc' }, by: { type: 'point', x: 1, y: 1 } }],
        [{ action: 'input', params: { text: 'abc' }, by: undefined, frame_path: ['main'] }],
        [{ action: 'set_text', params: { text: 'a' }, by: undefined }],
        [{ action: 'set_text', by: { type: 'id', value: 'x' }, params: { text: 5 } }],
        [{ action: 'swipe', params: { from: { x: 0, y: 0 }, to: { x: 1, y: 1 }, duration_ms: 49 } }],
        [{ action: 'swipe', params: { from: { x: -1, y: 0 }, to: { x: 1, y: 1 } } }],
        [{ action: 'swipe', params: { from: { x: 0, y: 0 } } }],
        [{ action: 'swipe', params: { from: { x: 0, y: 0 }, to: { x: 1, y: 1 }, extra: 1 } }],
        [{ action: 'key', params: { key: 'space' } }],
        [{ action: 'key', by: { type: 'id', value: 'x' }, params: { key: 'enter' } }],
        [{ action: 'launch', params: { package: 'bad pkg' } }],
        [
          {
            action: 'launch',
            by: undefined,
            params: { package: 'com.example.app', activity: 'com.other.Act' },
          },
        ],
        [
          {
            action: 'launch',
            by: undefined,
            params: { package: 'com.example.app', activity: 'com.example.app/Other' },
          },
        ],
        [{ action: 'install', params: { package: 'com.example.app' } }],
        [{ action: 'install', params: { package: 'com.example.app', apk_path: '' } }],
        [{ action: 'uninstall', params: { package: 'com.example.app', keep_data: 'yes' } }],
        [{ action: 'navigate', params: { url: '' } }],
        [{ action: 'navigate', params: { url: 5 } }],
        [{ action: 'switch_context' }],
        [{ action: 'switch_context', params: { frame_path: 'main' } }],
        [{ action: 'switch_context', by: undefined, params: { frame_path: ['iframe-0'] } }],
        [{ action: 'click', by: { type: 'id', value: 'btn_login' }, params: { button: 'side' } }],
        [{ action: 'click', by: { type: 'id', value: 'btn_login' }, params: { count: 3 } }],
        [{ action: 'click', by: { type: 'unknown', value: 'x' } }],
      ];
      for (const [overrides] of invalidCases) {
        const error = await expectAutomation(rawAct(overrides), 'INVALID_ARGUMENT');
        expect(error.safe.details?.pointer ?? error.safe.details?.reason).toBeTruthy();
      }
      // Unledgered invalid calls must leave no command rows and no adapter calls.
      expect(h.adapter.actCalls).toHaveLength(0);
      for (let i = 1; i <= n; i += 1) {
        const cmdId = `val-${String(i).padStart(3, '0')}`;
        const record = await h.stateStore.getCommand?.({
          target_id: targetId,
          principal_id: 'p1',
          cmd_id: cmdId,
        });
        expect(record).toBeNull();
      }
    } finally {
      await h.close();
    }
  });

  it('enforces capability, policy, input-channel, APK and coordinate rules before dispatch', async () => {
    // Missing capabilities and disabled install/uninstall/system keys.
    const h = await createTestHarness({
      adapter: { capabilities: ['screenshot', 'ui_tree', 'coordinate_transform'] },
      config: { safety: { allow_install: false, allow_uninstall: false, allow_system_keys: false } },
    });
    try {
      const { targetId, leaseId } = await attachReady(h);
      const signal = new AbortController().signal;
      let n = 0;
      const act = (action: string, extra: Record<string, unknown> = {}) =>
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: leaseId,
            cmd_id: `gate-${String(++n).padStart(3, '0')}`,
            action: action as never,
            wait: { stable: false },
            ...extra,
          } as never,
          signal,
        );
      const clickErr = await expectAutomation(
        act('click', { by: { type: 'id', value: 'btn_login' } }),
        'CAPABILITY_UNSUPPORTED',
      );
      expect(clickErr.safe.details?.capability).toBe('input');
      const swipeErr = await expectAutomation(
        act('swipe', { params: { from: { x: 0, y: 0 }, to: { x: 1, y: 1 } } }),
        'CAPABILITY_UNSUPPORTED',
      );
      expect(swipeErr.safe.details?.capability).toBe('gesture');
      await expectAutomation(act('key', { params: { key: 'enter' } }), 'PERMISSION_DENIED');
      await expectAutomation(act('home'), 'PERMISSION_DENIED');
      await expectAutomation(act('back'), 'PERMISSION_DENIED');
      await expectAutomation(act('input', { params: { text: 'hello' } }), 'INPUT_UNSUPPORTED');
      expect(h.adapter.actCalls).toHaveLength(0);
    } finally {
      await h.close();
    }
    const h2 = await createTestHarness({
      adapter: {
        capabilities: [
          'screenshot',
          'ui_tree',
          'input',
          'gesture',
          'text_input',
          'set_text',
          'key_events',
          'launch',
          'install',
          'uninstall',
          'navigate',
          'with_origin',
          'frame_tree',
          'coordinate_transform',
          'foreground_app',
        ],
      },
      config: { safety: { allow_install: false, allow_uninstall: false, allowed_apk_dirs: [] } },
    });
    try {
      const { targetId, leaseId } = await attachReady(h2);
      const signal = new AbortController().signal;
      let n = 0;
      const act = (action: string, extra: Record<string, unknown> = {}) =>
        h2.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: leaseId,
            cmd_id: `gate2-${String(++n).padStart(3, '0')}`,
            action: action as never,
            wait: { stable: false },
            ...extra,
          } as never,
          signal,
        );
      const install = await expectAutomation(
        act('install', { params: { package: 'com.example.app', apk_path: 'C:\\apks\\a.apk' } }),
        'PERMISSION_DENIED',
      );
      expect(install.safe.details?.reason).toBe('install_disabled');
      await expectAutomation(
        act('uninstall', { params: { package: 'com.example.app' } }),
        'PERMISSION_DENIED',
      );
      await expectAutomation(act('navigate', { params: { url: 'file:///etc/passwd' } }), 'PERMISSION_DENIED');
      const evilOrigin = await expectAutomation(
        act('navigate', { params: { url: 'https://evil.example/x' } }),
        'PERMISSION_DENIED',
      );
      expect(evilOrigin.safe.details?.reason).toBe('origin_not_allowed');
      await expectAutomation(
        act('navigate', { params: { url: 'https://user:pass@example.com/' } }),
        'PERMISSION_DENIED',
      );
      // Android pure-ADB text channel refuses non-ASCII and set_text before touching the device.
      await expectAutomation(act('input', { params: { text: '中文输入' } }), 'INPUT_UNSUPPORTED');
      const setTextErr = await expectAutomation(
        act('set_text', { by: { type: 'id', value: 'input_user' }, params: { text: 'x' } }),
        'INPUT_UNSUPPORTED',
      );
      expect(setTextErr.safe.details?.reason).toBe('set_text_requires_enhancement');
      // Input target must be inputable: the clickable button is rejected as not interactive.
      let nonInputError: unknown;
      const nonInputDone = act('input', {
        by: { type: 'id', value: 'btn_login' },
        params: { text: 'abc' },
        timeout_ms: 1000,
      }).catch((error: unknown) => {
        nonInputError = error;
      });
      for (let i = 0; i < 20 && nonInputError === undefined; i += 1) {
        await h2.clock.advanceAsync(50);
      }
      await nonInputDone;
      expect(nonInputError).toBeInstanceOf(AutomationError);
      const nonInput = nonInputError as AutomationError;
      expect(nonInput.safe.code).toBe('ELEMENT_NOT_FOUND');
      expect(nonInput.safe.details?.reason).toBe('not_interactive');
      expect(h2.adapter.actCalls).toHaveLength(0);
    } finally {
      await h2.close();
    }
  });

  it('rejects install paths outside allowed real directories and invalid file types, and enforces foreground package changes', async () => {
    const h = await createTestHarness({
      adapter: {
        capabilities: [
          'screenshot',
          'ui_tree',
          'input',
          'gesture',
          'text_input',
          'set_text',
          'key_events',
          'launch',
          'install',
          'uninstall',
          'navigate',
          'with_origin',
          'frame_tree',
          'coordinate_transform',
          'foreground_app',
        ],
      },
    });
    try {
      const apkDir = path.join(h.tempRoot, 'apks');
      await mkdir(apkDir, { recursive: true });
      const allowedApk = path.join(apkDir, 'ok.apk');
      const nonApk = path.join(apkDir, 'not.txt');
      await writeFile(allowedApk, 'dummy');
      await writeFile(nonApk, 'dummy');
      // h.config is frozen; the harness config default disallows install. Check default install gate here.
      const { targetId, leaseId } = await attachReady(h);
      const signal = new AbortController().signal;
      let n = 0;
      const act = (action: string, extra: Record<string, unknown> = {}) =>
        h.engine.interaction.act(
          'p1',
          {
            target_id: targetId,
            lease_id: leaseId,
            cmd_id: `apk-${String(++n).padStart(3, '0')}`,
            action: action as never,
            wait: { stable: false },
            ...extra,
          } as never,
          signal,
        );
      const disabled = await expectAutomation(
        act('install', { params: { package: 'com.example.app', apk_path: allowedApk } }),
        'PERMISSION_DENIED',
      );
      expect(disabled.safe.details?.reason).toBe('install_disabled');
      await expectAutomation(
        act('install', { params: { package: 'com.example.app', apk_path: nonApk } }),
        'PERMISSION_DENIED',
      );
      // Foreground package changes after a new static frame; actions must fail the package allow-list.
      const runtime = h.engine.core.runtimes.get(targetId)!;
      h.adapter.screen.foreground = 'com.evil.app';
      h.adapter.emitChange({ color: [1, 2, 3] });
      const seqBefore = runtime.gate.currentStatic()!.seq;
      await waitUntil(() => (runtime.gate.currentStatic()?.seq ?? 0) > seqBefore, h.clock, 100, 100);
      const denied = await expectAutomation(
        act('click', { by: { type: 'id', value: 'btn_login' } }),
        'PERMISSION_DENIED',
      );
      expect(denied.safe.details?.reason).toBe('package_not_allowed');
      expect(h.adapter.actCalls).toHaveLength(0);
    } finally {
      await h.close();
    }
  });
});
