import { describe, expect, it } from 'vitest';
import type { SafeTreeNode } from '../../src/contracts/types.js';
import type { RawNode } from '../../src/contracts/raw.js';
import {
  compactElementRef,
  compactElementSummary,
  compactSelectorFor,
  projectSafeTree,
  searchFrameElements,
  selectStateElementIndices,
} from '../../src/core/element-lookup.js';
import type { StaticFrameRecord } from '../../src/core/element-resolver.js';
import type { SnapshotNode } from '../../src/contracts/raw.js';

function rawNode(index: number, overrides: Partial<RawNode> = {}): RawNode {
  return {
    node_id: `n${index}`,
    frame_path: ['main'],
    role: 'text',
    bounds: { x: 10, y: 10 + index * 30, w: 100, h: 24 },
    enabled: true,
    visible: true,
    clickable: false,
    inputable: false,
    sensitive: false,
    ...overrides,
  };
}

function safeNode(index: number, overrides: Partial<SafeTreeNode> = {}): SafeTreeNode {
  return {
    frame_path: ['main'],
    role: 'text',
    bounds_rounded: { x: 10, y: 10 + index * 30, w: 100, h: 24 },
    enabled: true,
    visible: true,
    clickable: false,
    inputable: false,
    sensitive: false,
    ...overrides,
  };
}

function frameOf(raws: RawNode[], safes: SafeTreeNode[]): StaticFrameRecord {
  const nodes = raws as SnapshotNode[];
  const refByNodeId = new Map(raws.map((node, index) => [node.node_id, `e7-${index + 1}`]));
  const nodeIdByRef = new Map([...refByNodeId].map(([nodeId, ref]) => [ref, nodeId]));
  return {
    nodes,
    safeTree: {
      schema_version: 1,
      backend: 'dom-aria',
      structure_schema_version: '1',
      nodes: safes,
      frames: [],
      facts: {},
      tree_hash: 'sha256:test',
      redaction: { applied: true, policy_version: 'test', text_masks: 0, image_masks: 0 },
    },
    refByNodeId,
    nodeIdByRef,
    indexByRef: new Map(raws.map((_, index) => [`e7-${index + 1}`, index])),
  } as unknown as StaticFrameRecord;
}

describe('compact element projection', () => {
  it('chooses short safe selectors in stable priority order', () => {
    expect(
      compactSelectorFor({
        test_id: 'search-box',
        resource_id: 'app:id/search',
        accessibility_id: '搜索按钮',
        name: '搜索',
      }),
    ).toEqual({ type: 'test_id', value: 'search-box' });
    expect(compactSelectorFor({ resource_id: 'app:id/search' })).toEqual({
      type: 'id',
      value: 'app:id/search',
    });
    expect(compactSelectorFor({ accessibility_id: '登录，按钮', name: '登录' })).toEqual({
      type: 'accessibility_id',
      value: '登录，按钮',
    });
    expect(compactSelectorFor({ name: '[REDACTED]', resource_id: '[REDACTED]' })).toBeNull();
    expect(compactSelectorFor({ name: '  登录  ' })).toEqual({
      type: 'text',
      value: '登录',
      exact: true,
    });
    expect(compactSelectorFor({ name: 'x'.repeat(300) })).toBeNull();
  });

  it('omits xpath/css, duplicate text and false interaction flags from compact elements', () => {
    const compact = compactElementRef({
      schema_version: 1,
      ref: 'e7-2',
      target_id: 'web-1',
      session_id: 's',
      epoch: 'e',
      frame_seq: 7,
      tree_hash: 'sha256:t',
      frame_path: ['main'],
      backend: 'dom-aria',
      locator: { type: 'xpath', value: '/html/body/div[1]/button[1]' },
      role: 'button',
      name: '搜索',
      text: '搜索',
      resource_id: 'app:id/search',
      xpath: '/html/body/div[1]/button[1]',
      css_path: 'body > div > button',
      bounds: { x: 1, y: 2, w: 30, h: 40 },
      coordinate_space: 'capture_px',
      enabled: true,
      visible: true,
      clickable: true,
      inputable: false,
      sensitive: false,
    });
    expect(compact).toEqual({
      ref: 'e7-2',
      role: 'button',
      name: '搜索',
      bounds: { x: 1, y: 2, w: 30, h: 40 },
      clickable: true,
      selector: { type: 'id', value: 'app:id/search' },
    });
    const summary = compactElementSummary({
      ref: 'e7-3',
      role: 'textbox',
      name: '密码',
      text: 'hunter2-secret',
      bounds: { x: 1, y: 2, w: 30, h: 40 },
      enabled: false,
      visible: true,
      inputable: true,
      clickable: true,
      sensitive: true,
      resource_id: 'app:id/pass',
      accessibility_id: '密码输入',
      test_id: 'pass',
      dom_id: 'pass-dom',
      xpath: '/x',
      css_path: 'body > input',
    });
    expect(summary).toEqual({
      ref: 'e7-3',
      role: 'textbox',
      name: '密码',
      text: 'hunter2-secret',
      bounds: { x: 1, y: 2, w: 30, h: 40 },
      enabled: false,
      clickable: true,
      inputable: true,
      sensitive: true,
      selector: { type: 'test_id', value: 'pass' },
    });
  });
});

