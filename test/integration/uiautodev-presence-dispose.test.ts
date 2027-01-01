import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/validate-config.js';
import {
  BufferedLogger,
  CryptoIdGenerator,
  HostCredentialSecrets,
  NodeProcessPort,
  NodeWorkspacePort,
  SystemClock,
} from '../../src/infrastructure/host/runtime-ports.js';
import type { HostPorts } from '../../src/ports/core.js';
import { UIAutodevAdapter } from '../../src/adapters/uiautodev/adapter.js';

const APP = 'com.example.app';

describe('UIAutodevAdapter presence cleanup', () => {
  it('releases held control presence when the adapter is disposed without detach', async () => {
    const deletes: string[] = [];
    const server: Server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const route = url.pathname;
        const send = (data: unknown): void => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 0, message: 'ok', data }));
        };
        if (req.method === 'DELETE' && route.endsWith('/presence')) {
          deletes.push(route);
          return send(null);
        }
        if (req.method === 'PUT' && route.endsWith('/presence')) {
          return send({ device_id: 'a-SERIAL', state: 'mine', mine: true });
        }
        if (route === '/api/v1/config') return send({ version: 'test' });
        if (route === '/api/v1/devices') {
          return send(
            url.searchParams.get('platform') === 'android'
              ? [{ id: 'a-SERIAL', platform: 'android', props: { serial: 'SERIAL' }, disabled: false }]
              : [],
          );
        }
        if (route === '/api/v1/devices/a-SERIAL') {
          return send({ id: 'a-SERIAL', platform: 'android', props: { serial: 'SERIAL' }, disabled: false });
        }
        if (route === '/api/v1/devices/a-SERIAL/apps/current') {
          return send({ app_id: APP, activity: '.Main' });
        }
        if (route === '/api/v1/devices/a-SERIAL/window/size') return send({ width: 200, height: 400 });
        if (req.method === 'POST' && route.endsWith('/actions/tap')) return send(null);
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 404, message: 'not found' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-uiautodev-dispose-'));
    const dataDir = path.join(root, 'data');
    const config = validateConfig({
      humanize: false,
      targets: { uiautodev: { enabled: true, endpoint: `http://127.0.0.1:${port}` } },
      safety: { allowed_packages: [APP] },
      evidence: { root_dir: path.join(root, 'evidence') },
    });
    const clock = new SystemClock();
    const host: HostPorts = {
      clock,
      ids: new CryptoIdGenerator(),
      logger: new BufferedLogger({ maxEntries: 100 }),
      secrets: new HostCredentialSecrets(null, {}),
      workspace: new NodeWorkspacePort({ workspace_root: root, data_dir: dataDir }),
      process: new NodeProcessPort(),
    };
    const adapter = new UIAutodevAdapter({ config, host });
    const ctx = (): never =>
      ({
        signal: new AbortController().signal,
        deadline: { mono_deadline_ms: clock.mono_now_ms() + 10_000 },
        trace: { principal_id: 'test', request_id: 'r' },
      }) as never;
    try {
      const target = (await adapter.listTargets(ctx())).find((entry) => entry.kind === 'android')!;
      const session = await adapter.openSession(
        { target, session_id: 's-dispose', expected_scope: target.scope },
        ctx(),
      );
      const model = await adapter.getCoordinateModel(session, ['main'], ctx());
      const acted = await adapter.act(
        {
          cmd_id: 'c-dispose',
          target_id: target.target_id,
          session_id: 's-dispose',
          epoch: 'ep-1',
          lease_id: 'lease-1',
          fence: 1,
          action: 'click',
          target: { kind: 'element', bounds_capture: { x: 10, y: 20, w: 40, h: 20 } },
          params: { button: 'left', count: 1 },
          wait: { stable: false, quiet_ms: 0, timeout_ms: 1_000 },
          dispatch: { attempt: 1, dispatched_at_mono_ms: clock.mono_now_ms() },
          expected_geometry_digest: model.geometry_digest,
        },
        ctx(),
      );
      expect(acted.outcome).toBe('applied');
      expect(deletes).toHaveLength(0);
      await adapter.dispose();
      expect(deletes).toEqual(['/api/v1/devices/a-SERIAL/presence']);
    } finally {
      await adapter.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});
