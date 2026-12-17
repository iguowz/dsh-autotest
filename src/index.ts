import path from 'node:path';
import { validateConfig } from './config/validate-config.js';
import { createLocalRuntime, resolveDefaultDataDir, type LocalRuntime } from './startup/local-runtime.js';
import { registerAutomationTools, type DshToolContext } from './transports/dsh-tools/register.js';
import type { ResolvedConfig } from './contracts/config.js';
import { AutomationError, safeErrorOf } from './contracts/errors.js';
import { HostCredentialSecrets, type CredentialResolverLike } from './infrastructure/host/runtime-ports.js';
import { ExplorerHttpHost, type ExplorerFetchRegistry } from './optional/explorer/http-host.js';
import { startLocalMcpHttpServer } from './transports/mcp/http-server.js';
import type { DshLlmRuntimeLike } from './optional/local-ai/dsh-llm-port.js';
import type { DshSettingsLike } from './optional/local-ai/dsh-model-catalog.js';

export const name = 'dsh-autotest';
export const inject = ['tools'];

interface DshPluginContext extends DshToolContext {
  effect(setup: () => unknown, label?: string): void;
  inject?(services: string[], callback: (scope: DshPluginContext) => void): void;
  get?(service: string): unknown;
  workingDirectory?: unknown;
  credentials?: unknown;
  mcpManager?: {
    register(name: string, entry: Record<string, unknown>): () => void;
  };
}

function isCredentialResolver(value: unknown): value is CredentialResolverLike {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { resolve?: unknown }).resolve === 'function'
  );
}

/**
 * Read an optional Host service without declaring it in `inject`. Direct
 * property access on a Cordis context throws when the service is not in the
 * plugin's injection list, so prefer `ctx.get(name)` and never let the legacy
 * property fallback break activation.
 */
function optionalService(ctx: DshPluginContext, name: string): unknown {
  if (typeof ctx.get === 'function') {
    try {
      const service = ctx.get(name);
      if (service !== undefined) return service;
    } catch {
      // Fall through to a guarded property read for older host contexts.
    }
  }
  try {
    return (ctx as unknown as Record<string, unknown>)[name];
  } catch {
    return undefined;
  }
}

function credentialsServiceFrom(ctx: DshPluginContext): CredentialResolverLike | null {
  const service = optionalService(ctx, 'credentials');
  if (isCredentialResolver(service)) return service;
  return null;
}

function dshLlmServiceFrom(ctx: DshPluginContext): DshLlmRuntimeLike | null {
  const service = optionalService(ctx, 'llm');
  if (!service || typeof service !== 'object') return null;
  const candidate = service as Partial<DshLlmRuntimeLike>;
  return typeof candidate.listProviders === 'function' &&
    typeof candidate.listModels === 'function' &&
    typeof candidate.stream === 'function'
    ? (service as DshLlmRuntimeLike)
    : null;
}

function dshSettingsServiceFrom(ctx: DshPluginContext): DshSettingsLike | null {
  const service = optionalService(ctx, 'settings');
  if (!service || typeof service !== 'object') return null;
  return typeof (service as { describe?: unknown }).describe === 'function'
    ? (service as DshSettingsLike)
    : null;
}

function workspaceRootFromContext(
  ctx: DshPluginContext,
  env: Record<string, string | undefined>,
): string | null {
  if (typeof env.DSH_AUTOTEST_WORKSPACE === 'string' && env.DSH_AUTOTEST_WORKSPACE.length > 0) {
    return path.resolve(env.DSH_AUTOTEST_WORKSPACE);
  }
  // Prefer the deployment's working-directory service when present. If the
  // service is not available, leave the workspace unset: evidence writes are
  // then refused unless evidence.root_dir is explicitly configured; the
  // process cwd is never used as an implicit fallback.
  const service = optionalService(ctx, 'workingDirectory');
  if (
    service &&
    typeof service === 'object' &&
    typeof (service as { defaultDirectory?: unknown }).defaultDirectory === 'string'
  ) {
    return (service as { defaultDirectory: string }).defaultDirectory;
  }
  return null;
}

/**
 * Resolve the DSH Host Connection exact-Fetch registry when the profile has a
 * Web host. Profiles without a Web host (CLI/headless) keep the optional
 * Explorer feature unavailable and never fail plugin activation.
 */
