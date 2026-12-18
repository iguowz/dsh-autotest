import { sha256Hex } from './canonical.js';
import type { ElementLocator, FramePath } from '../contracts/types.js';
import type { RawNode } from '../contracts/raw.js';

interface InputTarget {
  frame_path: FramePath;
  node_id?: string;
  locator?: ElementLocator;
}

/**
 * Session-scoped, in-memory registry of text the operator has typed. Values
 * never leave this object through logs, ledgers, evidence, or model inputs; only
 * the Redactor and ActionExecutor receive them for masking and dispatch.
 */
export class InputValueRegistry {
  private readonly values = new Map<string, Set<string>>();
  private readonly targets = new Map<string, InputTarget[]>();

  register(
    session_id: string,
    value: string,
    target?: { frame_path?: FramePath; node_id?: string; locator?: ElementLocator },
  ): void {
    if (value.length === 0) return;
    let set = this.values.get(session_id);
    if (!set) {
      set = new Set<string>();
      this.values.set(session_id, set);
    }
    set.add(value);
    if (target) {
      const list = this.targets.get(session_id) ?? [];
      const frame_path = target.frame_path ?? ['main'];
      const existing = list.findIndex(
        (item) =>
          item.frame_path.join('\u0000') === frame_path.join('\u0000') &&
          item.node_id === target.node_id &&
          JSON.stringify(item.locator ?? null) === JSON.stringify(target.locator ?? null),
      );
      const record: InputTarget = { frame_path };
      if (target.node_id !== undefined) record.node_id = target.node_id;
      if (target.locator !== undefined) record.locator = target.locator;
      if (existing === -1) list.push(record);
      else list[existing] = record;
      this.targets.set(session_id, list);
    }
  }

  valuesFor(session_id: string): string[] {
    return [...(this.values.get(session_id) ?? [])];
  }

  count(session_id: string): number {
    return this.values.get(session_id)?.size ?? 0;
  }

  /** Stable non-reversible marker for fingerprint hints; raw text is never returned. */
  digestFor(session_id: string, value: string): string {
    return sha256Hex(`${session_id}\u0000${value}`);
  }

  isTargetSensitive(session_id: string, node: Pick<RawNode, 'node_id' | 'frame_path' | 'locator'>): boolean {
    const list = this.targets.get(session_id);
    if (!list) return false;
    const pathKey = node.frame_path.join('\u0000');
    for (const target of list) {
      if (target.frame_path.join('\u0000') !== pathKey) continue;
      if (target.locator !== undefined) {
        // 录入目标同时带稳定 locator 时只按 locator 识别：node_id 是每次采集的
        // 顺序编号，导航/重渲染后会被其他元素复用，继续用旧 node_id 判定会把
        // 无关文案误标为敏感并让断言报 sensitive_value_redacted。
        if (
          node.locator !== undefined &&
          target.locator.type === node.locator.type &&
          'value' in target.locator &&
          'value' in node.locator &&
          target.locator.value === node.locator.value
        ) {
          return true;
        }
        continue;
      }
      if (target.node_id !== undefined && target.node_id === node.node_id) return true;
    }
    return false;
  }

  /** Remove all values and target markers at epoch retirement / session close. */
  clear(session_id: string): void {
    this.values.delete(session_id);
    this.targets.delete(session_id);
  }

  clearAll(): void {
    this.values.clear();
    this.targets.clear();
  }
}
