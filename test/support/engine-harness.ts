import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateConfig } from '../../src/config/validate-config.js';
import { createEngine, type Engine } from '../../src/core/engine.js';
import { SqliteStateStore } from '../../src/infrastructure/storage/sqlite-state-store.js';
import { FsArtifactStore } from '../../src/infrastructure/artifacts/fs-artifact-store.js';
import type { LocalAIPort } from '../../src/ports/local-ai.js';
import type { DependencyServiceOptions } from '../../src/core/dependency-service.js';
import type { DshLocalModelCatalog } from '../../src/optional/local-ai/dsh-model-catalog.js';
import {
  FakeAdapter,
  FakeClock,
  FakeIds,
  FakeLogger,
  FakeWorkspace,
  createHostPorts,
  fakeDependencyOptions,
  type FakeAdapterOptions,
} from './fakes.js';
import { validateConfig as validate } from '../../src/config/validate-config.js';

// 小批量 settle 常被用作“推进 FakeClock 前的一拍”。在覆盖率并行、CI 机器较慢时，
// 仅 setImmediate 不足以让真实文件写入/SQLite 回调完成，假时钟会提前越过超时或 TTL；
// 因此只对这种小批量轮询补一个真实 poll 阶段等待，默认的大批量微任务冲刷保持原速。
const SMALL_POLL_REAL_IO_MS = 12;
export async function settle(rounds = 100): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  if (rounds <= 10) {
    await new Promise<void>((resolve) => setTimeout(resolve, SMALL_POLL_REAL_IO_MS));
  }
}

export async function waitUntil(
  predicate: () => boolean,
  clock?: FakeClock,
  stepMs = 100,
  maxSteps = 40,
): Promise<void> {
  for (let i = 0; i < maxSteps; i += 1) {
    // Yield the real poll phase as well: captures perform real artifact writes
    // between fake-clock ticks, so a tight setImmediate loop can starve them.
    await settle(8);
    await new Promise<void>((resolve) => setTimeout(resolve, SMALL_POLL_REAL_IO_MS));
    if (predicate()) return;
    if (clock) {
      clock.advance(stepMs);
      await settle(8);
    }
  }
  if (!predicate()) throw new Error('waitUntil condition was not reached');
}

export interface Harness {
  engine: Engine;
  clock: FakeClock;
  ids: FakeIds;
  logger: FakeLogger;
  workspace: FakeWorkspace;
  host: ReturnType<typeof createHostPorts>;
  config: ReturnType<typeof validateConfig>;
  adapter: FakeAdapter;
  stateStore: SqliteStateStore;
  artifacts: FsArtifactStore;
  dataDir: string;
  evidenceDir: string;
  tempRoot: string;
  close: () => Promise<void>;
}

export async function createTestHarness(
  options: {
    adapter?: FakeAdapterOptions;
    config?: Record<string, unknown>;
    localAI?: LocalAIPort;
    modelCatalog?: DshLocalModelCatalog;
    adapterInstance?: FakeAdapter;
    dependencyOptions?: DependencyServiceOptions;
  } = {},
): Promise<Harness> {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'dsh-auto-harness-'));
  const dataDir = path.join(tempRoot, 'data');
  const evidenceDir = path.join(tempRoot, 'evidence');
  const clock = new FakeClock();
  const ids = new FakeIds();
  const logger = new FakeLogger();
  const workspace = new FakeWorkspace(null, dataDir, evidenceDir);
  const host = createHostPorts({ clock, workspace, logger, ids });
  const extra = options.config ?? {};
  const extraEvidence = (extra.evidence as Record<string, unknown> | undefined) ?? {};
  const extraFrame = (extra.frame as Record<string, unknown> | undefined) ?? {};
  const extraSafety = (extra.safety as Record<string, unknown> | undefined) ?? {};
  const config = validateConfig({
    ...extra,
    evidence: { root_dir: evidenceDir, ...extraEvidence },
    frame: { static_quiet_ms: 50, static_poll_interval_ms: 100, dynamic_interval_ms: 100, ...extraFrame },
    safety: {
      allowed_packages: ['com.example.app'],
      allowed_origins: ['https://example.com'],
      allow_system_keys: true,
      ...extraSafety,
    },
  });
  const adapter = options.adapterInstance ?? new FakeAdapter(options.adapter);
  const stateStore = new SqliteStateStore({ data_dir: dataDir, clock, logger });
  const artifacts = new FsArtifactStore({ clock, logger, data_dir: dataDir });
  const engine = createEngine(config, {
    clock,
    ids,
    logger,
    host,
    adapters: [adapter],
    stateStore,
    artifacts,
    dependencyOptions: options.dependencyOptions ?? fakeDependencyOptions,
    ...(options.localAI ? { localAI: options.localAI } : {}),
    ...(options.modelCatalog ? { modelCatalog: options.modelCatalog } : {}),
  });
  await engine.start();
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await engine.dispose();
    await rm(tempRoot, { recursive: true, force: true });
  };
  return {
    engine,
    clock,
    ids,
    logger,
    workspace,
    host,
    config,
    adapter,
    stateStore,
    artifacts,
    dataDir,
    evidenceDir,
    tempRoot,
    close,
  };
}

export { validate };
