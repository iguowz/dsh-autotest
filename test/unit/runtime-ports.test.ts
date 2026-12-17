import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BufferedLogger,
  CryptoIdGenerator,
  HostCredentialSecrets,
  InMemorySecrets,
  NodeProcessPort,
  NodeWorkspacePort,
  SystemClock,
  createNodeHostPorts,
} from '../../src/infrastructure/host/runtime-ports.js';
import { AutomationError } from '../../src/contracts/errors.js';
import { VALID_CASE_ID } from '../../src/contracts/constants.js';

describe('SystemClock and generators', () => {
  it('wall/monotonic clocks advance and injected timers fire once or cancel', async () => {
    const clock = new SystemClock();
    const wall = clock.wall_now_ms();
    expect(Math.abs(wall - Date.now())).toBeLessThan(1000);
    const m1 = clock.mono_now_ms();
    const m2 = clock.mono_now_ms();
    expect(m2).toBeGreaterThanOrEqual(m1);
    let fired = 0;
    const handle = clock.setTimeout(() => {
      fired += 1;
    }, 5);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fired).toBe(1);
    let cancelled = 0;
    const c = clock.setTimeout(() => {
      cancelled += 1;
    }, 5);
    c.cancel();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(cancelled).toBe(0);
    handle.cancel();
  });

  it('generates unique opaque IDs and case IDs that satisfy the path grammar', () => {
    const ids = new CryptoIdGenerator();
    const a = ids.next('s');
    const b = ids.next('s');
    expect(a).toMatch(/^s-[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
    const caseId = ids.next('case');
    expect(caseId).toMatch(VALID_CASE_ID);
    expect(ids.next('case-run')).toMatch(VALID_CASE_ID);
    expect(ids.next('ls')).toMatch(/^ls-[0-9a-f]+$/);
    expect(ids.next('ep')).toMatch(/^ep-[0-9a-f]+$/);
  });

  it('buffered logger caps entries, truncates long strings, and only sinks warn/error', () => {
    const lines: string[] = [];
    const logger = new BufferedLogger({ maxEntries: 2, sink: (line) => lines.push(line) });
    logger.log('info', 'one', { value: 'x'.repeat(300), flag: true, n: 1, missing: undefined });
    logger.log('debug', 'two', {});
    expect(lines).toHaveLength(0);
    logger.log('warn', 'three', { reason: 'test' });
    logger.log('error', 'four', { reason: 'boom' });
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: 'warn', event: 'three', reason: 'test' });
    const entries = logger.snapshotEntries();
    expect(entries).toHaveLength(2);
    expect(entries[0]!.event).toBe('three');
    expect(lines.join('')).not.toContain('x'.repeat(300));
    const noop = new BufferedLogger({
      maxEntries: 1,
      sink: () => {
        throw new Error('sink broken');
      },
    });
    expect(() => noop.log('error', 'e', { a: 1 })).not.toThrow();
  });

  it('in-memory secrets are async get/has only', async () => {
    const secrets = new InMemorySecrets({ 'api.key': 'value' });
    expect(await secrets.get('api.key')).toBe('value');
    expect(await secrets.get('missing')).toBeNull();
    expect(await secrets.has('api.key')).toBe(true);
    expect(await secrets.has('missing')).toBe(false);
  });
});

