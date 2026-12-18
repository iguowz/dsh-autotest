import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/validate-config.js';
import { createLocalRuntime, resolveDefaultDataDir } from '../../src/startup/local-runtime.js';
import {
  FakeAdapter,
  FakeClock,
  FakeIds,
  FakeLogger,
  FakeWorkspace,
  createHostPorts,
  fakeDependencyOptions,
} from '../support/fakes.js';
import type { LocalAIPort } from '../../src/ports/local-ai.js';
import type { LocalAIProviderStatus } from '../../src/contracts/types.js';

class DisposableLocalAI implements LocalAIPort {
  disposed = 0;
  async getStatus(): Promise<LocalAIProviderStatus> {
    return {
      available: true,
      provider: 'openai_compatible',
      endpoint_label: 'http://127.0.0.1:11434',
      text_model: 'x',
      degraded: false,
    };
  }
  async summarize(): Promise<never> {
    throw new Error('not called');
  }
  async unload(): Promise<void> {}
  async dispose(): Promise<void> {
    this.disposed += 1;
  }
}

describe('local runtime composition root', () => {
  let root: string | null = null;
  afterEach(async () => {
    if (root) {
      await rm(root, { recursive: true, force: true });
      root = null;
    }
  });

  it('resolves data directories by explicit environment precedence', () => {
    expect(resolveDefaultDataDir({ DSH_AUTOTEST_DATA_DIR: 'C:\\explicit\\data' })).toBe(
      path.resolve('C:\\explicit\\data'),
    );
    expect(resolveDefaultDataDir({ DSH_PROFILE_DIR: 'C:\\profile' })).toBe(
      path.join(path.resolve('C:\\profile'), 'data', 'dsh-autotest'),
    );
    expect(resolveDefaultDataDir({ DSH_HOME: 'C:\\dsh-home', DSH_PROFILE_DIR: '' })).toBe(
      path.join(path.resolve('C:\\dsh-home'), 'data', 'dsh-autotest'),
    );
    expect(resolveDefaultDataDir({})).toBe(
      path.join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.dsh', 'data', 'dsh-autotest'),
    );
  });

  it('starts with injected adapters, exposes discovery and disposes cleanly', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'dsh-auto-runtime-'));
    const dataDir = path.join(root, 'data');
    const evidenceDir = path.join(root, 'evidence');
    const clock = new FakeClock();
    const ids = new FakeIds();
    const logger = new FakeLogger();
    const host = createHostPorts({
      clock,
      workspace: new FakeWorkspace(null, dataDir, evidenceDir),
      logger,
      ids,
    });
    const adapter = new FakeAdapter();
    const config = validateConfig({
      evidence: { root_dir: evidenceDir },
      safety: { allowed_packages: ['com.example.app'] },
    });
    const runtime = await createLocalRuntime(config, {
      workspace_root: null,
      data_dir: dataDir,
      host,
      logger,
      adapters: [adapter],
      dependencyOptions: fakeDependencyOptions,
    });
    try {
      expect(runtime.engine.state).toBe('running');
      expect(runtime.data_dir).toBe(path.resolve(dataDir));
      expect(runtime.host).toBe(host);
      expect(runtime.engine.localAI).toBeNull();
      const targets = await runtime.engine.discovery.listTargets({}, 'p', new AbortController().signal);
      expect(targets.total).toBe(1);
      expect(targets.targets[0]!.kind).toBe('android');
    } finally {
      await runtime.close();
      await runtime.close();
    }
    expect(runtime.engine.state).toBe('disposed');
    expect(adapter.disposed).toBe(true);
  });

  it('constructs LocalAI service when enabled with injected port and disposes both layers', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'dsh-auto-runtime-lai-'));
    const dataDir = path.join(root, 'data');
    const evidenceDir = path.join(root, 'evidence');
    const clock = new FakeClock();
    const ids = new FakeIds();
    const logger = new FakeLogger();
    const host = createHostPorts({
      clock,
      workspace: new FakeWorkspace(null, dataDir, evidenceDir),
      logger,
      ids,
    });
    const adapter = new FakeAdapter();
    const localAI = new DisposableLocalAI();
    const config = validateConfig({
      evidence: { root_dir: evidenceDir },
      features: { local_ai: true },
      safety: { allowed_packages: ['com.example.app'] },
    });
    const runtime = await createLocalRuntime(config, {
      workspace_root: null,
      data_dir: dataDir,
      host,
      logger,
      adapters: [adapter],
      dependencyOptions: fakeDependencyOptions,
      localAI,
    });
    expect(runtime.engine.localAI).not.toBeNull();
    const status = await runtime.engine.localAI!.status('p', new AbortController().signal);
    expect(status.enabled).toBe(true);
    expect(status.available).toBe(true);
    await runtime.close();
    expect(localAI.disposed).toBe(1);
  });

  it('fails closed when state store initialization is impossible', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'dsh-auto-runtime-fail-'));
    const badDataDir = path.join(root, 'data');
    // A regular file where a directory is required makes every data path unusable.
    const { writeFile } = await import('node:fs/promises');
    await writeFile(badDataDir, 'not-a-directory');
    const clock = new FakeClock();
    const ids = new FakeIds();
    const logger = new FakeLogger();
    const host = createHostPorts({
      clock,
      workspace: new FakeWorkspace(null, badDataDir, path.join(root, 'ev')),
      logger,
      ids,
    });
    const config = validateConfig({
      evidence: { root_dir: path.join(root, 'ev') },
      safety: { allowed_packages: ['com.example.app'] },
    });
    await expect(
      createLocalRuntime(config, {
        workspace_root: null,
        data_dir: badDataDir,
        host,
        logger,
        adapters: [new FakeAdapter()],
        dependencyOptions: fakeDependencyOptions,
      }),
    ).rejects.toMatchObject({
      safe: { code: 'INTERNAL_ERROR', details: { reason: 'state_store_unavailable' } },
    });
  });

  it('marks mcp_bridge available only when the transport hosting it is active', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'dsh-auto-runtime-mcp-'));
    const dataDir = path.join(root, 'data');
    const evidenceDir = path.join(root, 'evidence');
    const clock = new FakeClock();
    const ids = new FakeIds();
    const logger = new FakeLogger();
    const host = createHostPorts({
      clock,
      workspace: new FakeWorkspace(null, dataDir, evidenceDir),
      logger,
      ids,
    });
    const config = validateConfig({
      evidence: { root_dir: evidenceDir },
      features: { mcp_bridge: true },
      safety: { allowed_packages: ['com.example.app'] },
    });
    const runtime = await createLocalRuntime(config, {
      workspace_root: null,
      data_dir: dataDir,
      host,
      logger,
      adapters: [new FakeAdapter()],
      dependencyOptions: fakeDependencyOptions,
      mcp_bridge_hosted: true,
    });
    try {
      expect(runtime.engine.core.optionalHealth.mcp_bridge).toEqual({ enabled: true, available: true });
      expect(runtime.engine.core.pluginReasons.has('OPTIONAL_DEGRADED')).toBe(false);
    } finally {
      await runtime.close();
    }
  });

  it('reads the LocalAI API key from launch env in the default CLI host without persisting or logging it', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'dsh-auto-runtime-secret-'));
    const dataDir = path.join(root, 'data');
    const evidenceDir = path.join(root, 'evidence');
    const canary = 'env-local-ai-canary-9f3b';
    const config = validateConfig({
      evidence: { root_dir: evidenceDir },
      features: { local_ai: true },
      local_ai: { endpoint: 'http://127.0.0.1:8888/v1', text_model: 'Qwythos-9B-GGUF' },
      safety: { allowed_packages: ['com.example.app'] },
    });
    const runtime = await createLocalRuntime(config, {
      workspace_root: null,
      data_dir: dataDir,
      env: { DSH_AUTO_LOCAL_AI_API_KEY: canary },
      adapters: [new FakeAdapter()],
      dependencyOptions: fakeDependencyOptions,
    });
    try {
      expect(await runtime.host.secrets.get('local_ai.api_key')).toBe(canary);
      expect(await runtime.host.secrets.has('local_ai.api_key')).toBe(true);
      const snapshots = (
        runtime.host.logger as unknown as { snapshotEntries?: () => unknown }
      ).snapshotEntries?.();
      expect(JSON.stringify(snapshots ?? [])).not.toContain(canary);
      expect(JSON.stringify(runtime.engine.core.optionalHealth)).not.toContain(canary);
    } finally {
      await runtime.close();
    }
  });

  it('auto-enables LocalAI from DSH configured local models without duplicating endpoint or credentials', async () => {
    root = await mkdtemp(path.join(tmpdir(), 'dsh-auto-runtime-dsh-model-'));
    const dataDir = path.join(root, 'data');
    const evidenceDir = path.join(root, 'evidence');
    const config = validateConfig({
      evidence: { root_dir: evidenceDir },
      safety: { allowed_packages: ['com.example.app'] },
    });
    expect(config.features.local_ai).toBe(false);
    const runtime = await createLocalRuntime(config, {
      workspace_root: null,
      data_dir: dataDir,
      adapters: [new FakeAdapter()],
      dependencyOptions: fakeDependencyOptions,
      dshLlm: {
        listProviders: () => [{ id: 'unsloth', name: 'Unsloth' }],
        listModels: async () => [{ id: 'local-text-model', name: 'Local text', inputModalities: ['text'] }],
        stream: async function* () {
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      },
      dshSettings: {
        describe: () => [
          { ns: 'llm-pi-ai', value: { providers: { unsloth: { baseURL: 'http://127.0.0.1:8888/v1' } } } },
        ],
      },
    });
    try {
      expect(runtime.engine.config.features.local_ai).toBe(true);
      expect(runtime.engine.config.local_ai.timeout_ms).toBe(120_000);
      expect(runtime.engine.config.local_ai.max_output_tokens).toBe(2_048);
      expect(runtime.engine.localAI).not.toBeNull();
      const status = await runtime.engine.localAI!.status('p', new AbortController().signal);
      expect(status).toMatchObject({ enabled: true, available: true });
      expect(JSON.stringify(status)).toContain('dsh-llm:unsloth');
      expect(JSON.stringify(status)).toContain('local-text-model');
    } finally {
      await runtime.close();
    }
  });
});
