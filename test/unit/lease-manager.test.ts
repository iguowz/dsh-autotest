import { describe, expect, it } from 'vitest';
import { AutomationError } from '../../src/contracts/errors.js';
import { LeaseManager, type LeaseGrant, type LeaseManagerOptions } from '../../src/core/lease-manager.js';
import { FakeClock, FakeIds } from '../support/fakes.js';

const TARGET = 'android-1';
const EPOCH = 'ep-1';

type AcquireInput = Parameters<LeaseManager['acquire']>[0];

function makeManager(opts: { allowSharedWrites?: boolean; clock?: FakeClock } = {}): {
  manager: LeaseManager;
  clock: FakeClock;
  ids: FakeIds;
} {
  const clock = opts.clock ?? new FakeClock();
  const ids = new FakeIds();
  const options: LeaseManagerOptions = {
    clock,
    ids,
    allowSharedWrites: opts.allowSharedWrites ?? false,
  };
  return { manager: new LeaseManager(options), clock, ids };
}

function req(overrides: Partial<AcquireInput> = {}): AcquireInput {
  return {
    target_id: TARGET,
    session_id: 'session-1',
    epoch: EPOCH,
    principal_id: 'principal-alpha',
    mode: 'exclusive',
    ttl_ms: 1_000,
    wait_inflight_ms: 5_000,
    timeout_ms: 5_000,
    ...overrides,
  };
}

async function failure(promise: Promise<unknown>): Promise<AutomationError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AutomationError);
    return error as AutomationError;
  }
  throw new Error('expected promise to reject');
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
}

