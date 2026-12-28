import { describe, expect, it } from 'vitest';
import { REDACTION_TEXT } from '../../src/contracts/constants.js';
import { AutomationError } from '../../src/contracts/errors.js';
import type { RawImage, RawNode } from '../../src/contracts/raw.js';
import { sha256, sha256Hex, sha256Jcs, maskSecretsInText } from '../../src/core/canonical.js';
import { InputValueRegistry } from '../../src/core/input-registry.js';
import { decodeImage } from '../../src/core/image-codec.js';
import { Redactor, roundRect, type SensitivePattern } from '../../src/core/redactor.js';
import { TEST_SPACE, makeCapture, makeRawImage, rawNode, rect } from '../support/core-fixtures.js';

const POLICY = 'redact-v1-test';

function makeRedactor(patterns?: readonly SensitivePattern[]): Redactor {
  return new Redactor({ policyVersion: POLICY, ...(patterns !== undefined ? { patterns } : {}) });
}

function redactionFailure(fn: () => unknown): AutomationError {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(AutomationError);
  const error = thrown as AutomationError;
  expect(error.safe.code).toBe('REDACTION_FAILED');
  expect(error.safe.retryable).toBe(false);
  return error;
}

function pixel(rgba: Uint8Array, width: number, x: number, y: number): [number, number, number] {
  const i = (y * width + x) * 4;
  return [rgba[i]!, rgba[i + 1]!, rgba[i + 2]!];
}

function twoColorRgba(width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const left = x < width / 2;
      rgba[i] = left ? 230 : 20;
      rgba[i + 1] = left ? 30 : 40;
      rgba[i + 2] = left ? 30 : 220;
      rgba[i + 3] = 255;
    }
  }
  return rgba;
}

describe('Redactor built-in and custom text rules', () => {
  it('never emits text or name from a sensitive node and counts the masks', () => {
    const nodes: RawNode[] = [
      rawNode({
        node_id: 'n-pass',
        role: 'textbox',
        name: '密码',
        text: 'hunter2-secret',
        resource_id: 'input_pass',
        bounds: rect(8, 8, 40, 16),
        sensitive: true,
        inputable: true,
      }),
      rawNode({ node_id: 'n-text', name: '提示', text: '欢迎使用', bounds: rect(8, 40, 48, 12) }),
    ];
    const result = makeRedactor().redactCapture(makeCapture({ nodes }), []);
    expect(result.safeTree).not.toBeNull();
    const tree = result.safeTree!;
    expect(tree.nodes[0]).toMatchObject({
      role: 'textbox',
      name: REDACTION_TEXT,
      text_masked: REDACTION_TEXT,
      resource_id: REDACTION_TEXT,
      sensitive: true,
      bounds_rounded: { x: 8, y: 8, w: 40, h: 16 },
    });
    expect(tree.nodes[1]).toMatchObject({ name: '提示', text_masked: '欢迎使用', sensitive: false });
    expect(result.redaction).toEqual({
      applied: true,
      policy_version: POLICY,
      text_masks: 2,
      image_masks: 0,
    });
    expect(tree.redaction).toEqual(result.redaction);
    expect(result.nodeOrder).toEqual(['n-pass', 'n-text']);
    expect(result.treeHash).toBe(tree.tree_hash);
    expect(result.safeTree).not.toBeNull();
    const serialized = JSON.stringify(result.safeTree);
    expect(serialized).not.toContain('hunter2-secret');
    expect(serialized).not.toContain('input_pass');
    expect(serialized).toContain(REDACTION_TEXT);
  });

  it('redacts built-in bearer, basic, JWT, API key, query, card, id and labeled secret patterns', () => {
    const redactor = makeRedactor();
    const cases: Array<[string, string]> = [
      ['Authorization: Bearer abcdefghijklmnop', 'abcdefghijklmnop'],
      ['Proxy-Authorization: Basic dXNlcm5hbWU6cGFzc3dvcmQ=', 'dXNlcm5hbWU6cGFzc3dvcmQ='],
      ['Cookie: sessionid=topsecret123; Path=/', 'topsecret123'],
      ['Bearer abcdefgh1234', 'abcdefgh1234'],
      ['Basic dXNlcm5hbWU6cGFzc3dvcmQ=', 'dXNlcm5hbWU6cGFzc3dvcmQ='],
      [
        'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
        'eyJhbGciOiJIUzI1NiJ9',
      ],
      ['sk-abcdefgh12345678', 'sk-abcdefgh12345678'],
      ['AKIAABCDEFGHIJKLMNOP', 'AKIAABCDEFGHIJKLMNOP'],
      ['AIzaSyA1234567890abcdefghijklmnop', 'AIzaSyA1234567890abcdefghijklmnop'],
      ['ghp_abcdefghijklmnopqrstuvwxyz', 'ghp_abcdefghijklmnopqrstuvwxyz'],
      ['xoxb-1234567890-abcdefghij', 'xoxb-1234567890-abcdefghij'],
      ['https://api.test/v1?token=abc123&user=bob', 'abc123'],
      ['https://api.test/v1?access_token=refreshme&password=pw123&session=abc', 'refreshme'],
      ['6222021234567890', '6222021234567890'],
      ['卡号 6222 0212 3456 7890', '6222 0212 3456 7890'],
      ['110101199003071234', '110101199003071234'],
      ['11010119900307123X', '11010119900307123X'],
      ['登录密码：hunter2', 'hunter2'],
      ['password = s3cr3t', 's3cr3t'],
      ['口令=abc123', 'abc123'],
      ['验证码: 654321', '654321'],
      ['otp:123456', '123456'],
    ];
    for (const [input, forbidden] of cases) {
      const out = redactor.redactText(input);
      expect(out.text, input).not.toContain(forbidden);
      expect(out.text, input).toContain(REDACTION_TEXT);
      expect(out.masks, input).toBeGreaterThanOrEqual(1);
    }
    expect(redactor.redactText('卡号 6222 0212 3456 7890').text).toBe(`卡号 ${REDACTION_TEXT}`);
    expect(redactor.redactText('登录密码：hunter2').text).toBe(`登录${REDACTION_TEXT}`);
    expect(redactor.redactText('Bearer abcdefgh1234').text).toBe(REDACTION_TEXT);
    expect(redactor.redactText('Bearer abcdefgh1234 and Bearer zyxwvuts9876').text).toBe(
      `${REDACTION_TEXT} and ${REDACTION_TEXT}`,
    );
    expect(redactor.redactText('Bearer abcdefgh1234 and Bearer zyxwvuts9876').masks).toBe(2);
  });

  it('leaves ordinary text unchanged with zero masks', () => {
    const out = makeRedactor().redactText('普通文本 hello 123');
    expect(out).toEqual({ text: '普通文本 hello 123', masks: 0 });
    expect(makeRedactor().redactText('').text).toBe('');
  });

  it('truncates long input to the 64 KiB match limit', () => {
    const marker = 'TAIL_SECRET_MARKER';
    const long = 'a'.repeat(65_535) + marker;
    const out = makeRedactor().redactText(long);
    expect(out.text).toHaveLength(65_536);
    expect(out.text).not.toContain(marker);
    expect(out.text).not.toContain('TAIL_SECRET');
    const exact = 'a'.repeat(65_536);
    expect(makeRedactor().redactText(exact).text).toHaveLength(65_536);
  });

  it('applies operator sensitive_patterns in order with optional case-insensitive flag', () => {
    const redactor = makeRedactor([{ name: 'employee', pattern: 'EMP-[0-9]{4}' }]);
    const out = redactor.redactText('员工 EMP-1234 与 EMP-9999');
    expect(out).toEqual({ text: `员工 ${REDACTION_TEXT} 与 ${REDACTION_TEXT}`, masks: 2 });
    expect(redactor.redactText('emp-1234')).toEqual({ text: 'emp-1234', masks: 0 });
    const insensitive = makeRedactor([{ name: 'employee', pattern: 'EMP-[0-9]{4}', flags: 'i' }]);
    expect(insensitive.redactText('emp-1234')).toEqual({ text: REDACTION_TEXT, masks: 1 });
    expect(insensitive.redactText('Emp-1234 and EMP-0000')).toEqual({
      text: `${REDACTION_TEXT} and ${REDACTION_TEXT}`,
      masks: 2,
    });
    // Hard built-in rules stay active together with operator patterns.
    expect(insensitive.redactText('Bearer abcdefgh1234 emp-1234')).toEqual({
      text: `${REDACTION_TEXT} ${REDACTION_TEXT}`,
      masks: 2,
    });
  });

  it('throws REDACTION_FAILED when an operator pattern cannot compile', () => {
    const error = redactionFailure(() => makeRedactor([{ name: 'broken', pattern: '(' }]));
    expect(error.safe.details).toEqual({ reason: 'pattern_compile_failed' });
    expect(error.message).toBe('脱敏规则编译失败');
  });
});

