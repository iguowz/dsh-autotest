import path from 'node:path';
import { AutomationError } from '../contracts/errors.js';
import { redactionPolicyVersion } from '../contracts/policy-version.js';
import { VALID_PACKAGE, VALID_TOOL_PREFIX } from '../contracts/constants.js';
import type { ResolvedConfig } from '../contracts/config.js';
import { deepFreeze, isFiniteNumber, isInteger, isPlainObject, jsonPointer } from '../core/canonical.js';

type RawConfig = Record<string, unknown>;

const DEFAULTS: RawConfig = {
  tool_prefix: 'auto_',
  // 默认模拟人工操作：元素点击在范围内随机落点、滑动走曲线路径；测试可关闭。
  humanize: true,
  session: { idle_timeout_ms: 300_000, max_attach_per_target: 32, preview_ttl_ms: 60_000 },
  targets: {
    android: {
      adb_path: 'adb',
      default_timeout_ms: 10_000,
      screenrecord: false,
      webview_cdp: true,
      // 真机实测 uiautomator dump 每次重启 Instrumentation 约 1.7s、screencap PNG
      // 约 2.1s；设备已有 uiautomator2 常驻服务时走 JSON-RPC 取树约 0.2~0.4s、
      // JPEG 截图约 0.2s。默认自动探测，不可用时无感回退纯 ADB。
      uiautomator2_resident: true,
      non_ascii_input: 'none',
      appium_url: 'http://127.0.0.1:4723',
    },
    web: {
      playwright: { browser: 'chromium', headless: true, device: null },
      cdp: { endpoint: null },
      default_timeout_ms: 10_000,
    },
    ios: {
      enabled: false,
      appium_url: 'http://127.0.0.1:4723',
      wda_url: 'http://127.0.0.1:8100',
      default_timeout_ms: 20_000,
    },
    uiautodev: {
      enabled: false,
      endpoint: 'http://127.0.0.1:33299',
      // 重页面（如 Bilibili 搜索/信息流）a11y 树可达 20s+，yadb 返回同一棵树
      // 仅约 2s；auto 优先 yadb，服务端不支持时自动回退 a11y。
      backend: 'auto',
      default_timeout_ms: 15_000,
    },
    uiautomator2: {
      enabled: false,
      device_port: 9008,
      default_timeout_ms: 15_000,
    },
    iphone_control: {
      enabled: false,
      command: 'iphone-control',
      args: ['mcp'],
      default_timeout_ms: 30_000,
    },
  },
  frame: {
    static_quiet_ms: 300,
    diff_threshold: 0.02,
    keep_latest: 1,
    max_image_bytes: 2_097_152,
    static_poll_interval_ms: 1_000,
    dynamic_interval_ms: 500,
    // ADB 真机一次截图+前后两次 UI dump 的配对跨度常见 3~4 秒；1500ms
    // 默认会让默认配置一直 span_exceeded、无法发布静止帧。配对仍强制
    // token/指纹一致，放宽的是允许的采集耗时上限而非跳过校验。
    pair_max_span_ms: 10_000,
    max_inline_image_bytes: 524_288,
    preview_pair_interval_ms: 10_000,
  },
  metrics: {
    default_interval_ms: 1_000,
    perf_interval_ms: 100,
    ring_capacity: 1_024,
    perf_ring_capacity: 256,
    // 设备性能趋势需要直接选择 12/24 小时；长期窗口由 MetricsRing 的有界
    // 聚合历史提供，不再把默认上限限制在 1 小时。
    max_window_ms: 86_400_000,
  },
  safety: {
    allow_install: false,
    allow_uninstall: false,
    // 系统按键/导航键是常用操控能力，默认允许；仍可通过
    // safety.allow_system_keys=false 或工作台安全策略显式关闭。
    allow_system_keys: true,
    allow_shared_writes: false,
    allowed_packages: [],
    allowed_origins: [],
    redact_sensitive: true,
    allowed_apk_dirs: [],
    allow_adb_webview_fallback: false,
    sensitive_patterns: [],
  },
  features: { local_ai: false, target_explorer_ui: false, mcp_bridge: false },
  local_ai: {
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
  },
  evidence: {
    root_dir: '',
    retention_days: 14,
    max_total_mb: 512,
    max_run_bytes: 67_108_864,
  },
  state: { command_retention_ms: 86_400_000, command_max_entries: 10_000 },
  ui: {
    explorer: {
      // 用户反馈 1 fps 刷新过慢：默认取文档允许的上限 5 fps，仍可通过配置降至
      // 0.2..5 内任意值；Client 最小 tick 200 ms 与此上限保持一致。
      thumbnail_fps: 8,
      full_preview_on_demand: true,
      max_targets_grid: 12,
      redact_sensitive: true,
    },
  },
};

