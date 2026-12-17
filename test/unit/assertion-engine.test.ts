import { describe, expect, it } from 'vitest';
import type { RawNode, RawStructure } from '../../src/contracts/raw.js';
import type { Assertion, AssertionResult, CapabilityName } from '../../src/contracts/types.js';
import {
  AssertionEngine,
  type AssertionBatchResult,
  type EvaluateBatchOptions,
} from '../../src/core/assertion-engine.js';
import { sha256 } from '../../src/core/canonical.js';
import { ElementResolver, type StaticFrameRecord } from '../../src/core/element-resolver.js';
import { buildRefTable, normalizeStructure } from '../../src/core/normalize.js';
import { Redactor } from '../../src/core/redactor.js';
import { makeCapture, rawNode, rect } from '../support/core-fixtures.js';

const ALL_CAPS: CapabilityName[] = ['ui_tree', 'url', 'with_origin', 'foreground_app'];

function frameNodes(): RawNode[] {
  const noText = rawNode({
    node_id: 'n-notext',
    role: 'textbox',
    name: '仅名称',
    resource_id: 'input_noname',
    bounds: rect(0, 0, 10, 10),
    clickable: false,
  });
  delete noText.text;
  return [
    rawNode({
      node_id: 'n-btn',
      role: 'button',
      name: '登录按钮',
      text: '登录',
      resource_id: 'btn_login',
      bounds: rect(8, 8, 40, 20),
    }),
    rawNode({
      node_id: 'n-user',
      role: 'textbox',
      name: '用户名',
      resource_id: 'input_user',
      bounds: rect(8, 32, 40, 16),
      inputable: true,
    }),
    rawNode({
      node_id: 'n-pass',
      role: 'textbox',
      name: '密码',
      text: 'hunter2-secret',
      resource_id: 'input_pass',
      bounds: rect(8, 52, 40, 16),
      inputable: true,
      sensitive: true,
    }),
    rawNode({
      node_id: 'n-text',
      role: 'text',
      name: '提示',
      text: '欢迎使用',
      resource_id: 'txt_welcome',
      bounds: rect(8, 72, 48, 12),
      clickable: false,
    }),
    rawNode({
      node_id: 'n-nfd',
      role: 'text',
      name: 'nfd',
      text: '  cafe\u0301  ',
      resource_id: 'txt_nfd',
      bounds: rect(0, 0, 10, 10),
      clickable: false,
    }),
    rawNode({
      node_id: 'n-case',
      role: 'text',
      name: 'Case',
      text: 'Hello World',
      resource_id: 'txt_case',
      bounds: rect(0, 0, 10, 10),
      clickable: false,
    }),
    rawNode({
      node_id: 'n-dup1',
      role: 'text',
      name: '重复项',
      text: '重复项',
      resource_id: 'txt_dup1',
      bounds: rect(0, 0, 10, 10),
      clickable: false,
    }),
    rawNode({
      node_id: 'n-dup2',
      role: 'text',
      name: '重复项',
      text: '重复项',
      resource_id: 'txt_dup2',
      bounds: rect(0, 0, 10, 10),
      clickable: false,
    }),
    rawNode({
      node_id: 'n-hidden',
      role: 'button',
      name: '隐藏按钮',
      text: '隐藏',
      resource_id: 'btn_hidden',
      bounds: rect(0, 0, 10, 10),
      visible: false,
    }),
    rawNode({
      node_id: 'n-disabled',
      role: 'button',
      name: '禁用按钮',
      text: '禁用',
      resource_id: 'btn_disabled',
      bounds: rect(0, 0, 10, 10),
      enabled: false,
    }),
    rawNode({
      node_id: 'n-zero',
      role: 'button',
      name: '零尺寸',
      text: '零尺寸',
      resource_id: 'btn_zero',
      bounds: rect(0, 0, 0, 10),
    }),
    rawNode({
      node_id: 'n-container',
      role: 'group',
      name: '容器',
      text: '容器',
      resource_id: 'container',
      bounds: rect(0, 0, 60, 60),
      clickable: false,
    }),
    rawNode({
      node_id: 'n-child',
      parent_id: 'n-container',
      role: 'text',
      name: '子元素',
      text: '子元素',
      resource_id: 'child',
      bounds: rect(1, 1, 10, 10),
      clickable: false,
    }),
    rawNode({
      node_id: 'n-sibling',
      role: 'text',
      name: '兄弟',
      text: '兄弟',
      resource_id: 'sibling',
      bounds: rect(1, 1, 10, 10),
      clickable: false,
    }),
    noText,
  ];
}

