import { AutomationError, isAutomationError } from '../../contracts/errors.js';
import type { ResolvedConfig } from '../../contracts/config.js';
import type { HostPorts, ProcessHandle } from '../../ports/core.js';

/**
 * Small ADB helper owned by the WebView CDP adapter. It intentionally does not
 * import the Android ADB adapter: every command goes through the injected
 * ProcessPort as an owned process, with bounded output, cancellation, and
 * timeout. No shell string concatenation is used locally; device-side shell
 * commands receive fixed argv arrays built only from validated values.
 */

export interface AdbExecOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface AdbExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
  truncated: boolean;
}

export interface AdbDevice {
  serial: string;
  state: string;
}

const DEFAULT_MAX_BYTES = 512 * 1024;
const CLEANUP_TIMEOUT_MS = 3_000;

function adbUnavailable(reason: string, message: string): AutomationError {
  return new AutomationError('ADAPTER_UNAVAILABLE', message, {
    retryable: true,
    details: { reason },
  });
}

/** `adb devices` / `adb devices -l` parser. Only the serial and state columns are retained. */
export function parseAdbDevices(stdout: string): AdbDevice[] {
  const devices: AdbDevice[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (line.startsWith('List of devices') || line.startsWith('*')) continue;
    const parts = line.split(/\s+/);
    const serial = parts[0];
    const state = parts[1];
    if (!serial || !state) continue;
    // Transport lines like "adb server version ..." are not devices.
    if (!/^[A-Za-z0-9._:-]+$/.test(serial)) continue;
    const normalized = state.toLowerCase();
    if (seen.has(serial)) continue;
    seen.add(serial);
    devices.push({ serial, state: normalized });
  }
  return devices;
}

/** Parses `pidof <pkg>` output into unique positive pids. */
export function parsePidOf(stdout: string): number[] {
  const pids = new Set<number>();
  for (const token of stdout.trim().split(/\s+/)) {
    if (!/^\d{1,10}$/.test(token)) continue;
    const pid = Number(token);
    if (Number.isSafeInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids].sort((a, b) => a - b);
}

/**
 * Parse `ps -A` rows into `(pid, processName)` pairs. Android/toybox and
 * procps formats both put the command name last and the numeric PID in the
 * second column; malformed/header rows are ignored. Callers must still compare
 * names exactly (never substring) before trusting a package identity.
 */
export function parsePsProcesses(stdout: string): Array<{ pid: number; name: string }> {
  const byPid = new Map<number, string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    const name = parts[parts.length - 1] ?? '';
    if (name.length === 0) continue;
    const pidText = parts[1] ?? '';
    if (!/^\d{1,10}$/.test(pidText)) continue;
    const pid = Number(pidText);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    if (!byPid.has(pid)) byPid.set(pid, name);
  }
  return [...byPid.entries()].sort(([a], [b]) => a - b).map(([pid, name]) => ({ pid, name }));
}

/**
 * Whitelist PID lookup over `ps -A`: the last column must equal the package
 * name exactly and column 2 must be numeric. Substring matches are rejected.
 */
export function parsePsForPackage(stdout: string, packageName: string): number[] {
  const pids = new Set<number>();
  for (const entry of parsePsProcesses(stdout)) {
    if (entry.name === packageName) pids.add(entry.pid);
  }
  return [...pids].sort((a, b) => a - b);
}

/**
 * Extracts the Path column of /proc/net/unix and normalizes abstract sockets
 * (leading '@') to the plain name accepted by `adb forward localabstract:`.
 * Filesystem sockets stay absolute; protocol lines without a path are skipped.
 */
export function parseUnixSockets(stdout: string): string[] {
  const sockets: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('Num')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 8) continue;
    const rawPath = parts[7] ?? '';
    if (!rawPath.startsWith('@') && !rawPath.startsWith('/')) continue;
    const normalized = rawPath.startsWith('@') ? rawPath.slice(1) : rawPath;
    if (normalized.length === 0 || seen.has(rawPath)) continue;
    seen.add(rawPath);
    sockets.push(rawPath);
  }
  return sockets;
}

/**
 * Selects sockets belonging to exactly this pid:
 *   webview_devtools_remote_<pid>            (plain or abstract '@')
 *   webview_devtools_remote_<pid>_<suffix>   (same-pid variants only)
 * A different pid with the same numeric prefix never matches. Exact names are
 * preferred over suffixed variants; the result uses forward-ready names.
 */
