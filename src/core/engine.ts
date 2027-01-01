import { AutomationError, toAutomationError } from '../contracts/errors.js';
import type { ResolvedConfig } from '../contracts/config.js';
import type { Locator, MetricsScope } from '../contracts/types.js';
import type { Clock, HostPorts, IdPort, LoggerPort } from '../ports/core.js';
import type { StateStorePort } from '../ports/state-store.js';
import type { ArtifactPort } from '../ports/artifact.js';
import type { LocalAIPort } from '../ports/local-ai.js';
import type { AdapterPort } from '../contracts/raw.js';
import { RuntimeCore } from './runtime-core.js';
import { runtimeSafetyFor } from './runtime-safety.js';
import { ObservationService } from './observation-service.js';
import { ActionService } from './action-service.js';
import { ElementMemoryService } from './element-memory.js';
import { ObservabilityService } from './observability-service.js';
import { CaseService } from './case-service.js';
import { AuthorizationService } from './authorization-service.js';
import { PLUGIN_VERSION } from '../contracts/constants.js';
import { LocalAIService } from '../optional/local-ai/service.js';
import { DependencyService, type DependencyServiceOptions } from './dependency-service.js';
import { applyEndpointSettings, readEndpointSettings } from './endpoint-settings.js';
import { applyHumanizeSettings, readHumanizeSettings } from './humanize-settings.js';
import { ExplorerService } from '../optional/explorer/explorer-service.js';
import type { DshLocalModelCatalog } from '../optional/local-ai/dsh-model-catalog.js';

export interface RuntimeDeps {
  clock: Clock;
  ids: IdPort;
  logger: LoggerPort;
  host: HostPorts;
  adapters: AdapterPort[];
  stateStore: StateStorePort;
  artifacts: ArtifactPort;
  localAI?: LocalAIPort;
  /** DSH 已配置的本地模型目录（仅宿主插件提供时存在）。 */
  modelCatalog?: DshLocalModelCatalog;
  /** True only when the MCP stdio transport is actually hosting the bridge. */
  mcp_bridge_hosted?: boolean;
  /** 嵌入/测试组合可注入依赖探针；默认由 DependencyService 读取宿主机环境。 */
  dependencyOptions?: DependencyServiceOptions;
}

export interface AssertionRequest {
  target_id: string;
  assertions: import('../contracts/types.js').Assertion[];
  frame_path?: string[];
  continue_on_failure?: boolean;
  timeout_ms?: number;
}

export interface ActRequestLike {
  target_id: string;
  lease_id: string;
  cmd_id: string;
  action: import('../contracts/types.js').ActionName;
  by?: Locator;
  memory_key?: string;
  frame_path?: string[];
  within?: string;
  params?: Record<string, unknown>;
  wait?: { stable?: boolean; quiet_ms?: number; timeout_ms?: number };
  timeout_ms?: number;
}

/**
 * Public composition-root interface. Every transport (DSH tools, CLI, Explorer,
 * MCP) uses these same application services and therefore the same Engine,
 * ActionExecutor, LeaseManager, SafetyPolicy and evidence path.
 */
export class Engine {
  readonly config: ResolvedConfig;
  readonly deps: RuntimeDeps;
  readonly core: RuntimeCore;
  readonly observation: ObservationService;
  readonly interaction: ActionService;
  readonly memory: ElementMemoryService;
  readonly observability: ObservabilityService;
  readonly cases: CaseService;
  readonly dependencies: DependencyService;
  readonly authorization: AuthorizationService;
  private _state: 'created' | 'starting' | 'running' | 'disposing' | 'disposed' = 'created';
  private startPromise: Promise<void> | null = null;
  private disposePromise: Promise<void> | null = null;
  private startedOnce = false;

  readonly discovery = {
    listTargets: (
      req: {
        platform?: import('../contracts/types.js').TargetKind;
        transport?: import('../contracts/types.js').Transport;
        include_preview?: boolean;
        limit?: number;
        timeout_ms?: number;
      },
      principal_id: string,
      signal?: AbortSignal,
    ) => this.core.listTargets(req, principal_id, signal),
  };

