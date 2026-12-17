import { describe, expect, it } from 'vitest';
import {
  buildTreeRows,
  elementCopyFields,
  findElementIndexForNode,
  findTreeNodeIndexForElement,
  nodeCopyFields,
  previewStaleReasonKey,
  visibleTreeRows,
  type InspectorElementLike,
  type InspectorNodeLike,
} from '../../src/client/inspector-model.js';

const nodes: InspectorNodeLike[] = [
  { role: 'window', name: '根', bounds_rounded: { x: 0, y: 0, w: 100, h: 100 } },
  { role: 'container', name: '列表', bounds_rounded: { x: 0, y: 0, w: 100, h: 80 }, parent_index: 0 },
  { role: 'button', name: '登录', bounds_rounded: { x: 8, y: 8, w: 40, h: 20 }, parent_index: 1 },
  { role: 'text', name: '提示', bounds_rounded: { x: 8, y: 40, w: 40, h: 12 }, parent_index: 1 },
  { role: 'button', name: '注册', bounds_rounded: { x: 50, y: 8, w: 40, h: 20 }, parent_index: 0 },
];

describe('inspector-model tree projection', () => {
  it('restores parent/child depth and child counts from safe parent_index', () => {
    const rows = buildTreeRows(nodes);
    expect(rows.map((row) => [row.index, row.parentIndex, row.depth, row.childCount])).toEqual([
      [0, null, 0, 2],
      [1, 0, 1, 2],
      [2, 1, 2, 0],
      [3, 1, 2, 0],
      [4, 0, 1, 0],
    ]);
    expect(rows.every((row) => row.matched && row.hasChildren === row.childCount > 0)).toBe(true);
  });

  it('keeps the ancestor path when a deep child matches and ignores malformed parent links', () => {
    const rows = buildTreeRows(nodes, (node) => node.name === '登录');
    expect(rows.map((row) => row.index)).toEqual([0, 1, 2]);
    expect(rows.map((row) => row.matched)).toEqual([false, false, true]);
    expect(rows.map((row) => row.depth)).toEqual([0, 1, 2]);

    const malformed: InspectorNodeLike[] = [
      { role: 'a', parent_index: 0 },
      { role: 'b', parent_index: 1 },
      { role: 'c', parent_index: 99 },
      { role: 'd', parent_index: -4 },
    ];
    expect(buildTreeRows(malformed).map((row) => [row.parentIndex, row.depth])).toEqual([
      [null, 0],
      [null, 0],
      [null, 0],
      [null, 0],
    ]);
  });

  it('hides descendants of collapsed nodes while keeping the toggle row visible', () => {
    const rows = buildTreeRows(nodes);
    expect(visibleTreeRows(rows, new Set([1])).map((row) => row.index)).toEqual([0, 1, 4]);
    expect(visibleTreeRows(rows, new Set([0])).map((row) => row.index)).toEqual([0]);
    expect(visibleTreeRows(rows, new Set()).map((row) => row.index)).toEqual([0, 1, 2, 3, 4]);
  });
});

describe('preview stale reason copy', () => {
  it('maps known backend enums to stable translation keys', () => {
    expect(previewStaleReasonKey('awaiting_static')).toBe('auto.detail.staleReason.awaiting_static');
    expect(previewStaleReasonKey('structure_changed')).toBe('auto.detail.staleReason.structure_changed');
    expect(previewStaleReasonKey('frame_superseded')).toBe('auto.detail.staleReason.frame_superseded');
    expect(previewStaleReasonKey('session_idle')).toBe('auto.detail.staleReason.session_idle');
  });

  it('returns null for unknown or prototype keys so the UI can show the real value', () => {
    expect(previewStaleReasonKey('future_reason')).toBeNull();
    expect(previewStaleReasonKey('__proto__')).toBeNull();
    expect(previewStaleReasonKey('constructor')).toBeNull();
    expect(previewStaleReasonKey('')).toBeNull();
  });
});

describe('inspector-model locator copy fields', () => {
  it('offers text, IDs, XPath, CSS path and bounds independently and hides redacted values', () => {
    const fields = nodeCopyFields({
      role: 'button',
      name: '登录',
      text_masked: '登录按钮',
      resource_id: 'btn_login',
      accessibility_id: '登录按钮',
      dom_id: '[REDACTED]',
      test_id: 'login',
      xpath: '/node[1]/node[2]',
      css_path: 'body > button:nth-of-type(1)',
      bounds_rounded: { x: 8, y: 8, w: 40, h: 20 },
    });
    expect(fields).toEqual([
      { field: 'role', value: 'button' },
      { field: 'name', value: '登录' },
      { field: 'text', value: '登录按钮' },
      { field: 'resource_id', value: 'btn_login' },
      { field: 'accessibility_id', value: '登录按钮' },
      { field: 'test_id', value: 'login' },
      { field: 'xpath', value: '/node[1]/node[2]' },
      { field: 'css_path', value: 'body > button:nth-of-type(1)' },
      { field: 'bounds', value: '8,8 40×20' },
    ]);
    const element = elementCopyFields({
      ref: 'e2-2',
      role: 'button',
      name: '登录',
      text: '登录',
      dom_id: 'login-btn',
      xpath: '/html/body/button[1]',
      bounds: { x: 8, y: 8, w: 40, h: 20 },
    });
    expect(element.map((field) => field.field)).toEqual([
      'role',
      'name',
      'text',
      'dom_id',
      'xpath',
      'bounds',
      'ref',
    ]);
  });

  it('does not offer placeholders, empty values or missing locator metadata as copyable text', () => {
    expect(nodeCopyFields({ role: 'text', name: '—', text_masked: '[REDACTED]' })).toEqual([
      { field: 'role', value: 'text' },
    ]);
    expect(elementCopyFields({ role: '', name: ' ' })).toEqual([]);
  });
});

describe('inspector-model selection synchronization', () => {
  const elements: InspectorElementLike[] = [
    { ref: 'e1', role: 'button', name: '登录', bounds: { x: 8, y: 8, w: 40, h: 20 } },
    { ref: 'e2', role: 'button', name: '注册', bounds: { x: 50, y: 8, w: 40, h: 20 } },
  ];

  it('matches tree node to the element with same geometry and prefers role/label/id score', () => {
    expect(findElementIndexForNode(elements, nodes[2])).toBe(0);
    expect(findElementIndexForNode(elements, nodes[4])).toBe(1);
    expect(findElementIndexForNode(elements, nodes[3])).toBe(-1);
    expect(findElementIndexForNode(elements, undefined)).toBe(-1);
  });

  it('matches element back to the most specific tree node so preview selection stays visible', () => {
    expect(findTreeNodeIndexForElement(nodes, elements[0])).toBe(2);
    expect(findTreeNodeIndexForElement(nodes, elements[1])).toBe(4);
    expect(findTreeNodeIndexForElement([], elements[0])).toBe(-1);

    const sameBounds: InspectorNodeLike[] = [
      { role: 'container', name: '外框', bounds_rounded: { x: 0, y: 0, w: 100, h: 100 } },
      { role: 'button', name: '登录', bounds_rounded: { x: 0, y: 0, w: 100, h: 100 }, parent_index: 0 },
    ];
    expect(
      findTreeNodeIndexForElement(sameBounds, {
        ref: 'e9',
        role: 'button',
        name: '登录',
        bounds: { x: 0, y: 0, w: 100, h: 100 },
      }),
    ).toBe(1);
  });
});
