import path from 'node:path';
import type { ResolvedConfig } from '../contracts/config.js';
import { AutomationError, type SafeDetail } from '../contracts/errors.js';
import type { ActionName, CapabilityName, TargetDescriptor } from '../contracts/types.js';
import { runtimeSafetyFor, type RuntimeSafety } from './runtime-safety.js';

export interface PolicyFacts {
  foreground_app?: string;
  origin?: string;
  url?: string;
}

export type PolicyDecision =
  | { allow: true }
  | {
      allow: false;
      error_code: 'PERMISSION_DENIED';
      reason: string;
      message: string;
      details?: Record<string, SafeDetail>;
    };

function deny(reason: string, message: string, details?: Record<string, SafeDetail>): PolicyDecision {
  return {
    allow: false,
    error_code: 'PERMISSION_DENIED',
    reason,
    message,
    ...(details ? { details } : {}),
  };
}

function targetUrl(target: TargetDescriptor, facts?: PolicyFacts): string | undefined {
  // srcdoc/空白页可能提供空字符串 URL；空值不能覆盖目标已登记的安全来源。
  const values = [facts?.url, facts?.origin, target.scope.origin, target.metadata?.url_origin];
  return values.find((value) => typeof value === 'string' && value.length > 0);
}

function effectivePackage(target: TargetDescriptor, facts?: PolicyFacts): string | undefined {
  return facts?.foreground_app ?? target.scope.package ?? target.scope.app ?? target.metadata?.package;
}

/**
 * Configuration snapshot policy shared by every transport and the CaseRunner.
 * It is synchronous and side-effect free; APK realpath/manifest verification is
 * performed in ActionExecutor before dispatch.
 */
export class SafetyPolicy {
  readonly config: ResolvedConfig;
  private readonly safety: RuntimeSafety;

  constructor(config: ResolvedConfig) {
    this.config = config;
    // 环境配置页保存的白/黑名单与系统键开关在运行时即时生效，读取共享
    // RuntimeSafety 而非冻结的启动配置快照；未自定义时行为与静态配置一致。
    this.safety = runtimeSafetyFor(config);
  }

  checkAttach(target: TargetDescriptor, facts?: PolicyFacts): PolicyDecision {
    if (target.status === 'unauthorized') {
      return deny('device_unauthorized', '目标未授权，不能 attach');
    }
    if (target.status !== 'ready' && target.status !== 'busy') {
      return deny('target_unavailable', '目标当前不可用');
    }
    if (target.kind === 'android' || target.kind === 'harmony') {
      const pkg = effectivePackage(target, facts);
      if (!pkg || !this.safety.isPackageAllowed('android', pkg)) {
        if (pkg && this.safety.isPackageBlacklisted('android', pkg)) {
          return deny('package_blacklisted', `当前前台包 ${pkg} 在黑名单中`, { package: pkg });
        }
        // 权限拒绝要带上真实前台包名，AutoTest 才能在切换应用后明确告诉
        // 操作者被白名单拦截的是哪个应用，而不是只显示泛化的“没有权限”。
        return deny(
          'package_not_allowed',
          pkg
            ? `当前前台包 ${pkg} 不在 allowed_packages 白名单内`
            : '当前前台包不在 allowed_packages 白名单内',
          pkg ? { package: pkg } : undefined,
        );
      }
      return { allow: true };
    }
    if (target.kind === 'webview') {
      const pkg = target.scope.package ?? target.scope.app ?? target.metadata?.package;
      if (!pkg || !this.safety.isPackageAllowed('android', pkg)) {
        if (pkg && this.safety.isPackageBlacklisted('android', pkg)) {
          return deny('package_blacklisted', `WebView 宿主包 ${pkg} 在黑名单中`, { package: pkg });
        }
        return deny(
          'package_not_allowed',
          pkg
            ? `WebView 宿主包 ${pkg} 不在 allowed_packages 白名单内`
            : 'WebView 宿主包不在 allowed_packages 白名单内',
          pkg ? { package: pkg } : undefined,
        );
      }
      const url = targetUrl(target, facts);
      if (!url) return deny('origin_not_allowed', 'WebView 页面来源未知或缺失');
      if (!this.safety.isOriginAllowed(url)) {
        return deny('origin_not_allowed', 'WebView 页面来源不在 allowed_origins 白名单内');
      }
      return { allow: true };
    }
    if (target.kind === 'web') {
      const url = targetUrl(target, facts);
      if (!url) return deny('origin_not_allowed', '页面来源未知或缺失');
      if (url !== 'about:blank' && !this.safety.isOriginAllowed(url)) {
        return deny('origin_not_allowed', '页面来源不在 allowed_origins 白名单内');
      }
      return { allow: true };
    }
    // iOS bundle identifiers use the same package allow-list semantics.
    const pkg = target.scope.package ?? target.scope.app ?? target.metadata?.package;
    if (!pkg) {
      // Appium 等 iOS 通道在发现阶段可能无法得知前台 bundle；终端完全未
      // 配置黑白名单时视同无限制（launch 等显式包操作仍会在 checkAction 校验），
      // 一旦配置了任一列表就必须由 selector 显式绑定后才能判定授权。
      if (this.safety.isTerminalUnrestricted('ios')) return { allow: true };
      return deny(
        'package_not_allowed',
        '应用标识未知；请使用 selector 绑定允许的 iOS Bundle ID（如 {"kind":"ios","app":"com.example.app"}）',
      );
    }
    if (!this.safety.isPackageAllowed('ios', pkg)) {
      if (pkg && this.safety.isPackageBlacklisted('ios', pkg)) {
        return deny('package_blacklisted', `应用标识 ${pkg} 在黑名单中`, { package: pkg });
      }
      return deny('package_not_allowed', `应用标识 ${pkg} 不在 allowed_packages 白名单内`, { package: pkg });
    }
    return { allow: true };
  }

