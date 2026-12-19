import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/validate-config.js';
import { REDACTION_TEXT } from '../../src/contracts/constants.js';
import { AutomationError } from '../../src/contracts/errors.js';
import type { TargetDescriptor, TargetKind } from '../../src/contracts/types.js';
import { sha256Hex } from '../../src/core/canonical.js';
import { validateCaseDefinition } from '../../src/core/case-dsl.js';
import { decodeImage } from '../../src/core/image-codec.js';
import { InputValueRegistry } from '../../src/core/input-registry.js';
import { Redactor } from '../../src/core/redactor.js';
import { SafetyPolicy } from '../../src/core/safety-policy.js';
import { SummaryBuilder } from '../../src/core/summary-builder.js';
import { makeCapture, makeRawImage, rawNode, rect } from '../support/core-fixtures.js';

const ROOT = path.parse(process.cwd()).root;
const CANARY_PASSWORD = 'CANARY_PASSWORD_7f3a!';
const CANARY_INPUT = 'CANARY_INPUT_9b2c!';

function target(
  kind: TargetKind,
  scope: TargetDescriptor['scope'],
  status: TargetDescriptor['status'] = 'ready',
): TargetDescriptor {
  return {
    target_id: 'sec-target-1',
    kind,
    transport: kind === 'web' ? 'playwright' : kind === 'webview' ? 'cdp' : kind === 'ios' ? 'appium' : 'adb',
    status,
    capabilities: ['ui_tree'],
    scope,
  };
}