  readonly sessions = {
    attach: (
      principal_id: string,
      req: {
        target_id?: string;
        selector?: import('../contracts/types.js').TargetSelector;
        timeout_ms?: number;
      },
      signal?: AbortSignal,
    ) => this.core.attach(principal_id, req, signal),
    detach: (principal_id: string, req: { target_id: string; timeout_ms?: number }, signal?: AbortSignal) =>
      this.core.detach(principal_id, req, signal),
  };

  readonly leases = {
    lease: (
      principal_id: string,
      req: {
        action: 'acquire' | 'renew' | 'release' | 'inspect';
        target_id: string;
        lease_id?: string;
        mode?: 'exclusive' | 'shared';
        ttl_ms?: number;
        wait_inflight_ms?: number;
        timeout_ms?: number;
      },
      signal?: AbortSignal,
    ) => this.core.lease(principal_id, req, signal),
  };

  readonly assertions = {
    assert: (principal_id: string, req: AssertionRequest, signal: AbortSignal) =>
      this.observation.assertBatch(principal_id, req, signal),
  };

  readonly evidence = {
    getEvidence: (principal_id: string, req: { case_id: string; limit?: number }, signal?: AbortSignal) =>
      this.cases.getEvidence(principal_id, req, signal),
  };

  readonly localAI: {
    status: (principal_id: string, signal?: AbortSignal) => Promise<Record<string, unknown>>;
    summarize: (
      principal_id: string,
      req: { target_id: string; max_tokens?: number },
      signal?: AbortSignal,
    ) => Promise<Record<string, unknown>>;
  } | null = null;
  private readonly localAIService: LocalAIService | null = null;
  readonly explorer: ExplorerService | null = null;

  constructor(config: ResolvedConfig, deps: RuntimeDeps) {
    this.config = config;
    this.deps = deps;
    this.core = new RuntimeCore({
      config,
      clock: deps.clock,
      ids: deps.ids,
      logger: deps.logger,
      host: deps.host,
      adapters: deps.adapters,
      stateStore: deps.stateStore,
      artifacts: deps.artifacts,
      ...(deps.localAI ? { localAI: deps.localAI } : {}),
    });
    this.dependencies = new DependencyService(config, deps.stateStore, deps.clock, deps.dependencyOptions);
    this.core.dependencyGuard = (kind, transport) => this.dependencies.ensure(kind, transport);
    this.authorization = new AuthorizationService(this.core, this.dependencies);
    this.memory = new ElementMemoryService(this.core);
    this.observation = new ObservationService(this.core, this.memory);
    this.interaction = new ActionService(this.core, this.memory);
    this.observability = new ObservabilityService(this.core);
    this.cases = new CaseService(this.core, this.observation, this.interaction, this.observability);
    if (config.features.local_ai) {
      this.localAIService = new LocalAIService(this.core, deps.localAI);
      this.localAI = {
        status: (principal_id, signal) => this.localAIService!.status(principal_id, signal),
        summarize: (principal_id, req, signal) => this.localAIService!.summarize(principal_id, req, signal),
      };
    }
    if (config.features.target_explorer_ui) {
      this.explorer = new ExplorerService(
        this.core,
        this.observation,
        this.interaction,
        this.cases,
        deps.artifacts,
        deps.modelCatalog ?? null,
        // AutoTest 设备性能接口只读复用引擎的观测服务（MetricsRing 快照）。
        this.observability,
      );
    }
    // Preview resolution is a thin cross-service callback; discovery never
    // creates holders directly when include_preview is false.
    this.core.previewResolver = async (target, principal, signal, timeout_ms) => {
      try {
        const result = await this.observation.preview(
          principal,
          {
            target_id: target.target_id,
            mode: 'thumb',
            timeout_ms: Math.max(100, Math.min(10_000, Math.round(timeout_ms))),
          },
          signal,
        );
        const image = result.image as { uri?: string } | undefined;
        if (!image?.uri) return null;
        const age = typeof result.frame_age_ms === 'number' ? result.frame_age_ms : 0;
        return {
          artifact: image.uri,
          captured_at_ms: deps.clock.wall_now_ms() - age,
          stale: result.stale === true,
        };
      } catch {
        return null;
      }
    };
    if (config.features.target_explorer_ui) {
      // The optional Host/Client wiring is attached by the DSH plugin after a
      // Host fetch registry is found. Until then report the feature as
      // unavailable (degraded health only) and keep core tools untouched.
      this.core.optionalHealth.explorer = {
        enabled: true,
        available: false,
        reason: 'feature_unavailable',
        detail: 'explorer_host_ui_unverified',
      };
    } else {
      this.core.optionalHealth.explorer = { enabled: false };
    }
    if (config.features.mcp_bridge) {
      if (deps.mcp_bridge_hosted === true) {
        this.core.optionalHealth.mcp_bridge = { enabled: true, available: true };
      } else {
        this.core.optionalHealth.mcp_bridge = {
          enabled: true,
          available: false,
          reason: 'feature_unavailable',
          detail: 'mcp_bridge_not_hosted',
        };
        this.core.pluginReasons.add('OPTIONAL_DEGRADED');
        this.core.logger.log('warn', 'optional.feature_unavailable', {
          feature: 'mcp_bridge',
          reason: 'mcp_bridge_not_hosted',
        });
      }
    } else {
      this.core.optionalHealth.mcp_bridge = { enabled: false };
    }
    if (config.features.local_ai) {
      this.core.optionalHealth.local_ai = {
        enabled: true,
        available: false,
        degraded: true,
      };
    } else {
      this.core.optionalHealth.local_ai = { enabled: false, available: false, degraded: false };
    }
  }

