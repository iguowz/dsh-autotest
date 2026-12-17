import { endpointLabelOf } from './openai-compatible-client.js';
import type { DshLlmModelInfo, DshLlmProviderInfo, DshLlmRuntimeLike } from './dsh-llm-port.js';

/** DSH settings 服务的最小只读结构；仅在宿主提供时读取非秘密路由配置。 */
export interface DshSettingsLike {
  describe(options?: { redactSecrets?: boolean }): readonly unknown[];
}

export interface DshLocalModelOption {
  id: string;
  name: string;
  vision: boolean;
}

export interface DshLocalProviderOption {
  id: string;
  name: string;
  /** 仅用于说明的端点主机，不含路径、查询串或凭据。 */
  endpoint_label: string | null;
  models: DshLocalModelOption[];
}

interface ConfigurableProviderLike {
  provider?: unknown;
  defaultBaseURL?: unknown;
}

const KNOWN_LOCAL_PROVIDER_IDS = new Set([
  'unsloth',
  'ollama',
  'lmstudio',
  'llama.cpp',
  'llamacpp',
  'vllm',
  'local',
  'llamafile',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLoopbackUrl(urlText: string): boolean {
  try {
    const host = new URL(urlText).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

/**
 * 读取 DSH 已配置且可用的本地模型目录。目录只来自宿主 llm 服务与只读
 * settings 视图，不读取凭据、不发起额外网络探测、不记录 baseURL 的路径/查询串。
 */
export class DshLocalModelCatalog {
  constructor(
    readonly llm: DshLlmRuntimeLike,
    private readonly settings?: DshSettingsLike | null,
  ) {}

  private configuredBaseUrls(): Map<string, string> {
    const urls = new Map<string, string>();
    // 1) 可配置提供方声明的默认端点（例如内置 ollama 默认 localhost）。
    const configurable = (
      this.llm as DshLlmRuntimeLike & { listConfigurableProviders?: () => ConfigurableProviderLike[] }
    ).listConfigurableProviders;
    if (typeof configurable === 'function') {
      try {
        for (const entry of configurable.call(this.llm) ?? []) {
          if (
            typeof entry?.provider === 'string' &&
            typeof entry.defaultBaseURL === 'string' &&
            entry.defaultBaseURL.length > 0
          ) {
            urls.set(entry.provider, entry.defaultBaseURL);
          }
        }
      } catch {
        // 目录扩展读取失败不阻断后续 settings 读取；缺失的 provider 会自然不可选。
      }
    }
    // 2) 运行时 profile 的 providers 字典（如 llm-pi-ai 中用户新增的 unsloth 路由）。
    if (this.settings !== undefined && this.settings !== null) {
      try {
        for (const descriptor of this.settings.describe({ redactSecrets: true }) ?? []) {
          if (!isRecord(descriptor)) continue;
          if (!isRecord(descriptor.value)) continue;
          const profiles = descriptor.value.providers;
          if (!isRecord(profiles)) continue;
          for (const [providerId, rawProfile] of Object.entries(profiles)) {
            if (!isRecord(rawProfile)) continue;
            if (typeof rawProfile.baseURL === 'string' && rawProfile.baseURL.length > 0) {
              urls.set(providerId, rawProfile.baseURL);
            }
          }
        }
      } catch {
        // settings 只读视图不可用时退回已知本地 provider 名称与已声明默认端点。
      }
    }
    return urls;
  }

  private isLocalProvider(providerId: string, baseURL: string | undefined): boolean {
    if (baseURL !== undefined) return isLoopbackUrl(baseURL);
    return KNOWN_LOCAL_PROVIDER_IDS.has(providerId.toLowerCase());
  }

  async list(): Promise<{ providers: DshLocalProviderOption[] }> {
    const urls = this.configuredBaseUrls();
    let registered: readonly DshLlmProviderInfo[];
    try {
      registered = this.llm.listProviders() ?? [];
    } catch {
      return { providers: [] };
    }
    const providers: DshLocalProviderOption[] = [];
    for (const provider of registered) {
      if (typeof provider?.id !== 'string' || provider.id.length === 0) continue;
      const baseURL = urls.get(provider.id);
      if (!this.isLocalProvider(provider.id, baseURL)) continue;
      let listed: readonly DshLlmModelInfo[];
      try {
        listed = await this.llm.listModels(provider.id);
      } catch {
        // 一个本地提供方目录读取失败不应隐藏其他可用提供方。
        continue;
      }
      const models: DshLocalModelOption[] = [];
      const seen = new Set<string>();
      for (const model of listed ?? []) {
        if (typeof model?.id !== 'string' || model.id.length === 0 || seen.has(model.id)) continue;
        seen.add(model.id);
        models.push({
          id: model.id,
          name: typeof model.name === 'string' && model.name.length > 0 ? model.name : model.id,
          vision: Array.isArray(model.inputModalities) && model.inputModalities.includes('image'),
        });
      }
      if (models.length === 0) continue;
      providers.push({
        id: provider.id,
        name: typeof provider.name === 'string' && provider.name.length > 0 ? provider.name : provider.id,
        endpoint_label: baseURL !== undefined ? endpointLabelOf(baseURL) : null,
        models,
      });
    }
    return { providers };
  }
}
