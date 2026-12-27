import { AutomationError } from '../contracts/errors.js';
import type { Lease, LeaseId, PrincipalId, TargetId } from '../contracts/types.js';
import type { Clock, IdPort } from '../ports/core.js';
import { sha256Hex } from './canonical.js';

type LeaseEndReason = NonNullable<Lease['end_reason']>;

interface InternalLease extends Lease {
  expires_at_mono_ms: number;
  session_id: string;
  epoch: string;
}

interface InFlightWrite {
  cmd_id: string;
  started_mono_ms: number;
}

interface BarrierWaiter {
  resolve: () => void;
  reject: (error: AutomationError) => void;
}

export interface LeaseGrant {
  lease_id: LeaseId;
  target_id: TargetId;
  session_id: string;
  epoch: string;
  owner_principal_id: PrincipalId;
  mode: 'exclusive' | 'shared';
  state: 'active';
  fence: number;
  ttl_ms: number;
  acquired_at: number;
  expires_at: number;
  remaining_ttl_ms: number;
}

export interface LeaseInspectEntry {
  lease_id: string | null;
  owner_principal_id: string | null;
  owner_label: string;
  mine: boolean;
  mode: 'exclusive' | 'shared';
  state: 'active';
  fence: number;
  remaining_ttl_ms: number;
  expires_at: number;
}

export interface LeaseInspectResult {
  target_id: TargetId;
  epoch: string;
  fence_high_water: number;
  leases: LeaseInspectEntry[];
  total: number;
  returned: number;
  truncated: boolean;
}

export interface LeaseManagerOptions {
  clock: Clock;
  ids: IdPort;
  allowSharedWrites: boolean;
  onEvent?: (event: string, fields: Record<string, string | number | boolean | null>) => void;
}

/**
 * Authoritative in-memory lease and in-flight write barrier state machine.
 * Leases are never persisted and never survive an epoch change or restart.
 */
export class LeaseManager {
  private readonly clock: Clock;
  private readonly ids: IdPort;
  private readonly allowSharedWrites: boolean;
  private readonly onEvent: LeaseManagerOptions['onEvent'];
  private readonly leases = new Map<LeaseId, InternalLease>();
  private readonly fenceByEpoch = new Map<string, number>();
  private readonly inFlight = new Map<TargetId, InFlightWrite>();
  private readonly barrierWaiters = new Map<TargetId, Set<BarrierWaiter>>();
  private disposed = false;

  constructor(options: LeaseManagerOptions) {
    this.clock = options.clock;
    this.ids = options.ids;
    this.allowSharedWrites = options.allowSharedWrites;
    this.onEvent = options.onEvent;
  }

  private emit(event: string, fields: Record<string, string | number | boolean | null>): void {
    this.onEvent?.(event, fields);
  }

  private epochKey(targetId: string, epoch: string): string {
    return `${targetId}\u0000${epoch}`;
  }

  /** Lazily move every due active lease to the terminal expired state. */
  expireDue(now = this.clock.mono_now_ms()): number {
    let count = 0;
    const wall = this.clock.wall_now_ms();
    for (const lease of this.leases.values()) {
      if (lease.state === 'active' && lease.expires_at_mono_ms <= now) {
        lease.state = 'expired';
        lease.ended_at = wall;
        lease.end_reason = 'ttl_expired';
        count += 1;
        this.emit('lease.expired', {
          target_id: lease.target_id,
          lease_id: lease.lease_id,
          fence: lease.fence,
        });
      }
    }
    return count;
  }

  private activeForTargetEpoch(targetId: string, epoch: string): InternalLease[] {
    const result: InternalLease[] = [];
    for (const lease of this.leases.values()) {
      if (lease.target_id === targetId && lease.epoch === epoch) {
        result.push(lease);
      }
    }
    return result;
  }

  private publicHolder(
    lease: InternalLease,
    now: number,
  ): {
    mode: 'exclusive' | 'shared';
    expires_at: number;
    remaining_ttl_ms: number;
    owner_label: string;
  } {
    return {
      mode: lease.mode,
      expires_at: lease.expires_at,
      remaining_ttl_ms: Math.max(0, lease.expires_at_mono_ms - now),
      owner_label: this.ownerLabel(lease.owner_principal_id, lease.target_id, lease.epoch),
    };
  }

