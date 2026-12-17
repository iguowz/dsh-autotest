import { describe, expect, it } from 'vitest';
import { previewElementPriority } from '../../src/core/element-preview.js';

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
