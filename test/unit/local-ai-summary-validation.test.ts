import { describe, expect, it } from 'vitest';
import { validateOcrV1, validateSummaryV1 } from '../../src/optional/local-ai/service.js';

const allowed = new Set(['ck:1111111111111111', 'ck:2222222222222222']);
const valid = () => ({
  schema_version: '1',
  task: 'summarize',
  summary: '页面摘要',
  candidates: [
    {
      candidate_key: 'ck:1111111111111111',
      label: '欢迎使用',
      role: 'text',
      reason: '主要提示',
      confidence: 0.9,
    },
  ],
  confidence: 0.9,
  truncated: false,
  risk_notes: [] as string[],
});
const encode = (value: unknown) => JSON.stringify(value);

describe('validateSummaryV1 strict schema and injection defenses', () => {
  it('accepts a valid summary with optional candidate fields and normalizes it', () => {
    const result = validateSummaryV1(encode(valid()), allowed, 0.6);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toMatchObject({
        schema_version: '1',
        task: 'summarize',
        summary: '页面摘要',
        confidence: 0.9,
      });
      expect(result.value.candidates[0]).toEqual({
        candidate_key: 'ck:1111111111111111',
        label: '欢迎使用',
        role: 'text',
        reason: '主要提示',
        confidence: 0.9,
      });
      expect(Object.keys(result.value.candidates[0]!)).not.toContain('extra');
    }
    const minimal = valid();
    minimal.candidates = [{ candidate_key: 'ck:2222222222222222', label: '登录', role: 'button' }] as never;
    minimal.risk_notes = ['提示一', '提示二'];
    const minimalResult = validateSummaryV1(encode(minimal), allowed, 0.6);
    expect(minimalResult.ok).toBe(true);
    if (minimalResult.ok)
      expect(minimalResult.value.candidates[0]).toEqual({
        candidate_key: 'ck:2222222222222222',
        label: '登录',
        role: 'button',
      });
    const lowThreshold = validateSummaryV1(encode({ ...valid(), confidence: 0.5 }), allowed, 0.4);
    expect(lowThreshold.ok).toBe(true);
  });

  it.each([
    ['not-json', 'local_ai_schema_invalid'],
    ['null', 'local_ai_schema_invalid'],
    ['[]', 'local_ai_schema_invalid'],
    ['42', 'local_ai_schema_invalid'],
    ['"text"', 'local_ai_schema_invalid'],
  ])('rejects non-object JSON %s as schema invalid', (raw, reason) => {
    expect(validateSummaryV1(raw, allowed, 0.6)).toEqual({ ok: false, degraded: reason });
  });

  it('accepts only a whole-output JSON code fence around an otherwise strict summary', () => {
    const raw = encode(valid());
    for (const wrapped of [
      `\`\`\`json\n${raw}\n\`\`\``,
      `  \`\`\`\n${raw}\n\`\`\`  `,
      `\`\`\`JSON\r\n${raw}\r\n\`\`\``,
    ]) {
      const result = validateSummaryV1(wrapped, allowed, 0.6);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value.summary).toBe('页面摘要');
    }
    const rejected = [
      `\`\`\`javascript\n${raw}\n\`\`\``,
      `Here is JSON:\n\`\`\`json\n${raw}\n\`\`\``,
      `\`\`\`json\n${raw}\n\`\`\`\nextra`,
      `\`\`\`json\n${raw}`,
      `\`\`\`json\n${JSON.stringify({ ...valid(), extra: true })}\n\`\`\``,
      `\`\`\`json\n${JSON.stringify({ ...valid(), summary: 'x'.repeat(4001) })}\n\`\`\``,
    ];
    for (const candidate of rejected) {
      expect(validateSummaryV1(candidate, allowed, 0.6).ok).toBe(false);
    }
  });

  it('rejects missing/unknown root fields, wrong version/task, and malformed primitive fields', () => {
    const mutations: Array<(v: Record<string, unknown>) => void> = [
      (v) => delete v.summary,
      (v) => delete v.risk_notes,
      (v) => (v.extra = true),
      (v) => (v.schema_version = '2'),
      (v) => (v.task = 'act'),
      (v) => (v.summary = 5),
      (v) => (v.summary = 'x'.repeat(4001)),
      (v) => (v.truncated = 'no'),
      (v) => (v.confidence = 'high'),
      (v) => (v.confidence = -0.01),
      (v) => (v.confidence = 1.01),
      (v) => (v.risk_notes = 'none'),
      (v) => (v.risk_notes = Array.from({ length: 9 }, () => 'r')),
      (v) => (v.risk_notes = [5]),
      (v) => (v.risk_notes = ['x'.repeat(257)]),
      (v) => (v.candidates = 'none'),
      (v) =>
        (v.candidates = Array.from({ length: 21 }, () => ({
          candidate_key: 'ck:1111111111111111',
          label: 'a',
          role: 'text',
        }))),
    ];
    for (const mutate of mutations) {
      const value = valid() as Record<string, unknown>;
      mutate(value);
      expect(validateSummaryV1(encode(value), allowed, 0.6)).toEqual({
        ok: false,
        degraded: 'local_ai_schema_invalid',
      });
    }
  });

  it('rejects forbidden action/coordinate/owner fields at root, candidate, or nested depth as invalid output', () => {
    for (const [key, value] of [
      ['action', 'click'],
      ['x', 1],
      ['y', 2],
      ['bounds', { x: 1 }],
      ['coordinate', [1, 2]],
      ['coordinates', [1, 2]],
      ['cmd_id', 'c1'],
      ['lease_id', 'l1'],
      ['principal', 'p'],
      ['principal_id', 'p'],
      ['owner', 'u'],
      ['Action', 'click'],
    ] as const) {
      const atRoot = { ...valid(), [key]: value };
      // Root keys are a closed set, so a forbidden top-level key is rejected even earlier as schema-invalid.
      expect(validateSummaryV1(encode(atRoot), allowed, 0.6)).toEqual({
        ok: false,
        degraded: 'local_ai_schema_invalid',
      });
      const atCandidate = valid();
      atCandidate.candidates[0] = { ...atCandidate.candidates[0]!, [key]: value } as never;
      expect(validateSummaryV1(encode(atCandidate), allowed, 0.6)).toEqual({
        ok: false,
        degraded: 'local_ai_invalid_output',
      });
    }
    // Forbidden key nested inside an arbitrary candidate extension object is still detected before unknown-key rejection.
    const nested = {
      ...valid(),
      candidates: [
        {
          candidate_key: 'ck:1111111111111111',
          label: 'a',
          role: 'text',
          meta: { action: { nested: [{ action: 'click' }] } },
        },
      ],
    };
    expect(validateSummaryV1(encode(nested), allowed, 0.6)).toEqual({
      ok: false,
      degraded: 'local_ai_invalid_output',
    });
  });

  it('rejects malformed candidate entries, duplicate/foreign candidate keys and low confidence', () => {
    const badCandidates: unknown[] = [
      null,
      [],
      5,
      { candidate_key: 'ck:1111111111111111', label: 'a', role: 'text', extra: 1 },
      { candidate_key: 5, label: 'a', role: 'text' },
      { candidate_key: 'ck:1111111111111111', label: 5, role: 'text' },
      { candidate_key: 'ck:1111111111111111', label: 'a', role: 5 },
      { candidate_key: 'ck:1111111111111111', label: 'x'.repeat(257), role: 'text' },
      { candidate_key: 'ck:1111111111111111', label: 'a', role: 'x'.repeat(65) },
      { candidate_key: 'ck:1111111111111111', label: 'a', role: 'text', reason: 5 },
      { candidate_key: 'ck:1111111111111111', label: 'a', role: 'text', reason: 'x'.repeat(257) },
      { candidate_key: 'ck:1111111111111111', label: 'a', role: 'text', confidence: 'high' },
      { candidate_key: 'ck:1111111111111111', label: 'a', role: 'text', confidence: -1 },
      { candidate_key: 'ck:1111111111111111', label: 'a', role: 'text', confidence: 1.1 },
    ];
    for (const candidate of badCandidates) {
      const value = { ...valid(), candidates: [candidate] };
      expect(validateSummaryV1(encode(value), allowed, 0.6)).toEqual({
        ok: false,
        degraded: 'local_ai_schema_invalid',
      });
    }
    const foreign = {
      ...valid(),
      candidates: [{ candidate_key: 'ck:not-allowed', label: 'a', role: 'text' }],
    };
    expect(validateSummaryV1(encode(foreign), allowed, 0.6)).toEqual({
      ok: false,
      degraded: 'local_ai_invalid_output',
    });
    const duplicate = {
      ...valid(),
      candidates: [
        { candidate_key: 'ck:1111111111111111', label: 'a', role: 'text' },
        { candidate_key: 'ck:1111111111111111', label: 'b', role: 'text' },
      ],
    };
    expect(validateSummaryV1(encode(duplicate), allowed, 0.6)).toEqual({
      ok: false,
      degraded: 'local_ai_invalid_output',
    });
    const low = { ...valid(), confidence: 0.1 };
    expect(validateSummaryV1(encode(low), allowed, 0.6)).toEqual({
      ok: false,
      degraded: 'local_ai_low_confidence',
    });
  });
});

