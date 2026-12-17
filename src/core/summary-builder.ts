import { MAX_TREE_NODES_OUT, SUMMARY_DEFAULT_CHARS, SUMMARY_HARD_CHARS } from '../contracts/constants.js';
import type { SafeTree, SafeTreeNode } from '../contracts/types.js';
import { truncateText } from './canonical.js';
import type { StaticFrameRecord } from './element-resolver.js';

function nodeLine(node: SafeTreeNode, index: number, includeRef?: string): string {
  const flags: string[] = [];
  if (!node.visible) flags.push('hidden');
  if (!node.enabled) flags.push('disabled');
  if (node.sensitive) flags.push('sensitive');
  const label = node.name ?? node.text_masked ?? '';
  const text = node.text_masked && node.text_masked !== node.name ? ` "${node.text_masked}"` : '';
  const name = node.name ? ` "${truncateText(node.name, 96).value}"` : '';
  const bounds = `@${Math.round(node.bounds_rounded.x)},${Math.round(node.bounds_rounded.y)} ${Math.round(node.bounds_rounded.w)}x${Math.round(node.bounds_rounded.h)}`;
  const ref = includeRef ? ` [${includeRef}]` : '';
  return `${index + 1}.${ref} ${node.role}${name}${label && label !== node.name ? text : ''} ${bounds}${flags.length ? ` (${flags.join(',')})` : ''}`;
}

/**
 * Deterministic summaries built only from SafeTree/SafeFrameView fields. No
 * raw text, input values, or executable refs are accepted as inputs.
 */
export class SummaryBuilder {
  treeSummary(
    tree: SafeTree | null | undefined,
    maxChars = SUMMARY_DEFAULT_CHARS,
  ): { text: string; truncated: boolean } {
    const limit = Math.max(1, Math.min(maxChars, SUMMARY_HARD_CHARS));
    if (!tree) return { text: '界面变化中，仅可观察，无可用元素', truncated: false };
    const parts: string[] = [];
    const facts: string[] = [];
    if (tree.facts.foreground_app) facts.push(`app=${tree.facts.foreground_app}`);
    if (tree.facts.url_safe) facts.push(`url=${tree.facts.url_safe}`);
    if (tree.facts.orientation !== undefined) facts.push(`orientation=${tree.facts.orientation}`);
    if (facts.length > 0) parts.push(`facts: ${facts.join(' ')}`);
    let truncated = false;
    let count = 0;
    const nodes = tree.nodes.slice(0, MAX_TREE_NODES_OUT);
    if (tree.nodes.length > MAX_TREE_NODES_OUT) truncated = true;
    for (let index = 0; index < nodes.length; index += 1) {
      const line = nodeLine(nodes[index]!, index);
      const candidate = [...parts, line].join('\n');
      if (candidate.length > limit) {
        truncated = true;
        break;
      }
      parts.push(line);
      count += 1;
    }
    let text = parts.join('\n');
    if (text.length > limit) {
      text = truncateText(text, limit).value;
      truncated = true;
    }
    if (truncated) {
      const suffix = `\n…已截断（共 ${tree.nodes.length} 节点，输出 ${count} 节点）`;
      text = truncateText(text, Math.max(0, limit - suffix.length)).value + suffix;
    }
    return { text, truncated };
  }

  frameTreeSummary(
    frame: StaticFrameRecord,
    maxChars = SUMMARY_DEFAULT_CHARS,
  ): { text: string; truncated: boolean } {
    return this.treeSummary(frame.safeTree, maxChars);
  }

  /** Safe, bounded summary for a state(static/dynamic) response. */
  stateTreeSummary(
    frame: StaticFrameRecord | null,
    latest: import('./frame-gate.js').DynamicObservation | null,
    maxChars = SUMMARY_DEFAULT_CHARS,
  ): { text: string; truncated: boolean } {
    if (frame) return this.frameTreeSummary(frame, maxChars);
    if (!latest || !latest.safeTree) {
      return { text: '界面变化中，仅可观察，无可用元素', truncated: false };
    }
    return this.treeSummary(latest.safeTree, maxChars);
  }
}
