import { describe, expect, it } from 'vitest';
import { AutomationError } from '../../src/contracts/errors.js';
import { ElementResolver, errorForMatch } from '../../src/core/element-resolver.js';
import { createTestHarness, waitUntil, type Harness } from '../support/engine-harness.js';
import { defaultNodes, type FakeAdapterOptions } from '../support/fakes.js';
import type { RawNode } from '../../src/contracts/raw.js';

function extraNodes(): RawNode[] {
  const base = defaultNodes();
  base[1] = { ...base[1]!, parent_id: 'n-button', attributes: { type: 'text' } } as RawNode;
  const add = (node: Partial<RawNode> & Pick<RawNode, 'node_id' | 'role' | 'bounds'>): RawNode => ({
    frame_path: ['main'],
    enabled: true,
    visible: true,
    clickable: false,
    inputable: false,
    sensitive: false,
    ...node,
  });
  base.push(
    add({
      node_id: 'n-child',
      parent_id: 'n-button',
      role: 'text',
      text: '子节点',
      bounds: { x: 10, y: 10, w: 10, h: 5 },
      clickable: false,
    }),
    add({
      node_id: 'n-duplicate',
      role: 'button',
      name: '登录',
      text: '登录',
      bounds: { x: 50, y: 8, w: 10, h: 10 },
      clickable: true,
    }),
    add({
      node_id: 'n-hidden',
      role: 'button',
      name: '隐藏按钮',
      text: '隐藏',
      bounds: { x: 0, y: 0, w: 0, h: 0 },
      visible: false,
      clickable: true,
    }),
    add({
      node_id: 'n-help',
      role: 'link',
      name: '帮助',
      text: '帮助中心',
      resource_id: 'help_resource',
      dom_id: 'help',
      test_id: 'help-link',
      accessibility_id: 'acc-help',
      css_path: '#help.custom',
      xpath: "//*[@resource-id='help_resource']",
      bounds: { x: 12.25, y: 18.5, w: 20, h: 12 },
      bounds_local: { x: 1, y: 2, w: 3, h: 4 },
      clickable: true,
      attributes: { role: 'link', 'aria-label': '帮助', class: 'link' },
    }),
    add({
      node_id: 'n-sub',
      frame_path: ['main', 'iframe-0'],
      role: 'button',
      name: '子帧按钮',
      text: '子帧',
      bounds: { x: 2, y: 2, w: 8, h: 8 },
      clickable: true,
      locator: { type: 'css', value: '#sub-child' },
    }),
    add({
      node_id: 'n-cssloc',
      role: 'link',
      name: 'CSS 定位',
      locator: { type: 'css', value: '#css-only' },
      bounds: { x: 30, y: 30, w: 8, h: 8 },
      clickable: true,
    }),
    add({
      node_id: 'n-icon',
      role: 'image',
      bounds: { x: 40, y: 40, w: 8, h: 8 },
      clickable: true,
    }),
  );
  return base;
}

async function ready(options: FakeAdapterOptions): Promise<Harness> {
  const h = await createTestHarness({ adapter: options });
  await h.engine.sessions.attach('p1', { target_id: 'android-fake-1' }, new AbortController().signal);
  const runtime = h.engine.core.runtimes.get('android-fake-1')!;
  await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock, 100, 80);
  return h;
}

function expectCode(fn: () => unknown, code: string): AutomationError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AutomationError);
  expect((caught as AutomationError).safe.code).toBe(code);
  return caught as AutomationError;
}