describe('filtered compact safe tree', () => {
  const raws = [
    rawNode(0, { role: 'framelayout', bounds: { x: 0, y: 0, w: 200, h: 200 } }),
    rawNode(1, { role: 'button', bounds: { x: 10, y: 20, w: 80, h: 30 }, clickable: true }),
    rawNode(2, { role: 'textbox', bounds: { x: 10, y: 60, w: 80, h: 30 }, inputable: true, clickable: true }),
    rawNode(3, { role: 'text', bounds: { x: 10, y: 100, w: 80, h: 20 } }),
    rawNode(4, { role: 'button', bounds: { x: 0, y: 0, w: 0, h: 0 }, clickable: true }),
    rawNode(5, { role: 'button', visible: false, clickable: true }),
  ];
  const safes = [
    safeNode(0, { role: 'framelayout', bounds_rounded: { x: 0, y: 0, w: 200, h: 200 } }),
    safeNode(1, {
      role: 'button',
      name: '搜索',
      resource_id: 'app:id/search',
      clickable: true,
      bounds_rounded: { x: 10, y: 20, w: 80, h: 30 },
      xpath: '/hierarchy/node[1]/node[1]',
      depth: 1,
      parent_index: 0,
    }),
    safeNode(2, {
      role: 'textbox',
      name: '关键词',
      clickable: true,
      inputable: true,
      bounds_rounded: { x: 10, y: 60, w: 80, h: 30 },
      depth: 1,
      parent_index: 0,
      xpath: '/hierarchy/node[1]/node[2]',
    }),
    safeNode(3, {
      role: 'text',
      text_masked: '搜索结果',
      bounds_rounded: { x: 10, y: 100, w: 80, h: 20 },
      depth: 1,
      parent_index: 0,
    }),
    safeNode(4, {
      role: 'button',
      name: '零面积',
      clickable: true,
      bounds_rounded: { x: 0, y: 0, w: 0, h: 0 },
      depth: 1,
      parent_index: 0,
    }),
    safeNode(5, {
      role: 'button',
      name: '隐藏按钮',
      clickable: true,
      visible: false,
      depth: 1,
      parent_index: 0,
    }),
  ];
  const frame = frameOf(raws, safes);
  const tree = (filter: 'all' | 'visible' | 'actionable' | 'editable', compact = true) =>
    projectSafeTree(frame.safeTree, {
      filter,
      maxNodes: 20,
      compact,
      nodes: frame.nodes,
      refByNodeId: frame.refByNodeId,
    });

  it('filters hidden/zero-area nodes and reindexes surviving hierarchy', () => {
    const visible = tree('visible');
    expect(visible.total_nodes).toBe(6);
    expect(visible.matched_nodes).toBe(4);
    expect(visible.nodes.map((node) => (node as Record<string, unknown>).role)).toEqual([
      'framelayout',
      'button',
      'textbox',
      'text',
    ]);
    const actionable = tree('actionable');
    expect(actionable.matched_nodes).toBe(2);
    expect(actionable.nodes.map((node) => (node as Record<string, unknown>).role)).toEqual([
      'button',
      'textbox',
    ]);
    // 父节点被过滤后成为根，不再悬挂到已删除的 parent_index。
    expect(actionable.nodes[0]).toMatchObject({
      depth: 0,
      ref: 'e7-2',
      selector: { type: 'id', value: 'app:id/search' },
    });
    expect(actionable.nodes[0]).not.toHaveProperty('parent_index');
    expect(actionable.nodes[0]).not.toHaveProperty('xpath');
    expect(actionable.nodes[0]).not.toHaveProperty('css_path');
    expect(tree('editable').nodes).toHaveLength(1);
    expect(tree('editable').nodes[0]).toMatchObject({ role: 'textbox', inputable: true });
    const capped = projectSafeTree(frame.safeTree, {
      filter: 'visible',
      maxNodes: 2,
      compact: true,
      nodes: frame.nodes,
      refByNodeId: frame.refByNodeId,
    });
    expect(capped).toMatchObject({ matched_nodes: 4, omitted_nodes: 2, truncated: true, filter: 'visible' });
    // 非 compact 过滤保留原安全树字段，但隐藏/零面积节点仍被移除并重置父链。
    const fullVisible = tree('visible', false);
    expect(fullVisible.nodes).toHaveLength(4);
    expect(fullVisible.nodes[1]).toHaveProperty('xpath');
    expect((fullVisible.nodes[0] as SafeTreeNode).parent_index).toBeUndefined();
  });

  it('ranks usable labeled/interactive controls before decorative wrappers in compact state summaries', () => {
    expect(selectStateElementIndices(frame, 2)).toEqual([1, 2]);
    expect(selectStateElementIndices(frame, 6)).toEqual([1, 2, 3, 0, 4, 5]);
  });
});