describe('HostCredentialSecrets', () => {
  it('resolves mapped DSH credential refs per call without logging/caching or env shadowing', async () => {
    let current: unknown = '  key-one  ';
    const requested: string[] = [];
    const secrets = new HostCredentialSecrets(
      {
        async resolve(ref) {
          requested.push(ref);
          if (ref === 'DSH_AUTO_LOCAL_AI_API_KEY') return { value: current };
          return undefined;
        },
      },
      { DSH_AUTO_LOCAL_AI_API_KEY: 'env-must-not-win', LOCAL_AI_API_KEY: 'second-env' },
    );
    expect(await secrets.get('local_ai.api_key')).toBe('key-one');
    expect(await secrets.has('local_ai.api_key')).toBe(true);
    current = 'key-two';
    expect(await secrets.get('local_ai.api_key')).toBe('key-two');
    // Whitespace-only / non-string credential values are absent.
    current = '   ';
    expect(await secrets.get('local_ai.api_key')).toBeNull();
    current = 42;
    expect(await secrets.get('local_ai.api_key')).toBeNull();
    // Only the mapped ref is ever resolved; arbitrary secret names are not forwarded.
    expect(await secrets.get('arbitrary.ref')).toBeNull();
    expect(await secrets.has('arbitrary.ref')).toBe(false);
    expect(requested.every((ref) => ref === 'DSH_AUTO_LOCAL_AI_API_KEY' || ref === 'LOCAL_AI_API_KEY')).toBe(
      true,
    );
    expect(requested).toContain('DSH_AUTO_LOCAL_AI_API_KEY');
    // Only mapped credential refs are queried; env is never consulted while a service is mounted.
    expect(requested).not.toContain('arbitrary.ref');
    expect(requested).not.toContain('env-must-not-win');
  });

  it('uses launch-environment fallback only when no credentials service is mounted', async () => {
    const env = { DSH_AUTO_LOCAL_AI_API_KEY: '  ', LOCAL_AI_API_KEY: '  local-fallback  ' };
    const fromEnv = new HostCredentialSecrets(null, env);
    expect(await fromEnv.get('local_ai.api_key')).toBe('local-fallback');
    expect(await fromEnv.has('local_ai.api_key')).toBe(true);
    expect(await fromEnv.get('unknown')).toBeNull();
    const firstWins = new HostCredentialSecrets(null, {
      DSH_AUTO_LOCAL_AI_API_KEY: 'first',
      LOCAL_AI_API_KEY: 'second',
    });
    expect(await firstWins.get('local_ai.api_key')).toBe('first');
    expect(await new HostCredentialSecrets(null, {}).has('local_ai.api_key')).toBe(false);
    // A failing credentials provider propagates; it is not silently treated as empty.
    const failing = new HostCredentialSecrets(
      {
        async resolve() {
          throw new Error('credential store unavailable');
        },
      },
      { DSH_AUTO_LOCAL_AI_API_KEY: 'env' },
    );
    await expect(failing.get('local_ai.api_key')).rejects.toThrow('credential store unavailable');
    // The second mapped reference is tried when the first is absent on the service.
    const second = new HostCredentialSecrets(
      {
        async resolve(ref) {
          return ref === 'LOCAL_AI_API_KEY' ? { value: 'second-ref' } : undefined;
        },
      },
      {},
    );
    expect(await second.get('local_ai.api_key')).toBe('second-ref');
  });
});

describe('NodeWorkspacePort', () => {
  it('resolves explicit/workspace evidence roots and refuses unsafe nesting or missing workspace', async () => {
    // 用当前平台的临时目录构造绝对路径，避免 Ubuntu CI 把 Windows 盘符误判为相对路径。
    const base = path.join(tmpdir(), 'dsh-autotest-workspace-port');
    const root = path.join(base, 'work', 'repo');
    const data = path.join(base, 'work', 'data');
    const pluginDir = path.join(base, 'plugins', 'auto');
    const explicit = path.join(base, 'evidence', 'explicit');
    const ws = new NodeWorkspacePort({
      workspace_root: root,
      data_dir: data,
      plugin_dir: pluginDir,
    });
    expect(await ws.getWorkspaceRoot()).toBe(path.resolve(root));
    expect(await ws.getDataDir()).toBe(path.resolve(data));
    expect(await ws.resolveEvidenceRoot(null)).toBe(path.join(root, 'automation-evidence'));
    expect(await ws.resolveEvidenceRoot(explicit)).toBe(path.resolve(explicit));
    for (const bad of [
      'relative/path',
      `${base}${path.sep}a${path.sep}..${path.sep}b`,
      `${path.join(base, 'x')}\0y`,
      path.parse(base).root,
    ]) {
      await expect(ws.resolveEvidenceRoot(bad)).rejects.toMatchObject({
        safe: { code: 'PERMISSION_DENIED', details: { reason: 'evidence_root_unavailable' } },
      });
    }
    const noWorkspace = new NodeWorkspacePort({ workspace_root: null, data_dir: data });
    await expect(noWorkspace.getWorkspaceRoot()).resolves.toBeNull();
    await expect(noWorkspace.resolveEvidenceRoot(null)).rejects.toMatchObject({
      safe: { code: 'PERMISSION_DENIED' },
    });
    const nestedInData = new NodeWorkspacePort({ workspace_root: null, data_dir: data });
    await expect(nestedInData.resolveEvidenceRoot(path.join(data, 'evidence'))).rejects.toMatchObject({
      safe: { code: 'PERMISSION_DENIED' },
    });
    const evidenceParent = path.join(base, 'evidence');
    const nestedOutside = new NodeWorkspacePort({
      workspace_root: null,
      data_dir: path.join(evidenceParent, 'data'),
    });
    await expect(nestedOutside.resolveEvidenceRoot(evidenceParent)).rejects.toMatchObject({
      safe: { code: 'PERMISSION_DENIED' },
    });
    const nestedPlugin = new NodeWorkspacePort({
      workspace_root: null,
      data_dir: data,
      plugin_dir: pluginDir,
    });
    await expect(nestedPlugin.resolveEvidenceRoot(path.join(pluginDir, 'ev'))).rejects.toMatchObject({
      safe: { code: 'PERMISSION_DENIED' },
    });
  });
});