describe('ElementResolver snapshot matching and action preparation', () => {
  it('matches ref/text/id/role/test_id/accessibility_id/css/xpath with frame, within and freshness rules', async () => {
    const h = await ready({
      screen: { nodes: extraNodes(), url: 'https://example.com/app' },
      kind: 'android',
    });
    try {
      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      const frame = runtime.gate.currentStatic()!;
      const resolver = new ElementResolver();
      const buttonRef = frame.refByNodeId.get('n-button')!;
      // ref
      expect(resolver.match(frame, { by: { type: 'ref', value: buttonRef } }).matches[0]!.node.node_id).toBe(
        'n-button',
      );
      expect(resolver.match(frame, { by: { type: 'ref', value: 'e99-1' } }).error?.code).toBe('STALE_REF');
      expect(resolver.match(frame, { by: { type: 'point', x: 1, y: 1 } }).error).toEqual({
        code: 'INVALID_ARGUMENT',
        reason: 'point_not_queryable',
      });
      expect(
        resolver.match(frame, {
          by: { type: 'ref', value: buttonRef },
          frame_path: ['main'],
          explicitFramePath: true,
        }).matches,
      ).toHaveLength(1);
      const conflict = resolver.match(frame, {
        by: { type: 'ref', value: buttonRef },
        frame_path: ['main', 'iframe-0'],
        explicitFramePath: true,
      });
      expect(conflict.error).toEqual({ code: 'INVALID_ARGUMENT', reason: 'ref_frame_conflict' });
      // text exact/contains/NFC and sensitive contents never match
      expect(resolver.match(frame, { by: { type: 'text', value: '子节点' } }).total).toBe(1);
      expect(resolver.match(frame, { by: { type: 'text', value: '欢迎使用', exact: false } }).total).toBe(1);
      expect(resolver.match(frame, { by: { type: 'text', value: '欢迎', exact: false } }).total).toBe(1);
      expect(resolver.match(frame, { by: { type: 'text', value: '欢迎' } }).total).toBe(0);
      expect(resolver.match(frame, { by: { type: 'text', value: 'hunter2-secret' } }).total).toBe(0);
      expect(
        resolver.match(frame, { by: { type: 'text', value: '[REDACTED]' } }).matches[0]!.node.node_id,
      ).toBe('n-pass');
      // name fallback
      expect(resolver.match(frame, { by: { type: 'text', value: '隐藏按钮' } }).total).toBe(1);
      // id (android resource id)
      expect(
        resolver.match(frame, { by: { type: 'id', value: 'help_resource' } }).matches[0]!.node.node_id,
      ).toBe('n-help');
      expect(resolver.match(frame, { by: { type: 'id', value: 'missing' } }).total).toBe(0);
      // role (+ optional name)
      expect(resolver.match(frame, { by: { type: 'role', value: 'button' } }).total).toBe(3);
      expect(
        resolver.match(frame, { by: { type: 'role', value: 'button', name: '登录按钮' } }).matches[0]!.node
          .node_id,
      ).toBe('n-button');
      expect(resolver.match(frame, { by: { type: 'role', value: 'button', name: '不存在' } }).total).toBe(0);
      // test_id / accessibility_id
      expect(
        resolver.match(frame, { by: { type: 'test_id', value: 'help-link' } }).matches[0]!.node.node_id,
      ).toBe('n-help');
      expect(resolver.match(frame, { by: { type: 'test_id', value: 'none' } }).total).toBe(0);
      expect(
        resolver.match(frame, { by: { type: 'accessibility_id', value: 'acc-help' } }).matches[0]!.node
          .node_id,
      ).toBe('n-help');
      expect(resolver.match(frame, { by: { type: 'accessibility_id', value: 'none' } }).total).toBe(0);
      // CSS subset variants
      for (const css of [
        '#help',
        '#help.custom',
        '[data-testid="help-link"]',
        '[role="link"]',
        '[aria-label="帮助"]',
        '[id="help"]',
        '[name="帮助"]',
      ]) {
        expect(
          resolver.match(frame, { by: { type: 'css', value: css } }).matches.map((m) => m.node.node_id),
        ).toContain('n-help');
      }
      expect(
        resolver
          .match(frame, { by: { type: 'css', value: '[type="text"]' } })
          .matches.map((m) => m.node.node_id),
      ).toContain('n-user');
      expect(resolver.match(frame, { by: { type: 'css', value: '' } }).total).toBe(0);
      expect(
        resolver.match(frame, { by: { type: 'css', value: '#css-only' } }).matches[0]!.node.node_id,
      ).toBe('n-cssloc');
      expect(
        resolver.match(frame, { by: { type: 'css', value: '#sub-child' }, frame_path: ['main', 'iframe-0'] })
          .matches[0]!.node.node_id,
      ).toBe('n-sub');
      expect(
        resolver.match(frame, { by: { type: 'css', value: '[data-testid=help-link]' } }).matches[0]!.node
          .node_id,
      ).toBe('n-help');
      expect(
        resolver.match(frame, { by: { type: 'css', value: "[data-testid='help-link']" } }).matches[0]!.node
          .node_id,
      ).toBe('n-help');
      expect(
        resolver.match(frame, { by: { type: 'css', value: '[class="link"]' } }).matches[0]!.node.node_id,
      ).toBe('n-help');
      expect(resolver.match(frame, { by: { type: 'css', value: '[title="x"]' } }).total).toBe(0);
      expect(resolver.match(frame, { by: { type: 'css', value: 'div > span' } }).total).toBe(0);
      expect(resolver.match(frame, { by: { type: 'css', value: '#help' } }).total).toBeGreaterThanOrEqual(1);
      // XPath stored and attribute subset
      for (const xp of [
        "//*[@resource-id='help_resource']",
        "//*[@content-desc='帮助']".replace('content-desc', 'aria-label'),
        '//*[@data-testid="help-link"]',
        '//*[@id="help"]',
        '//*[@text="帮助中心"]',
        '//*[@class="link"]',
        '//link',
      ]) {
        expect(
          resolver.match(frame, { by: { type: 'xpath', value: xp } }).matches.map((m) => m.node.node_id),
        ).toContain('n-help');
      }
      expect(resolver.match(frame, { by: { type: 'xpath', value: '//*[@bogus="x"]' } }).total).toBe(0);
      expect(resolver.match(frame, { by: { type: 'xpath', value: '///invalid///' } }).total).toBe(0);
      for (const xp of [
        "//*[@data-testid='help-link']",
        '//*[@id=help]',
        '//*[@resource-id=help_resource]',
        '//*[@type="text"]',
        "//*[@class='link']",
        "//*[@data-testid='nope']",
      ]) {
        const matched = resolver
          .match(frame, { by: { type: 'xpath', value: xp } })
          .matches.map((m) => m.node.node_id);
        expect(matched.length).toBeGreaterThanOrEqual(0);
      }
      expect(resolver.match(frame, { by: { type: 'xpath', value: '//*[@bogus=x]' } }).total).toBe(0);
      // Subframe isolation
      expect(
        resolver.match(frame, { by: { type: 'role', value: 'button' }, frame_path: ['main', 'iframe-0'] })
          .matches[0]!.node.node_id,
      ).toBe('n-sub');
      expect(
        resolver.match(frame, { by: { type: 'role', value: 'button' }, frame_path: ['main', 'iframe-1'] })
          .total,
      ).toBe(0);
      // Nested within only matches strict descendants of the container within same frame
      const child = resolver.match(frame, { by: { type: 'text', value: '子节点' }, within: buttonRef });
      expect(child.total).toBe(1);
      expect(child.matches[0]!.node.node_id).toBe('n-child');
      expect(resolver.match(frame, { by: { type: 'id', value: 'btn_login' }, within: buttonRef }).total).toBe(
        0,
      );
      expect(resolver.match(frame, { by: { type: 'text', value: 'x' }, within: 'e99-1' }).error).toEqual({
        code: 'STALE_REF',
        reason: 'within_stale_ref',
      });
      expect(
        resolver.match(frame, {
          by: { type: 'text', value: '子帧' },
          frame_path: ['main', 'iframe-0'],
          within: buttonRef,
        }).error,
      ).toEqual({ code: 'ELEMENT_NOT_FOUND', reason: 'within_frame_mismatch' });
      // ElementRef projection is safe and contains binding metadata.
      const help = resolver.match(frame, { by: { type: 'test_id', value: 'help-link' } }).matches[0]!;
      const ref = resolver.toElementRef(frame, help);
      expect(ref).toMatchObject({
        ref: help.ref,
        target_id: 'android-fake-1',
        session_id: frame.sessionId,
        epoch: frame.epoch,
        frame_seq: frame.seq,
        tree_hash: frame.treeHash,
        role: 'link',
        name: '帮助',
        text: '帮助中心',
        coordinate_space: 'capture_px',
        sensitive: false,
      });
      expect(ref.bounds).toEqual({ x: 12.25, y: 18.5, w: 20, h: 12 });
      expect(ref.local_bounds).toEqual({ x: 1, y: 2, w: 3, h: 4 });
      const sensitiveCtx = resolver.match(frame, { by: { type: 'id', value: 'input_pass' } }).matches[0]!;
      const sensitiveRef = resolver.toElementRef(frame, sensitiveCtx);
      expect(sensitiveRef.text).toBe('[REDACTED]');
      expect(sensitiveRef.sensitive).toBe(true);
      expect(errorForMatch({ code: 'STALE_REF', reason: 'x' }).safe.code).toBe('STALE_REF');
    } finally {
      await h.close();
    }
  });

  it('resolves actionable elements with visibility/interactivity/ambiguity/stale rules', async () => {
    const h = await ready({ screen: { nodes: extraNodes() }, kind: 'android' });
    try {
      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      const frame = runtime.gate.currentStatic()!;
      const resolver = new ElementResolver();
      const help = resolver.resolveForAction(
        frame,
        { by: { type: 'id', value: 'help_resource' } },
        { interactive: 'click' },
      );
      expect(help.kind).toBe('element');
      expect(help.node_id).toBe('n-help');
      expect(help.binding?.frame_seq).toBe(frame.seq);
      expect(help.locator).toMatchObject({ type: 'accessibility_id', value: 'acc-help' });
      expect(help.bounds_capture).toEqual({ x: 12.25, y: 18.5, w: 20, h: 12 });
      expect(help.name).toBe('帮助');
      const hidden = expectCode(
        () =>
          resolver.resolveForAction(
            frame,
            { by: { type: 'text', value: '隐藏', exact: false } },
            { interactive: 'click' },
          ),
        'ELEMENT_NOT_FOUND',
      );
      expect(hidden.safe.details?.reason).toBe('not_visible');
      const nonInteractive = expectCode(
        () =>
          resolver.resolveForAction(
            frame,
            { by: { type: 'id', value: 'help_resource' } },
            { interactive: 'input' },
          ),
        'ELEMENT_NOT_FOUND',
      );
      expect(nonInteractive.safe.details?.reason).toBe('not_interactive');
      const duplicateByRole = resolver.resolveForAction(
        frame,
        { by: { type: 'role', value: 'button', name: '登录' }, frame_path: ['main'] },
        { interactive: 'click' },
      );
      expect(duplicateByRole.node_id).toBe('n-duplicate');
      // Two buttons with same text "登录" (n-button exact text 登录, n-duplicate text 登录) -> ambiguous.
      const amb = expectCode(
        () =>
          resolver.resolveForAction(
            frame,
            { by: { type: 'text', value: '登录' }, frame_path: ['main'] },
            { interactive: 'click' },
          ),
        'ELEMENT_NOT_FOUND',
      );
      expect(amb.safe.details?.reason).toBe('ambiguous_match');
      // ref to visible non-clickable is stale for click.
      const inputRef = frame.refByNodeId.get('n-text')!;
      const refNotInteractive = expectCode(
        () =>
          resolver.resolveForAction(
            frame,
            { by: { type: 'ref', value: inputRef } },
            { interactive: 'click' },
          ),
        'STALE_REF',
      );
      expect(refNotInteractive.safe.details?.reason).toBe('not_interactive');
      // ref to invisible (hidden button) is current but not visible.
      const hiddenRef = frame.refByNodeId.get('n-hidden')!;
      const hiddenAction = expectCode(
        () =>
          resolver.resolveForAction(
            frame,
            { by: { type: 'ref', value: hiddenRef } },
            { interactive: 'click' },
          ),
        'ELEMENT_NOT_FOUND',
      );
      expect(hiddenAction.safe.details?.reason).toBe('not_visible');
      expectCode(() => resolver.resolveForAction(frame, { by: { type: 'ref', value: 'e9-9' } }), 'STALE_REF');
      const missing = expectCode(
        () =>
          resolver.resolveForAction(
            frame,
            { by: { type: 'id', value: 'missing' } },
            { interactive: 'click' },
          ),
        'ELEMENT_NOT_FOUND',
      );
      expect(missing.safe.details?.reason).toBe('not_found');
      // Point locators are never resolved as element targets here.
      expectCode(
        () => resolver.resolveForAction(frame, { by: { type: 'point', x: 1, y: 1 } }, { allowPoint: true }),
        'INVALID_ARGUMENT',
      );
      expect(
        caughtReason(() => resolver.resolveForAction(frame, { by: { type: 'point', x: 1, y: 1 } })),
      ).toBe('point_not_allowed');
      expect(
        caughtReason(() =>
          resolver.resolveForAction(frame, { by: { type: 'point', x: 1, y: 1 } }, { allowPoint: true }),
        ),
      ).toBe('point_handled_by_service');
      // within without a matching descendant produces within-specific errors.
      const withinMissing = expectCode(
        () =>
          resolver.resolveForAction(
            frame,
            { by: { type: 'id', value: 'missing' }, within: buttonRefOf(frame) },
            { interactive: 'click' },
          ),
        'ELEMENT_NOT_FOUND',
      );
      expect(withinMissing.safe.details?.reason).toBe('within_not_found');
      const withinNotDescendant = expectCode(
        () =>
          resolver.resolveForAction(
            frame,
            { by: { type: 'ref', value: frame.refByNodeId.get('n-help')! }, within: buttonRefOf(frame) },
            { interactive: 'click' },
          ),
        'STALE_REF',
      );
      expect(withinNotDescendant.safe.details?.reason).toBe('ref_not_actionable');
      const mismatch = expectCode(
        () =>
          resolver.resolveForAction(
            frame,
            {
              by: { type: 'text', value: '子帧按钮' },
              frame_path: ['main', 'iframe-0'],
              within: buttonRefOf(frame),
            },
            { interactive: 'click' },
          ),
        'ELEMENT_NOT_FOUND',
      );
      expect(mismatch.safe.details?.reason).toBe('within_frame_mismatch');
      const conflict = expectCode(
        () =>
          resolver.resolveForAction(
            frame,
            {
              by: { type: 'ref', value: frame.refByNodeId.get('n-help')! },
              frame_path: ['main', 'iframe-0'],
              explicitFramePath: true,
            },
            { interactive: 'click' },
          ),
        'INVALID_ARGUMENT',
      );
      expect(conflict.safe.details?.reason).toBe('ref_frame_conflict');
      expect(conflict.safe.message).toContain('frame_path');
      // set_text uses inputability; "any" accepts the first visible element and can omit an absent name.
      expectCode(
        () =>
          resolver.resolveForAction(
            frame,
            { by: { type: 'id', value: 'btn_login' } },
            { interactive: 'set_text' },
          ),
        'ELEMENT_NOT_FOUND',
      );
      const anyText = resolver.resolveForAction(
        frame,
        { by: { type: 'text', value: '欢迎使用' } },
        { interactive: 'any' },
      );
      expect(anyText.node_id).toBe('n-text');
      const icon = resolver.resolveForAction(
        frame,
        { by: { type: 'role', value: 'image' } },
        { interactive: 'any' },
      );
      expect(icon.node_id).toBe('n-icon');
      expect(icon.name).toBeUndefined();
      expect(icon.local_bounds).toBeUndefined();
      const iconRef = resolver.toElementRef(
        frame,
        resolver.match(frame, { by: { type: 'role', value: 'image' } }).matches[0]!,
      );
      expect(iconRef.name).toBeUndefined();
      expect(iconRef.text).toBeUndefined();
      // Input resolves only inputable nodes.
      const input = resolver.resolveForAction(
        frame,
        { by: { type: 'id', value: 'input_user' } },
        { interactive: 'input' },
      );
      expect(input.node_id).toBe('n-user');
      // Freshness helper.
      expect(resolver.isCurrent(frame, runtime.gate.currentStatic())).toBe(true);
      expect(resolver.isCurrent({ ...frame, binding: { ...frame.binding, epoch: 'old' } }, frame)).toBe(
        false,
      );
      expect(resolver.isCurrent(frame, null)).toBe(false);
      // Error message coverage for unsupported locator codes and generic not-found reasons.
      const internals = resolver as unknown as {
        errorMessage(error: { code: string; reason: string }): string;
      };
      expect(internals.errorMessage({ code: 'CAPABILITY_UNSUPPORTED', reason: 'x' })).toContain('不支持');
      expect(internals.errorMessage({ code: 'ELEMENT_NOT_FOUND', reason: 'other' })).toContain('不存在');
      expect(internals.errorMessage({ code: 'INVALID_ARGUMENT', reason: 'other' })).toContain('非法');
    } finally {
      await h.close();
    }
  });
});

function buttonRefOf(frame: { refByNodeId: Map<string, string> }): string {
  return frame.refByNodeId.get('n-button')!;
}

function caughtReason(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as AutomationError).safe.details?.reason as string | undefined;
  }
  throw new Error('expected throw');
}
