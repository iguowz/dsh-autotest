import { AutomationError } from '../../contracts/errors.js';
import { MAX_CAPTURE_PIXELS } from '../../contracts/constants.js';
import { ALL_CAPABILITIES } from '../../contracts/types.js';
import type { CapabilityName, TargetDescriptor } from '../../contracts/types.js';
import { isPlainObject, sha256Hex } from '../../core/canonical.js';
import { asUint8ArrayView } from '../../core/byte-view.js';
import { imageDimensions } from '../../core/image-codec.js';
import { webDriverValue } from './http.js';
import { normalizeWdaWindowRect, rotationFromOrientation } from './geometry.js';
import type { WdaRotation, WdaWindowRect } from './geometry.js';

/** Status/response parsing and capability negotiation for the iOS Appium/WDA adapter. */

export type AppiumSource = 'appium' | 'wda';

export interface AppiumStatusDevice {
  id: string;
  name: string | null;
  state: string | null;
  os_version: string | null;
}

export interface AppiumStatusInfo {
  source: AppiumSource;
  ready: boolean;
  version: string | null;
  os_version: string | null;
  device_name: string | null;
  /** Only from the optional `value.devices` extension; W3C/Appium has no standard device-list endpoint. */
  devices: AppiumStatusDevice[];
  /** Lower-cased declaration tokens gathered from optional status extension fields. */
  declarations: string[];
}

/**
 * Baseline capabilities after a successful, ready `/status` probe. The driver is
 * reachable, so the standard W3C endpoints are assumed usable unless the status
 * response explicitly opts out (`!text_input` / `!set_text` in capabilities/features).
 * install/uninstall/launch/key_events/... are never part of this baseline.
 */
export const WDA_BASE_CAPABILITIES: readonly CapabilityName[] = [
  'screenshot',
  'ui_tree',
  'input',
  'gesture',
  'text_input',
  'set_text',
  'coordinate_transform',
  'metrics',
];

function safeToken(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  // Remove control characters and collapse whitespace so server data cannot smuggle log/quiet lines.
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length === 0) return null;
  return cleaned.slice(0, maxLength);
}

function normalizeDeclarationToken(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function collectDeclarationTokens(input: unknown, prefix: string, out: string[], depth: number): void {
  if (depth > 3 || input === null || input === undefined) return;
  if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === 'string') {
        const token = normalizeDeclarationToken(item);
        if (token.length > 0) out.push(prefix.length > 0 ? `${prefix}:${token}` : token);
      } else if (typeof item === 'object' && item !== null) {
        collectDeclarationTokens(item, prefix, out, depth + 1);
      }
    }
    return;
  }
  if (isPlainObject(input)) {
    for (const [rawKey, rawValue] of Object.entries(input)) {
      const key = normalizeDeclarationToken(rawKey);
      if (key.length === 0) continue;
      const scoped = prefix.length > 0 ? `${prefix}:${key}` : key;
      if (rawValue === true) out.push(scoped);
      else if (rawValue === false) out.push(`!${scoped}`);
      else if (typeof rawValue === 'string') {
        const token = normalizeDeclarationToken(rawValue);
        if (token.length > 0) out.push(`${scoped}:${token}`);
      } else if (Array.isArray(rawValue)) {
        for (const item of rawValue) {
          if (typeof item === 'string') {
            const token = normalizeDeclarationToken(item);
            if (token.length > 0) out.push(`${scoped}:${token}`);
          } else if (typeof item === 'object' && item !== null) {
            collectDeclarationTokens(item, scoped, out, depth + 1);
          }
        }
      } else if (typeof rawValue === 'object' && rawValue !== null) {
        collectDeclarationTokens(rawValue, scoped, out, depth + 1);
      }
    }
  }
}

function parseDeviceList(value: unknown): AppiumStatusDevice[] {
  if (!Array.isArray(value)) return [];
  const devices: AppiumStatusDevice[] = [];
  const seen = new Set<string>();
  for (const item of value.slice(0, 64)) {
    let rawId: unknown;
    let rawName: unknown;
    let rawState: unknown;
    let rawOs: unknown;
    if (typeof item === 'string') {
      rawId = item;
    } else if (isPlainObject(item)) {
      rawId = item.id ?? item.udid ?? item.deviceId ?? item.serial ?? item.identifier;
      rawName = item.name ?? item.model ?? item.deviceName;
      rawState = item.state ?? item.status;
      rawOs = item.os_version ?? item.osVersion ?? item.platformVersion;
    } else {
      continue;
    }
    const id = safeToken(rawId, 128);
    if (id === null || seen.has(id)) continue;
    seen.add(id);
    devices.push({
      id,
      name: safeToken(rawName, 100),
      state: safeToken(rawState, 32),
      os_version: safeToken(rawOs, 32),
    });
  }
  return devices;
}

