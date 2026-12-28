import { describe, expect, it } from 'vitest';
import { listAutomationTools } from '../../src/transports/dsh-tools/register.js';
import {
  AUTOMATION_MCP_INSTRUCTIONS,
  automationMcpInstructions,
  automationMcpToolDefinition,
  automationToolOutputSchema,
} from '../../src/transports/mcp/schema.js';

describe('MCP tool metadata projection', () => {
  const specs = listAutomationTools({ local_ai: true });

  it('covers every core and LocalAI tool with unique titles and safe annotations', () => {
    expect(specs).toHaveLength(21);
    const definitions = specs.map((spec) => automationMcpToolDefinition(spec, `auto_${spec.name}`));
    expect(new Set(definitions.map((definition) => definition.name)).size).toBe(21);
    expect(new Set(definitions.map((definition) => definition.title)).size).toBe(21);
    // 工具目录会在 MCP 会话中重复传输；压缩重复描述，给 AI 留出更多任务上下文预算。
    // 21 个工具（含显式授权服务 auto_authorize / auto_setup_dependency）的整体预算 ≤ 35k 字符，确保
    // 工具目录不被重复长描述挤占模型上下文。
    expect(JSON.stringify(definitions).length).toBeLessThanOrEqual(35_000);
    for (const definition of definitions) {
      expect(definition.description.length).toBeGreaterThan(20);
      expect(definition.inputSchema.type).toBe('object');
      expect(definition.outputSchema.type).toBe('object');
      expect(JSON.stringify(definition)).not.toContain('"type":"json"');
      expect(JSON.stringify(definition)).not.toContain('"required":true');
      for (const hint of Object.values(definition.annotations)) expect(typeof hint).toBe('boolean');
      // 只读工具不能同时声明破坏性；写工具必须明确允许或禁止破坏性提示。
      if (definition.annotations.readOnlyHint) expect(definition.annotations.destructiveHint).toBe(false);
    }
    expect(AUTOMATION_MCP_INSTRUCTIONS).toContain('auto_lease');
    expect(AUTOMATION_MCP_INSTRUCTIONS).toContain('SafeError');
    expect(AUTOMATION_MCP_INSTRUCTIONS).toContain('auto_find_element');
    expect(AUTOMATION_MCP_INSTRUCTIONS).toContain('auto_summarize');
    expect(AUTOMATION_MCP_INSTRUCTIONS).toContain('用例生成');
    expect(AUTOMATION_MCP_INSTRUCTIONS).toContain('白名单为空=无限制');
    expect(AUTOMATION_MCP_INSTRUCTIONS).not.toContain('且必须满足 allowed_origins');
    expect(
      definitions.find((definition) => definition.name === 'auto_find_element')?.annotations.readOnlyHint,
    ).toBe(true);
    const attachDescription = definitions.find(
      (definition) => definition.name === 'auto_attach',
    )?.description;
    expect(attachDescription).toContain('白名单为空视为无限制');
    expect(attachDescription).not.toContain('默认空白名单');
  });

  it('describes structured output fields and keeps read-only vs destructive actions distinct', () => {
    const byName = Object.fromEntries(
      specs.map((spec) => [spec.name, automationMcpToolDefinition(spec, `auto_${spec.name}`)]),
    );
    expect(byName.act?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    });
    expect(byName.case?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    });
    expect(byName.query?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(byName.metrics?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    expect(byName.summarize?.annotations.readOnlyHint).toBe(true);
    const targetsOutput = automationToolOutputSchema(specs.find((spec) => spec.name === 'targets')!);
    expect(targetsOutput).toMatchObject({
      type: 'object',
      properties: { targets: { type: 'array' }, total: { type: 'integer' } },
    });
    const actOutput = automationToolOutputSchema(specs.find((spec) => spec.name === 'act')!);
    expect(actOutput).toMatchObject({
      type: 'object',
      properties: { status: { type: 'string' }, idempotent_replay: { type: 'boolean' } },
    });
  });

  it('rewrites shared MCP instructions to the configured tool prefix', () => {
    expect(automationMcpInstructions()).toBe(AUTOMATION_MCP_INSTRUCTIONS);
    const custom = automationMcpInstructions('qa_');
    expect(custom).toContain('qa_targets');
    expect(custom).toContain('qa_lease');
    expect(custom).toContain('mcp__dsh_autotest__qa_state');
    expect(custom).not.toContain('auto_');
  });
});
