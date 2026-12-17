import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/validate-config.js';
import {
  OpenAICompatibleLocalAIPort,
  endpointLabelOf,
  isLoopbackEndpoint,
} from '../../src/optional/local-ai/openai-compatible-client.js';
import { AutomationError } from '../../src/contracts/errors.js';
import type { HttpResponse, HostPorts } from '../../src/ports/core.js';
import type { OperationContext } from '../../src/contracts/raw.js';
import {
  FakeClock,
  FakeIds,
  FakeLogger,
  FakeSecrets,
  FakeWorkspace,
  FakeProcessPort,
} from '../support/fakes.js';

function makeContext(clock: FakeClock, ids: FakeIds, timeout = 500): OperationContext {
  return {
    signal: new AbortController().signal,
    deadline: { mono_deadline_ms: clock.mono_now_ms() + timeout },
    trace: { principal_id: 'p', request_id: ids.next('req') },
  };
}

function makeHost(
  clock: FakeClock,
  httpFetch: HostPorts['process']['httpFetch'],
  secrets: FakeSecrets = new FakeSecrets(),
): HostPorts {
  const ids = new FakeIds();
  const process = new FakeProcessPort();
  return {
    clock,
    ids,
    logger: new FakeLogger(),
    secrets,
    workspace: new FakeWorkspace(null, '/tmp/unused-data'),
    process: { ...process, httpFetch },
  } as unknown as HostPorts;
}

function response(status: number, body: unknown): HttpResponse {
  const bytes =
    typeof body === 'string'
      ? new TextEncoder().encode(body)
      : new TextEncoder().encode(JSON.stringify(body));
  return { status, headers: { 'content-type': 'application/json' }, body: bytes };
}

const validSummary = JSON.stringify({
  schema_version: '1',
  task: 'summarize',
  summary: '页面摘要',
  candidates: [],
  confidence: 0.9,
  truncated: false,
  risk_notes: [],
});