describe('maskSecretsInText and InputValueRegistry', () => {
  it('masks every occurrence of every non-empty secret, longest first', () => {
    expect(maskSecretsInText('tok-tok-TOK', ['tok'])).toEqual({
      text: `${REDACTION_TEXT}-${REDACTION_TEXT}-TOK`,
      count: 2,
    });
    expect(maskSecretsInText('a a a', ['a'])).toEqual({
      text: `${REDACTION_TEXT} ${REDACTION_TEXT} ${REDACTION_TEXT}`,
      count: 3,
    });
    expect(maskSecretsInText('abcabc', ['abc', 'abc'])).toEqual({
      text: `${REDACTION_TEXT}${REDACTION_TEXT}`,
      count: 2,
    });
    expect(maskSecretsInText('aaaa', ['aa'])).toEqual({
      text: `${REDACTION_TEXT}${REDACTION_TEXT}`,
      count: 2,
    });
    expect(maskSecretsInText('abcdef', ['abc', 'abcdef'])).toEqual({ text: REDACTION_TEXT, count: 1 });
    expect(maskSecretsInText('abcdef', ['bcdef', 'abc'])).toEqual({ text: `a${REDACTION_TEXT}`, count: 1 });
    expect(maskSecretsInText('unchanged', [])).toEqual({ text: 'unchanged', count: 0 });
    expect(maskSecretsInText('unchanged', ['', ''])).toEqual({ text: 'unchanged', count: 0 });
    expect(maskSecretsInText('missing', ['absent', 'nope'])).toEqual({ text: 'missing', count: 0 });
  });

  it('keeps earlier redaction markers intact when a shorter secret is an uppercase letter (known defect)', () => {
    // DEFECT: maskSecretsInText inserts [REDACTED] into the mutable result and
    // then searches that same result for later (shorter) secrets. A secret such
    // as "A" matches inside the marker text and corrupts it.
    expect(maskSecretsInText('topsecret and A', ['topsecret', 'A'])).toEqual({
      text: `${REDACTION_TEXT} and ${REDACTION_TEXT}`,
      count: 2,
    });
    expect(maskSecretsInText('my token and A', ['token', 'A'])).toEqual({
      text: `my ${REDACTION_TEXT} and ${REDACTION_TEXT}`,
      count: 2,
    });
  });

  it('registers non-empty input values per session and produces stable non-reversible digests', () => {
    const registry = new InputValueRegistry();
    expect(registry.valuesFor('s-1')).toEqual([]);
    expect(registry.count('s-1')).toBe(0);
    registry.register('s-1', '');
    expect(registry.count('s-1')).toBe(0);
    registry.register('s-1', 'alpha-value');
    registry.register('s-1', 'alpha-value');
    registry.register('s-1', 'beta-value');
    registry.register('s-2', 'other-session');
    expect(registry.valuesFor('s-1')).toEqual(['alpha-value', 'beta-value']);
    expect(registry.count('s-1')).toBe(2);
    expect(registry.valuesFor('s-2')).toEqual(['other-session']);
    expect(registry.count('s-2')).toBe(1);
    expect(registry.digestFor('s-1', 'alpha-value')).toBe(sha256Hex('s-1\u0000alpha-value'));
    expect(registry.digestFor('s-1', 'alpha-value')).not.toBe(registry.digestFor('s-2', 'alpha-value'));
    expect(registry.digestFor('s-1', 'alpha-value')).toMatch(/^[0-9a-f]{64}$/);
    expect(registry.digestFor('s-1', 'alpha-value')).not.toContain('alpha-value');
    registry.clear('s-1');
    expect(registry.count('s-1')).toBe(0);
    expect(registry.count('s-2')).toBe(1);
    registry.clearAll();
    expect(registry.count('s-2')).toBe(0);
  });

  it('tracks sensitive input targets by node id or locator within the same session and frame', () => {
    const registry = new InputValueRegistry();
    registry.register('s-1', 'v1', { frame_path: ['main'], node_id: 'n-input' });
    registry.register('s-1', 'v2', { frame_path: ['main'], locator: { type: 'id', value: 'resource-2' } });
    const nodeById = rawNode({ node_id: 'n-input', locator: { type: 'id', value: 'other' } });
    const nodeByLocator = rawNode({ node_id: 'n-other', locator: { type: 'id', value: 'resource-2' } });
    expect(registry.isTargetSensitive('s-1', nodeById)).toBe(true);
    expect(registry.isTargetSensitive('s-1', nodeByLocator)).toBe(true);
    expect(
      registry.isTargetSensitive('s-1', rawNode({ node_id: 'n-input', frame_path: ['main', 'iframe-0'] })),
    ).toBe(false);
    expect(registry.isTargetSensitive('s-2', nodeById)).toBe(false);
    expect(
      registry.isTargetSensitive(
        's-1',
        rawNode({ node_id: 'n-other', locator: { type: 'text', value: 'resource-2' } }),
      ),
    ).toBe(false);
    expect(
      registry.isTargetSensitive(
        's-1',
        rawNode({ node_id: 'n-input', locator: { type: 'id', value: 'other' } }),
      ),
    ).toBe(true);
    registry.clear('s-1');
    expect(registry.isTargetSensitive('s-1', nodeById)).toBe(false);
  });

  it('does not treat a reused node_id as sensitive when the recorded target has a stable locator', () => {
    const registry = new InputValueRegistry();
    registry.register('s-1', 'secret', {
      frame_path: ['main'],
      node_id: 'n-3',
      locator: { type: 'id', value: 'full-name' },
    });
    // 同一输入元素在重渲染后 node_id 变化，但稳定 locator 仍应命中敏感标记。
    expect(
      registry.isTargetSensitive(
        's-1',
        rawNode({ node_id: 'n-9', locator: { type: 'id', value: 'full-name' } }),
      ),
    ).toBe(true);
    // 导航后另一个元素复用 n-3 时不得被误判为敏感。
    expect(
      registry.isTargetSensitive(
        's-1',
        rawNode({ node_id: 'n-3', locator: { type: 'id', value: 'outer-count' } }),
      ),
    ).toBe(false);
  });

  it('masks registered input values in all node/frame text and makes later frames of target nodes sensitive', () => {
    const registry = new InputValueRegistry();
    registry.register('s-1', 's3cr3t!', { frame_path: ['main'], node_id: 'n-input' });
    const nodes: RawNode[] = [
      rawNode({
        node_id: 'n-input',
        name: '输入 s3cr3t! 框',
        text: 's3cr3t! and s3cr3t!',
        resource_id: 'input_x',
        bounds: rect(2, 2, 8, 8),
      }),
      rawNode({
        node_id: 'n-other',
        name: '普通',
        text: 'prefix s3cr3t! suffix',
        bounds: rect(20, 20, 8, 8),
      }),
    ];
    const capture = makeCapture({
      session_id: 's-1',
      nodes,
      frames: [
        {
          frame_path: ['main'],
          title: '标题 s3cr3t!',
          name: 'frame s3cr3t!',
          url: 'https://example.com/u/s3cr3t!/end?q=s3cr3t!&a=1',
          bounds: { x: 0, y: 0, w: 64, h: 96 },
        },
      ],
      facts: { foreground_app: 'com.example.app', url: 'https://example.com/u/s3cr3t!/end?q=s3cr3t!&a=1' },
    });
    const result = makeRedactor().redactCapture(capture, registry.valuesFor('s-1'), registry);
    const tree = result.safeTree!;
    expect(tree.nodes[0]!.sensitive).toBe(true);
    expect(tree.nodes[0]!.text_masked).toBe(REDACTION_TEXT);
    expect(tree.nodes[0]!.name).toBe(REDACTION_TEXT);
    expect(tree.nodes[0]!.resource_id).toBe(REDACTION_TEXT);
    expect(tree.nodes[1]!.sensitive).toBe(false);
    expect(tree.nodes[1]!.text_masked).toBe(`prefix ${REDACTION_TEXT} suffix`);
    expect(tree.frames[0]!.title).toBe(`标题 ${REDACTION_TEXT}`);
    expect(tree.frames[0]!.name).toBe(`frame ${REDACTION_TEXT}`);
    expect(tree.frames[0]!.url_safe).toBe('https://example.com/u/[REDACTED]/end?q=[REDACTED]&a=[REDACTED]');
    expect(tree.facts.url_safe).toBe('https://example.com/u/[REDACTED]/end?q=[REDACTED]&a=[REDACTED]');
    expect(result.sanitizedUrls.get('main')).toBe(tree.facts.url_safe);
    const serialized = JSON.stringify(result.safeTree);
    expect(serialized).not.toContain('s3cr3t!');
    expect(serialized).not.toContain('input_x');

    // A value registered for another session must not leak sensitivity into s-1.
    const isolated = new InputValueRegistry();
    isolated.register('s-2', 'other-secret', { frame_path: ['main'], node_id: 'n-input' });
    const otherCapture = makeCapture({
      session_id: 's-1',
      nodes: [rawNode({ node_id: 'n-input', text: 'other-secret', name: 'other-secret' })],
    });
    const otherResult = makeRedactor().redactCapture(otherCapture, isolated.valuesFor('s-1'), isolated);
    expect(otherResult.safeTree!.nodes[0]!.sensitive).toBe(false);
    expect(otherResult.safeTree!.nodes[0]!.text_masked).toBe('other-secret');
  });

  it('masks values through Redactor.redactText including overlaps and short values', () => {
    const redactor = makeRedactor();
    const out = redactor.redactText('value=alpha alpha', ['alpha', 'alph']);
    expect(out).toEqual({ text: `value=${REDACTION_TEXT} ${REDACTION_TEXT}`, masks: 2 });
    const noOverlap = redactor.redactText('alpha alph', ['alph', 'alpha']);
    expect(noOverlap).toEqual({ text: `${REDACTION_TEXT} ${REDACTION_TEXT}`, masks: 2 });
  });
});