describe('deterministic compact element search', () => {
  const raws = [
    rawNode(0, { role: 'framelayout', bounds: { x: 0, y: 0, w: 200, h: 200 } }),
    rawNode(1, {
      role: 'button',
      bounds: { x: 10, y: 20, w: 80, h: 30 },
      clickable: true,
    }),
    rawNode(2, { role: 'button', name: '登录', bounds: { x: 10, y: 60, w: 80, h: 30 }, clickable: true }),
    rawNode(3, { role: 'text', bounds: { x: 10, y: 100, w: 80, h: 20 } }),
    rawNode(4, { role: 'button', name: '隐藏搜索', visible: false, clickable: true }),
    rawNode(5, { role: 'button', name: '零面积搜索', clickable: true, bounds: { x: 0, y: 0, w: 0, h: 0 } }),
  ];
  const safes = [
    safeNode(0, { role: 'framelayout', bounds_rounded: { x: 0, y: 0, w: 200, h: 200 } }),
    safeNode(1, {
      role: 'button',
      name: '搜索栏，按钮',
      accessibility_id: '搜索栏，按钮',
      resource_id: 'app:id/search',
      clickable: true,
      bounds_rounded: { x: 10, y: 20, w: 80, h: 30 },
    }),
    safeNode(2, {
      role: 'button',
      name: '登录',
      text_masked: '登录',
      clickable: true,
      bounds_rounded: { x: 10, y: 60, w: 80, h: 30 },
    }),
    safeNode(3, {
      role: 'text',
      text_masked: 'Python 入门教程',
      bounds_rounded: { x: 10, y: 100, w: 80, h: 20 },
    }),
    safeNode(4, { role: 'button', name: '隐藏搜索', visible: false, clickable: true }),
    safeNode(5, {
      role: 'button',
      name: '零面积搜索',
      clickable: true,
      bounds_rounded: { x: 0, y: 0, w: 0, h: 0 },
    }),
  ];
  const frame = frameOf(raws, safes);

  it('matches exact, fuzzy Chinese and actionable candidates while excluding hidden nodes', () => {
    const login = searchFrameElements(frame, { query: '登录按钮', actionable_only: true });
    expect(login.hits[0]?.summary.name).toBe('登录');
    expect(login.hits[0]?.why).toContain('name:exact');
    expect(login.hits.map((hit) => hit.summary.name)).not.toContain('隐藏搜索');
    // “顶部搜索按钮”先去掉口语修饰，再用“搜索按钮”与“搜索栏，按钮”的二元组重叠命中。
    const fuzzy = searchFrameElements(frame, { query: '顶部的搜索按钮', actionable_only: true });
    expect(fuzzy.hits).toHaveLength(1);
    expect(fuzzy.hits[0]?.summary).toMatchObject({
      ref: 'e7-2',
      role: 'button',
      name: '搜索栏，按钮',
      clickable: true,
    });
    expect(fuzzy.hits[0]?.why.some((reason) => reason.startsWith('name:'))).toBe(true);
    // 非可交互文字标题仍可被查找，但 actionable_only 会排除它。
    const all = searchFrameElements(frame, { query: 'Python' });
    expect(all.hits.map((hit) => hit.summary.text)).toContain('Python 入门教程');
    expect(all.hits[0]?.summary).not.toHaveProperty('xpath');
    expect(all.hits[0]?.summary).not.toHaveProperty('locator');
    expect(searchFrameElements(frame, { query: 'Python', actionable_only: true }).total).toBe(0);
    expect(searchFrameElements(frame, { role: 'button' }).total).toBe(2);
    // 默认隐藏零面积与不可见节点；显式 include_hidden 才允许检索它们。
    expect(searchFrameElements(frame, { query: '搜索', include_hidden: false }).total).toBe(1);
    expect(searchFrameElements(frame, { query: '搜索', include_hidden: true }).total).toBe(3);
  });

  it('returns bounded safe candidates with match reasons and excludes redacted/raw secrets', () => {
    const hits = searchFrameElements(frame, { query: '登录' }).hits;
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((hit) => typeof hit.score === 'number' && hit.score > 0)).toBe(true);
    expect(hits.every((hit) => hit.why.length > 0)).toBe(true);
    const compact = hits.map((hit) => compactElementSummary(hit.summary));
    const serialized = JSON.stringify(compact);
    expect(serialized).not.toContain('xpath');
    expect(serialized).not.toContain('locator');
    expect(compact[0]).toMatchObject({
      role: 'button',
      selector: { type: 'text', value: '登录', exact: true },
    });
  });
});
