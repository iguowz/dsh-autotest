import { describe, expect, it } from 'vitest';
import type { SafeTree, SafeTreeNode } from '../../src/contracts/types.js';
import {
  LOCAL_AI_SAFE_TREE_MAX_BYTES,
  LOCAL_AI_SAFE_TREE_MAX_NODES,
  trimSafeTreeForModel,
} from '../../src/optional/local-ai/service.js';

function safeNode(index: number, textLength = 20): SafeTreeNode {
  return {
    role: 'text',
    name: `node-${index}`,
    text_masked: `节点${index} ${'x'.repeat(textLength)}`,
    bounds_rounded: { x: index % 50, y: index % 80, w: 10, h: 5 },
    visible: true,
    enabled: true,
    clickable: false,
    inputable: false,
    sensitive: false,
  } as SafeTreeNode;
}

function safeTree(nodes: SafeTreeNode[]): SafeTree {
  return {
    schema_version: 1,
    backend: 'uiautomator',
    structure_schema_version: '1',
    nodes,
    frames: [],
    facts: { orientation: 0, device_pixel_ratio: 1 },
    tree_hash: 'sha256:trim-test',
    redaction: { applied: true, policy_version: 'trim-v1', text_masks: 0, image_masks: 0 },
  } as SafeTree;
}

describe('LocalAI deterministic model-input budget', () => {
  it('returns small unchanged trees by identity and preserves empty trees', () => {
    const small = safeTree([safeNode(0), safeNode(1)]);
    expect(trimSafeTreeForModel(small)).toBe(small);
    const empty = safeTree([]);
    expect(trimSafeTreeForModel(empty)).toBe(empty);
    expect(trimSafeTreeForModel(empty, [0, 5])).toBe(empty);
  });

  it('keeps preferred candidate nodes, bounds node count/JSON bytes and marks truncation', () => {
    const originalNodes = Array.from({ length: 1_200 }, (_, index) => safeNode(index));
    const tree = safeTree(originalNodes);
    const preferred = [1_100, 900, 500, 42];
    const trimmed = trimSafeTreeForModel(tree, preferred);
    expect(trimmed.nodes.length).toBe(LOCAL_AI_SAFE_TREE_MAX_NODES);
    expect(trimmed.truncated).toBe(true);
    expect(trimmed.tree_hash).toBe(tree.tree_hash);
    expect(trimmed.redaction).toBe(tree.redaction);
    const names = trimmed.nodes.map((node) => node.name);
    for (const index of preferred) expect(names).toContain(`node-${index}`);
    // Deterministic order is ascending original index; original tree is untouched.
    expect(names.slice(0, 4)).toEqual(['node-0', 'node-1', 'node-2', 'node-3']);
    expect(trimmed.nodes.map((node) => node.name).filter((name) => name === 'node-42')).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(trimmed), 'utf8')).toBeLessThanOrEqual(
      LOCAL_AI_SAFE_TREE_MAX_BYTES,
    );
    expect(tree.nodes).toHaveLength(1_200);
    expect(tree.truncated).toBeUndefined();
    // Invalid/duplicate preferred indices are ignored deterministically.
    const again = trimSafeTreeForModel(tree, [42, 42, -1, 99999, 1.5, 500, 900, 1_100]);
    expect(again.nodes.map((node) => node.name)).toEqual(trimmed.nodes.map((node) => node.name));
  });

  it('enforces a byte cap by dropping last non-preferred nodes while keeping preferred ones', () => {
    const nodes = Array.from({ length: 40 }, (_, index) => safeNode(index, 2_600));
    const tree = safeTree(nodes);
    const preferred = [1, 2, 3];
    const trimmed = trimSafeTreeForModel(tree, preferred, 40, 24_000);
    expect(trimmed.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(trimmed), 'utf8')).toBeLessThanOrEqual(24_000);
    const names = trimmed.nodes.map((node) => node.name);
    expect(names).toEqual(expect.arrayContaining(['node-1', 'node-2', 'node-3']));
    expect(names.length).toBeLessThan(40);
    // If even one oversized node cannot fit the byte cap, the model sees an empty truncated view.
    const huge = safeTree([safeNode(0, 30_000), safeNode(1, 30_000)]);
    const empty = trimSafeTreeForModel(huge, [], 10, 10_000);
    expect(empty.nodes).toEqual([]);
    expect(empty.truncated).toBe(true);
  });

  it('handles zero node budget and single-node limits explicitly', () => {
    const tree = safeTree([safeNode(0), safeNode(1)]);
    const zero = trimSafeTreeForModel(tree, [0], 0, LOCAL_AI_SAFE_TREE_MAX_BYTES);
    expect(zero.nodes).toEqual([]);
    expect(zero.truncated).toBe(true);
    const one = trimSafeTreeForModel(tree, [1], 1);
    expect(one.nodes.map((node) => node.name)).toEqual(['node-1']);
    expect(one.truncated).toBe(true);
  });
});
