import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startLocalMcpHttpServer } from '../../src/transports/mcp/http-server.js';
import { createTestHarness, waitUntil } from '../support/engine-harness.js';

describe('in-process MCP Streamable HTTP mount', () => {
  it('serves tools over loopback with bearer auth and reuses the Host Engine', async () => {
    const h = await createTestHarness();
    let server: Awaited<ReturnType<typeof startLocalMcpHttpServer>> | null = null;
    let client: Client | null = null;
    try {
      server = await startLocalMcpHttpServer({ engine: h.engine, config: h.config });
      expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      expect(server.headers.Authorization).toMatch(/^Bearer [A-Za-z0-9_-]{20,}$/);

      const unauthorized = await fetch(server.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(unauthorized.status).toBe(401);

      const transport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: server.headers },
      });
      client = new Client({ name: 'dsh-autotest-test', version: '1.0.0' });
      await client.connect(transport);
      expect(client.getServerVersion()).toMatchObject({
        name: 'dsh-autotest',
        title: 'DSH AutoTest',
      });
      const instructions = client.getInstructions() ?? '';
      expect(instructions).toContain('auto_targets');
      expect(instructions).toContain('auto_lease');
      expect(instructions).toContain('structuredContent');
      const listed = await client.listTools();
      const names = listed.tools.map((tool) => tool.name);
      expect(names).toContain('auto_targets');
      expect(names).toContain('auto_memory');
      expect(names).toContain('auto_authorize');
      expect(listed.tools).toHaveLength(19);
      const memory = listed.tools.find((tool) => tool.name === 'auto_memory');
      expect(memory?.inputSchema.type).toBe('object');
      // search 是跨渠道只读查询，不需要在线目标，因此 target_id 不再是全局必填。
      expect(memory?.inputSchema.required ?? []).not.toContain('target_id');
      const memoryProps = (memory?.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
      expect(memoryProps.action?.enum).toContain('search');
      expect(memoryProps).toHaveProperty('kind');
      expect(memoryProps).toHaveProperty('transport');
      expect(memoryProps).toHaveProperty('terminal');
      expect(memoryProps).toHaveProperty('query');
      // 工具目录必须带完整 MCP 元数据：标题、安全提示与结构化输出 schema；
      // 客户端据此选择审批策略、理解返回结构，而不是只能看到 name/description。
      for (const tool of listed.tools) {
        expect(typeof tool.title).toBe('string');
        expect((tool.title ?? '').length).toBeGreaterThan(1);
        expect(tool.annotations).toMatchObject({
          readOnlyHint: expect.any(Boolean),
          destructiveHint: expect.any(Boolean),
          idempotentHint: expect.any(Boolean),
          openWorldHint: expect.any(Boolean),
        });
        expect(tool.outputSchema).toMatchObject({
          type: 'object',
          properties: expect.any(Object),
        });
      }
      const toolJson = JSON.stringify(listed.tools);
      expect(toolJson).not.toContain('"type":"json"');
      expect(toolJson).not.toContain('"required":true');
      const stateTool = listed.tools.find((tool) => tool.name === 'auto_state');
      expect(stateTool?.title).toBe('读取界面状态');
      expect(stateTool?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
      });
      const actTool = listed.tools.find((tool) => tool.name === 'auto_act');
      expect(actTool?.title).toBe('执行受控动作');
      expect(actTool?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
      });
      const targetsTool = listed.tools.find((tool) => tool.name === 'auto_targets');
      expect(
        (targetsTool?.outputSchema as { properties?: Record<string, unknown> }).properties,
      ).toMatchObject({
        targets: expect.any(Object),
        total: expect.any(Object),
      });
      for (const [toolName, required] of [
        ['auto_lease', ['action', 'target_id']],
        ['auto_query', ['target_id', 'by']],
        ['auto_act', ['target_id', 'lease_id', 'cmd_id', 'action']],
        ['auto_case', ['case']],
      ] as const) {
        const tool = listed.tools.find((item) => item.name === toolName);
        expect(tool?.inputSchema.required).toEqual(expect.arrayContaining([...required]));
      }

      const result = await client.callTool({ name: 'auto_targets', arguments: {} });
      expect(result.isError).not.toBe(true);
      const content = result.content[0] as { type: string; text?: string };
      expect(content.type).toBe('text');
      const targets = JSON.parse(content.text ?? '{}') as { targets?: unknown[]; total?: number };
      expect(Array.isArray(targets.targets)).toBe(true);
      expect(targets.total).toBeGreaterThan(0);
      expect(result.structuredContent).toEqual(targets);

      // Domain validation failures must keep their structured SafeError instead
      // of collapsing into a generic INTERNAL_ERROR at the MCP boundary.
      const invalid = await client.callTool({
        name: 'auto_wait_stable',
        arguments: { target_id: 'android-fake-1', timeout_ms: 1 },
      });
      expect(invalid.isError).toBe(true);
      const invalidSafe = JSON.parse((invalid.content[0] as { text?: string }).text ?? '{}') as Record<
        string,
        unknown
      >;
      expect(invalidSafe).toMatchObject({
        code: 'INVALID_ARGUMENT',
        retryable: false,
        details: { pointer: '/timeout_ms' },
      });
      // Schema-level missing/wrong fields must also preserve structured SafeError
      // JSON instead of the SDK's plain-text "Input validation error" response.
      const missingRequired = await client.callTool({
        name: 'auto_wait_stable',
        arguments: {},
      });
      expect(missingRequired.isError).toBe(true);
      const missingSafe = JSON.parse(
        (missingRequired.content[0] as { text?: string }).text ?? '{}',
      ) as Record<string, unknown>;
      expect(missingSafe).toMatchObject({
        code: 'INVALID_ARGUMENT',
        retryable: false,
        details: { pointer: '/target_id' },
      });
      const wrongType = await client.callTool({
        name: 'auto_lease',
        arguments: { target_id: 'android-fake-1', action: 42 },
      });
      const wrongTypeSafe = JSON.parse((wrongType.content[0] as { text?: string }).text ?? '{}') as Record<
        string,
        unknown
      >;
      expect(wrongType.isError).toBe(true);
      expect(wrongTypeSafe).toMatchObject({ code: 'INVALID_ARGUMENT' });
    } finally {
      if (client !== null) await client.close().catch(() => undefined);
      if (server !== null) await server.close();
      await h.close();
    }
  });

  it('forwards MCP request cancellation to an in-flight tool and releases its holder', async () => {
    const h = await createTestHarness({
      config: { safety: { allowed_packages: ['com.example.app'] } },
    });
    let server: Awaited<ReturnType<typeof startLocalMcpHttpServer>> | null = null;
    let client: Client | null = null;
    try {
      server = await startLocalMcpHttpServer({ engine: h.engine, config: h.config });
      const transport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: server.headers },
      });
      client = new Client({ name: 'dsh-autotest-cancel-test', version: '1.0.0' });
      await client.connect(transport);
      const principal = 'mcp:dsh-autotest';
      await h.engine.sessions.attach(
        principal,
        { target_id: 'android-fake-1' },
        new AbortController().signal,
      );
      const runtime = h.engine.core.runtimes.get('android-fake-1')!;
      await waitUntil(() => runtime.gate.currentStatic() !== null, h.clock, 100, 120);
      const baseline = runtime.holders.size;
      const abort = new AbortController();
      const pending = client.callTool(
        {
          name: 'auto_wait_stable',
          arguments: { target_id: 'android-fake-1', quiet_ms: 10_000, timeout_ms: 600_000 },
        },
        { signal: abort.signal },
      );
      let settled = false;
      let callError: unknown;
      void pending.then(
        () => {
          settled = true;
        },
        (error: unknown) => {
          settled = true;
          callError = error;
        },
      );
      for (let i = 0; i < 150 && runtime.holders.size === baseline && !settled; i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
      expect(runtime.holders.size).toBeGreaterThan(baseline);
      expect(settled).toBe(false);
      abort.abort();
      await waitUntil(() => runtime.holders.size === baseline, undefined, 10, 150);
      expect(runtime.holders.size).toBe(baseline);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(settled).toBe(true);
      expect(callError).toBeDefined();

      // Closing the mount must also abort any other still-running call so
      // plugin unload is not held by a long wait/case.
      const closePending = client.callTool({
        name: 'auto_wait_stable',
        arguments: { target_id: 'android-fake-1', quiet_ms: 10_000, timeout_ms: 600_000 },
      });
      let closeOutcome: { result?: unknown; error?: unknown } | null = null;
      void closePending.then(
        (result) => {
          closeOutcome = { result };
        },
        (error: unknown) => {
          closeOutcome = { error };
        },
      );
      for (let i = 0; i < 150 && runtime.holders.size === baseline && closeOutcome === null; i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
      expect(runtime.holders.size).toBeGreaterThan(baseline);
      await server.close();
      server = null;
      await waitUntil(() => runtime.holders.size === baseline, undefined, 10, 150);
      for (let i = 0; i < 100 && closeOutcome === null; i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
      expect(closeOutcome).not.toBeNull();
      if (closeOutcome!.result !== undefined) {
        expect((closeOutcome!.result as { isError?: boolean }).isError).toBe(true);
      }
    } finally {
      if (client !== null) await client.close().catch(() => undefined);
      if (server !== null) await server.close();
      await h.close();
    }
  });
});