describe('LeaseManager acquire, conflict and shared writes', () => {
  it('grants an exclusive lease with deterministic id, wall timestamps and fence 1', async () => {
    const { manager, clock } = makeManager();
    const lease = await manager.acquire(req());
    expect(lease).toEqual({
      lease_id: 'ls-0001',
      target_id: TARGET,
      session_id: 'session-1',
      epoch: EPOCH,
      owner_principal_id: 'principal-alpha',
      mode: 'exclusive',
      state: 'active',
      fence: 1,
      ttl_ms: 1_000,
      acquired_at: clock.wall_now_ms(),
      expires_at: clock.wall_now_ms() + 1_000,
      remaining_ttl_ms: 1_000,
    });
    expect(manager.activeCount(TARGET)).toBe(1);
    expect(manager.fenceHighWater(TARGET, EPOCH)).toBe(1);
  });

  it('rejects conflicting exclusive requests with LEASE_CONFLICT and privacy-safe holders', async () => {
    const { manager, clock } = makeManager();
    const first = await manager.acquire(req({ principal_id: 'principal-alpha' }));
    clock.advance(400);
    const conflict = await failure(manager.acquire(req({ principal_id: 'principal-beta' })));
    expect(conflict.safe.code).toBe('LEASE_CONFLICT');
    expect(conflict.safe.retryable).toBe(true);
    const details = conflict.safe.details as {
      holders: Array<Record<string, unknown>>;
      retry_after_ms: number;
    };
    expect(details.holders).toHaveLength(1);
    const holder = details.holders[0]!;
    expect(holder).toEqual({
      mode: 'exclusive',
      expires_at: first.expires_at,
      remaining_ttl_ms: 600,
      owner_label: expect.stringMatching(/^p-[0-9a-f]{8}$/),
    });
    expect(Object.keys(holder).sort()).toEqual(['expires_at', 'mode', 'owner_label', 'remaining_ttl_ms']);
    expect(holder).not.toHaveProperty('lease_id');
    expect(holder).not.toHaveProperty('owner_principal_id');
    expect(details.retry_after_ms).toBe(600);
    const serialized = JSON.stringify(conflict.safe);
    expect(serialized).not.toContain(first.lease_id);
    expect(serialized).not.toContain('principal-alpha');

    // Same principal also conflicts until release.
    const selfConflict = await failure(manager.acquire(req({ principal_id: 'principal-alpha' })));
    expect(selfConflict.safe.code).toBe('LEASE_CONFLICT');
    expect(manager.fenceHighWater(TARGET, EPOCH)).toBe(1);

    await manager.release({ target_id: TARGET, lease_id: first.lease_id, principal_id: 'principal-alpha' });
    const second = await manager.acquire(req({ principal_id: 'principal-beta' }));
    expect(second.fence).toBe(2);
    expect(second.lease_id).toBe('ls-0002');
    expect(second.owner_principal_id).toBe('principal-beta');
  });

  it('rejects shared writes when disabled, regardless of existing leases', async () => {
    const { manager } = makeManager({ allowSharedWrites: false });
    const disabled = await failure(manager.acquire(req({ mode: 'shared' })));
    expect(disabled.safe.code).toBe('PERMISSION_DENIED');
    expect(disabled.safe.retryable).toBe(false);
    expect(disabled.safe.details).toEqual({ reason: 'shared_writes_disabled' });
    expect(manager.activeCount(TARGET)).toBe(0);

    const exclusive = await manager.acquire(req());
    const stillDisabled = await failure(
      manager.acquire(req({ mode: 'shared', principal_id: 'principal-beta' })),
    );
    expect(stillDisabled.safe.code).toBe('PERMISSION_DENIED');
    expect(stillDisabled.safe.details?.reason).toBe('shared_writes_disabled');
    expect(manager.activeCount(TARGET)).toBe(1);
    expect(exclusive.fence).toBe(1);
  });

  it('allows multiple shared leases when configured but conflicts with exclusives', async () => {
    const { manager } = makeManager({ allowSharedWrites: true });
    const a = await manager.acquire(req({ mode: 'shared', principal_id: 'principal-alpha' }));
    const b = await manager.acquire(req({ mode: 'shared', principal_id: 'principal-beta' }));
    expect(a.fence).toBe(1);
    expect(b.fence).toBe(2);
    expect(a.lease_id).not.toBe(b.lease_id);
    expect(manager.activeCount(TARGET)).toBe(2);

    const c = await manager.acquire(req({ mode: 'shared', principal_id: 'principal-gamma' }));
    expect(c.fence).toBe(3);
    const conflict = await failure(
      manager.acquire(req({ mode: 'exclusive', principal_id: 'principal-delta' })),
    );
    expect(conflict.safe.code).toBe('LEASE_CONFLICT');
    const details = conflict.safe.details as {
      holders: Array<Record<string, unknown>>;
      retry_after_ms: number;
    };
    expect(details.holders).toHaveLength(3);
    expect(details.holders.every((holder) => holder.mode === 'shared')).toBe(true);
    expect(details.retry_after_ms).toBe(1_000);
    expect(JSON.stringify(conflict.safe)).not.toContain(a.lease_id);
    expect(JSON.stringify(conflict.safe)).not.toContain(b.lease_id);
    expect(JSON.stringify(conflict.safe)).not.toContain('principal-alpha');

    const { manager: exclusiveFirst } = makeManager({ allowSharedWrites: true });
    const exclusive = await exclusiveFirst.acquire(req());
    const sharedConflict = await failure(
      exclusiveFirst.acquire(req({ mode: 'shared', principal_id: 'principal-beta' })),
    );
    expect(sharedConflict.safe.code).toBe('LEASE_CONFLICT');
    expect(exclusive.fence).toBe(1);
    expect(exclusiveFirst.activeCount(TARGET)).toBe(1);
  });

  it('isolates leases by epoch and resets fences per epoch', async () => {
    const { manager } = makeManager();
    const ep1 = await manager.acquire(req({ epoch: 'ep-1', principal_id: 'principal-alpha' }));
    const ep2 = await manager.acquire(req({ epoch: 'ep-2', principal_id: 'principal-beta' }));
    expect(ep1.fence).toBe(1);
    expect(ep2.fence).toBe(1);
    expect(manager.fenceHighWater(TARGET, 'ep-1')).toBe(1);
    expect(manager.fenceHighWater(TARGET, 'ep-2')).toBe(1);
    expect(manager.fenceHighWater(TARGET, 'ep-3')).toBe(0);

    const conflictEp1 = await failure(
      manager.acquire(req({ epoch: 'ep-1', principal_id: 'principal-gamma' })),
    );
    expect(conflictEp1.safe.code).toBe('LEASE_CONFLICT');
    const conflictEp2 = await failure(
      manager.acquire(req({ epoch: 'ep-2', principal_id: 'principal-gamma' })),
    );
    expect(conflictEp2.safe.code).toBe('LEASE_CONFLICT');

    await manager.release({ target_id: TARGET, lease_id: ep1.lease_id, principal_id: 'principal-alpha' });
    const ep1Again = await manager.acquire(req({ epoch: 'ep-1', principal_id: 'principal-gamma' }));
    expect(ep1Again.fence).toBe(2);
    expect(manager.fenceHighWater(TARGET, 'ep-1')).toBe(2);
    expect(manager.fenceHighWater(TARGET, 'ep-2')).toBe(1);
    const inspectEp2 = manager.inspect({ target_id: TARGET, epoch: 'ep-2', principal_id: 'principal-beta' });
    expect(inspectEp2.total).toBe(1);
    expect(inspectEp2.fence_high_water).toBe(1);
  });
});