/**
 * Parse an Appium or direct-WDA `GET /status` response. Returns null when the
 * payload is not a status object at all (the probe then tries the other endpoint).
 */
export function parseAppiumStatus(json: unknown, source: AppiumSource): AppiumStatusInfo | null {
  if (!isPlainObject(json)) return null;
  const root = json as Record<string, unknown>;
  const value = webDriverValue(json);
  if (!isPlainObject(value)) return null;
  const record = value as Record<string, unknown>;
  let ready: boolean;
  if (typeof record.ready === 'boolean') ready = record.ready;
  else if (typeof root.status === 'number') ready = root.status === 0 && typeof record.error !== 'string';
  else if (typeof record.state === 'string') ready = record.state.trim().toLowerCase() === 'success';
  else ready = typeof record.error !== 'string';

  const build = isPlainObject(record.build) ? (record.build as Record<string, unknown>) : null;
  const os = isPlainObject(record.os) ? (record.os as Record<string, unknown>) : null;
  const ios = isPlainObject(record.ios) ? (record.ios as Record<string, unknown>) : null;
  const version = safeToken(build?.version ?? record.version ?? record.buildVersion, 64);
  const osVersion = safeToken(os?.version ?? ios?.version ?? record.osVersion ?? record.os_version, 32);
  const deviceName = safeToken(record.device_name ?? record.deviceName ?? record.device, 100);
  const devices = parseDeviceList(record.devices);

  const declarations: string[] = [];
  collectDeclarationTokens(record.capabilities, '', declarations, 0);
  collectDeclarationTokens(record.features, '', declarations, 0);
  collectDeclarationTokens(record.supports, '', declarations, 0);
  collectDeclarationTokens(record.declared_capabilities, '', declarations, 0);
  return {
    source,
    ready,
    version,
    os_version: osVersion,
    device_name: deviceName,
    devices,
    declarations: [...new Set(declarations)],
  };
}

/**
 * Capability negotiation from probe evidence:
 * - baseline: screenshot/ui_tree/input/gesture/text_input/set_text/coordinate_transform/metrics
 * - explicit opt-out only: `!text_input` / `no_text_input` / `text_input:false` (and set_text equivalents)
 * - opt-in: `launch` (activateApp) and `key_events` only when the status extension declares them
 * - install/uninstall/navigate/frame_tree/url/with_origin/aria/webview_cdp/screenrecord are NEVER declared,
 *   even if a driver claims them, because this adapter does not implement those actions.
 */
export function capabilitiesFromStatus(info: AppiumStatusInfo): CapabilityName[] {
  const enabled = new Set<CapabilityName>(WDA_BASE_CAPABILITIES);
  const tokens = new Set(info.declarations);
  const optOut = (names: readonly string[]): boolean =>
    names.some((name) => {
      for (const suffix of ['false', 'disabled', 'unsupported']) {
        if (tokens.has(`${name}:${suffix}`)) return true;
        if (tokens.has(`!${name}:${suffix}`)) return true;
      }
      return tokens.has(`!${name}`) || tokens.has(`no_${name}`) || tokens.has(`!${name}:true`);
    });
  if (optOut(['text_input', 'textinput'])) enabled.delete('text_input');
  if (optOut(['set_text', 'settext'])) enabled.delete('set_text');

  const declares = (predicate: (token: string) => boolean): boolean =>
    [...tokens].some((token) => !token.startsWith('!') && predicate(token));
  const launchDeclared = declares(
    (token) =>
      token === 'launch' ||
      token === 'activateapp' ||
      token === 'launch:true' ||
      token.endsWith(':launch') ||
      token.includes('activateapp') ||
      token.includes('activate_app') ||
      token.includes('mobile: activateapp'),
  );
  if (launchDeclared) enabled.add('launch');
  const keysDeclared = declares(
    (token) =>
      token === 'key_events' ||
      token === 'keyevents' ||
      token === 'keys' ||
      token === 'key_events:true' ||
      token.startsWith('key_events:') ||
      token.startsWith('keys:') ||
      token.startsWith('key:'),
  );
  if (keysDeclared) enabled.add('key_events');

  // Deterministic order follows the public capability enum, not server response ordering.
  return ALL_CAPABILITIES.filter((cap) => enabled.has(cap));
}

