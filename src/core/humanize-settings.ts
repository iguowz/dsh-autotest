import { AutomationError } from '../contracts/errors.js';
import type { ResolvedConfig } from '../contracts/config.js';
import type { StateStorePort } from '../ports/state-store.js';

export const HUMANIZE_SETTINGS_KEY = 'humanize_settings_v1';

export interface HumanizeSettings {
  humanize: boolean;
}

function invalid(field: string, message: string): AutomationError {
  return new AutomationError('INVALID_ARGUMENT', message, {
    retryable: false,
    details: { pointer: `/${field}`, reason: 'invalid_humanize_settings' },
  });
}

/** 缺省沿用启动配置中的顶层 humanize。 */
export function currentHumanizeSettings(config: ResolvedConfig): HumanizeSettings {
  return { humanize: config.humanize };
}

export function validateHumanizeSettings(
  req: Record<string, unknown>,
  current: HumanizeSettings,
  options: { requireValue?: boolean } = {},
): HumanizeSettings {
  if (req === null || typeof req !== 'object' || Array.isArray(req)) {
    throw invalid('body', '请求必须是对象');
  }
  const allowed = new Set(['humanize', 'expected_revision']);
  for (const key of Object.keys(req)) {
    if (!allowed.has(key)) {
      throw new AutomationError('INVALID_ARGUMENT', `未知字段 ${key}`, {
        retryable: false,
        details: { pointer: `/${key}` },
      });
    }
  }
  const raw = req.humanize;
  if (raw === undefined) {
    if (options.requireValue === true) throw invalid('humanize', 'humanize 必须为布尔值');
    return { humanize: current.humanize };
  }
  if (typeof raw !== 'boolean') throw invalid('humanize', 'humanize 必须为布尔值');
  return { humanize: raw };
}

export async function readHumanizeSettings(
  stateStore: StateStorePort,
  config: ResolvedConfig,
): Promise<{ settings: HumanizeSettings; revision: number }> {
  const record = await stateStore.transaction((tx) => tx.workbenchSettings.get(HUMANIZE_SETTINGS_KEY));
  if (record === null) return { settings: currentHumanizeSettings(config), revision: 0 };
  try {
    const parsed: unknown = JSON.parse(record.value_json);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {
        settings: validateHumanizeSettings(
          parsed as Record<string, unknown>,
          currentHumanizeSettings(config),
        ),
        revision: record.revision,
      };
    }
  } catch {
    // 损坏的持久化设置不覆盖启动配置（fail-safe 回到已校验的启动配置）。
  }
  return { settings: currentHumanizeSettings(config), revision: record.revision };
}

export async function saveHumanizeSettings(
  stateStore: StateStorePort,
  config: ResolvedConfig,
  input: Record<string, unknown>,
  now: number,
  actor: string,
): Promise<{ settings: HumanizeSettings; revision: number }> {
  // 读取当前 revision、比较期望值与写入同一事务，避免并发保存丢失更新。
  return stateStore.transaction((tx) => {
    const record = tx.workbenchSettings.get(HUMANIZE_SETTINGS_KEY);
    let currentSettings = currentHumanizeSettings(config);
    if (record !== null) {
      try {
        const parsed: unknown = JSON.parse(record.value_json);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          currentSettings = validateHumanizeSettings(parsed as Record<string, unknown>, currentSettings);
        }
      } catch {
        // 持久化值损坏时按启动配置作为当前值，允许用户在页面上修复保存。
      }
    }
    const currentRevision = record?.revision ?? 0;
    if (input.expected_revision !== undefined && input.expected_revision !== currentRevision) {
      throw new AutomationError('IDEMPOTENCY_CONFLICT', '模拟人工配置已被其他会话修改，请刷新后重试', {
        retryable: true,
        details: { current_revision: currentRevision },
      });
    }
    const settings = validateHumanizeSettings(input, currentSettings, { requireValue: true });
    const revision = currentRevision + 1;
    tx.workbenchSettings.put({
      setting_key: HUMANIZE_SETTINGS_KEY,
      value_json: JSON.stringify(settings),
      revision,
      updated_at: now,
      updated_by: actor.slice(0, 128) || 'unknown',
    });
    return { settings, revision };
  });
}

/** 热更新正在使用的适配器；下一次动作即按新开关选择精确或模拟人工输入。 */
export function applyHumanizeSettings(adapters: readonly unknown[], settings: HumanizeSettings): void {
  for (const adapter of adapters) {
    if (adapter !== null && typeof adapter === 'object') {
      const update = (adapter as { updateHumanizeSettings?: (value: HumanizeSettings) => void })
        .updateHumanizeSettings;
      if (typeof update === 'function') update.call(adapter, settings);
    }
  }
}