describe('LeaseManager TTL, renew and release', () => {
  it('treats now == expires as expired and does not revive on renew', async () => {
    const { manager, clock } = makeManager();
    const lease = await manager.acquire(req({ ttl_ms: 1_000 }));
    clock.advance(999);
    expect(
      manager.validateForWrite({
        target_id: TARGET,
        lease_id: lease.lease_id,
        principal_id: 'principal-alpha',
        session_id: 'session-1',
        epoch: EPOCH,
        fence: 1,
      }).lease_id,
    ).toBe(lease.lease_id);
    expect(
      manager.inspect({ target_id: TARGET, epoch: EPOCH, principal_id: 'principal-alpha' }).leases[0]
        ?.remaining_ttl_ms,
    ).toBe(1);

    clock.advance(1);
    expect(manager.activeCount(TARGET)).toBe(0);
    expect(manager.activeCountForPrincipal(TARGET, 'principal-alpha')).toBe(0);
    const inspect = manager.inspect({ target_id: TARGET, epoch: EPOCH, principal_id: 'principal-alpha' });
    expect(inspect.leases).toEqual([]);
    expect(inspect.total).toBe(0);
    expect(inspect.fence_high_water).toBe(1);

    const expiredView = manager.getLease(lease.lease_id)!;
    expect(expiredView.state).toBe('expired');
    expect(expiredView.end_reason).toBe('ttl_expired');
    expect(expiredView.ended_at).toBe(clock.wall_now_ms());

    const renewError = await failure(
      Promise.resolve().then(() =>
        manager.renew({ target_id: TARGET, lease_id: lease.lease_id, principal_id: 'principal-alpha' }),
      ),
    );
    expect(renewError.safe.code).toBe('LEASE_EXPIRED');
    expect(renewError.safe.details?.state).toBe('expired');
    expect(renewError.safe.details?.reason).toBe('lease_not_active');

    const writeError = await failure(
      Promise.resolve().then(() =>
        manager.validateForWrite({
          target_id: TARGET,
          lease_id: lease.lease_id,
          principal_id: 'principal-alpha',
          session_id: 'session-1',
          epoch: EPOCH,
          fence: 1,
        }),
      ),
    );
    expect(writeError.safe.code).toBe('LEASE_EXPIRED');
    expect(writeError.safe.details?.state).toBe('expired');

    const released = manager.release({
      target_id: TARGET,
      lease_id: lease.lease_id,
      principal_id: 'principal-alpha',
    });
    expect(released.released).toBe(false);
    expect(released.already_inactive).toBe(true);
    expect(released.state).toBe('expired');
    expect(released.end_reason).toBe('ttl_expired');
    expect(released.ended_at).toBe(clock.wall_now_ms());

    const next = await manager.acquire(req({ principal_id: 'principal-beta' }));
    expect(next.fence).toBe(2);
  });

  it('renew extends expiry, keeps the fence, and defaults to the original ttl', async () => {
    const { manager, clock } = makeManager();
    const lease = await manager.acquire(req({ ttl_ms: 1_000 }));
    clock.advance(500);
    const renewed = manager.renew({
      target_id: TARGET,
      lease_id: lease.lease_id,
      principal_id: 'principal-alpha',
      ttl_ms: 2_000,
    });
    expect(renewed).toEqual({
      action: 'renew',
      target_id: TARGET,
      lease_id: lease.lease_id,
      state: 'active',
      fence: 1,
      ttl_ms: 2_000,
      renewed_at: clock.wall_now_ms(),
      expires_at: clock.wall_now_ms() + 2_000,
      remaining_ttl_ms: 2_000,
    });
    const stored = manager.getLease(lease.lease_id)!;
    expect(stored.fence).toBe(1);
    expect(stored.renewed_at).toBe(clock.wall_now_ms());
    expect(stored.ttl_ms).toBe(2_000);
    clock.advance(1_999);
    expect(manager.activeCount(TARGET)).toBe(1);
    expect(
      manager.validateForWrite({
        target_id: TARGET,
        lease_id: lease.lease_id,
        principal_id: 'principal-alpha',
        session_id: 'session-1',
        epoch: EPOCH,
        fence: 1,
      }).fence,
    ).toBe(1);
    clock.advance(1);
    expect(manager.activeCount(TARGET)).toBe(0);

    const { manager: second, clock: secondClock } = makeManager();
    const short = await second.acquire(req({ ttl_ms: 500 }));
    secondClock.advance(200);
    const defaultRenew = second.renew({
      target_id: TARGET,
      lease_id: short.lease_id,
      principal_id: 'principal-alpha',
    });
    expect(defaultRenew.ttl_ms).toBe(500);
    expect(defaultRenew.remaining_ttl_ms).toBe(500);
    expect(defaultRenew.expires_at).toBe(secondClock.wall_now_ms() + 500);
    secondClock.advance(501);
    expect(second.activeCount(TARGET)).toBe(0);
  });

  it('rejects renewal of a released lease and non-owner or unknown renewals', async () => {
    const { manager } = makeManager();
    const lease = await manager.acquire(req());
    const nonOwner = await failure(
      Promise.resolve().then(() =>
        manager.renew({ target_id: TARGET, lease_id: lease.lease_id, principal_id: 'principal-beta' }),
      ),
    );
    expect(nonOwner.safe.code).toBe('PERMISSION_DENIED');
    expect(nonOwner.safe.details).toEqual({ reason: 'lease_not_owned' });
    const unknown = await failure(
      Promise.resolve().then(() =>
        manager.renew({ target_id: TARGET, lease_id: 'ls-9999', principal_id: 'principal-alpha' }),
      ),
    );
    expect(unknown.safe.code).toBe('LEASE_EXPIRED');
    expect(unknown.safe.details?.reason).toBe('unknown_or_expired');
    const wrongTarget = await failure(
      Promise.resolve().then(() =>
        manager.renew({ target_id: 'android-2', lease_id: lease.lease_id, principal_id: 'principal-alpha' }),
      ),
    );
    expect(wrongTarget.safe.code).toBe('LEASE_EXPIRED');

    const released = manager.release({
      target_id: TARGET,
      lease_id: lease.lease_id,
      principal_id: 'principal-alpha',
    });
    expect(released.released).toBe(true);
    expect(released.already_inactive).toBe(false);
    expect(released.state).toBe('released');
    expect(released.end_reason).toBe('released');
    const afterRelease = await failure(
      Promise.resolve().then(() =>
        manager.renew({ target_id: TARGET, lease_id: lease.lease_id, principal_id: 'principal-alpha' }),
      ),
    );
    expect(afterRelease.safe.code).toBe('LEASE_EXPIRED');
    expect(afterRelease.safe.details?.state).toBe('released');
  });

  it('release is idempotent only for the owner and distinguishes unknown leases', async () => {
    const { manager, clock } = makeManager();
    const lease = await manager.acquire(req());
    const nonOwner = await failure(
      Promise.resolve().then(() =>
        manager.release({ target_id: TARGET, lease_id: lease.lease_id, principal_id: 'principal-beta' }),
      ),
    );
    expect(nonOwner.safe.code).toBe('PERMISSION_DENIED');
    expect(nonOwner.safe.details).toEqual({ reason: 'lease_not_owned' });
    const unknown = await failure(
      Promise.resolve().then(() =>
        manager.release({ target_id: TARGET, lease_id: 'ls-404', principal_id: 'principal-alpha' }),
      ),
    );
    expect(unknown.safe.code).toBe('LEASE_EXPIRED');
    expect(unknown.safe.details?.reason).toBe('unknown_or_expired');
    const wrongTarget = await failure(
      Promise.resolve().then(() =>
        manager.release({
          target_id: 'android-2',
          lease_id: lease.lease_id,
          principal_id: 'principal-alpha',
        }),
      ),
    );
    expect(wrongTarget.safe.code).toBe('LEASE_EXPIRED');

    clock.advance(100);
    const first = manager.release({
      target_id: TARGET,
      lease_id: lease.lease_id,
      principal_id: 'principal-alpha',
    });
    expect(first.action).toBe('release');
    expect(first.released).toBe(true);
    expect(first.already_inactive).toBe(false);
    expect(first.state).toBe('released');
    expect(first.ended_at).toBe(clock.wall_now_ms());
    expect(first.end_reason).toBe('released');
    expect(manager.activeCount(TARGET)).toBe(0);

    clock.advance(100);
    const second = manager.release({
      target_id: TARGET,
      lease_id: lease.lease_id,
      principal_id: 'principal-alpha',
    });
    expect(second.action).toBe('release');
    expect(second.released).toBe(false);
    expect(second.already_inactive).toBe(true);
    expect(second.state).toBe('released');
    expect(second.ended_at).toBe(first.ended_at);
    expect(second.end_reason).toBe('released');
    expect(manager.getLease(lease.lease_id)?.state).toBe('released');
    expect(manager.fenceHighWater(TARGET, EPOCH)).toBe(1);
  });
});

