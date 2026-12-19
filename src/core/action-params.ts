import {
  TEXT_FINGERPRINT_SALT,
  VALID_CMD_ID,
  VALID_FRAME_SEGMENT,
  VALID_PACKAGE,
} from '../contracts/constants.js';
import { AutomationError } from '../contracts/errors.js';
import type { ResolvedConfig } from '../contracts/config.js';
import type { ActionName, ElementLocator, JsonObject, Locator, WaitOptions } from '../contracts/types.js';
import { isFiniteNumber, isInteger, isPlainObject, jsonPointer, sha256, sha256Jcs } from './canonical.js';

export const ACTION_FIELD_ERROR = 'INVALID_ARGUMENT';

function invalid(message: string, pointer?: string, reason?: string): never {
  const details: Record<string, string> = {};
  if (pointer) details.pointer = pointer;
  if (reason) details.reason = reason;
  throw new AutomationError('INVALID_ARGUMENT', message, { retryable: false, details });
}

function onlyKeys(obj: Record<string, unknown>, allowed: readonly string[], base: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      invalid(
        `动作参数包含未知字段 ${key}`,
        `${base}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`,
        'unknown_param',
      );
    }
  }
}

function validatePoint(value: unknown, pointer: string, key: string): { x: number; y: number } {
  if (!isPlainObject(value)) invalid('坐标必须是对象', pointer);
  onlyKeys(value, ['x', 'y'], pointer);
  if (!isFiniteNumber(value.x) || !isFiniteNumber(value.y) || value.x < 0 || value.y < 0) {
    invalid('坐标 x/y 必须是非负有限数值', pointer);
  }
  return { x: value.x, y: value.y };
}

function normalizePackage(value: unknown, pointer: string, field: string): string {
  if (typeof value !== 'string' || !VALID_PACKAGE.test(value) || value.length > 128) {
    invalid(`${field} 必须是合法包名`, pointer);
  }
  return value;
}

function normalizeActivity(activity: unknown, pkg: string, pointer: string): string {
  if (typeof activity !== 'string' || activity.length === 0 || activity.length > 300) {
    invalid('activity 非法', pointer);
  }
  if (activity.startsWith('.')) return `${pkg}/${activity}`;
  if (activity.startsWith(`${pkg}/`)) {
    const component = activity.slice(pkg.length + 1);
    if (component.startsWith('.')) return activity;
    if (component.startsWith(`${pkg}.`)) return activity;
    invalid('activity 必须属于同一包', pointer);
  }
  if (activity.startsWith(`${pkg}.`)) return `${pkg}/${activity}`;
  invalid('activity 必须属于同一包', pointer);
}

const ACTION_PARAM_KEYS: Record<ActionName, readonly string[]> = {
  click: ['button', 'count'],
  swipe: ['from', 'to', 'duration_ms'],
  input: ['text'],
  key: ['key'],
  home: [],
  back: [],
  launch: ['package', 'activity'],
  install: ['package', 'apk_path'],
  uninstall: ['package', 'keep_data'],
  navigate: ['url'],
  switch_context: ['frame_path'],
  set_text: ['text'],
};

