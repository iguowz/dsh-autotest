import { afterEach, describe, expect, it } from 'vitest';
import { registerAutomationTools } from '../../src/transports/dsh-tools/register.js';
import { createTestHarness, settle, waitUntil, type Harness } from '../support/engine-harness.js';

type RegisteredTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: { schema: Record<string, unknown>; render: (args: unknown, value: unknown) => unknown };
  execute: (
    args: unknown,
    exec: { signal: AbortSignal; agent?: { id?: string } },
  ) => Promise<Record<string, unknown>>;
};

/**
 * Minimal mirror of the JSON-schema subset DSH supports for tool outputs.
 * It lets tests catch nullable-field mismatches (whose absence only shows up
 * when the real DSH host validates a tool result).
 */
function schemaAccepts(schema: unknown, value: unknown): boolean {
  if (schema === null || typeof schema !== 'object') return true;
  const node = schema as Record<string, unknown>;
  if (Array.isArray(node.oneOf)) {
    return (node.oneOf as unknown[]).filter((option) => schemaAccepts(option, value)).length === 1;
  }
  switch (node.type) {
    case 'null':
      return value === null;
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number';
    case 'json':
    default:
      return true;
  }
}

function register(harness: Harness): { tools: Map<string, RegisteredTool>; dispose: () => void } {
  const tools = new Map<string, RegisteredTool>();
  const ctx = {
    tools: {
      register(tool: unknown) {
        const typed = tool as RegisteredTool;
        if (tools.has(typed.name)) throw new Error('duplicate tool ' + typed.name);
        tools.set(typed.name, typed);
        return () => {
          tools.delete(typed.name);
        };
      },
    },
  };
  const dispose = registerAutomationTools(ctx, harness.engine, harness.config);
  return { tools, dispose };
}

function execFor(
  sessionId = 'session-1',
  signal?: AbortSignal,
): { signal: AbortSignal; agent: { id: string } } {
  return { signal: signal ?? new AbortController().signal, agent: { id: sessionId } };
}

async function safeError(promise: Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) {
      try {
        return JSON.parse(error.message) as Record<string, unknown>;
      } catch {
        return { message: error.message, name: error.name };
      }
    }
    throw error;
  }
  throw new Error('expected tool call to reject');
}

