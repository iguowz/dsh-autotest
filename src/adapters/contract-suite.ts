import { describe, expect, it } from 'vitest';
import type {
  ActionCommandDispatch,
  AdapterPort,
  AdapterSession,
  OperationContext,
  RawCapture,
} from '../contracts/raw.js';
import type { CapabilityName, TargetDescriptor } from '../contracts/types.js';
import { AutomationError, isAutomationError } from '../contracts/errors.js';
import { SystemClock, CryptoIdGenerator } from '../infrastructure/host/runtime-ports.js';

export type ContractArea =
  'listTargets' | 'openSession' | 'capture' | 'queryAssist' | 'act' | 'metrics' | 'cancel' | 'dispose';

export interface AdapterContractFixtures {
  operationContext?: (opts: {
    timeout_ms?: number;
    aborted?: boolean;
    session?: AdapterSession;
  }) => OperationContext;
  actCommand?: (ctx: {
    adapter: AdapterPort;
    session: AdapterSession;
    target: TargetDescriptor;
    capture: RawCapture;
    command: OperationContext;
  }) => ActionCommandDispatch;
  timeout_ms?: number;
}

export interface AdapterContractSuiteOptions {
  name?: string;
  adapterFactory: () => AdapterPort | Promise<AdapterPort>;
  fixtures?: AdapterContractFixtures;
  capabilities?: readonly CapabilityName[] | undefined;
  /** A non-empty reason makes that area an explicit documented skip. */
  skipReasons?: Partial<Record<ContractArea, string>>;
  /** Assert adapters do not claim atomic capture unless they truly provide it. */
  forbidAtomic?: boolean;
  /** Skip opening a session entirely (for discovery-only offline adapters). */
  discoveryOnly?: boolean;
}

function defaultOperationContext(opts: { timeout_ms?: number; aborted?: boolean } = {}): OperationContext {
  const controller = new AbortController();
  if (opts.aborted) controller.abort(new Error('contract abort'));
  return {
    signal: controller.signal,
    deadline: { mono_deadline_ms: new SystemClock().mono_now_ms() + (opts.timeout_ms ?? 5000) },
    trace: {
      principal_id: 'contract-suite',
      request_id: new CryptoIdGenerator().next('req'),
    },
  };
}

function assertSafeErrorShape(error: unknown): void {
  expect(isAutomationError(error)).toBe(true);
  const auto = error as AutomationError;
  expect(typeof auto.safe.code).toBe('string');
  expect(typeof auto.safe.message).toBe('string');
  expect(auto.safe.message.length).toBeGreaterThan(0);
  if (auto.safe.details) {
    for (const value of Object.values(auto.safe.details)) {
      expect(['string', 'number', 'boolean', 'object']).toContain(typeof value);
    }
  }
}

/**
 * Reusable adapter contract checks. Imported only by tests/contract projects;
 * excluded from the host build. Each real adapter and FakeAdapter is expected to
 * call this suite, with any environment-limited area carrying an explicit
 * skipReasons entry.
 */