interface FrameOptions {
  nodes?: RawNode[];
  frames?: RawStructure['frames'];
  facts?: RawStructure['facts'];
  seq?: number;
}

function makeFrame(opts: FrameOptions = {}): StaticFrameRecord {
  const seq = opts.seq ?? 1;
  const nodes = opts.nodes ?? frameNodes();
  const frames = opts.frames ?? [{ frame_path: ['main'], bounds: { x: 0, y: 0, w: 64, h: 96 } }];
  const facts = opts.facts ?? { foreground_app: 'com.example.app', device_pixel_ratio: 1 };
  const capture = makeCapture({ nodes, frames, facts, seq });
  const structure = capture.structure!;
  const redacted = new Redactor({ policyVersion: 'assert-test' }).redactCapture(capture, []);
  const normalized = normalizeStructure(structure, seq);
  const refs = buildRefTable(normalized.nodes, seq);
  const safeTree = redacted.safeTree!;
  const rawUrls = new Map<string, string>();
  for (const frame of frames) {
    if (frame.url !== undefined) rawUrls.set(frame.frame_path.join('\u0000'), frame.url);
  }
  if (facts.url !== undefined) rawUrls.set('main', facts.url);
  const foregroundApp = facts.foreground_app;
  return {
    targetId: 'android-fake-1',
    sessionId: 's-1',
    epoch: 'ep-1',
    seq,
    captureSeq: seq,
    artifactSeq: seq,
    reused: false,
    captureTs: 0,
    publishedAtMonoMs: 0,
    stableSinceMonoMs: 0,
    rawFingerprint: redacted.rawFingerprint ?? '',
    treeHash: redacted.treeHash ?? '',
    imageArtifact: 'artifact://test/frame',
    imageSha: 'sha256:test',
    imageMime: 'image/png',
    imageWidth: 64,
    imageHeight: 96,
    imageBytes: 128,
    geometryDigest: 'geo-test',
    coordinateModelId: 'cm-test',
    coordinateModel: {} as unknown as StaticFrameRecord['coordinateModel'],
    refByNodeId: refs.refByNodeId,
    nodeIdByRef: refs.nodeIdByRef,
    indexByRef: refs.indexByRef,
    nodes: normalized.nodes,
    nodesById: new Map(normalized.nodes.map((node) => [node.node_id, node])),
    safeTree,
    binding: {
      ref: '',
      target_id: 'android-fake-1',
      session_id: 's-1',
      epoch: 'ep-1',
      frame_seq: seq,
      tree_hash: safeTree.tree_hash,
    },
    luma: { width: 0, height: 0, spaceId: 'test.space', geometryDigest: 'geo-test', luma: new Uint8Array(0) },
    rawUrls,
    ...(typeof foregroundApp === 'string' ? { foregroundApp } : {}),
  };
}

const engine = new AssertionEngine(new ElementResolver());

function evaluate(
  frame: StaticFrameRecord,
  assertions: readonly Assertion[],
  overrides: Partial<Omit<EvaluateBatchOptions, 'assertions'>> = {},
): AssertionBatchResult {
  return engine.evaluate(frame, {
    assertions,
    continue_on_failure: true,
    capabilities: ALL_CAPS,
    ...overrides,
  });
}

function only(
  frame: StaticFrameRecord,
  assertion: Assertion,
  overrides: Partial<Omit<EvaluateBatchOptions, 'assertions'>> = {},
): AssertionResult {
  return evaluate(frame, [assertion], overrides).results[0]!;
}

function byId(value: string): NonNullable<Assertion['by']> {
  return { type: 'id', value };
}

