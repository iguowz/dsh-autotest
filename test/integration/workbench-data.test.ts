import { describe, expect, it } from 'vitest';
import type { ExplorerConnContext } from '../../src/optional/explorer/explorer-service.js';
import type { ProcessHandle, ProcessPort } from '../../src/ports/core.js';
import { AutomationError } from '../../src/contracts/errors.js';
import type { EvidenceView } from '../../src/contracts/types.js';
import type { OperationContext } from '../../src/contracts/raw.js';
import { DshLlmLocalAIPort, type DshLlmStreamOptions } from '../../src/optional/local-ai/dsh-llm-port.js';
import { DshLocalModelCatalog } from '../../src/optional/local-ai/dsh-model-catalog.js';
import { createDshModelSelector } from '../../src/optional/local-ai/model-selection.js';
import { createTestHarness, settle, type Harness } from '../support/engine-harness.js';

// 全量覆盖率并发负载下，一次完整用例执行路径曾需要约 167 次假时钟步进才能完成
// 首帧采集、失败收尾与证据提交；原 160 步上限会过早放弃驱动，随后仍在运行的
// promise 会让 harness.close() 等待一个不再推进的时钟而触发 15s 超时。
// 提高上限并保留有限边界，既能覆盖高负载完成路径，也能让真正挂起快速失败。
const DEFAULT_DRIVE_MAX_STEPS = 1000;

async function drive<T>(
  harness: Harness,
  promise: Promise<T>,
  maxSteps = DEFAULT_DRIVE_MAX_STEPS,
): Promise<T> {
  let done = false;
  let value: T | undefined;
  let failure: unknown;
  void promise.then(
    (result) => {
      value = result;
      done = true;
    },
    (error) => {
      failure = error;
      done = true;
    },
  );
  for (let i = 0; i < maxSteps && !done; i += 1) {
    await settle(8);
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
    if (!done) harness.clock.advance(100);
  }
  if (!done) throw new Error('drive timed out waiting for promise');
  if (failure !== undefined) throw failure;
  return value as T;
}

function conn(id = 'conn-workbench', principal = 'workbench-user'): ExplorerConnContext {
  return { signal: new AbortController().signal, principal: { id: principal }, connection_id: id };
}

async function expectCode(
  promise: Promise<unknown>,
  code: string,
  reason?: string,
): Promise<AutomationError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AutomationError);
    const auto = error as AutomationError;
    expect(auto.safe.code).toBe(code);
    if (reason !== undefined) expect(auto.safe.details?.reason).toBe(reason);
    return auto;
  }
  throw new Error(`expected ${code} but promise resolved`);
}

const baseConfig = {
  features: { target_explorer_ui: true },
  session: { preview_ttl_ms: 300_000, idle_timeout_ms: 600_000 },
};

const validDsl = (name = '验证按钮') => ({
  dsl_version: 1,
  name,
  target: 'android-fake-1',
  steps: [
    {
      action: 'assert',
      that: 'element_exists',
      by: { type: 'id', value: 'btn_login' },
    },
  ],
});

