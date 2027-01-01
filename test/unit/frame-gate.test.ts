import { afterEach, describe, expect, it } from 'vitest';
import { AutomationError } from '../../src/contracts/errors.js';
import type { RawCapture } from '../../src/contracts/raw.js';
import type { StaticFrameRecord } from '../../src/core/element-resolver.js';
import {
  FrameGate,
  dynamicSummary,
  frameEnvelope,
  type DynamicObservation,
} from '../../src/core/frame-gate.js';
import { Redactor } from '../../src/core/redactor.js';
import { createTestHarness, settle, type Harness } from '../support/engine-harness.js';
import { FakeAdapter, FakeIds } from '../support/fakes.js';

interface Ctx {
  signal: AbortSignal;
  deadline: { mono_deadline_ms: number };
  trace: { principal_id: string; request_id: string };
}

async function setup(redactor?: Redactor) {
  const h = await createTestHarness();
  const clock = h.clock;
  const adapter = new FakeAdapter({ screen: { url: 'https://example.com/app' } });
  const ids = new FakeIds();
  const ctx: Ctx = {
    signal: new AbortController().signal,
    deadline: { mono_deadline_ms: clock.mono_now_ms() + 500_000 },
    trace: { principal_id: 'p1', request_id: ids.next('req') },
  };
  const targets = await adapter.listTargets(ctx as never);
  const target = targets[0]!;
  await adapter.openSession({ target, session_id: 's-1', expected_scope: {} }, ctx as never);
  let seq = 0;
  const raw = async (overrides: { seq?: number; started?: number } = {}): Promise<RawCapture> => {
    const next = overrides.seq ?? ++seq;
    return adapter.capture(
      {
        session_id: 's-1',
        epoch: 'ep-1',
        seq: next,
        need: { image: true, structure: true, pair: true },
        quiet_ms: 0,
        started_at_mono_ms: overrides.started ?? clock.mono_now_ms(),
      },
      ctx as never,
    );
  };
  const red = redactor ?? new Redactor({ policyVersion: 'test-v1' });
  const makeGate = () =>
    new FrameGate({
      clock,
      config: h.config,
      artifacts: h.artifacts,
      redactor: red,
      targetId: target.target_id,
      sessionId: 's-1',
      epoch: 'ep-1',
    });
  return { h, clock, adapter, gate: makeGate(), makeGate, raw, redactor: red };
}

async function publish(
  gate: FrameGate,
  raw: () => Promise<RawCapture>,
  clock: { advance(ms: number): void },
) {
  const first = await raw();
  await gate.onSample(first);
  clock.advance(100);
  const second = await raw();
  const result = await gate.onSample(second);
  return { result, frame: gate.currentStatic()!, second };
}

async function settleWithClock<T>(
  clock: { advance(ms: number): void },
  promise: Promise<T>,
  max = 80,
): Promise<T> {
  let done = false;
  let value: T | undefined;
  let failure: unknown;
  void promise.then(
    (result) => {
      value = result;
      done = true;
    },
    (error) => {
      failure = error;
      done = true;
    },
  );
  for (let i = 0; i < max && !done; i += 1) {
    await settle(5);
    if (!done) clock.advance(100);
  }
  if (!done) throw new Error('frame gate drive did not settle');
  if (failure !== undefined) throw failure;
  return value as T;
}

const reject = async <T>(promise: Promise<T>, code: string): Promise<AutomationError> => {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AutomationError);
  expect((caught as AutomationError).safe.code).toBe(code);
  return caught as AutomationError;
};

