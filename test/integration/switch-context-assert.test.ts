import { describe, expect, it } from 'vitest';
import { createTestHarness, settle, waitUntil, type Harness } from '../support/engine-harness.js';
import type { RawNode } from '../../src/contracts/raw.js';
import type { CaseResult } from '../../src/contracts/types.js';

async function driveCase(h: Harness, promise: Promise<CaseResult>, maxSteps = 800): Promise<CaseResult> {
  let done = false;
  let value: CaseResult | undefined;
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
  for (let i = 0; i < maxSteps && !done; i += 1) {
    await settle(6);
    await new Promise<void>((resolve) => setTimeout(resolve, 3));
    if (done) break;
    const runtime = h.engine.core.runtimes.get('web-fake-1');
    if (runtime?.state === 'active') h.clock.advance(100);
  }
  if (!done) throw new Error('case drive did not settle in fake-clock steps');
  if (failure !== undefined) throw failure;
  return value as CaseResult;
}

const NODES: RawNode[] = [
  {
    node_id: 'n-outer',
    frame_path: ['main'],
    role: 'button',
    name: '外层按钮',
    text: '外层按钮',
    resource_id: 'outer-btn',
    bounds: { x: 4, y: 4, w: 24, h: 12 },
    enabled: true,
    visible: true,
    clickable: true,
    inputable: false,
    sensitive: false,
    locator: { type: 'id', value: 'outer-btn' },
  },
  {
    node_id: 'n-inner',
    frame_path: ['main', 'iframe-0'],
    role: 'button',
    name: '内层按钮',
    text: '内层按钮',
    resource_id: 'inner-btn',
    bounds: { x: 4, y: 20, w: 24, h: 12 },
    enabled: true,
    visible: true,
    clickable: true,
    inputable: false,
    sensitive: false,
    locator: { type: 'id', value: 'inner-btn' },
  },
];

describe('switch_context assertion frame coherence', () => {
  it('evaluates assertions in the attachment frame and still honors explicit main overrides', async () => {
    const h = await createTestHarness({
      adapter: {
        kind: 'web',
        transport: 'playwright',
        capabilities: [
          'screenshot',
          'ui_tree',
          'input',
          'gesture',
          'text_input',
          'set_text',
          'key_events',
          'frame_tree',
          'url',
          'with_origin',
          'coordinate_transform',
        ],
        screen: { url: 'https://example.com/page', nodes: NODES },
      },
    });
    try {
      const result = await driveCase(
        h,
        h.engine.cases.run(
          'p1',
          {
            case: {
              dsl_version: 1,
              name: 'iframe 断言上下文',
              target: 'web-fake-1',
              timeout_ms: 30_000,
              steps: [
                { action: 'switch_context', frame_path: ['main', 'iframe-0'] },
                {
                  action: 'assert',
                  continue_on_failure: false,
                  assertions: [
                    { id: 'inner-visible', that: 'element_exists', by: { type: 'id', value: 'inner-btn' } },
                  ],
                },
                {
                  action: 'assert',
                  continue_on_failure: false,
                  assertions: [
                    {
                      id: 'outer-not-in-inner',
                      that: 'element_not_exists',
                      by: { type: 'id', value: 'outer-btn' },
                    },
                  ],
                },
                {
                  action: 'assert',
                  frame_path: ['main'],
                  continue_on_failure: false,
                  assertions: [
                    {
                      id: 'explicit-main-override',
                      that: 'element_exists',
                      by: { type: 'id', value: 'outer-btn' },
                    },
                  ],
                },
                { action: 'switch_context', frame_path: ['main'] },
                {
                  action: 'assert',
                  continue_on_failure: false,
                  assertions: [
                    { id: 'outer-back', that: 'element_exists', by: { type: 'id', value: 'outer-btn' } },
                  ],
                },
              ],
            },
          },
          new AbortController().signal,
        ),
      );
      expect(result.status).toBe('passed');
      expect(result.passed_steps).toBe(6);
      expect(result.steps.map((step) => step.status)).toEqual([
        'passed',
        'passed',
        'passed',
        'passed',
        'passed',
        'passed',
      ]);
    } finally {
      await h.close();
    }
  });

  it('keeps deterministic element lookup inside the switched frame and honors an explicit override', async () => {
    const h = await createTestHarness({
      adapter: {
        kind: 'web',
        transport: 'playwright',
        capabilities: [
          'screenshot',
          'ui_tree',
          'input',
          'gesture',
          'text_input',
          'set_text',
          'key_events',
          'frame_tree',
          'url',
          'with_origin',
          'coordinate_transform',
        ],
        screen: { url: 'https://example.com/page', nodes: NODES },
      },
    });
    try {
      const signal = new AbortController().signal;
      const targetId = 'web-fake-1';
      await h.engine.sessions.attach('p1', { target_id: targetId }, signal);
      const runtime = h.engine.core.runtimes.get(targetId)!;
      await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock, 100, 80);
      const lease = await h.engine.leases.lease(
        'p1',
        { action: 'acquire', target_id: targetId, ttl_ms: 600_000 },
        signal,
      );
      await h.engine.interaction.act(
        'p1',
        {
          target_id: targetId,
          lease_id: String(lease.lease_id),
          cmd_id: 'ctx-switch-001',
          action: 'switch_context',
          params: { frame_path: ['main', 'iframe-0'] },
          wait: { stable: false },
        },
        signal,
      );

      const inner = await h.engine.observation.findElements('p1', { target_id: targetId }, signal);
      expect(inner.frame_path).toEqual(['main', 'iframe-0']);
      expect(inner.total).toBe(1);
      expect(inner.elements).toEqual([
        expect.objectContaining({ name: '内层按钮', selector: { type: 'id', value: 'inner-btn' } }),
      ]);

      const outer = await h.engine.observation.findElements(
        'p1',
        { target_id: targetId, frame_path: ['main'] },
        signal,
      );
      expect(outer.frame_path).toEqual(['main']);
      expect(outer.total).toBe(1);
      expect(outer.elements).toEqual([
        expect.objectContaining({ name: '外层按钮', selector: { type: 'id', value: 'outer-btn' } }),
      ]);
    } finally {
      await h.close();
    }
  });
});
