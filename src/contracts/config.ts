import type { ErrorCode } from './errors.js';

export interface ResolvedConfig {
  tool_prefix: string;
  /**
   * 人工化输入：元素点击在控件范围内随机抖动，滑动使用带弧度的多点路径
   * （仅支持多点手势的通道；纯 ADB 等只能直线滑动的通道保持原样）。
   */
  humanize: boolean;
  session: {
    idle_timeout_ms: number;
    max_attach_per_target: number;
    preview_ttl_ms: number;
  };
  targets: {
    android: {
      adb_path: string;
      default_timeout_ms: number;
      screenrecord: boolean;
      webview_cdp: boolean;
      /**
       * 优先复用设备端 uiautomator2 常驻服务（/data/local/tmp/u2.apk 或已安装的
       * com.github.uiautomator2）执行 JSON-RPC 取树与 JPEG 截图；不可用时回退纯 ADB。
       */
      uiautomator2_resident: boolean;
      non_ascii_input: 'none' | 'adb_keyboard' | 'appium_uiautomator2';
      appium_url: string;
    };
    web: {
      playwright: {
        browser: 'chromium' | 'chrome' | 'msedge' | 'firefox' | 'webkit';
        headless: boolean;
        /** Playwright 移动设备仿真名；null 表示桌面 Chromium，非 null 时只能与 owned 启动搭配。 */
        device: string | null;
      };
      cdp: { endpoint: string | null };
      default_timeout_ms: number;
    };
    ios: {
      enabled: boolean;
      appium_url: string;
      wda_url: string;
      default_timeout_ms: number;
    };
    uiautodev: {
      enabled: boolean;
      endpoint: string;
      /**
       * auto 优先使用 uiautodev 的 yadb 快速后端并在不可用时回退 a11y；
       * 显式指定 a11y/uiautomator/yadb 时严格使用所配置的后端。
       */
      backend: 'auto' | 'a11y' | 'uiautomator' | 'yadb';
      default_timeout_ms: number;
    };
    uiautomator2: {
      enabled: boolean;
      device_port: number;
      default_timeout_ms: number;
    };
    iphone_control: {
      enabled: boolean;
      command: string;
      args: string[];
      default_timeout_ms: number;
    };
  };
  frame: {
    static_quiet_ms: number;
    diff_threshold: number;
    keep_latest: 1;
    max_image_bytes: number;
    static_poll_interval_ms: number;
    dynamic_interval_ms: number;
    pair_max_span_ms: number;
    max_inline_image_bytes: number;
    /** 预览订阅存活时两次完整配对校验之间的最大间隔；期间只做非配对安全采样。 */
    preview_pair_interval_ms: number;
  };
  metrics: {
    default_interval_ms: number;
    perf_interval_ms: number;
    ring_capacity: number;
    perf_ring_capacity: number;
    max_window_ms: number;
  };
  safety: {
    allow_install: boolean;
    allow_uninstall: boolean;
    allow_system_keys: boolean;
    allow_shared_writes: boolean;
    allowed_packages: string[];
    allowed_origins: string[];
    redact_sensitive: true;
    allowed_apk_dirs: string[];
    allow_adb_webview_fallback: boolean;
    sensitive_patterns: Array<{ name: string; pattern: string; flags?: 'i' }>;
  };
  features: { local_ai: boolean; target_explorer_ui: boolean; mcp_bridge: boolean };
  local_ai: {
    provider: 'openai_compatible';
    endpoint: string;
    text_model: string;
    vision_model: string;
    timeout_ms: number;
    max_concurrency: number;
    idle_unload_ms: number;
    max_output_tokens: number;
    cache_max_entries: number;
    cache_max_bytes: number;
    cache_ttl_ms: number;
    allow_remote_endpoint: boolean;
    min_confidence: number;
  };
  evidence: {
    root_dir: string;
    retention_days: number;
    max_total_mb: number;
    max_run_bytes: number;
  };
  state: { command_retention_ms: number; command_max_entries: number };
  ui: {
    explorer: {
      thumbnail_fps: number;
      full_preview_on_demand: boolean;
      max_targets_grid: number;
      redact_sensitive: true;
    };
  };
  /** Normalized, deduplicated package/origin allow lists derived from safety. */
  readonly derived: {
    allowed_origins: Array<{ scheme: 'http' | 'https'; host: string; port: number; wildcard: boolean }>;
    redaction_policy_version: string;
  };
  readonly schema_version: 1;
}

export interface StartupError {
  code: ErrorCode;
  message: string;
  retryable?: boolean;
  hint?: string;
  details?: Record<string, unknown>;
}