const ROOT_KEYS = new Set(Object.keys(DEFAULTS));

function fail(pointer: readonly (string | number)[], message: string): never {
  const details: Record<string, string> = {};
  if (pointer.length > 0) details.pointer = jsonPointer(pointer);
  throw new AutomationError('CONFIG_INVALID', message, {
    retryable: false,
    hint: '修正插件配置并重启/重载插件',
    details,
  });
}

function expectObject(
  value: unknown,
  pointer: readonly (string | number)[],
  allowed: Set<string>,
): RawConfig {
  if (!isPlainObject(value)) fail(pointer, '配置项必须是普通对象');
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail([...pointer, key], '未知配置字段');
  }
  return value;
}

function mergeObject(
  defaults: RawConfig,
  raw: unknown,
  pointer: readonly (string | number)[],
  allowed: Set<string>,
): RawConfig {
  if (raw === undefined) return structuredClone(defaults);
  const object = expectObject(raw, pointer, allowed);
  const result: RawConfig = {};
  for (const key of allowed) {
    const defaultValue = defaults[key];
    const incoming = object[key];
    if (incoming === undefined) {
      result[key] = isPlainObject(defaultValue) ? structuredClone(defaultValue) : defaultValue;
      continue;
    }
    if (isPlainObject(defaultValue) && defaultValue !== null) {
      if (!isPlainObject(incoming)) fail([...pointer, key], '配置项必须是普通对象');
      result[key] = mergeObject(
        defaultValue,
        incoming,
        [...pointer, key],
        new Set(Object.keys(defaultValue)),
      );
    } else {
      result[key] = incoming;
    }
  }
  return result;
}

function bool(value: unknown, pointer: readonly (string | number)[]): boolean {
  if (typeof value !== 'boolean') fail(pointer, '配置项必须是布尔值');
  return value;
}

function int(value: unknown, pointer: readonly (string | number)[], min: number, max: number): number {
  if (!isInteger(value) || value < min || value > max) fail(pointer, `配置项必须是 ${min}..${max} 的整数`);
  return value;
}

function num(value: unknown, pointer: readonly (string | number)[], min: number, max: number): number {
  if (!isFiniteNumber(value) || value < min || value > max)
    fail(pointer, `配置项必须是 ${min}..${max} 的有限数值`);
  return value;
}

function str(
  value: unknown,
  pointer: readonly (string | number)[],
  opts: { min?: number; max: number; empty?: boolean },
): string {
  if (typeof value !== 'string') fail(pointer, '配置项必须是字符串');
  const min = opts.min ?? (opts.empty === false ? 1 : 0);
  if (value.length < min || value.length > opts.max)
    fail(pointer, `字符串长度必须在 ${min}..${opts.max} 之间`);
  return value;
}

/** Playwright 设备名允许的安全字符集：覆盖内置设备名（如 "Pixel 7"、"Galaxy Tab S4 landscape"），
 * 同时阻止控制字符/引号/路径分隔符等进入日志与错误详情。 */
const PLAYWRIGHT_DEVICE_NAME = /^[A-Za-z0-9 ._()+/\-\\]{1,64}$/;

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
}

