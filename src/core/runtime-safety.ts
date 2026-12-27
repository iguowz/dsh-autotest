import type { ResolvedConfig } from '../contracts/config.js';
import { VALID_PACKAGE } from '../contracts/constants.js';
import { AutomationError } from '../contracts/errors.js';
import {
  originMatchesParsedUrl,
  parseConcreteHttpUrl,
  parseOrigins,
  type OriginPattern,
} from '../config/validate-config.js';
import type { StateStorePort } from '../ports/state-store.js';

/** Workbench setting key holding owner-edited terminal safety policy overrides. */
export const SAFETY_POLICY_SETTING_KEY = 'safety_policy';
export const SAFETY_POLICY_VERSION = 1 as const;
export const SAFETY_TERMINALS = ['android', 'web', 'ios'] as const;
export type SafetyTerminal = (typeof SAFETY_TERMINALS)[number];

export interface TerminalPolicy {
  whitelist: string[];
  blacklist: string[];
}

export interface PersistedSafetyPolicy {
  version: 1;
  allow_system_keys: boolean;
  terminals: Record<SafetyTerminal, TerminalPolicy>;
}

export interface SafetyPolicyView extends PersistedSafetyPolicy {
  customized: boolean;
}

interface CompiledTerminal {
  whitelist: Set<string>;
  blacklist: Set<string>;
}

interface CompiledOrigins {
  whitelist: OriginPattern[];
  blacklist: OriginPattern[];
}

function cloneTerminal(value: TerminalPolicy): TerminalPolicy {
  return { whitelist: [...value.whitelist], blacklist: [...value.blacklist] };
}

function clonePolicy(value: PersistedSafetyPolicy): PersistedSafetyPolicy {
  return {
    version: SAFETY_POLICY_VERSION,
    allow_system_keys: value.allow_system_keys,
    terminals: {
      android: cloneTerminal(value.terminals.android),
      web: cloneTerminal(value.terminals.web),
      ios: cloneTerminal(value.terminals.ios),
    },
  };
}

function invalid(pointer: string, message: string, reason = 'safety_policy_invalid'): never {
  throw new AutomationError('INVALID_ARGUMENT', message, {
    retryable: false,
    details: { pointer, reason },
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknown(value: Record<string, unknown>, allowed: readonly string[], pointer: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) invalid(`${pointer}/${key}`, `未知字段 ${key}`);
  }
}

function normalizePackageList(raw: unknown, pointer: string): string[] {
  if (!Array.isArray(raw)) invalid(pointer, '包名列表必须是字符串数组');
  if (raw.length > 256) invalid(pointer, '包名列表最多 256 项');
  const normalized = new Set<string>();
  raw.forEach((item, index) => {
    if (typeof item !== 'string' || item.length > 128 || !VALID_PACKAGE.test(item)) {
      invalid(`${pointer}/${index}`, '包名格式非法', 'package_invalid');
    }
    normalized.add(item);
  });
  return [...normalized].sort();
}

function normalizeOriginList(raw: unknown, pointer: string): string[] {
  // parseOrigins already validates scheme/host/port/wildcard syntax and deduplicates.
  const parsed = parseOrigins(raw, [pointer]);
  return parsed.normalized.sort();
}

function normalizeTerminal(terminal: SafetyTerminal, raw: unknown, pointer: string): TerminalPolicy {
  if (!isPlainObject(raw)) invalid(pointer, '终端策略必须是对象');
  rejectUnknown(raw, ['whitelist', 'blacklist'], pointer);
  if (raw.whitelist === undefined) invalid(`${pointer}/whitelist`, '缺少白名单');
  if (raw.blacklist === undefined) invalid(`${pointer}/blacklist`, '缺少黑名单');
  if (terminal === 'web') {
    return {
      whitelist: normalizeOriginList(raw.whitelist, `${pointer}/whitelist`),
      blacklist: normalizeOriginList(raw.blacklist, `${pointer}/blacklist`),
    };
  }
  return {
    whitelist: normalizePackageList(raw.whitelist, `${pointer}/whitelist`),
    blacklist: normalizePackageList(raw.blacklist, `${pointer}/blacklist`),
  };
}

/**
 * Validate an owner-supplied safety policy update. Blacklists are retained even
 * when the same entry also appears in the whitelist; evaluation always checks
 * the blacklist first, so explicit deny wins deterministically.
 */
export function normalizeSafetyPolicy(value: unknown): PersistedSafetyPolicy {
  if (!isPlainObject(value)) invalid('', '安全策略必须是对象');
  rejectUnknown(value, ['allow_system_keys', 'terminals'], '');
  if (typeof value.allow_system_keys !== 'boolean') {
    invalid('/allow_system_keys', 'allow_system_keys 必须为布尔值');
  }
  if (!isPlainObject(value.terminals)) invalid('/terminals', 'terminals 必须为对象');
  rejectUnknown(value.terminals, [...SAFETY_TERMINALS], '/terminals');
  const terminals = {} as Record<SafetyTerminal, TerminalPolicy>;
  for (const terminal of SAFETY_TERMINALS) {
    if (value.terminals[terminal] === undefined) {
      invalid(`/terminals/${terminal}`, `缺少 ${terminal} 终端策略`);
    }
    terminals[terminal] = normalizeTerminal(terminal, value.terminals[terminal], `/terminals/${terminal}`);
  }
  return { version: SAFETY_POLICY_VERSION, allow_system_keys: value.allow_system_keys, terminals };
}

/** Parse a persisted JSON record; corrupt/legacy values fall back to config baseline. */
export function parsePersistedSafetyPolicy(rawJson: string | undefined): PersistedSafetyPolicy | null {
  if (typeof rawJson !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!isPlainObject(parsed) || parsed.version !== SAFETY_POLICY_VERSION) return null;
    const { version: _version, ...rest } = parsed;
    return normalizeSafetyPolicy(rest);
  } catch {
    return null;
  }
}