/** Stable, opaque default-device target id derived from the configured endpoint pair. */
export function defaultIosTargetId(appiumUrl: string, wdaUrl: string): string {
  const material = `${appiumUrl.replace(/\/+$/, '')}\n${wdaUrl.replace(/\/+$/, '')}`;
  return `ios-${sha256Hex(material).slice(0, 12)}`;
}

/** Stable target id for a device discovered through the optional status devices extension. */
export function deviceIosTargetId(deviceId: string): string {
  return `ios-${sha256Hex(deviceId).slice(0, 12)}`;
}

/** Safe endpoint label (scheme/host/port only, never credentials, path or query). */
export function safeEndpointHint(baseUrl: string, source: AppiumSource): string {
  try {
    const parsed = new URL(baseUrl);
    const host = parsed.hostname.includes(':') ? `[${parsed.hostname}]` : parsed.hostname;
    const port = parsed.port.length > 0 ? parsed.port : parsed.protocol === 'https:' ? '443' : '80';
    return `${source}@${host}:${port}`;
  } catch {
    return source;
  }
}

export interface BuildAppiumTargetsOptions {
  appium_url: string;
  wda_url: string;
  source: AppiumSource;
  baseUrl: string;
}

/**
 * Build TargetDescriptors from a ready status response.
 *
 * Reality boundary: Appium/WDA has no standard cross-driver "list devices"
 * endpoint and an existing WebDriver session can never be attached (the adapter
 * must own the session to close it safely). Therefore discovery exposes either
 * the devices announced by the optional `value.devices` status extension or a
 * single logical default-device target whose session creation targets the
 * configured Appium/WDA endpoint.
 */
export function buildAppiumTargets(
  info: AppiumStatusInfo,
  capabilities: readonly CapabilityName[],
  options: BuildAppiumTargetsOptions,
): TargetDescriptor[] {
  const endpointHint = safeEndpointHint(options.baseUrl, options.source);
  const caps = [...capabilities];
  if (info.devices.length > 0) {
    return info.devices.map((device) => {
      const state = (device.state ?? '').toLowerCase();
      const unavailable = ['unavailable', 'offline', 'shutdown', 'error', 'disconnected'].some((word) =>
        state.includes(word),
      );
      const busy = state.includes('busy');
      const status: TargetDescriptor['status'] = unavailable ? 'unavailable' : busy ? 'busy' : 'ready';
      const descriptor: TargetDescriptor = {
        target_id: deviceIosTargetId(device.id),
        kind: 'ios',
        transport: 'appium',
        display_name: device.name !== null ? `iOS ${device.name}` : `iOS ${device.id}`,
        status,
        capabilities: status === 'ready' ? caps : [],
        scope: { serial: device.id },
        endpoint_hint: endpointHint,
      };
      if (unavailable) {
        descriptor.unavailable_reason = new AutomationError('ADAPTER_UNAVAILABLE', 'iOS 设备当前不可用', {
          retryable: true,
          details: { reason: 'device_unavailable', state: device.state ?? 'unavailable' },
        }).safe;
      }
      return descriptor;
    });
  }
  return [
    {
      target_id: defaultIosTargetId(options.appium_url, options.wda_url),
      kind: 'ios',
      transport: 'appium',
      display_name: info.device_name !== null ? `iOS ${info.device_name}` : 'iOS 默认设备',
      status: 'ready',
      capabilities: caps,
      // No bundle id is known before attach; scope intentionally carries no guessed app.
      scope: {},
      endpoint_hint: endpointHint,
    },
  ];
}

export interface NewSessionOptions {
  bundleId: string | null;
  deviceId: string | null;
}

/**
 * W3C new-session payload. Appium uses `appium:automationName = XCUITest` and
 * `appium:bundleId`; a direct WDA endpoint receives plain `platformName`/`bundleId`.
 */
export function buildNewSessionPayload(
  source: AppiumSource,
  options: NewSessionOptions,
): { capabilities: { alwaysMatch: Record<string, unknown>; firstMatch: Array<Record<string, unknown>> } } {
  const alwaysMatch: Record<string, unknown> = { platformName: 'iOS' };
  if (source === 'appium') {
    alwaysMatch['appium:automationName'] = 'XCUITest';
    if (options.bundleId !== null) alwaysMatch['appium:bundleId'] = options.bundleId;
    if (options.deviceId !== null) alwaysMatch['appium:udid'] = options.deviceId;
  } else if (options.bundleId !== null) {
    alwaysMatch.bundleId = options.bundleId;
  }
  return { capabilities: { alwaysMatch, firstMatch: [{}] } };
}

