import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../../src/config/validate-config.js';
import {
  BufferedLogger,
  CryptoIdGenerator,
  HostCredentialSecrets,
  NodeProcessPort,
  NodeWorkspacePort,
  SystemClock,
} from '../../../src/infrastructure/host/runtime-ports.js';
import type { HostPorts } from '../../../src/ports/core.js';
import { createLocalRuntime } from '../../../src/startup/local-runtime.js';
import { UIAutodevAdapter } from '../../../src/adapters/uiautodev/adapter.js';

const enabled = process.env.DSH_AUTO_UIAUTODEV_REAL === '1';
const endpoint = (process.env.DSH_AUTO_UIAUTODEV_ENDPOINT ?? 'http://127.0.0.1:33299').replace(/\/+$/, '');
const NOTEPAD = 'com.example.android.notepad';

async function api(pathname: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${endpoint}/api/v1${pathname}`);
  return (await response.json()) as Record<string, unknown>;
}

async function findTreeText(appText: string): Promise<boolean> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const result = await api(`/devices?platform=android`);
      const devices = (result.data as Array<{ id?: string }>) ?? [];
      const deviceId = devices.find((device) => typeof device.id === 'string')?.id;
      if (deviceId) {
        const response = await fetch(
          `${endpoint}/api/v1/devices/${encodeURIComponent(deviceId)}/uitree?backend=a11y`,
        );
        const body = (await response.json()) as { code?: number; data?: unknown };
        if (body.code === 0) {
          const stack: unknown[] = [body.data];
          while (stack.length > 0) {
            const node = stack.pop() as { props?: Record<string, unknown>; children?: unknown[] } | null;
            if (!node) continue;
            if (String(node.props?.text ?? '').includes(appText)) return true;
            if (Array.isArray(node.children)) stack.push(...node.children);
          }
        }
      }
    } catch {
      // transient a11y tree read error; retry until the deadline
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

describe.skipIf(!enabled)('UIAutodevAdapter real uiautodev server (gated)', () => {
  it('attaches to the live device, captures a verified frame and types through presence control', async () => {
    // Make sure the allow-listed app is in the foreground before discovery.
    try {
      execFileSync('adb', ['shell', 'am', 'start', '-n', 'com.example.android.notepad/.NotePadActivity'], {
        timeout: 15000,
      });
    } catch {
      // uiautodev may still expose the device via its own helper; discovery decides.
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 1500));
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-uiautodev-real-'));
    const dataDir = path.join(root, 'data');
    const evidenceDir = path.join(root, 'evidence');
    const config = validateConfig({
      targets: {
        uiautodev: {
          enabled: true,
          endpoint,
          backend: 'a11y',
          default_timeout_ms: 15_000,
        },
      },
      evidence: { root_dir: evidenceDir },
      safety: { allowed_packages: [NOTEPAD] },
      frame: {
        static_quiet_ms: 300,
        static_poll_interval_ms: 500,
        dynamic_interval_ms: 500,
        pair_max_span_ms: 10_000,
      },
    });
    const clock = new SystemClock();
    const host: HostPorts = {
      clock,
      ids: new CryptoIdGenerator(),
      logger: new BufferedLogger({ maxEntries: 200 }),
      secrets: new HostCredentialSecrets(null, process.env),
      workspace: new NodeWorkspacePort({ workspace_root: root, data_dir: dataDir }),
      process: new NodeProcessPort(),
    };
    const adapter = new UIAutodevAdapter({ config, host });
    const runtime = await createLocalRuntime(config, {
      workspace_root: root,
      data_dir: dataDir,
      host,
      adapters: [adapter],
    });
    const signal = new AbortController().signal;
    let targetId: string;
    try {
      const probe = await adapter.probe({
        signal,
        deadline: { mono_deadline_ms: clock.mono_now_ms() + 5_000 },
        trace: { principal_id: 'real-test', request_id: 'r' },
      } as never);
      expect(probe.available).toBe(true);
      const targets = await adapter.listTargets({
        signal,
        deadline: { mono_deadline_ms: clock.mono_now_ms() + 15_000 },
        trace: { principal_id: 'real-test', request_id: 'r' },
      } as never);
      const target = targets.find(
        (entry) => entry.transport === 'uiautodev' && entry.kind === 'android' && entry.status === 'ready',
      );
      expect(target).toBeDefined();
      targetId = target!.target_id;
      await runtime.engine.sessions.attach('real', { target_id: targetId }, signal);
      const state = await runtime.engine.observation.state(
        'real',
        { target_id: targetId, mode: 'static', timeout_ms: 20_000, max_elements: 20 },
        signal,
      );
      expect(state.valid).toBe(true);
      const queried = await runtime.engine.observation.query(
        'real',
        {
          target_id: targetId,
          by: { type: 'id', value: 'android:id/search_src_text' },
          limit: 1,
          timeout_ms: 3_000,
        },
        signal,
      );
      const ref = String((queried.elements as Array<Record<string, unknown>>)[0]!.ref);
      const lease = await runtime.engine.core.lease(
        'real',
        { action: 'acquire', target_id: targetId, mode: 'exclusive', ttl_ms: 30_000 },
        signal,
      );
      const leaseId = String(lease.lease_id);
      const marker = `UiA${Date.now().toString(36).slice(-6)}`;
      const acted = await runtime.engine.interaction.act(
        'real',
        {
          target_id: targetId,
          lease_id: leaseId,
          cmd_id: `uiareal-${Date.now().toString(36)}`,
          action: 'input',
          by: { type: 'ref', value: ref },
          params: { text: marker },
          wait: { stable: false },
        },
        signal,
      );
      expect(acted.status).toBe('applied');
      expect(await findTreeText(marker)).toBe(true);
      await runtime.engine.core.lease(
        'real',
        { action: 'release', target_id: targetId, lease_id: leaseId },
        signal,
      );
      await runtime.engine.sessions.detach('real', { target_id: targetId }, signal);
    } finally {
      try {
        await runtime.close();
        await adapter.dispose();
      } catch {
        // best-effort cleanup
      }
      try {
        execFileSync('adb', ['shell', 'am', 'force-stop', NOTEPAD], { timeout: 15000 });
        execFileSync('adb', ['shell', 'am', 'start', '-n', `${NOTEPAD}/.NotePadActivity`], {
          timeout: 15000,
        });
      } catch {
        // device cleanup is best effort
      }
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