describe('LeaseManager inspect and revocation', () => {
  it('hides other principals ids while exposing stable owner labels', async () => {
    const { manager, clock } = makeManager({ allowSharedWrites: true });
    const a = await manager.acquire(req({ mode: 'shared', principal_id: 'principal-alpha' }));
    const b = await manager.acquire(req({ mode: 'shared', principal_id: 'principal-beta' }));
    const fromAlpha = manager.inspect({ target_id: TARGET, epoch: EPOCH, principal_id: 'principal-alpha' });
    expect(fromAlpha.total).toBe(2);
    expect(fromAlpha.returned).toBe(2);
    expect(fromAlpha.truncated).toBe(false);
    expect(fromAlpha.target_id).toBe(TARGET);
    expect(fromAlpha.epoch).toBe(EPOCH);
    expect(fromAlpha.fence_high_water).toBe(2);
    expect(fromAlpha.leases[0]).toEqual({
      lease_id: a.lease_id,
      owner_principal_id: 'principal-alpha',
      owner_label: expect.stringMatching(/^p-[0-9a-f]{8}$/),
      mine: true,
      mode: 'shared',
      state: 'active',
      fence: 1,
      remaining_ttl_ms: 1_000,
      expires_at: a.expires_at,
    });
    expect(fromAlpha.leases[1]!.lease_id).toBeNull();
    expect(fromAlpha.leases[1]!.owner_principal_id).toBeNull();
    expect(fromAlpha.leases[1]!.mine).toBe(false);
    expect(fromAlpha.leases[1]!.fence).toBe(2);
    const betaLabel = fromAlpha.leases[1]!.owner_label;
    expect(betaLabel).toMatch(/^p-[0-9a-f]{8}$/);
    expect(betaLabel).not.toBe(fromAlpha.leases[0]!.owner_label);

    clock.advance(250);
    const fromGamma = manager.inspect({ target_id: TARGET, epoch: EPOCH, principal_id: 'principal-gamma' });
    expect(fromGamma.leases.map((entry) => entry.mine)).toEqual([false, false]);
    expect(fromGamma.leases.map((entry) => entry.lease_id)).toEqual([null, null]);
    expect(fromGamma.leases.map((entry) => entry.owner_principal_id)).toEqual([null, null]);
    expect(fromGamma.leases[1]!.owner_label).toBe(betaLabel);
    expect(fromGamma.leases[0]!.remaining_ttl_ms).toBe(750);
    expect(fromGamma.leases[0]!.owner_label).toBe(fromAlpha.leases[0]!.owner_label);

    const fromBeta = manager.inspect({ target_id: TARGET, epoch: EPOCH, principal_id: 'principal-beta' });
    expect(fromBeta.leases[0]!.lease_id).toBeNull();
    expect(fromBeta.leases[1]!.lease_id).toBe(b.lease_id);
    expect(fromBeta.leases[1]!.owner_principal_id).toBe('principal-beta');

    const ownFiltered = manager.inspect({
      target_id: TARGET,
      epoch: EPOCH,
      principal_id: 'principal-alpha',
      lease_id: a.lease_id,
    });
    expect(ownFiltered.total).toBe(2);
    const otherLease = await failure(
      Promise.resolve().then(() =>
        manager.inspect({
          target_id: TARGET,
          epoch: EPOCH,
          principal_id: 'principal-alpha',
          lease_id: b.lease_id,
        }),
      ),
    );
    expect(otherLease.safe.code).toBe('PERMISSION_DENIED');
    const unknownLease = await failure(
      Promise.resolve().then(() =>
        manager.inspect({
          target_id: TARGET,
          epoch: EPOCH,
          principal_id: 'principal-alpha',
          lease_id: 'ls-404',
        }),
      ),
    );
    expect(unknownLease.safe.code).toBe('LEASE_EXPIRED');
    const wrongTarget = await failure(
      Promise.resolve().then(() =>
        manager.inspect({
          target_id: 'android-2',
          epoch: EPOCH,
          principal_id: 'principal-alpha',
          lease_id: a.lease_id,
        }),
      ),
    );
    expect(wrongTarget.safe.code).toBe('LEASE_EXPIRED');
  });

  it('revokeForPrincipal revokes only that principal and release reports revoked', async () => {
    const { manager } = makeManager({ allowSharedWrites: true });
    const a1 = await manager.acquire(req({ mode: 'shared', principal_id: 'principal-alpha' }));
    const a2 = await manager.acquire(req({ mode: 'shared', principal_id: 'principal-alpha' }));
    const beta = await manager.acquire(req({ mode: 'shared', principal_id: 'principal-beta' }));
    expect(manager.revokeForPrincipal(TARGET, 'principal-alpha', 'principal_detached')).toBe(2);
    expect(manager.activeCount(TARGET)).toBe(1);
    expect(manager.getLease(beta.lease_id)?.state).toBe('active');
    expect(manager.getLease(a1.lease_id)?.state).toBe('revoked');
    expect(manager.getLease(a1.lease_id)?.end_reason).toBe('principal_detached');
    expect(manager.getLease(a2.lease_id)?.state).toBe('revoked');
    expect(manager.revokeForPrincipal(TARGET, 'principal-alpha', 'principal_detached')).toBe(0);

    const released = manager.release({
      target_id: TARGET,
      lease_id: a1.lease_id,
      principal_id: 'principal-alpha',
    });
    expect(released.released).toBe(false);
    expect(released.already_inactive).toBe(true);
    expect(released.state).toBe('revoked');
    expect(released.end_reason).toBe('principal_detached');
    const write = await failure(
      Promise.resolve().then(() =>
        manager.validateForWrite({
          target_id: TARGET,
          lease_id: a1.lease_id,
          principal_id: 'principal-alpha',
          session_id: 'session-1',
          epoch: EPOCH,
          fence: 1,
        }),
      ),
    );
    expect(write.safe.code).toBe('LEASE_EXPIRED');
    expect(write.safe.details?.state).toBe('revoked');
  });

  it('revokeForTarget respects the optional epoch and other targets', async () => {
    const { manager } = makeManager();
    const a = await manager.acquire(req({ epoch: 'ep-1', principal_id: 'principal-alpha' }));
    const b = await manager.acquire(req({ epoch: 'ep-2', principal_id: 'principal-beta' }));
    const other = await manager.acquire(
      req({ target_id: 'android-2', epoch: 'ep-1', principal_id: 'principal-gamma' }),
    );
    expect(manager.revokeForTarget(TARGET, 'epoch_changed', 'ep-2')).toBe(1);
    expect(manager.getLease(b.lease_id)?.state).toBe('revoked');
    expect(manager.getLease(b.lease_id)?.end_reason).toBe('epoch_changed');
    expect(manager.getLease(a.lease_id)?.state).toBe('active');
    expect(manager.getLease(other.lease_id)?.state).toBe('active');
    expect(manager.revokeForTarget(TARGET, 'session_closed')).toBe(1);
    expect(manager.getLease(a.lease_id)?.state).toBe('revoked');
    expect(manager.getLease(a.lease_id)?.end_reason).toBe('session_closed');
    expect(manager.revokeForTarget(TARGET, 'session_closed')).toBe(0);
    expect(manager.getLease(other.lease_id)?.state).toBe('active');
    expect(manager.revokeForTarget('android-2', 'epoch_retired', 'ep-2')).toBe(0);
    expect(manager.revokeForTarget('android-2', 'epoch_retired', 'ep-1')).toBe(1);
  });
});

