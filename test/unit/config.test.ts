import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateConfig, defaultConfig, originAllowed } from '../../src/config/validate-config.js';
import { AutomationError } from '../../src/contracts/errors.js';
import type { ResolvedConfig } from '../../src/contracts/config.js';

function configError(raw: unknown, pointer: string | null): AutomationError {
  let thrown: unknown;
  try {
    validateConfig(raw);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(AutomationError);
  const error = thrown as AutomationError;
  expect(error.safe.code).toBe('CONFIG_INVALID');
  expect(error.safe.retryable).toBe(false);
  if (pointer === null) expect(error.safe.details?.pointer).toBeUndefined();
  else expect(error.safe.details?.pointer).toBe(pointer);
  return error;
}

const ROOT = path.parse(process.cwd()).root;
const APK_BASE = path.join(ROOT, 'dsh-auto-config-test');
const EVIDENCE_DIR = path.join(ROOT, 'dsh-auto-evidence-test');

describe('validateConfig defaults and freezing', () => {
  it('fills documented defaults for an empty configuration', () => {
    const cfg = validateConfig({});
    expect(cfg.tool_prefix).toBe('auto_');
    expect(cfg.humanize).toBe(true);
    expect(cfg.schema_version).toBe(1);
    expect(cfg.session).toEqual({
      idle_timeout_ms: 300_000,
      max_attach_per_target: 32,
      preview_ttl_ms: 60_000,
    });
    expect(cfg.targets.android).toEqual({
      adb_path: 'adb',
      default_timeout_ms: 10_000,
      screenrecord: false,
      webview_cdp: true,
      uiautomator2_resident: true,
      non_ascii_input: 'none',
      appium_url: 'http://127.0.0.1:4723',
    });
    expect(cfg.targets.web).toEqual({
      playwright: { browser: 'chromium', headless: true, device: null },
      cdp: { endpoint: null },
      default_timeout_ms: 10_000,
    });
    expect(cfg.targets.ios).toEqual({
      enabled: false,
      appium_url: 'http://127.0.0.1:4723',
      wda_url: 'http://127.0.0.1:8100',
      default_timeout_ms: 20_000,
    });
    expect(cfg.targets.uiautodev).toEqual({
      enabled: false,
      endpoint: 'http://127.0.0.1:33299',
      backend: 'auto',
      default_timeout_ms: 15_000,
    });
    expect(cfg.targets.uiautomator2).toEqual({
      enabled: false,
      device_port: 9008,
      default_timeout_ms: 15_000,
    });
    expect(
      validateConfig({
        targets: {
          uiautodev: {
            enabled: true,
            endpoint: 'http://127.0.0.1:33300',
            backend: 'uiautomator',
            default_timeout_ms: 5_000,
          },
        },
      }).targets.uiautodev,
    ).toEqual({
      enabled: true,
      endpoint: 'http://127.0.0.1:33300',
      backend: 'uiautomator',
      default_timeout_ms: 5_000,
    });
    configError({ targets: { uiautodev: { backend: 'invalid' } } }, '/targets/uiautodev/backend');
    configError(
      { targets: { uiautodev: { endpoint: 'http://example.com' } } },
      '/targets/uiautodev/endpoint',
    );
    expect(
      validateConfig({
        targets: {
          uiautomator2: { enabled: true, device_port: 9_009, default_timeout_ms: 8_000 },
        },
      }).targets.uiautomator2,
    ).toEqual({ enabled: true, device_port: 9_009, default_timeout_ms: 8_000 });
    configError({ targets: { uiautomator2: { device_port: 0 } } }, '/targets/uiautomator2/device_port');
    configError({ humanize: 'yes' }, '/humanize');
    // 启用慢适配器且未显式配置时放宽配对跨度默认；显式 stricter 配置不覆盖。
    expect(validateConfig({ targets: { uiautodev: { enabled: true } } }).frame.pair_max_span_ms).toBe(10_000);
    expect(validateConfig({ targets: { uiautomator2: { enabled: true } } }).frame.pair_max_span_ms).toBe(
      10_000,
    );
    expect(
      validateConfig({
        targets: { uiautodev: { enabled: true } },
        frame: { pair_max_span_ms: 1_500 },
      }).frame.pair_max_span_ms,
    ).toBe(1_500);
    expect(cfg.frame).toEqual({
      static_quiet_ms: 300,
      diff_threshold: 0.02,
      keep_latest: 1,
      max_image_bytes: 2_097_152,
      static_poll_interval_ms: 1_000,
      dynamic_interval_ms: 500,
      pair_max_span_ms: 10_000,
      max_inline_image_bytes: 524_288,
      preview_pair_interval_ms: 10_000,
    });
    expect(cfg.metrics).toEqual({
      default_interval_ms: 1_000,
      perf_interval_ms: 100,
      ring_capacity: 1_024,
      perf_ring_capacity: 256,
      max_window_ms: 86_400_000,
    });
    expect(cfg.safety).toEqual({
      allow_install: false,
      allow_uninstall: false,
      allow_system_keys: true,
      allow_shared_writes: false,
      allowed_packages: [],
      allowed_origins: [],
      redact_sensitive: true,
      allowed_apk_dirs: [],
      allow_adb_webview_fallback: false,
      sensitive_patterns: [],
    });
    expect(cfg.features).toEqual({ local_ai: false, target_explorer_ui: false, mcp_bridge: false });
    expect(cfg.local_ai).toEqual({
      provider: 'openai_compatible',
      endpoint: 'http://127.0.0.1:11434/v1',
      text_model: 'qwen2.5-7b-instruct',
      vision_model: 'qwen2.5-vl-7b',
      timeout_ms: 3_000,
      max_concurrency: 2,
      idle_unload_ms: 300_000,
      max_output_tokens: 512,
      cache_max_entries: 128,
      cache_max_bytes: 8 * 1024 * 1024,
      cache_ttl_ms: 1_800_000,
      allow_remote_endpoint: false,
      min_confidence: 0.6,
    });
    expect(cfg.evidence).toEqual({
      root_dir: '',
      retention_days: 14,
      max_total_mb: 512,
      max_run_bytes: 67_108_864,
    });
    expect(cfg.state).toEqual({ command_retention_ms: 86_400_000, command_max_entries: 10_000 });
    expect(cfg.ui.explorer).toEqual({
      thumbnail_fps: 8,
      full_preview_on_demand: true,
      max_targets_grid: 12,
      redact_sensitive: true,
    });
    expect(cfg.derived.allowed_origins).toEqual([]);
    expect(cfg.derived.redaction_policy_version).toMatch(/^redact-v1-[0-9a-f]{8}$/);
  });

  it('treats undefined and null input as an empty configuration', () => {
    const defaults = validateConfig({});
    expect(validateConfig(undefined)).toEqual(defaults);
    expect(validateConfig(null)).toEqual(defaults);
    expect(defaultConfig()).toEqual(defaults);
    expect(defaultConfig()).not.toBe(defaultConfig());
  });

  it('deep-freezes every returned layer and derived data', () => {
    const cfg = validateConfig({
      safety: { allowed_origins: ['https://example.com'], allowed_packages: ['com.example.app'] },
    });
    expect(Object.isFrozen(cfg)).toBe(true);
    expect(Object.isFrozen(cfg.session)).toBe(true);
    expect(Object.isFrozen(cfg.targets.android)).toBe(true);
    expect(Object.isFrozen(cfg.targets.web.playwright)).toBe(true);
    expect(Object.isFrozen(cfg.safety.allowed_packages)).toBe(true);
    expect(Object.isFrozen(cfg.safety.allowed_origins)).toBe(true);
    expect(Object.isFrozen(cfg.derived)).toBe(true);
    expect(Object.isFrozen(cfg.derived.allowed_origins)).toBe(true);
    expect(Object.isFrozen(cfg.derived.allowed_origins[0])).toBe(true);
    expect(Object.isFrozen(cfg.ui.explorer)).toBe(true);

    expect(() => {
      (cfg.safety as { allow_install: boolean }).allow_install = true;
    }).toThrow(TypeError);
    expect(() => {
      (cfg.session as { idle_timeout_ms: number }).idle_timeout_ms = 1;
    }).toThrow(TypeError);
    expect(() => {
      (cfg.safety.allowed_packages as string[]).push('com.other.app');
    }).toThrow(TypeError);
    expect(() => {
      (cfg.derived as { allowed_origins: unknown[] }).allowed_origins = [];
    }).toThrow(TypeError);
  });

  it('does not retain references to the raw input object', () => {
    const raw = { safety: { allowed_packages: ['com.example.app'] }, session: { idle_timeout_ms: 20_000 } };
    const cfg = validateConfig(raw);
    raw.safety.allowed_packages.push('com.evil.app');
    raw.session.idle_timeout_ms = 999_999;
    expect(cfg.safety.allowed_packages).toEqual(['com.example.app']);
    expect(cfg.session.idle_timeout_ms).toBe(20_000);
  });
});

describe('validateConfig playwright device emulation', () => {
  it('defaults to desktop (device null) and accepts safe device names', () => {
    expect(validateConfig({}).targets.web.playwright).toEqual({
      browser: 'chromium',
      headless: true,
      device: null,
    });
    for (const device of [
      'Pixel 7',
      'iPhone 13 Pro',
      'Galaxy Tab S4 landscape',
      'Nexus 5X',
      'Moto G4 (gen 1)+',
    ]) {
      expect(
        validateConfig({ targets: { web: { playwright: { device } } } }).targets.web.playwright.device,
      ).toBe(device);
    }
    // 边界长度 64 合法；65 由非法长度用例覆盖。
    const longest = 'D'.repeat(64);
    expect(
      validateConfig({ targets: { web: { playwright: { device: longest } } } }).targets.web.playwright.device,
    ).toBe(longest);
    // device 与显式的 cdp.endpoint=null（仍为 owned 启动）兼容。
    expect(
      validateConfig({
        targets: { web: { playwright: { device: 'Pixel 7' }, cdp: { endpoint: null } } },
      }).targets.web.playwright.device,
    ).toBe('Pixel 7');
  });

  it.each([
    ['number', 42],
    ['boolean', true],
    ['object', { name: 'Pixel 7' }],
    ['array', ['Pixel 7']],
    ['empty string', ''],
    ['too long', 'D'.repeat(65)],
    ['semicolon', 'Pixel 7; rm -rf /'],
    ['angle brackets', '<script>alert(1)</script>'],
    ['quote', 'Pixel "7"'],
    ['backtick', 'Pixel `7`'],
    ['newline', 'Pixel 7\n'],
    ['tab', 'Pixel\t7'],
    ['NUL', 'Pixel 7\u0000'],
    ['non-ascii', 'Pixel 7 手机'],
  ])('rejects invalid playwright device value: %s', (_label, device) => {
    configError({ targets: { web: { playwright: { device } } } }, '/targets/web/playwright/device');
  });

  it('rejects playwright device combined with an external cdp endpoint', () => {
    configError(
      {
        targets: {
          web: {
            playwright: { device: 'Pixel 7' },
            cdp: { endpoint: 'http://127.0.0.1:9222' },
          },
        },
      },
      '/targets/web/playwright/device',
    );
    // 未配置 device（null）时外部 CDP 仍然合法。
    expect(
      validateConfig({ targets: { web: { cdp: { endpoint: 'http://127.0.0.1:9222' } } } }).targets.web.cdp
        .endpoint,
    ).toBe('http://127.0.0.1:9222');
  });
});

describe('validateConfig rejects unknown fields and bad shapes with JSON pointers', () => {
  it.each([
    ['root', { unknown: true }, '/unknown'],
    ['session', { session: { bogus: 1 } }, '/session/bogus'],
    ['targets', { targets: { bogus: 1 } }, '/targets/bogus'],
    ['targets.android', { targets: { android: { bogus: 1 } } }, '/targets/android/bogus'],
    ['targets.web', { targets: { web: { bogus: 1 } } }, '/targets/web/bogus'],
    [
      'targets.web.playwright',
      { targets: { web: { playwright: { bogus: 1 } } } },
      '/targets/web/playwright/bogus',
    ],
    ['targets.web.cdp', { targets: { web: { cdp: { bogus: 1 } } } }, '/targets/web/cdp/bogus'],
    ['targets.ios', { targets: { ios: { bogus: 1 } } }, '/targets/ios/bogus'],
    ['frame', { frame: { bogus: 1 } }, '/frame/bogus'],
    ['metrics', { metrics: { bogus: 1 } }, '/metrics/bogus'],
    ['safety', { safety: { bogus: 1 } }, '/safety/bogus'],
    ['features', { features: { bogus: 1 } }, '/features/bogus'],
    ['local_ai', { local_ai: { bogus: 1 } }, '/local_ai/bogus'],
    ['evidence', { evidence: { bogus: 1 } }, '/evidence/bogus'],
    ['state', { state: { bogus: 1 } }, '/state/bogus'],
    ['ui', { ui: { bogus: 1 } }, '/ui/bogus'],
    ['ui.explorer', { ui: { explorer: { bogus: 1 } } }, '/ui/explorer/bogus'],
  ])('rejects unknown field at %s', (_label, raw, pointer) => {
    configError(raw, pointer);
  });

  it.each([
    ['root array', [], null],
    ['safety array', { safety: [] }, '/safety'],
    ['frame null', { frame: null }, '/frame'],
    ['session string', { session: 'nope' }, '/session'],
    ['targets.web.playwright array', { targets: { web: { playwright: [] } } }, '/targets/web/playwright'],
    ['session timeout string', { session: { idle_timeout_ms: '1000' } }, '/session/idle_timeout_ms'],
    ['frame threshold NaN', { frame: { diff_threshold: Number.NaN } }, '/frame/diff_threshold'],
    [
      'frame threshold Infinity',
      { frame: { diff_threshold: Number.POSITIVE_INFINITY } },
      '/frame/diff_threshold',
    ],
    ['safety flag non-boolean', { safety: { allow_install: 'yes' } }, '/safety/allow_install'],
    ['features flag non-boolean', { features: { local_ai: 1 } }, '/features/local_ai'],
    ['fps string', { ui: { explorer: { thumbnail_fps: '1' } } }, '/ui/explorer/thumbnail_fps'],
  ])('rejects bad shape: %s', (_label, raw, pointer) => {
    configError(raw, pointer);
  });
});

describe('validateConfig tool_prefix and range validation', () => {
  it.each(['', 'auto', 'Auto_', 'a-b_', '1auto_', '_auto', 'auto_ ', 'a'.repeat(24), 'a'.repeat(24) + '_'])(
    'rejects illegal tool_prefix %j',
    (prefix) => {
      configError({ tool_prefix: prefix }, '/tool_prefix');
    },
  );

  it('accepts legal tool_prefix values at the length boundary', () => {
    expect(validateConfig({ tool_prefix: 'a_' }).tool_prefix).toBe('a_');
    expect(validateConfig({ tool_prefix: 'auto_' }).tool_prefix).toBe('auto_');
    const longest = 'a' + 'b'.repeat(22) + '_';
    expect(longest).toHaveLength(24);
    expect(validateConfig({ tool_prefix: longest }).tool_prefix).toBe(longest);
  });

  it('rejects keep_latest other than exactly 1', () => {
    for (const value of [0, 2, -1, 10, '1', null]) {
      configError({ frame: { keep_latest: value } }, '/frame/keep_latest');
    }
    expect(validateConfig({ frame: { keep_latest: 1 } }).frame.keep_latest).toBe(1);
  });

  it('enforces thumbnail_fps bounds and rejects >15', () => {
    expect(validateConfig({ ui: { explorer: { thumbnail_fps: 15 } } }).ui.explorer.thumbnail_fps).toBe(15);
    expect(validateConfig({ ui: { explorer: { thumbnail_fps: 0.2 } } }).ui.explorer.thumbnail_fps).toBe(0.2);
    for (const fps of [15.000001, 20, 0.199999, 0, -1, Number.NaN]) {
      configError({ ui: { explorer: { thumbnail_fps: fps } } }, '/ui/explorer/thumbnail_fps');
    }
  });

  it('rejects disabling redaction at either layer', () => {
    configError({ safety: { redact_sensitive: false } }, '/safety/redact_sensitive');
    configError({ ui: { explorer: { redact_sensitive: false } } }, '/ui/explorer/redact_sensitive');
    configError({ safety: { redact_sensitive: 1 } }, '/safety/redact_sensitive');
  });

  it('enforces cross-field and numeric range constraints', () => {
    configError(
      { frame: { max_image_bytes: 65_536, max_inline_image_bytes: 65_537 } },
      '/frame/max_inline_image_bytes',
    );
    configError(
      { metrics: { default_interval_ms: 100, perf_interval_ms: 500 } },
      '/metrics/perf_interval_ms',
    );
    configError({ session: { idle_timeout_ms: 9_999 } }, '/session/idle_timeout_ms');
    configError({ session: { max_attach_per_target: 129 } }, '/session/max_attach_per_target');
    configError({ frame: { diff_threshold: 0.500001 } }, '/frame/diff_threshold');
    configError({ frame: { diff_threshold: -0.000001 } }, '/frame/diff_threshold');
    for (const browser of ['chrome', 'msedge', 'firefox', 'webkit']) {
      expect(
        validateConfig({ targets: { web: { playwright: { browser } } } }).targets.web.playwright.browser,
      ).toBe(browser);
    }
    configError(
      { targets: { web: { playwright: { browser: 'opera' } } } },
      '/targets/web/playwright/browser',
    );
    configError(
      {
        targets: { web: { cdp: { endpoint: 'http://127.0.0.1:9222' }, playwright: { browser: 'firefox' } } },
      },
      '/targets/web/playwright/browser',
    );
    configError({ targets: { android: { non_ascii_input: 'ime' } } }, '/targets/android/non_ascii_input');
    configError({ metrics: { ring_capacity: 63 } }, '/metrics/ring_capacity');
    configError({ local_ai: { max_concurrency: 9 } }, '/local_ai/max_concurrency');
    configError({ local_ai: { timeout_ms: 99 } }, '/local_ai/timeout_ms');
    configError({ local_ai: { timeout_ms: 180_001 } }, '/local_ai/timeout_ms');
    configError({ local_ai: { min_confidence: 1.01 } }, '/local_ai/min_confidence');
  });
});

describe('validateConfig endpoints and local_ai gating', () => {
  it('skips endpoint reachability when local_ai is disabled but still validates types', () => {
    expect(
      validateConfig({ local_ai: { endpoint: 'http://remote.example.test:11434/v1' } }).local_ai.endpoint,
    ).toBe('http://remote.example.test:11434/v1');
    expect(validateConfig({ local_ai: { endpoint: 'not-even-a-url' } }).local_ai.endpoint).toBe(
      'not-even-a-url',
    );
    configError({ local_ai: { endpoint: 123 } }, '/local_ai/endpoint');
    configError({ local_ai: { endpoint: '' } }, '/local_ai/endpoint');
    configError({ local_ai: { endpoint: 'x'.repeat(2049) } }, '/local_ai/endpoint');
    configError({ features: { local_ai: false }, local_ai: { timeout_ms: 1 } }, '/local_ai/timeout_ms');
    configError({ local_ai: { provider: 'ollama' } }, '/local_ai/provider');
  });

  it('enforces remote endpoint rules when local_ai is enabled', () => {
    configError(
      {
        features: { local_ai: true },
        local_ai: { endpoint: 'http://remote.example.test/v1', allow_remote_endpoint: true },
      },
      '/local_ai/endpoint',
    );
    configError(
      { features: { local_ai: true }, local_ai: { endpoint: 'https://remote.example.test/v1' } },
      '/local_ai/endpoint',
    );
    configError(
      {
        features: { local_ai: true },
        local_ai: { endpoint: 'https://user:pass@remote.example.test/v1', allow_remote_endpoint: true },
      },
      '/local_ai/endpoint',
    );
    configError(
      { features: { local_ai: true }, local_ai: { endpoint: 'ftp://127.0.0.1/v1' } },
      '/local_ai/endpoint',
    );
    configError(
      { features: { local_ai: true }, local_ai: { endpoint: 'http://127.0.0.1:11434/v1#fragment' } },
      '/local_ai/endpoint',
    );
    const remote = validateConfig({
      features: { local_ai: true },
      local_ai: { endpoint: 'https://remote.example.test/v1', allow_remote_endpoint: true },
    });
    expect(remote.local_ai.endpoint).toBe('https://remote.example.test/v1');
    const loopback = validateConfig({
      features: { local_ai: true },
      local_ai: { endpoint: 'http://localhost:11434/v1?mode=test' },
    });
    expect(loopback.local_ai.endpoint).toBe('http://localhost:11434/v1?mode=test');
    const ipv6 = validateConfig({
      features: { local_ai: true },
      local_ai: { endpoint: 'http://[::1]:11434/v1' },
    });
    expect(ipv6.local_ai.endpoint).toBe('http://[::1]:11434/v1');
  });

  it('rejects remote or non-loopback HTTP service endpoints', () => {
    configError(
      { targets: { android: { appium_url: 'http://10.0.0.8:4723' } } },
      '/targets/android/appium_url',
    );
    configError(
      { targets: { android: { appium_url: 'https://remote.example.test' } } },
      '/targets/android/appium_url',
    );
    configError(
      { targets: { ios: { appium_url: 'http://remote.example.test:4723' } } },
      '/targets/ios/appium_url',
    );
    configError({ targets: { ios: { wda_url: 'http://remote.example.test:8100' } } }, '/targets/ios/wda_url');
    configError(
      { targets: { web: { cdp: { endpoint: 'http://remote.example.test:9222' } } } },
      '/targets/web/cdp/endpoint',
    );
    configError(
      { targets: { android: { appium_url: 'http://127.0.0.1:4723/?x=1' } } },
      '/targets/android/appium_url',
    );
    configError(
      { targets: { android: { appium_url: 'http://user:pass@127.0.0.1:4723' } } },
      '/targets/android/appium_url',
    );
    configError(
      { targets: { android: { appium_url: 'ws://127.0.0.1:4723' } } },
      '/targets/android/appium_url',
    );
    expect(
      validateConfig({ targets: { web: { cdp: { endpoint: null } } } }).targets.web.cdp.endpoint,
    ).toBeNull();
    expect(
      validateConfig({ targets: { web: { cdp: { endpoint: 'http://127.0.0.1:9222' } } } }).targets.web.cdp
        .endpoint,
    ).toBe('http://127.0.0.1:9222');
  });
});

describe('validateConfig origins', () => {
  it.each([
    'http://*.example.com',
    'https://*.example.com/path',
    'https://*.example.com?x=1',
    'https://example.com:0',
    'https://example.com:65536',
    'https://example.com:',
    'ftp://example.com',
    'example.com',
    'https://',
    'https://exa_mple.com',
    'https://-bad.example.com',
    'https://a..example.com',
    'https://user@example.com',
    'https://user:pass@example.com',
    'https://example.com?x=1',
    'https://example.com#frag',
    ' https://example.com',
    'https://example.com/',
    '*.example.com',
    '',
  ])('rejects invalid allowed_origins entry %j', (origin) => {
    configError({ safety: { allowed_origins: [origin] } }, '/safety/allowed_origins/0');
  });

  it('rejects non-array, non-string entries, and oversized origin lists', () => {
    configError({ safety: { allowed_origins: 'https://example.com' } }, '/safety/allowed_origins');
    configError({ safety: { allowed_origins: [123] } }, '/safety/allowed_origins/0');
    configError({ safety: { allowed_origins: [null] } }, '/safety/allowed_origins/0');
    const many = Array.from({ length: 257 }, (_, i) => `https://s${i}.example.com`);
    configError({ safety: { allowed_origins: many } }, '/safety/allowed_origins');
  });

  it('normalizes, deduplicates, sorts, and parses valid origins', () => {
    const cfg = validateConfig({
      safety: {
        allowed_origins: [
          'https://Example.COM:443',
          'https://example.com',
          'http://example.com:80',
          'https://*.Example.com',
          'http://example.com:8080',
          'https://example.com:443',
          'https://*.example.com:8443',
        ],
      },
    });
    expect(cfg.safety.allowed_origins).toEqual([
      'http://example.com',
      'http://example.com:8080',
      'https://*.example.com',
      'https://*.example.com:8443',
      'https://example.com',
    ]);
    // The parsed derived list keeps first-occurrence order of the raw input.
    expect(cfg.derived.allowed_origins).toEqual([
      { scheme: 'https', host: 'example.com', port: 443, wildcard: false },
      { scheme: 'http', host: 'example.com', port: 80, wildcard: false },
      { scheme: 'https', host: 'example.com', port: 443, wildcard: true },
      { scheme: 'http', host: 'example.com', port: 8080, wildcard: false },
      { scheme: 'https', host: 'example.com', port: 8443, wildcard: true },
    ]);
    const max = Array.from({ length: 256 }, (_, i) => `https://s${i}.example.com`);
    expect(validateConfig({ safety: { allowed_origins: max } }).safety.allowed_origins).toHaveLength(256);
  });

  it('rejects origin host labels with edge hyphens (known defect)', () => {
    // DEFECT: parseOriginPattern checks startsWith/endsWith only on the whole
    // host and then only label length, so an internal label may start or end
    // with '-' even though it is not a valid DNS host.
    configError({ safety: { allowed_origins: ['https://bad-.example.com'] } }, '/safety/allowed_origins/0');
    configError({ safety: { allowed_origins: ['https://a.-bad.example.com'] } }, '/safety/allowed_origins/0');
  });
});

describe('originAllowed', () => {
  const cfg = validateConfig({
    safety: {
      allowed_origins: [
        'https://example.com',
        'http://example.com:8080',
        'https://*.example.com',
        'https://*.example.com:8443',
      ],
    },
  });

  it.each([
    'https://example.com',
    'https://example.com/',
    'https://example.com/any/path?q=1#frag',
    'https://example.com:443/x',
    'HTTPS://EXAMPLE.COM/X',
    'http://example.com:8080/x',
    'https://sub.example.com/x',
    'https://a.b.example.com',
    'https://sub.example.com:8443/x',
    'about:blank',
  ])('allows %s', (url) => {
    expect(originAllowed(cfg, url)).toBe(true);
  });

  it.each([
    'http://example.com/x',
    'http://example.com:80/x',
    'https://example.com:8443',
    'http://example.com:8081/x',
    'https://notexample.com',
    'https://example.com.evil.test',
    'https://sub.example.com.evil.test',
    'http://sub.example.com',
    'https://evil-example.com',
    'https://user:pass@example.com/',
    'https://user@example.com/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,hi',
    'blob:https://example.com/uuid',
    'ftp://example.com',
    'not a url',
    '',
    '//example.com/path',
  ])('denies %s', (url) => {
    expect(originAllowed(cfg, url)).toBe(false);
  });

  it('wildcard subdomains never match the apex or a different port', () => {
    const wildcard = validateConfig({ safety: { allowed_origins: ['https://*.example.com'] } });
    expect(originAllowed(wildcard, 'https://a.example.com')).toBe(true);
    expect(originAllowed(wildcard, 'https://a.b.example.com/path')).toBe(true);
    expect(originAllowed(wildcard, 'https://example.com')).toBe(false);
    expect(originAllowed(wildcard, 'https://example.com:443/x')).toBe(false);
    expect(originAllowed(wildcard, 'https://a.example.com:8443')).toBe(false);
    expect(originAllowed(wildcard, 'http://a.example.com')).toBe(false);
    expect(originAllowed(wildcard, 'https://badexample.com')).toBe(false);
  });

  it('treats the default empty origin list as unrestricted http/https but still rejects dangerous protocols', () => {
    const defaults = validateConfig({});
    expect(originAllowed(defaults, 'about:blank')).toBe(true);
    expect(originAllowed(defaults, 'https://example.com')).toBe(true);
    expect(originAllowed(defaults, 'http://example.com:8080/path')).toBe(true);
    expect(originAllowed(defaults, 'https://user:pass@example.com/')).toBe(false);
    expect(originAllowed(defaults, 'javascript:alert(1)')).toBe(false);
    expect(originAllowed(defaults, 'file:///etc/passwd')).toBe(false);
    expect(originAllowed(defaults, 'about:srcdoc')).toBe(false);
    expect(originAllowed(defaults, 'about:blank#frag')).toBe(false);
  });
});

describe('validateConfig packages, APK dirs, and sensitive patterns', () => {
  it('rejects invalid package names with indexed pointers', () => {
    const bad = [
      '',
      'com',
      'com.',
      '.com.example',
      '1com.example',
      'com..example',
      'com.example.',
      'com.example-app',
      'com.example app',
      'com/example',
      'com.example:1',
      'com.' + 'a'.repeat(125),
    ];
    for (const pkg of bad) configError({ safety: { allowed_packages: [pkg] } }, '/safety/allowed_packages/0');
    configError({ safety: { allowed_packages: 'com.example.app' } }, '/safety/allowed_packages');
    configError({ safety: { allowed_packages: [1] } }, '/safety/allowed_packages/0');
    configError(
      { safety: { allowed_packages: Array.from({ length: 257 }, (_, i) => `com.example.a${i}`) } },
      '/safety/allowed_packages',
    );
  });

  it('deduplicates and sorts valid package names', () => {
    const cfg = validateConfig({
      safety: { allowed_packages: ['org.example', 'com.b.app', 'com.a.app', 'com.b.app'] },
    });
    expect(cfg.safety.allowed_packages).toEqual(['com.a.app', 'com.b.app', 'org.example']);
  });

  it('requires absolute allowed_apk_dirs and rejects filesystem roots', () => {
    configError({ safety: { allowed_apk_dirs: ['relative/apks'] } }, '/safety/allowed_apk_dirs/0');
    configError({ safety: { allowed_apk_dirs: ['./apks'] } }, '/safety/allowed_apk_dirs/0');
    configError({ safety: { allowed_apk_dirs: [''] } }, '/safety/allowed_apk_dirs/0');
    configError({ safety: { allowed_apk_dirs: [ROOT] } }, '/safety/allowed_apk_dirs/0');
    configError({ safety: { allowed_apk_dirs: [`${APK_BASE}\u0000x`] } }, '/safety/allowed_apk_dirs/0');
    configError({ safety: { allowed_apk_dirs: [123] } }, '/safety/allowed_apk_dirs/0');
    configError({ safety: { allowed_apk_dirs: 'apks' } }, '/safety/allowed_apk_dirs');
    configError(
      { safety: { allowed_apk_dirs: Array.from({ length: 17 }, (_, i) => path.join(APK_BASE, `d${i}`)) } },
      '/safety/allowed_apk_dirs',
    );
  });

  it('normalizes, deduplicates, and sorts valid APK directories', () => {
    const a = path.join(APK_BASE, 'a');
    const b = path.join(APK_BASE, 'b');
    const cfg = validateConfig({ safety: { allowed_apk_dirs: [b, a, `${a}${path.sep}`] } });
    expect(cfg.safety.allowed_apk_dirs).toEqual([path.resolve(a), path.resolve(b)]);
    const max = Array.from({ length: 16 }, (_, i) => path.join(APK_BASE, `d${i}`));
    expect(validateConfig({ safety: { allowed_apk_dirs: max } }).safety.allowed_apk_dirs).toHaveLength(16);
  });

  it('rejects sensitive patterns with bad regex, duplicate names, or bad fields', () => {
    configError(
      { safety: { sensitive_patterns: [{ name: 'bad', pattern: '(' }] } },
      '/safety/sensitive_patterns/0/pattern',
    );
    configError(
      { safety: { sensitive_patterns: [{ name: 'bad', pattern: '[a-' }] } },
      '/safety/sensitive_patterns/0/pattern',
    );
    configError(
      {
        safety: {
          sensitive_patterns: [
            { name: 'bad', pattern: 'x' },
            { name: 'bad', pattern: 'y' },
          ],
        },
      },
      '/safety/sensitive_patterns/1/name',
    );
    configError(
      { safety: { sensitive_patterns: [{ name: 'x', pattern: 'y', extra: 1 }] } },
      '/safety/sensitive_patterns/0/extra',
    );
    configError(
      { safety: { sensitive_patterns: [{ name: 'x', pattern: 'y', flags: 'g' }] } },
      '/safety/sensitive_patterns/0/flags',
    );
    configError(
      { safety: { sensitive_patterns: [{ name: 'x', pattern: 'y', flags: 'gi' }] } },
      '/safety/sensitive_patterns/0/flags',
    );
    configError(
      { safety: { sensitive_patterns: [{ name: '', pattern: 'y' }] } },
      '/safety/sensitive_patterns/0/name',
    );
    configError(
      { safety: { sensitive_patterns: [{ name: 'x'.repeat(65), pattern: 'y' }] } },
      '/safety/sensitive_patterns/0/name',
    );
    configError(
      { safety: { sensitive_patterns: [{ name: 'x', pattern: '' }] } },
      '/safety/sensitive_patterns/0/pattern',
    );
    configError(
      { safety: { sensitive_patterns: [{ name: 'x', pattern: 'p'.repeat(257) }] } },
      '/safety/sensitive_patterns/0/pattern',
    );
    configError({ safety: { sensitive_patterns: ['not-object'] } }, '/safety/sensitive_patterns/0');
    configError({ safety: { sensitive_patterns: [{ name: 'x' }] } }, '/safety/sensitive_patterns/0/pattern');
    configError({ safety: { sensitive_patterns: 'x' } }, '/safety/sensitive_patterns');
    configError(
      {
        safety: {
          sensitive_patterns: Array.from({ length: 33 }, (_, i) => ({ name: `p${i}`, pattern: `r${i}` })),
        },
      },
      '/safety/sensitive_patterns',
    );
  });

  it('accepts up to 32 valid patterns and folds them into redaction_policy_version', () => {
    const base = validateConfig({});
    const plain = validateConfig({
      safety: { sensitive_patterns: [{ name: 'emp', pattern: 'EMP-[0-9]{4}' }] },
    });
    const insensitive = validateConfig({
      safety: { sensitive_patterns: [{ name: 'emp', pattern: 'EMP-[0-9]{4}', flags: 'i' }] },
    });
    const again = validateConfig({
      safety: { sensitive_patterns: [{ name: 'emp', pattern: 'EMP-[0-9]{4}' }] },
    });
    expect(plain.safety.sensitive_patterns).toEqual([{ name: 'emp', pattern: 'EMP-[0-9]{4}' }]);
    expect(plain.derived.redaction_policy_version).toMatch(/^redact-v1-[0-9a-f]{8}$/);
    expect(plain.derived.redaction_policy_version).not.toBe(base.derived.redaction_policy_version);
    expect(insensitive.derived.redaction_policy_version).not.toBe(plain.derived.redaction_policy_version);
    expect(again.derived.redaction_policy_version).toBe(plain.derived.redaction_policy_version);
    const max = validateConfig({
      safety: {
        sensitive_patterns: Array.from({ length: 32 }, (_, i) => ({ name: `p${i}`, pattern: `r${i}` })),
      },
    });
    expect(max.safety.sensitive_patterns).toHaveLength(32);
  });
});

describe('validateConfig evidence root and misc boundaries', () => {
  it('validates evidence.root_dir as empty or a normalized explicit absolute directory', () => {
    configError({ evidence: { root_dir: 'relative/evidence' } }, '/evidence/root_dir');
    configError({ evidence: { root_dir: ROOT } }, '/evidence/root_dir');
    configError(
      { evidence: { root_dir: `${ROOT}${path.sep}a${path.sep}..${path.sep}b` } },
      '/evidence/root_dir',
    );
    configError({ evidence: { root_dir: `${EVIDENCE_DIR}\u0000` } }, '/evidence/root_dir');
    configError({ evidence: { root_dir: `${EVIDENCE_DIR}`.repeat(300) } }, '/evidence/root_dir');
    expect(validateConfig({ evidence: { root_dir: EVIDENCE_DIR } }).evidence.root_dir).toBe(
      path.resolve(EVIDENCE_DIR),
    );
    expect(validateConfig({ evidence: { root_dir: '' } }).evidence.root_dir).toBe('');
  });

  it('applies evidence and feature defaults and rejects bad overrides', () => {
    configError({ evidence: { retention_days: 0 } }, '/evidence/retention_days');
    configError({ evidence: { max_total_mb: 63 } }, '/evidence/max_total_mb');
    configError({ evidence: { max_run_bytes: 1_048_575 } }, '/evidence/max_run_bytes');
    configError({ features: { target_explorer_ui: 'true' } }, '/features/target_explorer_ui');
    configError({ ui: { explorer: { max_targets_grid: 33 } } }, '/ui/explorer/max_targets_grid');
    const cfg: ResolvedConfig = validateConfig({});
    expect(cfg.ui.explorer.full_preview_on_demand).toBe(true);
    expect(cfg.features.mcp_bridge).toBe(false);
  });
});
