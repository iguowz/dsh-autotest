import { describe, expect, it } from 'vitest';
import { AutomationError } from '../../src/contracts/errors.js';
import type { OperationContext } from '../../src/contracts/raw.js';
import type { SafeFrameView } from '../../src/contracts/types.js';
import {
  DshLlmLocalAIPort,
  type DshLlmFinishReasonLike,
  type DshLlmModelInfo,
  type DshLlmProviderInfo,
  type DshLlmRuntimeLike,
  type DshLlmStreamChunk,
  type DshLlmStreamOptions,
} from '../../src/optional/local-ai/dsh-llm-port.js';
import type { HostPorts } from '../../src/ports/core.js';
import type { LocalAISummarizeRequest, LocalAIVisionRequest } from '../../src/ports/local-ai.js';
import {
  FakeClock,
  FakeIds,
  FakeLogger,
  FakeProcessPort,
  FakeSecrets,
  FakeWorkspace,
} from '../support/fakes.js';

function makeHost(clock: FakeClock): HostPorts {
  return {
    clock,
    ids: new FakeIds(),
    logger: new FakeLogger(),
    secrets: new FakeSecrets(),
    workspace: new FakeWorkspace(null, '/tmp/unused-data'),
    process: new FakeProcessPort(),
  } as unknown as HostPorts;
}

function makeContext(clock: FakeClock, timeout = 500, signal?: AbortSignal): OperationContext {
  return {
    signal: signal ?? new AbortController().signal,
    deadline: { mono_deadline_ms: clock.mono_now_ms() + timeout },
    trace: { principal_id: 'p', request_id: 'req-dsh-port' },
  };
}

interface RuntimeFixtureOptions {
  providers?: readonly DshLlmProviderInfo[];
  models?: Record<string, readonly DshLlmModelInfo[]>;
  stream?: (options: DshLlmStreamOptions) => AsyncIterable<DshLlmStreamChunk>;
  listProvidersError?: Error;
  listModelsError?: Error;
}

function makeRuntime(options: RuntimeFixtureOptions = {}) {
  const listModelCalls: string[] = [];
  const streamCalls: DshLlmStreamOptions[] = [];
  const providers = options.providers ?? [{ id: 'local-dsh', name: 'DSH Local' }];
  const models = options.models ?? {
    'local-dsh': [{ id: 'qwen-local' }, { id: 'vision-local' }],
  };
  const runtime: DshLlmRuntimeLike = {
    listProviders: () => {
      if (options.listProvidersError) throw options.listProvidersError;
      return providers.map((provider) => ({ ...provider }));
    },
    listModels: async (provider) => {
      listModelCalls.push(provider);
      if (options.listModelsError) throw options.listModelsError;
      return models[provider] ?? [];
    },
    stream: (streamOptions) => {
      streamCalls.push(streamOptions);
      if (options.stream) return options.stream(streamOptions);
      return chunkIterable({ type: 'finish', reason: { kind: 'stop' } });
    },
  };
  return { runtime, listModelCalls, streamCalls };
}

function chunkIterable(...items: DshLlmStreamChunk[]): AsyncIterable<DshLlmStreamChunk> {
  return (async function* (): AsyncGenerator<DshLlmStreamChunk> {
    for (const item of items) yield item;
  })();
}

async function captureError(promise: Promise<unknown>): Promise<AutomationError> {
  const outcome = await promise.then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  if (outcome.ok) throw new Error('expected promise to reject');
  expect(outcome.error).toBeInstanceOf(AutomationError);
  if (!(outcome.error instanceof AutomationError)) throw new Error('expected AutomationError');
  return outcome.error;
}

const CANDIDATE_KEY = 'ck:1111111111111111';

const VALID_SUMMARY = JSON.stringify({
  schema_version: '1',
  task: 'summarize',
  summary: '当前页面是设置页，可见网络设置入口。',
  candidates: [
    {
      candidate_key: CANDIDATE_KEY,
      label: '网络',
      role: 'button',
      reason: '可见设置项',
      confidence: 0.8,
    },
  ],
  confidence: 0.9,
  truncated: false,
  risk_notes: [],
});

const SAFE_FRAME = {
  target_id: 't1',
  epoch: 'ep1',
  seq: 2,
  tree_hash: 'sha256:abc',
  safe_tree: {
    schema_version: 1,
    backend: 'dom-aria',
    structure_schema_version: '1',
    nodes: [],
    frames: [],
    facts: {},
    tree_hash: 'sha256:abc',
    redaction: { applied: true, policy_version: 'v', text_masks: 0, image_masks: 0 },
  },
} as unknown as SafeFrameView;

function summaryRequest(
  overrides: Partial<LocalAISummarizeRequest> = {},
  signal: AbortSignal = new AbortController().signal,
): LocalAISummarizeRequest {
  return {
    schema_version: '1',
    template_version: 'ui-summary-v1',
    task: 'summarize',
    max_tokens: 256,
    safe_frame: SAFE_FRAME,
    candidate_keys: [CANDIDATE_KEY],
    signal,
    ...overrides,
  };
}