describe('AssertionEngine batch metadata and failure continuation', () => {
  it('evaluates every item by default and reports counts and frame identity', () => {
    const frame = makeFrame();
    const assertions: Assertion[] = [
      { id: 'exists', that: 'element_exists', by: byId('btn_login') },
      { id: 'missing', that: 'element_exists', by: byId('nope') },
      { id: 'after', that: 'element_exists', by: byId('txt_welcome') },
    ];
    const result = evaluate(frame, assertions);
    expect(result.passed).toBe(false);
    expect(result.total).toBe(3);
    expect(result.passed_count).toBe(2);
    expect(result.failed_count).toBe(1);
    expect(result.error_count).toBe(0);
    expect(result.not_run_count).toBe(0);
    expect(result.eval_attempts).toBe(1);
    expect(result.elapsed_ms).toBe(0);
    expect(result.frame).toEqual({
      target_id: 'android-fake-1',
      session_id: 's-1',
      epoch: 'ep-1',
      seq: 1,
      tree_hash: frame.treeHash,
    });
    expect(result.results.map((item) => item.index)).toEqual([1, 2, 3]);
    expect(result.results.map((item) => item.id)).toEqual(['exists', 'missing', 'after']);
    expect(result.results.map((item) => item.passed)).toEqual([true, false, true]);
    expect(result.results.map((item) => item.reason)).toEqual(['ok', 'element_not_found', 'ok']);
    for (const item of result.results) {
      expect(item.frame_seq).toBe(1);
      expect(item.tree_hash).toBe(frame.treeHash);
    }
    expect(result.results[1]!.error_code).toBeUndefined();
  });

  it('stops after the first failure with continue_on_failure=false and fills not_run placeholders', () => {
    const frame = makeFrame();
    const result = evaluate(
      frame,
      [
        { id: 'ok', that: 'element_exists', by: byId('btn_login') },
        { id: 'bad', that: 'element_exists', by: byId('missing') },
        { id: 'skip1', that: 'element_enabled', by: byId('btn_login') },
        { id: 'skip2', that: 'foreground_app', expected: 'com.example.app' },
      ],
      { continue_on_failure: false },
    );
    expect(result.passed).toBe(false);
    expect(result.total).toBe(4);
    expect(result.passed_count).toBe(1);
    expect(result.failed_count).toBe(3);
    expect(result.error_count).toBe(0);
    expect(result.not_run_count).toBe(2);
    expect(result.results.map((item) => item.reason)).toEqual([
      'ok',
      'element_not_found',
      'not_run',
      'not_run',
    ]);
    for (const item of result.results.slice(2)) {
      expect(item.passed).toBe(false);
      expect(item.error_code).toBeUndefined();
      expect(item.frame_seq).toBe(1);
      expect(item.tree_hash).toBe(frame.treeHash);
    }
    expect(result.results[2]).toMatchObject({
      index: 3,
      id: 'skip1',
      that: 'element_enabled',
      passed: false,
      reason: 'not_run',
    });
  });

  it('counts technical failures and still skips remaining assertions when continue_on_failure=false', () => {
    const frame = makeFrame();
    const result = evaluate(
      frame,
      [
        { that: 'element_exists', by: byId('btn_login') },
        { that: 'element_exists', by: byId('btn_login') },
      ],
      { continue_on_failure: false, capabilities: [] },
    );
    expect(result.passed).toBe(false);
    expect(result.results[0]).toMatchObject({
      passed: false,
      reason: 'capability_unsupported',
      error_code: 'CAPABILITY_UNSUPPORTED',
    });
    expect(result.results[1]).toMatchObject({ passed: false, reason: 'not_run' });
    expect(result.error_count).toBe(1);
    expect(result.not_run_count).toBe(1);
    expect(result.failed_count).toBe(2);
  });

  it('reports technical failures as structured per-item results without throwing', () => {
    const frame = makeFrame();
    const assertions: Assertion[] = [
      { that: 'element_exists', by: byId('btn_login') },
      { that: 'element_not_exists', by: byId('nope') },
      { that: 'element_visible', by: byId('btn_login') },
      { that: 'element_enabled', by: byId('btn_login') },
      { that: 'text_equals', by: byId('txt_welcome'), expected: '欢迎使用' },
      { that: 'text_contains', by: byId('txt_welcome'), expected: '欢迎' },
      { that: 'count', by: byId('txt_welcome'), expected: 1 },
      { that: 'foreground_app', expected: 'com.example.app' },
      { that: 'url_matches', expected: 'https://*' },
    ];
    let result: AssertionBatchResult | null = null;
    expect(() => {
      result = evaluate(frame, assertions, { capabilities: [] });
    }).not.toThrow();
    expect(result).not.toBeNull();
    const batch = result!;
    expect(batch.total).toBe(9);
    expect(batch.passed_count).toBe(0);
    expect(batch.error_count).toBe(9);
    expect(batch.results.every((item) => item.passed === false)).toBe(true);
    expect(batch.results.every((item) => item.reason === 'capability_unsupported')).toBe(true);
    expect(batch.results.every((item) => item.error_code === 'CAPABILITY_UNSUPPORTED')).toBe(true);
    expect(batch.results.every((item) => item.frame_seq === 1 && item.tree_hash === frame.treeHash)).toBe(
      true,
    );
  });
});