class CompiledRuntimeSafety {
  private current: PersistedSafetyPolicy;
  private customized = false;
  private allowSystemKeysValue: boolean;
  private android: CompiledTerminal = { whitelist: new Set(), blacklist: new Set() };
  private ios: CompiledTerminal = { whitelist: new Set(), blacklist: new Set() };
  private web: CompiledOrigins = { whitelist: [], blacklist: [] };

  constructor(private readonly config: ResolvedConfig) {
    this.current = this.baseline();
    this.allowSystemKeysValue = this.config.safety.allow_system_keys;
    this.compile();
  }

  private baseline(): PersistedSafetyPolicy {
    const packages = [...this.config.safety.allowed_packages].sort();
    const origins = [...this.config.safety.allowed_origins].sort();
    return {
      version: SAFETY_POLICY_VERSION,
      allow_system_keys: this.config.safety.allow_system_keys,
      terminals: {
        android: { whitelist: [...packages], blacklist: [] },
        web: { whitelist: [...origins], blacklist: [] },
        ios: { whitelist: [...packages], blacklist: [] },
      },
    };
  }

  private compile(): void {
    const compilePackages = (value: TerminalPolicy): CompiledTerminal => ({
      whitelist: new Set(value.whitelist),
      blacklist: new Set(value.blacklist),
    });
    const compileOrigins = (value: TerminalPolicy): CompiledOrigins => ({
      whitelist: parseOrigins(value.whitelist, ['persisted', 'whitelist']).parsed,
      blacklist: parseOrigins(value.blacklist, ['persisted', 'blacklist']).parsed,
    });
    this.android = compilePackages(this.current.terminals.android);
    this.ios = compilePackages(this.current.terminals.ios);
    this.web = compileOrigins(this.current.terminals.web);
    this.allowSystemKeysValue = this.current.allow_system_keys;
  }

  get isCustomized(): boolean {
    return this.customized;
  }

  async hydrate(stateStore: StateStorePort): Promise<void> {
    const record = await stateStore.transaction((tx) => tx.workbenchSettings.get(SAFETY_POLICY_SETTING_KEY));
    const parsed = record === null ? null : parsePersistedSafetyPolicy(record.value_json);
    if (parsed === null) {
      this.current = this.baseline();
      this.customized = false;
    } else {
      this.current = parsed;
      this.customized = true;
    }
    this.compile();
  }

  snapshot(): SafetyPolicyView {
    return { ...clonePolicy(this.current), customized: this.customized };
  }

  replace(input: unknown): SafetyPolicyView {
    return this.applyNormalized(normalizeSafetyPolicy(input));
  }

  applyNormalized(normalized: PersistedSafetyPolicy): SafetyPolicyView {
    this.current = clonePolicy(normalized);
    this.customized = true;
    this.compile();
    return this.snapshot();
  }

  reset(): SafetyPolicyView {
    this.current = this.baseline();
    this.customized = false;
    this.compile();
    return this.snapshot();
  }

  allowSystemKeys(): boolean {
    return this.allowSystemKeysValue;
  }