describe('FrameGate pure state machine and helper coverage', () => {
  let harness: Harness | null = null;
  afterEach(async () => {
    if (harness) {
      await harness.close();
      harness = null;
    }
  });

  it('accepts image-only samples without throwing or invalidating a valid static frame', async () => {
    const s = await setup();
    harness = s.h;
    const { frame } = await publish(s.gate, s.raw, s.clock);
    s.clock.advance(100);
    const next = await s.raw();
    const imageOnly = {
      ...next,
      structure: null,
      pair: { kind: 'unverified', reason: 'unsupported' },
    } as RawCapture;
    const result = await s.gate.onSample(imageOnly);
    expect(result.accepted).toBe(true);
    expect(s.gate.currentStatic()?.seq).toBe(frame.seq);
  });

  it('publishes refs/envelopes, lazily persists safe-tree artifacts, and exposes safe node text/name helpers', async () => {
    const s = await setup();
    harness = s.h;
    const { result, frame } = await publish(s.gate, s.raw, s.clock);
    expect(result.published).toBe(true);
    expect(frame.reused).toBe(false);
    expect(frame.rawUrls.get('main')).toBe('https://example.com/app');
    expect(s.gate.frameMark(null)).toBeNull();
    expect(s.gate.frameMark(frame)).toMatchObject({
      epoch: 'ep-1',
      seq: frame.seq,
      tree_hash: frame.treeHash,
    });
    expect(s.gate.isValidBinding(undefined)).toBe(false);
    expect(s.gate.isCurrentBinding(undefined)).toBe(false);
    const ref = [...frame.nodeIdByRef.keys()][0]!;
    expect(s.gate.isValidBinding({ ...frame.binding, ref })).toBe(true);
    expect(s.gate.isCurrentBinding({ ...frame.binding, ref, target_id: 'other' })).toBe(false);
    expect(s.gate.nodeText(frame, 0)).toBeDefined();
    expect(s.gate.nodeName(frame, 0)).toBeDefined();
    expect(s.gate.nodeText(frame, 999)).toBeUndefined();
    expect(s.gate.nodeName(frame, 999)).toBeUndefined();
    expect(s.gate.nodeText(frame, 0)).not.toContain('hunter2-secret');
    const before = frameEnvelope(frame, 'ep-1');
    expect(before).toMatchObject({
      schema_version: 1,
      kind: 'static',
      status: 'valid',
      target_id: frame.targetId,
      epoch: 'ep-1',
    });
    expect(before.structure.parsed_artifact).toBeNull();
    expect(before.diff).toBeNull();
    const uri = await s.gate.ensureSafeTreeArtifact(frame);
    expect(uri).toMatch(/^automation:\/\/trees\//);
    expect(frame.safeTreeArtifact).toBe(uri);
    expect(await s.gate.ensureSafeTreeArtifact(frame)).toBe(uri);
    expect(frameEnvelope(frame, 'ep-2').structure.parsed_artifact).toBe(uri);
    // Oversized safe trees are halved repeatedly until they fit the artifact limit.
    const hugeNodes = Array.from({ length: 1200 }, () => ({
      ...frame.safeTree.nodes[0]!,
      name: 'x'.repeat(8000),
    }));
    const huge: StaticFrameRecord = {
      ...frame,
      seq: 77,
      safeTree: { ...frame.safeTree, nodes: hugeNodes },
    };
    delete huge.safeTreeArtifact;
    const hugeUri = await s.gate.ensureSafeTreeArtifact(huge);
    const saved = JSON.parse(new TextDecoder().decode((await s.h.artifacts.read(hugeUri)).bytes)) as {
      truncated: boolean;
      nodes: unknown[];
    };
    expect(saved.truncated).toBe(true);
    expect(saved.nodes.length).toBeLessThan(1200);
    expect(saved.nodes.length).toBeGreaterThan(0);
    // Dynamic summaries only mention safe masked text/name and stay bounded.
    expect(dynamicSummary(null)).toContain('界面变化中');
    expect(dynamicSummary({ ...s.gate.latestDynamic()!, structurePresent: false })).toContain('界面变化中');
    expect(dynamicSummary({ ...s.gate.latestDynamic()!, safeTree: undefined } as never)).toContain(
      '界面变化中',
    );
    expect(
      dynamicSummary({ ...s.gate.latestDynamic()!, safeTree: { ...frame.safeTree, nodes: [] } }),
    ).toContain('界面变化中');
    const summary = dynamicSummary(s.gate.latestDynamic());
    expect(summary.length).toBeGreaterThan(0);
    expect(summary).not.toContain('hunter2-secret');
    expect(summary.split(' | ').length).toBeLessThanOrEqual(8);
    // If structure facts omit the URL, the main frame URL is still projected into rawUrls.
    const fallback = s.makeGate();
    const firstNoFactsUrl = await s.raw();
    delete firstNoFactsUrl.structure!.facts.url;
    await fallback.onSample(firstNoFactsUrl);
    s.clock.advance(100);
    const secondNoFactsUrl = await s.raw();
    delete secondNoFactsUrl.structure!.facts.url;
    const out = await fallback.onSample(secondNoFactsUrl);
    expect(out.published).toBe(true);
    expect(fallback.currentStatic()!.rawUrls.get('main')).toBe('https://example.com/app');
  });

  it('reuses retained image bytes only when structure/tree/image hashes and the old artifact all match', async () => {
    const s = await setup();
    harness = s.h;
    const { frame } = await publish(s.gate, s.raw, s.clock);
    s.gate.invalidateFor('visual_changed');
    expect(s.gate.lastStatic()).toMatchObject({ frame, stale_reason: 'visual_changed' });
    expect(s.gate.currentStatic()).toBeNull();
    // Same visual/structure but a new seq after manual invalidation reuses the retained image artifact.
    s.clock.advance(100);
    const r3 = await s.raw();
    const third = await s.gate.onSample(r3);
    expect(third.published).toBe(true);
    const reused = s.gate.currentStatic()!;
    expect(reused.reused).toBe(true);
    expect(reused.artifactSeq).toBe(frame.artifactSeq);
    expect(reused.imageArtifact).toBe(frame.imageArtifact);
    // A changed structure does not reuse even when the visual colour is identical.
    s.gate.invalidateFor('structure_changed');
    s.clock.advance(100);
    s.adapter.screen.nodes[0] = { ...s.adapter.screen.nodes[0]!, text: '新文本' };
    const r4 = await s.raw();
    await s.gate.onSample(r4);
    s.clock.advance(100);
    const r5 = await s.raw();
    await s.gate.onSample(r5);
    expect(s.gate.currentStatic()!.reused).toBe(false);
    // An artifact write failure surfaces as EVIDENCE_WRITE_FAILED and never publishes.
    const originalPut = s.h.artifacts.putSafe.bind(s.h.artifacts);
    s.gate.invalidateFor('structure_changed');
    s.clock.advance(100);
    let shouldFail = true;
    s.h.artifacts.putSafe = (async (...args: Parameters<typeof originalPut>) => {
      if (shouldFail) {
        shouldFail = false;
        throw new Error('disk full');
      }
      return originalPut(...args);
    }) as typeof s.h.artifacts.putSafe;
    s.adapter.screen.nodes[0] = { ...s.adapter.screen.nodes[0]!, text: '再次变化' };
    const r6 = await s.raw();
    await s.gate.onSample(r6);
    s.clock.advance(100);
    const r7 = await s.raw();
    await expect(s.gate.onSample(r7)).rejects.toMatchObject({ safe: { code: 'RESOURCE_LIMIT' } });
    expect(s.gate.stats().healthReasons).toContain('EVIDENCE_WRITE_FAILED');
  });

  it('drops malformed, non-monotonic, reversed, protocol-invalid, empty and unverified samples without advancing state', async () => {
    const s = await setup();
    harness = s.h;
    const wrongSession = await s.raw();
    wrongSession.session_id = 'other';
    expect((await s.gate.onSample(wrongSession)).droppedReason).toBe('stale_epoch');
    const wrongEpoch = await s.raw();
    wrongEpoch.epoch = 'other';
    expect((await s.gate.onSample(wrongEpoch)).droppedReason).toBe('stale_epoch');
    const fractional = await s.raw();
    fractional.seq = 1.5;
    expect((await s.gate.onSample(fractional)).droppedReason).toBe('non_monotonic');
    const zero = await s.raw();
    zero.seq = 0;
    expect((await s.gate.onSample(zero)).droppedReason).toBe('non_monotonic');
    const nanTime = await s.raw();
    nanTime.captured_at_mono_ms = Number.NaN;
    expect((await s.gate.onSample(nanTime)).droppedReason).toBe('time_reversed');
    const accepted = await s.raw();
    const acceptedResult = await s.gate.onSample(accepted);
    expect(acceptedResult.accepted).toBe(true);
    const reversed = await s.raw({ started: -1000 });
    reversed.captured_at_mono_ms = 1;
    expect((await s.gate.onSample(reversed)).droppedReason).toBe('time_reversed');
    const badImage = await s.raw();
    badImage.image!.capture_seq = badImage.seq + 1;
    expect((await s.gate.onSample(badImage)).droppedReason).toBe('protocol');
    const badStructure = await s.raw();
    badStructure.structure!.capture_seq = badStructure.seq + 1;
    expect((await s.gate.onSample(badStructure)).droppedReason).toBe('protocol');
    const empty = await s.raw();
    empty.image = null;
    empty.structure = null;
    expect((await s.gate.onSample(empty)).droppedReason).toBe('empty_sample');
    expect(s.gate.currentStatic()).toBeNull();
    // Redaction failures fail closed and add health reasons.
    const originalRedact = s.redactor.redactCapture.bind(s.redactor);
    s.redactor.redactCapture = (() => {
      throw new Error('raw parser detail');
    }) as never;
    const redactionFail = await s.raw();
    expect((await s.gate.onSample(redactionFail)).droppedReason).toBe('redaction_failed');
    expect(s.gate.stats().healthReasons).toEqual(
      expect.arrayContaining(['REDACTION_FAILED', 'adapter_error']),
    );
    s.redactor.redactCapture = (() => {
      throw new AutomationError('ADAPTER_UNAVAILABLE', 'adapter failed');
    }) as never;
    const adapterFail = await s.raw();
    expect((await s.gate.onSample(adapterFail)).droppedReason).toBe('adapter_error');
    s.redactor.redactCapture = originalRedact;
    // Every proof rejection shape is rejected without publishing.
    const proofVariants: Array<(r: RawCapture) => void> = [
      (r) => (r.pair = { kind: 'unverified', reason: 'token_changed' }),
      (r) => {
        if (r.pair.kind === 'verified') r.pair = { ...r.pair, span_ms: -1 };
      },
      (r) => {
        if (r.pair.kind === 'verified') r.pair = { ...r.pair, span_ms: 999_999 };
      },
      (r) => {
        if (r.pair.kind === 'verified') r.pair = { ...r.pair, pre_token: '' };
      },
      (r) => {
        if (r.pair.kind === 'verified') r.pair = { ...r.pair, post_token: 'different' };
      },
      (r) => {
        if (r.pair.kind === 'verified') r.pair = { ...r.pair, pre_raw_fingerprint: 'different' };
      },
      (r) => {
        if (r.pair.kind === 'verified') r.pair = { ...r.pair, post_raw_fingerprint: 'different' };
      },
      (r) => {
        if (r.pair.kind === 'verified') r.pair = { ...r.pair, delivered_raw_fingerprint: 'different' };
      },
      (r) => {
        if (r.pair.kind === 'verified') r.pair = { ...r.pair, verifier: 'bogus' as never };
      },
      (r) => (r.pair = { kind: 'atomic', snapshot_token: '', captured_at_mono_ms: 0, span_ms: 1 }),
      (r) => (r.pair = { kind: 'something' } as never),
      (r) => {
        r.image!.capture_seq = r.seq + 1;
      },
    ];
    for (const mutate of proofVariants) {
      const fresh = s.makeGate();
      const capture = await s.raw();
      mutate(capture);
      const out = await fresh.onSample(capture);
      expect(out.published).toBe(false);
      expect(fresh.currentStatic()).toBeNull();
    }
    const atomic = s.makeGate();
    const atomicRaw = await s.raw();
    atomicRaw.pair = { kind: 'atomic', snapshot_token: 'snap-1', captured_at_mono_ms: 0, span_ms: 1 };
    await atomic.onSample(atomicRaw);
    expect(atomic.latestDynamic()?.pairOk).toBe(true);
    expect(atomic.stats().pairRejected).toBe(0);
  });

  it('handles idle/reactivate/retire/dispose invalidation and closed-wait errors', async () => {
    const s = await setup();
    harness = s.h;
    const { frame } = await publish(s.gate, s.raw, s.clock);
    s.gate.invalidateFor('visual_changed');
    s.gate.invalidateFor('visual_changed');
    expect(s.gate.lastStatic()?.frame.seq).toBe(frame.seq);
    s.gate.invalidateFor('session_idle');
    expect(s.gate.stats().idleSuspended).toBe(true);
    const dropped = await s.raw();
    expect((await s.gate.onSample(dropped)).droppedReason).toBe('stale_epoch');
    s.gate.reactivate();
    expect(s.gate.phase()).toBe('empty');
    expect(s.gate.currentStatic()).toBeNull();
    s.gate.suspendForIdle();
    const idleGate = s.gate;
    const aborted = new AbortController();
    aborted.abort();
    await reject(idleGate.waitForDynamic({ timeout_ms: 50, signal: aborted.signal }), 'CANCELLED');
    const idleErr = await reject(
      idleGate.waitForDynamic({ timeout_ms: 50, signal: new AbortController().signal }),
      'SESSION_NOT_FOUND',
    );
    expect(idleErr.safe.details?.reason).toBe('session_idle');
    const closed = s.makeGate();
    closed.retireEpoch('session_closed');
    const closedErr = await reject(
      closed.waitForDynamic({ timeout_ms: 50, signal: new AbortController().signal }),
      'SESSION_NOT_FOUND',
    );
    expect(closedErr.safe.details?.reason).toBe('session_closed');
    const retired = s.makeGate();
    retired.retireEpoch('epoch_retired');
    await reject(
      settleWithClock(
        s.clock,
        retired.waitForDynamic({ timeout_ms: 50, signal: new AbortController().signal }),
      ),
      'STABILITY_TIMEOUT',
    );
    const disposed = s.makeGate();
    disposed.dispose();
    disposed.dispose();
    disposed.reactivate();
    expect((await disposed.onSample(await s.raw())).droppedReason).toBe('stale_epoch');
    const disposedErr = await reject(
      disposed.waitForDynamic({ timeout_ms: 50, signal: new AbortController().signal }),
      'ADAPTER_UNAVAILABLE',
    );
    expect(disposedErr.safe.details?.reason).toBe('disposed');
    const disposedInvalidate = s.makeGate();
    disposedInvalidate.dispose();
    disposedInvalidate.invalidateFor('disposed');
    disposedInvalidate.invalidateFor('geometry_changed');
    expect(disposedInvalidate.stats().phase).toBe('empty');
  });

  it('wakes waiters on timeout, version mismatch, abort/new-change and handles quiet/static wait boundaries', async () => {
    const s = await setup();
    harness = s.h;
    const signal = new AbortController().signal;
    await expect(
      s.gate.waitForChange(s.gate.version() + 1, { mono_deadline_ms: 0 }, signal),
    ).resolves.toBeUndefined();
    const expiredSignal = new AbortController();
    await expect(
      s.gate.waitForChange(s.gate.version() + 1, { mono_deadline_ms: s.clock.mono_now_ms() }, signal),
    ).resolves.toBeUndefined();
    expiredSignal.abort();
    await reject(
      s.gate.waitForChange(
        s.gate.version(),
        { mono_deadline_ms: s.clock.mono_now_ms() + 1000 },
        expiredSignal.signal,
      ),
      'CANCELLED',
    );
    // Timer wake and a new-sample bump both resolve pending waiters.
    const timerWait = s.gate.waitForChange(
      s.gate.version(),
      { mono_deadline_ms: s.clock.mono_now_ms() + 100 },
      signal,
    );
    s.clock.advance(100);
    await timerWait;
    const bumpWait = s.gate.waitForChange(
      s.gate.version(),
      { mono_deadline_ms: s.clock.mono_now_ms() + 1000 },
      signal,
    );
    await s.gate.onSample(await s.raw());
    await bumpWait;
    const abortWaitController = new AbortController();
    const abortWait = s.gate.waitForChange(
      s.gate.version(),
      { mono_deadline_ms: s.clock.mono_now_ms() + 1000 },
      abortWaitController.signal,
    );
    abortWaitController.abort();
    await reject(abortWait, 'CANCELLED');
    // Pre-aborted waitForStatic rejects with CANCELLED; absent frame times out.
    const pre = new AbortController();
    pre.abort();
    await reject(s.gate.waitForStatic({ timeout_ms: 100, quiet_ms: 0, signal: pre.signal }), 'CANCELLED');
    const none = s.makeGate();
    await reject(
      settleWithClock(s.clock, none.waitForStatic({ timeout_ms: 100, quiet_ms: 0, signal })),
      'STABILITY_TIMEOUT',
    );
    const closed = s.makeGate();
    closed.dispose();
    await reject(closed.waitForStatic({ timeout_ms: 100, quiet_ms: 0, signal }), 'ADAPTER_UNAVAILABLE');
    // Published frame: quiet=0 returns immediately; waiting beyond the deadline times out.
    const { frame } = await publish(s.gate, s.raw, s.clock);
    await expect(s.gate.waitForStatic({ timeout_ms: 1000, quiet_ms: 0, signal })).resolves.toBe(frame);
    const quietController = new AbortController();
    const quietPromise = s.gate.waitForStatic({
      timeout_ms: 2000,
      quiet_ms: 5000,
      signal: quietController.signal,
    });
    await settle(5);
    quietController.abort();
    await reject(quietPromise, 'CANCELLED');
    const latest = await s.gate.waitForDynamic({ timeout_ms: 100, signal });
    expect(latest.seq).toBeGreaterThanOrEqual(frame.seq);
    const quietTimeout = settleWithClock(
      s.clock,
      s.gate.waitForStatic({ timeout_ms: 100, quiet_ms: 5000, signal }),
    );
    await reject(quietTimeout, 'STABILITY_TIMEOUT');
  });

  it('covers the first-observed baseline, quiet-window gating and suspended-sample semantics', async () => {
    const s = await setup();
    harness = s.h;
    const first = await s.raw();
    const firstResult = await s.gate.onSample(first);
    expect(firstResult).toMatchObject({ accepted: true, published: false });
    expect(s.gate.currentStatic()).toBeNull();
    expect(s.gate.phase()).toBe('empty');
    expect(s.gate.stats().lastSeq).toBe(first.seq);
    // Second identical complete sample publishes after quiet_ms; a third identical sample does not republish.
    s.clock.advance(100);
    const second = await s.raw();
    const secondResult = await s.gate.onSample(second);
    expect(secondResult.published).toBe(true);
    const seq = s.gate.currentStatic()!.seq;
    s.clock.advance(100);
    const thirdResult = await s.gate.onSample(await s.raw());
    expect(thirdResult.published).toBe(false);
    expect(s.gate.currentStatic()!.seq).toBe(seq);
    // A changed sample invalidates first and establishes the new comparison baseline.
    s.clock.advance(100);
    s.adapter.emitChange({ color: [9, 9, 9], text: '新界面' });
    const changedResult = await s.gate.onSample(await s.raw());
    expect(changedResult).toMatchObject({ published: false, invalidated: true });
    expect(s.gate.lastStatic()?.stale_reason).toBe('structure_changed');
    // Incomplete sample keeps baseline and emits dynamic evidence only.
    s.clock.advance(100);
    const partial = await s.raw();
    partial.image = null;
    const partialResult = await s.gate.onSample(partial);
    expect(partialResult.published).toBe(false);
    expect(s.gate.latestDynamic()?.imagePresent).toBe(false);
    expect(s.gate.latestDynamic()?.structurePresent).toBe(true);
  });

  it('classifies live preview frames as changing/quasi-static/static without making fast samples executable', async () => {
    const s = await setup();
    harness = s.h;
    // 首个配对样本建立视觉基线，但还不足以发布 static：对外只给出变化档图片。
    await s.gate.onSample(await s.raw());
    let live = s.gate.latestLive()!;
    expect(live.tier).toBe('changing');
    expect(live.diff).toBeNull();
    expect(live.staticSeq).toBeNull();
    expect(s.gate.currentStatic()).toBeNull();
    expect(Array.from(live.image.data.slice(0, 2))).toEqual([0xff, 0xd8]);
    expect(live.image.byteLength).toBe(live.image.data.length);

    // 未通过配对证明的快速样本只能进入 quasi_static，不能发布 static 或 ref。
    s.clock.advance(100);
    const fast = await s.raw();
    fast.pair = { kind: 'unverified', reason: 'unsupported' };
    await s.gate.onSample(fast, { pairRequested: false });
    live = s.gate.latestLive()!;
    expect(live.tier).toBe('quasi_static');
    expect(live.diff?.changed).toBe(false);
    expect(live.staticSeq).toBeNull();
    expect(s.gate.currentStatic()).toBeNull();
    // Intentional preview fast-samples do not count as rejected pairing
    // attempts and do not degrade health.
    expect(s.gate.stats().pairRejected).toBe(0);
    expect(s.gate.stats().healthReasons).not.toContain('frame_pair_rejected');

    // 静默窗口到达后由配对样本发布 static；同一安全图/同一层级不重复 bump 版本。
    s.clock.advance(100);
    const paired = await s.raw();
    const published = await s.gate.onSample(paired);
    expect(published.published).toBe(true);
    live = s.gate.latestLive()!;
    expect(live.tier).toBe('static');
    expect(live.staticSeq).toBe(s.gate.currentStatic()!.seq);
    expect(live.diff?.structural_changed).toBe(false);
    const version = live.version;
    s.clock.advance(100);
    await s.gate.onSample(await s.raw());
    expect(s.gate.latestLive()?.version).toBe(version);

    // 整屏变化先使 static 失效，快速预览立即降为只含图片的 changing；
    // 没有新配对证明前继续保持只读，旧 static 不再作为当前有效帧。
    s.clock.advance(100);
    s.adapter.emitChange({ color: [1, 2, 3], text: '新界面' });
    const changed = await s.raw();
    changed.pair = { kind: 'unverified', reason: 'unsupported' };
    const changedResult = await s.gate.onSample(changed, { pairRequested: false });
    expect(changedResult.invalidated).toBe(true);
    expect(s.gate.currentStatic()).toBeNull();
    live = s.gate.latestLive()!;
    expect(live.tier).toBe('changing');
    expect(live.diff).toBeNull();
    expect(live.staticSeq).toBeNull();

    // 画面稳定但尚无配对证明时回到图+diff 的准静止档。
    s.clock.advance(100);
    const stableFast = await s.raw();
    stableFast.pair = { kind: 'unverified', reason: 'unsupported' };
    await s.gate.onSample(stableFast, { pairRequested: false });
    live = s.gate.latestLive()!;
    expect(live.tier).toBe('quasi_static');
    expect(live.diff?.changed).toBe(false);
    expect(s.gate.currentStatic()).toBeNull();
    expect(s.gate.stats().pairRejected).toBe(0);
    expect(s.gate.stats().healthReasons).not.toContain('frame_pair_rejected');

    // A sample that actually requested pairing but failed its proof is counted
    // and reflected in health until a verified sample arrives.
    const rejected = await s.raw();
    rejected.pair = { kind: 'unverified', reason: 'token_changed' };
    await s.gate.onSample(rejected, { pairRequested: true });
    expect(s.gate.stats().pairRejected).toBe(1);
    expect(s.gate.stats().healthReasons).toContain('frame_pair_rejected');
    expect(s.gate.currentStatic()).toBeNull();

    // 补齐配对后恢复 static；随后直接失效时访问器立即降级，Idle 清空缓存。
    s.clock.advance(100);
    expect((await s.gate.onSample(await s.raw())).published).toBe(true);
    expect(s.gate.latestLive()?.tier).toBe('static');
    expect(s.gate.stats().healthReasons).not.toContain('frame_pair_rejected');
    s.gate.invalidateFor('visual_changed');
    expect(['quasi_static', 'changing']).toContain(s.gate.latestLive()?.tier);
    expect(s.gate.latestLive()?.staticSeq).toBeNull();
    s.gate.suspendForIdle();
    expect(s.gate.latestLive()).toBeNull();
  });

  it('signs stable element refs across video/game full-screen motion and revokes them on structure change', async () => {
    const s = await setup();
    harness = s.h;
    await s.gate.onSample(await s.raw());
    s.clock.advance(100);
    // 纯视觉整屏变化、结构树不变：模拟视频/游戏画面持续运动但控件树稳定。
    s.adapter.emitChange({ color: [8, 240, 40] });
    await s.gate.onSample(await s.raw());
    let live = s.gate.latestLive()!;
    expect(live.tier).toBe('quasi_static');
    expect(live.diff?.visual_changed).toBe(true);
    expect(live.diff?.full_screen).toBe(true);
    expect(live.diff?.structural_changed).toBe(false);
    expect(live.staticSeq).toBeNull();
    expect(s.gate.currentStatic()).toBeNull();
    expect(live.safeTree.nodes.length).toBeGreaterThan(0);
    expect(live.safeTree.nodes.some((node) => node.name === '登录按钮')).toBe(true);
    expect(live.safeTree.backend).toBeTruthy();
    const firstExecutable = s.gate.currentExecutableFrame();
    expect(firstExecutable).not.toBeNull();
    const firstButton = firstExecutable!.nodes.find((node) => node.role === 'button')!;
    const stableRef = firstExecutable!.refByNodeId.get(firstButton.node_id);
    expect(stableRef).toMatch(/^e\d+-/);

    // 连续运动帧仍为准静止档，但元素结构与几何未变：同一可执行快照与 ref
    // 命名空间保持有效，不因像素 diff 变化而撤销。
    const motionColors: Array<[number, number, number]> = [
      [250, 250, 250],
      [0, 0, 0],
      [245, 245, 245],
    ];
    for (let index = 0; index < 3; index += 1) {
      s.clock.advance(100);
      s.adapter.emitChange({ color: motionColors[index]! });
      await s.gate.onSample(await s.raw());
      live = s.gate.latestLive()!;
      expect(live.tier).toBe('quasi_static');
      expect(live.safeTree.nodes.length).toBeGreaterThan(0);
      expect(live.staticSeq).toBeNull();
      expect(s.gate.currentStatic()).toBeNull();
      expect(s.gate.currentExecutableFrame()).toBe(firstExecutable);
      expect(s.gate.currentExecutableFrame()!.refByNodeId.get(firstButton.node_id)).toBe(stableRef);
    }
    expect(s.gate.currentStatic()).toBeNull();

    // 主内容（id/角色/文案）不变、仅位置变化：沿用同一 ref，新快照的 bounds
    // 使用当前几何，保证可执行框与动作坐标跟随元素移动。
    s.clock.advance(100);
    const shiftedNodes = s.adapter.screen.nodes.map((node) => ({
      ...node,
      bounds: { ...node.bounds, x: node.bounds.x + 1, y: node.bounds.y + 3 },
    }));
    s.adapter.emitChange({ nodes: shiftedNodes, color: [12, 200, 90] });
    await s.gate.onSample(await s.raw());
    const movedExecutable = s.gate.currentExecutableFrame();
    expect(movedExecutable).not.toBeNull();
    expect(movedExecutable).not.toBe(firstExecutable);
    expect(movedExecutable!.treeHash).not.toBe(firstExecutable!.treeHash);
    const movedButton = movedExecutable!.nodes.find((node) => node.role === 'button')!;
    expect(movedExecutable!.refByNodeId.get(movedButton.node_id)).toBe(stableRef);
    expect(movedButton.bounds).toMatchObject({ x: 9, y: 11, w: 40, h: 20 });
    expect(s.gate.isCurrentBinding({ ...movedExecutable!.binding, ref: String(stableRef) })).toBe(true);
    expect(s.gate.isCurrentBinding({ ...firstExecutable!.binding, ref: String(stableRef) })).toBe(false);

    // 单个元素主要内容变化：仅该元素失去 ref（旧绑定失效），其余内容稳定的
    // 元素继续沿用原 ref，不会因为局部变化把整页动作一律撤销。
    s.clock.advance(100);
    const contentChangedNodes = s.adapter.screen.nodes.map((node) =>
      node.node_id === 'n-button'
        ? {
            ...node,
            name: '退出登录',
            text: '退出',
            resource_id: 'btn_logout',
            locator: { type: 'id' as const, value: 'btn_logout' },
          }
        : { ...node },
    );
    s.adapter.emitChange({ nodes: contentChangedNodes, color: [90, 200, 50] });
    await s.gate.onSample(await s.raw());
    const partialExecutable = s.gate.currentExecutableFrame();
    expect(partialExecutable).not.toBeNull();
    expect(partialExecutable!.treeHash).not.toBe(movedExecutable!.treeHash);
    expect(partialExecutable!.refByNodeId.has('n-button')).toBe(false);
    expect(partialExecutable!.nodeIdByRef.has(String(stableRef))).toBe(false);
    expect(s.gate.isCurrentBinding({ ...partialExecutable!.binding, ref: String(stableRef) })).toBe(false);
    expect(partialExecutable!.refByNodeId.get('n-user')).toBe(movedExecutable!.refByNodeId.get('n-user'));

    // 新内容连续出现第二帧才视为稳定，分配新 ref 并恢复可执行。
    s.clock.advance(100);
    await s.gate.onSample(await s.raw());
    const recoveredExecutable = s.gate.currentExecutableFrame();
    expect(recoveredExecutable).not.toBeNull();
    const recoveredButtonRef = recoveredExecutable!.refByNodeId.get('n-button');
    expect(recoveredButtonRef).toBeDefined();
    expect(recoveredButtonRef).not.toBe(stableRef);
    expect(
      s.gate.isCurrentBinding({ ...recoveredExecutable!.binding, ref: String(recoveredButtonRef) }),
    ).toBe(true);
  });

  it('signs stable refs for unpaired live samples even when pairing never establishes a verified baseline', async () => {
    const s = await setup();
    harness = s.h;
    // 动画页上配对证明持续失败：首个完整未配对样本也应建立视觉/结构基线，
    // 让预览采集转入快速采样，而不是每帧都强制配对重采集。
    const first = await s.raw();
    first.pair = { kind: 'unverified', reason: 'hash_changed' };
    await s.gate.onSample(first, { pairRequested: false });
    expect(s.gate.hasBaseline()).toBe(true);
    expect(s.gate.currentStatic()).toBeNull();
    expect(s.gate.currentExecutableFrame()).toBeNull();
    // 第二个连续完整样本：元素身份一致，签发实时可执行 ref（无需 static）。
    s.clock.advance(100);
    const second = await s.raw();
    second.pair = { kind: 'unverified', reason: 'hash_changed' };
    await s.gate.onSample(second, { pairRequested: false });
    expect(s.gate.currentStatic()).toBeNull();
    const executable = s.gate.currentExecutableFrame();
    expect(executable).not.toBeNull();
    expect(executable!.refByNodeId.get('n-button')).toMatch(/^e\d+-/);
    // 不完整样本立即撤销当前可执行快照，但保留上一完整样本的元素身份键；
    // 下一个完整样本恢复时稳定元素可直接重新签发 ref，不因偶发缺结构清零。
    s.clock.advance(100);
    const partial = await s.raw();
    partial.image = null;
    partial.pair = { kind: 'unverified', reason: 'unsupported' };
    await s.gate.onSample(partial, { pairRequested: false });
    expect(s.gate.currentExecutableFrame()).toBeNull();
    s.clock.advance(100);
    const recovered = await s.raw();
    recovered.pair = { kind: 'unverified', reason: 'hash_changed' };
    await s.gate.onSample(recovered, { pairRequested: false });
    const recoveredExecutable = s.gate.currentExecutableFrame();
    expect(recoveredExecutable).not.toBeNull();
    expect(recoveredExecutable!.refByNodeId.get('n-button')).toBeDefined();
  });
});