export function webviewSocketCandidates(sockets: readonly string[], pid: number): string[] {
  const base = `webview_devtools_remote_${pid}`;
  const exact: string[] = [];
  const variants: string[] = [];
  const seen = new Set<string>();
  for (const raw of sockets) {
    const isAbstract = raw.startsWith('@');
    const name = isAbstract ? raw.slice(1) : raw;
    // A filesystem socket is not an Android abstract WebView devtools socket; forward
    // only abstract/plain names through localabstract.
    if (name.startsWith('/')) continue;
    if (name === base) {
      // Prefer the '@'-prefixed abstract form when both lines exist, but keep a single entry.
      if (isAbstract && !seen.has(base)) {
        seen.add(base);
        exact.push(base);
      } else if (!seen.has(base) && !exact.includes(base)) {
        // Only add the plain form when no abstract form was seen before; if an abstract
        // form shows up later it replaces this entry below.
        exact.push(base);
      }
      // Keep raw abstract marker away from the forward name; adb localabstract adds it.
      seen.add(base);
      continue;
    }
    if (name.startsWith(`${base}_`) || name.startsWith(`${base}-`)) {
      if (!seen.has(name)) {
        seen.add(name);
        variants.push(name);
      }
    }
  }
  // Sort variants for deterministic discovery; exact sockets always come first.
  exact.sort((a, b) => a.localeCompare(b));
  variants.sort((a, b) => a.localeCompare(b));
  return [...new Set([...exact, ...variants])];
}

/**
 * Extract owning PIDs from WebView devtools abstract socket names
 * (`webview_devtools_remote_<pid>` / same-pid suffixed variants). Filesystem
 * sockets and unrelated abstract sockets are ignored. Used by unrestricted
 * discovery (empty whitelist) so we only inspect packages that actually own a
 * WebView debugging socket instead of enumerating every installed package.
 */
export function webviewSocketPids(sockets: readonly string[]): number[] {
  const pids = new Set<number>();
  for (const raw of sockets) {
    const isAbstract = raw.startsWith('@');
    const name = isAbstract ? raw.slice(1) : raw;
    if (name.startsWith('/')) continue;
    const match = /^webview_devtools_remote_(\d{1,10})(?:_|-|$)/.exec(name);
    const pidText = match?.[1];
    if (pidText === undefined) continue;
    const pid = Number(pidText);
    if (Number.isSafeInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids].sort((a, b) => a - b);
}

/** Both fd=0 (stdin closed) and fd=1/2 can be returned by toybox `forward`; accept only one numeric port. */
export function parseForwardPort(stdout: string): number | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (const line of lines) {
    if (!/^\d{1,5}$/.test(line)) continue;
    const port = Number(line);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
  }
  return null;
}

/**
 * Parses `adb forward --list` lines (`<serial> tcp:<port> localabstract:<name>`)
 * and returns ports bound to the exact serial/socket pair. Used only when the
 * newer `forward tcp:0` command prints no port on stdout.
 */
export function parseForwardListForSocket(stdout: string, serial: string, socket: string): number[] {
  const ports: number[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const parts = rawLine.trim().split(/\s+/);
    if (parts.length < 3) continue;
    if (parts[0] !== serial) continue;
    if (parts[1] !== 'tcp:0' && !/^tcp:\d{1,5}$/.test(parts[1] ?? '')) continue;
    if (parts[2] !== `localabstract:${socket}`) continue;
    if (parts[1] === 'tcp:0') continue;
    const port = Number(parts[1]!.slice(4));
    if (Number.isInteger(port) && port >= 1 && port <= 65535 && !ports.includes(port)) ports.push(port);
  }
  return ports;
}

function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const pattern = /([A-Za-z_][\w-]*)="([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(tag)) !== null) {
    attrs[match[1]!] = match[2]!;
  }
  return attrs;
}

/** Parses uiautomator `bounds="[x1,y1][x2,y2]"` into a positive rectangle. */
export function parseUiBounds(
  text: string | undefined,
): { x: number; y: number; w: number; h: number } | null {
  if (typeof text !== 'string') return null;
  const match = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(text.trim());
  if (!match) return null;
  const x1 = Number(match[1]);
  const y1 = Number(match[2]);
  const x2 = Number(match[3]);
  const y2 = Number(match[4]);
  if (![x1, y1, x2, y2].every((value) => Number.isSafeInteger(value))) return null;
  const w = x2 - x1;
  const h = y2 - y1;
  if (w <= 0 || h <= 0) return null;
  return { x: x1, y: y1, w, h };
}

