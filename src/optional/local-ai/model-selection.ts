import { AutomationError } from '../../contracts/errors.js';
import type { WorkbenchSettingRecord } from '../../contracts/types.js';
import type { StateStorePort } from '../../ports/state-store.js';
import type { DshLlmModelSelection } from './dsh-llm-port.js';
import type { DshLocalModelCatalog, DshLocalProviderOption } from './dsh-model-catalog.js';

export const LOCAL_MODEL_SETTING_KEY = 'local_model_binding';

export interface LocalModelBinding {
  provider: string;
  model: string;
  vision_model: string | null;
}

export interface LocalModelSettingsView {
  feature_enabled: boolean;
  available: boolean;
  source: 'dsh_llm';
  providers: DshLocalProviderOption[];
  selected: LocalModelBinding | null;
  stored: boolean;
  vision_supported_via_dsh: false;
}

export function parseLocalModelBinding(valueJson: string | null | undefined): LocalModelBinding | null {
  if (typeof valueJson !== 'string' || valueJson.length === 0) return null;
  try {
    const parsed = JSON.parse(valueJson) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.provider !== 'string' || typeof record.model !== 'string') return null;
    const vision =
      typeof record.vision_model === 'string' && record.vision_model.length > 0 ? record.vision_model : null;
    return { provider: record.provider, model: record.model, vision_model: vision };
  } catch {
    return null;
  }
}

async function storedBinding(store: StateStorePort): Promise<{
  binding: LocalModelBinding | null;
  record: WorkbenchSettingRecord | null;
}> {
  const record = await store.transaction((tx) => tx.workbenchSettings.get(LOCAL_MODEL_SETTING_KEY));
  return { binding: parseLocalModelBinding(record?.value_json), record };
}

/** 新环境没有保存选择时，默认用 DSH 目录中首个本地提供方的首个模型。 */
export function defaultBindingFromCatalog(
  providers: readonly DshLocalProviderOption[],
): LocalModelBinding | null {
  const provider = providers[0];
  const model = provider?.models[0];
  if (!provider || !model) return null;
  // DSH LLM 桥接当前只发送文本摘要输入；默认不绑定视觉模型，避免界面暗示
  // OCR 已可用而实际 fail-closed。仍保留字段供未来视觉桥接与已存配置兼容。
  return { provider: provider.id, model: model.id, vision_model: null };
}

export function bindingIsAvailable(
  binding: LocalModelBinding,
  providers: readonly DshLocalProviderOption[],
): boolean {
  const provider = providers.find((candidate) => candidate.id === binding.provider);
  if (!provider || !provider.models.some((model) => model.id === binding.model)) return false;
  if (binding.vision_model !== null) {
    if (!provider.models.some((model) => model.id === binding.vision_model)) return false;
  }
  return true;
}

export async function resolveLocalModelBinding(
  store: StateStorePort,
  providers: readonly DshLocalProviderOption[],
): Promise<{ binding: LocalModelBinding | null; stored: boolean }> {
  const { binding } = await storedBinding(store);
  if (binding !== null && bindingIsAvailable(binding, providers)) {
    return { binding, stored: true };
  }
  return { binding: defaultBindingFromCatalog(providers), stored: false };
}

/**
 * 生成 DshLlmLocalAIPort 的动态选择器：逐一读取工作台保存的绑定与宿主目录，
 * 使环境配置中的保存立即对下一次摘要生效，无需重载插件。
 */
export function createDshModelSelector(
  catalog: DshLocalModelCatalog,
  store: StateStorePort,
): () => Promise<DshLlmModelSelection> {
  return async () => {
    let providers: DshLocalProviderOption[] = [];
    try {
      providers = (await catalog.list()).providers;
    } catch {
      // 目录读取失败时保持空列表，由端口如实报告不可用而不是使用旧模型。
    }
    const resolved = await resolveLocalModelBinding(store, providers);
    return {
      provider: resolved.binding?.provider ?? null,
      model: resolved.binding?.model ?? null,
      vision_model: resolved.binding?.vision_model ?? null,
    };
  };
}