describe('AutoTest workbench data service', () => {
  it('支持元素记忆查看、新增、编辑、重命名、冲突拒绝与删除，并保留敏感候选约束', async () => {
    const h = await createTestHarness({ config: baseConfig });
    try {
      const explorer = h.engine.explorer!;
      const ctx = conn();
      await drive(h, explorer.listTargets({ refresh: true }, ctx));
      const empty = await drive(h, explorer.listMemory({ target_id: 'android-fake-1' }, ctx));
      expect(empty.current_context).toBeNull();
      expect(empty.items).toHaveLength(0);
      expect(empty.terminal).toBe('target:android-fake-1');

      const preview = await drive(
        h,
        explorer.subscribePreview({ target_id: 'android-fake-1', mode: 'thumb', include_tree: true }, ctx),
      );
      expect(preview.valid).toBe(true);
      const listed = await drive(h, explorer.listMemory({ target_id: 'android-fake-1' }, ctx));
      expect(listed.current_context).not.toBeNull();
      const current = listed.current_context!;
      const { hash: _hash, ...context } = current;

      const created = await drive(
        h,
        explorer.saveMemory(
          {
            target_id: 'android-fake-1',
            memory_key: 'login_submit',
            role: 'button',
            label: '登录',
            candidates: [{ locator: { type: 'id', value: 'btn_login' }, role: 'button' }],
            context,
          },
          ctx,
        ),
      );
      expect(created.created).toBe(true);
      expect(created.item.context_hash).toBe(current.hash);
      expect(created.item.label).toBe('登录');
      expect(created.item.candidates).toEqual([
        { locator: { type: 'id', value: 'btn_login' }, role: 'button' },
      ]);

      // 列表支持按关键字过滤；返回真实总数与截断状态。
      const filtered = await drive(
        h,
        explorer.listMemory({ target_id: 'android-fake-1', query: '登录' }, ctx),
      );
      expect(filtered.total).toBe(1);
      expect(filtered.items[0]?.memory_key).toBe('login_submit');

      // 新增使用当前活动静止帧作为上下文时，无需客户端重复提交 context。
      const fromFrame = await drive(
        h,
        explorer.saveMemory(
          {
            target_id: 'android-fake-1',
            memory_key: 'login_submit_from_frame',
            role: 'button',
            label: '登录',
            candidates: [{ locator: { type: 'id', value: 'btn_login' }, role: 'button' }],
          },
          ctx,
        ),
      );
      expect(fromFrame.item.context_hash).toBe(current.hash);

      // 当前上下文重复 key 必须拒绝，不能用编辑覆盖其它记忆。
      await expectCode(
        drive(
          h,
          explorer.saveMemory(
            {
              target_id: 'android-fake-1',
              memory_key: 'login_submit',
              role: 'button',
              candidates: [{ locator: { type: 'text', value: '登录' }, role: 'button' }],
              context,
            },
            ctx,
          ),
        ),
        'IDEMPOTENCY_CONFLICT',
        'memory_key_exists',
      );

      // 编辑：角色/标签/候选可改，key 可重命名，旧记录在同一事务中删除。
      const edited = await drive(
        h,
        explorer.saveMemory(
          {
            target_id: 'android-fake-1',
            original_memory_key: 'login_submit',
            original_context_hash: current.hash,
            memory_key: 'login_submit_v2',
            role: 'button',
            label: '提交登录',
            candidates: [
              { locator: { type: 'text', value: '登录' }, role: 'button' },
              { locator: { type: 'role', value: 'button', name: '登录' }, role: 'button' },
            ],
          },
          ctx,
        ),
      );
      expect(edited.created).toBe(false);
      expect(edited.item.memory_key).toBe('login_submit_v2');
      expect(edited.item.label).toBe('提交登录');
      expect(edited.item.created_at).toBe(created.item.created_at);
      const afterEdit = await drive(h, explorer.listMemory({ target_id: 'android-fake-1' }, ctx));
      expect(afterEdit.items.map((item) => item.memory_key).sort()).toEqual([
        'login_submit_from_frame',
        'login_submit_v2',
      ]);

      // 非法输入与敏感占位符必须在落库前拒绝，数据库保持原状。
      await expectCode(
        drive(
          h,
          explorer.saveMemory(
            {
              target_id: 'android-fake-1',
              original_memory_key: 'login_submit_v2',
              original_context_hash: current.hash,
              memory_key: 'login_submit_v2',
              role: 'button',
              candidates: [{ locator: { type: 'role', value: 'button' }, role: 'button' }],
            },
            ctx,
          ),
        ),
        'INVALID_ARGUMENT',
      );
      await expectCode(
        drive(
          h,
          explorer.saveMemory(
            {
              target_id: 'android-fake-1',
              memory_key: 'leaky',
              role: 'button',
              candidates: [{ locator: { type: 'id', value: '[REDACTED]' }, role: 'button' }],
              context,
            },
            ctx,
          ),
        ),
        'INVALID_ARGUMENT',
      );
      await expectCode(
        drive(
          h,
          explorer.saveMemory(
            {
              target_id: 'android-fake-1',
              memory_key: 'bad_terminal',
              role: 'button',
              candidates: [{ locator: { type: 'id', value: 'btn_login' }, role: 'button' }],
              context: { ...context, terminal: 'serial:other-device' },
            },
            ctx,
          ),
        ),
        'INVALID_ARGUMENT',
      );
      const longLabel = '密'.repeat(100); // 300 UTF-8 bytes > DDL 256 字节上限。
      await expectCode(
        drive(
          h,
          explorer.saveMemory(
            {
              target_id: 'android-fake-1',
              memory_key: 'long_label',
              role: 'button',
              label: longLabel,
              candidates: [{ locator: { type: 'id', value: 'btn_login' }, role: 'button' }],
              context,
            },
            ctx,
          ),
        ),
        'INVALID_ARGUMENT',
      );
      expect((await drive(h, explorer.listMemory({ target_id: 'android-fake-1' }, ctx))).total).toBe(2);

      // 编辑不存在的记录明确返回 ELEMENT_NOT_FOUND；删除真实记录后计数下降。
      await expectCode(
        drive(
          h,
          explorer.saveMemory(
            {
              target_id: 'android-fake-1',
              original_memory_key: 'missing',
              original_context_hash: current.hash,
              memory_key: 'missing',
              role: 'button',
              candidates: [{ locator: { type: 'text', value: '登录' }, role: 'button' }],
            },
            ctx,
          ),
        ),
        'ELEMENT_NOT_FOUND',
        'memory_not_found',
      );
      const removed = await drive(
        h,
        explorer.deleteMemory(
          { target_id: 'android-fake-1', memory_key: 'login_submit_v2', context_hash: current.hash },
          ctx,
        ),
      );
      expect(removed.removed).toBe(true);
      const repeated = await drive(
        h,
        explorer.deleteMemory(
          { target_id: 'android-fake-1', memory_key: 'login_submit_v2', context_hash: current.hash },
          ctx,
        ),
      );
      expect(repeated.removed).toBe(false);
      expect((await drive(h, explorer.listMemory({ target_id: 'android-fake-1' }, ctx))).total).toBe(1);
      await drive(h, explorer.unsubscribePreview(preview.subscription_id, ctx));
    } finally {
      await h.close();
    }
  });

  it('用例库支持持久化新增、查看、乐观锁编辑、非法 DSL 拒绝与删除，且不影响执行历史表', async () => {
    const h = await createTestHarness({ config: baseConfig });
    try {
      const explorer = h.engine.explorer!;
      const ctx = conn();
      const empty = await drive(h, explorer.listCaseDefinitions({}, ctx));
      expect(empty).toMatchObject({ total: 0, returned: 0, truncated: false, items: [] });

      const created = await drive(h, explorer.saveCaseDefinition({ dsl: validDsl('验证登录按钮') }, ctx));
      expect(created.created).toBe(true);
      expect(created.item).toMatchObject({
        name: '验证登录按钮',
        revision: 1,
        step_count: 1,
        target: 'android-fake-1',
      });
      const defId = created.item.definition_id;
      expect(defId).toMatch(/^casedef-/);
      const listed = await drive(h, explorer.listCaseDefinitions({ query: '登录' }, ctx));
      expect(listed.total).toBe(1);
      expect(listed.items[0]?.definition_id).toBe(defId);
      // 列表投影不带完整 DSL，详情按需加载，避免大量用例一次传输。
      expect('dsl' in listed.items[0]!).toBe(false);
      const detail = await drive(h, explorer.getCaseDefinition({ definition_id: defId }, ctx));
      expect(detail.dsl).toMatchObject({ name: '验证登录按钮', dsl_version: 1 });
      expect((detail.dsl.steps as unknown[]).length).toBe(1);

      const dsl2 = {
        ...validDsl('验证登录按钮（已更新）'),
        steps: [
          ...validDsl().steps,
          { action: 'assert', that: 'element_visible', by: { type: 'id', value: 'btn_login' } },
        ],
      };
      const updated = await drive(
        h,
        explorer.saveCaseDefinition({ definition_id: defId, expected_revision: 1, dsl: dsl2 }, ctx),
      );
      expect(updated.created).toBe(false);
      expect(updated.item.revision).toBe(2);
      expect(updated.item.step_count).toBe(2);
      expect(updated.item.name).toBe('验证登录按钮（已更新）');

      // 过期 revision 的编辑/删除必须拒绝，防止覆盖他人修改。
      await expectCode(
        drive(
          h,
          explorer.saveCaseDefinition(
            { definition_id: defId, expected_revision: 1, dsl: validDsl('过期') },
            ctx,
          ),
        ),
        'IDEMPOTENCY_CONFLICT',
        'revision_mismatch',
      );
      await expectCode(
        drive(h, explorer.deleteCaseDefinition({ definition_id: defId, expected_revision: 1 }, ctx)),
        'IDEMPOTENCY_CONFLICT',
        'revision_mismatch',
      );

      // 非法 DSL 由现有 Case DSL 校验器拒绝，且不覆盖/不新增记录。
      await expectCode(
        drive(
          h,
          explorer.saveCaseDefinition(
            {
              dsl: { dsl_version: 1, name: '坏用例', target: 'android-fake-1', steps: [{ action: 'nope' }] },
            },
            ctx,
          ),
        ),
        'CASE_INVALID',
      );
      await expectCode(
        drive(h, explorer.getCaseDefinition({ definition_id: 'casedef-missing' }, ctx)),
        'EVIDENCE_NOT_FOUND',
        'case_definition_not_found',
      );
      expect((await drive(h, explorer.listCaseDefinitions({}, ctx))).total).toBe(1);

      const removed = await drive(
        h,
        explorer.deleteCaseDefinition({ definition_id: defId, expected_revision: 2 }, ctx),
      );
      expect(removed.removed).toBe(true);
      expect((await drive(h, explorer.listCaseDefinitions({}, ctx))).total).toBe(0);
      const repeated = await drive(h, explorer.deleteCaseDefinition({ definition_id: defId }, ctx));
      expect(repeated.removed).toBe(false);
    } finally {
      await h.close();
    }
  });

  it('报告详情返回步骤、失败步骤、耗时与目标信息，而不仅是摘要和附件列表', async () => {
    const h = await createTestHarness({ config: baseConfig });
    try {
      const result = await drive(
        h,
        h.engine.cases.run(
          'parent-user',
          {
            case: {
              dsl_version: 1,
              name: '报告详情用例',
              target: 'android-fake-1',
              steps: [
                { action: 'assert', that: 'element_exists', by: { type: 'id', value: 'btn_login' } },
                { action: 'assert', that: 'element_exists', by: { type: 'id', value: 'missing-node' } },
              ],
            },
          },
          new AbortController().signal,
        ),
      );
      expect(result.status).toBe('failed');
      const evidence = (await drive(
        h,
        h.engine.explorer!.getEvidence({ case_id: result.case_id }, conn()),
      )) as unknown as EvidenceView;
      expect(evidence.steps).toHaveLength(2);
      expect(evidence.steps?.[0]).toMatchObject({ index: 1, action: 'assert', status: 'passed' });
      expect(evidence.steps?.[1]).toMatchObject({ index: 2, action: 'assert', status: 'failed' });
      expect(evidence.failed_step).toBe(2);
      expect(typeof evidence.finish_reason).toBe('string');
      expect(typeof evidence.duration_ms).toBe('number');
      expect(evidence.target).toMatchObject({ target_id: 'android-fake-1', kind: 'android' });
      expect(evidence.action_chain).toBeDefined();
    } finally {
      await h.close();
    }
  });

  it('设备终端要求活动租约且只经 adb -s serial shell 执行，输出脱敏并支持超时终止', async () => {
    const h = await createTestHarness({ config: baseConfig });
    try {
      const explorer = h.engine.explorer!;
      const ctx = conn();
      await drive(h, explorer.listTargets({ refresh: true }, ctx));
      const descriptor = h.engine.core.targets.get('android-fake-1')!;
      descriptor.scope.serial = 'REMOTE-SERIAL-1';
      const lease = await drive(
        h,
        explorer.acquireLease({ target_id: 'android-fake-1', mode: 'exclusive', ttl_ms: 30_000 }, ctx),
      );
      const calls: Array<{ command: string; args: string[] }> = [];
      let killCount = 0;
      let scenario: 'ok' | 'timeout' | 'nonzero' = 'ok';
      const fakePort = h.host.process as ProcessPort;
      fakePort.spawnOwned = async (spec) => {
        calls.push({ command: spec.command, args: [...spec.args] });
        const handle: ProcessHandle = {
          pid: 4242,
          owned: true,
          killTree: async () => {
            killCount += 1;
          },
          waitExit: async () =>
            scenario === 'timeout'
              ? { exited: false, code: null, signal: null }
              : { exited: true, code: scenario === 'ok' ? 0 : 2, signal: null },
          collect: async () => ({
            stdout: 'password=SUPERSECRET-123\nexit-ok\n',
            stderr: scenario === 'ok' ? '' : 'command failed line',
            stdout_bytes: 32,
            stderr_bytes: scenario === 'ok' ? 0 : 19,
            truncated: false,
          }),
        };
        return handle;
      };

      // 无租约（不存在/他人的 lease_id）必须拒绝且不启动进程。
      await expectCode(
        drive(
          h,
          explorer.executeTerminal(
            { target_id: 'android-fake-1', lease_id: 'lease-not-mine', command: 'id' },
            ctx,
          ),
        ),
        'LEASE_EXPIRED',
        'terminal_requires_active_lease',
      );
      expect(calls).toHaveLength(0);

      const ok = await drive(
        h,
        explorer.executeTerminal(
          { target_id: 'android-fake-1', lease_id: lease.lease_id, command: 'getprop ro.product.model' },
          ctx,
        ),
      );
      expect(calls[0]).toMatchObject({
        args: ['-s', 'REMOTE-SERIAL-1', 'shell', 'getprop ro.product.model'],
      });
      expect(ok).toMatchObject({ exit_code: 0, timed_out: false, truncated: false });
      expect(ok.stdout).not.toContain('SUPERSECRET-123');
      expect(ok.stdout).toContain('exit-ok');
      expect(ok.redaction_masks).toBeGreaterThan(0);
      // Android ADB 设备终端是旁路执行入口，也必须自动留痕且不能写入命令原文/输出。
      const terminalAudit = (await h.stateStore.queryAudit({ target_id: 'android-fake-1' })).filter(
        (row) => row.action === 'terminal',
      );
      expect(terminalAudit.at(-1)).toMatchObject({
        kind: 'action',
        action: 'terminal',
        outcome: 'ok',
        target_id: 'android-fake-1',
      });
      expect(terminalAudit.at(-1)?.error_code ?? null).toBeNull();
      expect(terminalAudit.at(-1)?.details_safe).toMatchObject({
        command_length: 'getprop ro.product.model'.length,
        exit_code: 0,
        timed_out: false,
      });
      expect(JSON.stringify(terminalAudit)).not.toContain('getprop');
      expect(JSON.stringify(terminalAudit)).not.toContain('SUPERSECRET-123');

      scenario = 'nonzero';
      const failed = await drive(
        h,
        explorer.executeTerminal(
          { target_id: 'android-fake-1', lease_id: lease.lease_id, command: 'false' },
          ctx,
        ),
      );
      expect(failed.exit_code).toBe(2);
      expect(failed.stderr).toContain('command failed line');

      scenario = 'timeout';
      const timedOut = await drive(
        h,
        explorer.executeTerminal(
          { target_id: 'android-fake-1', lease_id: lease.lease_id, command: 'sleep 99', timeout_ms: 1000 },
          ctx,
        ),
      );
      expect(timedOut).toMatchObject({ exit_code: null, timed_out: true });
      expect(killCount).toBe(1);

      await expectCode(
        drive(
          h,
          explorer.executeTerminal(
            { target_id: 'android-fake-1', lease_id: lease.lease_id, command: 'id\u0000x' },
            ctx,
          ),
        ),
        'INVALID_ARGUMENT',
      );
      // 非 Android 目标不支持设备终端。
      const web = await createTestHarness({
        config: baseConfig,
        adapter: { kind: 'web', transport: 'playwright' },
      });
      try {
        await drive(web, web.engine.explorer!.listTargets({ refresh: true }, conn()));
        const webId = [...web.engine.core.targets.keys()][0]!;
        await expectCode(
          drive(
            web,
            web.engine.explorer!.executeTerminal(
              { target_id: webId, lease_id: 'whatever', command: 'id' },
              conn(),
            ),
          ),
          'CAPABILITY_UNSUPPORTED',
          'device_terminal_unavailable',
        );
      } finally {
        await web.close();
      }
    } finally {
      await h.close();
    }
  });

  it('远程设备连接校验 host:port、调用 adb connect 并把失败原因安全返回，不启动宿主 shell', async () => {
    const h = await createTestHarness({ config: baseConfig });
    try {
      const explorer = h.engine.explorer!;
      const ctx = conn();
      const calls: Array<{ command: string; args: string[] }> = [];
      let output = 'connected to 192.168.1.50:5555\n';
      let exitCode = 0;
      const fakePort = h.host.process as ProcessPort;
      fakePort.spawnOwned = async (spec) => {
        calls.push({ command: spec.command, args: [...spec.args] });
        return {
          pid: 5252,
          owned: true,
          killTree: async () => undefined,
          waitExit: async () => ({ exited: true, code: exitCode, signal: null }),
          collect: async () => ({
            stdout: output,
            stderr: '',
            stdout_bytes: output.length,
            stderr_bytes: 0,
            truncated: false,
          }),
        };
      };
      await expectCode(
        drive(h, explorer.connectRemoteDevice({ endpoint: '192.168.1.50:99999' }, ctx)),
        'INVALID_ARGUMENT',
        'invalid_endpoint',
      );
      await expectCode(
        drive(h, explorer.connectRemoteDevice({ endpoint: 'http://192.168.1.50:5555' }, ctx)),
        'INVALID_ARGUMENT',
        'invalid_endpoint',
      );
      await expectCode(
        drive(h, explorer.connectRemoteDevice({ endpoint: '192.168.1.50:5555; rm -rf /' }, ctx)),
        'INVALID_ARGUMENT',
        'invalid_endpoint',
      );
      expect(calls).toHaveLength(0);

      const connected = await drive(h, explorer.connectRemoteDevice({ endpoint: '192.168.1.50:5555' }, ctx));
      expect(connected).toMatchObject({
        connected: true,
        endpoint: '192.168.1.50:5555',
        already_connected: false,
      });
      expect(calls[0]).toMatchObject({ args: ['connect', '192.168.1.50:5555'] });

      output = 'already connected to 192.168.1.50:5555\n';
      const already = await drive(h, explorer.connectRemoteDevice({ endpoint: '192.168.1.50:5555' }, ctx));
      expect(already).toMatchObject({ connected: true, already_connected: true });

      output = 'failed to connect to 192.168.1.51:5555: password=SHOULD-NOT-LEAK\n';
      exitCode = 1;
      const failed = await drive(h, explorer.connectRemoteDevice({ endpoint: '192.168.1.51:5555' }, ctx));
      expect(failed.connected).toBe(false);
      expect(failed.message).not.toContain('SHOULD-NOT-LEAK');
    } finally {
      await h.close();
    }
  });

  it('环境配置读取 DSH 本地模型目录、校验并保存选择，下一次本地摘要立即使用新模型', async () => {
    const streamedModels: string[] = [];
    const fakeLlm = {
      listProviders: () => [
        { id: 'unsloth', name: 'Unsloth' },
        { id: 'deepseek', name: 'DeepSeek remote' },
        { id: 'remoteLocal', name: 'Custom loopback' },
        { id: 'broken', name: 'Broken local' },
      ],
      listModels: async (provider: string) => {
        if (provider === 'unsloth') {
          return [
            { id: 'Qwythos-9B-GGUF', name: 'Qwythos', inputModalities: ['text', 'image'] as const },
            { id: 'Qwen3.8-9B-GGUF', name: 'Qwen', inputModalities: ['text'] as const },
          ];
        }
        if (provider === 'deepseek') return [{ id: 'deepseek-chat', name: 'DS remote' }];
        if (provider === 'remoteLocal') return [{ id: 'local-big', name: 'Local Big' }];
        if (provider === 'broken') throw new Error('local catalog unavailable');
        return [];
      },
      async *stream(options: DshLlmStreamOptions) {
        streamedModels.push(options.model);
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            schema_version: '1',
            task: 'summarize',
            summary: '本地模型摘要',
            candidates: [],
            confidence: 0.9,
            truncated: false,
            risk_notes: [],
          }),
        };
        yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 8 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    };
    const fakeSettings = {
      describe: () => [
        {
          ns: 'llm-pi-ai',
          value: {
            providers: {
              unsloth: { baseURL: 'http://127.0.0.1:8888/v1' },
              deepseek: { baseURL: 'https://api.example.com/v1' },
              remoteLocal: { baseURL: 'http://localhost:19999/v1' },
            },
          },
        },
      ],
    };
    const catalog = new DshLocalModelCatalog(fakeLlm, fakeSettings);
    const h = await createTestHarness({
      config: baseConfig,
      modelCatalog: catalog,
    });
    try {
      const explorer = h.engine.explorer!;
      const ctx = conn();
      const initial = await drive(h, explorer.getLocalModelSettings(ctx));
      expect(initial.source).toBe('dsh_llm');
      expect(initial.providers.map((provider) => provider.id)).toEqual(['unsloth', 'remoteLocal']);
      // 远端 deepseek 与目录读取失败的 broken 都不进入本地模型列表。
      expect(initial.providers[0]).toMatchObject({
        endpoint_label: 'http://127.0.0.1:8888',
        models: [
          { id: 'Qwythos-9B-GGUF', vision: true },
          { id: 'Qwen3.8-9B-GGUF', vision: false },
        ],
      });
      expect(initial.selected).toEqual({
        provider: 'unsloth',
        model: 'Qwythos-9B-GGUF',
        vision_model: null,
      });
      expect(initial).toMatchObject({ stored: false, available: true, vision_supported_via_dsh: false });

      // 非 DSH 本地目录中的 provider/model 不得保存。
      await expectCode(
        drive(h, explorer.saveLocalModelSettings({ provider: 'deepseek', model: 'deepseek-chat' }, ctx)),
        'INVALID_ARGUMENT',
        'provider_not_configured',
      );
      await expectCode(
        drive(h, explorer.saveLocalModelSettings({ provider: 'unsloth', model: 'not-listed' }, ctx)),
        'INVALID_ARGUMENT',
        'model_not_configured',
      );
      await expectCode(
        drive(
          h,
          explorer.saveLocalModelSettings(
            { provider: 'unsloth', model: 'Qwen3.8-9B-GGUF', extra: true },
            ctx,
          ),
        ),
        'INVALID_ARGUMENT',
        'unknown_field',
      );

      const saved = await drive(
        h,
        explorer.saveLocalModelSettings({ provider: 'unsloth', model: 'Qwen3.8-9B-GGUF' }, ctx),
      );
      expect(saved.stored).toBe(true);
      expect(saved.selected).toEqual({ provider: 'unsloth', model: 'Qwen3.8-9B-GGUF', vision_model: null });

      // 保存后的动态选择器立即反映到 DshLlmLocalAIPort；不重启插件。
      const port = new DshLlmLocalAIPort(
        fakeLlm,
        createDshModelSelector(catalog, h.engine.core.stateStore),
        h.host,
      );
      const opCtx: OperationContext = {
        signal: new AbortController().signal,
        deadline: { mono_deadline_ms: h.clock.mono_now_ms() + 30_000 },
        trace: { principal_id: 'p', request_id: 'req-model-test' },
      };
      const status = await port.getStatus(opCtx);
      expect(status).toMatchObject({
        available: true,
        endpoint_label: 'dsh-llm:unsloth',
        text_model: 'Qwen3.8-9B-GGUF',
      });
      const summary = await drive(
        h,
        port.summarize(
          {
            schema_version: '1',
            template_version: 'ui-summary-v1',
            task: 'summarize',
            max_tokens: 512,
            safe_frame: {} as never,
            candidate_keys: [],
            signal: opCtx.signal,
          },
          opCtx,
        ),
      );
      expect(summary).toMatchObject({
        model_id: 'Qwen3.8-9B-GGUF',
        usage: { input_tokens: 12, output_tokens: 8 },
      });
      expect(JSON.parse(summary.raw_json)).toMatchObject({ summary: '本地模型摘要', confidence: 0.9 });
      expect(streamedModels).toEqual(['Qwen3.8-9B-GGUF']);

      // 目录无 provider 时如实不可用，不伪装已选择远端模型。
      const unavailable = new DshLocalModelCatalog({ ...fakeLlm, listProviders: () => [] }, fakeSettings);
      const none = await new DshLlmLocalAIPort(
        fakeLlm,
        createDshModelSelector(unavailable, h.engine.core.stateStore),
        h.host,
      ).getStatus(opCtx);
      expect(none.available).toBe(false);
    } finally {
      await h.close();
    }
  });
});