describe('LeaseManager validateForWrite', () => {
  it('accepts a current owner/lease and rejects every mismatched binding', async () => {
    const { manager, clock } = makeManager();
    const lease = await manager.acquire(req());
    const base = {
      target_id: TARGET,
      lease_id: lease.lease_id,
      principal_id: 'principal-alpha',
      session_id: 'session-1',
      epoch: EPOCH,
      fence: 1,
    };
    expect(manager.validateForWrite(base).lease_id).toBe(lease.lease_id);
    const { fence: _omittedFence, ...withoutFence } = base;
    expect(manager.validateForWrite(withoutFence).lease_id).toBe(lease.lease_id);

    const nonOwner = await failure(
      Promise.resolve().then(() => manager.validateForWrite({ ...base, principal_id: 'principal-beta' })),
    );
    expect(nonOwner.safe.code).toBe('PERMISSION_DENIED');
    expect(nonOwner.safe.retryable).toBe(false);
    expect(nonOwner.safe.details).toEqual({ reason: 'lease_not_owned' });

    for (const [label, patch] of [
      ['unknown lease', { lease_id: 'ls-404' }],
      ['wrong target', { target_id: 'android-2' }],
    ] as const) {
      const error = await failure(
        Promise.resolve().then(() => manager.validateForWrite({ ...base, ...patch })),
      );
      expect(error.safe.code, label).toBe('LEASE_EXPIRED');
      expect(error.safe.details?.reason, label).toBe('unknown_or_expired');
    }
    for (const [label, patch] of [
      ['wrong session', { session_id: 'session-2' }],
      ['wrong epoch', { epoch: 'ep-2' }],
      ['wrong fence', { fence: 2 }],
    ] as const) {
      const error = await failure(
        Promise.resolve().then(() => manager.validateForWrite({ ...base, ...patch })),
      );
      expect(error.safe.code, label).toBe('LEASE_EXPIRED');
      expect(error.safe.details?.reason, label).toBe('epoch_or_fence_mismatch');
      expect(error.safe.details?.state, label).toBe('active');
    }
    clock.advance(1_000);
    const expired = await failure(Promise.resolve().then(() => manager.validateForWrite(base)));
    expect(expired.safe.code).toBe('LEASE_EXPIRED');
    expect(expired.safe.details?.reason).toBe('lease_not_active');
    expect(expired.safe.details?.state).toBe('expired');
  });

  it('rejects writes after explicit release', async () => {
    const { manager } = makeManager();
    const lease = await manager.acquire(req());
    manager.release({ target_id: TARGET, lease_id: lease.lease_id, principal_id: 'principal-alpha' });
    const error = await failure(
      Promise.resolve().then(() =>
        manager.validateForWrite({
          target_id: TARGET,
          lease_id: lease.lease_id,
          principal_id: 'principal-alpha',
          session_id: 'session-1',
          epoch: EPOCH,
          fence: 1,
        }),
      ),
    );
    expect(error.safe.code).toBe('LEASE_EXPIRED');
    expect(error.safe.details?.reason).toBe('lease_not_active');
    expect(error.safe.details?.state).toBe('released');
  });
});