  checkAction(
    target: TargetDescriptor,
    action: ActionName,
    params: Record<string, unknown>,
    facts?: PolicyFacts,
  ): PolicyDecision {
    const cfg = this.config;
    if (target.kind === 'android' || target.kind === 'harmony') {
      const pkg = effectivePackage(target, facts);
      if (!pkg || !this.safety.isPackageAllowed('android', pkg)) {
        if (pkg && this.safety.isPackageBlacklisted('android', pkg)) {
          return deny('package_blacklisted', `当前前台包 ${pkg} 在黑名单中`, { package: pkg });
        }
        return deny(
          'package_not_allowed',
          pkg
            ? `当前前台包 ${pkg} 不在 allowed_packages 白名单内`
            : '当前前台包不在 allowed_packages 白名单内',
          pkg ? { package: pkg } : undefined,
        );
      }
    }
    if (target.kind === 'webview') {
      const pkg = target.scope.package ?? target.scope.app ?? target.metadata?.package;
      if (!pkg || !this.safety.isPackageAllowed('android', pkg)) {
        if (pkg && this.safety.isPackageBlacklisted('android', pkg)) {
          return deny('package_blacklisted', `WebView 宿主包 ${pkg} 在黑名单中`, { package: pkg });
        }
        return deny(
          'package_not_allowed',
          pkg
            ? `WebView 宿主包 ${pkg} 不在 allowed_packages 白名单内`
            : 'WebView 宿主包不在 allowed_packages 白名单内',
          pkg ? { package: pkg } : undefined,
        );
      }
    }
    if (action === 'launch' || action === 'install' || action === 'uninstall') {
      const pkg = params.package;
      const terminal = target.kind === 'ios' ? 'ios' : 'android';
      if (typeof pkg !== 'string' || !this.safety.isPackageAllowed(terminal, pkg)) {
        if (typeof pkg === 'string' && this.safety.isPackageBlacklisted(terminal, pkg)) {
          return deny('package_blacklisted', `目标包 ${pkg} 在黑名单中`, { package: pkg });
        }
        return deny(
          'package_not_allowed',
          typeof pkg === 'string'
            ? `目标包 ${pkg} 不在 allowed_packages 白名单内`
            : '目标包不在 allowed_packages 白名单内',
          typeof pkg === 'string' ? { package: pkg } : undefined,
        );
      }
    }
    if (action === 'install') {
      if (!cfg.safety.allow_install) return deny('install_disabled', '安装能力未显式启用');
      if (cfg.safety.allowed_apk_dirs.length === 0) {
        return deny('apk_dirs_not_configured', '未配置 allowed_apk_dirs，安装被拒绝');
      }
      const apkPath = params.apk_path;
      if (
        typeof apkPath !== 'string' ||
        apkPath.length === 0 ||
        !path.isAbsolute(apkPath) ||
        apkPath.includes('\0')
      ) {
        return deny('apk_path_not_allowed', 'APK 路径必须是绝对路径');
      }
      const resolved = path.resolve(apkPath);
      if (!resolved.toLowerCase().endsWith('.apk')) {
        return deny('apk_path_not_allowed', '仅允许安装 .apk 文件');
      }
      const allowed = cfg.safety.allowed_apk_dirs.some((dir) => {
        const relative = path.relative(dir, resolved);
        return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative);
      });
      if (!allowed) return deny('apk_path_not_allowed', 'APK 路径不在 allowed_apk_dirs 允许目录内');
    }
    if (action === 'uninstall' && !cfg.safety.allow_uninstall) {
      return deny('uninstall_disabled', '卸载能力未显式启用');
    }
    if ((action === 'key' || action === 'home' || action === 'back') && !this.safety.allowSystemKeys()) {
      return deny('system_keys_disabled', '系统按键/导航键未显式启用');
    }
    if (action === 'navigate') {
      const rawUrl = params.url;
      if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 4096) {
        return deny('url_not_allowed', '导航 URL 非法');
      }
      let url: URL;
      try {
        url = new URL(rawUrl);
      } catch {
        return deny('url_not_allowed', '导航 URL 无法解析');
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return deny('scheme_not_allowed', 'v1 只允许 http/https 导航');
      }
      if (url.username !== '' || url.password !== '') {
        return deny('url_credentials_not_allowed', '导航 URL 不得包含凭据');
      }
      if (!this.safety.isOriginAllowed(rawUrl)) {
        return deny('origin_not_allowed', '导航目标来源不在 allowed_origins 白名单内');
      }
    }
    if (target.kind === 'web' || target.kind === 'webview') {
      // The current page origin must remain allowed for every action; actions
      // only run against already-authorized targets and capabilities.
      const url = targetUrl(target, facts);
      if (url && url !== 'about:blank' && !this.safety.isOriginAllowed(url)) {
        return deny('origin_not_allowed', '当前页面来源不在 allowed_origins 白名单内');
      }
    }
    return { allow: true };
  }

  /** Capability negotiation is shared by query/assert/act paths. */
  requireCapability(
    capabilities: readonly CapabilityName[],
    required: CapabilityName,
    opts: { textAction?: boolean; unavailableCode?: 'WEBVIEW_CDP_UNAVAILABLE'; reason?: string } = {},
  ): void {
    if (capabilities.includes(required)) return;
    if (opts.unavailableCode === 'WEBVIEW_CDP_UNAVAILABLE') {
      throw new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'WebView 调试能力当前不可用', {
        retryable: false,
        details: { reason: opts.reason ?? 'cdp_unavailable' },
      });
    }
    if (opts.textAction) {
      throw new AutomationError('INPUT_UNSUPPORTED', '当前通道不支持所请求的输入方式', {
        retryable: false,
        details: { reason: opts.reason ?? 'input_channel_unavailable' },
      });
    }
    throw new AutomationError('CAPABILITY_UNSUPPORTED', '当前通道不具备所需能力', {
      retryable: false,
      details: { capability: required, ...(opts.reason ? { reason: opts.reason } : {}) },
    });
  }
}

export function assertPolicyAllowed(decision: PolicyDecision): void {
  if (decision.allow) return;
  // 包/来源白名单等具体策略原因的可恢复提示由 AutomationError 按
  // details.reason 统一选择，适配器直接返回 not_applied 时也能复用。
  throw new AutomationError(decision.error_code, decision.message, {
    retryable: false,
    details: { reason: decision.reason, ...(decision.details ?? {}) },
  });
}