/**
 * Finds WebView window rectangles for a package in a uiautomator XML dump.
 * Only nodes with `class="android.webkit.WebView"` (or a class ending in
 * `WebView`) and the exact package attribute are considered; identical rects
 * are deduplicated so overlapping wrapper nodes do not create false ambiguity.
 */
export function parseWebViewWindows(
  xml: string,
  packageName: string,
): Array<{ x: number; y: number; w: number; h: number }> {
  const windows: Array<{ x: number; y: number; w: number; h: number }> = [];
  const seen = new Set<string>();
  const nodePattern = /<node\b[^>]*>/g;
  let match: RegExpExecArray | null;
  while ((match = nodePattern.exec(xml)) !== null) {
    const attrs = parseAttributes(match[0]);
    if (attrs.class === undefined || attrs.package !== packageName) continue;
    if (attrs.class !== 'android.webkit.WebView' && !/WebView$/.test(attrs.class)) continue;
    const rect = parseUiBounds(attrs.bounds);
    if (!rect) continue;
    const key = `${rect.x},${rect.y},${rect.w},${rect.h}`;
    if (seen.has(key)) continue;
    seen.add(key);
    windows.push(rect);
  }
  return windows;
}

/**
 * Affine capture-space (WebView viewport device px) to screen-pixel mapping for
 * the unique WebView window rectangle. Returns null unless the window rect is
 * usable and the point lies inside the captured viewport.
 */
export function mapCapturePointToScreen(
  point: { x: number; y: number },
  capture: { width: number; height: number },
  window: { x: number; y: number; w: number; h: number },
): { x: number; y: number } | null {
  if (
    !Number.isFinite(point.x) ||
    !Number.isFinite(point.y) ||
    !Number.isFinite(capture.width) ||
    !Number.isFinite(capture.height) ||
    !Number.isFinite(window.x) ||
    !Number.isFinite(window.y) ||
    !Number.isFinite(window.w) ||
    !Number.isFinite(window.h)
  ) {
    return null;
  }
  if (capture.width <= 0 || capture.height <= 0 || window.w <= 0 || window.h <= 0) return null;
  if (point.x < 0 || point.y < 0 || point.x >= capture.width || point.y >= capture.height) return null;
  const sx = window.x + (point.x / capture.width) * window.w;
  const sy = window.y + (point.y / capture.height) * window.h;
  if (!Number.isFinite(sx) || !Number.isFinite(sy)) return null;
  const rx = Math.round(sx);
  const ry = Math.round(sy);
  if (rx < window.x || ry < window.y || rx >= window.x + window.w || ry >= window.y + window.h) return null;
  return { x: rx, y: ry };
}

function collectFromStreams(
  handle: ProcessHandle,
  maxBytes: number,
): Promise<{
  stdout: string;
  stderr: string;
  stdout_bytes: number;
  stderr_bytes: number;
  truncated: boolean;
}> {
  const decoder = new TextDecoder();
  const readStream = async (
    stream: AsyncIterable<Uint8Array> | undefined,
    limit: number,
  ): Promise<{ text: string; bytes: number; truncated: boolean }> => {
    if (!stream) return { text: '', bytes: 0, truncated: false };
    let bytes = 0;
    let truncated = false;
    let text = '';
    for await (const chunk of stream) {
      bytes += chunk.length;
      if (text.length >= limit) {
        truncated = true;
        continue;
      }
      const slice = chunk.subarray(0, Math.max(0, limit - text.length));
      text += decoder.decode(slice, { stream: true });
      if (slice.length < chunk.length) truncated = true;
    }
    text += decoder.decode();
    return { text, bytes, truncated };
  };
  return Promise.all([readStream(handle.stdout, maxBytes), readStream(handle.stderr, maxBytes)]).then(
    ([out, err]) => ({
      stdout: out.text,
      stderr: err.text,
      stdout_bytes: out.bytes,
      stderr_bytes: err.bytes,
      truncated: out.truncated || err.truncated,
    }),
  );
}

async function terminateHandle(handle: ProcessHandle): Promise<void> {
  try {
    await handle.killTree('SIGTERM');
  } catch {
    // Process may already have exited between timeout and kill.
  }
  try {
    const exit = await handle.waitExit(200);
    if (!exit.exited) await handle.killTree('SIGKILL');
  } catch {
    // Best-effort escalation; owned processes are also tracked by the host supervisor.
  }
}

