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
import { UIAutomator2Adapter } from '../../../src/adapters/uiautomator2/adapter.js';

const enabled = process.env.DSH_AUTO_UIAUTOMATOR2_REAL === '1';
const SERIAL = process.env.DSH_AUTO_UIAUTOMATOR2_SERIAL ?? 'VBJDU18511005542';
const NOTEPAD = 'com.example.android.notepad';

async function dumpTreeWithAdbForward(): Promise<string> {
  const port = execFileSync('adb', ['-s', SERIAL, 'forward', 'tcp:0', 'tcp:9008'], {
    timeout: 15_000,
  })
    .toString()
    .trim();
  try {
    const response = await fetch(`http://127.0.0.1:${port}/jsonrpc/0`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'tree-check',
        method: 'dumpWindowHierarchy',
        params: [false, 50],
      }),
    });
    const body = (await response.json()) as { result?: unknown };
    return typeof body.result === 'string' ? body.result : '';
  } finally {
    try {
      execFileSync('adb', ['-s', SERIAL, 'forward', '--remove', `tcp:${port}`], { timeout: 15_000 });
    } catch {
      // best effort forwarding cleanup
    }
  }
}

describe.skipIf(!enabled)('UIAutomator2Adapter real device/server (gated)', () => {
  it('attaches to the live uiautomator2 server, captures and types through clipboard RPC', async () => {
    try {
      execFileSync('adb', ['-s', SERIAL, 'shell', 'am', 'start', '-n', `${NOTEPAD}/.NotePadActivity`], {
        timeout: 15_000,
      });
    } catch {
      // discovery will report an unavailable target if the device is not reachable
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 1500));
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-uiautomator2-real-'));
    const dataDir = path.join(root, 'data');
    const evidenceDir = path.join(root, 'evidence');
    const config = validateConfig({
      targets: {
        uiautomator2: { enabled: true, device_port: 9008, default_timeout_ms: 15_000 },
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
    const adapter = new UIAutomator2Adapter({ config, host });
    const runtime = await createLocalRuntime(config, {
      workspace_root: root,
      data_dir: dataDir,
      host,
      adapters: [adapter],
    });
    const signal = new AbortController().signal;
    try {
      const targets = await adapter.listTargets({
        signal,
        deadline: { mono_deadline_ms: clock.mono_now_ms() + 15_000 },
        trace: { principal_id: 'real-test', request_id: 'r' },
      } as never);
      const target = targets.find(
        (entry) =>
          entry.transport === 'uiautomator2' && entry.status === 'ready' && entry.scope.serial === SERIAL,
      );
      expect(target, 'uiautomator2 server must be running on the device').toBeDefined();
      const targetId = target!.target_id;
      await runtime.engine.sessions.attach('real', { target_id: targetId }, signal);
      const state = await runtime.engine.observation.state(
        'real',
        { target_id: targetId, mode: 'static', timeout_ms: 20_000, max_elements: 5 },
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
      const marker = `U2A${Date.now().toString(36).slice(-6)}`;
      const acted = await runtime.engine.interaction.act(
        'real',
        {
          target_id: targetId,
          lease_id: leaseId,
          cmd_id: `u2real-${Date.now().toString(36)}`,
          action: 'input',
          by: { type: 'ref', value: ref },
          params: { text: marker },
          wait: { stable: false },
        },
        signal,
      );
      expect(acted.status).toBe('applied');
      let found = false;
      for (let attempt = 0; attempt < 15 && !found; attempt += 1) {
        found = (await dumpTreeWithAdbForward()).includes(marker);
        if (!found) await new Promise<void>((resolve) => setTimeout(resolve, 300));
      }
      expect(found).toBe(true);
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
        execFileSync('adb', ['-s', SERIAL, 'shell', 'am', 'force-stop', NOTEPAD], { timeout: 15_000 });
        execFileSync('adb', ['-s', SERIAL, 'shell', 'am', 'start', '-n', `${NOTEPAD}/.NotePadActivity`], {
          timeout: 15_000,
        });
      } catch {
        // device cleanup is best effort
      }
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
