import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { PLUGIN_VERSION } from '../../src/contracts/constants.js';
import { serveMcpStdio, type McpStdioServer } from '../../src/transports/mcp/stdio-server.js';
import { runMcpServe } from '../../src/transports/cli/run-mcp.js';
import { createTestHarness, settle, waitUntil, type Harness } from '../support/engine-harness.js';

interface McpTestClient {
  send(message: unknown): void;
  sendLine(line: string): void;
  waitFor(
    predicate: (message: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
  request(id: number | string, method: string, params?: unknown): Promise<Record<string, unknown>>;
  callTool(
    id: number,
    name: string,
    args?: Record<string, unknown>,
  ): Promise<{ raw: Record<string, unknown>; result: Record<string, unknown> }>;
  close(): Promise<void>;
  messages(): Record<string, unknown>[];
}

function mcpClient(h: Harness, principalId?: string): McpTestClient {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages: Record<string, unknown>[] = [];
  let buffered = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    buffered += chunk;
    for (;;) {
      const index = buffered.indexOf('\n');
      if (index < 0) break;
      const line = buffered.slice(0, index);
      buffered = buffered.slice(index + 1);
      if (line.trim().length > 0) messages.push(JSON.parse(line) as Record<string, unknown>);
    }
  });
  const server: McpStdioServer = serveMcpStdio({
    engine: h.engine,
    config: h.config,
    input,
    output,
    ...(principalId ? { principalId } : {}),
  });
  let closed = false;
  const client: McpTestClient = {
    send(message) {
      input.write(JSON.stringify(message) + '\n');
    },
    sendLine(line) {
      input.write(line + '\n');
    },
    async waitFor(predicate, timeoutMs = 4000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const index = messages.findIndex(predicate);
        if (index >= 0) return messages.splice(index, 1)[0]!;
        if (Date.now() >= deadline)
          throw new Error(`timed out waiting for MCP message; pending=${JSON.stringify(messages)}`);
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
    },
    async request(id, method, params) {
      client.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
      return client.waitFor((message) => message.id === id);
    },
    async callTool(id, name, args) {
      const raw = await client.request(id, 'tools/call', {
        name,
        ...(args === undefined ? {} : { arguments: args }),
      });
      return { raw, result: (raw.result ?? {}) as Record<string, unknown> };
    },
    async close() {
      if (closed) return;
      closed = true;
      input.end();
      await server.done;
    },
    messages() {
      return messages;
    },
  };
  return client;
}

function payload(result: Record<string, unknown>): Record<string, unknown> {
  const content = result.content as Array<{ type: string; text: string }>;
  return JSON.parse(content[0]!.text) as Record<string, unknown>;
}