describe('AssertionEngine element operators', () => {
  const frame = makeFrame();

  it('element_exists passes for one or more matches and fails without an error code', () => {
    const pass = only(frame, { id: 'e', that: 'element_exists', by: byId('btn_login') });
    expect(pass).toMatchObject({ passed: true, reason: 'ok', matched_count: 1, actual_summary: 1, id: 'e' });
    const textPass = only(frame, { that: 'element_exists', by: { type: 'text', value: '  cafe\u0301  ' } });
    expect(textPass).toMatchObject({ passed: true, reason: 'ok', matched_count: 1 });
    const multi = only(frame, { that: 'element_exists', by: { type: 'text', value: '重复项' } });
    expect(multi).toMatchObject({ passed: true, reason: 'ok', matched_count: 2, actual_summary: 2 });
    const fail = only(frame, { that: 'element_exists', by: byId('nope') });
    expect(fail).toMatchObject({
      passed: false,
      reason: 'element_not_found',
      matched_count: 0,
      actual_summary: 0,
    });
    expect(fail.error_code).toBeUndefined();
  });

  it('element_not_exists passes only when zero elements match', () => {
    expect(only(frame, { that: 'element_not_exists', by: byId('nope') })).toMatchObject({
      passed: true,
      reason: 'ok',
      matched_count: 0,
      actual_summary: 0,
    });
    const fail = only(frame, { that: 'element_not_exists', by: byId('btn_login') });
    expect(fail).toMatchObject({
      passed: false,
      reason: 'element_not_found',
      matched_count: 1,
      actual_summary: 1,
    });
    expect(fail.error_code).toBeUndefined();
  });

  it('element_visible requires visible=true and non-empty bounds', () => {
    expect(only(frame, { that: 'element_visible', by: byId('btn_login') })).toMatchObject({
      passed: true,
      reason: 'ok',
      matched_count: 1,
      actual_summary: 1,
    });
    const hidden = only(frame, { that: 'element_visible', by: byId('btn_hidden') });
    expect(hidden).toMatchObject({
      passed: false,
      reason: 'element_not_found',
      matched_count: 0,
      actual_summary: 0,
    });
    const zero = only(frame, { that: 'element_visible', by: byId('btn_zero') });
    expect(zero).toMatchObject({ passed: false, reason: 'element_not_found', matched_count: 0 });
    const roleVisible = only(frame, { that: 'element_visible', by: { type: 'role', value: 'button' } });
    // n-btn and n-disabled are visible with non-empty bounds; n-hidden is not visible and n-zero has zero width.
    expect(roleVisible).toMatchObject({ passed: true, matched_count: 2 });
  });

  it('element_enabled requires at least one enabled match and ignores visibility', () => {
    expect(only(frame, { that: 'element_enabled', by: byId('btn_login') })).toMatchObject({
      passed: true,
      reason: 'ok',
      matched_count: 1,
      actual_summary: 1,
    });
    const disabled = only(frame, { that: 'element_enabled', by: byId('btn_disabled') });
    expect(disabled).toMatchObject({
      passed: false,
      reason: 'element_not_found',
      matched_count: 0,
      actual_summary: 0,
    });
    // Hidden but enabled elements still count as enabled.
    expect(only(frame, { that: 'element_enabled', by: byId('btn_hidden') })).toMatchObject({
      passed: true,
      reason: 'ok',
      matched_count: 1,
    });
  });

  it('reports INVALID_ARGUMENT for a missing or invalid assertion locator without throwing', () => {
    const missingBy = only(frame, { that: 'element_exists' } as Assertion);
    expect(missingBy).toMatchObject({
      passed: false,
      reason: 'value_mismatch',
      error_code: 'INVALID_ARGUMENT',
    });
    const pointBy = only(frame, {
      that: 'element_exists',
      by: { type: 'point', x: 1, y: 2 } as unknown as NonNullable<Assertion['by']>,
    });
    expect(pointBy).toMatchObject({
      passed: false,
      reason: 'value_mismatch',
      error_code: 'INVALID_ARGUMENT',
    });
  });
});

