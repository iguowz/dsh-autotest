/**
 * 预览元素摘要的展示优先级。
 *
 * 真实设备（尤其 Android 桌面）的无障碍树常包含大量 0 宽/0 高或不可见的
 * 布局占位节点。它们仍需保留在安全树中供结构查看，但不能挤占有固定预算的
 * 元素列表，更不能排在真实可操作控件之前误导用户。因此先按“是否有可见
 * 正面积”分层，再沿用可交互/带标签的既有顺序；同层保持文档顺序。
 */
export interface PreviewElementPriorityInput {
  visible: boolean;
  hasArea: boolean;
  clickable: boolean;
  inputable: boolean;
  labeled: boolean;
  sensitive: boolean;
}

export function previewElementPriority(input: PreviewElementPriorityInput): number {
  const interactive = input.clickable || input.inputable;
  let base: number;
  if (interactive && input.labeled) {
    base = 0;
  } else if (input.labeled) {
    base = 1;
  } else if (interactive) {
    base = 2;
  } else if (input.sensitive) {
    base = 3;
  } else {
    base = 4;
  }
  return (input.visible && input.hasArea ? 0 : 10) + base;
}