function visionRequest(overrides: Partial<LocalAIVisionRequest> = {}): LocalAIVisionRequest {
  return {
    schema_version: '1',
    template_version: 'ui-ocr-v1',
    task: 'ocr',
    max_tokens: 512,
    vision_model: 'vision-local',
    image_mime: 'image/png',
    image_base64: 'c2FmZS1pbWFnZQ==',
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe('DshLlmLocalAIPort directory status', () => {
  it('reports available only when the provider exists and the selected model is listed for it', async () => {
    const clock = new FakeClock();
    const host = makeHost(clock);
    const { runtime, listModelCalls } = makeRuntime({
      providers: [
        { id: 'local-dsh', name: 'Local' },
        { id: 'cloud-remote', name: 'Remote' },
      ],
      models: {
        'local-dsh': [{ id: 'qwen-local' }, { id: 'vision-local' }],
        'cloud-remote': [{ id: 'remote-large' }],
      },
    });
    const ctx = makeContext(clock);
    let selectedFor: OperationContext | undefined;
    const port = new DshLlmLocalAIPort(
      runtime,
      (selectionCtx) => {
        selectedFor = selectionCtx;
        return { provider: 'local-dsh', model: 'qwen-local', vision_model: 'vision-local' };
      },
      host,
    );
    const status = await port.getStatus(ctx);
    expect(selectedFor).toBe(ctx);
    expect(status).toEqual({
      available: true,
      provider: 'local-dsh',
      endpoint_label: 'dsh-llm:local-dsh',
      text_model: 'qwen-local',
      vision_model: 'vision-local',
      degraded: false,
      last_ok_at_ms: clock.wall_now_ms(),
    });
    expect(listModelCalls).toEqual(['local-dsh']);

    // 模型只在另一个 provider 的目录里：不能跨 provider 误判为可用。
    const wrongProviderPort = new DshLlmLocalAIPort(
      runtime,
      () => ({ provider: 'local-dsh', model: 'remote-large' }),
      host,
    );
    const wrong = await wrongProviderPort.getStatus(makeContext(clock));
    expect(wrong.available).toBe(false);
    expect(wrong.degraded).toBe(true);
    expect(wrong.last_error?.code).toBe('LOCAL_AI_UNAVAILABLE');
    expect(wrong.last_error?.details?.reason).toBe('model_not_listed');

    // 明确选择远端 route 时原样报告该 provider id / 标签，绝不伪造成本地 endpoint。
    const remotePort = new DshLlmLocalAIPort(
      runtime,
      () => ({ provider: 'cloud-remote', model: 'remote-large' }),
      host,
    );
    const remote = await remotePort.getStatus(makeContext(clock));
    expect(remote.available).toBe(true);
    expect(remote.provider).toBe('cloud-remote');
    expect(remote.endpoint_label).toBe('dsh-llm:cloud-remote');
    expect(remote.endpoint_label).not.toMatch(/localhost|127\.0\.0\.1/);
  });

  it('reports honest unavailable reasons for missing selection, catalog misses and catalog failures', async () => {
    const clock = new FakeClock();
    const host = makeHost(clock);
    const { runtime, listModelCalls } = makeRuntime();

    const missingProvider = await new DshLlmLocalAIPort(
      runtime,
      () => ({ provider: '', model: 'qwen-local' }),
      host,
    ).getStatus(makeContext(clock));
    expect(missingProvider.available).toBe(false);
    expect(missingProvider.degraded).toBe(true);
    expect(missingProvider.provider).toBe('');
    expect(missingProvider.text_model).toBe('qwen-local');
    expect(missingProvider.endpoint_label).toBe('dsh-llm');
    expect(missingProvider.last_error?.code).toBe('LOCAL_AI_UNAVAILABLE');
    expect(missingProvider.last_error?.details?.reason).toBe('provider_not_configured');
    expect(missingProvider.last_error?.retryable).toBe(false);
    expect(listModelCalls).toHaveLength(0);

    const missingModel = await new DshLlmLocalAIPort(
      runtime,
      () => ({ provider: 'local-dsh', model: '' }),
      host,
    ).getStatus(makeContext(clock));
    expect(missingModel.available).toBe(false);
    expect(missingModel.provider).toBe('local-dsh');
    expect(missingModel.text_model).toBe('');
    expect(missingModel.last_error?.details?.reason).toBe('model_not_configured');
    expect(missingModel.last_error?.retryable).toBe(false);
    expect(listModelCalls).toHaveLength(0);

    const unlistedProvider = await new DshLlmLocalAIPort(
      runtime,
      () => ({ provider: 'ghost', model: 'qwen-local' }),
      host,
    ).getStatus(makeContext(clock));
    expect(unlistedProvider.available).toBe(false);
    expect(unlistedProvider.last_error?.details?.reason).toBe('provider_not_listed');
    expect(listModelCalls).toHaveLength(0);

    const unlistedModel = await new DshLlmLocalAIPort(
      runtime,
      () => ({ provider: 'local-dsh', model: 'not-installed' }),
      host,
    ).getStatus(makeContext(clock));
    expect(unlistedModel.available).toBe(false);
    expect(unlistedModel.last_error?.details?.reason).toBe('model_not_listed');
    expect(unlistedModel.last_error?.retryable).toBe(false);

    const secret = 'sk-secret-token-should-not-leak';
    const failingCatalog = makeRuntime({ listModelsError: new Error(`catalog exploded ${secret}`) });
    const catalogStatus = await new DshLlmLocalAIPort(
      failingCatalog.runtime,
      () => ({ provider: 'local-dsh', model: 'qwen-local' }),
      host,
    ).getStatus(makeContext(clock));
    expect(catalogStatus.available).toBe(false);
    expect(catalogStatus.last_error?.details?.reason).toBe('catalog_failed');
    expect(catalogStatus.last_error?.retryable).toBe(true);
    expect(JSON.stringify(catalogStatus)).not.toContain(secret);

    const failingSelection = await new DshLlmLocalAIPort(
      runtime,
      () => {
        throw new Error(`selection exploded ${secret}`);
      },
      host,
    ).getStatus(makeContext(clock));
    expect(failingSelection.available).toBe(false);
    expect(failingSelection.last_error?.details?.reason).toBe('selection_failed');
    expect(failingSelection.last_error?.retryable).toBe(false);
    expect(JSON.stringify(failingSelection)).not.toContain(secret);

    const abortedController = new AbortController();
    abortedController.abort();
    const aborted = await new DshLlmLocalAIPort(
      runtime,
      () => ({ provider: 'local-dsh', model: 'qwen-local' }),
      host,
    ).getStatus(makeContext(clock, 500, abortedController.signal));
    expect(aborted.available).toBe(false);
    expect(aborted.last_error?.details?.reason).toBe('aborted');
    expect(aborted.last_error?.retryable).toBe(false);

    const expired = await new DshLlmLocalAIPort(
      runtime,
      () => ({ provider: 'local-dsh', model: 'qwen-local' }),
      host,
    ).getStatus(makeContext(clock, 0));
    expect(expired.available).toBe(false);
    expect(expired.last_error?.details?.reason).toBe('timeout');
    expect(expired.last_error?.retryable).toBe(true);
  });
});

describe('DshLlmLocalAIPort summarize', () => {
  it('streams a strict SummaryV1 request through DSH LLM and joins text deltas with mapped usage', async () => {
    const clock = new FakeClock();
    const { runtime, listModelCalls, streamCalls } = makeRuntime({
      stream: () =>
        (async function* (): AsyncGenerator<DshLlmStreamChunk> {
          yield { type: 'block-start', index: 0, blockType: 'text' };
          yield { type: 'reasoning-delta', index: 1, text: 'must not enter raw_json' };
          yield { type: 'text-delta', index: 0, text: VALID_SUMMARY.slice(0, 20) };
          clock.advance(7);
          yield { type: 'text-delta', index: 0, text: VALID_SUMMARY.slice(20) };
          yield {
            type: 'usage',
            usage: { inputTokens: 12, outputTokens: 7, totalTokens: 19, cacheReadTokens: 3 },
          };
          yield { type: 'finish', reason: { kind: 'stop' } };
        })(),
    });
    const port = new DshLlmLocalAIPort(
      runtime,
      () => ({ provider: 'local-dsh', model: 'qwen-local' }),
      makeHost(clock),
    );
    const request = summaryRequest();
    const response = await port.summarize(request, makeContext(clock));
    expect(response).toEqual({
      raw_json: VALID_SUMMARY,
      model_id: 'qwen-local',
      model_version: 'qwen-local',
      latency_ms: 7,
      usage: { input_tokens: 12, output_tokens: 7 },
    });
    expect(listModelCalls).toEqual(['local-dsh']);
    expect(streamCalls).toHaveLength(1);
    const sent = streamCalls[0]!;
    expect(sent.provider).toBe('local-dsh');
    expect(sent.model).toBe('qwen-local');
    expect(sent.maxTokens).toBe(256);
    expect(sent.temperature).toBe(0);
    expect(sent.reasoningEffort).toBe('off');
    expect(sent.signal).toBeInstanceOf(AbortSignal);
    expect(sent.signal.aborted).toBe(false);
    // 提示词必须保留与 OpenAI 兼容端口一致的严格 SummaryV1 输出约束。
    expect(sent.system).toContain('Return ONLY a JSON object (no markdown) with exactly these keys');
    expect(sent.system).toContain('schema_version ("1"), task ("summarize")');
    expect(sent.system).toContain('Each candidate must have exactly: candidate_key');
    expect(sent.system).toContain(
      'Do NOT include refs, coordinates, actions, cmd_id, lease_id, or any extra keys.',
    );
    expect(sent.messages).toHaveLength(1);
    expect(sent.messages[0]!.role).toBe('user');
    expect(sent.messages[0]!.content).toHaveLength(1);
    expect(sent.messages[0]!.content[0]!.type).toBe('text');
    const payload = JSON.parse(sent.messages[0]!.content[0]!.text) as Record<string, unknown>;
    expect(payload).toMatchObject({
      task: 'summarize',
      template_version: 'ui-summary-v1',
      output_schema_version: 'summary-v1',
      max_chars: 1024,
      candidate_keys: [CANDIDATE_KEY],
    });
    expect(payload.safe_frame).toEqual(request.safe_frame);

    // 没有 usage 块时响应省略 usage 字段（不能伪造 0）。
    const noUsage = makeRuntime({
      stream: () =>
        chunkIterable(
          { type: 'text-delta', index: 0, text: VALID_SUMMARY },
          { type: 'finish', reason: { kind: 'stop' } },
        ),
    });
    const bare = await new DshLlmLocalAIPort(
      noUsage.runtime,
      () => ({ provider: 'local-dsh', model: 'qwen-local' }),
      makeHost(clock),
    ).summarize(summaryRequest(), makeContext(clock));
    expect(bare.model_id).toBe('qwen-local');
    expect(bare.usage).toBeUndefined();
  });

  it('retries once without reasoningEffort when a model does not support the off effort', async () => {
    const clock = new FakeClock();
    const { runtime, streamCalls } = makeRuntime({
      stream: (options) =>
        options.reasoningEffort === 'off'
          ? chunkIterable({
              type: 'finish',
              reason: {
                kind: 'error',
                failure: { code: 'UNSUPPORTED_REASONING_EFFORT', message: 'off not supported' },
              },
            })
          : chunkIterable(
              { type: 'text-delta', index: 0, text: VALID_SUMMARY },
              { type: 'finish', reason: { kind: 'stop' } },
            ),
    });
    const port = new DshLlmLocalAIPort(
      runtime,
      () => ({ provider: 'local-dsh', model: 'qwen-local' }),
      makeHost(clock),
    );
    const response = await port.summarize(summaryRequest(), makeContext(clock));
    expect(response.raw_json).toBe(VALID_SUMMARY);
    expect(streamCalls).toHaveLength(2);
    expect(streamCalls[0]?.reasoningEffort).toBe('off');
    expect(streamCalls[1]?.reasoningEffort).toBeUndefined();
    // 回退到默认推理档时给思考链显著更大的输出预算，避免 JSON 被截断。
    expect(streamCalls[1]!.maxTokens).toBeGreaterThan(streamCalls[0]!.maxTokens);
  });

  it('also retries when the provider throws a coded error before returning a stream', async () => {
    const clock = new FakeClock();
    const { runtime, streamCalls } = makeRuntime({
      stream: (options) => {
        if (options.reasoningEffort === 'off') {
          throw Object.assign(new Error('off not supported'), {
            name: 'LlmError',
            code: 'UNSUPPORTED_REASONING_EFFORT',
          });
        }
        return chunkIterable(
          { type: 'text-delta', index: 0, text: VALID_SUMMARY },
          { type: 'finish', reason: { kind: 'stop' } },
        );
      },
    });
    const port = new DshLlmLocalAIPort(
      runtime,
      () => ({ provider: 'local-dsh', model: 'qwen-local' }),
      makeHost(clock),
    );
    const response = await port.summarize(summaryRequest(), makeContext(clock));
    expect(response.raw_json).toBe(VALID_SUMMARY);
    expect(streamCalls).toHaveLength(2);
    expect(streamCalls[0]?.reasoningEffort).toBe('off');
    expect(streamCalls[1]?.reasoningEffort).toBeUndefined();
  });

  it('compacts the redacted safe frame to the model context and supplies candidate offers', async () => {
    const clock = new FakeClock();
    const nodes = Array.from({ length: 40 }, (_, index) => ({
      frame_path: ['main'],
      role: index % 2 === 0 ? 'button' : 'text',
      name: `可见控件 ${String(index)} ${'说明'.repeat(12)}`,
      text_masked: `安全文本 ${String(index)} ${'内容'.repeat(12)}`,
      resource_id: `com.example:id/heavy_${String(index)}`,
      xpath: `/hierarchy/node[${String(index + 1)}]`,
      css_path: `body > div:nth-of-type(${String(index + 1)})`,
      bounds_rounded: { x: index, y: index * 2, w: 100, h: 40 },
      enabled: true,
      visible: true,
      clickable: true,
      inputable: false,
      sensitive: false,
    }));
    const safeFrame = {
      target_id: 't1',
      epoch: 'ep1',
      seq: 2,
      tree_hash: 'sha256:abc',
      safe_tree: {
        schema_version: 1,
        backend: 'android-uiautomator',
        structure_schema_version: '1',
        nodes,
        frames: [],
        facts: { foreground_app: 'com.example.app', orientation: 0 },
        tree_hash: 'sha256:abc',
        redaction: { applied: true, policy_version: 'v', text_masks: 0, image_masks: 0 },
      },
    } as unknown as SafeFrameView;
    const offer = { candidate_key: CANDIDATE_KEY, label: '网络', role: 'button' };
    const request = summaryRequest({
      max_tokens: 512,
      safe_frame: safeFrame,
      candidate_keys: [offer.candidate_key],
      candidate_offers: [offer],
    });
    const { runtime, streamCalls } = makeRuntime({
      models: { 'local-dsh': [{ id: 'qwen-local', context: { contextWindow: 4_096 } }] },
      stream: () =>
        chunkIterable(
          { type: 'text-delta', index: 0, text: VALID_SUMMARY },
          { type: 'finish', reason: { kind: 'stop' } },
        ),
    });
    const port = new DshLlmLocalAIPort(
      runtime,
      () => ({ provider: 'local-dsh', model: 'qwen-local' }),
      makeHost(clock),
    );
    const response = await port.summarize(request, makeContext(clock, 2_000));
    expect(response.raw_json).toBe(VALID_SUMMARY);
    const sent = streamCalls[0]!;
    expect(sent.system).toContain('candidate_offers');
    expect(sent.maxTokens).toBeLessThanOrEqual(512);
    const userText = sent.messages[0]!.content[0]!.text;
    // 4096 上下文、512 输出预算下按保守 2 bytes/token 留出输入预算。
    expect(Buffer.byteLength(userText, 'utf8')).toBeLessThanOrEqual((4_096 - 512 - 512) * 2);
    const payload = JSON.parse(userText) as {
      candidate_offers: Array<Record<string, string>>;
      safe_frame: {
        facts?: Record<string, unknown>;
        safe_tree: {
          tree_hash: string;
          truncated?: boolean;
          nodes: Array<Record<string, unknown>>;
          facts: Record<string, unknown>;
        };
      };
    };
    expect(payload.candidate_offers).toEqual([offer]);
    expect(payload.safe_frame.safe_tree.tree_hash).toBe('sha256:abc');
    expect(payload.safe_frame.safe_tree.facts).toEqual({
      foreground_app: 'com.example.app',
      orientation: 0,
    });
    expect(payload.safe_frame.safe_tree.truncated).toBe(true);
    expect(payload.safe_frame.safe_tree.nodes.length).toBeLessThan(40);
    expect(payload.safe_frame.safe_tree.nodes.length).toBeGreaterThan(0);
    for (const node of payload.safe_frame.safe_tree.nodes) {
      // 定位路径/资源 ID 不发送给本地模型；几何宽度高度也不泄露，只保留标签与语义。
      expect(node).not.toHaveProperty('resource_id');
      expect(node).not.toHaveProperty('xpath');
      expect(node).not.toHaveProperty('css_path');
      expect(node.bounds_rounded).toMatchObject({ w: 0, h: 0 });
      expect(typeof node.role).toBe('string');
    }
  });

  it('rejects malformed SummaryV1 output, unknown keys and forged candidate keys without leaking content', async () => {
    const clock = new FakeClock();
    const host = makeHost(clock);
    const secret = 'TOP-SECRET-MODEL-OUTPUT';
    const base = JSON.parse(VALID_SUMMARY) as {
      schema_version: string;
      task: string;
      summary: string;
      candidates: Array<Record<string, unknown>>;
      confidence: number;
      truncated: boolean;
      risk_notes: string[];
    };
    const forgedKey = {
      ...base,
      candidates: [{ ...base.candidates[0]!, candidate_key: 'ck:9999999999999999' }],
    };
    const forbiddenField = {
      ...base,
      candidates: [{ ...base.candidates[0]!, ref: secret }],
    };
    const invalidOutputs: Array<{ raw: string; reason: string }> = [
      { raw: `{"summary":"${secret}"`, reason: 'local_ai_schema_invalid' },
      { raw: JSON.stringify({ ...base, extra: secret }), reason: 'local_ai_schema_invalid' },
      { raw: JSON.stringify(forgedKey), reason: 'local_ai_invalid_output' },
      { raw: JSON.stringify(forbiddenField), reason: 'local_ai_invalid_output' },
    ];
    for (const item of invalidOutputs) {
      const fixture = makeRuntime({
        stream: () =>
          chunkIterable(
            { type: 'text-delta', index: 0, text: item.raw },
            { type: 'finish', reason: { kind: 'stop' } },
          ),
      });
      const port = new DshLlmLocalAIPort(
        fixture.runtime,
        () => ({ provider: 'local-dsh', model: 'qwen-local' }),
        host,
      );
      const error = await captureError(port.summarize(summaryRequest(), makeContext(clock)));
      expect(error.safe.code).toBe('LOCAL_AI_UNAVAILABLE');
      expect(error.safe.retryable).toBe(true);
      expect(error.safe.details?.reason).toBe(item.reason);
      expect(JSON.stringify(error.safe)).not.toContain(secret);
    }
  });

  it('refuses to stream when the selected model is not listed or the catalog cannot be read', async () => {
    const clock = new FakeClock();
    const host = makeHost(clock);
    const unlisted = makeRuntime({
      stream: () => {
        throw new Error('stream must not be called');
      },
    });
    const unlistedPort = new DshLlmLocalAIPort(
      unlisted.runtime,
      () => ({ provider: 'local-dsh', model: 'missing-model' }),
      host,
    );
    const unlistedError = await captureError(unlistedPort.summarize(summaryRequest(), makeContext(clock)));
    expect(unlistedError.safe.code).toBe('LOCAL_AI_UNAVAILABLE');
    expect(unlistedError.safe.details?.reason).toBe('model_not_listed');
    expect(unlistedError.safe.retryable).toBe(false);
    expect(unlisted.streamCalls).toHaveLength(0);

    const secret = 'sk-catalog-secret';
    const broken = makeRuntime({ listModelsError: new Error(`catalog down ${secret}`) });
    const brokenPort = new DshLlmLocalAIPort(
      broken.runtime,
      () => ({ provider: 'local-dsh', model: 'qwen-local' }),
      host,
    );
    const brokenError = await captureError(brokenPort.summarize(summaryRequest(), makeContext(clock)));
    expect(brokenError.safe.details?.reason).toBe('catalog_failed');
    expect(brokenError.safe.retryable).toBe(true);
    expect(brokenError.safe.cause_code).toBe('Error');
    expect(JSON.stringify(brokenError.safe)).not.toContain(secret);
    expect(broken.streamCalls).toHaveLength(0);
  });

  it('maps error/aborted finishes to safe errors with failure-code retryability and no provider message leak', async () => {
    const clock = new FakeClock();
    const host = makeHost(clock);
    const secret = 'sk-live-provider-secret';
    const run = async (reason: DshLlmFinishReasonLike): Promise<AutomationError> => {
      const fixture = makeRuntime({
        stream: () =>
          chunkIterable({ type: 'text-delta', index: 0, text: 'partial' }, { type: 'finish', reason }),
      });
      const port = new DshLlmLocalAIPort(
        fixture.runtime,
        () => ({ provider: 'local-dsh', model: 'qwen-local' }),
        host,
      );
      return captureError(port.summarize(summaryRequest(), makeContext(clock)));
    };

    const rateLimited = await run({
      kind: 'error',
      failure: { code: 'RATE_LIMIT', status: 429, message: `quota ${secret}` },
    });
    expect(rateLimited.safe.code).toBe('LOCAL_AI_UNAVAILABLE');
    expect(rateLimited.safe.retryable).toBe(true);
    expect(rateLimited.safe.details).toMatchObject({
      reason: 'finish_error',
      finish_kind: 'error',
      failure_code: 'RATE_LIMIT',
      http_status: 429,
    });
    expect(JSON.stringify(rateLimited.safe)).not.toContain(secret);

    const auth = await run({ kind: 'error', failure: { code: 'AUTH', status: 401, message: secret } });
    expect(auth.safe.retryable).toBe(false);
    expect(auth.safe.details).toMatchObject({
      reason: 'finish_error',
      finish_kind: 'error',
      failure_code: 'AUTH',
      http_status: 401,
    });
    expect(JSON.stringify(auth.safe)).not.toContain(secret);

    const transport = await run({ kind: 'aborted', failure: { code: 'TRANSPORT', message: secret } });
    expect(transport.safe.retryable).toBe(true);
    expect(transport.safe.details).toMatchObject({
      reason: 'finish_aborted',
      finish_kind: 'aborted',
      failure_code: 'TRANSPORT',
    });

    const upstreamAborted = await run({
      kind: 'aborted',
      failure: { code: 'ABORTED', message: secret },
    });
    expect(upstreamAborted.safe.retryable).toBe(false);
    expect(upstreamAborted.safe.details).toMatchObject({
      reason: 'finish_aborted',
      finish_kind: 'aborted',
      failure_code: 'ABORTED',
    });

    const providerTimeout = await run({
      kind: 'error',
      failure: { code: 'TIMEOUT', message: secret },
    });
    expect(providerTimeout.safe.retryable).toBe(true);
    expect(providerTimeout.safe.details).toMatchObject({
      reason: 'timeout',
      finish_kind: 'error',
      failure_code: 'TIMEOUT',
    });
    expect(JSON.stringify(providerTimeout.safe)).not.toContain(secret);

    const malformed = await run({
      kind: 'error',
      failure: { code: `bad code ${secret}`, message: secret },
    });
    expect(malformed.safe.details?.reason).toBe('finish_error');
    expect(malformed.safe.details?.failure_code).toBeUndefined();
    expect(JSON.stringify(malformed.safe)).not.toContain(secret);
  });

  it('fails safely on no text, unexpected finish, missing finish and thrown stream errors', async () => {
    const clock = new FakeClock();
    const host = makeHost(clock);
    const secret = 'sk-stream-secret';
    const run = async (
      stream: (options: DshLlmStreamOptions) => AsyncIterable<DshLlmStreamChunk>,
    ): Promise<AutomationError> => {
      const fixture = makeRuntime({ stream });
      const port = new DshLlmLocalAIPort(
        fixture.runtime,
        () => ({ provider: 'local-dsh', model: 'qwen-local' }),
        host,
      );
      return captureError(port.summarize(summaryRequest(), makeContext(clock)));
    };

    const noText = await run(() =>
      chunkIterable(
        { type: 'reasoning-delta', index: 0, text: 'thinking only' },
        { type: 'usage', usage: { inputTokens: 3, outputTokens: 0 } },
        { type: 'finish', reason: { kind: 'stop' } },
      ),
    );
    expect(noText.safe.code).toBe('LOCAL_AI_UNAVAILABLE');
    expect(noText.safe.details?.reason).toBe('no_text');
    expect(noText.safe.retryable).toBe(true);

    const whitespace = await run(() =>
      chunkIterable(
        { type: 'text-delta', index: 0, text: '   \n' },
        { type: 'finish', reason: { kind: 'stop' } },
      ),
    );
    expect(whitespace.safe.details?.reason).toBe('no_text');

    const unexpected = await run(() =>
      chunkIterable(
        { type: 'text-delta', index: 0, text: 'partial' },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ),
    );
    expect(unexpected.safe.details).toMatchObject({
      reason: 'unexpected_finish',
      finish_kind: 'tool-calls',
    });
    expect(unexpected.safe.retryable).toBe(false);

    const incomplete = await run(() =>
      chunkIterable({ type: 'text-delta', index: 0, text: '{"schema_version":"1"' }),
    );
    expect(incomplete.safe.details?.reason).toBe('stream_incomplete');
    expect(incomplete.safe.retryable).toBe(true);

    const thrown = await run(() =>
      (async function* (): AsyncGenerator<DshLlmStreamChunk> {
        yield { type: 'text-delta', index: 0, text: 'partial' };
        throw new Error(`bridge exploded ${secret}`);
      })(),
    );
    expect(thrown.safe.details?.reason).toBe('inference_failed');
    expect(thrown.safe.retryable).toBe(false);
    expect(thrown.safe.cause_code).toBe('Error');
    expect(JSON.stringify(thrown.safe)).not.toContain(secret);
  });

  it('cancels the DSH stream with a non-retryable aborted error when the request signal aborts', async () => {
    const clock = new FakeClock();
    let capturedSignal: AbortSignal | undefined;
    const fixture = makeRuntime({
      stream: (options) =>
        (async function* (): AsyncGenerator<DshLlmStreamChunk> {
          capturedSignal = options.signal;
          yield { type: 'text-delta', index: 0, text: '{"schema_version":' };
          await new Promise<void>((resolve) => {
            if (options.signal.aborted) resolve();
            else options.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          yield {
            type: 'finish',
            reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'cancelled' } },
          };
        })(),
    });
    const port = new DshLlmLocalAIPort(
      fixture.runtime,
      () => ({ provider: 'local-dsh', model: 'qwen-local' }),
      makeHost(clock),
    );
    const controller = new AbortController();
    const pending = port.summarize(summaryRequest({}, controller.signal), makeContext(clock));
    await clock.flush();
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal?.aborted).toBe(false);
    controller.abort('operator cancelled');
    const error = await captureError(pending);
    expect(error.safe.code).toBe('LOCAL_AI_UNAVAILABLE');
    expect(error.safe.details?.reason).toBe('aborted');
    expect(error.safe.retryable).toBe(false);
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('aborts the DSH stream at the ctx deadline with a retryable timeout error', async () => {
    const clock = new FakeClock();
    let capturedSignal: AbortSignal | undefined;
    const fixture = makeRuntime({
      stream: (options) =>
        (async function* (): AsyncGenerator<DshLlmStreamChunk> {
          capturedSignal = options.signal;
          yield { type: 'text-delta', index: 0, text: '{"schema_version":' };
          await new Promise<void>((resolve) => {
            if (options.signal.aborted) resolve();
            else options.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          yield {
            type: 'finish',
            reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'deadline' } },
          };
        })(),
    });
    const port = new DshLlmLocalAIPort(
      fixture.runtime,
      () => ({ provider: 'local-dsh', model: 'qwen-local' }),
      makeHost(clock),
    );
    const pending = port.summarize(summaryRequest(), makeContext(clock, 500));
    await clock.flush();
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal?.aborted).toBe(false);
    await clock.advanceAsync(500);
    const error = await captureError(pending);
    expect(error.safe.code).toBe('LOCAL_AI_UNAVAILABLE');
    expect(error.safe.details?.reason).toBe('timeout');
    expect(error.safe.retryable).toBe(true);
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('does not start selection, catalog or stream work when the deadline has already elapsed', async () => {
    const clock = new FakeClock();
    const fixture = makeRuntime();
    let selectionCalls = 0;
    const port = new DshLlmLocalAIPort(
      fixture.runtime,
      () => {
        selectionCalls += 1;
        return { provider: 'local-dsh', model: 'qwen-local' };
      },
      makeHost(clock),
    );
    const error = await captureError(port.summarize(summaryRequest(), makeContext(clock, 0)));
    expect(error.safe.code).toBe('LOCAL_AI_UNAVAILABLE');
    expect(error.safe.details?.reason).toBe('timeout');
    expect(error.safe.retryable).toBe(true);
    expect(selectionCalls).toBe(0);
    expect(fixture.listModelCalls).toHaveLength(0);
    expect(fixture.streamCalls).toHaveLength(0);
  });
});

describe('DshLlmLocalAIPort vision route', () => {
  it('fails closed with vision_input_unsupported because a DSH ImageBlock needs a durable attachment reference', async () => {
    const clock = new FakeClock();
    const fixture = makeRuntime({
      models: {
        'local-dsh': [{ id: 'qwen-local' }, { id: 'vision-local', inputModalities: ['text', 'image'] }],
      },
      stream: () => {
        throw new Error('vision stream must not be called');
      },
    });
    const port = new DshLlmLocalAIPort(
      fixture.runtime,
      () => ({ provider: 'local-dsh', model: 'qwen-local', vision_model: 'vision-local' }),
      makeHost(clock),
    );
    const error = await captureError(port.extractText!(visionRequest(), makeContext(clock)));
    expect(error.safe.code).toBe('LOCAL_AI_UNAVAILABLE');
    expect(error.safe.retryable).toBe(false);
    expect(error.safe.message).toBe('DSH LLM 端口无法无损构造视觉输入');
    expect(error.safe.details?.reason).toBe('vision_input_unsupported');
    expect(JSON.stringify(error.safe)).not.toContain('c2FmZS1pbWFnZQ==');
    expect(fixture.listModelCalls).toEqual(['local-dsh']);
    expect(fixture.streamCalls).toHaveLength(0);
  });

  it('reports missing/unlisted vision models and falls back to the selected vision_model without streaming', async () => {
    const clock = new FakeClock();
    const host = makeHost(clock);
    const fixture = makeRuntime({
      stream: () => {
        throw new Error('vision stream must not be called');
      },
    });
    const withSelection = new DshLlmLocalAIPort(
      fixture.runtime,
      () => ({ provider: 'local-dsh', model: 'qwen-local', vision_model: 'vision-local' }),
      host,
    );

    const missing = await captureError(
      withSelection.extractText!(visionRequest({ vision_model: '' }), makeContext(clock)),
    );
    expect(missing.safe.details?.reason).toBe('vision_input_unsupported');

    const unlisted = await captureError(
      withSelection.extractText!(visionRequest({ vision_model: 'ghost-vl' }), makeContext(clock)),
    );
    expect(unlisted.safe.code).toBe('LOCAL_AI_UNAVAILABLE');
    expect(unlisted.safe.details?.reason).toBe('vision_model_not_listed');
    expect(unlisted.safe.retryable).toBe(false);

    const noVisionPort = new DshLlmLocalAIPort(
      fixture.runtime,
      () => ({ provider: 'local-dsh', model: 'qwen-local' }),
      host,
    );
    const absent = await captureError(
      noVisionPort.extractText!(visionRequest({ vision_model: '  ' }), makeContext(clock)),
    );
    expect(absent.safe.details?.reason).toBe('vision_model_not_configured');
    expect(absent.safe.retryable).toBe(false);
    expect(fixture.streamCalls).toHaveLength(0);
  });
});

describe('DshLlmLocalAIPort lifecycle', () => {
  it('treats unload and dispose as idempotent no-ops', async () => {
    const clock = new FakeClock();
    const fixture = makeRuntime();
    const port = new DshLlmLocalAIPort(
      fixture.runtime,
      () => ({ provider: 'local-dsh', model: 'qwen-local' }),
      makeHost(clock),
    );
    await expect(port.unload(makeContext(clock))).resolves.toBeUndefined();
    await expect(port.dispose()).resolves.toBeUndefined();
    await expect(port.dispose()).resolves.toBeUndefined();
  });
});