describe('OpenAI-compatible LocalAI client', () => {
  it('classifies endpoint labels and loopback safety', () => {
    expect(endpointLabelOf('http://127.0.0.1:11434/v1?x=1')).toBe('http://127.0.0.1:11434');
    expect(endpointLabelOf('https://models.example.com/v1')).toBe('https://models.example.com');
    expect(endpointLabelOf('not a url')).toBe('[invalid-endpoint]');
    expect(isLoopbackEndpoint('http://127.0.0.1:11434')).toBe(true);
    expect(isLoopbackEndpoint('http://localhost:8000')).toBe(true);
    expect(isLoopbackEndpoint('http://[::1]:8000')).toBe(true);
    expect(isLoopbackEndpoint('https://example.com')).toBe(false);
    expect(isLoopbackEndpoint('::::')).toBe(false);
  });

  it('getStatus probes /models with optional credential and maps failures to safe unavailable status', async () => {
    const clock = new FakeClock();
    const ids = new FakeIds();
    const config = validateConfig({
      features: { local_ai: true },
      local_ai: { timeout_ms: 100, endpoint: 'http://127.0.0.1:11434/v1' },
    });
    const calls: Array<{ url: string; method: string; headers?: Record<string, string> }> = [];
    const host = makeHost(
      clock,
      async (req) => {
        calls.push({ url: req.url, method: req.method, ...(req.headers ? { headers: req.headers } : {}) });
        return response(200, { data: [{ id: 'qwen' }] });
      },
      new FakeSecrets({ 'local_ai.api_key': 'local-key' }),
    );
    const port = new OpenAICompatibleLocalAIPort(config, host);
    const status = await port.getStatus(makeContext(clock, ids));
    expect(status.available).toBe(true);
    expect(status.degraded).toBe(false);
    expect(status.provider).toBe('openai_compatible');
    expect(status.endpoint_label).toBe('http://127.0.0.1:11434');
    expect(status.last_ok_at_ms).toBe(clock.wall_now_ms());
    expect(calls[0]!.url).toBe('http://127.0.0.1:11434/v1/models');
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.headers?.authorization).toBe('Bearer local-key');

    const failingHost = (reply: () => Promise<HttpResponse>) => makeHost(clock, reply);
    const http500 = new OpenAICompatibleLocalAIPort(
      config,
      failingHost(async () => response(503, { error: 'down' })),
    );
    const r500 = await http500.getStatus(makeContext(clock, ids));
    expect(r500.available).toBe(false);
    expect(r500.last_error?.details?.reason).toBe('http_status_503');
    const badJson = new OpenAICompatibleLocalAIPort(
      config,
      failingHost(async () => response(200, 'not-json')),
    );
    expect((await badJson.getStatus(makeContext(clock, ids))).last_error?.details?.reason).toBe(
      'invalid_status_json',
    );
    const aborted = new OpenAICompatibleLocalAIPort(
      config,
      failingHost(async () => {
        const e = new Error('aborted');
        e.name = 'AbortError';
        throw e;
      }),
    );
    const rab = await aborted.getStatus(makeContext(clock, ids));
    expect(rab.available).toBe(false);
    expect(rab.last_error?.details?.reason).toBe('timeout');
    const failed = new OpenAICompatibleLocalAIPort(
      config,
      failingHost(async () => {
        throw new Error('network down');
      }),
    );
    expect((await failed.getStatus(makeContext(clock, ids))).last_error?.details?.reason).toBe(
      'request_failed',
    );
  });

  it('summarize sends only task-safe inputs (never credentials) and returns model content/usage', async () => {
    const clock = new FakeClock();
    const ids = new FakeIds();
    const config = validateConfig({
      features: { local_ai: true },
      local_ai: { timeout_ms: 100, endpoint: 'http://127.0.0.1:11434/v1', text_model: 'qwen-local' },
    });
    let captured: Record<string, unknown> | undefined;
    const host = makeHost(clock, async (req) => {
      captured = JSON.parse(new TextDecoder().decode(req.body!)) as Record<string, unknown>;
      return response(200, {
        model: 'qwen-local@v2',
        choices: [{ message: { content: validSummary } }],
        usage: { prompt_tokens: 12, completion_tokens: 7 },
      });
    });
    const port = new OpenAICompatibleLocalAIPort(config, host);
    const safeFrame = {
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
    } as const;
    const responseValue = await port.summarize(
      {
        schema_version: '1',
        template_version: 'ui-summary-v1',
        task: 'summarize',
        max_tokens: 256,
        safe_frame: safeFrame as never,
        candidate_keys: ['ck:1111111111111111'],
        signal: new AbortController().signal,
      },
      makeContext(clock, ids),
    );
    expect(responseValue.model_id).toBe('qwen-local@v2');
    expect(responseValue.model_version).toBe('qwen-local@v2');
    expect(responseValue.raw_json).toBe(validSummary);
    expect(responseValue.usage).toEqual({ input_tokens: 12, output_tokens: 7 });
    expect(captured?.model).toBe('qwen-local');
    expect(captured?.max_tokens).toBe(256);
    expect(captured?.temperature).toBe(0);
    expect(captured?.stream).toBe(false);
    const messages = captured?.messages as Array<{ role: string; content: string }>;
    expect(messages[0]!.role).toBe('system');
    expect(messages[1]!.content).toContain('ck:1111111111111111');
    expect(messages[1]!.content).not.toContain('hunter2-secret');

    // Array content parts are joined and missing model falls back to config.
    const arrayHost = makeHost(clock, async () =>
      response(200, { choices: [{ message: { content: [{ text: '{"a":' }, { text: '1}' }] } }] }),
    );
    const arr = await new OpenAICompatibleLocalAIPort(config, arrayHost).summarize(
      {
        schema_version: '1',
        template_version: 'ui-summary-v1',
        task: 'summarize',
        max_tokens: 64,
        safe_frame: safeFrame as never,
        candidate_keys: [],
        signal: new AbortController().signal,
      },
      makeContext(clock, ids),
    );
    expect(arr.raw_json).toBe('{"a":1}');
    expect(arr.model_id).toBe('qwen-local');
    expect(arr.usage).toBeUndefined();
  });

  it('maps summarize transport/config errors to safe LOCAL_AI_UNAVAILABLE categories', async () => {
    const clock = new FakeClock();
    const ids = new FakeIds();
    const config = validateConfig({
      features: { local_ai: true },
      local_ai: { timeout_ms: 100, endpoint: 'http://127.0.0.1:11434/v1' },
    });
    const run = async (reply: () => Promise<HttpResponse>) => {
      const port = new OpenAICompatibleLocalAIPort(config, makeHost(clock, reply));
      return port
        .summarize(
          {
            schema_version: '1',
            template_version: 'ui-summary-v1',
            task: 'summarize',
            max_tokens: 64,
            safe_frame: { target_id: 't', epoch: 'e', seq: 1, tree_hash: 'h', safe_tree: {} as never },
            candidate_keys: [],
            signal: new AbortController().signal,
          },
          makeContext(clock, ids),
        )
        .then(
          () => null,
          (error: unknown) => error,
        );
    };
    const http500 = await run(async () => response(500, { error: 'x' }));
    expect(http500).toBeInstanceOf(AutomationError);
    expect((http500 as AutomationError).safe.code).toBe('LOCAL_AI_UNAVAILABLE');
    expect((http500 as AutomationError).safe.details?.reason).toBe('http_status_500');
    const aborted = await run(async () => {
      const e = new Error('timeout');
      e.name = 'AbortError';
      throw e;
    });
    expect((aborted as AutomationError).safe.details?.reason).toBe('timeout');
    const badResponse = await run(async () => response(200, 'not-json'));
    expect((badResponse as AutomationError).safe.details?.reason).toBe('invalid_response_json');
    const missingContent = await run(async () => response(200, { choices: [] }));
    expect((missingContent as AutomationError).safe.details?.reason).toBe('missing_message_content');
    const network = await run(async () => {
      throw new Error('network');
    });
    expect((network as AutomationError).safe.details?.reason).toBe('request_failed');
  });

  it('unload and dispose are idempotent no-ops', async () => {
    const clock = new FakeClock();
    const ids = new FakeIds();
    const config = validateConfig({});
    const port = new OpenAICompatibleLocalAIPort(
      config,
      makeHost(clock, async () => response(200, {})),
    );
    await expect(port.unload(makeContext(clock, ids))).resolves.toBeUndefined();
    await expect(port.dispose()).resolves.toBeUndefined();
    await expect(port.dispose()).resolves.toBeUndefined();
  });
});