describe('Redactor image masking', () => {
  it('masks only sensitive bounds on the raw pixels and keeps other regions visible', () => {
    const width = 32;
    const height = 32;
    const rgba = twoColorRgba(width, height);
    const image = makeRawImage(rgba, width, height);
    const nodes = [
      rawNode({
        node_id: 'n-secret',
        role: 'textbox',
        name: '密码',
        text: 'hunter2-secret',
        bounds: rect(2, 2, 10, 10),
        sensitive: true,
      }),
    ];
    const result = makeRedactor().redactCapture(makeCapture({ nodes, image }), []);
    const safeImage = result.safeImage!;
    expect(safeImage.mime).toBe('image/jpeg');
    expect(safeImage.width).toBe(width);
    expect(safeImage.height).toBe(height);
    expect(safeImage.masks).toBe(1);
    expect(safeImage.full_frame_mask).toBe(false);
    expect(safeImage.sha256).toBe(sha256(safeImage.bytes));
    expect(result.redaction.image_masks).toBe(1);
    expect(result.redaction.full_frame_mask).toBeUndefined();
    expect(result.redaction.degraded).toBeUndefined();

    const decoded = decodeImage(safeImage.bytes);
    expect(decoded.width).toBe(width);
    expect(decoded.height).toBe(height);
    const inside = pixel(decoded.rgba, width, 6, 6);
    expect(Math.max(...inside)).toBeLessThan(35);
    const leftOutside = pixel(decoded.rgba, width, 2, 28);
    expect(leftOutside[0]).toBeGreaterThan(180);
    expect(leftOutside[2]).toBeLessThan(100);
    const rightOutside = pixel(decoded.rgba, width, 28, 28);
    expect(rightOutside[2]).toBeGreaterThan(180);
    expect(rightOutside[0]).toBeLessThan(90);

    // The internal luma snapshot is derived from the raw (unmasked) pixels.
    expect(result.luma).not.toBeNull();
    expect(result.luma!.width).toBe(width);
    expect(result.luma!.height).toBe(height);
    expect(result.luma!.spaceId).toBe(TEST_SPACE.space_id);
    expect(result.luma!.geometryDigest).toBe(TEST_SPACE.geometry_digest);
    expect(result.luma!.luma[6 * width + 6]!).toBeGreaterThan(40);
  });

  it('counts multiple sensitive rectangles and masks every one of them', () => {
    const width = 32;
    const height = 32;
    const image = makeRawImage(twoColorRgba(width, height), width, height);
    const nodes = [
      rawNode({ node_id: 'n1', text: 'secret-1', bounds: rect(2, 2, 10, 10), sensitive: true }),
      rawNode({ node_id: 'n2', text: 'secret-2', bounds: rect(18, 18, 6, 6), sensitive: true }),
    ];
    const result = makeRedactor().redactCapture(makeCapture({ nodes, image }), []);
    expect(result.safeImage!.masks).toBe(2);
    expect(result.redaction.image_masks).toBe(2);
    expect(result.redaction.full_frame_mask).toBeUndefined();
    const decoded = decodeImage(result.safeImage!.bytes);
    expect(Math.max(...pixel(decoded.rgba, width, 6, 6))).toBeLessThan(35);
    expect(Math.max(...pixel(decoded.rgba, width, 20, 20))).toBeLessThan(35);
    // Far outside both rectangles the original left red remains visible.
    expect(pixel(decoded.rgba, width, 2, 28)[0]).toBeGreaterThan(180);
  });

  it('leaves images without sensitive nodes unmasked and reports zero masks', () => {
    const width = 16;
    const height = 16;
    const image = makeRawImage(twoColorRgba(width, height), width, height);
    const nodes = [rawNode({ node_id: 'n1', text: '普通文本', bounds: rect(0, 0, 8, 8), sensitive: false })];
    const result = makeRedactor().redactCapture(makeCapture({ nodes, image }), []);
    expect(result.safeImage!.masks).toBe(0);
    expect(result.safeImage!.full_frame_mask).toBe(false);
    expect(result.redaction.image_masks).toBe(0);
    expect(result.redaction.full_frame_mask).toBeUndefined();
    const decoded = decodeImage(result.safeImage!.bytes);
    expect(pixel(decoded.rgba, width, 2, 2)[0]).toBeGreaterThan(170);
    expect(pixel(decoded.rgba, width, 13, 13)[2]).toBeGreaterThan(170);
  });

  it('degrades to a full-frame black mask when a sensitive node has no usable bounds', () => {
    const width = 24;
    const height = 24;
    const image = makeRawImage(twoColorRgba(width, height), width, height);
    const nodes = [rawNode({ node_id: 'n1', text: 'secret-1', bounds: rect(2, 2, 0, 10), sensitive: true })];
    const result = makeRedactor().redactCapture(makeCapture({ nodes, image }), []);
    expect(result.safeImage!.full_frame_mask).toBe(true);
    expect(result.safeImage!.masks).toBe(1);
    expect(result.redaction.full_frame_mask).toBe(true);
    expect(result.redaction.degraded).toBe('full_frame_mask');
    expect(result.redaction.image_masks).toBe(1);
    const decoded = decodeImage(result.safeImage!.bytes);
    for (const [x, y] of [
      [1, 1],
      [20, 3],
      [3, 20],
      [22, 22],
      [12, 12],
    ] as const) {
      expect(Math.max(...pixel(decoded.rgba, width, x, y)), `${x},${y}`).toBeLessThan(15);
    }
  });

  it('degrades to full-frame when sensitive bounds fall completely outside the image', () => {
    const width = 16;
    const height = 16;
    const image = makeRawImage(twoColorRgba(width, height), width, height);
    const nodes = [
      rawNode({ node_id: 'n1', text: 'secret-1', bounds: rect(100, 100, 5, 5), sensitive: true }),
    ];
    const result = makeRedactor().redactCapture(makeCapture({ nodes, image }), []);
    expect(result.safeImage!.full_frame_mask).toBe(true);
    expect(result.safeImage!.masks).toBe(1);
    expect(result.redaction.full_frame_mask).toBe(true);
    expect(result.redaction.degraded).toBe('full_frame_mask');
    const decoded = decodeImage(result.safeImage!.bytes);
    for (const [x, y] of [
      [1, 1],
      [14, 2],
      [2, 14],
      [13, 13],
    ] as const) {
      expect(Math.max(...pixel(decoded.rgba, width, x, y))).toBeLessThan(15);
    }
  });

  it('always full-frame masks an image captured without a structure', () => {
    const width = 16;
    const height = 16;
    const image = makeRawImage(twoColorRgba(width, height), width, height);
    const result = makeRedactor().redactCapture(makeCapture({ withStructure: false, image }), []);
    expect(result.safeTree).toBeNull();
    expect(result.treeHash).toBeNull();
    expect(result.rawFingerprint).toBeNull();
    expect(result.nodeOrder).toEqual([]);
    expect(result.sanitizedUrls.size).toBe(0);
    expect(result.safeImage!.full_frame_mask).toBe(true);
    expect(result.safeImage!.masks).toBe(1);
    expect(result.redaction).toEqual({
      applied: true,
      policy_version: POLICY,
      text_masks: 0,
      image_masks: 1,
      full_frame_mask: true,
      degraded: 'full_frame_mask',
    });
    expect(result.luma).not.toBeNull();
    const decoded = decodeImage(result.safeImage!.bytes);
    expect(Math.max(...pixel(decoded.rgba, width, 8, 8))).toBeLessThan(15);
  });

  it('returns a safe empty result when neither structure nor image is present', () => {
    const result = makeRedactor().redactCapture(makeCapture({ withStructure: false }), []);
    expect(result).toEqual({
      safeTree: null,
      rawFingerprint: null,
      treeHash: null,
      safeImage: null,
      luma: null,
      redaction: { applied: true, policy_version: POLICY, text_masks: 0, image_masks: 0 },
      nodeOrder: [],
      sanitizedUrls: new Map(),
    });
  });

  it('fails closed with REDACTION_FAILED for bad, empty, truncated or mismatched image bytes', () => {
    const base: RawImage = makeRawImage(twoColorRgba(8, 8), 8, 8);
    const capture = (image: RawImage) => makeCapture({ nodes: [], image });
    const variants: RawImage[] = [
      { ...base, bytes: new Uint8Array([0, 1, 2, 3]) },
      { ...base, bytes: new Uint8Array(0) },
      { ...base, bytes: base.bytes.slice(0, 12) },
      { ...base, width: 9, height: 8 },
      {
        ...base,
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        width: 8,
        height: 8,
      },
    ];
    for (const image of variants) {
      let thrown: unknown;
      try {
        makeRedactor().redactCapture(capture(image), ['hunter2-secret']);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(AutomationError);
      const error = thrown as AutomationError;
      expect(error.safe.code).toBe('REDACTION_FAILED');
      expect(error.safe.retryable).toBe(false);
      expect(error.safe.details?.reason).toBe('image_redaction_failed');
      expect(error.safe.cause_code).toBeDefined();
      const surface = `${error.message} ${JSON.stringify(error.safe)}`;
      expect(surface).not.toContain('hunter2-secret');
      expect(surface).not.toContain('Uint8Array');
    }
  });
});

describe('Redactor hashing, URL sanitization and structure metadata', () => {
  it('produces stable hashes and distinguishes safe-visible vs sensitive-only changes', () => {
    const redactor = makeRedactor();
    const node = rawNode({ node_id: 'n', text: 'hello', name: 'hello', bounds: rect(1, 1, 5, 5) });
    const a = redactor.redactCapture(makeCapture({ nodes: [node] }), []);
    const b = makeRedactor().redactCapture(makeCapture({ nodes: [{ ...node }] }), []);
    expect(a.treeHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(a.rawFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(a.treeHash).toBe(b.treeHash);
    expect(a.rawFingerprint).toBe(b.rawFingerprint);
    expect(a.safeTree!.tree_hash).toBe(a.treeHash);

    const changedText = redactor.redactCapture(
      makeCapture({ nodes: [{ ...node, text: 'hello2', name: 'hello2' }] }),
      [],
    );
    expect(changedText.treeHash).not.toBe(a.treeHash);
    expect(changedText.rawFingerprint).not.toBe(a.rawFingerprint);

    const secretOne = redactor.redactCapture(
      makeCapture({ nodes: [{ ...node, sensitive: true, text: 'secret-one', name: '密码框' }] }),
      [],
    );
    const secretTwo = redactor.redactCapture(
      makeCapture({ nodes: [{ ...node, sensitive: true, text: 'secret-two', name: '密码框' }] }),
      [],
    );
    expect(secretOne.rawFingerprint).not.toBe(secretTwo.rawFingerprint);
    // Sensitive values are not part of the safe tree, so swapping them leaves its hash stable.
    expect(secretOne.treeHash).toBe(secretTwo.treeHash);
    expect(secretOne.safeTree).toEqual(secretTwo.safeTree);

    const flagged = redactor.redactCapture(makeCapture({ nodes: [{ ...node, sensitive: true }] }), []);
    expect(flagged.rawFingerprint).not.toBe(a.rawFingerprint);
    expect(flagged.treeHash).not.toBe(a.treeHash);
    expect(a.safeTree!.nodes[0]!.sensitive).toBe(false);
    expect(flagged.safeTree!.nodes[0]!.sensitive).toBe(true);
    expect(flagged.safeTree!.nodes[0]!.text_masked).toBe(REDACTION_TEXT);

    // The internal raw fingerprint must never be serialized into the SafeTree.
    const serializedTree = JSON.stringify(a.safeTree);
    expect(serializedTree).not.toContain(a.rawFingerprint!);
    const rawFingerprintBody = a.rawFingerprint!.slice('sha256:'.length);
    expect(serializedTree).not.toContain(rawFingerprintBody);
    expect(JSON.stringify(a.redaction)).not.toContain(rawFingerprintBody);
  });

  it('sanitizes URL queries/userinfo/fragments, masks secrets in safe paths, and records URL mapping', () => {
    const nodes: RawNode[] = [];
    const frames = [
      {
        frame_path: ['main'],
        title: '标题 s3cr3t!',
        name: 'frame s3cr3t!',
        url: 'https://user:pass@example.com/path?token=abc123&q=hello#frag',
        bounds: { x: 0, y: 0, w: 64, h: 96 },
      },
      {
        frame_path: ['main', 'iframe-0'],
        url: 'javascript:alert(s3cr3t!)',
        bounds: { x: 0, y: 0, w: 10, h: 10 },
      },
    ];
    const facts = {
      foreground_app: 'com.example.app',
      url: 'https://example.com/top/s3cr3t!?password=xyz&b=2#frag',
      orientation: 0 as const,
      device_pixel_ratio: 1,
    };
    const result = makeRedactor().redactCapture(makeCapture({ nodes, frames, facts }), ['s3cr3t!']);
    const tree = result.safeTree!;
    expect(tree.frames[0]!.url_safe).toBe('https://example.com/path?token=[REDACTED]&q=[REDACTED]');
    expect(tree.frames[1]!.url_safe).toBe('javascript://[redacted]');
    expect(tree.frames[0]!.title).toBe('标题 [REDACTED]');
    expect(tree.frames[0]!.name).toBe('frame [REDACTED]');
    expect(tree.facts.url_safe).toBe('https://example.com/top/[REDACTED]?password=[REDACTED]&b=[REDACTED]');
    expect(tree.facts.foreground_app).toBe('com.example.app');
    expect(tree.facts.orientation).toBe(0);
    expect(tree.facts.device_pixel_ratio).toBe(1);
    expect(result.sanitizedUrls.get('main')).toBe(tree.facts.url_safe);
    expect(result.sanitizedUrls.get('main\u0000iframe-0')).toBe('javascript://[redacted]');
    const serialized = JSON.stringify(tree);
    for (const forbidden of ['s3cr3t!', 'abc123', 'xyz', 'user:pass', 'frag']) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('propagates structure truncation and non-sensitive identifier redaction', () => {
    const nodes = [
      rawNode({
        node_id: 'n',
        role: 'button',
        name: 'ok',
        text: 'Bearer abcdefgh1234',
        resource_id: 'id Bearer abcdefgh1234 end',
        accessibility_id: 'a s3cr3t! b',
        dom_id: 'd sk-abcdefgh1234',
        test_id: 't sk-abcdefgh1234',
        bounds: rect(1, 1, 20, 10),
      }),
    ];
    const capture = makeCapture({ nodes });
    capture.structure!.truncated = { nodes: true };
    const result = makeRedactor().redactCapture(capture, ['s3cr3t!']);
    const tree = result.safeTree!;
    expect(tree.truncated).toBe(true);
    expect(tree.nodes[0]!.text_masked).toBe(REDACTION_TEXT);
    expect(tree.nodes[0]!.resource_id).toBe(`id ${REDACTION_TEXT} end`);
    expect(tree.nodes[0]!.accessibility_id).toBe(`a ${REDACTION_TEXT} b`);
    expect(tree.nodes[0]!.dom_id).toBe(`d ${REDACTION_TEXT}`);
    expect(tree.nodes[0]!.test_id).toBe(`t ${REDACTION_TEXT}`);
    const serialized = JSON.stringify(tree);
    for (const forbidden of ['abcdefgh1234', 's3cr3t!']) expect(serialized).not.toContain(forbidden);
  });

  it('truncates very long safe node text to the output bound', () => {
    const long = 'x'.repeat(700);
    const result = makeRedactor().redactCapture(
      makeCapture({ nodes: [rawNode({ text: long, name: 'n' })] }),
      [],
    );
    const text = result.safeTree!.nodes[0]!.text_masked!;
    expect(text.length).toBeLessThanOrEqual(512);
    expect(text.endsWith('…')).toBe(true);
  });

  it('roundRect rounds each field to the nearest 0.25 step', () => {
    expect(roundRect({ x: 1.1, y: 2.2, w: 3.3, h: 4.4 }, 0.25)).toEqual({ x: 1, y: 2.25, w: 3.25, h: 4.5 });
    expect(roundRect({ x: 0, y: 0, w: 10, h: 10 }, 0.25)).toEqual({ x: 0, y: 0, w: 10, h: 10 });
  });
});

describe('Redactor structural hierarchy and copyable locator metadata', () => {
  function treeOf(nodes: RawNode[], secrets: readonly string[] = []): ReturnType<Redactor['redactCapture']> {
    return makeRedactor().redactCapture(makeCapture({ nodes }), secrets);
  }

  it('derives parent_index/depth from earlier raw parents and keeps whitelisted structural paths', () => {
    const nodes: RawNode[] = [
      rawNode({
        node_id: 'n-root',
        role: 'framelayout',
        xpath: '/hierarchy/node[1]',
        css_path: 'div',
      }),
      rawNode({
        node_id: 'n-list',
        parent_id: 'n-root',
        role: 'recyclerview',
        xpath: '/hierarchy/node[1]/node[1]',
        css_path: 'div > ul:nth-of-type(1)',
      }),
      rawNode({
        node_id: 'n-row',
        parent_id: 'n-list',
        role: 'linearlayout',
        xpath: '/hierarchy/node[1]/node[1]/node[1]',
        css_path: 'div > ul:nth-of-type(1) > li:nth-of-type(2)',
      }),
      rawNode({
        node_id: 'n-btn',
        parent_id: 'n-row',
        role: 'button',
        name: '确认',
        text: '确认',
        xpath: '/hierarchy/node[1]/node[1]/node[1]/node[1]',
        css_path: 'div > ul:nth-of-type(1) > li:nth-of-type(2) > button:nth-of-type(1)',
      }),
    ];
    const tree = treeOf(nodes).safeTree!;
    expect(tree.nodes[0]).toMatchObject({
      depth: 0,
      xpath: '/hierarchy/node[1]',
      css_path: 'div',
    });
    expect(tree.nodes[0]!.parent_index).toBeUndefined();
    expect(tree.nodes[1]).toMatchObject({ parent_index: 0, depth: 1 });
    expect(tree.nodes[2]).toMatchObject({ parent_index: 1, depth: 2 });
    expect(tree.nodes[3]).toMatchObject({
      parent_index: 2,
      depth: 3,
      xpath: '/hierarchy/node[1]/node[1]/node[1]/node[1]',
      css_path: 'div > ul:nth-of-type(1) > li:nth-of-type(2) > button:nth-of-type(1)',
    });
    // 不变量：父索引只能指向更早的节点，depth 与父节点深度严格一致。
    for (const [index, node] of tree.nodes.entries()) {
      expect(Number.isInteger(node.depth)).toBe(true);
      if (node.parent_index !== undefined) {
        expect(node.parent_index).toBeGreaterThanOrEqual(0);
        expect(node.parent_index).toBeLessThan(index);
        expect(node.depth).toBe(tree.nodes[node.parent_index]!.depth! + 1);
      } else {
        expect(node.depth).toBe(0);
      }
    }
  });

  it('treats missing/frame/forward/self parents as roots and cannot form cycles', () => {
    const tree = treeOf([
      rawNode({ node_id: 'a', parent_id: 'b', xpath: '/node[1]' }), // 前向/乱序父尚未出现
      rawNode({ node_id: 'b', parent_id: 'c' }),
      rawNode({ node_id: 'c', parent_id: 'a' }), // 若接受前向就会成环；只认更早的 a
      rawNode({ node_id: 'frame-child', parent_id: 'main' }), // frame id -> root
      rawNode({ node_id: 'missing-child', parent_id: 'does-not-exist' }),
      rawNode({ node_id: 'self', parent_id: 'self' }),
      rawNode({ node_id: 'dup', parent_id: 'self' }),
      rawNode({ node_id: 'dup', parent_id: 'dup' }), // 重复 id 自引用：只认更早的那个 dup
    ]).safeTree!;
    expect(tree.nodes[0]!.parent_index).toBeUndefined();
    expect(tree.nodes[0]!.depth).toBe(0);
    expect(tree.nodes[1]!.parent_index).toBeUndefined();
    expect(tree.nodes[1]!.depth).toBe(0);
    expect(tree.nodes[2]).toMatchObject({ parent_index: 0, depth: 1 });
    for (const index of [3, 4, 5]) {
      expect(tree.nodes[index]!.parent_index).toBeUndefined();
      expect(tree.nodes[index]!.depth).toBe(0);
    }
    expect(tree.nodes[6]).toMatchObject({ parent_index: 5, depth: 1 });
    expect(tree.nodes[7]).toMatchObject({ parent_index: 6, depth: 2 });
    for (const [index, node] of tree.nodes.entries()) {
      if (node.parent_index !== undefined) {
        expect(node.parent_index).toBeGreaterThanOrEqual(0);
        expect(node.parent_index).toBeLessThan(index);
      }
    }
  });

  it('keeps only whitelisted structural xpath/css and drops selectors with attribute values, quotes or secrets', () => {
    const boundaryXpath = '/node[1]'.repeat(256);
    expect(boundaryXpath).toHaveLength(2048);
    const tree = treeOf(
      [
        rawNode({ node_id: 'ok1', xpath: '/html/body/div[1]', css_path: 'body > div:nth-of-type(1)' }),
        rawNode({
          node_id: 'ok2',
          xpath: '/hierarchy/node[1]/node()[2]',
          css_path: 'html:nth-of-type(1) > body:nth-of-type(1) > my-element:nth-of-type(3)',
        }),
        rawNode({ node_id: 'ok3', xpath: '/node()[5]', css_path: 'input' }),
        rawNode({ node_id: 'ok-boundary', xpath: boundaryXpath }),
        rawNode({
          node_id: 'bad-xpath1',
          text: 'ok',
          xpath: '//*[@text="hunter2-secret"]',
          css_path: 'input[value="hunter2-secret"]',
        }),
        rawNode({
          node_id: 'bad-xpath2',
          xpath: "/node[1][@resource-id='input_pass']",
          css_path: "div[data-testid='input_pass']",
        }),
        rawNode({
          node_id: 'bad-xpath3',
          xpath: "//button[contains(@text,'hunter2-secret')]",
          css_path: 'div:has-text("hunter2-secret")',
        }),
        rawNode({
          node_id: 'bad-xpath4',
          xpath: "/html/body/div[text()='hunter2-secret']",
          css_path: '#secret',
        }),
        rawNode({
          node_id: 'bad-too-long',
          xpath: '/node[1]'.repeat(300),
          css_path: `${'div > '.repeat(342)}div`,
        }),
        rawNode({ node_id: 'bad-empty', xpath: '', css_path: '' }),
        rawNode({
          node_id: 'bad-type',
          xpath: 123 as unknown as string,
          css_path: { evil: true } as unknown as string,
        }),
      ],
      ['hunter2-secret'],
    ).safeTree!;
    expect(tree.nodes[0]).toMatchObject({
      xpath: '/html/body/div[1]',
      css_path: 'body > div:nth-of-type(1)',
    });
    expect(tree.nodes[1]).toMatchObject({
      xpath: '/hierarchy/node[1]/node()[2]',
      css_path: 'html:nth-of-type(1) > body:nth-of-type(1) > my-element:nth-of-type(3)',
    });
    expect(tree.nodes[2]).toMatchObject({ xpath: '/node()[5]', css_path: 'input' });
    expect(tree.nodes[3]!.xpath).toBe(boundaryXpath);
    for (const index of [4, 5, 6, 7, 8, 9, 10]) {
      expect(tree.nodes[index]!.xpath, `node ${index} xpath`).toBeUndefined();
      expect(tree.nodes[index]!.css_path, `node ${index} css_path`).toBeUndefined();
    }
    const serialized = JSON.stringify(tree);
    for (const forbidden of [
      'hunter2-secret',
      'input_pass',
      '@text',
      '@resource-id',
      'contains(',
      'has-text',
      'text()',
      '#secret',
      'data-testid',
      'evil',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('keeps structural paths on sensitive nodes but still redacts raw identifiers and text', () => {
    const result = treeOf(
      [
        rawNode({ node_id: 'n-panel', role: 'framelayout', xpath: '/hierarchy/node[1]' }),
        rawNode({
          node_id: 'n-pass',
          parent_id: 'n-panel',
          role: 'textbox',
          name: '密码',
          text: 'hunter2-secret',
          resource_id: 'input_pass',
          accessibility_id: '密码输入框',
          dom_id: 'pass-field',
          test_id: 'pass-test',
          xpath: '/hierarchy/node[1]/node[2]',
          css_path: 'body > div:nth-of-type(2)',
          bounds: rect(8, 8, 40, 16),
          sensitive: true,
          inputable: true,
        }),
      ],
      ['hunter2-secret'],
    );
    const tree = result.safeTree!;
    expect(tree.nodes[1]).toMatchObject({
      name: REDACTION_TEXT,
      text_masked: REDACTION_TEXT,
      resource_id: REDACTION_TEXT,
      accessibility_id: REDACTION_TEXT,
      dom_id: REDACTION_TEXT,
      test_id: REDACTION_TEXT,
      parent_index: 0,
      depth: 1,
      xpath: '/hierarchy/node[1]/node[2]',
      css_path: 'body > div:nth-of-type(2)',
      sensitive: true,
    });
    const serialized = JSON.stringify(tree);
    for (const forbidden of ['hunter2-secret', 'input_pass', '密码输入框', 'pass-field', 'pass-test']) {
      expect(serialized).not.toContain(forbidden);
    }
    // tree_hash 只覆盖 canonical 安全树（不含 tree_hash/redaction 自身）。
    const { tree_hash: treeHash, redaction: _redaction, truncated: _truncated, ...canonical } = tree;
    expect(treeHash).toBe(sha256Jcs(canonical));
    expect(result.treeHash).toBe(treeHash);
  });

  it('includes hierarchy and whitelisted paths in tree_hash and drops invalid paths from the hash input', () => {
    const plain = treeOf([rawNode({ node_id: 'x' })]).safeTree!;
    const invalid = treeOf([
      rawNode({ node_id: 'x', xpath: '//*[@text="secret"]', css_path: 'input[value="secret"]' }),
    ]).safeTree!;
    expect(invalid.tree_hash).toBe(plain.tree_hash);
    const withPath = treeOf([rawNode({ node_id: 'x', xpath: '/node[1]' })]).safeTree!;
    const otherPath = treeOf([rawNode({ node_id: 'x', xpath: '/node[2]' })]).safeTree!;
    expect(withPath.tree_hash).not.toBe(plain.tree_hash);
    expect(withPath.tree_hash).not.toBe(otherPath.tree_hash);
    const hierarchy = treeOf([
      rawNode({ node_id: 'root' }),
      rawNode({ node_id: 'child', parent_id: 'root' }),
    ]).safeTree!;
    const flat = treeOf([rawNode({ node_id: 'root' }), rawNode({ node_id: 'child' })]).safeTree!;
    expect(hierarchy.tree_hash).not.toBe(flat.tree_hash);
    expect(hierarchy.nodes[1]).toMatchObject({ parent_index: 0, depth: 1 });
    expect(flat.nodes[1]).toMatchObject({ depth: 0 });
  });

  it('reuses stored raw fingerprints only for adapters that record the canonical structure fingerprint', () => {
    const redactor = makeRedactor();
    const base = makeCapture({ nodes: [rawNode({ node_id: 'fp-1' })] });
    const domStructure = { ...base.structure!, backend: 'dom-aria' as const };
    const domFingerprint = redactor.rawFingerprint(domStructure);
    domStructure.raw_sha256 = domFingerprint;
    expect(redactor.redactCapture({ ...base, structure: domStructure }, []).rawFingerprint).toBe(
      domFingerprint,
    );

    // uiautomator 的 raw_sha256 是 XML 摘要而非结构指纹，即使值形似指纹也不能复用。
    const spoofed = { ...base.structure!, raw_sha256: `sha256:${'0'.repeat(64)}` };
    const expected = redactor.rawFingerprint(spoofed);
    const result = redactor.redactCapture({ ...base, structure: spoofed }, []);
    expect(result.rawFingerprint).toBe(expected);
    expect(result.rawFingerprint).not.toBe(spoofed.raw_sha256);
  });

  it('caches redacted images by content and invalidates when sensitive regions change', () => {
    const redactor = makeRedactor();
    const image = makeRawImage(twoColorRgba(40, 30), 40, 30);
    const safeCapture = makeCapture({
      image,
      nodes: [rawNode({ node_id: 'plain-node', bounds: rect(2, 2, 10, 10) })],
    });
    const first = redactor.redactCapture(safeCapture, []);
    const second = redactor.redactCapture(safeCapture, []);
    expect(second.safeImage!.sha256).toBe(first.safeImage!.sha256);
    expect(second.safeImage!.masks).toBe(0);
    // 命中缓存时返回副本：调用方改动结果不会污染后续样本或哈希一致性。
    const savedSha = second.safeImage!.sha256;
    second.safeImage!.bytes[0] = (second.safeImage!.bytes[0] ?? 0) ^ 0xff;
    const third = redactor.redactCapture(safeCapture, []);
    expect(third.safeImage!.sha256).toBe(savedSha);
    expect(sha256(third.safeImage!.bytes)).toBe(savedSha);

    const maskedCapture = makeCapture({
      image,
      nodes: [
        rawNode({
          node_id: 'masked-node',
          sensitive: true,
          bounds: rect(2, 2, 20, 20),
        }),
      ],
    });
    const masked = redactor.redactCapture(maskedCapture, []);
    expect(masked.safeImage!.masks).toBeGreaterThan(0);
    expect(masked.safeImage!.sha256).not.toBe(savedSha);
    // 敏感区域恢复后重新命中非敏感版本缓存，不与上一条敏感版本串用。
    expect(redactor.redactCapture(safeCapture, []).safeImage!.sha256).toBe(savedSha);
  });
});