function explorerFetchRegistryFrom(ctx: DshPluginContext): ExplorerFetchRegistry | null {
  let service: unknown;
  try {
    service = typeof ctx.get === 'function' ? ctx.get('connection') : undefined;
  } catch {
    // Connection is an optional Host service; absence is a normal degraded case.
    return null;
  }
  if (!service || typeof service !== 'object') return null;
  const fetchRegistry = (service as { fetch?: unknown }).fetch;
  if (
    fetchRegistry &&
    typeof fetchRegistry === 'object' &&
    typeof (fetchRegistry as { register?: unknown }).register === 'function'
  ) {
    return fetchRegistry as ExplorerFetchRegistry;
  }
  return null;
}

/**
 * DSH Host plugin entry. Configuration is validated synchronously so illegal
 * config never registers a half tool set; runtime/StateStore/artifact failures
 * reject the effect promise and Cordis refuses activation. Cleanup unregisters
 * tools and awaits Engine disposal exactly once.
 */
export function apply(ctx: DshPluginContext, rawConfig: unknown): void {
  let config: ResolvedConfig;
  try {
    config = validateConfig(rawConfig);
  } catch (error) {
    if (error instanceof AutomationError) throw error;
    throw new AutomationError('CONFIG_INVALID', '插件配置非法', {
      retryable: false,
      details: { reason: 'config_validation_failed' },
    });
  }
  const env = process.env;
  const workspaceRoot = workspaceRootFromContext(ctx, env);
  const dataDir = resolveDefaultDataDir(env);
  const credentials = credentialsServiceFrom(ctx);
  const dshLlm = dshLlmServiceFrom(ctx);
  const dshSettings = dshSettingsServiceFrom(ctx);
  ctx.effect(() => {
    let closed = false;
    let runtime: LocalRuntime | null = null;
    let unregister: (() => void) | null = null;
    let disposeExplorerHost: (() => Promise<void>) | null = null;
    return createLocalRuntime(config, {
      workspace_root: workspaceRoot,
      data_dir: dataDir,
      secrets: new HostCredentialSecrets(credentials, env),
      ...(dshLlm !== null ? { dshLlm } : {}),
      ...(dshSettings !== null ? { dshSettings } : {}),
    }).then(async (created) => {
      runtime = created;
      if (closed) {
        runtime = null;
        await created.close();
        return () => undefined;
      }
      // DSH Host 提供 llm 服务时 local-runtime 已自动启用 LocalAI；后续工具注册
      // 与 Explorer Host 使用同一 effective config，避免一个按开启、一个按关闭。
      config = created.engine.config;
      try {
        unregister = registerAutomationTools(ctx, created.engine, config);
      } catch (error) {
        runtime = null;
        await created.close();
        throw error;
      }
      const explorer = created.engine.explorer;
      if (config.features.target_explorer_ui && explorer !== null) {
        const attachExplorerHost = (scope: DshPluginContext): void => {
          scope.effect(() => {
            const registry = explorerFetchRegistryFrom(scope);
            if (registry === null) {
              // No Host fetch registry means no same-origin client transport;
              // the service still exists for in-process callers and health
              // stays degraded without blocking core tools.
              created.engine.setExplorerAvailability(false, 'explorer_host_unavailable');
              return () => undefined;
            }
            const host = new ExplorerHttpHost({
              explorer,
              registry,
              config,
              clock: created.engine.core.clock,
              onAvailabilityChange: (available, detail) => {
                created.engine.setExplorerAvailability(available, detail);
              },
              onError: (error) => {
                created.engine.core.logger.log('warn', 'explorer.host_error', {
                  code: safeErrorOf(error).code,
                });
              },
            });
            return host
              .start()
              .then((dispose) => {
                disposeExplorerHost = dispose;
                // The plugin may have been unloaded while routes were being
                // registered; release them immediately in that race.
                if (closed) {
                  if (disposeExplorerHost === dispose) disposeExplorerHost = null;
                  void dispose();
                  return async () => {
                    await dispose();
                  };
                }
                return async () => {
                  try {
                    await dispose();
                  } catch (error) {
                    created.engine.core.logger.log('warn', 'explorer.host_dispose_failed', {
                      code: safeErrorOf(error).code,
                    });
                  } finally {
                    if (disposeExplorerHost === dispose) disposeExplorerHost = null;
                  }
                };
              })
              .catch((error) => {
                created.engine.setExplorerAvailability(false, 'explorer_host_register_failed');
                created.engine.core.logger.log('warn', 'explorer.host_register_failed', {
                  code: safeErrorOf(error).code,
                });
                return () => undefined;
              });
          }, 'dsh-autotest: explorer host');
        };
        if (typeof ctx.inject === 'function') {
          // Optional service: the Web host may activate after this plugin.
          // Cordis re-evaluates the injection when `connection` appears or
          // disappears and owns teardown of the child scope.
          created.engine.setExplorerAvailability(false, 'explorer_host_waiting');
          ctx.inject(['connection'], (scope) => attachExplorerHost(scope));
        } else {
          attachExplorerHost(ctx);
        }
      }
      // Host 内 MCP 挂载：由 DSH mcp-manager 托管同一进程的 loopback 端点。
      // 它复用当前 Engine（租约/会话/账本完整共享），不创建第二个进程或第二份状态库。
      // 是否开启严格受 features.mcp_bridge 控制：未启用时不注入、不监听任何端口。
      const attachLocalMcp = (scope: DshPluginContext): void => {
        scope.effect(() => {
          let disposed = false;
          let stopServer: (() => Promise<void>) | null = null;
          let unregister: (() => void) | null = null;
          const manager = optionalService(scope, 'mcpManager') as DshPluginContext['mcpManager'] | null;
          if (!manager || typeof manager.register !== 'function') {
            created.engine.setMcpMountAvailability(false, 'mcp_manager_unavailable');
            return () => undefined;
          }
          created.engine.setMcpMountAvailability(false, 'mcp_mount_starting');
          return startLocalMcpHttpServer({
            engine: created.engine,
            config,
            principalId: 'mcp:dsh-autotest',
          })
            .then(async (mcpServer) => {
              if (disposed || closed) {
                await mcpServer.close();
                return () => undefined;
              }
              stopServer = mcpServer.close;
              try {
                // 工具按需加载，避免与原生 auto_* 工具重复占用每轮上下文；
                // 用例执行可能较慢，单独放宽单次调用的 60s 默认超时。
                unregister = manager.register('dsh_autotest', {
                  transport: 'streamable-http',
                  url: mcpServer.url,
                  headers: mcpServer.headers,
                  toolCallTimeoutMs: 600_000,
                  startupTimeoutMs: 30_000,
                  toolLoading: 'on-demand',
                });
              } catch (error) {
                await mcpServer.close();
                stopServer = null;
                created.engine.setMcpMountAvailability(false, 'mcp_mount_register_failed');
                created.engine.core.logger.log('warn', 'mcp.mount_failed', {
                  code: safeErrorOf(error).code,
                });
                return () => undefined;
              }
              created.engine.setMcpMountAvailability(true);
              return async () => {
                disposed = true;
                try {
                  unregister?.();
                } catch {
                  // mcp-manager 的注册随调用方 fiber 清理；显式释放失败不阻断设备运行时关闭。
                } finally {
                  unregister = null;
                }
                const stop = stopServer;
                stopServer = null;
                if (stop !== null) await stop();
                created.engine.setMcpMountAvailability(false, 'mcp_mount_disposed');
              };
            })
            .catch((error) => {
              created.engine.setMcpMountAvailability(false, 'mcp_mount_start_failed');
              created.engine.core.logger.log('warn', 'mcp.mount_failed', {
                code: safeErrorOf(error).code,
              });
              return () => undefined;
            });
        }, 'dsh-autotest: mcp mount');
      };
      if (config.features.mcp_bridge) {
        if (typeof ctx.inject === 'function') {
          // mcpManager 是可选宿主服务：只有 DSH Web/Desktop 组合提供它，headless/CLI 不受影响。
          ctx.inject(['mcpManager'], (scope) => attachLocalMcp(scope));
        } else if (optionalService(ctx, 'mcpManager')) {
          attachLocalMcp(ctx);
        }
      }
      return async () => {
        closed = true;
        try {
          unregister?.();
        } catch {
          // Unregistration is idempotent; the host also drops scope tools on unload.
        }
        unregister = null;
        if (disposeExplorerHost) {
          const dispose = disposeExplorerHost;
          disposeExplorerHost = null;
          try {
            await dispose();
          } catch (error) {
            created.engine.core.logger.log('warn', 'explorer.host_dispose_failed', {
              code: safeErrorOf(error).code,
            });
          }
        }
        const active = runtime;
        runtime = null;
        if (active) await active.close();
      };
    });
  });
}
