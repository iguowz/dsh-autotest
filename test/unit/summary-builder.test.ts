import { describe, expect, it } from 'vitest';
import { MAX_TREE_NODES_OUT } from '../../src/contracts/constants.js';
import type { SafeTree, SafeTreeNode } from '../../src/contracts/types.js';
import { SummaryBuilder } from '../../src/core/summary-builder.js';

function node(overrides: Partial<SafeTreeNode> = {}): SafeTreeNode {
  return {
    role: 'button',
    bounds_rounded: { x: 1.4, y: 2.6, w: 10.2, h: 5.5 },
    visible: true,
    enabled: true,
    clickable: true,
    inputable: false,
    sensitive: false,
    checked: false,
    selected: false,
    ...overrides,
  } as SafeTreeNode;
}

function tree(nodes: SafeTreeNode[], facts: Partial<SafeTree['facts']> = {}): SafeTree {
  return {
    schema_version: 1,
    backend: 'uiautomator',
    structure_schema_version: '1',
    nodes,
    frames: [],
    facts: { device_pixel_ratio: 1, ...facts },
    tree_hash: 'sha256:test',
    redaction: { applied: true, policy_version: 'test', text_masks: 0, image_masks: 0 },
  } as SafeTree;
}

describe('SummaryBuilder deterministic safe summaries', () => {
  it('handles null/empty trees and includes optional facts in stable order', () => {
    const builder = new SummaryBuilder();
    expect(builder.treeSummary(null)).toEqual({ text: '界面变化中，仅可观察，无可用元素', truncated: false });
    expect(builder.treeSummary(undefined)).toEqual({
      text: '界面变化中，仅可观察，无可用元素',
      truncated: false,
    });
    expect(builder.treeSummary(tree([]))).toEqual({ text: '', truncated: false });
    const facts = builder.treeSummary(
      tree([], { foreground_app: 'com.example.app', url_safe: 'https://example.com/a', orientation: 90 }),
    );
    expect(facts.text).toBe('facts: app=com.example.app url=https://example.com/a orientation=90');
    const noOrientation = builder.treeSummary(tree([], { orientation: undefined as never }));
    expect(noOrientation.text).toBe('');
    const urlOnly = builder.treeSummary(tree([], { url_safe: 'https://example.com' }));
    expect(urlOnly.text).toBe('facts: url=https://example.com');
  });

  it('renders node flags, rounded bounds, names/text variants, and long-name truncation', () => {
    const builder = new SummaryBuilder();
    const nodes = [
      node({ role: 'button', name: '登录按钮', text_masked: '登录' }),
      node({ role: 'text', text_masked: '欢迎使用' }),
      node({ role: 'text', name: '标题' }),
      node({ role: 'image' }),
      node({
        role: 'textbox',
        name: '密码',
        text_masked: '[REDACTED]',
        visible: false,
        enabled: false,
        sensitive: true,
      }),
      node({ role: 'button', name: 'n'.repeat(120) }),
      node({ role: 'text', name: '同名', text_masked: '同名' }),
    ];
    const result = builder.treeSummary(tree(nodes));
    expect(result.truncated).toBe(false);
    const lines = result.text.split('\n');
    expect(lines[0]).toContain('button "登录按钮" @1,3 10x6');
    expect(lines[1]).toContain('text "欢迎使用" @1,3 10x6');
    expect(lines[2]).toContain('text "标题" @1,3 10x6');
    expect(lines[3]).toContain('image @1,3 10x6');
    expect(lines[4]).toContain('(hidden,disabled,sensitive)');
    expect(lines[4]).toContain('textbox "密码" @1,3 10x6 (hidden,disabled,sensitive)');
    expect(lines[4]).not.toContain('[REDACTED]');
    expect(lines[5]).toContain('…');
    expect(lines[5]!.length).toBeLessThan(140);
    expect(lines[6]).not.toContain('"同名" "同名"');
    const withText = node({ text_masked: '仅文本' });
    delete withText.name;
    const mixed = builder.treeSummary(tree([withText]));
    expect(mixed.text).toContain('button "仅文本" @1,3 10x6');
    const unnamedNode = node();
    delete unnamedNode.name;
    delete unnamedNode.text_masked;
    const unnamed = builder.treeSummary(tree([unnamedNode]));
    expect(unnamed.text).toBe('1. button @1,3 10x6');
  });

  it('marks truncation for char budgets, MAX_TREE_NODES_OUT overflow and clamps extreme budgets', () => {
    const builder = new SummaryBuilder();
    const nodes = [
      node({ role: 'button', name: 'A'.repeat(60) }),
      node({ role: 'button', name: 'B'.repeat(60) }),
      node({ role: 'button', name: 'C'.repeat(60) }),
    ];
    const limited = builder.treeSummary(tree(nodes), 80);
    expect(limited.truncated).toBe(true);
    expect(limited.text).toContain('…已截断（共 3 节点，输出 0 节点）');
    const tiny = builder.treeSummary(tree(nodes), -100);
    expect(tiny.truncated).toBe(true);
    expect(tiny.text.endsWith('…已截断（共 3 节点，输出 0 节点）')).toBe(true);
    const hugeBudget = builder.treeSummary(tree(nodes), 1_000_000);
    expect(hugeBudget.truncated).toBe(false);
    expect(hugeBudget.text.split('\n')).toHaveLength(3);
    // Suffix path where some nodes fit before the character budget breaks.
    const partial = builder.treeSummary(
      tree(Array.from({ length: 20 }, (_, i) => node({ role: 'text', text_masked: `第${i}项` }))),
      220,
    );
    expect(partial.truncated).toBe(true);
    expect(partial.text).toMatch(/…已截断（共 20 节点，输出 \d+ 节点）/);
    const overflow = Array.from({ length: MAX_TREE_NODES_OUT + 1 }, (_, i) =>
      node({ role: 'text', text_masked: `n${i}` }),
    );
    const capped = builder.treeSummary(tree(overflow), 1_000_000);
    expect(capped.truncated).toBe(true);
    expect(capped.text).toContain(`共 ${MAX_TREE_NODES_OUT + 1} 节点`);
  });

  it('summarizes frames and dynamic state safely', () => {
    const builder = new SummaryBuilder();
    const frame = { safeTree: tree([node({ role: 'button', name: '确定' })]) } as never;
    const staticSummary = builder.frameTreeSummary(frame, 200);
    expect(staticSummary.text).toContain('确定');
    expect(builder.stateTreeSummary(frame, null).text).toContain('确定');
    expect(builder.stateTreeSummary(null, null)).toEqual({
      text: '界面变化中，仅可观察，无可用元素',
      truncated: false,
    });
    expect(builder.stateTreeSummary(null, { safeTree: undefined } as never)).toEqual({
      text: '界面变化中，仅可观察，无可用元素',
      truncated: false,
    });
    const dynamic = builder.stateTreeSummary(null, {
      safeTree: tree([node({ role: 'text', text_masked: '变化中' })]),
    } as never);
    expect(dynamic.text).toContain('变化中');
    expect(dynamic.truncated).toBe(false);
  });

  it('honors the state summary character budget for long static and dynamic trees', () => {
    const builder = new SummaryBuilder();
    const many = Array.from({ length: 80 }, (_, index) =>
      node({ role: 'text', text_masked: `第${index}项：${'界面文本'.repeat(8)}` }),
    );
    const frame = { safeTree: tree(many) } as never;
    const limited = builder.stateTreeSummary(frame, null, 300);
    expect(limited.truncated).toBe(true);
    expect(limited.text.length).toBeLessThanOrEqual(300);
    expect(limited.text).toContain('…已截断');
    const dynamic = builder.stateTreeSummary(null, { safeTree: tree(many) } as never, 300);
    expect(dynamic.truncated).toBe(true);
    expect(dynamic.text.length).toBeLessThanOrEqual(300);
    // Without an explicit state budget the helper retains its documented default.
    expect(builder.stateTreeSummary(frame, null).text.length).toBeGreaterThan(300);
  });
});
