import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { apply } from '../../src/index.js';
import type { ExplorerFetchRoute } from '../../src/optional/explorer/http-host.js';

interface RegisteredTool {
  name: string;
  execute: (
    args: unknown,
    exec: { signal: AbortSignal; agent?: { id?: string } },
  ) => Promise<Record<string, unknown>>;
}

describe('DSH Host plugin apply and optional credential bridge', () => {
  let root: string | null = null;
  let server: http.Server | null = null;
  let cleanup: (() => Promise<void> | void) | null = null;

  afterEach(async () => {
    if (cleanup) {
      await cleanup();
      cleanup = null;
    }
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    if (root) {
      await rm(root, { recursive: true, force: true });
      root = null;
    }
  });

  it('passes DSH credentials to LocalAI per request without exposing the secret and cleans up tools/runtime', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'dsh-host-secret-'));
    const canary = 'dsh-host-secret-canary-6d21';
    let capturedAuthorization: string | undefined;
    let capturedPath: string | undefined;
    server = http.createServer((req, res) => {
      capturedAuthorization = req.headers.authorization;
      capturedPath = req.url;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-local-model', loaded: true }] }));
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected TCP address');
    const endpoint = `http://127.0.0.1:${address.port}/v1`;
    const previousDataDir = process.env.DSH_AUTOTEST_DATA_DIR;
    process.env.DSH_AUTOTEST_DATA_DIR = path.join(root, 'data');
    try {
      const tools = new Map<string, RegisteredTool>();
      const resolvedRefs: string[] = [];
      let effectPromise: Promise<unknown> | null = null;
      const ctx = {
        tools: {
          register(tool: unknown) {
            const typed = tool as RegisteredTool;
            tools.set(typed.name, typed);
            return () => tools.delete(typed.name);
          },
        },
        effect(setup: () => unknown) {
          effectPromise = Promise.resolve(setup());
        },
        workingDirectory: { defaultDirectory: root },
        get(name: string) {
          if (name !== 'credentials') return undefined;
          return {
            async resolve(ref: string) {
              resolvedRefs.push(ref);
              return ref === 'DSH_AUTO_LOCAL_AI_API_KEY' ? { value: canary, source: 'stored' } : undefined;
            },
          };
        },
      };
      apply(ctx, {
        features: { local_ai: true },
        local_ai: { endpoint, text_model: 'mock-local-model', idle_unload_ms: 60_000 },
        evidence: { root_dir: path.join(root, 'evidence') },
        safety: { allowed_packages: ['com.example.app'] },
      });
      expect(effectPromise).not.toBeNull();
      const disposer = await effectPromise!;
      cleanup = disposer as () => Promise<void>;
      expect(tools.has('auto_local_ai_status')).toBe(true);
      expect(tools.has('auto_summarize')).toBe(true);
      const status = await tools
        .get('auto_local_ai_status')!
        .execute({}, { signal: new AbortController().signal, agent: { id: 'host-test-agent' } });
      expect(status).toMatchObject({
        enabled: true,
        available: true,
        text_model: 'mock-local-model',
      });
      expect(capturedAuthorization).toBe(`Bearer ${canary}`);
      expect(capturedPath).toBe('/v1/models');
      expect(resolvedRefs.length).toBeGreaterThan(0);
      expect(resolvedRefs.every((ref) => ref === 'DSH_AUTO_LOCAL_AI_API_KEY')).toBe(true);
      // Secret material never appears in projected tool output or health state.
      expect(JSON.stringify(status)).not.toContain(canary);
      const health = await tools
        .get('auto_health')!
        .execute({}, { signal: new AbortController().signal, agent: { id: 'host-test-agent' } });
      expect(JSON.stringify(health)).not.toContain(canary);
      await cleanup();
      cleanup = null;
      expect(tools.size).toBe(0);
    } finally {
      if (previousDataDir === undefined) delete process.env.DSH_AUTOTEST_DATA_DIR;
      else process.env.DSH_AUTOTEST_DATA_DIR = previousDataDir;
    }
  }, 30_000);

  it('mounts Explorer Fetch routes through the optional connection service and disposes them with the plugin', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'dsh-host-explorer-'));
    const previousDataDir = process.env.DSH_AUTOTEST_DATA_DIR;
    process.env.DSH_AUTOTEST_DATA_DIR = path.join(root, 'data');
    try {
      const tools = new Map<string, RegisteredTool>();
      const routes = new Map<string, ExplorerFetchRoute>();
      const effects: Array<Promise<unknown>> = [];
      const ctx: Record<string, unknown> = {
        tools: {
          register(tool: unknown) {
            const typed = tool as RegisteredTool;
            tools.set(typed.name, typed);
            return () => tools.delete(typed.name);
          },
        },
        effect(setup: () => unknown) {
          effects.push(Promise.resolve().then(() => setup()));
        },
        inject(_services: string[], callback: (scope: unknown) => void) {
          callback(ctx);
        },
        workingDirectory: { defaultDirectory: root },
        get(name: string) {
          if (name !== 'connection') return undefined;
          return {
            fetch: {
              register(route: ExplorerFetchRoute) {
                routes.set(route.path, route);
                return () => {
                  routes.delete(route.path);
                };
              },
            },
          };
        },
      };
      apply(ctx as never, {
        features: { target_explorer_ui: true },
        evidence: { root_dir: path.join(root, 'evidence') },
        safety: { allowed_packages: ['com.example.app'] },
        session: { preview_ttl_ms: 5000, idle_timeout_ms: 10_000 },
      });
      // The runtime setup effect resolves first, then the optional connection
      // injection registers the Host's exact Fetch routes.
      const deadline = Date.now() + 15_000;
      while (routes.size < 43 && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
      expect(routes.size).toBe(53);
      expect(routes.has('/api/automation/explorer/connect')).toBe(true);
      expect(routes.has('/api/automation/explorer/artifact')).toBe(true);
      expect(routes.has('/api/automation/explorer/preview/stream')).toBe(true);
      expect(routes.has('/api/automation/explorer/memory/list')).toBe(true);
      expect(routes.has('/api/automation/explorer/case-library/save')).toBe(true);
      expect(routes.has('/api/automation/explorer/terminal/exec')).toBe(true);
      expect(routes.has('/api/automation/explorer/device/connect')).toBe(true);
      expect(routes.has('/api/automation/explorer/browser/debug/navigate')).toBe(true);
      expect(routes.has('/api/automation/explorer/device/performance')).toBe(true);
      expect(routes.has('/api/automation/explorer/settings/model')).toBe(true);
      expect(routes.has('/api/automation/explorer/tasks/list')).toBe(true);
      expect(routes.has('/api/automation/explorer/schedules/save')).toBe(true);
      expect(routes.has('/api/automation/explorer/evidence/artifact')).toBe(true);
      const health = await tools
        .get('auto_health')!
        .execute({}, { signal: new AbortController().signal, agent: { id: 'host-test-agent' } });
      const plugin = health.plugin as {
        optional: { explorer: { enabled: boolean; available: boolean } };
      };
      expect(plugin.optional.explorer).toEqual({ enabled: true, available: true });

      const disposers = (await Promise.all(effects)).filter(
        (value): value is () => Promise<void> => typeof value === 'function',
      );
      expect(disposers.length).toBeGreaterThanOrEqual(2);
      for (const dispose of disposers.reverse()) await dispose();
      expect(routes.size).toBe(0);
      expect(tools.size).toBe(0);
    } finally {
      if (previousDataDir === undefined) delete process.env.DSH_AUTOTEST_DATA_DIR;
      else process.env.DSH_AUTOTEST_DATA_DIR = previousDataDir;
    }
  }, 30_000);

  it('mounts the shared-engine MCP endpoint through mcpManager and unregisters on plugin dispose', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'dsh-host-mcp-'));
    const previousDataDir = process.env.DSH_AUTOTEST_DATA_DIR;
    process.env.DSH_AUTOTEST_DATA_DIR = path.join(root, 'data');
    try {
      const tools = new Map<string, RegisteredTool>();
      const effects: Array<Promise<unknown>> = [];
      const registrations = new Map<string, Record<string, unknown>>();
      const manager = {
        register(name: string, entry: Record<string, unknown>) {
          registrations.set(name, entry);
          return () => {
            registrations.delete(name);
          };
        },
      };
      const ctx: Record<string, unknown> = {
        tools: {
          register(tool: unknown) {
            const typed = tool as RegisteredTool;
            tools.set(typed.name, typed);
            return () => tools.delete(typed.name);
          },
        },
        effect(setup: () => unknown) {
          effects.push(Promise.resolve().then(() => setup()));
        },
        inject(services: string[], callback: (scope: unknown) => void) {
          if (services.includes('mcpManager')) callback(ctx);
        },
        workingDirectory: { defaultDirectory: root },
        get(name: string) {
          return name === 'mcpManager' ? manager : undefined;
        },
      };
      apply(ctx as never, {
        features: { mcp_bridge: true },
        evidence: { root_dir: path.join(root, 'evidence') },
        safety: { allowed_packages: ['com.example.app'] },
      });
      const deadline = Date.now() + 15_000;
      while (registrations.size === 0 && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
      const entry = registrations.get('dsh_autotest');
      expect(entry).toBeDefined();
      expect(entry).toMatchObject({
        transport: 'streamable-http',
        toolLoading: 'on-demand',
        toolCallTimeoutMs: 600_000,
      });
      expect(String(entry?.url)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      expect(entry?.headers).toMatchObject({
        Authorization: expect.stringMatching(/^Bearer [A-Za-z0-9_-]{20,}$/),
      });
      const health = await tools
        .get('auto_health')!
        .execute({}, { signal: new AbortController().signal, agent: { id: 'host-test-agent' } });
      const plugin = health.plugin as {
        optional: { mcp_mount: { enabled: boolean; available: boolean } };
      };
      expect(plugin.optional.mcp_mount).toEqual({ enabled: true, available: true });

      const disposers = (await Promise.all(effects)).filter(
        (value): value is () => Promise<void> => typeof value === 'function',
      );
      for (const dispose of disposers.reverse()) await dispose();
      expect(registrations.size).toBe(0);
      expect(tools.size).toBe(0);
    } finally {
      if (previousDataDir === undefined) delete process.env.DSH_AUTOTEST_DATA_DIR;
      else process.env.DSH_AUTOTEST_DATA_DIR = previousDataDir;
    }
  }, 30_000);

  it('does not mount the Host MCP endpoint when features.mcp_bridge is not enabled', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'dsh-host-mcp-off-'));
    const previousDataDir = process.env.DSH_AUTOTEST_DATA_DIR;
    process.env.DSH_AUTOTEST_DATA_DIR = path.join(root, 'data');
    try {
      const effects: Array<Promise<unknown>> = [];
      const registrations = new Map<string, Record<string, unknown>>();
      let injectedMcp = false;
      const manager = {
        register(name: string, entry: Record<string, unknown>) {
          registrations.set(name, entry);
          return () => registrations.delete(name);
        },
      };
      const ctx: Record<string, unknown> = {
        tools: { register: () => () => undefined },
        effect(setup: () => unknown) {
          effects.push(Promise.resolve().then(() => setup()));
        },
        inject(services: string[], callback: (scope: unknown) => void) {
          if (services.includes('mcpManager')) {
            injectedMcp = true;
            callback(ctx);
          }
        },
        workingDirectory: { defaultDirectory: root },
        get(name: string) {
          return name === 'mcpManager' ? manager : undefined;
        },
      };
      apply(ctx as never, {
        evidence: { root_dir: path.join(root, 'evidence') },
        safety: { allowed_packages: ['com.example.app'] },
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
      // 未显式开启 features.mcp_bridge：不注入 mcpManager、不注册端点、不监听端口。
      expect(injectedMcp).toBe(false);
      expect(registrations.size).toBe(0);
      const disposers = (await Promise.all(effects)).filter(
        (value): value is () => Promise<void> => typeof value === 'function',
      );
      for (const dispose of disposers.reverse()) await dispose();
      expect(registrations.size).toBe(0);
    } finally {
      if (previousDataDir === undefined) delete process.env.DSH_AUTOTEST_DATA_DIR;
      else process.env.DSH_AUTOTEST_DATA_DIR = previousDataDir;
    }
  }, 30_000);
});
