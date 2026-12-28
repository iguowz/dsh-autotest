import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('AutoTest 客户端样式命名空间', () => {
  const source = readFileSync(path.resolve('src', 'client', 'index.tsx'), 'utf8');
  const start = source.indexOf('const AUTOTEST_CSS = `');
  const end = source.indexOf('`;', start);
  const css = start >= 0 && end > start ? source.slice(start, end) : '';

  it('不与其他插件共享通用 at- 前缀，避免全局样式相互覆盖', () => {
    // DSH 中 @suifei/dsh-ai-team 也向全局注入 .at-* 样式（例如
    // .at-right{position:fixed}），AutoTest 必须保持独立命名空间。
    expect(source).not.toMatch(/\bat-/);
    expect(css).toContain('.autotest-root');
    expect(css).toContain('.autotest-right');
  });

  it('所有样式规则都限定在 autotest 命名空间内', () => {
    expect(css.length).toBeGreaterThan(0);
    const selectorLines = css
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.includes('{') && !line.startsWith('@') && line !== '}');
    expect(selectorLines.length).toBeGreaterThan(0);
    for (const line of selectorLines) expect(line).toContain('.autotest-');
  });
});