describe('DSH tool registrations', () => {
  let harness: Harness | null = null;
  afterEach(async () => {
    if (harness) {
      await harness.close();
      harness = null;
    }
  });

  it('registers exactly 19 core tools with default features off; LocalAI tools are absent', async () => {
    harness = await createTestHarness();
    const { tools, dispose } = register(harness);
    expect([...tools.keys()].sort()).toEqual(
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
    for (const tool of tools.values()) {
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.parameters.type).toBe('object');
      expect(tool.output.schema.type).toBe('object');
    }
    dispose();
    expect(tools.size).toBe(0);
  });

  it('registers 21 tools when local_ai is enabled and keeps optional tools isolated', async () => {
    harness = await createTestHarness({ config: { features: { local_ai: true } } });
    const { tools } = register(harness);
    expect(tools.size).toBe(21);
    expect(tools.has('auto_local_ai_status')).toBe(true);
    expect(tools.has('auto_summarize')).toBe(true);
    const status = await tools.get('auto_local_ai_status')!.execute({}, execFor());
    expect(status.enabled).toBe(true);
    expect(status.available).toBe(false);
    expect(typeof status.provider).toBe('string');
  });

  it('uses DSH-compatible nullable output schemas for real results', async () => {
    harness = await createTestHarness({ config: { features: { local_ai: true } } });
    const { tools } = register(harness);
    const schemaOf = (name: string): Record<string, unknown> =>
      tools.get(name)!.output.schema as Record<string, unknown>;
    const prop = (name: string, key: string): unknown => {
      const properties = schemaOf(name).properties as Record<string, unknown>;
      return properties[key];
    };
    // These fields legitimately hold null: a passed case has no error/failed
    // step, dynamic state has no frame age/image, compacted or not-yet-waited
    // actions have null marks, and a healthy LocalAI summary has no degraded.
    expect(schemaAccepts(prop('auto_case', 'error'), null)).toBe(true);
    expect(schemaAccepts(prop('auto_case', 'failed_step'), null)).toBe(true);
    expect(schemaAccepts(prop('auto_state', 'frame_age_ms'), null)).toBe(true);
    expect(schemaAccepts(prop('auto_state', 'image_artifact'), null)).toBe(true);
    for (const key of ['before', 'after', 'diff', 'post_wait']) {
      expect(schemaAccepts(prop('auto_act', key), null)).toBe(true);
    }
    expect(schemaAccepts(prop('auto_summarize', 'degraded'), null)).toBe(true);

    await tools.get('auto_attach')!.execute({ target_id: 'android-fake-1' }, execFor());
    const runtime = harness.engine.core.runtimes.get('android-fake-1')!;
    await waitUntil(() => runtime.gate.currentStatic() !== null, harness.clock, 100, 80);
    const tool = tools.get('auto_state')!;
    const result = await tool.execute(
      { target_id: 'android-fake-1', mode: 'static', max_elements: 2 },
      execFor(),
    );
    // A real tool result from the registered execute path must satisfy every
    // declared output property, not just compile-time types.
    const properties = schemaOf('auto_state').properties as Record<string, unknown>;
    for (const [key, value] of Object.entries(result)) {
      if (!(key in properties)) continue;
      expect(schemaAccepts(properties[key], value), key).toBe(true);
    }
    // The dynamic path returns null frame_age_ms/image_artifact and must also
    // pass the same declared output schema.
    const dynamic = await tool.execute(
      { target_id: 'android-fake-1', mode: 'dynamic', timeout_ms: 1000 },
      execFor(),
    );
    for (const [key, value] of Object.entries(dynamic)) {
      if (!(key in properties)) continue;
      expect(schemaAccepts(properties[key], value), `dynamic.${key}`).toBe(true);
    }
  });

  it('runs health → targets → attach → state → query → lease → assert → act through the registered tools', async () => {
    harness = await createTestHarness({ adapter: { mutateOnAct: true } });
    const { tools } = register(harness);
    const exec = execFor();
    const call = (name: string, args: Record<string, unknown>, e = exec) => tools.get(name)!.execute(args, e);
    const health0 = await call('auto_health', {});
    expect(health0.status).toBe('healthy');
    const targets = await call('auto_targets', {});
    expect(targets.total).toBe(1);
    const targetId = 'android-fake-1';
    const attach = await call('auto_attach', { target_id: targetId });
    expect(attach.state).toBe('active');
    expect(attach.already_attached).toBe(false);
    const idempotent = await call('auto_attach', { target_id: targetId });
    expect(idempotent.already_attached).toBe(true);
    const runtime = harness.engine.core.runtimes.get(targetId)!;
    await waitUntil(() => runtime.gate.currentStatic() !== null, harness.clock, 100, 80);
    expect(runtime.gate.currentStatic()).not.toBeNull();
    const state = await call('auto_state', { target_id: targetId, include_tree: true });
    expect(state.observation).toBe('static');
    expect(state.valid).toBe(true);
    expect(JSON.stringify(state)).not.toContain('hunter2-secret');
    const query = await call('auto_query', { target_id: targetId, by: { type: 'id', value: 'btn_login' } });
    expect(query.total).toBe(1);
    const lease = await call('auto_lease', { action: 'acquire', target_id: targetId, ttl_ms: 60000 });
    expect(lease.state).toBe('active');
    const assertion = await call('auto_assert', {
      target_id: targetId,
      assertions: [
        { that: 'element_exists', by: { type: 'id', value: 'btn_login' } },
        { that: 'text_contains', by: { type: 'text', value: '欢迎使用' }, expected: '欢迎' },
      ],
    });
    expect(assertion.passed).toBe(true);
    expect(assertion.total).toBe(2);
    const initialSeq = runtime.gate.currentStatic()!.seq;
    const actPromise = call('auto_act', {
      target_id: targetId,
      lease_id: lease.lease_id,
      cmd_id: 'tool-click-1',
      action: 'click',
      by: { type: 'id', value: 'btn_login' },
      wait: { stable: true, quiet_ms: 50, timeout_ms: 3000 },
    });
    for (let i = 0; i < 8; i += 1) {
      await settle();
      // 动作后等待稳定需要真实采集落盘；先让出 poll 阶段再推进假时钟，避免慢 CI 提前超时。
      await new Promise<void>((resolve) => setTimeout(resolve, 12));
      harness.clock.advance(100);
      if ((runtime.gate.currentStatic()?.seq ?? 0) > initialSeq) break;
    }
    const applied = await actPromise;
    expect(applied.status).toBe('applied');
    expect(applied.idempotent_replay).toBe(false);
    const replay = await call('auto_act', {
      target_id: targetId,
      lease_id: lease.lease_id,
      cmd_id: 'tool-click-1',
      action: 'click',
      by: { type: 'id', value: 'btn_login' },
      wait: { stable: true, quiet_ms: 50, timeout_ms: 3000 },
    });
    expect(replay.idempotent_replay).toBe(true);
    expect(harness.adapter.actCalls).toHaveLength(1);
    const metrics = await call('auto_metrics', { scope: 'plugin' });
    expect(metrics.scope).toBe('plugin');
    const preview = await call('auto_preview', { target_id: targetId, mode: 'thumb' });
    expect(preview.observation_only).toBe(true);
    expect(preview.valid).toBe(true);
    expect((preview.image as { uri: string }).uri).toMatch(/^automation:\/\/previews\//);
  });

  it('returns structured safe errors for invalid arguments/principals instead of uncaught exceptions', async () => {
    harness = await createTestHarness();
    const { tools } = register(harness);
    const health = tools.get('auto_health')!;
    const unknown = await safeError(health.execute({ evil: true }, execFor()));
    expect(unknown.code).toBe('INVALID_ARGUMENT');
    expect((unknown.details as { pointer?: string }).pointer).toBe('/evil');
    const noPrincipal = await safeError(health.execute({}, { signal: new AbortController().signal }));
    expect(noPrincipal.code).toBe('PERMISSION_DENIED');
    expect((noPrincipal.details as { reason?: string }).reason).toBe('principal_unavailable');
    const forged = await safeError(health.execute({ principal_id: 'admin' }, execFor()));
    expect(forged.code).toBe('INVALID_ARGUMENT');
    const attach = tools.get('auto_attach')!;
    const both = await safeError(
      attach.execute({ target_id: 'x', selector: { kind: 'android' } }, execFor()),
    );
    expect(both.code).toBe('INVALID_ARGUMENT');
    const query = tools.get('auto_query')!;
    const limit = await safeError(
      query.execute({ target_id: 'x', by: { type: 'text', value: 'x' }, limit: 101 }, execFor()),
    );
    expect(limit.code).toBe('INVALID_ARGUMENT');
    const assertTool = tools.get('auto_assert')!;
    const badAssert = await safeError(
      assertTool.execute({ target_id: 'x', assertions: [{ that: 'element_exists' }] }, execFor()),
    );
    expect(badAssert.code).toBe('INVALID_ARGUMENT');
    const evidenceTool = tools.get('auto_evidence')!;
    const evidence = await safeError(evidenceTool.execute({ case_id: 'case-nonexistent' }, execFor()));
    expect(evidence.code).toBe('EVIDENCE_NOT_FOUND');
    const healthWithTarget = await safeError(health.execute({ target_id: 'missing' }, execFor()));
    expect(healthWithTarget.code).toBe('TARGET_NOT_FOUND');
  });

  it('runs auto_case and auto_evidence through the tool surface and keeps evidence verified', async () => {
    harness = await createTestHarness();
    const { tools } = register(harness);
    const exec = execFor('session-case-tool');
    const call = (name: string, args: Record<string, unknown>) => tools.get(name)!.execute(args, exec);
    await call('auto_attach', { target_id: 'android-fake-1' });
    const runtime = harness.engine.core.runtimes.get('android-fake-1')!;
    await waitUntil(() => runtime.gate.currentStatic() !== null, harness.clock, 100, 80);
    const runPromise = call('auto_case', {
      case: {
        dsl_version: 1,
        name: '工具面最小用例',
        target: 'android-fake-1',
        steps: [
          { action: 'wait_stable', quiet_ms: 0 },
          { action: 'assert', that: 'element_exists', by: { type: 'id', value: 'btn_login' } },
        ],
      },
      evidence: { screenshots: 'each_step', structures: 'each_step' },
    });
    let done = false;
    let result: Record<string, unknown> | undefined;
    void runPromise.then((value) => {
      result = value;
      done = true;
    });
    for (let i = 0; i < 30 && !done; i += 1) {
      await settle(20);
      // 用例证据写入是真实 I/O，慢 CI 上推进假时钟前必须补足真实轮询等待。
      await new Promise<void>((resolve) => setTimeout(resolve, 12));
      if (!done) harness.clock.advance(50);
    }
    result = await runPromise;
    expect(result.status).toBe('passed');
    expect(result.exit_code).toBe(0);
    const evidence = await call('auto_evidence', { case_id: result.case_id });
    expect(evidence.complete).toBe(true);
    expect((evidence.integrity as { verified: boolean }).verified).toBe(true);
    expect((evidence.artifacts as { total: number }).total).toBeGreaterThan(3);
    const read = harness.artifacts.read((evidence.uris as { summary: string }).summary);
    expect(new TextDecoder().decode((await read).bytes)).toContain('passed');
  });

  it('returns compact AI projections and finds elements without leaking xpath or decorative tree nodes', async () => {
    harness = await createTestHarness();
    const { tools } = register(harness);
    const exec = execFor();
    const call = (name: string, args: Record<string, unknown>) => tools.get(name)!.execute(args, exec);
    const targetId = 'android-fake-1';
    await call('auto_attach', { target_id: targetId });
    const runtime = harness.engine.core.runtimes.get(targetId)!;
    await waitUntil(() => runtime.gate.currentStatic() !== null, harness.clock, 100, 80);

    const found = await call('auto_find_element', {
      target_id: targetId,
      query: '登录按钮',
      actionable_only: true,
    });
    expect(found).toMatchObject({
      projection: 'compact',
      source: 'deterministic',
      timed_out: false,
      returned: 1,
    });
    const foundElement = (found.elements as Array<Record<string, unknown>>)[0]!;
    expect(foundElement).toMatchObject({
      role: 'button',
      name: '登录按钮',
      clickable: true,
      selector: { type: 'id', value: 'btn_login' },
    });
    expect(foundElement.ref).toMatch(/^e\d+-/);
    expect(typeof foundElement.score).toBe('number');
    expect(foundElement.why).toContain('clickable');
    expect(foundElement).not.toHaveProperty('xpath');
    expect(foundElement).not.toHaveProperty('css_path');
    expect(JSON.stringify(found)).not.toContain('xpath');

    const fuzzy = await call('auto_find_element', { target_id: targetId, query: '顶部的登录按钮' });
    expect((fuzzy.elements as Array<Record<string, unknown>>)[0]).toMatchObject({
      role: 'button',
      name: '登录按钮',
    });
    await expect(call('auto_find_element', { target_id: targetId })).rejects.toMatchObject({
      safe: { code: 'INVALID_ARGUMENT', details: { pointer: '/query' } },
    });

    const compactQuery = await call('auto_query', {
      target_id: targetId,
      by: { type: 'id', value: 'btn_login' },
    });
    expect(compactQuery.projection).toBe('compact');
    const compactRef = (compactQuery.elements as Array<Record<string, unknown>>)[0]!;
    expect(compactRef).toMatchObject({
      role: 'button',
      name: '登录按钮',
      clickable: true,
      selector: { type: 'id', value: 'btn_login' },
    });
    expect(compactRef).not.toHaveProperty('xpath');
    expect(compactRef).not.toHaveProperty('locator');
    expect(compactRef).not.toHaveProperty('css_path');

    const fullQuery = await call('auto_query', {
      target_id: targetId,
      by: { type: 'id', value: 'btn_login' },
      compact: false,
    });
    expect(fullQuery.projection).toBe('full');
    const fullRef = (fullQuery.elements as Array<Record<string, unknown>>)[0]!;
    expect(fullRef).toMatchObject({
      locator: { type: 'id', value: 'btn_login' },
      resource_id: 'btn_login',
    });
    expect(fullRef).not.toHaveProperty('selector');

    const compactState = await call('auto_state', {
      target_id: targetId,
      max_elements: 2,
      include_tree: true,
      tree_filter: 'actionable',
    });
    expect(compactState.projection).toBe('compact');
    const stateElements = compactState.elements as Array<Record<string, unknown>>;
    expect(stateElements).toHaveLength(2);
    expect(stateElements[0]).toMatchObject({ role: 'button', name: '登录按钮', clickable: true });
    expect(stateElements[0]).not.toHaveProperty('xpath');
    expect(stateElements[0]).not.toHaveProperty('locator');
    const compactTree = compactState.tree as {
      nodes: Array<Record<string, unknown>>;
      filter: string;
      matched_nodes: number;
      total_nodes: number;
    };
    expect(compactTree.filter).toBe('actionable');
    expect(compactTree.total_nodes).toBe(4);
    expect(compactTree.matched_nodes).toBe(3);
    expect(compactTree.nodes.every((node) => node.xpath === undefined && node.css_path === undefined)).toBe(
      true,
    );
    expect(compactTree.nodes[0]).toHaveProperty('ref');
    expect(compactTree.nodes[0]).toHaveProperty('selector');

    const fullState = await call('auto_state', {
      target_id: targetId,
      compact: false,
      max_elements: 2,
      include_tree: true,
    });
    expect(fullState.projection).toBe('full');
    expect((fullState.elements as Array<Record<string, unknown>>)[0]).toHaveProperty('resource_id');
    expect((fullState.tree as { filter: string }).filter).toBe('all');
  });

  it('records, lists, reuses and forgets element memory through auto_memory/auto_act', async () => {
    harness = await createTestHarness();
    const { tools } = register(harness);
    const exec = execFor('session-memory-tool');
    const call = (name: string, args: Record<string, unknown>) => tools.get(name)!.execute(args, exec);
    const targetId = 'android-fake-1';
    await call('auto_attach', { target_id: targetId });
    const runtime = harness.engine.core.runtimes.get(targetId)!;
    await waitUntil(() => runtime.gate.currentStatic() !== null, harness.clock, 100, 80);
    const lease = await call('auto_lease', {
      action: 'acquire',
      target_id: targetId,
      ttl_ms: 60_000,
    });
    const saved = await call('auto_act', {
      target_id: targetId,
      lease_id: lease.lease_id,
      cmd_id: 'memory-tool-1',
      action: 'click',
      memory_key: 'login.submit',
      by: { type: 'id', value: 'btn_login' },
      wait: { stable: false },
    });
    expect(saved.memory).toMatchObject({ key: 'login.submit', status: 'saved' });
    const listed = await call('auto_memory', { action: 'list', target_id: targetId });
    expect(listed.total).toBe(1);
    expect((listed.items as Array<Record<string, unknown>>)[0]).toMatchObject({
      memory_key: 'login.submit',
      role: 'button',
      label: '登录按钮',
    });
    const hit = await call('auto_act', {
      target_id: targetId,
      lease_id: lease.lease_id,
      cmd_id: 'memory-tool-2',
      action: 'click',
      memory_key: 'login.submit',
      wait: { stable: false },
    });
    expect(hit.memory).toMatchObject({ status: 'hit' });
    expect(harness.adapter.actCalls).toHaveLength(2);
    const forgotten = await call('auto_memory', {
      action: 'forget',
      target_id: targetId,
      memory_key: 'login.submit',
    });
    expect(forgotten.removed).toBe(true);
    const empty = await call('auto_memory', { target_id: targetId });
    expect(empty.total).toBe(0);
  });

  it('annotates found elements with memory hints and supports explicit remember without hits mutation', async () => {
    harness = await createTestHarness();
    const { tools } = register(harness);
    const exec = execFor('session-memory-hints');
    const call = (name: string, args: Record<string, unknown>) => tools.get(name)!.execute(args, exec);
    const targetId = 'android-fake-1';
    await call('auto_attach', { target_id: targetId });
    const runtime = harness.engine.core.runtimes.get(targetId)!;
    await waitUntil(() => runtime.gate.currentStatic() !== null, harness.clock, 100, 80);

    const before = await call('auto_find_element', { target_id: targetId, query: '登录按钮' });
    expect((before.elements as Array<Record<string, unknown>>)[0]).not.toHaveProperty('memory_keys');
    const remembered = await call('auto_memory', {
      action: 'remember',
      target_id: targetId,
      memory_key: 'login.button',
      by: { type: 'id', value: 'btn_login' },
    });
    expect(remembered).toMatchObject({
      action: 'remember',
      memory_key: 'login.button',
      status: 'saved',
      role: 'button',
      label: '登录按钮',
      hits: 0,
      misses: 0,
      quarantined: false,
    });
    expect(remembered).not.toHaveProperty('candidates');
    expect(JSON.stringify(remembered)).not.toContain('btn_login');

    const annotated = await call('auto_find_element', { target_id: targetId, query: '登录按钮' });
    expect((annotated.elements as Array<Record<string, unknown>>)[0]).toMatchObject({
      role: 'button',
      name: '登录按钮',
      memory_keys: ['login.button'],
    });
    const withoutHints = await call('auto_find_element', {
      target_id: targetId,
      query: '登录按钮',
      include_memory_hints: false,
    });
    expect((withoutHints.elements as Array<Record<string, unknown>>)[0]).not.toHaveProperty('memory_keys');

    const listed = await call('auto_memory', { action: 'list', target_id: targetId });
    expect((listed.items as Array<Record<string, unknown>>)[0]).toMatchObject({
      memory_key: 'login.button',
      hits: 0,
      misses: 0,
      quarantined: false,
      last_failure_at: null,
      last_failure_reason: null,
    });
    expect(JSON.stringify(listed)).not.toContain('btn_login');

    const refreshed = await call('auto_memory', {
      action: 'remember',
      target_id: targetId,
      memory_key: 'login.button',
      by: { type: 'role', value: 'button', name: '登录按钮' },
    });
    expect(refreshed).toMatchObject({ status: 'refreshed', hits: 0, misses: 0 });

    await expect(
      call('auto_memory', {
        action: 'remember',
        target_id: targetId,
        memory_key: 'login.point',
        by: { type: 'point', x: 10, y: 10 },
      }),
    ).rejects.toMatchObject({ safe: { code: 'INVALID_ARGUMENT', details: { pointer: '/by' } } });
    expect(harness.adapter.actCalls).toHaveLength(0);
  });

  it('exposes token-friendly schedule management to AI tools when the task service is enabled', async () => {
    harness = await createTestHarness();
    {
      const { tools, dispose } = register(harness);
      const exec = execFor('session-schedule-disabled');
      await expect(tools.get('auto_schedule')!.execute({ action: 'list' }, exec)).rejects.toMatchObject({
        safe: { code: 'CAPABILITY_UNSUPPORTED' },
      });
      dispose();
    }
    await harness.close();
    harness = await createTestHarness({ config: { features: { target_explorer_ui: true } } });
    const { tools } = register(harness);
    const call = (args: Record<string, unknown>) =>
      tools.get('auto_schedule')!.execute(args, execFor('session-schedule'));
    const saved = await call({
      action: 'save',
      name: 'AI 每日冒烟',
      description: '工作日午间检查',
      enabled: true,
      rule: { frequency: 'weekdays', hour: 12, minute: 30 },
      source: { type: 'preset', preset: 'smoke' },
    });
    const schedule = saved.schedule as Record<string, unknown>;
    expect(saved.action).toBe('save');
    expect(schedule).toMatchObject({
      name: 'AI 每日冒烟',
      enabled: true,
      rule: { frequency: 'weekdays', hour: 12, minute: 30 },
      source: { type: 'preset', preset: 'smoke' },
      revision: 1,
    });
    expect(schedule.next_run_at).toEqual(expect.any(Number));
    const listed = await call({ action: 'list' });
    expect(listed.action).toBe('list');
    expect(listed.items).toHaveLength(1);
    await expect(call({ action: 'list', expected_revision: schedule.revision })).rejects.toMatchObject({
      safe: { code: 'INVALID_ARGUMENT', details: { pointer: '/expected_revision' } },
    });
    expect(typeof listed.now_ms).toBe('number');
    expect((listed.items as Array<Record<string, unknown>>)[0]).toMatchObject({
      schedule_id: schedule.schedule_id,
      name: 'AI 每日冒烟',
      enabled: true,
    });
    const paused = await call({ action: 'disable', schedule_id: schedule.schedule_id });
    expect((paused.schedule as Record<string, unknown>).enabled).toBe(false);
    expect((paused.schedule as Record<string, unknown>).next_run_at).toBeNull();
    const resumed = await call({ action: 'enable', schedule_id: schedule.schedule_id });
    expect((resumed.schedule as Record<string, unknown>).enabled).toBe(true);
    const removed = await call({
      action: 'delete',
      schedule_id: schedule.schedule_id,
      expected_revision: (resumed.schedule as Record<string, unknown>).revision,
    });
    expect(removed).toMatchObject({ action: 'delete', removed: true });
    expect((await call({ action: 'list' })).items).toEqual([]);
  });
});