describe('AssertionEngine text and count operators', () => {
  const frame = makeFrame();

  it('text_equals applies NFC normalization, trimming and default case sensitivity', () => {
    const pass = only(frame, { that: 'text_equals', by: byId('txt_welcome'), expected: '欢迎使用' });
    expect(pass).toMatchObject({
      passed: true,
      reason: 'ok',
      matched_count: 1,
      actual_summary: '欢迎使用',
      expected_digest: sha256('欢迎使用'),
    });
    expect(only(frame, { that: 'text_equals', by: byId('txt_nfd'), expected: 'café' })).toMatchObject({
      passed: true,
      actual_summary: 'café',
    });
    expect(only(frame, { that: 'text_equals', by: byId('txt_nfd'), expected: '  café  ' })).toMatchObject({
      passed: true,
    });

    const caseFail = only(frame, { that: 'text_equals', by: byId('txt_case'), expected: 'hello world' });
    expect(caseFail).toMatchObject({
      passed: false,
      reason: 'value_mismatch',
      actual_summary: 'Hello World',
      expected_digest: sha256('hello world'),
    });
    const insensitive = only(frame, {
      that: 'text_equals',
      by: byId('txt_case'),
      expected: 'hello world',
      case_sensitive: false,
    });
    expect(insensitive).toMatchObject({ passed: true, reason: 'ok', actual_summary: 'Hello World' });
    expect(insensitive.expected_digest).toBe(sha256('hello world'));
    const sensitiveDigest = only(frame, {
      that: 'text_equals',
      by: byId('txt_case'),
      expected: 'Hello World',
      case_sensitive: true,
    });
    expect(sensitiveDigest.expected_digest).toBe(sha256('Hello World'));

    // Falls back to the safe name when the node has no text.
    expect(only(frame, { that: 'text_equals', by: byId('input_noname'), expected: '仅名称' })).toMatchObject({
      passed: true,
      actual_summary: '仅名称',
    });
    expect(only(frame, { that: 'text_equals', by: byId('txt_welcome'), expected: '其他' })).toMatchObject({
      passed: false,
      reason: 'value_mismatch',
      actual_summary: '欢迎使用',
    });
  });

  it('text_contains supports case sensitivity, normalization and failure on empty expectations', () => {
    expect(only(frame, { that: 'text_contains', by: byId('txt_welcome'), expected: '欢迎' })).toMatchObject({
      passed: true,
      reason: 'ok',
      matched_count: 1,
      actual_summary: '欢迎使用',
    });
    expect(only(frame, { that: 'text_contains', by: byId('txt_nfd'), expected: '  café ' })).toMatchObject({
      passed: true,
    });
    expect(only(frame, { that: 'text_contains', by: byId('txt_case'), expected: 'WORLD' })).toMatchObject({
      passed: false,
      reason: 'value_mismatch',
    });
    expect(
      only(frame, { that: 'text_contains', by: byId('txt_case'), expected: 'WORLD', case_sensitive: false }),
    ).toMatchObject({ passed: true, reason: 'ok' });
    expect(only(frame, { that: 'text_contains', by: byId('txt_welcome'), expected: '不存在' })).toMatchObject(
      {
        passed: false,
        reason: 'value_mismatch',
      },
    );
    expect(only(frame, { that: 'text_contains', by: byId('txt_welcome'), expected: '' })).toMatchObject({
      passed: false,
      reason: 'value_mismatch',
    });
  });

  it('rejects text comparisons on sensitive nodes without leaking the secret', () => {
    const eq = only(frame, { that: 'text_equals', by: byId('input_pass'), expected: 'hunter2-secret' });
    expect(eq).toMatchObject({
      passed: false,
      reason: 'sensitive_value_redacted',
      matched_count: 1,
      actual_summary: '[REDACTED]',
    });
    const contains = only(frame, { that: 'text_contains', by: byId('input_pass'), expected: '[REDACTED]' });
    expect(contains).toMatchObject({
      passed: false,
      reason: 'sensitive_value_redacted',
      matched_count: 1,
      actual_summary: '[REDACTED]',
    });
    const serialized = JSON.stringify(
      evaluate(frame, [{ that: 'text_equals', by: byId('input_pass'), expected: 'hunter2-secret' }]),
    );
    expect(serialized).not.toContain('hunter2-secret');
    expect(serialized).toContain('[REDACTED]');
  });

  it('requires exactly one text match for both text operators', () => {
    for (const that of ['text_equals', 'text_contains'] as const) {
      const multi = only(frame, { that, by: { type: 'text', value: '重复项' }, expected: '重复项' });
      expect(multi).toMatchObject({
        passed: false,
        reason: 'match_count_not_one',
        matched_count: 2,
        actual_summary: null,
      });
      expect(multi.error_code).toBeUndefined();
      const zero = only(frame, { that, by: byId('nope'), expected: 'x' });
      expect(zero).toMatchObject({ passed: false, reason: 'match_count_not_one', matched_count: 0 });
    }
  });

  it('count supports eq/gte/lte/gt/lt, defaults to eq and requires an integer expectation', () => {
    const countBy = { type: 'text', value: '重复项' } as const;
    const cases: Array<[NonNullable<Assertion['op']>, number, boolean]> = [
      ['eq', 2, true],
      ['eq', 1, false],
      ['gte', 2, true],
      ['gte', 3, false],
      ['lte', 2, true],
      ['lte', 1, false],
      ['gt', 1, true],
      ['gt', 2, false],
      ['lt', 3, true],
      ['lt', 2, false],
    ];
    for (const [op, expected, pass] of cases) {
      const result = only(frame, { that: 'count', by: countBy, expected, op });
      expect(result.passed, `${op} ${expected}`).toBe(pass);
      expect(result.reason, `${op} ${expected}`).toBe(pass ? 'ok' : 'count_mismatch');
      expect(result.matched_count).toBe(2);
      expect(result.actual_summary).toBe(2);
      expect(result.expected_digest).toBe(sha256(String(expected)));
    }
    expect(only(frame, { that: 'count', by: byId('nope'), expected: 0 })).toMatchObject({
      passed: true,
      matched_count: 0,
      actual_summary: 0,
    });
    expect(only(frame, { that: 'count', by: byId('nope'), expected: 0, op: 'gt' })).toMatchObject({
      passed: false,
      reason: 'count_mismatch',
    });
    expect(only(frame, { that: 'count', by: countBy, expected: 2.5 })).toMatchObject({
      passed: false,
      reason: 'count_mismatch',
    });
  });
});