  private ownerLabel(owner: string, targetId: string, epoch: string): string {
    return 'p-' + sha256Hex(`${owner}:${targetId}:${epoch}`).slice(0, 8);
  }

  private notifyBarrier(targetId: TargetId, error?: AutomationError): void {
    const set = this.barrierWaiters.get(targetId);
    if (!set) return;
    this.barrierWaiters.delete(targetId);
    for (const waiter of set) {
      if (error) waiter.reject(error);
      else waiter.resolve();
    }
  }

  private waitForBarrier(targetId: TargetId, untilMono: number, signal?: AbortSignal): Promise<void> {
    const remaining = untilMono - this.clock.mono_now_ms();
    if (remaining <= 0) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const waiter: BarrierWaiter = {
        resolve: () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        },
        reject: (error: AutomationError) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      };
      let timer: import('../ports/core.js').TimerHandle | null = null;
      const cleanup = (): void => {
        if (timer) timer.cancel();
        timer = null;
        signal?.removeEventListener('abort', onAbort);
        this.barrierWaiters.get(targetId)?.delete(waiter);
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new AutomationError('CANCELLED', '等待在途写屏障已取消', { retryable: false }));
      };
      let set = this.barrierWaiters.get(targetId);
      if (!set) {
        set = new Set();
        this.barrierWaiters.set(targetId, set);
      }
      set.add(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = this.clock.setTimeout(waiter.resolve, remaining);
    });
  }

  /**
   * Acquire a lease. Checks conflict first (immediate), then waits for any
   * in-flight write barrier with both wait_inflight_ms and the overall deadline
   * as hard bounds, re-checking conflicts after every wake-up.
   */
  async acquire(input: {
    target_id: TargetId;
    session_id: string;
    epoch: string;
    principal_id: PrincipalId;
    mode: 'exclusive' | 'shared';
    ttl_ms: number;
    wait_inflight_ms: number;
    timeout_ms: number;
    signal?: AbortSignal;
  }): Promise<LeaseGrant> {
    if (this.disposed) {
      throw new AutomationError('LEASE_CONFLICT', '租约管理器已释放，拒绝新租约', {
        retryable: false,
        details: { reason: 'disposed' },
      });
    }
    if (input.mode === 'shared' && !this.allowSharedWrites) {
      throw new AutomationError('PERMISSION_DENIED', '共享写租约未启用', {
        retryable: false,
        details: { reason: 'shared_writes_disabled' },
      });
    }
    const startedMono = this.clock.mono_now_ms();
    const overallDeadline = startedMono + input.timeout_ms;
    const barrierDeadline = Math.min(overallDeadline, startedMono + input.wait_inflight_ms);
    for (;;) {
      if (this.disposed) {
        throw new AutomationError('LEASE_CONFLICT', '租约管理器已释放，等待已中止', {
          retryable: false,
          details: { reason: 'disposed' },
        });
      }
      if (input.signal?.aborted) {
        throw new AutomationError('CANCELLED', '租约申请已取消', { retryable: false });
      }
      const now = this.clock.mono_now_ms();
      this.expireDue(now);
      const epochLeases = this.activeForTargetEpoch(input.target_id, input.epoch);
      const active = epochLeases.filter((lease) => lease.state === 'active');
      const conflicts =
        input.mode === 'exclusive' ? active : active.filter((lease) => lease.mode === 'exclusive');
      if (conflicts.length > 0) {
        const holders = conflicts.map((lease) => this.publicHolder(lease, now));
        throw new AutomationError('LEASE_CONFLICT', '目标当前存在冲突的写租约', {
          retryable: true,
          details: {
            holders,
            retry_after_ms: Math.max(1, Math.min(...holders.map((holder) => holder.remaining_ttl_ms))),
          },
        });
      }
      const inflight = this.inFlight.get(input.target_id);
      if (inflight) {
        if (now >= barrierDeadline) {
          throw new AutomationError('LEASE_CONFLICT', '等待在途写结束超时', {
            retryable: true,
            details: {
              reason: 'inflight_barrier',
              retry_after_ms: 1000,
              inflight: { elapsed_ms: Math.max(0, now - inflight.started_mono_ms) },
            },
          });
        }
        await this.waitForBarrier(input.target_id, barrierDeadline, input.signal);
        continue;
      }
      if (now >= overallDeadline) {
        throw new AutomationError('LEASE_CONFLICT', '等待授予租约超时', {
          retryable: true,
          details: { retry_after_ms: 1000 },
        });
      }
      // All decisions and the grant happen synchronously after the loop's last await.
      const key = this.epochKey(input.target_id, input.epoch);
      const fence = (this.fenceByEpoch.get(key) ?? 0) + 1;
      this.fenceByEpoch.set(key, fence);
      const wall = this.clock.wall_now_ms();
      const lease: InternalLease = {
        lease_id: this.ids.next('ls'),
        target_id: input.target_id,
        session_id: input.session_id,
        epoch: input.epoch,
        owner_principal_id: input.principal_id,
        mode: input.mode,
        state: 'active',
        fence,
        ttl_ms: input.ttl_ms,
        acquired_at: wall,
        expires_at: wall + input.ttl_ms,
        expires_at_mono_ms: now + input.ttl_ms,
      };
      this.leases.set(lease.lease_id, lease);
      this.pruneTerminal(input.target_id);
      this.emit('lease.acquired', {
        target_id: lease.target_id,
        lease_id: lease.lease_id,
        mode: lease.mode,
        fence: lease.fence,
        ttl_ms: lease.ttl_ms,
      });
      return this.grantView(lease);
    }
  }

  private grantView(lease: InternalLease): LeaseGrant {
    return {
      lease_id: lease.lease_id,
      target_id: lease.target_id,
      session_id: lease.session_id,
      epoch: lease.epoch,
      owner_principal_id: lease.owner_principal_id,
      mode: lease.mode,
      state: 'active',
      fence: lease.fence,
      ttl_ms: lease.ttl_ms,
      acquired_at: lease.acquired_at,
      expires_at: lease.expires_at,
      remaining_ttl_ms: Math.max(0, lease.expires_at_mono_ms - this.clock.mono_now_ms()),
    };
  }

  private getOwned(lease_id: string, principal_id: string, target_id?: string): InternalLease {
    const lease = this.leases.get(lease_id);
    if (!lease || (target_id !== undefined && lease.target_id !== target_id)) {
      throw new AutomationError('LEASE_EXPIRED', '租约不存在或已被清理', {
        details: { reason: 'unknown_or_expired' },
      });
    }
    if (lease.owner_principal_id !== principal_id) {
      throw new AutomationError('PERMISSION_DENIED', '租约不属于当前调用方', {
        retryable: false,
        details: { reason: 'lease_not_owned' },
      });
    }
    return lease;
  }

  renew(input: { target_id: TargetId; lease_id: LeaseId; principal_id: PrincipalId; ttl_ms?: number }): {
    action: 'renew';
    target_id: string;
    lease_id: string;
    state: 'active';
    fence: number;
    ttl_ms: number;
    renewed_at: number;
    expires_at: number;
    remaining_ttl_ms: number;
  } {
    const now = this.clock.mono_now_ms();
    this.expireDue(now);
    const lease = this.getOwned(input.lease_id, input.principal_id, input.target_id);
    if (lease.state !== 'active' || lease.expires_at_mono_ms <= now) {
      throw new AutomationError('LEASE_EXPIRED', '租约已过期或失效，不能续租', {
        details: { state: lease.state, reason: 'lease_not_active' },
      });
    }
    const ttl = input.ttl_ms ?? lease.ttl_ms;
    const wall = this.clock.wall_now_ms();
    lease.ttl_ms = ttl;
    lease.expires_at_mono_ms = now + ttl;
    lease.expires_at = wall + ttl;
    lease.renewed_at = wall;
    this.emit('lease.renewed', {
      target_id: lease.target_id,
      lease_id: lease.lease_id,
      fence: lease.fence,
      ttl_ms: ttl,
    });
    return {
      action: 'renew',
      target_id: lease.target_id,
      lease_id: lease.lease_id,
      state: 'active',
      fence: lease.fence,
      ttl_ms: ttl,
      renewed_at: wall,
      expires_at: lease.expires_at,
      remaining_ttl_ms: Math.max(0, lease.expires_at_mono_ms - now),
    };
  }

  release(input: { target_id: TargetId; lease_id: LeaseId; principal_id: PrincipalId }): {
    action: 'release';
    target_id: string;
    lease_id: string;
    released: boolean;
    state: 'released' | 'expired' | 'revoked';
    ended_at?: number;
    end_reason?: string;
    already_inactive: boolean;
  } {
    const now = this.clock.mono_now_ms();
    this.expireDue(now);
    const lease = this.getOwned(input.lease_id, input.principal_id, input.target_id);
    if (lease.state !== 'active') {
      const result: {
        action: 'release';
        target_id: string;
        lease_id: string;
        released: boolean;
        state: 'released' | 'expired' | 'revoked';
        ended_at?: number;
        end_reason?: string;
        already_inactive: boolean;
      } = {
        action: 'release',
        target_id: lease.target_id,
        lease_id: lease.lease_id,
        released: false,
        state: lease.state,
        already_inactive: true,
      };
      if (lease.ended_at !== undefined) result.ended_at = lease.ended_at;
      if (lease.end_reason !== undefined) result.end_reason = lease.end_reason;
      return result;
    }
    const wall = this.clock.wall_now_ms();
    lease.state = 'released';
    lease.ended_at = wall;
    lease.end_reason = 'released';
    this.emit('lease.released', {
      target_id: lease.target_id,
      lease_id: lease.lease_id,
      fence: lease.fence,
    });
    return {
      action: 'release',
      target_id: lease.target_id,
      lease_id: lease.lease_id,
      released: true,
      state: 'released',
      ended_at: wall,
      end_reason: 'released',
      already_inactive: false,
    };
  }

  inspect(input: {
    target_id: TargetId;
    epoch: string;
    principal_id: PrincipalId;
    lease_id?: string;
  }): LeaseInspectResult {
    const now = this.clock.mono_now_ms();
    this.expireDue(now);
    if (input.lease_id !== undefined) {
      const lease = this.getOwned(input.lease_id, input.principal_id);
      if (lease.target_id !== input.target_id) {
        throw new AutomationError('LEASE_EXPIRED', '租约不存在于该目标', {
          details: { reason: 'unknown_or_expired' },
        });
      }
    }
    const active = this.activeForTargetEpoch(input.target_id, input.epoch).filter(
      (lease) => lease.state === 'active',
    );
    const total = active.length;
    const max = 64;
    const entries: LeaseInspectEntry[] = active.slice(0, max).map((lease) => {
      const mine = lease.owner_principal_id === input.principal_id;
      return {
        lease_id: mine ? lease.lease_id : null,
        owner_principal_id: mine ? lease.owner_principal_id : null,
        owner_label: this.ownerLabel(lease.owner_principal_id, lease.target_id, lease.epoch),
        mine,
        mode: lease.mode,
        state: 'active',
        fence: lease.fence,
        remaining_ttl_ms: Math.max(0, lease.expires_at_mono_ms - now),
        expires_at: lease.expires_at,
      };
    });
    return {
      target_id: input.target_id,
      epoch: input.epoch,
      fence_high_water: this.fenceByEpoch.get(this.epochKey(input.target_id, input.epoch)) ?? 0,
      leases: entries,
      total,
      returned: entries.length,
      truncated: total > entries.length,
    };
  }

  /** Write-path validation; idempotency checks happen in CommandLedger first. */
  validateForWrite(input: {
    target_id: TargetId;
    lease_id: LeaseId;
    principal_id: PrincipalId;
    session_id: string;
    epoch: string;
    fence?: number;
  }): InternalLease {
    const now = this.clock.mono_now_ms();
    this.expireDue(now);
    const lease = this.leases.get(input.lease_id);
    if (!lease || lease.target_id !== input.target_id) {
      throw new AutomationError('LEASE_EXPIRED', '租约不存在或不属于该目标', {
        details: { reason: 'unknown_or_expired' },
      });
    }
    if (lease.owner_principal_id !== input.principal_id) {
      throw new AutomationError('PERMISSION_DENIED', '租约不属于当前调用方', {
        retryable: false,
        details: { reason: 'lease_not_owned' },
      });
    }
    if (
      lease.session_id !== input.session_id ||
      lease.epoch !== input.epoch ||
      (input.fence !== undefined && lease.fence !== input.fence)
    ) {
      throw new AutomationError('LEASE_EXPIRED', '租约与当前会话或代际不匹配', {
        details: { state: lease.state, reason: 'epoch_or_fence_mismatch' },
      });
    }
    if (lease.state !== 'active' || lease.expires_at_mono_ms <= now) {
      throw new AutomationError('LEASE_EXPIRED', '租约已过期或失效', {
        details: { state: lease.state, reason: 'lease_not_active' },
      });
    }
    return lease;
  }

  markInFlight(target_id: TargetId, cmd_id: string): void {
    this.inFlight.set(target_id, { cmd_id, started_mono_ms: this.clock.mono_now_ms() });
  }

  clearInFlight(target_id: TargetId, cmd_id?: string): boolean {
    const current = this.inFlight.get(target_id);
    if (!current) return false;
    if (cmd_id !== undefined && current.cmd_id !== cmd_id) return false;
    this.inFlight.delete(target_id);
    this.notifyBarrier(target_id);
    return true;
  }

  hasInFlight(target_id: TargetId): boolean {
    return this.inFlight.has(target_id);
  }

  inFlightInfo(target_id: TargetId): { cmd_id: string; started_mono_ms: number } | undefined {
    return this.inFlight.get(target_id);
  }

  activeCount(target_id: TargetId): number {
    this.expireDue();
    let count = 0;
    for (const lease of this.leases.values()) {
      if (lease.target_id === target_id && lease.state === 'active') count += 1;
    }
    return count;
  }

  activeCountForPrincipal(target_id: TargetId, principal_id: string): number {
    this.expireDue();
    let count = 0;
    for (const lease of this.leases.values()) {
      if (
        lease.target_id === target_id &&
        lease.owner_principal_id === principal_id &&
        lease.state === 'active'
      )
        count += 1;
    }
    return count;
  }

  private terminate(lease: InternalLease, reason: LeaseEndReason, _now: number): boolean {
    if (lease.state !== 'active') return false;
    lease.state = 'revoked';
    lease.ended_at = this.clock.wall_now_ms();
    lease.end_reason = reason;
    this.emit('lease.revoked', {
      target_id: lease.target_id,
      lease_id: lease.lease_id,
      fence: lease.fence,
      reason,
    });
    return true;
  }

  /** Detach revokes only the principal's active leases, never another caller's. */
  revokeForPrincipal(target_id: TargetId, principal_id: string, reason: LeaseEndReason): number {
    const now = this.clock.mono_now_ms();
    this.expireDue(now);
    let count = 0;
    for (const lease of this.leases.values()) {
      if (
        lease.target_id === target_id &&
        lease.owner_principal_id === principal_id &&
        lease.state === 'active'
      ) {
        if (this.terminate(lease, reason, now)) count += 1;
      }
    }
    return count;
  }

  /** Session close/epoch change revokes all active leases of the target (or epoch). */
  revokeForTarget(target_id: TargetId, reason: LeaseEndReason, epoch?: string): number {
    const now = this.clock.mono_now_ms();
    this.expireDue(now);
    let count = 0;
    for (const lease of this.leases.values()) {
      if (lease.target_id === target_id && (epoch === undefined || lease.epoch === epoch)) {
        if (this.terminate(lease, reason, now)) count += 1;
      }
    }
    this.notifyBarrier(target_id);
    return count;
  }

  fenceHighWater(target_id: TargetId, epoch: string): number {
    return this.fenceByEpoch.get(this.epochKey(target_id, epoch)) ?? 0;
  }

  getLease(lease_id: string): Lease | undefined {
    this.expireDue();
    const lease = this.leases.get(lease_id);
    if (!lease) return undefined;
    const { expires_at_mono_ms: _mono, ...rest } = lease;
    return { ...rest };
  }

  private pruneTerminal(target_id: TargetId): void {
    const terminal: InternalLease[] = [];
    for (const lease of this.leases.values()) {
      if (lease.target_id === target_id && lease.state !== 'active') terminal.push(lease);
    }
    if (terminal.length <= 2048) return;
    terminal.sort((a, b) => (a.ended_at ?? 0) - (b.ended_at ?? 0));
    const remove = terminal.length - 2048;
    for (let i = 0; i < remove; i += 1) this.leases.delete(terminal[i]!.lease_id);
  }

  /** Dispose revokes every active lease and wakes all barrier waiters. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const now = this.clock.mono_now_ms();
    this.expireDue(now);
    for (const lease of this.leases.values()) this.terminate(lease, 'dispose', now);
    this.inFlight.clear();
    const disposedError = new AutomationError('LEASE_CONFLICT', '租约管理器已释放，等待已中止', {
      retryable: false,
      details: { reason: 'disposed' },
    });
    for (const target of [...this.barrierWaiters.keys()]) this.notifyBarrier(target, disposedError);
  }
}