export function normalizeActionParams(action: ActionName, rawParams: unknown): Record<string, unknown> {
  if (rawParams === undefined) rawParams = {};
  if (!isPlainObject(rawParams)) invalid('params 必须是对象', '/params');
  const pointerBase = '/params';
  onlyKeys(rawParams, ACTION_PARAM_KEYS[action], pointerBase);
  switch (action) {
    case 'click': {
      const button = rawParams.button ?? 'left';
      if (button !== 'left' && button !== 'right' && button !== 'middle')
        invalid('button 非法', '/params/button');
      const count = rawParams.count ?? 1;
      if (count !== 1 && count !== 2) invalid('count 仅允许 1 或 2', '/params/count');
      return { button, count };
    }
    case 'swipe': {
      if (rawParams.from === undefined || rawParams.to === undefined)
        invalid('swipe 需要 from 与 to', '/params');
      const from = validatePoint(rawParams.from, '/params/from', 'from');
      const to = validatePoint(rawParams.to, '/params/to', 'to');
      const duration = rawParams.duration_ms ?? 300;
      if (!isInteger(duration) || duration < 50 || duration > 5000) {
        invalid('duration_ms 必须为 50..5000', '/params/duration_ms');
      }
      return { from, to, duration_ms: duration };
    }
    case 'input': {
      if (typeof rawParams.text !== 'string' || rawParams.text.length < 1 || rawParams.text.length > 4096) {
        invalid('input.text 长度必须为 1..4096', '/params/text');
      }
      return { text: rawParams.text };
    }
    case 'set_text': {
      if (typeof rawParams.text !== 'string' || rawParams.text.length > 4096) {
        invalid('set_text.text 长度必须为 0..4096', '/params/text');
      }
      return { text: rawParams.text };
    }
    case 'key': {
      const allowed = ['enter', 'delete', 'tab', 'escape', 'volume_up', 'volume_down'];
      if (typeof rawParams.key !== 'string' || !allowed.includes(rawParams.key)) {
        invalid('key 非法', '/params/key');
      }
      return { key: rawParams.key };
    }
    case 'home':
    case 'back':
      return {};
    case 'launch': {
      const pkg = normalizePackage(rawParams.package, '/params/package', 'package');
      const result: Record<string, unknown> = { package: pkg };
      if (rawParams.activity !== undefined) {
        result.activity = normalizeActivity(rawParams.activity, pkg, '/params/activity');
      }
      return result;
    }
    case 'install': {
      const pkg = normalizePackage(rawParams.package, '/params/package', 'package');
      if (
        typeof rawParams.apk_path !== 'string' ||
        rawParams.apk_path.length < 1 ||
        rawParams.apk_path.length > 4096
      ) {
        invalid('apk_path 必须是非空字符串', '/params/apk_path');
      }
      return { package: pkg, apk_path: rawParams.apk_path };
    }
    case 'uninstall': {
      const pkg = normalizePackage(rawParams.package, '/params/package', 'package');
      const keep = rawParams.keep_data ?? false;
      if (typeof keep !== 'boolean') invalid('keep_data 必须是布尔值', '/params/keep_data');
      return { package: pkg, keep_data: keep };
    }
    case 'navigate': {
      if (typeof rawParams.url !== 'string' || rawParams.url.length < 1 || rawParams.url.length > 4096) {
        invalid('url 长度必须为 1..4096', '/params/url');
      }
      return { url: rawParams.url };
    }
    case 'switch_context': {
      if (!Array.isArray(rawParams.frame_path))
        invalid('switch_context 需要 frame_path 数组', '/params/frame_path');
      const path = rawParams.frame_path;
      if (path.length > 8) invalid('frame_path 最多 8 段', '/params/frame_path');
      for (let i = 0; i < path.length; i += 1) {
        if (typeof path[i] !== 'string' || !VALID_FRAME_SEGMENT.test(path[i] as string)) {
          invalid('frame_path 段非法', `/params/frame_path/${i}`);
        }
      }
      if (path.length === 0) return { frame_path: ['main'] };
      if (path[0] !== 'main') invalid('frame_path 首项必须为 main', '/params/frame_path');
      return { frame_path: [...path] };
    }
  }
}

export function normalizeWaitOptions(
  rawWait: unknown,
  config: ResolvedConfig,
  timeoutOverride?: number,
): WaitOptions {
  const defaults: WaitOptions = {
    stable: true,
    quiet_ms: config.frame.static_quiet_ms,
    timeout_ms: timeoutOverride ?? 10_000,
  };
  if (rawWait === undefined) return defaults;
  if (!isPlainObject(rawWait)) invalid('wait 必须是对象', '/wait');
  onlyKeys(rawWait, ['stable', 'quiet_ms', 'timeout_ms'], '/wait');
  const stable = rawWait.stable ?? defaults.stable;
  if (typeof stable !== 'boolean') invalid('wait.stable 必须是布尔值', '/wait/stable');
  const quiet = rawWait.quiet_ms ?? defaults.quiet_ms;
  if (!isInteger(quiet) || quiet < 0 || quiet > 10_000)
    invalid('wait.quiet_ms 必须为 0..10000', '/wait/quiet_ms');
  const timeout = rawWait.timeout_ms ?? defaults.timeout_ms;
  if (!isInteger(timeout) || timeout < 100 || timeout > 600_000)
    invalid('wait.timeout_ms 必须为 100..600000', '/wait/timeout_ms');
  return { stable, quiet_ms: quiet, timeout_ms: timeout };
}

