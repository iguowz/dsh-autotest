import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('dsh-autotest project skill', () => {
  const text = readFileSync(path.resolve('skills', 'dsh-autotest', 'SKILL.md'), 'utf8');

  it('declares discoverable metadata and production-ready operating guidance', () => {
    expect(text.startsWith('---\nname: dsh-autotest\n')).toBe(true);
    expect(text).toMatch(/description: .{20,}/);
    expect(text).not.toMatch(/TODO|TBD|占位|placeholder|待实现/i);
  });

  it('covers low-token discovery, responsibility boundaries, recovery and exit paths', () => {
    for (const term of [
      'auto_targets',
      'auto_attach',
      'auto_find_element',
      'compact',
      'memory_keys',
      'auto_memory',
      'element_memory_stale',
      'auto_lease',
      'auto_act',
      'ACTION_UNCERTAIN',
      'auto_case',
      'auto_evidence',
      'release',
      'detach',
      '必须',
    ]) {
      expect(text, `skill missing ${term}`).toContain(term);
    }
    expect(text).toContain('白名单为空时视为无限制，黑名单仍优先');
    expect(text).not.toContain('白名单与黑名单均为空时视为无限制');
    expect(text).toContain('工作台浏览器远程调试');
    expect(text).toContain('allowed_origins');
  });
});