describe('validateOcrV1 strict OCR fallback schema', () => {
  const ocrValid = () => ({
    schema_version: '1',
    task: 'ocr',
    summary: '屏幕上可见登录按钮。',
    candidates: [{ label: '登录', role: 'button', reason: '主要操作', confidence: 0.9 }],
    confidence: 0.9,
    truncated: false,
    risk_notes: [] as string[],
  });

  it('accepts valid OCR output with and without optional candidate fields', () => {
    const full = validateOcrV1(encode(ocrValid()), 0.6);
    expect(full.ok).toBe(true);
    if (full.ok) {
      expect(full.value).toMatchObject({ schema_version: '1', task: 'ocr', confidence: 0.9 });
      expect(full.value.candidates[0]).toEqual({
        label: '登录',
        role: 'button',
        reason: '主要操作',
        confidence: 0.9,
      });
    }
    const minimal = { ...ocrValid(), candidates: [{ label: '登录', role: 'button' }] };
    const result = validateOcrV1(encode(minimal), 0.6);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.candidates[0]).toEqual({ label: '登录', role: 'button' });
    const threshold = { ...ocrValid(), confidence: 0.5 };
    expect(validateOcrV1(encode(threshold), 0.4).ok).toBe(true);
    const fenced = validateOcrV1(`\`\`\`json\n${encode(ocrValid())}\n\`\`\``, 0.6);
    expect(fenced.ok).toBe(true);
    if (fenced.ok) expect(fenced.value.candidates[0]?.label).toBe('登录');
  });

  it.each(['not-json', 'null', '[]', '42'])('rejects non-object/JSON OCR content %s', (raw) => {
    expect(validateOcrV1(raw, 0.6)).toEqual({ ok: false, degraded: 'local_ai_schema_invalid' });
  });

  it('rejects malformed root/candidate fields, foreign keys, forbidden fields and low confidence', () => {
    const rootMutations: Array<(v: Record<string, unknown>) => void> = [
      (v) => delete v.summary,
      (v) => delete v.risk_notes,
      (v) => (v.extra = true),
      (v) => (v.schema_version = '2'),
      (v) => (v.task = 'summarize'),
      (v) => (v.summary = 5),
      (v) => (v.summary = 'x'.repeat(4001)),
      (v) => (v.truncated = 'yes'),
      (v) => (v.confidence = 'high'),
      (v) => (v.confidence = -1),
      (v) => (v.confidence = 2),
      (v) => (v.risk_notes = 'x'),
      (v) => (v.risk_notes = Array.from({ length: 9 }, () => 'n')),
      (v) => (v.risk_notes = [5]),
      (v) => (v.risk_notes = ['x'.repeat(257)]),
      (v) => (v.candidates = 'x'),
      (v) => (v.candidates = Array.from({ length: 21 }, () => ({ label: 'a', role: 'text' }))),
      (v) => (v.candidates = [null]),
    ];
    for (const mutate of rootMutations) {
      const value = ocrValid() as Record<string, unknown>;
      mutate(value);
      expect(validateOcrV1(encode(value), 0.6)).toEqual({ ok: false, degraded: 'local_ai_schema_invalid' });
    }
    const badCandidates: unknown[] = [
      { label: 5, role: 'text' },
      { label: 'a', role: 5 },
      { label: 'x'.repeat(257), role: 'text' },
      { label: 'a', role: 'x'.repeat(65) },
      { label: 'a', role: 'text', reason: 5 },
      { label: 'a', role: 'text', reason: 'x'.repeat(257) },
      { label: 'a', role: 'text', confidence: 'high' },
      { label: 'a', role: 'text', confidence: -1 },
      { label: 'a', role: 'text', confidence: 2 },
      { label: 'a', role: 'text', candidate_key: 'ck:1111111111111111' },
    ];
    for (const candidate of badCandidates) {
      expect(validateOcrV1(encode({ ...ocrValid(), candidates: [candidate] }), 0.6)).toEqual({
        ok: false,
        degraded: 'local_ai_schema_invalid',
      });
    }
    const forbidden = {
      ...ocrValid(),
      candidates: [{ label: 'a', role: 'text', meta: { action: 'click' } }],
    };
    expect(validateOcrV1(encode(forbidden), 0.6)).toEqual({ ok: false, degraded: 'local_ai_invalid_output' });
    const forbiddenRoot = { ...ocrValid(), action: 'click' };
    expect(validateOcrV1(encode(forbiddenRoot), 0.6)).toEqual({
      ok: false,
      degraded: 'local_ai_schema_invalid',
    });
    const low = { ...ocrValid(), confidence: 0.1 };
    expect(validateOcrV1(encode(low), 0.6)).toEqual({ ok: false, degraded: 'local_ai_low_confidence' });
  });
});