  /**
   * Called by the DSH Host transport once Explorer's authenticated Fetch routes
   * and the Client entry are actually mounted (or when they are torn down).
   * Health is derived from this state rather than a construction-time guess.
   */
  setExplorerAvailability(available: boolean, detail?: string): void {
    if (!this.config.features.target_explorer_ui) return;
    if (available) {
      this.core.optionalHealth.explorer = { enabled: true, available: true };
      return;
    }
    this.core.optionalHealth.explorer = {
      enabled: true,
      available: false,
      reason: 'feature_unavailable',
      ...(detail !== undefined ? { detail } : {}),
    };
    if (detail !== 'explorer_host_waiting' && detail !== 'explorer_host_disposed') {
      this.core.logger.log('warn', 'optional.feature_unavailable', {
        feature: 'target_explorer_ui',
        reason: detail ?? 'explorer_host_unavailable',
      });
    }
  }

  /**
   * DSH Host 内由 mcp-manager 托管的 MCP 端点状态。仅在 features.mcp_bridge
   * 显式开启时同步更新 mcp_bridge 健康信息，避免“可用却报告未托管”的矛盾。
   */
  setMcpMountAvailability(available: boolean, detail?: string): void {
    if (!this.config.features.mcp_bridge) {
      this.core.optionalHealth.mcp_mount = { enabled: false };
      this.core.optionalHealth.mcp_bridge = { enabled: false };
      return;
    }
    this.core.optionalHealth.mcp_mount = available
      ? { enabled: true, available: true }
      : {
          enabled: true,
          available: false,
          ...(detail !== undefined ? { detail } : {}),
        };
    if (available) {
      this.core.optionalHealth.mcp_bridge = { enabled: true, available: true };
      this.core.pluginReasons.delete('OPTIONAL_DEGRADED');
    } else {
      this.core.optionalHealth.mcp_bridge = {
        enabled: true,
        available: false,
        reason: 'feature_unavailable',
        ...(detail !== undefined ? { detail } : {}),
      };
      this.core.pluginReasons.add('OPTIONAL_DEGRADED');
    }
  }

  get state(): 'created' | 'starting' | 'running' | 'disposing' | 'disposed' {
    return this._state;
  }

  start(): Promise<void> {
    if (this._state === 'running') return Promise.resolve();
    if (this._state === 'starting' && this.startPromise) return this.startPromise;
    if (this._state === 'disposing' || this._state === 'disposed') {
      return Promise.reject(
        new AutomationError('ADAPTER_UNAVAILABLE', '引擎已关闭，不能重新启动', {
          retryable: false,
          details: { reason: 'disposed' },
        }),
      );
    }
    this._state = 'starting';
    this.startPromise = this.doStart();
    return this.startPromise;
  }