function validateEndpoint(
  value: unknown,
  pointer: readonly (string | number)[],
  opts: { allowRemote: boolean; allowPath?: boolean; max?: number },
): string {
  const text = str(value, pointer, { max: opts.max ?? 2_048, empty: false });
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    fail(pointer, '端点 URL 非法');
  }
  if (url.username !== '' || url.password !== '') fail(pointer, '端点不得包含 userinfo');
  if (url.protocol !== 'https:' && url.protocol !== 'http:') fail(pointer, '端点只允许 https 或回环 http');
  if (!opts.allowPath && url.search !== '') fail(pointer, '端点不得包含 query');
  // fragment 对 HTTP 端点没有语义，且工作台端点设置保存也拒绝 hash；配置与
  // 热更新路径保持一致，避免静默接受带 #fragment 的端点。
  if (url.hash !== '') fail(pointer, '端点不得包含 hash');
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) fail(pointer, '非回环端点必须使用 https');
  if (!isLoopbackHost(url.hostname) && !opts.allowRemote) fail(pointer, '非回环端点未显式允许');
  return text;
}

export interface OriginPattern {
  scheme: 'http' | 'https';
  host: string;
  port: number;
  wildcard: boolean;
}

function parseOriginPattern(pattern: string, pointer: readonly (string | number)[]): OriginPattern {
  const match = /^(https?):\/\/(\*\.)?([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::(\d{1,5}))?$/.exec(
    pattern,
  );
  if (!match) fail(pointer, 'allowed_origins 项必须是 scheme://host[:port] 或 https://*.example.com');
  const scheme = match[1] as 'http' | 'https';
  const wildcard = match[2] !== undefined;
  const host = match[3]!.toLowerCase();
  if (wildcard && scheme !== 'https') fail(pointer, '通配源只允许 https');
  if (host.includes('..') || host.startsWith('-') || host.endsWith('-') || host.length > 253) {
    fail(pointer, 'origin host 非法');
  }
  if (
    host
      .split('.')
      .some(
        (label) => label.length === 0 || label.length > 63 || label.startsWith('-') || label.endsWith('-'),
      )
  ) {
    fail(pointer, 'origin host 非法');
  }
  let port = scheme === 'https' ? 443 : 80;
  if (match[4] !== undefined) {
    const p = Number(match[4]);
    if (!Number.isInteger(p) || p < 1 || p > 65535) fail(pointer, 'origin 端口必须在 1..65535');
    port = p;
  }
  return { scheme, host, port, wildcard };
}

export function parseOrigins(
  raw: unknown,
  pointer: readonly (string | number)[],
): {
  normalized: string[];
  parsed: OriginPattern[];
} {
  if (!Array.isArray(raw)) fail(pointer, 'allowed_origins 必须是字符串数组');
  if (raw.length > 256) fail(pointer, 'allowed_origins 最多 256 项');
  const normalized = new Set<string>();
  const parsed: OriginPattern[] = [];
  raw.forEach((item, index) => {
    if (typeof item !== 'string') fail([...pointer, index], 'allowed_origins 项必须是字符串');
    const origin = parseOriginPattern(item, [...pointer, index]);
    const portPart = origin.port === (origin.scheme === 'https' ? 443 : 80) ? '' : `:${origin.port}`;
    const key = `${origin.scheme}://${origin.wildcard ? '*.' : ''}${origin.host}${portPart}`;
    if (!normalized.has(key)) {
      normalized.add(key);
      parsed.push(origin);
    }
  });
  return { normalized: [...normalized], parsed };
}

/** Strictly validate, normalize, and freeze the complete plugin configuration. */
export function validateConfig(rawInput: unknown): ResolvedConfig {
  const raw = rawInput === undefined || rawInput === null ? {} : rawInput;
  const merged = mergeObject(DEFAULTS, raw, [], ROOT_KEYS) as RawConfig;
  const cfg = merged as unknown as ResolvedConfig;

  const prefix = str(cfg.tool_prefix, ['tool_prefix'], { max: 24, empty: false });
  if (!VALID_TOOL_PREFIX.test(prefix))
    fail(['tool_prefix'], 'tool_prefix 必须匹配 ^[a-z][a-z0-9_]*_$ 且长度不超过 24');
  merged.tool_prefix = prefix;
  cfg.humanize = bool(cfg.humanize, ['humanize']);

  cfg.session.idle_timeout_ms = int(
    cfg.session.idle_timeout_ms,
    ['session', 'idle_timeout_ms'],
    10_000,
    3_600_000,
  );
  cfg.session.max_attach_per_target = int(
    cfg.session.max_attach_per_target,
    ['session', 'max_attach_per_target'],
    1,
    128,
  );
  cfg.session.preview_ttl_ms = int(cfg.session.preview_ttl_ms, ['session', 'preview_ttl_ms'], 5_000, 600_000);

  const a = cfg.targets.android;
  a.adb_path = str(a.adb_path, ['targets', 'android', 'adb_path'], { max: 2_048, empty: false });
  if (a.adb_path.includes('\0')) fail(['targets', 'android', 'adb_path'], 'adb_path 不得包含 NUL');
  a.default_timeout_ms = int(
    a.default_timeout_ms,
    ['targets', 'android', 'default_timeout_ms'],
    1_000,
    120_000,
  );
  a.screenrecord = bool(a.screenrecord, ['targets', 'android', 'screenrecord']);
  a.webview_cdp = bool(a.webview_cdp, ['targets', 'android', 'webview_cdp']);
  a.uiautomator2_resident = bool(a.uiautomator2_resident, ['targets', 'android', 'uiautomator2_resident']);
  if (!['none', 'adb_keyboard', 'appium_uiautomator2'].includes(a.non_ascii_input)) {
    fail(['targets', 'android', 'non_ascii_input'], 'non_ascii_input 枚举非法');
  }
  a.appium_url = validateEndpoint(a.appium_url, ['targets', 'android', 'appium_url'], { allowRemote: false });

  const w = cfg.targets.web;
  if (!['chromium', 'chrome', 'msedge', 'firefox', 'webkit'].includes(w.playwright.browser))
    fail(['targets', 'web', 'playwright', 'browser'], 'browser 仅支持 chromium/chrome/msedge/firefox/webkit');
  w.playwright.headless = bool(w.playwright.headless, ['targets', 'web', 'playwright', 'headless']);
  // null 表示桌面 Chromium；非 null 时严格限制为安全的设备名，供 devices[name] 查找。
  if (w.playwright.device !== null) {
    w.playwright.device = str(w.playwright.device, ['targets', 'web', 'playwright', 'device'], {
      max: 64,
      empty: false,
    });
    if (!PLAYWRIGHT_DEVICE_NAME.test(w.playwright.device)) {
      fail(['targets', 'web', 'playwright', 'device'], 'playwright device 名称包含不安全字符');
    }
  }
  if (w.cdp.endpoint === null) {
    // null means launch an owned browser instead of connecting to an external one.
  } else {
    w.cdp.endpoint = validateEndpoint(w.cdp.endpoint, ['targets', 'web', 'cdp', 'endpoint'], {
      allowRemote: false,
    });
  }
  // 外部已启动浏览器的上下文归外部所有，无法保证 newContext 的设备参数生效；显式拒绝而非静默忽略。
  if (w.cdp.endpoint !== null && w.playwright.device !== null) {
    fail(
      ['targets', 'web', 'playwright', 'device'],
      'playwright device 仅支持自启动 Chromium，不能与 targets.web.cdp.endpoint 同时配置',
    );
  }
  if (w.cdp.endpoint !== null && !['chromium', 'chrome', 'msedge'].includes(w.playwright.browser)) {
    fail(['targets', 'web', 'playwright', 'browser'], '仅 Chromium/Chrome/Edge 支持外部 CDP endpoint');
  }
  w.default_timeout_ms = int(w.default_timeout_ms, ['targets', 'web', 'default_timeout_ms'], 1_000, 120_000);

  const ios = cfg.targets.ios;
  ios.enabled = bool(ios.enabled, ['targets', 'ios', 'enabled']);
  ios.appium_url = validateEndpoint(ios.appium_url, ['targets', 'ios', 'appium_url'], { allowRemote: false });
  ios.wda_url = validateEndpoint(ios.wda_url, ['targets', 'ios', 'wda_url'], { allowRemote: false });
  ios.default_timeout_ms = int(
    ios.default_timeout_ms,
    ['targets', 'ios', 'default_timeout_ms'],
    1_000,
    180_000,
  );

  const ud = cfg.targets.uiautodev;
  ud.enabled = bool(ud.enabled, ['targets', 'uiautodev', 'enabled']);
  ud.endpoint = validateEndpoint(ud.endpoint, ['targets', 'uiautodev', 'endpoint'], {
    allowRemote: false,
  });
  if (!['auto', 'a11y', 'uiautomator', 'yadb'].includes(ud.backend))
    fail(['targets', 'uiautodev', 'backend'], 'uiautodev backend 必须为 auto/a11y/uiautomator/yadb');
  ud.default_timeout_ms = int(
    ud.default_timeout_ms,
    ['targets', 'uiautodev', 'default_timeout_ms'],
    1_000,
    180_000,
  );

  const u2 = cfg.targets.uiautomator2;
  u2.enabled = bool(u2.enabled, ['targets', 'uiautomator2', 'enabled']);
  u2.device_port = int(u2.device_port, ['targets', 'uiautomator2', 'device_port'], 1, 65_535);
  u2.default_timeout_ms = int(
    u2.default_timeout_ms,
    ['targets', 'uiautomator2', 'default_timeout_ms'],
    1_000,
    180_000,
  );

  const ic = cfg.targets.iphone_control;
  ic.enabled = bool(ic.enabled, ['targets', 'iphone_control', 'enabled']);
  ic.command = str(ic.command, ['targets', 'iphone_control', 'command'], { min: 1, max: 256 });
  if (!Array.isArray(ic.args) || ic.args.length > 32)
    fail(['targets', 'iphone_control', 'args'], 'args 必须是字符串数组，最多 32 项');
  ic.args = ic.args.map((item, index) =>
    str(item, ['targets', 'iphone_control', 'args', index], { max: 256 }),
  );
  ic.default_timeout_ms = int(
    ic.default_timeout_ms,
    ['targets', 'iphone_control', 'default_timeout_ms'],
    1_000,
    180_000,
  );

  const f = cfg.frame;
  f.static_quiet_ms = int(f.static_quiet_ms, ['frame', 'static_quiet_ms'], 0, 5_000);
  f.diff_threshold = num(f.diff_threshold, ['frame', 'diff_threshold'], 0, 0.5);
  if (f.keep_latest !== 1) fail(['frame', 'keep_latest'], 'v1 仅允许 frame.keep_latest=1');
  f.max_image_bytes = int(f.max_image_bytes, ['frame', 'max_image_bytes'], 65_536, 16_777_216);
  f.static_poll_interval_ms = int(
    f.static_poll_interval_ms,
    ['frame', 'static_poll_interval_ms'],
    100,
    10_000,
  );
  f.dynamic_interval_ms = int(f.dynamic_interval_ms, ['frame', 'dynamic_interval_ms'], 100, 5_000);
  f.pair_max_span_ms = int(f.pair_max_span_ms, ['frame', 'pair_max_span_ms'], 100, 10_000);
  f.preview_pair_interval_ms = int(
    f.preview_pair_interval_ms,
    ['frame', 'preview_pair_interval_ms'],
    1_000,
    600_000,
  );
  f.max_inline_image_bytes = int(
    f.max_inline_image_bytes,
    ['frame', 'max_inline_image_bytes'],
    0,
    f.max_image_bytes,
  );

  const m = cfg.metrics;
  m.default_interval_ms = int(m.default_interval_ms, ['metrics', 'default_interval_ms'], 100, 60_000);
  m.perf_interval_ms = int(m.perf_interval_ms, ['metrics', 'perf_interval_ms'], 50, 5_000);
  if (m.perf_interval_ms > m.default_interval_ms)
    fail(['metrics', 'perf_interval_ms'], 'perf_interval_ms 必须 ≤ default_interval_ms');
  m.ring_capacity = int(m.ring_capacity, ['metrics', 'ring_capacity'], 64, 16_384);
  m.perf_ring_capacity = int(m.perf_ring_capacity, ['metrics', 'perf_ring_capacity'], 16, 2_048);
  m.max_window_ms = int(m.max_window_ms, ['metrics', 'max_window_ms'], 60_000, 86_400_000);

  const s = cfg.safety;
  s.allow_install = bool(s.allow_install, ['safety', 'allow_install']);
  s.allow_uninstall = bool(s.allow_uninstall, ['safety', 'allow_uninstall']);
  s.allow_system_keys = bool(s.allow_system_keys, ['safety', 'allow_system_keys']);
  s.allow_shared_writes = bool(s.allow_shared_writes, ['safety', 'allow_shared_writes']);
  if (!Array.isArray(s.allowed_packages) || s.allowed_packages.length > 256) {
    fail(['safety', 'allowed_packages'], 'allowed_packages 必须是最多 256 项的字符串数组');
  }
  const packages = new Set<string>();
  s.allowed_packages.forEach((pkg, i) => {
    if (typeof pkg !== 'string' || !VALID_PACKAGE.test(pkg) || pkg.length > 128) {
      fail(['safety', 'allowed_packages', i], '包名格式非法');
    }
    packages.add(pkg);
  });
  s.allowed_packages = [...packages].sort();
  const origins = parseOrigins(s.allowed_origins, ['safety', 'allowed_origins']);
  s.allowed_origins = origins.normalized.sort();
  if (s.redact_sensitive !== true)
    fail(['safety', 'redact_sensitive'], 'v1 必须开启脱敏（redact_sensitive=true）');
  s.allowed_apk_dirs = validateApkDirs(s.allowed_apk_dirs);
  s.allow_adb_webview_fallback = bool(s.allow_adb_webview_fallback, ['safety', 'allow_adb_webview_fallback']);
  if (!Array.isArray(s.sensitive_patterns) || s.sensitive_patterns.length > 32) {
    fail(['safety', 'sensitive_patterns'], 'sensitive_patterns 必须是最多 32 项的对象数组');
  }
  const seenPatterns = new Set<string>();
  s.sensitive_patterns.forEach((entry, i) => {
    if (!isPlainObject(entry)) fail(['safety', 'sensitive_patterns', i], '模式项必须是对象');
    for (const key of Object.keys(entry)) {
      if (!['name', 'pattern', 'flags'].includes(key))
        fail(['safety', 'sensitive_patterns', i, key], '未知模式字段');
    }
    if (typeof entry.name !== 'string' || entry.name.length < 1 || entry.name.length > 64) {
      fail(['safety', 'sensitive_patterns', i, 'name'], '模式名称长度必须为 1..64');
    }
    if (typeof entry.pattern !== 'string' || entry.pattern.length < 1 || entry.pattern.length > 256) {
      fail(['safety', 'sensitive_patterns', i, 'pattern'], '模式正则长度必须为 1..256');
    }
    if (entry.flags !== undefined && entry.flags !== 'i')
      fail(['safety', 'sensitive_patterns', i, 'flags'], 'flags 仅允许 "i"');
    if (seenPatterns.has(entry.name)) fail(['safety', 'sensitive_patterns', i, 'name'], '模式名称必须唯一');
    seenPatterns.add(entry.name);
    try {
      new RegExp(entry.pattern, entry.flags === 'i' ? 'i' : '');
    } catch {
      fail(['safety', 'sensitive_patterns', i, 'pattern'], '脱敏正则无法编译');
    }
  });

  const ft = cfg.features;
  ft.local_ai = bool(ft.local_ai, ['features', 'local_ai']);
  ft.target_explorer_ui = bool(ft.target_explorer_ui, ['features', 'target_explorer_ui']);
  ft.mcp_bridge = bool(ft.mcp_bridge, ['features', 'mcp_bridge']);

  const la = cfg.local_ai;
  if (la.provider !== 'openai_compatible') fail(['local_ai', 'provider'], 'v1 仅支持 openai_compatible');
  if (typeof la.endpoint !== 'string' || la.endpoint.length < 1 || la.endpoint.length > 2_048) {
    fail(['local_ai', 'endpoint'], 'endpoint 必须是 1..2048 字符的字符串');
  }
  if (ft.local_ai) {
    la.endpoint = validateEndpoint(la.endpoint, ['local_ai', 'endpoint'], {
      allowRemote: la.allow_remote_endpoint,
      allowPath: true,
    });
  }
  la.text_model = str(la.text_model, ['local_ai', 'text_model'], { max: 128, empty: false });
  la.vision_model = str(la.vision_model, ['local_ai', 'vision_model'], { max: 128 });
  // 本地推理模型（如 9B 级 Qwen）在 CPU/GPU 混合卸载下可能首包较慢；允许配置
  // 到 180s 以支持真实的本地摘要，同时仍由调用方 AbortSignal 与上限收敛。
  la.timeout_ms = int(la.timeout_ms, ['local_ai', 'timeout_ms'], 100, 180_000);
  la.max_concurrency = int(la.max_concurrency, ['local_ai', 'max_concurrency'], 1, 8);
  la.idle_unload_ms = int(la.idle_unload_ms, ['local_ai', 'idle_unload_ms'], 0, 3_600_000);
  la.max_output_tokens = int(la.max_output_tokens, ['local_ai', 'max_output_tokens'], 32, 4_096);
  la.cache_max_entries = int(la.cache_max_entries, ['local_ai', 'cache_max_entries'], 16, 2_048);
  la.cache_max_bytes = int(la.cache_max_bytes, ['local_ai', 'cache_max_bytes'], 1_048_576, 134_217_728);
  la.cache_ttl_ms = int(la.cache_ttl_ms, ['local_ai', 'cache_ttl_ms'], 60_000, 86_400_000);
  la.allow_remote_endpoint = bool(la.allow_remote_endpoint, ['local_ai', 'allow_remote_endpoint']);
  la.min_confidence = num(la.min_confidence, ['local_ai', 'min_confidence'], 0, 1);

  const ev = cfg.evidence;
  ev.root_dir = str(ev.root_dir, ['evidence', 'root_dir'], { max: 4_096 });
  if (ev.root_dir !== '') {
    if (ev.root_dir.includes('\0') || !path.isAbsolute(ev.root_dir) || ev.root_dir.includes('..')) {
      fail(['evidence', 'root_dir'], 'evidence.root_dir 必须为空或规范化的显式绝对路径');
    }
    ev.root_dir = path.resolve(ev.root_dir);
    if (path.dirname(ev.root_dir) === ev.root_dir)
      fail(['evidence', 'root_dir'], 'evidence.root_dir 不得是文件系统根');
  }
  ev.retention_days = int(ev.retention_days, ['evidence', 'retention_days'], 1, 365);
  ev.max_total_mb = int(ev.max_total_mb, ['evidence', 'max_total_mb'], 64, 1_048_576);
  ev.max_run_bytes = int(ev.max_run_bytes, ['evidence', 'max_run_bytes'], 1_048_576, 1_073_741_824);

  cfg.state.command_retention_ms = int(
    cfg.state.command_retention_ms,
    ['state', 'command_retention_ms'],
    3_600_000,
    2_592_000_000,
  );
  cfg.state.command_max_entries = int(
    cfg.state.command_max_entries,
    ['state', 'command_max_entries'],
    100,
    100_000,
  );

  const ue = cfg.ui.explorer;
  ue.thumbnail_fps = num(ue.thumbnail_fps, ['ui', 'explorer', 'thumbnail_fps'], 0.2, 15);
  ue.full_preview_on_demand = bool(ue.full_preview_on_demand, ['ui', 'explorer', 'full_preview_on_demand']);
  ue.max_targets_grid = int(ue.max_targets_grid, ['ui', 'explorer', 'max_targets_grid'], 1, 32);
  if (ue.redact_sensitive !== true)
    fail(['ui', 'explorer', 'redact_sensitive'], 'v1 必须开启脱敏（redact_sensitive=true）');

  Object.defineProperty(merged, 'derived', {
    value: {
      allowed_origins: origins.parsed,
      redaction_policy_version: redactionPolicyVersion({
        redact_sensitive: true,
        sensitive_patterns: s.sensitive_patterns,
      }),
    },
    enumerable: true,
    writable: false,
    configurable: false,
  });
  merged.schema_version = 1;
  return deepFreeze(merged as unknown as ResolvedConfig);
}

function validateApkDirs(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > 16)
    fail(['safety', 'allowed_apk_dirs'], 'allowed_apk_dirs 必须是最多 16 项的字符串数组');
  const dirs = new Set<string>();
  raw.forEach((dir, i) => {
    if (
      typeof dir !== 'string' ||
      dir.length === 0 ||
      dir.length > 4096 ||
      dir.includes('\0') ||
      !path.isAbsolute(dir)
    ) {
      fail(['safety', 'allowed_apk_dirs', i], 'allowed_apk_dirs 项必须是绝对路径');
    }
    const resolved = path.resolve(dir);
    if (path.dirname(resolved) === resolved) fail(['safety', 'allowed_apk_dirs', i], '不允许文件系统根目录');
    dirs.add(resolved);
  });
  return [...dirs].sort();
}

