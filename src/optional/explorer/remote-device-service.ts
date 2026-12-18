import { AutomationError, toAutomationError } from '../../contracts/errors.js';
import type { ProcessHandle } from '../../ports/core.js';
import type { RuntimeCore } from '../../core/runtime-core.js';

const TERMINAL_DEFAULT_TIMEOUT_MS = 10_000;
const TERMINAL_MAX_TIMEOUT_MS = 30_000;
const TERMINAL_OUTPUT_LIMIT_BYTES = 64 * 1024;
const TERMINAL_COMMAND_MAX_CHARS = 2_048;
const REMOTE_CONNECT_TIMEOUT_MS = 12_000;
const ENDPOINT_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?:\d{1,5}$/;

export interface TerminalResult {
  target_id: string;
  exit_code: number | null;
  timed_out: boolean;
  stdout: string;
  stderr: string;
  stdout_bytes: number;
  stderr_bytes: number;
  truncated: boolean;
  redaction_masks: number;
  duration_ms: number;
}

export interface RemoteConnectResult {
  connected: boolean;
  endpoint: string;
  message: string;
  already_connected: boolean;
  duration_ms: number;
}

function invalidArgument(pointer: string, message: string, reason?: string): never {
  throw new AutomationError('INVALID_ARGUMENT', message, {
    retryable: false,
    details: { pointer, ...(reason !== undefined ? { reason } : {}) },
  });
}

function collectOutput(handle: ProcessHandle): Promise<{
  stdout: string;
  stderr: string;
  stdout_bytes: number;
  stderr_bytes: number;
  truncated: boolean;
}> {
  if (handle.collect) return handle.collect(TERMINAL_OUTPUT_LIMIT_BYTES);
  return Promise.resolve({ stdout: '', stderr: '', stdout_bytes: 0, stderr_bytes: 0, truncated: false });
}