export async function readLocalModelSettings(
  store: StateStorePort,
  catalog: DshLocalModelCatalog | null,
  featureEnabled: boolean,
): Promise<LocalModelSettingsView> {
  const providers = catalog !== null ? (await catalog.list()).providers : [];
  const resolved =
    catalog !== null ? await resolveLocalModelBinding(store, providers) : { binding: null, stored: false };
  return {
    feature_enabled: featureEnabled,
    available: providers.length > 0,
    source: 'dsh_llm',
    providers,
    selected: resolved.binding,
    stored: resolved.stored,
    vision_supported_via_dsh: false,
  };
}

export function validateModelBindingInput(
  raw: Record<string, unknown>,
  providers: readonly DshLocalProviderOption[],
): LocalModelBinding {
  for (const key of Object.keys(raw)) {
    if (!['provider', 'model', 'vision_model'].includes(key)) {
      throw new AutomationError('INVALID_ARGUMENT', `不支持的字段 ${key}`, {
        retryable: false,
        details: { pointer: `/${key}`, reason: 'unknown_field' },
      });
    }
  }
  if (typeof raw.provider !== 'string' || raw.provider.trim().length === 0) {
    throw new AutomationError('INVALID_ARGUMENT', 'provider 不能为空', {
      retryable: false,
      details: { pointer: '/provider' },
    });
  }
  if (typeof raw.model !== 'string' || raw.model.trim().length === 0) {
    throw new AutomationError('INVALID_ARGUMENT', 'model 不能为空', {
      retryable: false,
      details: { pointer: '/model' },
    });
  }
  const providerId = raw.provider.trim();
  const modelId = raw.model.trim();
  const provider = providers.find((candidate) => candidate.id === providerId);
  if (!provider) {
    throw new AutomationError('INVALID_ARGUMENT', 'DSH 未配置该本地模型提供方', {
      retryable: false,
      details: { pointer: '/provider', reason: 'provider_not_configured' },
    });
  }
  if (!provider.models.some((candidate) => candidate.id === modelId)) {
    throw new AutomationError('INVALID_ARGUMENT', 'DSH 本地提供方未列出该模型', {
      retryable: false,
      details: { pointer: '/model', reason: 'model_not_configured' },
    });
  }
  let vision: string | null = null;
  if (raw.vision_model !== undefined && raw.vision_model !== null && raw.vision_model !== '') {
    if (typeof raw.vision_model !== 'string') {
      throw new AutomationError('INVALID_ARGUMENT', 'vision_model 必须为字符串或 null', {
        retryable: false,
        details: { pointer: '/vision_model' },
      });
    }
    vision = raw.vision_model.trim();
    if (vision.length > 0 && !provider.models.some((candidate) => candidate.id === vision)) {
      throw new AutomationError('INVALID_ARGUMENT', 'DSH 本地提供方未列出该视觉模型', {
        retryable: false,
        details: { pointer: '/vision_model', reason: 'model_not_configured' },
      });
    }
    if (vision.length === 0) vision = null;
  }
  return { provider: providerId, model: modelId, vision_model: vision };
}

export async function saveLocalModelBinding(
  store: StateStorePort,
  input: Record<string, unknown>,
  providers: readonly DshLocalProviderOption[],
  updatedBy: string,
  nowMs: number,
): Promise<LocalModelBinding> {
  const binding = validateModelBindingInput(input, providers);
  const valueJson = JSON.stringify(binding);
  if (Buffer.byteLength(valueJson, 'utf8') > 8_192) {
    throw new AutomationError('INVALID_ARGUMENT', '模型设置 JSON 过大', {
      retryable: false,
      details: { pointer: '/', reason: 'settings_too_large' },
    });
  }
  const safeUpdatedBy = updatedBy.slice(0, 256) || 'explorer';
  await store.transaction((tx) => {
    const existing = tx.workbenchSettings.get(LOCAL_MODEL_SETTING_KEY);
    tx.workbenchSettings.put({
      setting_key: LOCAL_MODEL_SETTING_KEY,
      value_json: valueJson,
      revision: existing === null ? 1 : existing.revision + 1,
      updated_at: nowMs,
      updated_by: safeUpdatedBy,
    });
  });
  return binding;
}