export interface NewSessionResult {
  sessionId: string;
  capabilities: Record<string, unknown> | null;
}

/** Accept `{value:{sessionId, capabilities}}` and legacy `{sessionId}` shapes. */
export function parseNewSessionResponse(json: unknown): NewSessionResult | null {
  if (!isPlainObject(json)) return null;
  const value = webDriverValue(json);
  const candidates: unknown[] = [value, json];
  for (const candidate of candidates) {
    if (!isPlainObject(candidate)) continue;
    const record = candidate as Record<string, unknown>;
    const sessionId = record.sessionId;
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      return {
        sessionId,
        capabilities: isPlainObject(record.capabilities)
          ? (record.capabilities as Record<string, unknown>)
          : null,
      };
    }
  }
  return null;
}

/** Extract a WebDriver element id from W3C and legacy response shapes. */
export function parseElementIdResponse(json: unknown): string | null {
  const value = webDriverValue(json);
  if (typeof value === 'string' && value.length > 0) return value;
  if (!isPlainObject(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = ['element-6066-11e4-a52e-4f735466cecf', 'ELEMENT', 'elementId', 'element_id', 'id'];
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return null;
}

/** Parse `{value:{x,y,width,height}}` for GET /window/rect. */
export function parseWindowRectResponse(json: unknown): WdaWindowRect | null {
  return normalizeWdaWindowRect(webDriverValue(json));
}

/** Parse `/orientation` into the design's rotation enumeration; null when unknown. */
export function parseOrientationResponse(json: unknown): WdaRotation | null {
  const value = webDriverValue(json);
  if (typeof value !== 'string') return null;
  return rotationFromOrientation(value);
}

export interface ScreenshotData {
  bytes: Uint8Array;
  mime: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
}

/**
 * Decode a WebDriver screenshot response (`{value:"<base64>"}`), enforcing
 * byte and pixel limits BEFORE decoding/allocating more than necessary.
 */
export function decodeScreenshotValue(
  json: unknown,
  limits: { max_bytes: number; max_pixels?: number },
): ScreenshotData {
  const value = webDriverValue(json);
  if (typeof value !== 'string' || value.length === 0) {
    throw new AutomationError('ADAPTER_UNAVAILABLE', '截屏响应缺少 base64 数据', {
      retryable: true,
      details: { reason: 'invalid_screenshot_response' },
    });
  }
  const normalized = value.replace(/\s+/g, '');
  if (normalized.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    throw new AutomationError('ADAPTER_UNAVAILABLE', '截屏响应不是有效 base64', {
      retryable: true,
      details: { reason: 'invalid_base64' },
    });
  }
  let padding = 0;
  if (normalized.endsWith('==')) padding = 2;
  else if (normalized.endsWith('=')) padding = 1;
  const estimatedBytes = Math.floor((normalized.length * 3) / 4) - padding;
  if (estimatedBytes > limits.max_bytes) {
    throw new AutomationError('RESOURCE_LIMIT', '截屏数据超过 frame.max_image_bytes 上限', {
      retryable: false,
      details: { reason: 'image_too_large', limit_bytes: limits.max_bytes },
    });
  }
  const decoded = Buffer.from(normalized, 'base64');
  if (decoded.length > limits.max_bytes) {
    throw new AutomationError('RESOURCE_LIMIT', '截屏数据超过 frame.max_image_bytes 上限', {
      retryable: false,
      details: { reason: 'image_too_large', limit_bytes: limits.max_bytes },
    });
  }
  // Buffer is a Uint8Array; no additional full-size copy is needed.
  const bytes = asUint8ArrayView(decoded);
  const dims = imageDimensions(bytes);
  if (dims === null) {
    throw new AutomationError('ADAPTER_UNAVAILABLE', '截屏数据不是受支持的 PNG/JPEG', {
      retryable: true,
      details: { reason: 'image_invalid' },
    });
  }
  const maxPixels = limits.max_pixels ?? MAX_CAPTURE_PIXELS;
  if (!Number.isFinite(dims.width) || !Number.isFinite(dims.height) || dims.width * dims.height > maxPixels) {
    throw new AutomationError('RESOURCE_LIMIT', '截图像素数超过上限', {
      retryable: false,
      details: { reason: 'image_pixel_limit', max_pixels: maxPixels },
    });
  }
  return { bytes, mime: dims.mime, width: dims.width, height: dims.height };
}