describe('LeaseManager in-flight barrier and cancellation', () => {
  it('waits for an in-flight write, ignores the wrong cmd id, and grants after clearing', async () => {
    const { manager, clock } = makeManager();
    manager.markInFlight(TARGET, 'cmd-1');
    expect(manager.hasInFlight(TARGET)).toBe(true);
    expect(manager.inFlightInfo(TARGET)).toEqual({ cmd_id: 'cmd-1', started_mono_ms: 0 });
    clock.advance(100);
    expect(clock.pendingTimerCount()).toBe(0);

    const pending = settle(manager.acquire(req({ wait_inflight_ms: 500, timeout_ms: 2_000 })));
    await clock.flush();
    let resolved = false;
    void pending.then(() => {
      resolved = true;
    });
    await clock.flush();
    expect(resolved).toBe(false);
    expect(manager.activeCount(TARGET)).toBe(0);
    expect(clock.pendingTimerCount()).toBe(1);

    expect(manager.clearInFlight(TARGET, 'cmd-other')).toBe(false);
    await clock.flush();
    expect(resolved).toBe(false);
    expect(manager.hasInFlight(TARGET)).toBe(true);

    expect(manager.clearInFlight(TARGET, 'cmd-1')).toBe(true);
    expect(manager.hasInFlight(TARGET)).toBe(false);
    const outcome = await pending;
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.fence).toBe(1);
      expect(outcome.value.state).toBe('active');
      expect(outcome.value.remaining_ttl_ms).toBe(1_000);
    }
    expect(manager.clearInFlight(TARGET, 'cmd-1')).toBe(false);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it('times out with LEASE_CONFLICT(inflight_barrier) after wait_inflight_ms', async () => {
    const { manager, clock } = makeManager();
    manager.markInFlight(TARGET, 'cmd-2');
    const pending = settle(manager.acquire(req({ wait_inflight_ms: 300, timeout_ms: 5_000 })));
    await clock.flush();
    clock.advance(299);
    await clock.flush();
    expect(clock.pendingTimerCount()).toBe(1);
    clock.advance(1);
    await clock.flush();
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(AutomationError);
      const error = outcome.error as AutomationError;
      expect(error.safe.code).toBe('LEASE_CONFLICT');
      expect(error.safe.retryable).toBe(true);
      expect(error.safe.details?.reason).toBe('inflight_barrier');
      expect(error.safe.details?.retry_after_ms).toBe(1_000);
      expect(error.safe.details?.inflight).toEqual({ elapsed_ms: 300 });
    }
    expect(manager.hasInFlight(TARGET)).toBe(true);
    expect(manager.activeCount(TARGET)).toBe(0);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it('bounds the barrier wait by the earlier of wait_inflight_ms and timeout_ms', async () => {
    const { manager, clock } = makeManager();
    manager.markInFlight(TARGET, 'cmd-3');
    const pending = settle(manager.acquire(req({ wait_inflight_ms: 1_000, timeout_ms: 200 })));
    await clock.flush();
    clock.advance(199);
    await clock.flush();
    let done = false;
    void pending.then(() => {
      done = true;
    });
    await clock.flush();
    expect(done).toBe(false);
    clock.advance(1);
    await clock.flush();
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      const error = outcome.error as AutomationError;
      expect(error.safe.code).toBe('LEASE_CONFLICT');
      expect(error.safe.details?.reason).toBe('inflight_barrier');
      expect(error.safe.details?.inflight).toEqual({ elapsed_ms: 200 });
    }
    expect(manager.hasInFlight(TARGET)).toBe(true);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it('rejects immediately when the barrier budget is zero or the call timeout is zero', async () => {
    const { manager } = makeManager();
    manager.markInFlight(TARGET, 'cmd-zero');
    const zeroBarrier = await failure(manager.acquire(req({ wait_inflight_ms: 0, timeout_ms: 1_000 })));
    expect(zeroBarrier.safe.code).toBe('LEASE_CONFLICT');
    expect(zeroBarrier.safe.details?.reason).toBe('inflight_barrier');
    expect(zeroBarrier.safe.details?.retry_after_ms).toBe(1_000);
    expect(zeroBarrier.safe.details?.inflight).toEqual({ elapsed_ms: 0 });
    manager.clearInFlight(TARGET);

    const zeroTimeout = await failure(manager.acquire(req({ timeout_ms: 0 })));
    expect(zeroTimeout.safe.code).toBe('LEASE_CONFLICT');
    expect(zeroTimeout.safe.retryable).toBe(true);
    expect(zeroTimeout.safe.details?.retry_after_ms).toBe(1_000);
    expect(zeroTimeout.safe.details?.reason).toBeUndefined();
    expect(manager.activeCount(TARGET)).toBe(0);
  });

  it('cancels an aborted acquire before or while waiting on the barrier, cleaning timers', async () => {
    const { manager, clock } = makeManager();
    const preAborted = new AbortController();
    preAborted.abort();
    const before = await failure(manager.acquire(req({ signal: preAborted.signal })));
    expect(before.safe.code).toBe('CANCELLED');
    expect(before.safe.retryable).toBe(false);
    expect(manager.activeCount(TARGET)).toBe(0);

    manager.markInFlight(TARGET, 'cmd-abort');
    const controller = new AbortController();
    const pending = settle(
      manager.acquire(req({ signal: controller.signal, wait_inflight_ms: 5_000, timeout_ms: 5_000 })),
    );
    await clock.flush();
    expect(clock.pendingTimerCount()).toBe(1);
    controller.abort();
    await clock.flush();
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(AutomationError);
      expect((outcome.error as AutomationError).safe.code).toBe('CANCELLED');
      expect((outcome.error as AutomationError).safe.retryable).toBe(false);
    }
    expect(manager.hasInFlight(TARGET)).toBe(true);
    expect(manager.activeCount(TARGET)).toBe(0);
    expect(clock.pendingTimerCount()).toBe(0);

    // Cancellation must not poison subsequent acquisitions once the barrier clears.
    manager.clearInFlight(TARGET, 'cmd-abort');
    const next = await manager.acquire(req());
    expect(next.fence).toBe(1);
    expect(next.state).toBe('active');
  });

  it('grants exactly one of two concurrently issued exclusive acquires', async () => {
    const { manager } = makeManager();
    const first = manager.acquire(req({ principal_id: 'principal-alpha' }));
    const second = manager.acquire(req({ principal_id: 'principal-beta' }));
    const results = await Promise.allSettled([first, second]);
    const fulfilled = results.filter(
      (item): item is PromiseFulfilledResult<LeaseGrant> => item.status === 'fulfilled',
    );
    const rejected = results.filter((item): item is PromiseRejectedResult => item.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0]!.reason as AutomationError).safe.code).toBe('LEASE_CONFLICT');
    expect(fulfilled[0]!.value.fence).toBe(1);
    expect(fulfilled[0]!.value.owner_principal_id).toBe('principal-alpha');
    expect(manager.activeCount(TARGET)).toBe(1);
    expect(manager.fenceHighWater(TARGET, EPOCH)).toBe(1);
  });

  it('allows concurrent shared acquires when shared writes are enabled', async () => {
    const { manager } = makeManager({ allowSharedWrites: true });
    const results = await Promise.allSettled([
      manager.acquire(req({ mode: 'shared', principal_id: 'principal-alpha' })),
      manager.acquire(req({ mode: 'shared', principal_id: 'principal-beta' })),
    ]);
    expect(results.every((item) => item.status === 'fulfilled')).toBe(true);
    const leases = results.map((item) => (item.status === 'fulfilled' ? item.value : null));
    expect(leases.map((lease) => lease?.fence)).toEqual([1, 2]);
    expect(new Set(leases.map((lease) => lease?.lease_id)).size).toBe(2);
    expect(manager.activeCount(TARGET)).toBe(2);
  });
});

