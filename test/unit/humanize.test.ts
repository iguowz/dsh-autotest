import { describe, expect, it } from 'vitest';
import {
  actionRandom,
  humanizeClickPoint,
  humanizeSeed,
  humanizeSwipeSegmentCount,
  humanizeSwipePath,
  planU2Swipe,
  u2SwipeSegmentSteps,
} from '../../src/core/humanize.js';

describe('humanized input helpers', () => {
  it('produces deterministic random sequences per seed', () => {
    const first = actionRandom('cmd-1|click');
    const second = actionRandom('cmd-1|click');
    const valuesFirst = Array.from({ length: 5 }, () => first());
    const valuesSecond = Array.from({ length: 5 }, () => second());
    expect(valuesSecond).toEqual(valuesFirst);
    expect(valuesFirst.every((value) => value >= 0 && value < 1)).toBe(true);
    expect(actionRandom('cmd-2|click')()).not.toBe(valuesFirst[0]);
  });

  it('picks click points inside element bounds with margin and jitter across commands', () => {
    const bounds = { x: 100, y: 200, w: 120, h: 60 };
    const screen = { width: 1080, height: 2280 };
    const points = new Set<string>();
    for (let index = 0; index < 20; index += 1) {
      const point = humanizeClickPoint(bounds, {
        seed: humanizeSeed(`cmd-${index}`, 'click', 'n1'),
        screen,
      });
      expect(Number.isInteger(point.x)).toBe(true);
      expect(Number.isInteger(point.y)).toBe(true);
      // 留有内边距：不会落在控件边缘像素上，也绝不越界。
      expect(point.x).toBeGreaterThan(bounds.x);
      expect(point.x).toBeLessThan(bounds.x + bounds.w - 1);
      expect(point.y).toBeGreaterThan(bounds.y);
      expect(point.y).toBeLessThan(bounds.y + bounds.h - 1);
      points.add(`${point.x},${point.y}`);
    }
    // 多次动作不会永远固定在同一个点（尤其不再是正中心）。
    expect(points.size).toBeGreaterThan(5);
  });

  it('handles tiny bounds and screen clamping without producing out-of-range points', () => {
    expect(humanizeClickPoint({ x: 10, y: 20, w: 1, h: 1 }, { seed: 'tiny' })).toEqual({
      x: 10,
      y: 20,
    });
    const tiny = humanizeClickPoint(
      { x: 0, y: 0, w: 3, h: 3 },
      { seed: 'tiny-3', screen: { width: 2, height: 2 } },
    );
    expect(tiny.x).toBeGreaterThanOrEqual(0);
    expect(tiny.x).toBeLessThanOrEqual(1);
    expect(tiny.y).toBeGreaterThanOrEqual(0);
    expect(tiny.y).toBeLessThanOrEqual(1);
    const atEdge = humanizeClickPoint(
      { x: -5, y: -5, w: 20, h: 20 },
      { seed: 'edge', screen: { width: 10, height: 10 } },
    );
    expect(atEdge.x).toBeGreaterThanOrEqual(0);
    expect(atEdge.x).toBeLessThan(10);
    expect(atEdge.y).toBeGreaterThanOrEqual(0);
    expect(atEdge.y).toBeLessThan(10);
  });

  it('generates a curved swipe path preserving endpoints and screen bounds', () => {
    const from = { x: 200, y: 1500 };
    const to = { x: 900, y: 600 };
    const screen = { width: 1080, height: 2280 };
    const path = humanizeSwipePath(from, to, {
      seed: humanizeSeed('cmd-swipe', 'swipe'),
      screen,
    });
    expect(path.length).toBeGreaterThanOrEqual(5);
    expect(path[0]).toEqual(from);
    expect(path[path.length - 1]).toEqual(to);
    // 中间点必须偏离直线（垂直距离明显 > 0），即不是直线滑动。
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const distance = Math.hypot(dx, dy);
    let maxDeviation = 0;
    for (const point of path.slice(1, -1)) {
      expect(point.x).toBeGreaterThanOrEqual(0);
      expect(point.x).toBeLessThan(screen.width);
      expect(point.y).toBeGreaterThanOrEqual(0);
      expect(point.y).toBeLessThan(screen.height);
      const deviation = Math.abs((point.x - from.x) * dy - (point.y - from.y) * dx) / distance;
      maxDeviation = Math.max(maxDeviation, deviation);
    }
    expect(maxDeviation).toBeGreaterThan(2);
    // 同一命令种子结果稳定，不同命令产生不同的轨迹。
    expect(humanizeSwipePath(from, to, { seed: humanizeSeed('cmd-swipe', 'swipe'), screen })).toEqual(path);
    const other = humanizeSwipePath(from, to, {
      seed: humanizeSeed('cmd-swipe-2', 'swipe'),
      screen,
    });
    expect(other).not.toEqual(path);
  });

  it('increases default swipe sampling density while keeping explicit segment overrides', () => {
    expect(humanizeSwipeSegmentCount({ x: 0, y: 0 }, { x: 720, y: 0 })).toBe(16);
    const dense = humanizeSwipePath({ x: 0, y: 0 }, { x: 720, y: 0 }, { seed: 'dense' });
    expect(dense).toHaveLength(17);
    const explicit = humanizeSwipePath({ x: 0, y: 0 }, { x: 720, y: 0 }, { seed: 'dense', segments: 6 });
    expect(explicit).toHaveLength(7);
    expect(explicit[0]).toEqual({ x: 0, y: 0 });
    expect(explicit[explicit.length - 1]).toEqual({ x: 720, y: 0 });
  });

  it('plans u2 segment steps close to the requested duration with more dispatched points', () => {
    const plan = planU2Swipe(300, 16);
    expect(plan.segments).toBeGreaterThanOrEqual(12);
    expect(plan.segmentSteps).toBe(2);
    expect(Math.abs(plan.estimated_ms - 300)).toBeLessThanOrEqual(60);
    // 短时长走设备快速路径（约 90ms），仍保留密集采样点。
    expect(planU2Swipe(100, 16)).toMatchObject({ segments: 16, segmentSteps: 1 });
    // 长时长按每步实际开销增加步数，不按旧 5ms 公式把点数乘法放大耗时。
    expect(planU2Swipe(1000, 23).segmentSteps).toBe(3);
    expect(planU2Swipe(1000, 23).estimated_ms).toBeGreaterThan(800);
    expect(planU2Swipe(1000, 23).estimated_ms).toBeLessThan(1200);
    // 固定点数的兼容入口仍返回有界步数。
    expect(u2SwipeSegmentSteps(300, 13)).toBeGreaterThanOrEqual(1);
    expect(u2SwipeSegmentSteps(50, 7)).toBeGreaterThanOrEqual(1);
  });

  it('keeps very short swipes as two points', () => {
    const path = humanizeSwipePath({ x: 10, y: 10 }, { x: 11, y: 11 }, { seed: 'short' });
    expect(path).toHaveLength(2);
  });
});
