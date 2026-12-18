import os from 'node:os';
import path from 'node:path';
import { AutomationError, toAutomationError } from '../contracts/errors.js';
import type { ResolvedConfig } from '../contracts/config.js';
import type { AdapterPort } from '../contracts/raw.js';
import { createEngine, type Engine } from '../core/engine.js';
import {
  NodeProcessPort,
  NodeWorkspacePort,
  BufferedLogger,
  CryptoIdGenerator,
  HostCredentialSecrets,
  SystemClock,
} from '../infrastructure/host/runtime-ports.js';
import type { HostPorts, LoggerPort, SecretsPort } from '../ports/core.js';
import type { LocalAIPort } from '../ports/local-ai.js';
import type { DependencyServiceOptions } from '../core/dependency-service.js';
import { SqliteStateStore } from '../infrastructure/storage/sqlite-state-store.js';
import { FsArtifactStore } from '../infrastructure/artifacts/fs-artifact-store.js';
import { AdbAdapter } from '../adapters/adb/index.js';
import { WebViewCdpAdapter } from '../adapters/webview-cdp/index.js';
import { UIAutodevAdapter } from '../adapters/uiautodev/index.js';
import { UIAutomator2Adapter } from '../adapters/uiautomator2/index.js';
import { OpenAICompatibleLocalAIPort } from '../optional/local-ai/openai-compatible-client.js';
import { DshLlmLocalAIPort, type DshLlmRuntimeLike } from '../optional/local-ai/dsh-llm-port.js';
import { DshLocalModelCatalog, type DshSettingsLike } from '../optional/local-ai/dsh-model-catalog.js';
import { createDshModelSelector } from '../optional/local-ai/model-selection.js';

export interface LocalRuntimeOptions {
  workspace_root?: string | null;
  data_dir?: string;
  evidence_root?: string | null;
  host?: HostPorts;
  logger?: LoggerPort;
  adapters?: AdapterPort[];
  localAI?: LocalAIPort;
  plugin_dir?: string | null;
  env?: Record<string, string | undefined>;
  mcp_bridge_hosted?: boolean;
  /** Optional host secret provider (DSH credentials bridge); defaults to env refs for CLI. */
  secrets?: SecretsPort;
  /** DSH Host LLM service; when present local summarization routes through DSH-configured local models. */
  dshLlm?: DshLlmRuntimeLike;
  /** DSH read-only settings view used only to identify loopback provider endpoints. */
  dshSettings?: DshSettingsLike | null;
  /** 嵌入/测试组合可注入依赖探针；省略时由 DependencyService 检查宿主机环境。 */
  dependencyOptions?: DependencyServiceOptions;
}

export interface LocalRuntime {
  engine: Engine;
  close: () => Promise<void>;
  host: HostPorts;
  data_dir: string;
}

/** Default persistent data location for CLI and the host plugin. */
export function resolveDefaultDataDir(env: Record<string, string | undefined> = process.env): string {
  if (typeof env.DSH_AUTOTEST_DATA_DIR === 'string' && env.DSH_AUTOTEST_DATA_DIR.length > 0) {
    return path.resolve(env.DSH_AUTOTEST_DATA_DIR);
  }
  if (typeof env.DSH_PROFILE_DIR === 'string' && env.DSH_PROFILE_DIR.length > 0) {
    return path.join(path.resolve(env.DSH_PROFILE_DIR), 'data', 'dsh-autotest');
  }
  const home =
    typeof env.DSH_HOME === 'string' && env.DSH_HOME.length > 0
      ? path.resolve(env.DSH_HOME)
      : path.join(os.homedir(), '.dsh');
  return path.join(home, 'data', 'dsh-autotest');
}

async function loadOptionalAdapter(
  modulePath: string,
  exportName: string,
  config: ResolvedConfig,
  host: HostPorts,
): Promise<AdapterPort | null> {
  try {
    const mod = (await import(modulePath)) as Record<string, unknown>;
    const factory = mod[exportName];
    if (typeof factory !== 'function') return null;
    const created = (factory as (config: ResolvedConfig, host: HostPorts) => AdapterPort)(config, host);
    return created;
  } catch {
    // A missing optional peer/adapter must never block the core Android/WebView
    // adapters from loading.
    return null;
  }
}

/**
 * Composition root shared by CLI and DSH Host plugin. Only adapters selected by
 * config are constructed; the optional LocalAI HTTP client is never created
 * when features.local_ai is false.
 */