export function validateFramePathInput(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 8) invalid('frame_path 必须是最多 8 项的数组', '/frame_path');
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== 'string' || !VALID_FRAME_SEGMENT.test(value[i] as string)) {
      invalid('frame_path 段非法', `/frame_path/${i}`);
    }
  }
  if (value.length > 0 && value[0] !== 'main') invalid('frame_path 非空时首项必须为 main', '/frame_path');
  return [...value] as string[];
}

export function validateCmdId(cmd_id: unknown): string {
  if (typeof cmd_id !== 'string' || !VALID_CMD_ID.test(cmd_id)) {
    invalid('cmd_id 必须匹配 ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$', '/cmd_id');
  }
  return cmd_id;
}

export function validateLocatorRuntime(value: unknown, pointer = '/by'): Locator {
  if (!isPlainObject(value)) invalid('by 必须是对象', pointer);
  const type = value.type;
  if (typeof type !== 'string') invalid('by.type 非法', `${pointer}/type`);
  const allowUnknown = (allowed: readonly string[]): void => {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) invalid(`by 包含未知字段 ${key}`, `${pointer}/${key}`);
    }
  };
  switch (type) {
    case 'ref': {
      allowUnknown(['type', 'value']);
      if (typeof value.value !== 'string' || value.value.length < 1 || value.value.length > 64)
        invalid('ref 非法', `${pointer}/value`);
      return { type: 'ref', value: value.value };
    }
    case 'text': {
      allowUnknown(['type', 'value', 'exact']);
      if (typeof value.value !== 'string' || value.value.length < 1 || value.value.length > 512)
        invalid('text 定位值非法', `${pointer}/value`);
      const out: Locator & { type: 'text' } = { type: 'text', value: value.value };
      if (value.exact !== undefined) {
        if (typeof value.exact !== 'boolean') invalid('exact 必须是布尔值', `${pointer}/exact`);
        out.exact = value.exact;
      }
      return out;
    }
    case 'role': {
      allowUnknown(['type', 'value', 'name']);
      if (typeof value.value !== 'string' || value.value.length < 1 || value.value.length > 128)
        invalid('role 定位值非法', `${pointer}/value`);
      const out: Locator & { type: 'role' } = { type: 'role', value: value.value };
      if (value.name !== undefined) {
        if (typeof value.name !== 'string' || value.name.length < 1 || value.name.length > 256)
          invalid('role.name 非法', `${pointer}/name`);
        out.name = value.name;
      }
      return out;
    }
    case 'id':
    case 'test_id':
    case 'accessibility_id': {
      allowUnknown(['type', 'value']);
      if (typeof value.value !== 'string' || value.value.length < 1 || value.value.length > 256)
        invalid('定位值非法', `${pointer}/value`);
      return { type, value: value.value };
    }
    case 'css': {
      allowUnknown(['type', 'value']);
      if (typeof value.value !== 'string' || value.value.length < 1 || value.value.length > 512)
        invalid('css 定位值非法', `${pointer}/value`);
      return { type, value: value.value };
    }
    case 'xpath': {
      allowUnknown(['type', 'value']);
      if (typeof value.value !== 'string' || value.value.length < 1 || value.value.length > 1024)
        invalid('xpath 定位值非法', `${pointer}/value`);
      return { type, value: value.value };
    }
    case 'point': {
      if (Object.prototype.hasOwnProperty.call(value, 'value')) {
        invalid(
          'point 定位器需使用数值 x/y，不接受 value；示例 {"type":"point","x":540,"y":750}',
          `${pointer}/value`,
          'point_requires_xy',
        );
      }
      allowUnknown(['type', 'x', 'y', 'space']);
      if (!isFiniteNumber(value.x) || !isFiniteNumber(value.y) || value.x < 0 || value.y < 0)
        invalid('point 坐标非法', pointer);
      if (value.space !== undefined && value.space !== 'capture_px')
        invalid('point.space 仅允许 capture_px', `${pointer}/space`);
      return { type: 'point', x: value.x, y: value.y };
    }
    default:
      invalid('by.type 非法', `${pointer}/type`);
  }
}