function expectDenied(decision: ReturnType<SafetyPolicy['checkAttach']>, reason: string): void {
  expect(decision.allow).toBe(false);
  if (decision.allow) return;
  expect(decision.error_code).toBe('PERMISSION_DENIED');
  expect(decision.reason).toBe(reason);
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

function pixel(rgba: Uint8Array, width: number, x: number, y: number): [number, number, number] {
  const i = (y * width + x) * 4;
  return [rgba[i]!, rgba[i + 1]!, rgba[i + 2]!];
}

describe('default-deny security matrix', () => {
  const cfg = validateConfig({});
  const policy = new SafetyPolicy(cfg);

  it('ships empty allow-lists, permits system navigation by default and disables destructive switches', () => {
    expect(cfg.safety.allowed_packages).toEqual([]);
    expect(cfg.safety.allowed_origins).toEqual([]);
    expect(cfg.safety.allowed_apk_dirs).toEqual([]);
    expect(cfg.safety.allow_install).toBe(false);
    expect(cfg.safety.allow_uninstall).toBe(false);
    // 用户明确要求系统按键/导航键默认启用；install/uninstall/shared writes 仍默认关闭。
    expect(cfg.safety.allow_system_keys).toBe(true);
    expect(cfg.safety.allow_shared_writes).toBe(false);
    expect(cfg.safety.allow_adb_webview_fallback).toBe(false);
    expect(cfg.safety.redact_sensitive).toBe(true);
    expect(cfg.derived.allowed_origins).toEqual([]);
    expect(cfg.local_ai.allow_remote_endpoint).toBe(false);
    expect(cfg.features.local_ai).toBe(false);
  });

  it('treats empty default lists as unrestricted while still guarding missing identities, protocols and unauthorized devices', () => {
    expect(policy.checkAttach(target('android', { package: 'com.example.app' }))).toEqual({ allow: true });
    expectDenied(policy.checkAttach(target('android', {})), 'package_not_allowed');
    expectDenied(policy.checkAttach(target('android', {}, 'unauthorized')), 'device_unauthorized');
    expectDenied(
      policy.checkAttach(target('android', { package: 'com.example.app' }, 'unauthorized')),
      'device_unauthorized',
    );
    expect(policy.checkAttach(target('ios', { package: 'com.example.app' }))).toEqual({ allow: true });
    expect(policy.checkAttach(target('web', { origin: 'https://example.com' }))).toEqual({ allow: true });
    // 空名单不放开危险协议。
    expectDenied(policy.checkAttach(target('web', { origin: 'file:///etc/passwd' })), 'origin_not_allowed');
    expectDenied(policy.checkAttach(target('web', { origin: 'javascript:alert(1)' })), 'origin_not_allowed');
    expectDenied(
      policy.checkAttach(target('web', { origin: 'https://user:pass@example.com/' })),
      'origin_not_allowed',
    );
    expect(
      policy.checkAttach(target('webview', { package: 'com.example.app', origin: 'https://example.com' })),
    ).toEqual({ allow: true });
    expect(policy.checkAttach(target('web', { origin: 'about:blank' }))).toEqual({ allow: true });
    expect(
      policy.checkAttach(target('web', { origin: 'about:blank' }), { url: 'https://example.com' }),
    ).toEqual({ allow: true });
    expectDenied(
      policy.checkAttach(target('web', { origin: 'about:blank' }), { url: 'file:///etc/passwd' }),
      'origin_not_allowed',
    );
    expectDenied(policy.checkAttach(target('web', {})), 'origin_not_allowed');
  });

  it('enforces dangerous protocol guards, action switches and explicit system-key disable under empty lists', () => {
    const web = target('web', { origin: 'about:blank' });
    const strict = new SafetyPolicy(validateConfig({ safety: { allow_system_keys: false } }));
    expectDenied(
      policy.checkAction(web, 'install', { package: 'com.example.app', apk_path: path.join(ROOT, 'x.apk') }),
      'install_disabled',
    );
    expectDenied(policy.checkAction(web, 'uninstall', { package: 'com.example.app' }), 'uninstall_disabled');
    expectDenied(policy.checkAction(web, 'navigate', { url: 'javascript:alert(1)' }), 'scheme_not_allowed');
    expectDenied(policy.checkAction(web, 'navigate', { url: 'file:///etc/passwd' }), 'scheme_not_allowed');
    expectDenied(policy.checkAction(web, 'navigate', { url: 'data:text/html,hi' }), 'scheme_not_allowed');
    // 空名单=无限制：http/https 来源允许导航，但危险协议与凭据仍被拒绝。
    expect(policy.checkAction(web, 'navigate', { url: 'https://example.com/' })).toEqual({ allow: true });
    expectDenied(
      policy.checkAction(web, 'navigate', { url: 'https://user:pass@example.com/' }),
      'url_credentials_not_allowed',
    );
    // 默认允许系统按键；显式关闭后才在策略层返回 system_keys_disabled。
    expect(policy.checkAction(web, 'key', { key: 'enter' })).toEqual({ allow: true });
    expect(policy.checkAction(web, 'home', {})).toEqual({ allow: true });
    expect(policy.checkAction(web, 'back', {})).toEqual({ allow: true });
    expectDenied(strict.checkAction(web, 'key', { key: 'enter' }), 'system_keys_disabled');
    expectDenied(strict.checkAction(web, 'home', {}), 'system_keys_disabled');
    expectDenied(strict.checkAction(web, 'back', {}), 'system_keys_disabled');
    expect(policy.checkAction(web, 'click', {}, { url: 'https://example.com' })).toEqual({ allow: true });
    expectDenied(policy.checkAction(web, 'click', {}, { url: 'file:///etc/passwd' }), 'origin_not_allowed');
    expect(policy.checkAction(web, 'click', {})).toEqual({ allow: true });

    // 配置了白名单后，清单外的 launch 仍被拒绝（逐次授权不会泛化到其他动作）。
    const restricted = new SafetyPolicy(
      validateConfig({ safety: { allowed_packages: ['com.example.app'], allow_system_keys: true } }),
    );
    expectDenied(
      restricted.checkAction(target('android', { package: 'com.example.app' }), 'launch', {
        package: 'com.other.app',
      }),
      'package_not_allowed',
    );
  });

  it('still requires explicit action switches after allow-listing a package and origin', () => {
    const allowed = new SafetyPolicy(
      validateConfig({
        safety: {
          allowed_packages: ['com.example.app'],
          allowed_origins: ['https://example.com'],
          allow_system_keys: false,
        },
      }),
    );
    const android = target('android', { package: 'com.example.app' });
    expect(allowed.checkAttach(android)).toEqual({ allow: true });
    expect(allowed.checkAttach(target('web', { origin: 'https://example.com' }))).toEqual({ allow: true });
    expectDenied(allowed.checkAttach(android, { foreground_app: 'com.evil.app' }), 'package_not_allowed');
    expectDenied(
      allowed.checkAction(android, 'install', {
        package: 'com.example.app',
        apk_path: path.join(ROOT, 'app.apk'),
      }),
      'install_disabled',
    );
    expectDenied(
      allowed.checkAction(android, 'uninstall', { package: 'com.example.app' }),
      'uninstall_disabled',
    );
    expectDenied(allowed.checkAction(android, 'key', { key: 'enter' }), 'system_keys_disabled');
    expectDenied(allowed.checkAction(android, 'home', {}), 'system_keys_disabled');
    expectDenied(allowed.checkAction(android, 'back', {}), 'system_keys_disabled');
    expectDenied(
      allowed.checkAction(target('web', { origin: 'https://example.com' }), 'navigate', {
        url: 'https://evil.test/',
      }),
      'origin_not_allowed',
    );
  });

  it('rejects unsafe wildcard HTTP origins and disabled redaction at config load', () => {
    let thrown: unknown;
    try {
      validateConfig({ safety: { allowed_origins: ['http://*.example.com'] } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AutomationError);
    expect((thrown as AutomationError).safe.code).toBe('CONFIG_INVALID');
    expect((thrown as AutomationError).safe.details?.pointer).toBe('/safety/allowed_origins/0');
    try {
      validateConfig({ safety: { redact_sensitive: false } });
    } catch (error) {
      thrown = error;
    }
    expect((thrown as AutomationError).safe.code).toBe('CONFIG_INVALID');
    expect((thrown as AutomationError).safe.details?.pointer).toBe('/safety/redact_sensitive');
  });
});

describe('redaction canary containment', () => {
  it('keeps canary password and input values out of SafeTree, summary, metadata, fingerprint and image bytes', () => {
    const width = 32;
    const height = 32;
    const image = makeRawImage(twoColorRgba(width, height), width, height);
    const registry = new InputValueRegistry();
    registry.register('s-1', CANARY_INPUT, { frame_path: ['main'], node_id: 'n-input' });
    const secrets = [...registry.valuesFor('s-1'), CANARY_PASSWORD];
    const nodes = [
      rawNode({
        node_id: 'n-pass',
        role: 'textbox',
        name: '密码',
        text: CANARY_PASSWORD,
        resource_id: 'input_pass',
        bounds: rect(2, 2, 10, 10),
        sensitive: true,
      }),
      rawNode({
        node_id: 'n-input',
        role: 'textbox',
        name: `字段 ${CANARY_INPUT}`,
        text: `typed ${CANARY_INPUT} twice ${CANARY_INPUT}`,
        resource_id: 'input_field',
        bounds: rect(18, 18, 6, 6),
        sensitive: false,
      }),
      rawNode({
        node_id: 'n-doc',
        role: 'text',
        name: '普通',
        text: '普通文本',
        bounds: rect(0, 0, 8, 8),
        sensitive: false,
      }),
    ];
    const frames = [
      {
        frame_path: ['main'],
        title: `标题 ${CANARY_PASSWORD} ${CANARY_INPUT}`,
        name: `frame ${CANARY_INPUT}`,
        url: `https://example.com/u/${CANARY_INPUT}?token=${CANARY_PASSWORD}&q=hello#frag`,
        bounds: { x: 0, y: 0, w: 64, h: 96 },
      },
      {
        frame_path: ['main', 'iframe-0'],
        url: `javascript:alert(${CANARY_PASSWORD})`,
        bounds: { x: 0, y: 0, w: 10, h: 10 },
      },
    ];
    const facts = {
      foreground_app: 'com.example.app',
      url: `https://example.com/top/${CANARY_INPUT}?password=${CANARY_PASSWORD}&b=2#frag`,
      orientation: 0 as const,
      device_pixel_ratio: 1,
    };
    const capture = makeCapture({ session_id: 's-1', nodes, frames, facts, image });
    const redactor = new Redactor({ policyVersion: 'redact-v1-security' });
    const result = redactor.redactCapture(capture, secrets, registry);

    expect(result.safeTree).not.toBeNull();
    const tree = result.safeTree!;
    expect(tree.nodes[0]!.sensitive).toBe(true);
    expect(tree.nodes[0]!.text_masked).toBe(REDACTION_TEXT);
    // The registered input target becomes sensitive in later frames even though raw sensitive=false.
    expect(tree.nodes[1]!.sensitive).toBe(true);
    expect(tree.nodes[1]!.text_masked).toBe(REDACTION_TEXT);
    expect(tree.nodes[1]!.name).toBe(REDACTION_TEXT);
    expect(tree.nodes[2]!.sensitive).toBe(false);
    expect(tree.nodes[2]!.text_masked).toBe('普通文本');
    expect(tree.frames[0]!.url_safe).toBe('https://example.com/u/[REDACTED]?token=[REDACTED]&q=[REDACTED]');
    expect(tree.frames[1]!.url_safe).toBe('javascript://[redacted]');
    expect(tree.facts.url_safe).toBe('https://example.com/top/[REDACTED]?password=[REDACTED]&b=[REDACTED]');
    expect(result.redaction.text_masks).toBeGreaterThan(0);
    expect(result.redaction.image_masks).toBe(2);
    expect(result.redaction.full_frame_mask).toBeUndefined();

    const serializedTree = JSON.stringify(tree);
    const summary = new SummaryBuilder().treeSummary(tree);
    expect(summary.text).not.toContain(CANARY_PASSWORD);
    expect(summary.text).not.toContain(CANARY_INPUT);
    expect(summary.text).toContain('sensitive');
    const serializedResult = JSON.stringify(result, (key, value: unknown) =>
      key === 'bytes' ? undefined : value,
    );
    for (const surface of [
      serializedTree,
      serializedResult,
      JSON.stringify(result.redaction),
      summary.text,
    ]) {
      expect(surface).not.toContain(CANARY_PASSWORD);
      expect(surface).not.toContain(CANARY_INPUT);
      expect(surface).not.toContain('CANARY_PASSWORD');
      expect(surface).not.toContain('CANARY_INPUT');
    }
    expect(result.rawFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(serializedTree).not.toContain(result.rawFingerprint!.slice('sha256:'.length));
    expect(JSON.stringify(result.safeImage)).not.toContain('CANARY');
    expect(result.safeImage!.bytes.length).toBeGreaterThan(0);
    expect(Buffer.from(result.safeImage!.bytes).includes(CANARY_PASSWORD, 'utf8')).toBe(false);
    expect(Buffer.from(result.safeImage!.bytes).includes(CANARY_INPUT, 'utf8')).toBe(false);

    const decoded = decodeImage(result.safeImage!.bytes);
    expect(Math.max(...pixel(decoded.rgba, width, 6, 6))).toBeLessThan(35);
    expect(Math.max(...pixel(decoded.rgba, width, 20, 20))).toBeLessThan(35);
    expect(pixel(decoded.rgba, width, 2, 28)[0]).toBeGreaterThan(180);
    expect(pixel(decoded.rgba, width, 28, 4)[2]).toBeGreaterThan(180);

    // redactText is a safe public surface too.
    const text = redactor.redactText(`password: ${CANARY_PASSWORD} / ${CANARY_INPUT}`, secrets);
    expect(text.text).not.toContain(CANARY_PASSWORD);
    expect(text.text).not.toContain(CANARY_INPUT);
    expect(text.masks).toBeGreaterThanOrEqual(2);

    // Registry digests are hashes and never reveal the raw canary.
    expect(registry.digestFor('s-1', CANARY_INPUT)).toBe(sha256Hex(`s-1\u0000${CANARY_INPUT}`));
    expect(registry.digestFor('s-1', CANARY_INPUT)).not.toContain('CANARY');
  });

  it('fails closed on corrupt images instead of returning raw bytes or text', () => {
    const image = makeRawImage(twoColorRgba(8, 8), 8, 8);
    const broken = { ...image, bytes: new Uint8Array([0, 1, 2, 3]) };
    const capture = makeCapture({
      nodes: [rawNode({ node_id: 'n-pass', text: CANARY_PASSWORD, name: '密码', sensitive: true })],
      image: broken,
    });
    let thrown: unknown;
    try {
      new Redactor({ policyVersion: 'redact-v1-security' }).redactCapture(capture, [CANARY_PASSWORD]);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AutomationError);
    const error = thrown as AutomationError;
    expect(error.safe.code).toBe('REDACTION_FAILED');
    expect(error.safe.retryable).toBe(false);
    expect(error.safe.details?.reason).toBe('image_redaction_failed');
    expect(JSON.stringify(error.safe)).not.toContain(CANARY_PASSWORD);
    expect(error.message).not.toContain(CANARY_PASSWORD);
  });
});

describe('DSL rejects scripting and unknown fields', () => {
  const base = { dsl_version: 1, name: '安全用例', target: 'android-fake-1' };

  function caseInvalid(raw: unknown, pointer: string): AutomationError {
    let thrown: unknown;
    try {
      validateCaseDefinition(raw);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AutomationError);
    const error = thrown as AutomationError;
    expect(error.safe.code).toBe('CASE_INVALID');
    expect(error.safe.details?.pointer).toBe(pointer);
    return error;
  }

  it.each(['script', 'on_error', 'if', 'loop', 'when', 'vars', 'env', 'imports', 'template', 'secrets'])(
    'rejects unknown root field %s',
    (key) => {
      caseInvalid({ ...base, steps: [{ action: 'home' }], [key]: 'x' }, `/${key}`);
    },
  );

  it.each([
    'script',
    'if',
    'loop',
    'foreach',
    'js',
    'eval',
    'expression',
    'on_failure',
    'continue_on_failure',
  ])('rejects unknown step field %s', (key) => {
    caseInvalid({ ...base, steps: [{ action: 'home', [key]: true }] }, `/steps/0/${key}`);
  });

  it('rejects script/eval keys inside assertions and evidence and unsupported DSL versions', () => {
    caseInvalid(
      {
        ...base,
        steps: [
          {
            action: 'assert',
            assertions: [{ that: 'element_exists', by: { type: 'id', value: 'x' }, script: 'x' }],
          },
        ],
      },
      '/steps/0/assertions/0/script',
    );
    caseInvalid(
      {
        ...base,
        steps: [{ action: 'assert', that: 'foreground_app', expected: 'com.example.app', eval: 'x' }],
      },
      '/steps/0/eval',
    );
    caseInvalid({ ...base, steps: [{ action: 'home' }], evidence: { script: 'x' } }, '/evidence/script');
    caseInvalid({ ...base, dsl_version: 2, steps: [{ action: 'home' }] }, '/dsl_version');
    caseInvalid(
      { ...base, target: { kind: 'android', script: 'x' }, steps: [{ action: 'home' }] },
      '/target/script',
    );
  });

  it('treats template-like strings as literal data rather than evaluating them', () => {
    const literal = '${process.env.SECRET} {{7*7}} <%= 1 %>';
    const def = validateCaseDefinition({
      ...base,
      steps: [
        { action: 'input', text: literal },
        { action: 'navigate', url: 'https://example.com/${literal}' },
      ],
    });
    expect(def.steps[0]!.text).toBe(literal);
    expect(def.steps[1]!.url).toBe('https://example.com/${literal}');
  });
});