export async function createLocalRuntime(
  inputConfig: ResolvedConfig,
  options: LocalRuntimeOptions = {},
): Promise<LocalRuntime> {
  let config = inputConfig;
  // DSH 已配置本地模型时默认可用：无需用户重新填写 endpoint/key，环境配置页直接
  // 选择 DSH 目录中的本地提供方与模型。无 dshLlm 的 CLI/测试环境保持原开关语义。
  if (options.dshLlm !== undefined && !config.features.local_ai) {
    config = { ...config, features: { ...config.features, local_ai: true } };
  }
  if (options.dshLlm !== undefined) {
    // DSH 路由后的本地模型（如 9B 推理模型）常超过静态 HTTP 默认的 3s/512 输出预算；
    // 首包与思考阶段在混合卸载下可能需要较长等待，桥接使用 120s/2048 的合理上限，
    // 同时请求显式关闭 reasoning（见 DshLlmPort），支持时仍可快速返回。
    config = {
      ...config,
      local_ai: {
        ...config.local_ai,
        timeout_ms: Math.max(config.local_ai.timeout_ms, 120_000),
        max_output_tokens: Math.max(config.local_ai.max_output_tokens, 2_048),
      },
    };
  }
  const env = options.env ?? process.env;
  const dataDir = path.resolve(options.data_dir ?? resolveDefaultDataDir(env));
  const workspaceRoot = options.workspace_root === undefined ? null : options.workspace_root;
  const logger = options.logger ?? new BufferedLogger();
  const host: HostPorts = options.host ?? {
    clock: new SystemClock(),
    ids: new CryptoIdGenerator(),
    logger,
    secrets: options.secrets ?? new HostCredentialSecrets(null, env),
    workspace: new NodeWorkspacePort({
      workspace_root: workspaceRoot,
      data_dir: dataDir,
      plugin_dir: options.plugin_dir ?? path.resolve(import.meta.dirname, '..', '..'),
    }),
    process: new NodeProcessPort(),
  };

  let adapters: AdapterPort[];
  if (options.adapters) {
    adapters = options.adapters;
  } else {
    adapters = [];
    try {
      adapters.push(new AdbAdapter({ config, hostPorts: host }));
    } catch (error) {
      logger.log('warn', 'adapter.adb.init_failed', { code: toAutomationError(error).safe.code });
    }
    try {
      adapters.push(new WebViewCdpAdapter({ config, host }));
    } catch (error) {
      logger.log('warn', 'adapter.webview.init_failed', { code: toAutomationError(error).safe.code });
    }
    try {
      const mod = (await import('../adapters/playwright/index.js')) as {
        createPlaywrightAdapter?: (options: { config: ResolvedConfig; host: HostPorts }) => AdapterPort;
      };
      if (typeof mod.createPlaywrightAdapter === 'function') {
        adapters.push(mod.createPlaywrightAdapter({ config, host }));
      }
    } catch (error) {
      // An unavailable optional Playwright peer must not block the remaining adapters.
      logger.log('warn', 'adapter.playwright.init_failed', { code: toAutomationError(error).safe.code });
    }
    if (config.targets.ios.enabled) {
      const appium = await loadOptionalAdapter(
        '../adapters/appium/index.js',
        'createAppiumAdapter',
        config,
        host,
      );
      if (appium) adapters.push(appium);
    }
    if (config.targets.uiautodev.enabled) {
      try {
        adapters.push(new UIAutodevAdapter({ config, host }));
      } catch (error) {
        logger.log('warn', 'adapter.uiautodev.init_failed', { code: toAutomationError(error).safe.code });
      }
    }
    if (config.targets.uiautomator2.enabled) {
      try {
        adapters.push(new UIAutomator2Adapter({ config, host }));
      } catch (error) {
        logger.log('warn', 'adapter.uiautomator2.init_failed', { code: toAutomationError(error).safe.code });
      }
    }
  }

  const stateStore = new SqliteStateStore({ data_dir: dataDir, clock: host.clock, logger: host.logger });
  const artifacts = new FsArtifactStore({ clock: host.clock, logger: host.logger, data_dir: dataDir });
  const modelCatalog =
    options.dshLlm !== undefined
      ? new DshLocalModelCatalog(options.dshLlm, options.dshSettings ?? null)
      : undefined;
  let localAI: LocalAIPort | undefined = options.localAI;
  if (config.features.local_ai && !localAI) {
    localAI =
      options.dshLlm !== undefined && modelCatalog !== undefined
        ? new DshLlmLocalAIPort(options.dshLlm, createDshModelSelector(modelCatalog, stateStore), host)
        : new OpenAICompatibleLocalAIPort(config, host);
  }
  let engine: Engine;
  try {
    engine = createEngine(config, {
      clock: host.clock,
      ids: host.ids,
      logger: host.logger,
      host,
      adapters,
      stateStore,
      artifacts,
      ...(options.dependencyOptions !== undefined ? { dependencyOptions: options.dependencyOptions } : {}),
      ...(options.mcp_bridge_hosted === true ? { mcp_bridge_hosted: true } : {}),
      ...(localAI ? { localAI } : {}),
      ...(modelCatalog !== undefined ? { modelCatalog } : {}),
    });
    await engine.start();
  } catch (error) {
    const auto = toAutomationError(error, 'INTERNAL_ERROR');
    throw auto instanceof AutomationError
      ? auto
      : new AutomationError('INTERNAL_ERROR', '运行时启动失败', { retryable: false });
  }
  let closed = false;
  return {
    engine,
    host,
    data_dir: dataDir,
    close: async () => {
      if (closed) return;
      closed = true;
      await engine.dispose();
    },
  };
}