export function textFingerprint(text: string): { text_length: number; text_sha256: string } {
  return {
    text_length: [...text].length,
    text_sha256: sha256(`${TEXT_FINGERPRINT_SALT}${text}`),
  };
}

export interface FingerprintInput {
  lease_id: string;
  action: ActionName;
  locator: Locator | null;
  memory_key?: string | undefined;
  frame_path?: string[] | undefined;
  within?: string | undefined;
  params: Record<string, unknown>;
  wait: WaitOptions;
  /**
   * Explorer 手动控制模式：请求只绑定租约与实时设备能力，不绑定某张静止帧。
   * 仅在为 true 时进入指纹，旧调用的指纹保持完全不变。
   */
  frame_independent?: boolean | undefined;
}

/**
 * Request fingerprint v1. Raw input text is replaced by length+SHA-256 before
 * canonicalization; nothing derived from plaintext is persisted except this
 * digest-bearing fingerprint.
 */
export function actionFingerprint(input: FingerprintInput): string {
  let params: Record<string, unknown> = { ...input.params };
  if ((input.action === 'input' || input.action === 'set_text') && typeof params.text === 'string') {
    params = { ...params, text: textFingerprint(params.text) };
  }
  const canonical = {
    v: 1,
    lease_id: input.lease_id,
    action: input.action,
    by: {
      locator: input.locator,
      frame_path: input.frame_path ?? [],
      within: input.within ?? null,
    },
    // 仅在新调用携带 memory_key 时纳入，保持历史无记忆动作的指纹不变。
    ...(input.memory_key !== undefined ? { memory_key: input.memory_key } : {}),
    ...(input.frame_independent === true ? { frame_independent: true } : {}),
    params,
    wait: input.wait,
  };
  return sha256Jcs(canonical);
}

/** Safe request projection persisted in commands.request_safe_json (<=1 KiB). */
export function safeRequestProjection(input: {
  action: ActionName;
  params: Record<string, unknown>;
  wait: WaitOptions;
  locator: Locator | null;
  memory_key?: string;
}): string {
  const params: JsonObject = {};
  if (typeof input.params.text === 'string') {
    const fp = textFingerprint(input.params.text);
    params.text_length = fp.text_length;
    params.text_sha256 = fp.text_sha256;
  }
  if (typeof input.params.package === 'string') params.package = input.params.package;
  if (input.params.keep_data !== undefined) params.keep_data = Boolean(input.params.keep_data);
  if (typeof input.params.key === 'string') params.key = input.params.key;
  if (typeof input.params.button === 'string') params.button = input.params.button;
  if (typeof input.params.count === 'number') params.count = input.params.count;
  if (typeof input.params.duration_ms === 'number') params.duration_ms = input.params.duration_ms;
  if (isPlainObject(input.params.from)) params.from = input.params.from;
  if (isPlainObject(input.params.to)) params.to = input.params.to;
  if (Array.isArray(input.params.frame_path)) params.frame_path = input.params.frame_path;
  // URLs/selectors may contain credentials or secrets; store only their kind/shape.
  if (typeof input.params.url === 'string') {
    try {
      params.url_origin = new URL(input.params.url).origin;
    } catch {
      params.url_origin = null;
    }
  }
  const safe = {
    action: input.action,
    params,
    wait: input.wait,
    locator_type: input.locator?.type ?? null,
    ...(input.memory_key !== undefined ? { memory_key: input.memory_key } : {}),
  };
  const json = JSON.stringify(safe);
  return new TextEncoder().encode(json).length <= 1024
    ? json
    : JSON.stringify({ action: input.action, params: {}, wait: input.wait, locator_type: safe.locator_type });
}

export function validateTargetId(value: unknown, pointer = '/target_id'): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128 || value.includes('\0')) {
    invalid('target_id 非法', pointer);
  }
  return value;
}

export type { ElementLocator, JsonObject };