describe('LeaseManager dispose', () => {
  it('revokes all active leases with dispose and clears in-flight state idempotently', async () => {
    const { manager, clock } = makeManager();
    const lease = await manager.acquire(req());
    manager.markInFlight(TARGET, 'cmd-dispose');
    expect(manager.hasInFlight(TARGET)).toBe(true);
    manager.dispose();
    manager.dispose();
    const stored = manager.getLease(lease.lease_id)!;
    expect(stored.state).toBe('revoked');
    expect(stored.end_reason).toBe('dispose');
    expect(stored.ended_at).toBe(clock.wall_now_ms());
    expect(manager.activeCount(TARGET)).toBe(0);
    expect(manager.hasInFlight(TARGET)).toBe(false);
    const released = manager.release({
      target_id: TARGET,
      lease_id: lease.lease_id,
      principal_id: 'principal-alpha',
    });
    expect(released.already_inactive).toBe(true);
    expect(released.state).toBe('revoked');
    expect(released.end_reason).toBe('dispose');
  });

  it('wakes barrier waiters without granting new leases after dispose (known defect)', async () => {
    // DEFECT: dispose only clears in-flight state and resolves waiters. It
    // never marks the manager disposed, so waiters re-enter acquire and are
    // granted fresh leases on a disposed manager; a direct acquire also works.
    const { manager } = makeManager();
    manager.markInFlight(TARGET, 'cmd-1');
    const waiting = settle(
      manager.acquire(req({ principal_id: 'principal-beta', wait_inflight_ms: 5_000, timeout_ms: 5_000 })),
    );
    await Promise.resolve();
    manager.dispose();
    const outcome = await waiting;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toBeInstanceOf(AutomationError);
    const fresh = await failure(manager.acquire(req({ principal_id: 'principal-gamma' })));
    expect(fresh).toBeInstanceOf(AutomationError);
  });
});
