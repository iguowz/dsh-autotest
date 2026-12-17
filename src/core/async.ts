import { AutomationError } from '../contracts/errors.js';
import type { Deadline } from '../contracts/types.js';
import type { Clock, TimerHandle } from '../ports/core.js';

export function deadlineAfter(clock: Clock, timeout_ms: number): Deadline {
  return { mono_deadline_ms: clock.mono_now_ms() + Math.max(0, timeout_ms) };
}

export function remainingMs(clock: Clock, deadline: Deadline): number {
  return Math.max(0, deadline.mono_deadline_ms - clock.mono_now_ms());
}

export function throwIfAborted(signal: AbortSignal | undefined, reason = 'cancelled'): void {
  if (signal?.aborted) {
    throw new AutomationError('CANCELLED', '操作已取消', {
      retryable: false,
      details: { reason },
    });
  }
}

/** Links several cancellation sources into one disposable controller. */
export function linkSignals(...signals: Array<AbortSignal | undefined>): {
  signal: AbortSignal;
  abort: (reason?: unknown) => void;
  dispose: () => void;
} {
  const controller = new AbortController();
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  const listeners: Array<{ signal: AbortSignal; fn: () => void }> = [];
  for (const source of active) {
    if (source.aborted) {
      controller.abort(source.reason);
      break;
    }
    const fn = (): void => controller.abort(source.reason);
    source.addEventListener('abort', fn, { once: true });
    listeners.push({ signal: source, fn });
  }
  return {
    signal: controller.signal,
    abort: (reason?: unknown) => {
      if (!controller.signal.aborted) controller.abort(reason);
    },
    dispose: () => {
      for (const listener of listeners) listener.signal.removeEventListener('abort', listener.fn);
    },
  };
}

/**
 * Clock-driven delay that always cleans up its timer and abort listener. Maps
 * external abort to CANCELLED; callers may catch and remap when needed.
 */
export function sleep(
  clock: Clock,
  delay_ms: number,
  signal?: AbortSignal,
  reason = 'cancelled',
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      new AutomationError('CANCELLED', '操作已取消', { retryable: false, details: { reason } }),
    );
  }
  if (delay_ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: TimerHandle | null = null;
    const cleanup = (): void => {
      if (timer) timer.cancel();
      timer = null;
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new AutomationError('CANCELLED', '操作已取消', { retryable: false, details: { reason } }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = clock.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }, delay_ms);
  });
}

/** Race an operation against a clock timer and optional abort signal. */
export async function withTimeout<T>(
  clock: Clock,
  timeout_ms: number,
  signal: AbortSignal | undefined,
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutError: () => AutomationError,
): Promise<T> {
  const linked = linkSignals(signal);
  const timer = clock.setTimeout(
    () => linked.abort(new Error('operation deadline exceeded')),
    Math.max(0, timeout_ms),
  );
  try {
    const result = await Promise.race([
      operation(linked.signal),
      new Promise<never>((_, reject) => {
        const onAbort = (): void => {
          if (signal?.aborted) {
            reject(new AutomationError('CANCELLED', '操作已取消', { retryable: false }));
          } else {
            reject(timeoutError());
          }
        };
        if (linked.signal.aborted) onAbort();
        else linked.signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
    return result;
  } finally {
    timer.cancel();
    linked.dispose();
  }
}

export function isAbortErrorLike(error: unknown): boolean {
  return (
    (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) ||
    (error instanceof AutomationError && error.safe.code === 'CANCELLED')
  );
}

export function createOperationContext(opts: {
  clock: Clock;
  ids: { next(prefix: 'req'): string };
  principal_id: string;
  signal?: AbortSignal | undefined;
  timeout_ms: number;
  target_id?: string;
  session_id?: string;
  epoch?: string;
  cmd_id?: string;
  case_id?: string;
}): {
  ctx: import('../contracts/raw.js').OperationContext;
  deadline: Deadline;
  signal: AbortSignal;
  dispose: () => void;
} {
  const linked = linkSignals(opts.signal);
  const deadline = deadlineAfter(opts.clock, opts.timeout_ms);
  const trace: {
    principal_id: string;
    request_id: string;
    target_id?: string;
    session_id?: string;
    epoch?: string;
    cmd_id?: string;
    case_id?: string;
  } = {
    principal_id: opts.principal_id,
    request_id: opts.ids.next('req'),
  };
  if (opts.target_id !== undefined) trace.target_id = opts.target_id;
  if (opts.session_id !== undefined) trace.session_id = opts.session_id;
  if (opts.epoch !== undefined) trace.epoch = opts.epoch;
  if (opts.cmd_id !== undefined) trace.cmd_id = opts.cmd_id;
  if (opts.case_id !== undefined) trace.case_id = opts.case_id;
  return {
    ctx: { signal: linked.signal, deadline, trace },
    deadline,
    signal: linked.signal,
    dispose: linked.dispose,
  };
}