  private async doStart(): Promise<void> {
    const { clock, host, logger } = this.deps;
    const wallNow = clock.wall_now_ms();
    let dataDir: string;
    try {
      dataDir = await host.workspace.getDataDir();
    } catch (error) {
      this._state = 'disposed';
      throw new AutomationError('INTERNAL_ERROR', '无法解析插件数据目录，拒绝激活', {
        retryable: false,
        details: { reason: 'state_store_unavailable' },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
    let stateStoreInitialized = false;
    let artifactsInitialized = false;
    try {
      try {
        await this.deps.stateStore.init({ data_dir: dataDir, now_ms: wallNow, now_wall_ms: wallNow });
        stateStoreInitialized = true;
      } catch (error) {
        const auto = toAutomationError(error, 'INTERNAL_ERROR');
        if (auto.safe.code === 'CONFIG_INVALID') throw auto;
        throw new AutomationError('INTERNAL_ERROR', 'StateStore 初始化失败，拒绝激活', {
          retryable: false,
          details: {
            ...(auto.safe.details ?? {}),
            reason:
              typeof auto.safe.details?.reason === 'string'
                ? auto.safe.details.reason
                : 'state_store_unavailable',
          },
        });
      }
      // 环境配置页保存的终端白/黑名单与系统键开关必须早于任何探测/附加生效；
      // hydrate 只读回持久化覆盖，不修改冻结的启动配置。
      await runtimeSafetyFor(this.config).hydrate(this.deps.stateStore);
      // 恢复环境配置页保存的端点覆盖；损坏记录回退启动配置。
      const endpointSettings = await readEndpointSettings(this.deps.stateStore, this.config);
      if (endpointSettings.revision > 0)
        applyEndpointSettings(this.config, this.core.adapters, endpointSettings.settings);
      // 恢复环境配置页保存的“模拟人工输入”开关；适配器实例在会话中按最新值判断。
      const humanizeSettings = await readHumanizeSettings(this.deps.stateStore, this.config);
      if (humanizeSettings.revision > 0) {
        applyHumanizeSettings(this.core.adapters, humanizeSettings.settings);
      }
      let evidenceRoot: string | null = null;
      try {
        evidenceRoot = await host.workspace.resolveEvidenceRoot(
          this.config.evidence.root_dir === '' ? null : this.config.evidence.root_dir,
        );
      } catch {
        evidenceRoot = null;
        this.core.storageState.evidence = 'degraded';
        this.core.pluginReasons.add('EVIDENCE_ROOT_UNAVAILABLE');
      }
      try {
        await this.deps.artifacts.init({
          evidence_root: evidenceRoot,
          data_dir: dataDir,
          max_total_mb: this.config.evidence.max_total_mb,
          retention_days: this.config.evidence.retention_days,
          max_run_bytes: this.config.evidence.max_run_bytes,
          now_wall_ms: wallNow,
          clock,
        });
        artifactsInitialized = true;
      } catch (error) {
        // Evidence-root failures must not block core observations. Retry with no
        // evidence root (active frames still work) and degrade evidence health.
        if (evidenceRoot !== null) {
          this.core.storageState.evidence = 'degraded';
          this.core.pluginReasons.add('EVIDENCE_WRITE_FAILED');
          this.core.logger.log('warn', 'evidence.init.failed', {
            code: 'EVIDENCE_ROOT_UNAVAILABLE',
          });
          await this.deps.artifacts.init({
            evidence_root: null,
            data_dir: dataDir,
            max_total_mb: this.config.evidence.max_total_mb,
            retention_days: this.config.evidence.retention_days,
            max_run_bytes: this.config.evidence.max_run_bytes,
            now_wall_ms: wallNow,
            clock,
          });
          artifactsInitialized = true;
        } else {
          throw error;
        }
      }
      // Reconcile any cases left running by a previous process before new work.
      await this.cases.recoverOnStart();
      await this.core.start();
      // 真实任务/计划在 case_runs 恢复之后启动：先把遗留 queued/running 任务标 interrupted，
      // 再种入默认计划并启动自适应 ticker，避免任务先于 case_runs 收尾。
      if (this.explorer) await this.explorer.tasks.start();
      if (evidenceRoot !== null) {
        try {
          await this.deps.artifacts.cleanup({
            now_ms: clock.mono_now_ms(),
            now_wall_ms: clock.wall_now_ms(),
            active_case_ids: [...this.deps.artifacts.activeCaseIds],
          });
        } catch {
          this.core.pluginReasons.add('EVIDENCE_WRITE_FAILED');
        }
      }
      this._state = 'running';
      this.startedOnce = true;
      logger.log('info', 'engine.started', {
        version: PLUGIN_VERSION,
        adapters: this.core.adapters.length,
        targets: this.core.targets.size,
      });
    } catch (error) {
      // Roll back every partially initialized resource.
      if (this.explorer) {
        try {
          // 启动中途失败时必须先停掉任务 ticker/worker，再关闭状态库，避免计时器访问已关闭存储。
          await this.explorer.tasks.dispose();
        } catch {
          // ignore rollback error
        }
      }
      try {
        await this.core.stopForDispose();
      } catch {
        // ignore rollback error
      }
      try {
        await this.core.disposeAdapters();
      } catch {
        // ignore rollback error
      }
      if (artifactsInitialized) {
        try {
          await this.deps.artifacts.dispose();
        } catch {
          // ignore rollback error
        }
      }
      if (stateStoreInitialized) {
        try {
          await this.deps.stateStore.close();
        } catch {
          // ignore rollback error
        }
      }
      this._state = 'disposed';
      if (error instanceof AutomationError) throw error;
      throw new AutomationError('INTERNAL_ERROR', '插件启动失败', {
        retryable: false,
        details: { reason: 'startup_failed' },
        cause_code: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposePromise = this.doDispose();
    return this.disposePromise;
  }

  private async doDispose(): Promise<void> {
    if (this._state === 'created') {
      this._state = 'disposed';
      return;
    }
    if (this._state === 'disposed') return;
    this._state = 'disposing';
    const logger = this.deps.logger;
    // Cancellation order: stop starting new cases, let running cases finalize
    // evidence while services are alive, settle writes, then close adapters and
    // persistence ports exactly once.
    // 先停计划 ticker、禁止提交新任务并中止在途明细；随后 cases.dispose 取消在跑 case，
    // 再由 tasks.dispose 等待任务终态写库完成，最后才允许关闭状态库。
    this.explorer?.tasks.beginDispose();
    try {
      await this.cases.dispose();
    } catch (error) {
      logger.log('warn', 'engine.dispose.cases_failed', { code: toAutomationError(error).safe.code });
    }
    if (this.explorer) {
      try {
        await this.explorer.tasks.dispose();
      } catch (error) {
        logger.log('warn', 'engine.dispose.tasks_failed', { code: toAutomationError(error).safe.code });
      }
    }
    try {
      await this.interaction.dispose();
    } catch (error) {
      logger.log('warn', 'engine.dispose.actions_failed', { code: toAutomationError(error).safe.code });
    }
    if (this.explorer) {
      try {
        await this.explorer.dispose();
      } catch {
        // optional Explorer cleanup must not block core disposal
      }
    }
    try {
      await this.core.stopForDispose();
    } catch (error) {
      logger.log('warn', 'engine.dispose.sessions_failed', { code: toAutomationError(error).safe.code });
    }
    try {
      await this.core.disposeAdapters();
    } catch (error) {
      logger.log('warn', 'engine.dispose.adapters_failed', { code: toAutomationError(error).safe.code });
    }
    if (this.localAIService) {
      try {
        await this.localAIService.dispose();
      } catch {
        // optional component failure never blocks core shutdown
      }
    }
    if (this.deps.localAI) {
      try {
        await this.deps.localAI.dispose();
      } catch {
        // optional component failure never blocks core shutdown
      }
    }
    try {
      await this.deps.stateStore.close();
    } catch (error) {
      logger.log('warn', 'engine.dispose.store_failed', { code: toAutomationError(error).safe.code });
    }
    try {
      await this.deps.artifacts.dispose();
    } catch (error) {
      logger.log('warn', 'engine.dispose.artifacts_failed', { code: toAutomationError(error).safe.code });
    }
    this._state = 'disposed';
    logger.log('info', 'engine.disposed', { version: PLUGIN_VERSION });
  }
}

/** Validated composition root. Validation happens in validateConfig before this call. */
export function createEngine(config: ResolvedConfig, deps: RuntimeDeps): Engine {
  return new Engine(config, deps);
}

export type { MetricsScope };
