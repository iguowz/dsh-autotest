import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/validate-config.js';
import { AutomationError } from '../../src/contracts/errors.js';
import type {
  CapabilityName,
  TargetDescriptor,
  TargetKind,
  TargetScope,
  Transport,
} from '../../src/contracts/types.js';
import {
  SafetyPolicy,
  assertPolicyAllowed,
  type PolicyDecision,
  type PolicyFacts,
} from '../../src/core/safety-policy.js';

const ROOT = path.parse(process.cwd()).root;
const APK_BASE = path.join(ROOT, 'dsh-auto-apk-fixtures');
const APK_DIR = path.join(APK_BASE, 'apks');
const APK_PATH = path.join(APK_DIR, 'app.apk');

function makeTarget(
  kind: TargetKind,
  opts: {
    scope?: TargetScope;
    status?: TargetDescriptor['status'];
    metadata?: TargetDescriptor['metadata'];
  } = {},
): TargetDescriptor {
  const transport: Transport =
    kind === 'web' ? 'playwright' : kind === 'webview' ? 'cdp' : kind === 'ios' ? 'appium' : 'adb';
  return {
    target_id: 'target-1',
    kind,
    transport,
    status: opts.status ?? 'ready',
    capabilities: ['ui_tree'],
    scope: opts.scope ?? {},
    ...(opts.metadata !== undefined ? { metadata: opts.metadata } : {}),
  };
}

function expectDeny(decision: PolicyDecision, reason: string): void {
  expect(decision.allow).toBe(false);
  if (decision.allow) return;
  expect(decision.error_code).toBe('PERMISSION_DENIED');
  expect(decision.reason).toBe(reason);
  expect(typeof decision.message).toBe('string');
  expect(decision.message.length).toBeGreaterThan(0);
}

function expectAllow(decision: PolicyDecision): void {
  expect(decision).toEqual({ allow: true });
}

function policyError(fn: () => void, code: string, details?: Record<string, unknown>): AutomationError {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(AutomationError);
  const error = thrown as AutomationError;
  expect(error.safe.code).toBe(code);
  if (details) {
    for (const [key, value] of Object.entries(details)) expect(error.safe.details?.[key]).toEqual(value);
  }
  return error;
}

const denyAll = validateConfig({});
const allowedCfg = validateConfig({
  safety: {
    allowed_packages: ['com.example.app'],
    allowed_origins: ['https://example.com', 'http://localhost:8080', 'https://*.allowed.test'],
    allow_system_keys: false,
  },
});
const allowedPolicy = new SafetyPolicy(allowedCfg);