describe('AssertionEngine foreground_app and url_matches', () => {
  it('foreground_app compares the raw frame fact case-sensitively and reports mismatches', () => {
    const frame = makeFrame();
    const pass = only(frame, { that: 'foreground_app', expected: 'com.example.app' });
    expect(pass).toMatchObject({
      passed: true,
      reason: 'ok',
      actual_summary: 'com.example.app',
      expected_digest: sha256('com.example.app'),
    });
    expect(only(frame, { that: 'foreground_app', expected: 'com.other.app' })).toMatchObject({
      passed: false,
      reason: 'app_mismatch',
      actual_summary: 'com.example.app',
    });
    expect(only(frame, { that: 'foreground_app', expected: 'COM.EXAMPLE.APP' })).toMatchObject({
      passed: false,
      reason: 'app_mismatch',
    });
    const otherFrame = makeFrame({ facts: { foreground_app: 'com.example.other' } });
    expect(only(otherFrame, { that: 'foreground_app', expected: 'com.example.other' })).toMatchObject({
      passed: true,
    });
    const noFact = makeFrame({ facts: {} });
    expect(only(noFact, { that: 'foreground_app', expected: 'com.example.app' })).toMatchObject({
      passed: false,
      reason: 'app_mismatch',
      actual_summary: null,
    });
    const unsupported = only(
      frame,
      { that: 'foreground_app', expected: 'com.example.app' },
      { capabilities: ['ui_tree'] },
    );
    expect(unsupported).toMatchObject({
      passed: false,
      reason: 'capability_unsupported',
      error_code: 'CAPABILITY_UNSUPPORTED',
      actual_summary: null,
      expected_digest: sha256('com.example.app'),
    });
  });

  it('url_matches uses whole-string glob, evaluates raw URLs, and emits sanitized summaries', () => {
    const mainUrl = 'https://example.com/app/login?token=abc123&user=bob#frag';
    const iframeUrl = 'https://cdn.example.com/frame/inner?x=1';
    const urlFrame = makeFrame({
      frames: [
        { frame_path: ['main'], url: mainUrl, bounds: { x: 0, y: 0, w: 64, h: 96 } },
        { frame_path: ['main', 'iframe-0'], url: iframeUrl, bounds: { x: 0, y: 0, w: 32, h: 32 } },
      ],
      facts: { foreground_app: 'com.example.app', url: mainUrl },
    });
    const wildcard = only(urlFrame, { that: 'url_matches', expected: 'https://example.com/app/*' });
    expect(wildcard).toMatchObject({
      passed: true,
      reason: 'ok',
      actual_summary: 'https://example.com/app/login?token=[REDACTED]&user=[REDACTED]',
      expected_digest: sha256('https://example.com/app/*'),
    });
    expect(JSON.stringify(wildcard)).not.toContain('abc123');
    expect(JSON.stringify(wildcard)).not.toContain('bob');
    expect(JSON.stringify(wildcard)).not.toContain('frag');
    expect(only(urlFrame, { that: 'url_matches', expected: '*' })).toMatchObject({
      passed: true,
      reason: 'ok',
    });
    expect(only(urlFrame, { that: 'url_matches', expected: 'https://example.com/*' })).toMatchObject({
      passed: true,
    });
    // Literal query metacharacters are matched literally against the raw URL.
    expect(only(urlFrame, { that: 'url_matches', expected: mainUrl })).toMatchObject({
      passed: true,
      reason: 'ok',
    });
    expect(only(urlFrame, { that: 'url_matches', expected: 'https://example.com/app/login' })).toMatchObject({
      passed: false,
      reason: 'url_mismatch',
    });
    const mismatch = only(urlFrame, { that: 'url_matches', expected: 'https://example.com/other/*' });
    expect(mismatch).toMatchObject({
      passed: false,
      reason: 'url_mismatch',
      actual_summary: 'https://example.com/app/login?token=[REDACTED]&user=[REDACTED]',
    });
    expect(only(urlFrame, { that: 'url_matches', expected: 'https://example.com/*?*' })).toMatchObject({
      passed: true,
    });

    expect(
      only(urlFrame, {
        that: 'url_matches',
        expected: 'https://cdn.example.com/frame/*',
        frame_path: ['main', 'iframe-0'],
      }),
    ).toMatchObject({
      passed: true,
      reason: 'ok',
      actual_summary: 'https://cdn.example.com/frame/inner?x=[REDACTED]',
    });
    const missingFrame = only(urlFrame, {
      that: 'url_matches',
      expected: 'https://*',
      frame_path: ['main', 'iframe-9'],
    });
    expect(missingFrame).toMatchObject({
      passed: false,
      reason: 'frame_not_found',
      error_code: 'ELEMENT_NOT_FOUND',
      actual_summary: null,
    });
  });

  it('url_matches reports capability failures, about:blank and over-long URLs', () => {
    const urlFrame = makeFrame({
      frames: [{ frame_path: ['main'], url: 'https://example.com/a', bounds: { x: 0, y: 0, w: 64, h: 96 } }],
      facts: { foreground_app: 'com.example.app', url: 'https://example.com/a' },
    });
    for (const capabilities of [['url'], ['with_origin'], ['ui_tree']] as CapabilityName[][]) {
      const result = only(urlFrame, { that: 'url_matches', expected: 'https://*' }, { capabilities });
      expect(result).toMatchObject({
        passed: false,
        reason: 'capability_unsupported',
        error_code: 'CAPABILITY_UNSUPPORTED',
        actual_summary: null,
      });
      expect(result.expected_digest).toBe(sha256('https://*'));
    }
    const blank = makeFrame({
      frames: [{ frame_path: ['main'], url: 'about:blank', bounds: { x: 0, y: 0, w: 64, h: 96 } }],
      facts: { foreground_app: 'com.example.app', url: 'about:blank' },
    });
    expect(only(blank, { that: 'url_matches', expected: 'about:blank' })).toMatchObject({
      passed: true,
      actual_summary: 'about:blank',
    });
    const longUrl = `https://example.com/${'a'.repeat(8_200)}`;
    const longFrame = makeFrame({
      frames: [{ frame_path: ['main'], url: longUrl, bounds: { x: 0, y: 0, w: 64, h: 96 } }],
      facts: { foreground_app: 'com.example.app', url: longUrl },
    });
    const tooLong = only(longFrame, { that: 'url_matches', expected: '*' });
    expect(tooLong).toMatchObject({ passed: false, reason: 'url_too_long' });
    expect(tooLong.error_code).toBeUndefined();
    expect(typeof tooLong.actual_summary).toBe('string');
    expect((tooLong.actual_summary as string).length).toBeLessThanOrEqual(512);
    expect(tooLong.actual_summary).not.toContain('a'.repeat(600));
    expect(tooLong.expected_digest).toBe(sha256('*'));
  });
});