/**
 * Runs one ADB command as an owned process. Bounded output, host-clock timeout
 * and cancellation are enforced; timeouts/aborts terminate the owned process
 * tree. Never throws raw process errors across the adapter boundary.
 */
export async function runAdb(
  host: HostPorts,
  config: ResolvedConfig,
  args: readonly string[],
  options: AdbExecOptions = {},
): Promise<AdbExecResult> {
  const clock = host.clock;
  if (options.signal?.aborted) {
    throw new AutomationError('CANCELLED', '操作已取消', {
      retryable: false,
      details: { reason: 'cancelled' },
    });
  }
  const configuredDefault = config.targets.android.default_timeout_ms;
  const requested = options.timeoutMs ?? configuredDefault;
  const effectiveTimeout = Math.max(1, Math.min(requested, configuredDefault));
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  let handle: ProcessHandle;
  try {
    handle = await host.process.spawnOwned({
      command: config.targets.android.adb_path,
      args: [...args],
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
  } catch {
    throw adbUnavailable('adb_spawn_failed', '无法启动 ADB 命令');
  }
  if (options.signal?.aborted) {
    await terminateHandle(handle);
    throw new AutomationError('CANCELLED', '操作已取消', {
      retryable: false,
      details: { reason: 'cancelled' },
    });
  }
  const collectPromise: Promise<{
    stdout: string;
    stderr: string;
    stdout_bytes: number;
    stderr_bytes: number;
    truncated: boolean;
  }> = typeof handle.collect === 'function' ? handle.collect(maxBytes) : collectFromStreams(handle, maxBytes);
  // Prevent an unhandled rejection if we reject early on timeout/abort.
  collectPromise.catch(() => undefined);
  const collected = await new Promise<{
    stdout: string;
    stderr: string;
    stdout_bytes: number;
    stderr_bytes: number;
    truncated: boolean;
  }>((resolve, reject) => {
    let settled = false;
    let timer: { cancel(): void } | null = null;
    const cleanup = (): void => {
      if (timer) timer.cancel();
      timer = null;
      options.signal?.removeEventListener('abort', onAbort);
    };
    const fail = (error: AutomationError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      // The owned process must not outlive a cancelled/timed-out command.
      void terminateHandle(handle);
      reject(error);
    };
    const onAbort = (): void => {
      fail(
        new AutomationError('CANCELLED', '操作已取消', {
          retryable: false,
          details: { reason: 'cancelled' },
        }),
      );
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    timer = clock.setTimeout(() => {
      fail(adbUnavailable('adb_timeout', 'ADB 命令超时'));
    }, effectiveTimeout);
    collectPromise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(adbUnavailable('adb_exec_failed', 'ADB 命令执行失败'));
      },
    );
  });
  let exitInfo: { exited: boolean; code: number | null; signal: string | null };
  try {
    exitInfo = await handle.waitExit(1_000);
  } catch {
    exitInfo = { exited: false, code: null, signal: null };
  }
  if (!exitInfo.exited) {
    await terminateHandle(handle);
    throw adbUnavailable('adb_exec_failed', 'ADB 命令未正常退出');
  }
  return {
    stdout: collected.stdout,
    stderr: collected.stderr,
    code: exitInfo.code,
    truncated: collected.truncated,
  };
}

/** Convenience wrapper: `-s <serial>` prefix plus runAdb. */
export function runAdbSerial(
  host: HostPorts,
  config: ResolvedConfig,
  serial: string,
  args: readonly string[],
  options: AdbExecOptions = {},
): Promise<AdbExecResult> {
  return runAdb(host, config, ['-s', serial, ...args], options);
}

/**
 * Cleanup commands (`adb forward --remove`, temp file removal) must succeed
 * even after the caller's context was aborted or its deadline elapsed, so they
 * use a fresh timeout and no abort signal. Failures are logged, never thrown.
 */
export async function runAdbCleanup(
  host: HostPorts,
  config: ResolvedConfig,
  args: readonly string[],
): Promise<boolean> {
  try {
    const result = await runAdb(host, config, args, { timeoutMs: CLEANUP_TIMEOUT_MS, maxBytes: 32 * 1024 });
    return result.code === 0;
  } catch {
    return false;
  }
}

/** Maps an ADB helper failure to the WebView-specific attach error without leaking stderr. */
export function asWebViewAdbFailure(error: unknown, reason: string): AutomationError {
  if (isAutomationError(error)) return error;
  return new AutomationError('WEBVIEW_CDP_UNAVAILABLE', 'WebView ADB 辅助命令失败', {
    retryable: true,
    details: { reason },
  });
}