  isPackageAllowed(terminal: 'android' | 'ios', pkg: string | null): boolean {
    if (pkg === null || pkg.length === 0) return false;
    const table = terminal === 'ios' ? this.ios : this.android;
    if (table.blacklist.has(pkg)) return false;
    // 白名单为空时视为无限制（黑名单仍优先拦截）：仅配置黑名单不会把
    // 其他应用全部拒绝；配置了白名单则只放行其中未被黑名单覆盖的条目。
    if (table.whitelist.size === 0) return true;
    return table.whitelist.has(pkg);
  }

  /** 显式黑名单命中与普通未授权区分，供提示/快捷白名单避免无效操作。 */
  isPackageBlacklisted(terminal: 'android' | 'ios', pkg: string | null): boolean {
    if (pkg === null || pkg.length === 0) return false;
    return (terminal === 'ios' ? this.ios : this.android).blacklist.has(pkg);
  }

  /** 是否显式配置了包白名单（空白名单表示无限制，而非禁止全部）。 */
  hasPackageWhitelist(terminal: 'android' | 'ios'): boolean {
    return (terminal === 'ios' ? this.ios : this.android).whitelist.size > 0;
  }

  isOriginAllowed(rawUrl: string): boolean {
    if (rawUrl === 'about:blank') return true;
    // 白名单为空只解除来源范围限制，不解除协议/凭据安全边界；与静态配置
    // 辅助函数共用同一解析器，避免两处判定漂移。
    const parsed = parseConcreteHttpUrl(rawUrl);
    if (parsed === null) return false;
    // 黑名单优先：即使同一来源/通配规则也在白名单中，命中黑名单一律拒绝。
    if (originMatchesParsedUrl(this.web.blacklist, parsed)) return false;
    // 与包白名单一致：未配置任何允许来源时视为无限制，而不是全体拒绝。
    if (this.web.whitelist.length === 0) return true;
    return originMatchesParsedUrl(this.web.whitelist, parsed);
  }

  /** 终端黑白名单均为空时表示无限制，供工作台展示与策略说明使用。 */
  isTerminalUnrestricted(terminal: SafetyTerminal): boolean {
    if (terminal === 'web') return this.web.whitelist.length === 0 && this.web.blacklist.length === 0;
    const table = terminal === 'ios' ? this.ios : this.android;
    return table.whitelist.size === 0 && table.blacklist.size === 0;
  }

  /** Whitelisted Android packages that are not shadowed by the blacklist. */
  allowedAndroidPackages(): string[] {
    return [...this.android.whitelist].filter((pkg) => !this.android.blacklist.has(pkg));
  }

  /**
   * Whitelisted iOS bundle identifiers that are not shadowed by the blacklist。
   * Appium 发现阶段可能拿不到前台 bundle，无显式选择器时用唯一允许项做默认绑定。
   */
  allowedIosPackages(): string[] {
    return [...this.ios.whitelist].filter((pkg) => !this.ios.blacklist.has(pkg));
  }
}

const REGISTRY = new WeakMap<ResolvedConfig, CompiledRuntimeSafety>();

/**
 * One shared runtime safety instance per resolved config object. Adapters,
 * SafetyPolicy and the engine receive the same frozen config reference, so a
 * policy edit persisted through the workbench immediately applies to all of
 * them without mutating the immutable startup config snapshot.
 */
export function runtimeSafetyFor(config: ResolvedConfig): CompiledRuntimeSafety {
  let instance = REGISTRY.get(config);
  if (instance === undefined) {
    instance = new CompiledRuntimeSafety(config);
    REGISTRY.set(config, instance);
  }
  return instance;
}

export type RuntimeSafety = CompiledRuntimeSafety;

/**
 * 将完整的安全策略快照持久化到 workbench_settings，并立即应用到共享
 * RuntimeSafety（SafetyPolicy 与各适配器同步读取）。工作台保存和需要用户
 * 显式确认的授权流程共用这一条写路径，避免两处事务/修订号语义漂移。
 */
export async function persistSafetyPolicy(input: {
  stateStore: StateStorePort;
  config: ResolvedConfig;
  policy: PersistedSafetyPolicy;
  now_ms: number;
  principal: string;
}): Promise<SafetyPolicyView> {
  const normalized = clonePolicy(input.policy);
  await input.stateStore.transaction((tx) => {
    const existing = tx.workbenchSettings.get(SAFETY_POLICY_SETTING_KEY);
    tx.workbenchSettings.put({
      setting_key: SAFETY_POLICY_SETTING_KEY,
      value_json: JSON.stringify(normalized),
      revision: existing === null ? 1 : existing.revision + 1,
      updated_at: input.now_ms,
      updated_by: input.principal.slice(0, 256),
    });
  });
  return runtimeSafetyFor(input.config).applyNormalized(normalized);
}