describe('NodeProcessPort', () => {
  it('spawns owned direct argv processes, captures bounded stdio, reports exit and is idempotent on kill', async () => {
    const port = new NodeProcessPort();
    const handle = await port.spawnOwned({
      command: process.execPath,
      args: [
        '-e',
        'process.stdout.write("hello-out"); process.stderr.write("hello-err"); process.exitCode = 3;',
      ],
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(handle.pid).toBeGreaterThan(0);
    expect(handle.owned).toBe(true);
    const collect = await handle.collect!();
    expect(collect.stdout).toBe('hello-out');
    expect(collect.stderr).toBe('hello-err');
    expect(collect.stdout_bytes).toBe(9);
    expect(collect.stderr_bytes).toBe(9);
    expect(collect.truncated).toBe(false);
    const exit = await handle.waitExit(5000);
    expect(exit.exited).toBe(true);
    expect(exit.code).toBe(3);
    expect(handle.stdout).toBeDefined();
    expect(handle.stderr).toBeDefined();
    const limited = await handle.collect!(4);
    expect(limited.stdout).toBe('hell');
    expect(limited.truncated).toBe(true);
    await expect(handle.killTree()).resolves.toBeUndefined();
    // A process already exited: killTree is a no-op and waitExit stays terminal.
    expect((await handle.waitExit(10)).exited).toBe(true);
  });

  it('times out waitExit without killing, then killTree terminates the owned child', async () => {
    const port = new NodeProcessPort();
    const handle = await port.spawnOwned({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const wait = await handle.waitExit(20);
    expect(wait.exited).toBe(false);
    await handle.killTree('SIGKILL');
    const after = await handle.waitExit(5000);
    expect(after.exited).toBe(true);
    await handle.killTree();
  });

  it('httpFetch returns status/headers/body, enforces size cap and propagates timeout abort', async () => {
    const port = new NodeProcessPort();
    const server = http.createServer((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'application/json', 'x-test': 'yes' });
        res.end('{"ok":true}');
      } else if (req.url === '/echo') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          res.writeHead(201, { 'content-type': 'application/octet-stream' });
          res.end(Buffer.concat(chunks));
        });
      } else if (req.url === '/big') {
        res.writeHead(200, { 'content-length': String(20 * 1024 * 1024) });
        res.end();
      } else if (req.url === '/slow') {
        setTimeout(() => {
          res.writeHead(200);
          res.end('late');
        }, 250);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const portNumber = typeof address === 'object' && address ? address.port : 0;
    try {
      const base = `http://127.0.0.1:${portNumber}`;
      const ok = await port.httpFetch({
        url: `${base}/ok`,
        method: 'GET',
        signal: new AbortController().signal,
        timeout_ms: 2000,
      });
      expect(ok.status).toBe(200);
      expect(ok.headers['x-test']).toBe('yes');
      expect(new TextDecoder().decode(ok.body)).toBe('{"ok":true}');
      const post = await port.httpFetch({
        url: `${base}/echo`,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode('{"payload":1}'),
        signal: new AbortController().signal,
        timeout_ms: 2000,
      });
      expect(post.status).toBe(201);
      expect(new TextDecoder().decode(post.body)).toBe('{"payload":1}');
      await expect(
        port.httpFetch({
          url: `${base}/big`,
          method: 'GET',
          signal: new AbortController().signal,
          timeout_ms: 2000,
        }),
      ).rejects.toMatchObject({ safe: { code: 'RESOURCE_LIMIT' } });
      const slow = port.httpFetch({
        url: `${base}/slow`,
        method: 'GET',
        signal: new AbortController().signal,
        timeout_ms: 20,
      });
      await expect(slow).rejects.toBeInstanceOf(Error);
      const preAborted = new AbortController();
      preAborted.abort(new Error('stop'));
      await expect(
        port.httpFetch({ url: `${base}/ok`, method: 'GET', signal: preAborted.signal, timeout_ms: 1000 }),
      ).rejects.toBeInstanceOf(Error);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('createNodeHostPorts', () => {
  it('assembles all production ports', async () => {
    // 端口组装测试改用系统临时目录，确保每个平台都按本机规则解析路径。
    const base = path.join(tmpdir(), 'dsh-autotest-host-ports');
    const workspaceRoot = path.join(base, 'ws');
    const dataDir = path.join(base, 'ws-data');
    const evidenceRoot = path.join(base, 'ev');
    const ports = createNodeHostPorts({
      workspace_root: workspaceRoot,
      data_dir: dataDir,
      evidence_root: evidenceRoot,
      secrets: { a: 'b' },
    });
    expect(ports.clock.wall_now_ms()).toBeGreaterThan(0);
    expect(ports.ids.next('s')).toMatch(/^s-/);
    expect(await ports.workspace.getDataDir()).toBe(path.resolve(dataDir));
    expect(await ports.secrets.get('a')).toBe('b');
    expect(ports.process).toBeInstanceOf(NodeProcessPort);
    expect(typeof ports.logger.log).toBe('function');
  });
});
