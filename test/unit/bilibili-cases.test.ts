import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateCaseDefinition } from '../../src/core/case-dsl.js';

describe('Bilibili real-device example cases', () => {
  const files = [
    'bilibili-home-smoke.dsl.json',
    'bilibili-search-mainflow.dsl.json',
    'bilibili-logged-out-boundary.dsl.json',
  ] as const;

  it('are valid DSL v1 definitions targeting the Bilibili Android package', () => {
    for (const file of files) {
      const raw = JSON.parse(readFileSync(path.resolve('examples', 'cases', file), 'utf8')) as Record<
        string,
        unknown
      >;
      const normalized = validateCaseDefinition(raw);
      expect(normalized.name).toContain('哔哩哔哩');
      expect(normalized.target).toMatchObject({
        kind: 'android',
        transport: 'uiautodev',
        package: 'tv.danmaku.bili',
      });
      expect(normalized.steps.length).toBeGreaterThanOrEqual(6);
      expect(normalized.evidence).toMatchObject({ screenshots: 'each_step', metrics: true });
      // 示例用例只读/低风险：登录边界场景不包含 input/set_text/权限点击等凭据写入步骤。
      if (file === 'bilibili-logged-out-boundary.dsl.json') {
        expect(normalized.steps.map((step) => step.action)).not.toEqual(expect.arrayContaining(['input']));
        expect(normalized.steps.map((step) => step.action)).not.toEqual(expect.arrayContaining(['set_text']));
      }
    }
  });
});