describe('SafetyPolicy default deny and target attach', () => {
  const policy = new SafetyPolicy(denyAll);

  it('denies Android attach when allowed_packages is empty by default', () => {
    expectDeny(
      policy.checkAttach(makeTarget('android', { scope: { package: 'com.example.app' } })),
      'package_not_allowed',
    );
    expectDeny(policy.checkAttach(makeTarget('android')), 'package_not_allowed');
    expectDeny(
      policy.checkAttach(makeTarget('android'), { foreground_app: 'com.example.app' }),
      'package_not_allowed',
    );
    expectDeny(
      policy.checkAttach(makeTarget('ios', { scope: { app: 'com.example.app' } })),
      'package_not_allowed',
    );
  });

  it('denies web and webview attach when allowed_origins is empty, except about:blank web', () => {
    expectDeny(
      policy.checkAttach(makeTarget('web', { scope: { origin: 'https://example.com' } })),
      'origin_not_allowed',
    );
    expectDeny(policy.checkAttach(makeTarget('web')), 'origin_not_allowed');
    expectDeny(
      policy.checkAttach(
        makeTarget('webview', { scope: { package: 'com.example.app', origin: 'https://example.com' } }),
      ),
      'package_not_allowed',
    );
    expectAllow(policy.checkAttach(makeTarget('web', { scope: { origin: 'about:blank' } })));
    expectAllow(policy.checkAttach(makeTarget('web'), { url: 'about:blank' }));
    expectDeny(
      policy.checkAttach(makeTarget('web', { scope: { origin: 'about:blank#x' } })),
      'origin_not_allowed',
    );
    expectDeny(policy.checkAttach(makeTarget('android', { status: 'unauthorized' })), 'device_unauthorized');
  });

  it('allows Android attach only for an allowed effective package', () => {
    expectAllow(allowedPolicy.checkAttach(makeTarget('android', { scope: { package: 'com.example.app' } })));
    expectAllow(allowedPolicy.checkAttach(makeTarget('android', { scope: { app: 'com.example.app' } })));
    expectAllow(
      allowedPolicy.checkAttach(makeTarget('android', { metadata: { package: 'com.example.app' } })),
    );
    expectAllow(
      allowedPolicy.checkAttach(makeTarget('android', { scope: { package: 'com.other.app' } }), {
        foreground_app: 'com.example.app',
      }),
    );
    expectDeny(
      allowedPolicy.checkAttach(makeTarget('android', { scope: { package: 'com.example.app' } }), {
        foreground_app: 'com.other.app',
      }),
      'package_not_allowed',
    );
    expectDeny(
      allowedPolicy.checkAttach(makeTarget('android', { scope: { package: 'com.other.app' } })),
      'package_not_allowed',
    );
    expectDeny(
      allowedPolicy.checkAttach(
        makeTarget('android', { scope: { package: 'com.example.app' }, status: 'unauthorized' }),
      ),
      'device_unauthorized',
    );
    expectDeny(
      allowedPolicy.checkAttach(
        makeTarget('android', { scope: { package: 'com.example.app' }, status: 'unavailable' }),
      ),
      'target_unavailable',
    );
    expectAllow(
      allowedPolicy.checkAttach(
        makeTarget('android', { scope: { package: 'com.example.app' }, status: 'busy' }),
      ),
    );
  });

  it('checks allowed origins for web attach including facts overrides and non-http schemes', () => {
    expectAllow(allowedPolicy.checkAttach(makeTarget('web', { scope: { origin: 'https://example.com' } })));
    expectAllow(
      allowedPolicy.checkAttach(makeTarget('web', { scope: { origin: 'https://example.com/path?x=1' } })),
    );
    expectAllow(
      allowedPolicy.checkAttach(makeTarget('web', { scope: { origin: 'https://sub.allowed.test' } })),
    );
    expectAllow(
      allowedPolicy.checkAttach(makeTarget('web', { metadata: { url_origin: 'https://example.com' } })),
    );
    expectAllow(
      allowedPolicy.checkAttach(makeTarget('web', { scope: { origin: 'https://evil.test' } }), {
        url: 'https://example.com/a',
      }),
    );
    const facts: PolicyFacts = { url: 'https://evil.test/' };
    expectDeny(
      allowedPolicy.checkAttach(makeTarget('web', { scope: { origin: 'https://example.com' } }), facts),
      'origin_not_allowed',
    );
    expectDeny(
      allowedPolicy.checkAttach(makeTarget('web'), { origin: 'https://evil.test' }),
      'origin_not_allowed',
    );
    expectDeny(
      allowedPolicy.checkAttach(makeTarget('web', { scope: { origin: 'file:///etc/passwd' } })),
      'origin_not_allowed',
    );
    expectDeny(
      allowedPolicy.checkAttach(makeTarget('web', { scope: { origin: 'javascript:alert(1)' } })),
      'origin_not_allowed',
    );
    expectDeny(
      allowedPolicy.checkAttach(makeTarget('web', { scope: { origin: 'chrome://settings' } })),
      'origin_not_allowed',
    );
    expectDeny(
      allowedPolicy.checkAttach(
        makeTarget('web', { status: 'unauthorized', scope: { origin: 'about:blank' } }),
      ),
      'device_unauthorized',
    );
  });

  it('requires both an allowed host package and an allowed origin for WebView attach', () => {
    expectAllow(
      allowedPolicy.checkAttach(
        makeTarget('webview', { scope: { package: 'com.example.app', origin: 'https://example.com' } }),
      ),
    );
    expectAllow(
      allowedPolicy.checkAttach(
        makeTarget('webview', {
          scope: { app: 'com.example.app' },
          metadata: { url_origin: 'https://example.com' },
        }),
      ),
    );
    expectDeny(
      allowedPolicy.checkAttach(
        makeTarget('webview', { scope: { package: 'com.other.app', origin: 'https://example.com' } }),
      ),
      'package_not_allowed',
    );
    expectDeny(
      allowedPolicy.checkAttach(makeTarget('webview', { scope: { package: 'com.example.app' } })),
      'origin_not_allowed',
    );
    expectDeny(
      allowedPolicy.checkAttach(
        makeTarget('webview', { scope: { package: 'com.example.app', origin: 'https://evil.test' } }),
      ),
      'origin_not_allowed',
    );
    expectDeny(
      allowedPolicy.checkAttach(
        makeTarget('webview', { scope: { package: 'com.example.app', origin: 'https://example.com' } }),
        { url: 'https://evil.test/' },
      ),
      'origin_not_allowed',
    );
    expectDeny(
      allowedPolicy.checkAttach(
        makeTarget('webview', { scope: { package: 'com.example.app', origin: 'file:///x' } }),
      ),
      'origin_not_allowed',
    );
  });

  it('assertPolicyAllowed throws a structured PERMISSION_DENIED only for denied decisions', () => {
    const denied = allowedPolicy.checkAttach(makeTarget('android', { scope: { package: 'com.evil.app' } }));
    const error = policyError(() => assertPolicyAllowed(denied), 'PERMISSION_DENIED', {
      reason: 'package_not_allowed',
    });
    expect(error.safe.retryable).toBe(false);
    expect(() => assertPolicyAllowed({ allow: true })).not.toThrow();
  });

  it('names the blocked foreground package and gives an actionable allowlist hint', () => {
    const denied = allowedPolicy.checkAttach(
      makeTarget('android', { scope: { package: 'tv.danmaku.bili' } }),
    );
    expect(denied).toMatchObject({
      allow: false,
      reason: 'package_not_allowed',
      details: { package: 'tv.danmaku.bili' },
    });
    if (denied.allow) throw new Error('expected denial');
    expect(denied.message).toContain('tv.danmaku.bili');

    const error = policyError(() => assertPolicyAllowed(denied), 'PERMISSION_DENIED', {
      reason: 'package_not_allowed',
      package: 'tv.danmaku.bili',
    });
    expect(error.safe.message).toContain('tv.danmaku.bili');
    expect(error.safe.hint).toContain('allowed_packages');
    expect(error.safe.hint).toContain('切换到已允许的应用');

    // 动作层同样带上实际被拒绝的包名，供 UI 在切换应用后展示具体原因。
    const actionDenied = allowedPolicy.checkAction(
      makeTarget('android', { scope: { package: 'com.example.app' } }),
      'swipe',
      {},
      { foreground_app: 'tv.danmaku.bili' },
    );
    expect(actionDenied).toMatchObject({
      allow: false,
      reason: 'package_not_allowed',
      details: { package: 'tv.danmaku.bili' },
    });
  });
});

