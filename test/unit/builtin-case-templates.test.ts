import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_WEB_TEMPLATES,
  WEB_PLAYGROUND_DEFAULT_BASE_URL,
  buildBuiltinWebTemplateDsl,
  normalizePlaygroundBaseUrl,
} from '../../src/core/builtin-case-templates.js';
import { validateCaseDefinition } from '../../src/core/case-dsl.js';

const EXAMPLE_FILES: Record<string, string> = {
  'web-form': 'web-form-validation.dsl.json',
  'web-search': 'web-search-catalog.dsl.json',
  'web-navigation': 'web-navigation-iframe.dsl.json',
};

describe('built-in browser case templates', () => {
  it('have unique ids and declared step counts matching real steps', () => {
    expect(new Set(BUILTIN_WEB_TEMPLATES.map((item) => item.id)).size).toBe(BUILTIN_WEB_TEMPLATES.length);
    for (const template of BUILTIN_WEB_TEMPLATES) {
      const dsl = buildBuiltinWebTemplateDsl(template.id, { target: 'web-target-1' });
      const normalized = validateCaseDefinition(dsl);
      expect(normalized.steps).toHaveLength(template.step_count);
      expect(normalized.name).toBe(template.name);
      expect(normalized.target).toBe('web-target-1');
      expect(normalized.evidence).toEqual({
        screenshots: 'each_step',
        structures: 'on_failure',
        metrics: true,
      });
      // 所有步骤必须是受控 DSL 能力，不允许脚本/循环或隐藏动作。
      expect(normalized.steps.every((step) => step.action !== 'launch')).toBe(true);
      expect(normalized.steps.map((step) => step.action)).toEqual(
        expect.arrayContaining(['navigate', 'wait_stable', 'assert']),
      );
    }
  });

  it('use the local playground origin by default and honor an explicit base URL', () => {
    expect(normalizePlaygroundBaseUrl()).toBe(WEB_PLAYGROUND_DEFAULT_BASE_URL);
    expect(normalizePlaygroundBaseUrl('http://127.0.0.1:51234///')).toBe('http://127.0.0.1:51234');
    const custom = buildBuiltinWebTemplateDsl('web-form', {
      target: { kind: 'web', transport: 'playwright' },
      baseUrl: 'http://127.0.0.1:51234/',
      name: 'Custom localized name',
    });
    const normalized = validateCaseDefinition(custom);
    expect(normalized.name).toBe('Custom localized name');
    expect(normalized.target).toEqual({ kind: 'web', transport: 'playwright' });
    expect(normalized.steps[0]).toMatchObject({
      action: 'navigate',
      url: 'http://127.0.0.1:51234/form',
    });
    const serialized = JSON.stringify(custom);
    expect(serialized).not.toContain('43179');
  });

  it('keeps examples/cases web-*.dsl.json byte-for-byte consistent with the shared builders', () => {
    for (const template of BUILTIN_WEB_TEMPLATES) {
      const file = path.resolve('examples', 'cases', EXAMPLE_FILES[template.id]!);
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      const built = buildBuiltinWebTemplateDsl(template.id, {
        target: { kind: 'web', transport: 'playwright' },
      });
      expect(raw).toEqual(built);
      const normalized = validateCaseDefinition(raw);
      expect(normalized.target).toMatchObject({ kind: 'web', transport: 'playwright' });
      expect(normalized.steps).toHaveLength(template.step_count);
    }
  });

  it('only asserts stable labels/counters, never raw typed values that are redacted', () => {
    for (const template of BUILTIN_WEB_TEMPLATES) {
      const normalized = validateCaseDefinition(buildBuiltinWebTemplateDsl(template.id, { target: 'web-1' }));
      for (const step of normalized.steps) {
        if (step.action !== 'assert' || step.assertions === undefined) continue;
        for (const assertion of step.assertions) {
          if (assertion.expected === undefined) continue;
          // 输入秘密集合中的值会被 Redactor 替换为 [REDACTED]，用例断言必须保持确定性。
          expect(assertion.expected).not.toContain('Ada');
          expect(assertion.expected).not.toContain('final note');
          expect(assertion.expected).not.toContain('Beta');
        }
      }
    }
  });
});