describe('optional MCP stdio bridge (P2)', () => {
  let harness: Harness | null = null;
  let tempRoot: string | null = null;
  const clients: McpTestClient[] = [];
  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close().catch(() => undefined);
    if (harness) {
      await harness.close();
      harness = null;
    }
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true });
      tempRoot = null;
    }
  });

  it('implements initialize/ping/tools/list with JSON Schema tools and no local-AI tools unless enabled', async () => {
    harness = await createTestHarness({ config: { features: { mcp_bridge: true } } });
    const a = mcpClient(harness, 'mcp:test-client-a');
    clients.push(a);
    const clientInfo = { name: 'dsh-autotest-test', version: '1.0.0' };
    const init = await a.request(1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo,
    });
    expect(init.error).toBeUndefined();
    expect(init.result).toMatchObject({
      protocolVersion: '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'dsh-autotest', version: PLUGIN_VERSION, title: 'DSH AutoTest' },
      instructions: expect.stringContaining('auto_targets'),
    });
    expect((init.result as { instructions: string }).instructions).toContain('structuredContent');
    a.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(await a.request(2, 'ping')).toEqual({ jsonrpc: '2.0', id: 2, result: {} });
    const list = await a.request(3, 'tools/list');
    const tools = (list.result as { tools: Array<Record<string, unknown>> }).tools;
    expect(tools).toHaveLength(19);
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [
        'auto_act',
        'auto_assert',
        'auto_attach',
        'auto_authorize',
        'auto_case',
        'auto_doctor',
        'auto_evidence',
        'auto_find_element',
        'auto_health',
        'auto_lease',
        'auto_memory',
        'auto_metrics',
        'auto_preview',
        'auto_query',
        'auto_schedule',
        'auto_setup_dependency',
        'auto_state',
        'auto_targets',
        'auto_wait_stable',
      ].sort(),
    );
    for (const tool of tools) {
      expect(tool.name).toMatch(/^auto_[a-z_]+$/);
      expect(typeof tool.title).toBe('string');
      expect((tool.title as string).length).toBeGreaterThan(1);
      expect((tool.description as string).length).toBeGreaterThan(20);
      const schema = tool.inputSchema as Record<string, unknown>;
      expect(schema.type).toBe('object');
      const outputSchema = tool.outputSchema as Record<string, unknown>;
      expect(outputSchema.type).toBe('object');
      expect(outputSchema.properties).toMatchObject(expect.any(Object));
      expect(tool.annotations).toMatchObject({
        readOnlyHint: expect.any(Boolean),
        destructiveHint: expect.any(Boolean),
        idempotentHint: expect.any(Boolean),
        openWorldHint: expect.any(Boolean),
      });
    }
    const toolsJson = JSON.stringify(tools);
    expect(toolsJson).not.toContain('"type":"json"');
    expect(toolsJson).not.toContain('"required":true');
    const actTool = tools.find((tool) => tool.name === 'auto_act');
    expect(actTool?.title).toBe('执行受控动作');
    expect(actTool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    });
    const evidenceTool = tools.find((tool) => tool.name === 'auto_evidence');
    expect(evidenceTool?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
    expect((evidenceTool?.outputSchema as { properties?: Record<string, unknown> }).properties).toMatchObject(
      {
        integrity: expect.any(Object),
        artifacts: expect.any(Object),
      },
    );
    for (const tool of tools) {
      const properties = (tool.inputSchema as { properties: Record<string, Record<string, unknown>> })
        .properties;
      for (const property of Object.values(properties)) {
        expect(property).not.toHaveProperty('required');
      }
    }
    const requiredOf = (name: string): string[] =>
      (tools.find((tool) => tool.name === name)?.inputSchema as { required?: string[] })?.required ?? [];
    // 同一转换同时服务 HTTP/stdio；运行时必填字段不能只藏在属性级 required:true 中。
    expect(requiredOf('auto_lease')).toEqual(expect.arrayContaining(['action', 'target_id']));
    expect(requiredOf('auto_query')).toEqual(expect.arrayContaining(['target_id', 'by']));
    expect(requiredOf('auto_act')).toEqual(
      expect.arrayContaining(['target_id', 'lease_id', 'cmd_id', 'action']),
    );
    expect(requiredOf('auto_case')).toContain('case');
    const newest = await a.request(13, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo,
    });
    expect((newest.result as { protocolVersion: string }).protocolVersion).toBe('2025-11-25');
    const older = await a.request(4, 'initialize', {
      protocolVersion: '1999-01-01',
      capabilities: {},
      clientInfo,
    });
    expect((older.result as { protocolVersion: string }).protocolVersion).toBe('2025-06-18');
    // Notifications never produce responses; unknown methods and malformed frames use JSON-RPC errors.
    a.send({ jsonrpc: '2.0', method: 'ping' });
    a.send({ jsonrpc: '2.0', id: 5, method: 'resources/list' });
    expect(await a.waitFor((message) => message.id === 5)).toMatchObject({ error: { code: -32601 } });
    a.sendLine('{not json');
    expect(await a.waitFor((message) => message.id === null && message.error !== undefined)).toMatchObject({
      error: { code: -32700 },
    });
    a.send({ jsonrpc: '2.0', id: 6 });
    expect(await a.waitFor((message) => message.id === 6)).toMatchObject({ error: { code: -32600 } });
    a.send({ jsonrpc: '2.0', id: 7, method: 'initialize', params: 'bad' });
    expect(await a.waitFor((message) => message.id === 7)).toMatchObject({
      error: { code: -32602 },
    });
    a.send({ jsonrpc: '2.0', id: 14, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    expect(await a.waitFor((message) => message.id === 14)).toMatchObject({
      error: { code: -32602 },
    });
    a.send({ jsonrpc: '2.0', id: 8, method: 'unknown/method', params: 'bad' });
    expect(await a.waitFor((message) => message.id === 8)).toMatchObject({ error: { code: -32601 } });
    // Unknown tool and invalid call params are protocol-level InvalidParams errors.
    expect(await a.request(9, 'tools/call', { name: 'auto_nope' })).toMatchObject({
      error: { code: -32602 },
    });
    expect(await a.request(10, 'tools/call', { name: 'auto_targets', arguments: [] })).toMatchObject({
      error: { code: -32602 },
    });
    expect(await a.request(11, 'tools/call', 'bad')).toMatchObject({ error: { code: -32602 } });
    expect(await a.request(12, 'tools/call', { name: 'auto_targets', arguments: null })).toMatchObject({
      result: { isError: false },
    });
    expect(a.messages()).toEqual([]);
    await a.close();
    await harness.close();
    harness = null;
    harness = await createTestHarness({ config: { features: { mcp_bridge: true, local_ai: true } } });
    const b = mcpClient(harness, 'mcp:test-client-b');
    clients.push(b);
    const list2 = await b.request(1, 'tools/list');
    const tools2 = (list2.result as { tools: Array<{ name: string }> }).tools;
    expect(tools2).toHaveLength(21);
    expect(tools2.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['auto_local_ai_status', 'auto_summarize']),
    );
  });

  it('uses the configured tool prefix in initialize instructions and tools/list', async () => {
    harness = await createTestHarness({
      config: { features: { mcp_bridge: true }, tool_prefix: 'qa_' },
    });
    const a = mcpClient(harness, 'mcp:test-prefix');
    clients.push(a);
    const init = await a.request(1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'dsh-autotest-test', version: '1.0.0' },
    });
    const instructions = (init.result as { instructions: string }).instructions;
    expect(instructions).toContain('qa_targets');
    expect(instructions).not.toContain('auto_');
    const list = await a.request(2, 'tools/list');
    const names = (list.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name);
    expect(names).toContain('qa_targets');
    expect(names.every((name) => name.startsWith('qa_'))).toBe(true);
  });

  it('binds the mcp principal, cannot forge it in arguments, and does not bypass leases or attachment rules', async () => {
    harness = await createTestHarness({ config: { features: { mcp_bridge: true } } });
    const a = mcpClient(harness, 'mcp:client-a');
    const b = mcpClient(harness, 'mcp:client-b');
    clients.push(a, b);
    const targets = await a.callTool(1, 'auto_targets', {});
    expect(targets.result.isError).toBe(false);
    expect(payload(targets.result).total as number).toBe(1);
    expect(targets.result.structuredContent).toEqual(payload(targets.result));
    // Tool arguments can never supply or override the principal.
    const forged = await a.callTool(2, 'auto_health', { principal_id: 'admin' });
    expect(forged.result.isError).toBe(true);
    expect(payload(forged.result)).toMatchObject({
      code: 'INVALID_ARGUMENT',
      details: { pointer: '/principal_id' },
    });
    const attached = await a.callTool(3, 'auto_attach', { target_id: 'android-fake-1' });
    expect(attached.result.isError).toBe(false);
    expect(payload(attached.result)).toMatchObject({ state: 'active' });
    const runtime = harness.engine.core.runtimes.get('android-fake-1')!;
    expect(runtime.attachments.has('mcp:client-a')).toBe(true);
    expect(runtime.attachments.has('dsh-agent:client-a')).toBe(false);
    // B is a different principal: it may attach as itself, but A's lease is not usable by B.
    const attachedB = await b.callTool(1, 'auto_attach', { target_id: 'android-fake-1' });
    expect(attachedB.result.isError).toBe(false);
    const leaseA = await a.callTool(4, 'auto_lease', {
      action: 'acquire',
      target_id: 'android-fake-1',
      ttl_ms: 60000,
    });
    const leaseId = payload(leaseA.result).lease_id as string;
    const steal = await b.callTool(2, 'auto_act', {
      target_id: 'android-fake-1',
      lease_id: leaseId,
      cmd_id: 'mcp-steal-1',
      action: 'click',
      by: { type: 'id', value: 'btn_login' },
      wait: { stable: false },
    });
    expect(steal.result.isError).toBe(true);
    expect(['LEASE_EXPIRED', 'LEASE_CONFLICT', 'PERMISSION_DENIED', 'SESSION_NOT_FOUND']).toContain(
      payload(steal.result).code,
    );
    expect(harness.adapter.actCalls).toHaveLength(0);
    // A valid call from the lease owner still goes through the real ActionService/ledger.
    await waitUntil(() => runtime.gate.currentStatic() !== null, harness!.clock, 100, 80);
    const actPromise = a.callTool(5, 'auto_act', {
      target_id: 'android-fake-1',
      lease_id: leaseId,
      cmd_id: 'mcp-act-1',
      action: 'click',
      by: { type: 'id', value: 'btn_login' },
      wait: { stable: false },
    });
    for (let i = 0; i < 40; i += 1) {
      await settle(6);
      if (harness.adapter.actCalls.length > 0) break;
    }
    const act = await actPromise;
    expect(act.result.isError).toBe(false);
    expect(payload(act.result)).toMatchObject({ status: 'applied', idempotent_replay: false });
    expect(harness.adapter.actCalls).toHaveLength(1);
    // Safe-error envelope from the shared tool layer; never raw exceptions or secrets.
    const missingLease = await a.callTool(6, 'auto_act', {
      target_id: 'android-fake-1',
      lease_id: 'ls-missing',
      cmd_id: 'mcp-missing-lease',
      action: 'click',
      by: { type: 'id', value: 'btn_login' },
      wait: { stable: false },
    });
    expect(missingLease.result.isError).toBe(true);
    const error = payload(missingLease.result);
    expect(error.code).toBe('LEASE_EXPIRED');
    expect(JSON.stringify(missingLease.result)).not.toContain('hunter2-secret');
    expect(JSON.stringify(missingLease.result)).not.toContain('stack');
    await a.close();
    await b.close();
  });

  it('cancels an in-flight tools/call without sending its response and remains usable', async () => {
    harness = await createTestHarness({ config: { features: { mcp_bridge: true } } });
    const client = mcpClient(harness, 'mcp:cancelled');
    clients.push(client);
    harness.adapter.captureDelayGate = new Promise<void>(() => {});
    const attached = await client.callTool(1, 'auto_attach', { target_id: 'android-fake-1' });
    expect(attached.result.isError).toBe(false);
    client.send({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: {
        name: 'auto_wait_stable',
        arguments: { target_id: 'android-fake-1', quiet_ms: 0, timeout_ms: 5000 },
      },
    });
    for (let i = 0; i < 30; i += 1) await settle(5);
    client.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 42, reason: 'test cancel' },
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(client.messages().some((message) => message.id === 42)).toBe(false);
    expect(await client.request(43, 'ping')).toEqual({ jsonrpc: '2.0', id: 43, result: {} });
    // Invalid cancel notifications and arrays/batches are tolerated without crashing the server.
    client.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} });
    client.sendLine('[]');
    expect(
      await client.waitFor((message) => message.id === null && message.error !== undefined),
    ).toMatchObject({ error: { code: -32600 } });
    await client.close();
  });

  it('closes cleanly when the stdio output stream fails with EPIPE', async () => {
    harness = await createTestHarness({ config: { features: { mcp_bridge: true } } });
    const input = new PassThrough();
    let writes = 0;
    const server = serveMcpStdio({
      engine: harness.engine,
      config: harness.config,
      input,
      output: {
        write() {
          writes += 1;
          throw new Error('EPIPE');
        },
      },
    });
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n');
    // 写入失败应关闭服务器并让 done 收敛，而不是把异常抛到 readline 事件
    // 监听器导致进程崩溃或 Promise 永久悬挂。
    await Promise.race([
      server.done,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('stdio server did not close after write failure')), 2_000),
      ),
    ]);
    expect(writes).toBe(1);
  });

  it('refuses to start unless features.mcp_bridge is explicitly enabled and exposes CLI help/version', async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), 'dsh-auto-mcp-cli-'));
    const offConfig = path.join(tempRoot, 'off.json');
    const onConfig = path.join(tempRoot, 'on.json');
    await writeFile(offConfig, JSON.stringify({ features: { mcp_bridge: false } }));
    await writeFile(onConfig, JSON.stringify({ features: { mcp_bridge: true } }));
    let called = false;
    const baseIo = (input: PassThrough = new PassThrough()) => {
      let stdout = '';
      let stderr = '';
      return {
        input,
        io: {
          stdin: input,
          stdout: {
            write: (chunk: string) => {
              stdout += chunk;
              return true;
            },
          },
          stderr: (text: string) => {
            stderr += text;
          },
        },
        out: () => stdout,
        err: () => stderr,
      };
    };
    const createRuntime = async () => {
      called = true;
      throw new Error('must not be called');
    };
    const off = baseIo();
    expect(await runMcpServe(['--config', offConfig], { io: off.io, createRuntime })).toBe(2);
    expect(called).toBe(false);
    expect(off.out()).toBe('');
    expect(JSON.parse(off.err()).error).toMatchObject({
      code: 'ADAPTER_UNAVAILABLE',
      details: { reason: 'mcp_bridge_disabled' },
    });
    const help = baseIo();
    expect(await runMcpServe(['--help'], { io: help.io, createRuntime })).toBe(0);
    expect(help.out()).toContain('mcp-serve');
    expect(help.out()).toContain('features.mcp_bridge=true');
    const version = baseIo();
    expect(await runMcpServe(['--version'], { io: version.io, createRuntime })).toBe(0);
    expect(version.out().trim()).toBe(PLUGIN_VERSION);
    const badArgs = baseIo();
    expect(await runMcpServe(['--unknown'], { io: badArgs.io, createRuntime })).toBe(2);
    expect(JSON.parse(badArgs.err()).error).toMatchObject({
      code: 'INVALID_ARGUMENT',
      details: { reason: 'invalid_cli_arguments' },
    });
    const missingConfig = baseIo();
    expect(
      await runMcpServe(['--config', path.join(tempRoot, 'missing.json')], {
        io: missingConfig.io,
        createRuntime,
      }),
    ).toBe(2);
    expect(JSON.parse(missingConfig.err()).error).toMatchObject({
      code: 'INVALID_ARGUMENT',
      details: { reason: 'config_unavailable' },
    });
    const badConfigPath = path.join(tempRoot, 'bad.json');
    await writeFile(badConfigPath, '{bad json');
    const badJson = baseIo();
    expect(await runMcpServe(['--config', badConfigPath], { io: badJson.io, createRuntime })).toBe(2);
    expect(JSON.parse(badJson.err()).error).toMatchObject({ code: 'CONFIG_INVALID' });
    await writeFile(badConfigPath, '[]');
    const notObject = baseIo();
    expect(await runMcpServe(['--config', badConfigPath], { io: notObject.io, createRuntime })).toBe(2);
    expect(JSON.parse(notObject.err()).error).toMatchObject({ code: 'CONFIG_INVALID' });
    expect(called).toBe(false);
  });

  it('serves a valid stdio session through the CLI entry, passes data/evidence options and closes runtime on EOF', async () => {
    harness = await createTestHarness({ config: { features: { mcp_bridge: true } } });
    tempRoot = await mkdtemp(path.join(tmpdir(), 'dsh-auto-mcp-serve-'));
    const configPath = path.join(tempRoot, 'on.json');
    // CLI 的 data/evidence 参数使用当前平台的临时绝对路径，避免 Linux 拒绝 Windows 盘符。
    const cliDataDir = path.join(tempRoot, 'mcp-data');
    const cliEvidenceRoot = path.join(tempRoot, 'mcp-evidence');
    await writeFile(
      configPath,
      JSON.stringify({ features: { mcp_bridge: true }, safety: { allowed_packages: ['com.example.app'] } }),
    );
    const input = new PassThrough();
    let stdout = '';
    let stderr = '';
    let closed = false;
    let seen: { data_dir?: string | undefined; evidenceRoot?: unknown } = {};
    const exitPromise = runMcpServe(
      ['--config', configPath, '--data-dir', cliDataDir, '--evidence-root', cliEvidenceRoot],
      {
        io: {
          stdin: input,
          stdout: {
            write: (chunk: string) => {
              stdout += chunk;
              return true;
            },
          },
          stderr: (text: string) => {
            stderr += text;
          },
        },
        createRuntime: async (request) => {
          seen = { data_dir: request.data_dir, evidenceRoot: request.config.evidence.root_dir };
          return {
            engine: harness!.engine,
            close: async () => {
              closed = true;
            },
          };
        },
      },
    );
    input.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'cli-test', version: '1.0.0' },
        },
      }) + '\n',
    );
    for (let i = 0; i < 200 && !stdout.includes('"id":1'); i += 1)
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    expect(stdout).toContain('"protocolVersion":"2024-11-05"');
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n');
    for (let i = 0; i < 200 && !stdout.includes('"id":2'); i += 1)
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    input.end();
    expect(await exitPromise).toBe(0);
    expect(closed).toBe(true);
    expect(stderr).toBe('');
    expect(seen).toEqual({
      data_dir: path.resolve(cliDataDir),
      evidenceRoot: path.resolve(cliEvidenceRoot),
    });
    expect(stdout.trim().split('\n')).toHaveLength(2);
  });
});