/** Default configuration is exported for documentation, tests, and CLI overrides. */
export function defaultConfig(): ResolvedConfig {
  return validateConfig({});
}

/**
 * Parse a concrete http(s) URL that is safe to compare against origin patterns:
 * rejects malformed URLs, non-http(s) schemes and URL userinfo. Shared by the
 * static config helper and RuntimeSafety so both paths always enforce the same
 * protocol/credential boundary.
 */
export function parseConcreteHttpUrl(rawUrl: string): URL | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  return url;
}

/** Match an already-validated concrete URL against validated origin patterns. */
export function originMatchesParsedUrl(patterns: readonly OriginPattern[], url: URL): boolean {
  const scheme = url.protocol.slice(0, -1) as 'http' | 'https';
  const host = url.hostname.toLowerCase();
  const port = url.port ? Number(url.port) : scheme === 'https' ? 443 : 80;
  return patterns.some((pattern) => {
    if (pattern.scheme !== scheme || pattern.port !== port) return false;
    if (!pattern.wildcard) return pattern.host === host;
    return host.length > pattern.host.length + 1 && host.endsWith(`.${pattern.host}`);
  });
}

/** Match a concrete origin against validated patterns without DNS lookups. */
export function originMatchesPatterns(patterns: readonly OriginPattern[], rawUrl: string): boolean {
  if (rawUrl === 'about:blank') return true;
  const url = parseConcreteHttpUrl(rawUrl);
  if (url === null) return false;
  return originMatchesParsedUrl(patterns, url);
}

/** Match a concrete origin against the static config allow-list (baseline policy). */
export function originAllowed(config: ResolvedConfig, rawUrl: string): boolean {
  // 与 RuntimeSafety 的默认语义保持一致：未配置白名单时视为无限制，
  // 但仍只接受无凭据的 http/https（以及 about:blank），危险协议继续拒绝。
  if (config.derived.allowed_origins.length === 0) {
    if (rawUrl === 'about:blank') return true;
    return parseConcreteHttpUrl(rawUrl) !== null;
  }
  return originMatchesPatterns(config.derived.allowed_origins, rawUrl);
}