describe('SafetyPolicy action checks', () => {
  it('rechecks the current Android package and WebView host package for every action', () => {
    expectDeny(
      allowedPolicy.checkAction(makeTarget('android', { scope: { package: 'com.other.app' } }), 'click', {}),
      'package_not_allowed',
    );
    expectAllow(
      allowedPolicy.checkAction(
        makeTarget('android', { scope: { package: 'com.example.app' } }),
        'click',
        {},
      ),
    );
    expectDeny(
      allowedPolicy.checkAction(
        makeTarget('android', { scope: { package: 'com.example.app' } }),
        'click',
        {},
        { foreground_app: 'com.other.app' },
      ),
      'package_not_allowed',
    );
    expectDeny(
      allowedPolicy.checkAction(
        makeTarget('webview', { scope: { package: 'com.other.app', origin: 'https://example.com' } }),
        'click',
        {},
      ),
      'package_not_allowed',
    );
    expectAllow(
      allowedPolicy.checkAction(
        makeTarget('webview', { scope: { package: 'com.example.app', origin: 'https://example.com' } }),
        'click',
        {},
      ),
    );
  });

  it('rechecks the current web origin for actions and allows about:blank', () => {
    expectAllow(
      allowedPolicy.checkAction(makeTarget('web', { scope: { origin: 'https://example.com' } }), 'click', {}),
    );
    expectAllow(
      allowedPolicy.checkAction(makeTarget('web', { scope: { origin: 'about:blank' } }), 'click', {}),
    );
    expectDeny(
      allowedPolicy.checkAction(
        makeTarget('web', { scope: { origin: 'https://example.com' } }),
        'click',
        {},
        { url: 'https://evil.test' },
      ),
      'origin_not_allowed',
    );
    expectDeny(
      allowedPolicy.checkAction(makeTarget('web', { scope: { origin: 'file:///etc/passwd' } }), 'click', {}),
      'origin_not_allowed',
    );
    expectAllow(allowedPolicy.checkAction(makeTarget('web'), 'click', {}));
  });

  it('checks package allow-list membership for launch, install and uninstall', () => {
    const android = makeTarget('android', { scope: { package: 'com.example.app' } });
    expectAllow(allowedPolicy.checkAction(android, 'launch', { package: 'com.example.app' }));
    expectDeny(
      allowedPolicy.checkAction(android, 'launch', { package: 'com.other.app' }),
      'package_not_allowed',
    );
    expectDeny(allowedPolicy.checkAction(android, 'launch', {}), 'package_not_allowed');
    expectDeny(allowedPolicy.checkAction(android, 'launch', { package: 42 }), 'package_not_allowed');
    expectDeny(
      allowedPolicy.checkAction(android, 'uninstall', { package: 'com.other.app' }),
      'package_not_allowed',
    );
    expectDeny(
      allowedPolicy.checkAction(android, 'uninstall', { package: 'com.example.app' }),
      'uninstall_disabled',
    );
    expectDeny(
      allowedPolicy.checkAction(android, 'install', { package: 'com.example.app', apk_path: APK_PATH }),
      'install_disabled',
    );
    const ios = makeTarget('ios', { scope: { package: 'com.example.app' } });
    expectAllow(allowedPolicy.checkAction(ios, 'launch', { package: 'com.example.app' }));
    expectDeny(allowedPolicy.checkAction(ios, 'launch', { package: 'com.other.app' }), 'package_not_allowed');
  });

  it('denies install unless enabled, configured with APK dirs, and the file is a safe .apk path', () => {
    const android = makeTarget('android', { scope: { package: 'com.example.app' } });
    const enabled = new SafetyPolicy(
      validateConfig({
        safety: { allowed_packages: ['com.example.app'], allow_install: true, allowed_apk_dirs: [APK_DIR] },
      }),
    );
    expectAllow(enabled.checkAction(android, 'install', { package: 'com.example.app', apk_path: APK_PATH }));
    expectAllow(
      enabled.checkAction(android, 'install', {
        package: 'com.example.app',
        apk_path: path.join(APK_DIR, 'App.APK'),
      }),
    );

    const noDirs = new SafetyPolicy(
      validateConfig({ safety: { allowed_packages: ['com.example.app'], allow_install: true } }),
    );
    expectDeny(
      noDirs.checkAction(android, 'install', { package: 'com.example.app', apk_path: APK_PATH }),
      'apk_dirs_not_configured',
    );
    expectDeny(
      enabled.checkAction(android, 'install', { package: 'com.other.app', apk_path: APK_PATH }),
      'package_not_allowed',
    );

    const badPaths: unknown[] = [
      undefined,
      42,
      '',
      'app.apk',
      './app.apk',
      path.join(APK_DIR, 'app.zip'),
      path.join(APK_DIR, 'app.apk.txt'),
      path.join(APK_DIR, '..', 'escape.apk'),
      `${APK_DIR}-evil${path.sep}app.apk`,
      path.join(APK_BASE, 'other.apk'),
      `${APK_DIR}${path.sep}evil.apk\u0000.png`,
    ];
    for (const apk_path of badPaths) {
      expectDeny(
        enabled.checkAction(android, 'install', { package: 'com.example.app', apk_path }),
        'apk_path_not_allowed',
      );
    }
    const twoDirs = new SafetyPolicy(
      validateConfig({
        safety: {
          allowed_packages: ['com.example.app'],
          allow_install: true,
          allowed_apk_dirs: [APK_DIR, path.join(APK_BASE, 'second')],
        },
      }),
    );
    expectAllow(
      twoDirs.checkAction(android, 'install', {
        package: 'com.example.app',
        apk_path: path.join(APK_BASE, 'second', 'nested', 'b.apk'),
      }),
    );
    expectDeny(
      twoDirs.checkAction(android, 'install', {
        package: 'com.example.app',
        apk_path: path.join(APK_BASE, 'second', '..', 'app.apk'),
      }),
      'apk_path_not_allowed',
    );
  });

  it('denies uninstall and system keys unless explicitly enabled', () => {
    const android = makeTarget('android', { scope: { package: 'com.example.app' } });
    expectDeny(
      allowedPolicy.checkAction(android, 'uninstall', { package: 'com.example.app' }),
      'uninstall_disabled',
    );
    expectDeny(allowedPolicy.checkAction(android, 'key', { key: 'enter' }), 'system_keys_disabled');
    expectDeny(allowedPolicy.checkAction(android, 'home', {}), 'system_keys_disabled');
    expectDeny(allowedPolicy.checkAction(android, 'back', {}), 'system_keys_disabled');
    expectAllow(allowedPolicy.checkAction(android, 'click', {}));

    const enabled = new SafetyPolicy(
      validateConfig({
        safety: {
          allowed_packages: ['com.example.app'],
          allow_uninstall: true,
          allow_system_keys: true,
        },
      }),
    );
    expectAllow(enabled.checkAction(android, 'uninstall', { package: 'com.example.app' }));
    expectAllow(enabled.checkAction(android, 'key', { key: 'enter' }));
    expectAllow(enabled.checkAction(android, 'home', {}));
    expectAllow(enabled.checkAction(android, 'back', {}));
    expectDeny(
      enabled.checkAction(android, 'uninstall', { package: 'com.other.app' }),
      'package_not_allowed',
    );
  });

  it('restricts navigate to allowed http/https origins without userinfo', () => {
    const web = makeTarget('web', { scope: { origin: 'https://example.com' } });
    expectAllow(allowedPolicy.checkAction(web, 'navigate', { url: 'https://example.com/path?q=1#frag' }));
    expectAllow(allowedPolicy.checkAction(web, 'navigate', { url: 'http://localhost:8080/x' }));
    expectAllow(allowedPolicy.checkAction(web, 'navigate', { url: 'https://sub.allowed.test/x' }));
    expectAllow(allowedPolicy.checkAction(web, 'navigate', { url: 'https://example.com:443/x' }));

    for (const url of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,hi',
      'chrome://settings',
      'blob:https://example.com/uuid',
      'about:blank',
      'ftp://example.com/x',
    ]) {
      expectDeny(allowedPolicy.checkAction(web, 'navigate', { url }), 'scheme_not_allowed');
    }
    expectDeny(
      allowedPolicy.checkAction(web, 'navigate', { url: 'https://user:pass@example.com/' }),
      'url_credentials_not_allowed',
    );
    expectDeny(
      allowedPolicy.checkAction(web, 'navigate', { url: 'https://user@example.com/' }),
      'url_credentials_not_allowed',
    );
    for (const url of [
      'https://evil.test/',
      'http://example.com/',
      'https://example.com:8443/',
      'https://notexample.com/',
      'https://allowed.test/',
    ]) {
      expectDeny(allowedPolicy.checkAction(web, 'navigate', { url }), 'origin_not_allowed');
    }
    for (const url of ['', 'not a url', '//example.com/path', 42, null, 0]) {
      expectDeny(allowedPolicy.checkAction(web, 'navigate', { url }), 'url_not_allowed');
    }
    expectDeny(
      allowedPolicy.checkAction(web, 'navigate', { url: `https://example.com/${'a'.repeat(4096)}` }),
      'url_not_allowed',
    );
    expectDeny(allowedPolicy.checkAction(web, 'navigate', { url: undefined }), 'url_not_allowed');
    expectDeny(
      allowedPolicy.checkAction(makeTarget('web', { scope: { origin: 'https://evil.test' } }), 'navigate', {
        url: 'https://example.com/x',
      }),
      'origin_not_allowed',
    );
  });
});

