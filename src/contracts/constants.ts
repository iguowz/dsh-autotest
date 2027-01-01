export const PLUGIN_VERSION = '0.1.9';
export const SCHEMA_VERSION = 1;
export const DEFAULT_OPERATION_TIMEOUT_MS = 10_000;
export const DISCOVERY_CACHE_TTL_MS = 5_000;
export const DISPOSE_GRACE_MS = 5_000;
export const IDLE_HEALTH_PROBE_INTERVAL_MS = 30_000;
export const CASE_LEASE_TTL_MS = 30_000;
export const CASE_LEASE_HEARTBEAT_MS = 10_000;
export const MIN_CAPTURE_INTERVAL_MS = 100;
export const MAX_CAPTURE_INTERVAL_MS = 10_000;
export const MAX_CAPTURE_PIXELS = 8_294_400;
export const MAX_RAW_TREE_BYTES = 8 * 1024 * 1024;
export const MAX_SAFE_TREE_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_CASE_BYTES = 262_144;
export const MAX_CASE_STEPS = 200;
export const MAX_ASSERTIONS = 100;
export const MAX_ACTION_CHAIN = 200;
export const MAX_INPUT_CHARS = 4_096;
export const MAX_SAFE_TEXT_CHARS = 512;
export const SUMMARY_DEFAULT_CHARS = 4_000;
export const SUMMARY_HARD_CHARS = 16_000;
/** Default static/auto state summary budget (~<=1000 tokens for CJK-heavy trees). */
export const STATE_SUMMARY_DEFAULT_CHARS = 1_000;
export const MAX_LIST_LIMIT = 100;
// 设备详情页/预览需要展示完整界面，不再受 MCP 列表工具 100 项的紧凑上限约束；
// 仍设上限避免超大页面把订阅响应无限放大。
export const MAX_PREVIEW_ELEMENTS = 2_000;
export const MAX_PREVIEW_TREE_NODES = 2_000;
export const HARD_LIST_LIMIT = 100;
export const DEFAULT_LIST_LIMIT = 20;
export const MAX_ARTIFACT_LIST = 200;
export const MAX_TREE_NODES_OUT = 2_000;
export const MAX_TREE_DEPTH_OUT = 32;
export const DEFAULT_WRITE_QUEUE_CAPACITY = 64;
export const MAX_WRITE_QUEUE_CAPACITY = 64;
export const AUDIT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const AUDIT_MAX_ENTRIES = 30_000;
export const HEALTH_UNSTABLE_DEGRADE_MS = 5_000;
export const COMMAND_PRUNE_INTERVAL_MS = 10 * 60 * 1000;
export const EVIDENCE_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
export const WAIT_FOR_STATIC_DEFAULT_QUIET_MS = 0;
export const REDACTION_TEXT = '[REDACTED]';
export const TEXT_FINGERPRINT_SALT = 'dsh-autotest/input-text/v1\u0000';
export const CANDIDATE_KEY_SALT = 'dsh-autotest/candidate/v1\u0000';
export const VALID_CMD_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const VALID_PACKAGE = /^[a-zA-Z][A-Za-z0-9_]*(\.[a-zA-Z0-9_]+)+$/;
export const VALID_CASE_ID = /^case-[a-z0-9][a-z0-9_-]{0,60}$/;
export const VALID_STEP_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
export const VALID_ASSERTION_ID = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
export const VALID_TOOL_PREFIX = /^[a-z][a-z0-9_]*_$/;
export const VALID_FRAME_SEGMENT = /^(main|iframe-[0-9]+)$/;
export const VALID_REF = /^e[1-9][0-9]*-[1-9][0-9]*$/;
export const DIFF_CONSTANTS = {
  block_px: 8,
  pixel_delta: 16,
  block_change_ratio: 0.05,
  merge_gap_px: 8,
  max_regions: 16,
  local_only_max_regions: 4,
  local_only_max_area_ratio: 0.25,
} as const;