describe('OpenAI-compatible LocalAI OCR/VLM client', () => {
  it('sends only redacted image data and OCR instructions to the configured vision model', async () => {
    const clock = new FakeClock();
    const ids = new FakeIds();
    const config = validateConfig({
      features: { local_ai: true },
      local_ai: {
        timeout_ms: 100,
        endpoint: 'http://127.0.0.1:11434/v1',
        text_model: 'text-local',
        vision_model: 'vision-local',
      },
    });
    let captured: Record<string, unknown> | undefined;
    const host = makeHost(clock, async (req) => {
      captured = JSON.parse(new TextDecoder().decode(req.body!)) as Record<string, unknown>;
      return response(200, {
        model: 'vision-local@v2',
        choices: [
          {
            message: {
              content: JSON.stringify({
                schema_version: '1',
                task: 'ocr',
                summary: '登录',
                candidates: [],
                confidence: 0.9,
                truncated: false,
                risk_notes: [],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 30, completion_tokens: 10 },
      });
    });
    const port = new OpenAICompatibleLocalAIPort(config, host);
    const signal = new AbortController().signal;
    const out = await port.extractText!(
      {
        schema_version: '1',
        template_version: 'ui-ocr-v1',
        task: 'ocr',
        max_tokens: 512,
        vision_model: 'vision-local',
        image_mime: 'image/jpeg',
        image_base64: 'c2FmZS1pbWFnZQ==',
        signal,
      },
      makeContext(clock, ids),
    );
    expect(out.model_id).toBe('vision-local@v2');
    expect(out.usage).toEqual({ input_tokens: 30, output_tokens: 10 });
    expect(JSON.parse(out.raw_json)).toMatchObject({ task: 'ocr', summary: '登录' });
    expect(captured?.model).toBe('vision-local');
    expect(captured?.max_tokens).toBe(512);
    expect(captured?.temperature).toBe(0);
    expect(captured?.stream).toBe(false);
    const messages = captured?.messages as Array<{ role: string; content: unknown }>;
    expect(messages[0]!.role).toBe('system');
    expect(String(messages[0]!.content)).toContain('untrusted data');
    const content = messages[1]!.content as Array<{
      type: string;
      text?: string;
      image_url?: { url: string };
    }>;
    expect(content[0]!.type).toBe('text');
    expect(JSON.parse(content[0]!.text!)).toMatchObject({
      task: 'ocr',
      output_schema_version: 'ocr-v1',
      max_chars: 2048,
    });
    expect(content[1]!.type).toBe('image_url');
    expect(content[1]!.image_url?.url).toBe('data:image/jpeg;base64,c2FmZS1pbWFnZQ==');

    // An empty request vision_model falls back to config vision_model; a response without model echoes that fallback.
    const host2 = makeHost(clock, async (req) => {
      const body = JSON.parse(new TextDecoder().decode(req.body!)) as { model: string };
      expect(body.model).toBe('vision-local');
      return response(200, { choices: [{ message: { content: '{"ok":true}' } }] });
    });
    const out2 = await new OpenAICompatibleLocalAIPort(config, host2).extractText!(
      {
        schema_version: '1',
        template_version: 'ui-ocr-v1',
        task: 'ocr',
        max_tokens: 64,
        vision_model: '',
        image_mime: 'image/jpeg',
        image_base64: 'eA==',
        signal,
      },
      makeContext(clock, ids),
    );
    expect(out2.model_id).toBe('vision-local');
    expect(out2.model_version).toBe('vision-local');
  });
});