describe('AssertionEngine refs, within and frame context', () => {
  it('treats stale refs and stale within refs as per-item STALE_REF errors', () => {
    const frame = makeFrame();
    const stale = only(frame, { that: 'element_exists', by: { type: 'ref', value: 'e99-99' } });
    expect(stale).toMatchObject({
      passed: false,
      reason: 'stale_ref',
      error_code: 'STALE_REF',
      matched_count: 0,
    });
    expect(stale.actual_summary).toBeUndefined();
    const staleWithin = only(frame, {
      that: 'element_exists',
      by: byId('child'),
      within: 'e99-99',
    });
    expect(staleWithin).toMatchObject({
      passed: false,
      reason: 'stale_ref',
      error_code: 'STALE_REF',
      matched_count: 0,
    });
    // Continue-on-failure keeps going after a technical stale-ref failure.
    const batch = evaluate(frame, [
      { that: 'element_exists', by: { type: 'ref', value: 'e99-99' } },
      { that: 'element_exists', by: byId('btn_login') },
    ]);
    expect(batch.passed).toBe(false);
    expect(batch.error_count).toBe(1);
    expect(batch.results[1]).toMatchObject({ passed: true, reason: 'ok' });
  });

  it('resolves current refs and rejects ref/frame_path conflicts as INVALID_ARGUMENT', () => {
    const frame = makeFrame();
    const ref = frame.refByNodeId.get('n-text')!;
    expect(only(frame, { that: 'element_exists', by: { type: 'ref', value: ref } })).toMatchObject({
      passed: true,
      reason: 'ok',
      matched_count: 1,
    });
    expect(
      only(frame, { that: 'text_equals', by: { type: 'ref', value: ref }, expected: '欢迎使用' }),
    ).toMatchObject({
      passed: true,
      actual_summary: '欢迎使用',
    });
    const conflicting = only(frame, {
      that: 'element_exists',
      by: { type: 'ref', value: ref },
      frame_path: ['main', 'iframe-0'],
    });
    expect(conflicting).toMatchObject({
      passed: false,
      reason: 'value_mismatch',
      error_code: 'INVALID_ARGUMENT',
    });
  });

  it('restricts matches to descendants when within is given', () => {
    const frame = makeFrame();
    const containerRef = frame.refByNodeId.get('n-container')!;
    expect(only(frame, { that: 'element_exists', by: byId('child'), within: containerRef })).toMatchObject({
      passed: true,
      matched_count: 1,
    });
    expect(only(frame, { that: 'element_exists', by: byId('sibling'), within: containerRef })).toMatchObject({
      passed: false,
      reason: 'element_not_found',
      matched_count: 0,
    });
    expect(
      only(frame, { that: 'count', by: byId('child'), within: containerRef, expected: 1 }),
    ).toMatchObject({
      passed: true,
      matched_count: 1,
    });
  });

  it('selects the asserted frame_path before the batch frame_path and defaults to main', () => {
    const nodes = [
      ...frameNodes(),
      rawNode({
        node_id: 'n-iframe',
        frame_path: ['main', 'iframe-0'],
        role: 'text',
        name: 'iframe text',
        text: 'iframe text',
        resource_id: 'iframe_node',
        bounds: rect(1, 1, 20, 10),
        clickable: false,
      }),
    ];
    const frames: RawStructure['frames'] = [
      { frame_path: ['main'], name: 'main-frame', bounds: { x: 0, y: 0, w: 64, h: 96 } },
      { frame_path: ['main', 'iframe-0'], name: 'iframe', bounds: { x: 0, y: 0, w: 32, h: 32 } },
    ];
    const frame = makeFrame({ nodes, frames });
    expect(only(frame, { that: 'element_exists', by: byId('iframe_node') })).toMatchObject({
      passed: false,
      reason: 'element_not_found',
    });
    expect(
      only(frame, { that: 'element_exists', by: byId('iframe_node'), frame_path: ['main', 'iframe-0'] }),
    ).toMatchObject({ passed: true, matched_count: 1 });
    // Batch frame_path is the default frame for assertions without an override.
    expect(
      only(frame, { that: 'element_exists', by: byId('iframe_node') }, { frame_path: ['main', 'iframe-0'] }),
    ).toMatchObject({ passed: true, matched_count: 1 });
    expect(
      only(
        frame,
        { that: 'element_exists', by: byId('iframe_node'), frame_path: ['main'] },
        { frame_path: ['main', 'iframe-0'] },
      ),
    ).toMatchObject({ passed: false, reason: 'element_not_found' });
    expect(only(frame, { that: 'element_exists', by: byId('btn_login') })).toMatchObject({
      passed: true,
      matched_count: 1,
    });
  });

  it('evaluates the same immutable frame deterministically across repeated calls', () => {
    const frame = makeFrame();
    const assertions: Assertion[] = [
      { that: 'element_exists', by: byId('btn_login') },
      { that: 'text_equals', by: byId('txt_welcome'), expected: '欢迎使用' },
      { that: 'count', by: { type: 'text', value: '重复项' }, expected: 2, op: 'eq' },
      { that: 'foreground_app', expected: 'com.example.app' },
    ];
    const first = evaluate(frame, assertions);
    const second = evaluate(frame, assertions);
    expect(second).toEqual(first);
    expect(first.passed).toBe(true);
    expect(first.passed_count).toBe(4);
    expect(first.failed_count).toBe(0);
  });
});