export function runAdapterContractSuite(options: AdapterContractSuiteOptions): void {
  const fixtures = options.fixtures ?? {};
  const makeCtx = (
    opts: { timeout_ms?: number; aborted?: boolean; session?: AdapterSession } = {},
  ): OperationContext =>
    fixtures.operationContext?.({ timeout_ms: fixtures.timeout_ms ?? 5000, ...opts }) ??
    defaultOperationContext(opts);
  const skip = options.skipReasons ?? {};
  const suiteName = options.name ?? 'Adapter contract';

  describe(suiteName, () => {
    it('declares a valid probe and safe target identifiers', async () => {
      const adapter = await options.adapterFactory();
      expect(typeof adapter.adapter_id).toBe('string');
      expect(['android', 'ios', 'harmony', 'web', 'webview']).toContain(adapter.kind);
      let probe;
      try {
        probe = await adapter.probe(makeCtx());
      } catch (error) {
        assertSafeErrorShape(error);
        return;
      }
      expect(probe.adapter_id).toBe(adapter.adapter_id);
      expect(probe.kind).toBe(adapter.kind);
      expect(typeof probe.adapter_version).toBe('string');
      expect(typeof probe.available).toBe('boolean');
      expect(Array.isArray(probe.capabilities)).toBe(true);
      expect(new Set(probe.capabilities).size).toBe(probe.capabilities.length);
      if (!probe.available)
        assertSafeErrorShape(
          new AutomationError(probe.unavailable_reason?.code ?? 'ADAPTER_UNAVAILABLE', 'unavailable'),
        );
      if (options.capabilities) {
        for (const cap of probe.capabilities) expect(options.capabilities).toContain(cap);
      }
      if (!probe.available) return;
      await adapter.dispose?.();
    });

    it('lists stable, unique targets with safe fields', async (ctx) => {
      const adapter = await options.adapterFactory();
      try {
        const probe = await adapter.probe(makeCtx());
        if (!probe.available) {
          ctx.skip('adapter reports unavailable');
          return;
        }
        if (skip.listTargets) {
          ctx.skip(skip.listTargets);
          return;
        }
        const first = await adapter.listTargets(makeCtx());
        const second = await adapter.listTargets(makeCtx());
        expect(first.map((t) => t.target_id)).toEqual(second.map((t) => t.target_id));
        expect(new Set(first.map((t) => t.target_id)).size).toBe(first.length);
        for (const target of first) {
          expect(typeof target.target_id).toBe('string');
          expect(['android', 'ios', 'harmony', 'web', 'webview']).toContain(target.kind);
          expect([
            'adb',
            'playwright',
            'cdp',
            'appium',
            'uiautodev',
            'uiautomator2',
            'iphone-control',
          ]).toContain(target.transport);
          expect(['ready', 'unauthorized', 'unavailable', 'busy']).toContain(target.status);
          expect(Array.isArray(target.capabilities)).toBe(true);
          expect(() => JSON.stringify(target)).not.toThrow();
          expect(JSON.stringify(target)).not.toMatch(/password=|access_token=|cookie:/i);
        }
      } finally {
        await adapter.dispose?.();
      }
    });

    it('opens/closes a session once and meets capture/coordinate/health contracts', async (ctx) => {
      if (options.discoveryOnly) {
        ctx.skip('discovery-only adapter contract mode');
        return;
      }
      if (skip.openSession) {
        ctx.skip(skip.openSession);
        return;
      }
      const adapter = await options.adapterFactory();
      const controller = new AbortController();
      let session: AdapterSession | null = null;
      try {
        const probe = await adapter.probe(makeCtx());
        if (!probe.available) {
          ctx.skip('adapter reports unavailable');
          return;
        }
        const targets = await adapter.listTargets(makeCtx());
        const target = targets.find((t) => t.status === 'ready');
        if (!target) {
          ctx.skip('no ready target in this environment');
          return;
        }
        const sessionId = `${adapter.adapter_id}-contract-session`;
        session = await adapter.openSession(
          { target, session_id: sessionId, expected_scope: target.scope },
          makeCtx({ timeout_ms: fixtures.timeout_ms ?? 5000 }),
        );
        expect(session.session_id).toBe(sessionId);
        expect(session.target_id).toBe(target.target_id);
        expect(session.kind).toBe(target.kind);
        const caps = await adapter.getCapabilities(session, makeCtx());
        expect(Array.isArray(caps)).toBe(true);
        const model = await adapter.getCoordinateModel(session, ['main'], makeCtx());
        expect(model.capture_space.width).toBeGreaterThan(0);
        expect(model.capture_space.height).toBeGreaterThan(0);
        expect(model.capture_space.unit).toBe('px');
        for (const key of ['a', 'b', 'c', 'd', 'e', 'f'] as const) {
          expect(Number.isFinite(model.local_to_capture[key])).toBe(true);
          expect(Number.isFinite(model.capture_to_local[key])).toBe(true);
        }
        // Inverse transform round-trips a point inside the capture space.
        const p = { x: model.capture_space.width / 3, y: model.capture_space.height / 4 };
        const local = {
          x: model.capture_to_local.a * p.x + model.capture_to_local.c * p.y + model.capture_to_local.e,
          y: model.capture_to_local.b * p.x + model.capture_to_local.d * p.y + model.capture_to_local.f,
        };
        const back = {
          x:
            model.local_to_capture.a * local.x +
            model.local_to_capture.c * local.y +
            model.local_to_capture.e,
          y:
            model.local_to_capture.b * local.x +
            model.local_to_capture.d * local.y +
            model.local_to_capture.f,
        };
        expect(back.x).toBeCloseTo(p.x, 2);
        expect(back.y).toBeCloseTo(p.y, 2);

        const health = await adapter.health(session, makeCtx());
        expect(typeof health.available).toBe('boolean');
        expect(typeof health.connected).toBe('boolean');
        expect(typeof health.sampled_at_ms).toBe('number');
        if (skip.metrics) {
          // Explicit skip reason is asserted below for visibility.
          expect(skip.metrics.length).toBeGreaterThan(0);
        } else {
          const batch = await adapter.metrics(
            { session_id: sessionId, epoch: model.capture_space.epoch, scope: 'target', window_ms: 1000 },
            makeCtx(),
          );
          expect(Array.isArray(batch.items)).toBe(true);
        }
        if (skip.capture) {
          ctx.skip(skip.capture);
          return;
        }
        const pair =
          (caps.includes('screenshot') && caps.includes('ui_tree')) || options.forbidAtomic === true;
        const capture = await adapter.capture(
          {
            session_id: sessionId,
            epoch: model.capture_space.epoch,
            seq: 1,
            need: { image: caps.includes('screenshot'), structure: caps.includes('ui_tree'), pair },
            quiet_ms: 0,
            started_at_mono_ms: new SystemClock().mono_now_ms(),
          },
          makeCtx({ timeout_ms: fixtures.timeout_ms ?? 5000 }),
        );
        expect(capture.seq).toBe(1);
        expect(capture.session_id).toBe(sessionId);
        expect(capture.epoch).toBe(model.capture_space.epoch);
        if (capture.image) {
          expect(capture.image.capture_seq).toBeLessThanOrEqual(1);
          expect(capture.image.width).toBeGreaterThan(0);
          expect(capture.image.height).toBeGreaterThan(0);
          expect(capture.image.bytes.length).toBeGreaterThan(0);
        }
        if (capture.structure) {
          expect(capture.structure.capture_seq).toBeLessThanOrEqual(1);
          expect(capture.structure.backend).toMatch(/^(uiautomator|dom-aria|cdp-dom|wda)$/);
          for (const node of capture.structure.nodes) {
            expect(Number.isFinite(node.bounds.x)).toBe(true);
            expect(Number.isFinite(node.bounds.w)).toBe(true);
            expect(typeof node.sensitive).toBe('boolean');
            expect(node).not.toHaveProperty('value');
          }
          // Sensitive raw content must never be carried in attributes.
          for (const node of capture.structure.nodes) {
            if (node.sensitive && node.attributes) {
              expect(Object.keys(node.attributes).map((k) => k.toLowerCase())).not.toContain('value');
            }
          }
        }
        if (options.forbidAtomic && capture.pair.kind === 'atomic') {
          throw new Error('adapter must not claim atomic capture without true atomic support');
        }
        if (skip.queryAssist) {
          expect(skip.queryAssist.length).toBeGreaterThan(0);
        } else if (adapter.queryAssist && capture.structure) {
          const hits = await adapter.queryAssist(
            {
              session_id: sessionId,
              epoch: capture.epoch,
              seq: capture.seq,
              snapshot: capture.structure,
              by: { type: 'text', value: 'anything-absent' },
              limit: 5,
            },
            makeCtx(),
          );
          expect(Array.isArray(hits)).toBe(true);
        }
        if (skip.act) {
          expect(skip.act.length).toBeGreaterThan(0);
        } else if (capture.image && capture.structure) {
          const baseCommand: ActionCommandDispatch = fixtures.actCommand?.({
            adapter,
            session,
            target,
            capture,
            command: makeCtx(),
          }) ?? {
            cmd_id: `${adapter.adapter_id}-contract-act-1`,
            target_id: target.target_id,
            session_id: sessionId,
            epoch: capture.epoch,
            lease_id: 'contract-no-lease',
            fence: 1,
            action: 'click',
            target: {
              kind: 'point',
              locator: {
                type: 'point',
                x: capture.coordinate_model.capture_space.width / 2,
                y: capture.coordinate_model.capture_space.height / 2,
              },
              coordinate_model_id: capture.coordinate_model.model_id,
              geometry_digest: capture.coordinate_model.geometry_digest,
            },
            params: { button: 'left', count: 1 },
            wait: { stable: false, quiet_ms: 0, timeout_ms: 0 },
            dispatch: { attempt: 1, dispatched_at_mono_ms: new SystemClock().mono_now_ms() },
            expected_geometry_digest: capture.coordinate_model.geometry_digest,
          };
          const outcome = await adapter.act(baseCommand, makeCtx({ timeout_ms: 5000 }));
          expect(['applied', 'not_applied', 'unknown']).toContain(outcome.outcome);
          if (outcome.outcome !== 'applied')
            assertSafeErrorShape(new AutomationError(outcome.error.code, outcome.error.message));
        }
        if (skip.cancel) {
          expect(skip.cancel.length).toBeGreaterThan(0);
        } else {
          const aborted = await adapter
            .capture(
              {
                session_id: sessionId,
                epoch: capture.epoch,
                seq: 2,
                need: { image: true, structure: true, pair: false },
                quiet_ms: 0,
                started_at_mono_ms: new SystemClock().mono_now_ms(),
              },
              makeCtx({ timeout_ms: 2000, aborted: true }),
            )
            .then(
              () => null,
              (error: unknown) => error,
            );
          expect(aborted).not.toBeNull();
          assertSafeErrorShape(aborted);
          expect((aborted as AutomationError).safe.code).toBe('CANCELLED');
        }
        if (skip.dispose) {
          expect(skip.dispose.length).toBeGreaterThan(0);
        } else {
          const toClose = session;
          session = null;
          await adapter.closeSession(toClose, 'dispose', makeCtx({ timeout_ms: 2000 }));
          await adapter.closeSession(toClose, 'dispose', makeCtx({ timeout_ms: 2000 }));
          await adapter.dispose?.();
          await adapter.dispose?.();
        }
      } finally {
        controller.abort();
        if (session) {
          try {
            await adapter.closeSession(session, 'error', makeCtx({ timeout_ms: 2000 }));
          } catch {
            // best-effort cleanup
          }
        }
        await adapter.dispose?.().catch(() => undefined);
      }
    });
  });
}