/** 等待进程退出或调用方取消，并在先到者完成后移除连接级 abort 监听避免累积。 */
async function waitExitOrAbort(
  handle: ProcessHandle,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<
  | { kind: 'exit'; result: { exited: boolean; code: number | null; signal: string | null } }
  | { kind: 'aborted' }
> {
  if (signal.aborted) return { kind: 'aborted' };
  let onAbort: (() => void) | null = null;
  const aborted = new Promise<{ kind: 'aborted' }>((resolve) => {
    onAbort = () => resolve({ kind: 'aborted' });
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([
      handle.waitExit(timeoutMs).then((result) => ({ kind: 'exit' as const, result })),
      aborted,
    ]);
  } finally {
    if (onAbort !== null) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * 远程调试的受控设备能力：设备终端仅通过已配置的 adb 对目标设备 serial
 * 执行 shell，不执行宿主 shell；远程连接仅调用 adb connect 并校验地址格式。
 * 所有原生命令都以 argv 传入，不经过宿主 shell 插值。
 */
export class RemoteDeviceService {
  constructor(private readonly core: RuntimeCore) {}

  /**
   * 设备终端是 Android ADB 的旁路执行入口，不经过 ActionService 的命令账本；
   * 因此在这里补一条同语义的安全审计（只含长度、退出码、字节数与耗时，绝不写命令原文/输出）。
   */
  private async auditTerminal(
    principal: string,
    targetId: string,
    leaseId: string,
    commandLength: number,
    outcome: 'ok' | 'failed' | 'cancelled',
    errorCode: string | null,
    durationMs: number,
    details: Record<string, import('../../contracts/errors.js').SafeDetail>,
  ): Promise<void> {
    const runtime = this.core.runtimes.get(targetId);
    await this.core.audit({
      occurred_at: this.core.clock.wall_now_ms(),
      principal_id: principal,
      target_id: targetId,
      ...(runtime ? { session_id: runtime.sessionId, epoch: runtime.epoch } : {}),
      lease_id: leaseId,
      event_type: outcome === 'ok' ? 'command.applied' : 'command.failed',
      kind: 'action',
      outcome,
      action: 'terminal',
      error_code: errorCode,
      duration_ms: durationMs,
      details_safe: { command_length: commandLength, ...details },
    });
  }

  private targetSerial(targetId: string): { serial: string; target: { kind: string; transport: string } } {
    const target = this.core.targets.get(targetId);
    if (!target) {
      throw new AutomationError('TARGET_NOT_FOUND', '未找到目标', {
        retryable: false,
        details: { reason: 'target_not_found' },
      });
    }
    const serial = target.scope.serial;
    if (target.kind !== 'android' || typeof serial !== 'string' || serial.length === 0) {
      throw new AutomationError('CAPABILITY_UNSUPPORTED', '当前目标不支持设备终端', {
        retryable: false,
        details: { reason: 'device_terminal_unavailable' },
      });
    }
    return { serial, target };
  }

  private requireOwnedLease(targetId: string, principal: string, leaseId: string): void {
    const lease = this.core.leaseManager.getLease(leaseId);
    if (
      !lease ||
      lease.target_id !== targetId ||
      lease.owner_principal_id !== principal ||
      lease.state !== 'active'
    ) {
      throw new AutomationError('LEASE_EXPIRED', '执行设备终端前需要本页面持有的有效租约', {
        retryable: false,
        details: { reason: 'terminal_requires_active_lease' },
      });
    }
  }

  async runTerminal(
    principal: string,
    req: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<TerminalResult> {
    const allowed = new Set(['target_id', 'lease_id', 'command', 'timeout_ms']);
    for (const key of Object.keys(req)) {
      if (!allowed.has(key)) invalidArgument(`/${key}`, `不支持的字段 ${key}`, 'unknown_field');
    }
    if (typeof req.target_id !== 'string' || req.target_id.length < 1 || req.target_id.length > 256) {
      invalidArgument('/target_id', 'target_id 格式非法');
    }
    if (typeof req.lease_id !== 'string' || req.lease_id.length < 1 || req.lease_id.length > 256) {
      invalidArgument('/lease_id', 'lease_id 必须为字符串');
    }
    if (typeof req.command !== 'string') invalidArgument('/command', 'command 必须为字符串');
    const command = req.command.trim();
    if (command.length < 1 || command.length > TERMINAL_COMMAND_MAX_CHARS) {
      invalidArgument('/command', `command 长度必须为 1..${TERMINAL_COMMAND_MAX_CHARS} 个字符`);
    }
    // NUL 会截断 argv，直接拒绝；其余内容作为设备端 shell 的单条命令执行。
    if (command.includes('\u0000')) invalidArgument('/command', 'command 不能包含 NUL 字符');
    let timeoutMs = TERMINAL_DEFAULT_TIMEOUT_MS;
    if (req.timeout_ms !== undefined) {
      if (
        typeof req.timeout_ms !== 'number' ||
        !Number.isInteger(req.timeout_ms) ||
        req.timeout_ms < 1_000 ||
        req.timeout_ms > TERMINAL_MAX_TIMEOUT_MS
      ) {
        invalidArgument('/timeout_ms', `timeout_ms 必须为 1000..${TERMINAL_MAX_TIMEOUT_MS} 的整数`);
      }
      timeoutMs = req.timeout_ms;
    }
    const { serial } = this.targetSerial(req.target_id);
    this.requireOwnedLease(req.target_id, principal, req.lease_id);
    const startedMono = this.core.clock.mono_now_ms();
    let handle: ProcessHandle;
    try {
      handle = await this.core.host.process.spawnOwned({
        command: this.core.config.targets.android.adb_path,
        // adb 会把 shell 之后的参数用空格拼接后交给设备端 shell；只传一个
        // 原始命令参数才能避免 `sh -c echo x` 丢引号/参数，命令本身已在设备侧解析。
        args: ['-s', serial, 'shell', command],
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
    } catch (error) {
      const auto = toAutomationError(error, 'ADAPTER_UNAVAILABLE');
      const failure = new AutomationError('ADAPTER_UNAVAILABLE', '无法启动 adb 设备终端', {
        retryable: true,
        details: { reason: 'adb_spawn_failed' },
        cause_code: auto.safe.code,
      });
      await this.auditTerminal(
        principal,
        req.target_id,
        req.lease_id,
        command.length,
        'failed',
        failure.safe.code,
        Math.max(0, this.core.clock.mono_now_ms() - startedMono),
        { phase: 'spawn_failed' },
      );
      throw failure;
    }
    let exited: { exited: boolean; code: number | null; signal: string | null };
    try {
      // 同时监听调用方取消，避免浏览器关闭后仍让设备命令占满超时窗口。
      const winner = await waitExitOrAbort(handle, timeoutMs, signal);
      if (winner.kind === 'aborted') {
        await handle.killTree('SIGKILL');
        await handle.waitExit(1_000);
        throw new AutomationError('CANCELLED', '设备终端命令已取消', {
          retryable: false,
          details: { reason: 'terminal_cancelled' },
        });
      }
      exited = winner.result;
      if (!exited.exited) {
        // 设备端命令超时必须终止自己的进程，返回明确 timed_out，而不是伪装成功。
        await handle.killTree('SIGKILL');
        await handle.waitExit(2_000);
      }
    } catch (error) {
      if (error instanceof AutomationError) {
        const cancelled = error.safe.code === 'CANCELLED';
        await this.auditTerminal(
          principal,
          req.target_id,
          req.lease_id,
          command.length,
          cancelled ? 'cancelled' : 'failed',
          error.safe.code,
          Math.max(0, this.core.clock.mono_now_ms() - startedMono),
          { phase: 'wait_failed' },
        );
        throw error;
      }
      await handle.killTree('SIGKILL').catch(() => undefined);
      const failure = new AutomationError('ADAPTER_UNAVAILABLE', '等待设备终端结果失败', {
        retryable: true,
        details: { reason: 'terminal_wait_failed' },
      });
      await this.auditTerminal(
        principal,
        req.target_id,
        req.lease_id,
        command.length,
        'failed',
        failure.safe.code,
        Math.max(0, this.core.clock.mono_now_ms() - startedMono),
        { phase: 'wait_failed' },
      );
      throw failure;
    }
    const output = await collectOutput(handle).catch(() => ({
      stdout: '',
      stderr: '',
      stdout_bytes: 0,
      stderr_bytes: 0,
      truncated: false,
    }));
    // shell 输出可能带凭据/令牌；工作台展示和日志均使用统一脱敏结果。
    const stdoutRedacted = this.core.redactor.redactText(output.stdout);
    const stderrRedacted = this.core.redactor.redactText(output.stderr);
    const durationMs = Math.max(0, this.core.clock.mono_now_ms() - startedMono);
    const timedOut = !exited.exited;
    const truncated =
      output.truncated ||
      output.stdout_bytes >= TERMINAL_OUTPUT_LIMIT_BYTES ||
      output.stderr_bytes >= TERMINAL_OUTPUT_LIMIT_BYTES;
    await this.auditTerminal(
      principal,
      req.target_id,
      req.lease_id,
      command.length,
      timedOut ? 'failed' : 'ok',
      timedOut ? 'ACTION_TIMEOUT' : null,
      durationMs,
      {
        exit_code: timedOut ? null : exited.code,
        timed_out: timedOut,
        stdout_bytes: output.stdout_bytes,
        stderr_bytes: output.stderr_bytes,
        truncated,
      },
    );
    this.core.logger.log('info', 'explorer.terminal_exec', {
      target_id: req.target_id,
      exit_code: timedOut ? null : exited.code,
      timed_out: timedOut,
      duration_ms: durationMs,
      stdout_bytes: output.stdout_bytes,
      stderr_bytes: output.stderr_bytes,
    });
    return {
      target_id: req.target_id,
      exit_code: timedOut ? null : exited.code,
      timed_out: timedOut,
      stdout: stdoutRedacted.text,
      stderr: stderrRedacted.text,
      stdout_bytes: output.stdout_bytes,
      stderr_bytes: output.stderr_bytes,
      truncated,
      redaction_masks: stdoutRedacted.masks + stderrRedacted.masks,
      duration_ms: durationMs,
    };
  }

  async connectRemote(req: Record<string, unknown>, signal: AbortSignal): Promise<RemoteConnectResult> {
    const allowed = new Set(['endpoint']);
    for (const key of Object.keys(req)) {
      if (!allowed.has(key)) invalidArgument(`/${key}`, `不支持的字段 ${key}`, 'unknown_field');
    }
    if (typeof req.endpoint !== 'string') invalidArgument('/endpoint', 'endpoint 必须为 host:port 字符串');
    const endpoint = req.endpoint.trim();
    if (!ENDPOINT_PATTERN.test(endpoint)) {
      invalidArgument('/endpoint', '远程设备地址必须是 host:port（端口 1..65535）', 'invalid_endpoint');
    }
    const port = Number(endpoint.slice(endpoint.lastIndexOf(':') + 1));
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      invalidArgument('/endpoint', '远程设备端口必须在 1..65535', 'invalid_endpoint');
    }
    const startedMono = this.core.clock.mono_now_ms();
    let handle: ProcessHandle;
    try {
      handle = await this.core.host.process.spawnOwned({
        command: this.core.config.targets.android.adb_path,
        args: ['connect', endpoint],
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
    } catch (error) {
      const auto = toAutomationError(error, 'ADAPTER_UNAVAILABLE');
      throw new AutomationError('ADAPTER_UNAVAILABLE', '无法启动 adb 远程连接', {
        retryable: true,
        details: { reason: 'adb_spawn_failed' },
        cause_code: auto.safe.code,
      });
    }
    let exited: { exited: boolean; code: number | null };
    try {
      const winner = await waitExitOrAbort(handle, REMOTE_CONNECT_TIMEOUT_MS, signal);
      if (winner.kind === 'aborted') {
        await handle.killTree('SIGKILL');
        throw new AutomationError('CANCELLED', '远程连接已取消', {
          retryable: false,
          details: { reason: 'connect_cancelled' },
        });
      }
      exited = winner.result;
      if (!exited.exited) await handle.killTree('SIGKILL');
    } catch (error) {
      await handle.killTree('SIGKILL').catch(() => undefined);
      if (error instanceof AutomationError) throw error;
      throw new AutomationError('ADAPTER_UNAVAILABLE', '等待远程连接结果失败', {
        retryable: true,
        details: { reason: 'connect_wait_failed' },
      });
    }
    const output = await collectOutput(handle).catch(() => ({
      stdout: '',
      stderr: '',
      stdout_bytes: 0,
      stderr_bytes: 0,
      truncated: false,
    }));
    const combined = [output.stdout, output.stderr]
      .filter((part) => part.trim().length > 0)
      .join('\n')
      .trim();
    const safeMessage = this.core.redactor.redactText(combined).text.slice(0, 2_000);
    const lower = output.stdout.toLowerCase();
    const already = lower.includes('already connected');
    const connected = exited.exited && exited.code === 0 && (lower.includes('connected to') || already);
    const timedOut = !exited.exited;
    const defaultMessage = timedOut ? '远程连接超时' : connected ? '远程设备已连接' : '远程设备连接失败';
    const result = {
      connected,
      endpoint,
      message: safeMessage.length > 0 ? safeMessage : defaultMessage,
      already_connected: already,
      duration_ms: Math.max(0, this.core.clock.mono_now_ms() - startedMono),
    };
    this.core.logger.log(connected ? 'info' : 'warn', 'explorer.remote_connect', {
      endpoint,
      connected,
      already_connected: already,
      duration_ms: result.duration_ms,
    });
    return result;
  }
}