describe('SafetyPolicy.requireCapability', () => {
  const policy = new SafetyPolicy(allowedCfg);

  it('returns silently when the required capability is present', () => {
    expect(() => policy.requireCapability(['ui_tree', 'screenshot'], 'ui_tree')).not.toThrow();
  });

  it('throws CAPABILITY_UNSUPPORTED with the missing capability in details', () => {
    const error = policyError(
      () => policy.requireCapability(['ui_tree'] as CapabilityName[], 'gesture'),
      'CAPABILITY_UNSUPPORTED',
      {
        capability: 'gesture',
      },
    );
    expect(error.safe.retryable).toBe(false);
    const withReason = policyError(
      () => policy.requireCapability([], 'gesture', { reason: 'platform_missing' }),
      'CAPABILITY_UNSUPPORTED',
      { capability: 'gesture', reason: 'platform_missing' },
    );
    expect(withReason.safe.retryable).toBe(false);
  });

  it('maps text actions to INPUT_UNSUPPORTED and WebView CDP to WEBVIEW_CDP_UNAVAILABLE', () => {
    const input = policyError(
      () => policy.requireCapability([], 'text_input', { textAction: true }),
      'INPUT_UNSUPPORTED',
      { reason: 'input_channel_unavailable' },
    );
    expect(input.safe.retryable).toBe(false);
    const inputReason = policyError(
      () => policy.requireCapability([], 'text_input', { textAction: true, reason: 'no_ime' }),
      'INPUT_UNSUPPORTED',
      { reason: 'no_ime' },
    );
    expect(inputReason.safe.retryable).toBe(false);

    const webview = policyError(
      () => policy.requireCapability([], 'webview_cdp', { unavailableCode: 'WEBVIEW_CDP_UNAVAILABLE' }),
      'WEBVIEW_CDP_UNAVAILABLE',
      { reason: 'cdp_unavailable' },
    );
    expect(webview.safe.retryable).toBe(false);
    const webviewReason = policyError(
      () =>
        policy.requireCapability([], 'webview_cdp', {
          unavailableCode: 'WEBVIEW_CDP_UNAVAILABLE',
          textAction: true,
          reason: 'debug_not_enabled',
        }),
      'WEBVIEW_CDP_UNAVAILABLE',
      { reason: 'debug_not_enabled' },
    );
    expect(webviewReason.safe.code).toBe('WEBVIEW_CDP_UNAVAILABLE');
    expect(() => policy.requireCapability(['webview_cdp'], 'webview_cdp')).not.toThrow();
  });
});
