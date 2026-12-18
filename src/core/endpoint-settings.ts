import { AutomationError } from '../contracts/errors.js';
import type { ResolvedConfig } from '../contracts/config.js';
import type { StateStorePort } from '../ports/state-store.js';
export const ENDPOINT_SETTINGS_KEY = 'endpoint_settings_v1';
export interface EndpointSettings {
  uiautodev_endpoint: string;
  appium_url: string;
  wda_url: string;
}
function isLoopback(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
}
function normalizeUrl(field: string, value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 2048)
    throw invalid(field, '端点必须是非空 URL（≤2048 字符）');
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw invalid(field, '端点 URL 非法');
  }
  if (url.username !== '' || url.password !== '') throw invalid(field, '端点不得包含凭据');
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw invalid(field, '端点仅允许 https 或回环 http');
  if (url.protocol === 'http:' && !isLoopback(url.hostname)) throw invalid(field, '非回环端点必须使用 https');
  if (url.search !== '' || url.hash !== '') throw invalid(field, '端点不得包含 query/hash');
  return url.toString().replace(/\/+$/, '');
}
function invalid(field: string, message: string): AutomationError {
  return new AutomationError('INVALID_ARGUMENT', message, {
    retryable: false,
    details: { pointer: `/${field}`, reason: 'invalid_endpoint' },
  });
}
export function currentEndpointSettings(config: ResolvedConfig): EndpointSettings {
  return {
    uiautodev_endpoint: config.targets.uiautodev.endpoint,
    appium_url: config.targets.ios.appium_url,
    wda_url: config.targets.ios.wda_url,
  };
}
export function validateEndpointSettings(
  req: Record<string, unknown>,
  current: EndpointSettings,
): EndpointSettings {
  if (req === null || typeof req !== 'object' || Array.isArray(req)) throw invalid('body', '请求必须是对象');
  const allowed = new Set(['uiautodev_endpoint', 'appium_url', 'wda_url', 'expected_revision']);
  for (const key of Object.keys(req))
    if (!allowed.has(key))
      throw new AutomationError('INVALID_ARGUMENT', `未知字段 ${key}`, {
        retryable: false,
        details: { pointer: `/${key}` },
      });
  return {
    uiautodev_endpoint: normalizeUrl(
      'uiautodev_endpoint',
      req.uiautodev_endpoint ?? current.uiautodev_endpoint,
    ),
    appium_url: normalizeUrl('appium_url', req.appium_url ?? current.appium_url),
    wda_url: normalizeUrl('wda_url', req.wda_url ?? current.wda_url),
  };
}
export async function readEndpointSettings(
  stateStore: StateStorePort,
  config: ResolvedConfig,
): Promise<{ settings: EndpointSettings; revision: number }> {
  const record = await stateStore.transaction((tx) => tx.workbenchSettings.get(ENDPOINT_SETTINGS_KEY));
  if (record === null) return { settings: currentEndpointSettings(config), revision: 0 };
  try {
    const parsed: unknown = JSON.parse(record.value_json);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {
        settings: validateEndpointSettings(
          parsed as Record<string, unknown>,
          currentEndpointSettings(config),
        ),
        revision: record.revision,
      };
    }
  } catch {
    // 损坏的持久化设置不覆盖启动配置（fail-safe 回到已校验的启动配置）。
  }
  return { settings: currentEndpointSettings(config), revision: record.revision };
}
export async function saveEndpointSettings(
  stateStore: StateStorePort,
  config: ResolvedConfig,
  input: Record<string, unknown>,
  now: number,
  actor: string,
): Promise<{ settings: EndpointSettings; revision: number }> {
  // 读取当前 revision、比较期望值与写入必须在同一事务内，避免并发保存丢失更新。
  return stateStore.transaction((tx) => {
    const record = tx.workbenchSettings.get(ENDPOINT_SETTINGS_KEY);
    let currentSettings = currentEndpointSettings(config);
    if (record !== null) {
      try {
        const parsed: unknown = JSON.parse(record.value_json);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          currentSettings = validateEndpointSettings(parsed as Record<string, unknown>, currentSettings);
        }
      } catch {
        // 持久化值损坏时按启动配置作为当前值，允许用户在页面上修复保存。
      }
    }
    const currentRevision = record?.revision ?? 0;
    if (input.expected_revision !== undefined && input.expected_revision !== currentRevision) {
      throw new AutomationError('IDEMPOTENCY_CONFLICT', '端点配置已被其他会话修改，请刷新后重试', {
        retryable: true,
        details: { current_revision: currentRevision },
      });
    }
    const settings = validateEndpointSettings(input, currentSettings);
    const revision = currentRevision + 1;
    tx.workbenchSettings.put({
      setting_key: ENDPOINT_SETTINGS_KEY,
      value_json: JSON.stringify(settings),
      revision,
      updated_at: now,
      updated_by: actor.slice(0, 128) || 'unknown',
    });
    return { settings, revision };
  });
}
export function applyEndpointSettings(
  _config: ResolvedConfig,
  adapters: readonly unknown[],
  settings: EndpointSettings,
): void {
  // ResolvedConfig 在启动后被冻结，不能原地改写；热更新交给适配器实例，
  // 下一进程启动时由 Engine 读取持久化设置再应用到新适配器。
  for (const adapter of adapters) {
    if (adapter !== null && typeof adapter === 'object') {
      const update = (adapter as { updateEndpointSettings?: (value: EndpointSettings) => void })
        .updateEndpointSettings;
      if (typeof update === 'function') update.call(adapter, settings);
    }
  }
}
