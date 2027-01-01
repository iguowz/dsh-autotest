import { describe, expect, it } from 'vitest';
import {
  dedupePreviewElements,
  inferActionableLabels,
  previewElementPriority,
} from '../../src/core/element-preview.js';

const base = {
  visible: true,
  hasArea: true,
  clickable: false,
  inputable: false,
  labeled: false,
  sensitive: false,
};

describe('preview element priority', () => {
  it('orders visible positive-area controls by interactivity and labels', () => {
    const values = [
      previewElementPriority({ ...base, clickable: true, labeled: true }),
      previewElementPriority({ ...base, labeled: true }),
      previewElementPriority({ ...base, clickable: true }),
      previewElementPriority({ ...base, sensitive: true }),
      previewElementPriority(base),
    ];
    expect(values).toEqual([0, 1, 2, 3, 4]);
  });

  it('demotes invisible or zero-area nodes below every drawable element', () => {
    const bestDrawable = previewElementPriority({ ...base, clickable: true, labeled: true });
    const invisibleInteractive = previewElementPriority({
      ...base,
      visible: false,
      clickable: true,
      inputable: true,
      labeled: true,
    });
    const zeroAreaLabeled = previewElementPriority({ ...base, hasArea: false, labeled: true });
    expect(invisibleInteractive).toBeGreaterThan(bestDrawable);
    expect(zeroAreaLabeled).toBeGreaterThan(bestDrawable);
    // 同属不可绘制时仍保留可交互/带标签的内部优先级，便于稳定排序。
    expect(zeroAreaLabeled).toBeLessThan(previewElementPriority({ ...base, visible: false, hasArea: false }));
  });
});

describe('preview element dedupe', () => {
  const bounds = { x: 10, y: 20, w: 100, h: 40 };

  it('keeps the labeled element among identical bounds', () => {
    const picked = dedupePreviewElements([
      { bounds, role: 'button', clickable: true },
      { bounds, role: 'button', name: '登录', clickable: true },
    ]);
    expect(picked).toHaveLength(1);
    expect(picked[0]?.name).toBe('登录');
  });

  it('prefers the deeper, more specific element when none is labeled', () => {
    const picked = dedupePreviewElements([
      { bounds, role: 'viewgroup', depth: 1, clickable: true },
      { bounds, role: 'button', depth: 3, clickable: true, resource_id: 'btn_ok' },
      { bounds, role: 'button', depth: 2, clickable: true },
    ]);
    expect(picked).toHaveLength(1);
    expect(picked[0]).toMatchObject({ role: 'button', depth: 3, resource_id: 'btn_ok' });
  });

  it('keeps different bounds, unpositioned elements, and original group order', () => {
    const items = [
      { bounds: { x: 0, y: 0, w: 10, h: 10 }, name: 'A' },
      { name: 'no-bounds' },
      { bounds: { x: 0, y: 0, w: 10, h: 10 }, name: 'B' },
      { bounds: { x: 0, y: 10, w: 10, h: 10 }, name: 'C' },
    ];
    const picked = dedupePreviewElements(items);
    expect(picked.map((item) => item.name)).toEqual(['B', 'no-bounds', 'C']);
  });

  it('rounds bounds to two decimals before grouping', () => {
    const picked = dedupePreviewElements([
      { bounds: { x: 1.001, y: 2, w: 3, h: 4 }, name: 'first' },
      { bounds: { x: 1.004, y: 2, w: 3, h: 4 }, name: 'second' },
    ]);
    expect(picked).toHaveLength(1);
  });

  it('prefers a labeled element with same bounds, and prefers interactive when both are labeled', () => {
    const textFirst = dedupePreviewElements([
      { bounds, role: 'button', clickable: true },
      { bounds, role: 'text', name: '分享' },
    ]);
    expect(textFirst).toHaveLength(1);
    expect(textFirst[0]).toMatchObject({ role: 'text', name: '分享' });
    const bothLabeled = dedupePreviewElements([
      { bounds, role: 'text', name: '分享' },
      { bounds, role: 'button', name: '分享', clickable: true },
    ]);
    expect(bothLabeled).toHaveLength(1);
    expect(bothLabeled[0]).toMatchObject({ role: 'button', clickable: true });
  });
});

describe('actionable label inference', () => {
  it('fills an unlabeled clickable container from descendant texts in document order', () => {
    const nodes = [
      { clickable: true, inputable: false },
      { parent_index: 0, name: '热评：' },
      { parent_index: 0, text: '糖宝太可爱了' },
      { parent_index: 0, name: '展开' },
    ];
    const labels = inferActionableLabels(nodes);
    expect(labels.get(0)).toBe('热评： 糖宝太可爱了 展开');
  });

  it('does not overwrite own labels and ignores non-actionable containers', () => {
    const nodes = [
      { clickable: true, name: '清屏' },
      { parent_index: 0, text: '子文本' },
      { parent_index: 0, clickable: false, inputable: false },
      { parent_index: 2, text: '容器文本' },
    ];
    const labels = inferActionableLabels(nodes);
    expect(labels.has(0)).toBe(false);
    expect(labels.has(2)).toBe(false);
  });

  it('dedupes repeated descendant texts and truncates very long labels', () => {
    const longText = '很长的文本'.repeat(40);
    const nodes = [
      { clickable: true },
      { parent_index: 0, text: '分享' },
      { parent_index: 0, text: '分享' },
      { parent_index: 0, text: longText },
    ];
    const label = inferActionableLabels(nodes).get(0);
    expect(label).toBeDefined();
    expect(label).toContain('分享');
    expect(label!.length).toBeLessThanOrEqual(80);
    expect(label!.endsWith('…')).toBe(true);
  });
});
