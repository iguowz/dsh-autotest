import { describe, expect, it } from 'vitest';
import { AutomationError } from '../../src/contracts/errors.js';
import { sha256Jcs } from '../../src/core/canonical.js';
import {
  validateAssertionInput,
  validateCaseDefinition,
  validateEvidenceRuntimeOverride,
  type NormalizeCaseOptions,
} from '../../src/core/case-dsl.js';

describe('DSL element memory key', () => {
  it('allows memory_key as locator fallback for click/input/set_text', () => {
    const result = validateCaseDefinition(
      withSteps(
        { action: 'click', memory_key: 'login.submit' },
        { action: 'input', memory_key: 'form.user', text: 'alice' },
        { action: 'set_text', memory_key: 'form.pass', text: '', timeout_ms: 5000 },
      ),
    );
    expect(result.steps[0]).toMatchObject({ action: 'click', memory_key: 'login.submit' });
    expect(result.steps[0]?.by).toBeUndefined();
    expect(result.steps[1]).toMatchObject({ action: 'input', memory_key: 'form.user', text: 'alice' });
    expect(result.steps[2]).toMatchObject({ action: 'set_text', memory_key: 'form.pass' });
    expect(result.steps[2]?.by).toBeUndefined();
  });

  it('rejects memory_key on non-element actions and invalid keys', () => {
    invalid(withSteps({ action: 'home', memory_key: 'login.submit' }), '/steps/0/memory_key');
    invalid(withSteps({ action: 'click', memory_key: '' }), '/steps/0/memory_key');
    invalid(withSteps({ action: 'click', memory_key: 'bad key!' }), '/steps/0/memory_key');
    // memory_key + point 回退不安全：记忆只保存稳定元素定位器。
    invalid(
      withSteps({
        action: 'click',
        memory_key: 'login.submit',
        by: { type: 'point', x: 1, y: 1 },
      }),
      '/steps/0/memory_key',
    );
  });
});

const ROOT = { dsl_version: 1, name: '最小用例', target: 'android-fake-1' };

function minimal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...ROOT, steps: [{ action: 'home' }], ...overrides };
}

function withSteps(...steps: unknown[]): Record<string, unknown> {
  return { ...ROOT, steps };
}

function invalid(raw: unknown, pointer: string | null, opts?: NormalizeCaseOptions): AutomationError {
  let thrown: unknown;
  try {
    validateCaseDefinition(raw, opts);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(AutomationError);
  const error = thrown as AutomationError;
  expect(error.safe.code).toBe('CASE_INVALID');
  expect(error.safe.retryable).toBe(false);
  if (pointer === null) expect(error.safe.details?.pointer).toBeUndefined();
  else expect(error.safe.details?.pointer).toBe(pointer);
  return error;
}

const idBy = { type: 'id', value: 'btn_login' };
const textBy = { type: 'text', value: '提示' };
const refBy = { type: 'ref', value: 'e1-1' };
const pointBy = { type: 'point', x: 10, y: 20 };
const defaultRetry = { max_attempts: 1, backoff_ms: 250 };

describe('validateCaseDefinition minimal and complete examples', () => {
  it('normalizes a minimal case, fills defaults, hashes and freezes it', () => {
    const def = validateCaseDefinition(minimal());
    expect(def.dsl_version).toBe(1);
    expect(def.name).toBe('最小用例');
    expect(def.target).toBe('android-fake-1');
    expect(def.timeout_ms).toBe(300_000);
    expect(def.evidence).toEqual({ screenshots: 'on_failure', structures: 'on_failure', metrics: false });
    expect(def.steps).toEqual([
      { action: 'home', retry: defaultRetry, wait: { stable: true, quiet_ms: 300, timeout_ms: 10_000 } },
    ]);
    expect(def.case_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(def).not.toHaveProperty('description');
    expect(Object.isFrozen(def)).toBe(true);
    expect(Object.isFrozen(def.steps)).toBe(true);
    expect(Object.isFrozen(def.steps[0])).toBe(true);
    expect(Object.isFrozen(def.steps[0]!.wait)).toBe(true);
    expect(Object.isFrozen(def.evidence)).toBe(true);
    expect(() => {
      (def as { name: string }).name = 'changed';
    }).toThrow(TypeError);
    expect(() => {
      (def.steps as unknown[]).push({ action: 'back' });
    }).toThrow(TypeError);

    const { case_hash: hash, ...rest } = def;
    expect(hash).toBe(sha256Jcs(rest));
  });

  it('uses expectedConfig static_quiet_ms and case timeout defaults when supplied', () => {
    const def = validateCaseDefinition(minimal(), {
      expectedConfig: { static_quiet_ms: 75 },
      case_timeout_default_ms: 45_000,
    });
    expect(def.timeout_ms).toBe(45_000);
    expect(def.steps[0]!.wait).toEqual({ stable: true, quiet_ms: 75, timeout_ms: 10_000 });
    const explicit = validateCaseDefinition(minimal({ timeout_ms: 45_000, steps: [{ action: 'home' }] }), {
      expectedConfig: { static_quiet_ms: 75 },
    });
    expect(explicit.steps[0]!.wait!.quiet_ms).toBe(75);
    expect(explicit.timeout_ms).toBe(45_000);
  });

  it('accepts a full example covering every action and normalizes nested defaults', () => {
    const raw = {
      dsl_version: 1,
      name: '完整示例',
      description: '演示全部动作',
      target: { kind: 'android', transport: 'adb', package: 'com.example.app' },
      timeout_ms: 60_000,
      evidence: { screenshots: 'each_step', structures: 'none', metrics: true },
      steps: [
        {
          id: 's1',
          action: 'wait_stable',
          quiet_ms: 50,
          timeout_ms: 5_000,
          retry: { max_attempts: 3, backoff_ms: 10 },
        },
        {
          id: 's2',
          action: 'click',
          by: pointBy,
          button: 'right',
          count: 2,
          wait: { stable: false, quiet_ms: 10, timeout_ms: 500 },
        },
        {
          id: 's3',
          action: 'click',
          by: { type: 'role', value: 'button', name: '登录' },
          frame_path: ['main', 'iframe-0'],
          within: 'e1-1',
        },
        { id: 's4', action: 'swipe', from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, duration_ms: 500 },
        { id: 's5', action: 'input', text: 'hello', by: idBy },
        { id: 's6', action: 'set_text', by: refBy, text: '' },
        { id: 's7', action: 'key', key: 'enter' },
        { id: 's8', action: 'back' },
        { id: 's9', action: 'launch', app: 'com.example.app', activity: '.MainActivity' },
        { id: 's10', action: 'install', app: 'com.example.app', apk_path: 'C:\\apks\\app.apk' },
        { id: 's11', action: 'uninstall', app: 'com.example.app', keep_data: true },
        { id: 's12', action: 'navigate', url: 'https://example.com/' },
        { id: 's13', action: 'switch_context', frame_path: [] },
        {
          id: 's14',
          action: 'assert',
          assertions: [
            { id: 'a1', that: 'element_exists', by: idBy },
            {
              id: 'a2',
              that: 'text_contains',
              by: { type: 'text', value: '提示', exact: false },
              expected: '欢迎',
              case_sensitive: false,
            },
          ],
          frame_path: ['main'],
          continue_on_failure: false,
        },
        { id: 's15', action: 'assert', that: 'count', by: idBy, expected: 2, op: 'gte' },
        { id: 's16', action: 'metrics', scope: 'app', duration_ms: 2_000 },
      ],
    };
    const def = validateCaseDefinition(raw);
    expect(def.name).toBe('完整示例');
    expect(def.description).toBe('演示全部动作');
    expect(def.target).toEqual({ kind: 'android', transport: 'adb', package: 'com.example.app' });
    expect(def.timeout_ms).toBe(60_000);
    expect(def.evidence).toEqual({ screenshots: 'each_step', structures: 'none', metrics: true });
    expect(def.steps).toHaveLength(16);
    expect(def.steps.map((step) => step.id)).toEqual(Array.from({ length: 16 }, (_, i) => `s${i + 1}`));

    const defaultWait = { stable: true, quiet_ms: 300, timeout_ms: 10_000 };
    expect(def.steps[0]).toEqual({
      id: 's1',
      action: 'wait_stable',
      timeout_ms: 5_000,
      retry: { max_attempts: 3, backoff_ms: 10 },
      quiet_ms: 50,
    });
    expect(def.steps[1]).toEqual({
      id: 's2',
      action: 'click',
      by: { type: 'point', x: 10, y: 20 },
      button: 'right',
      count: 2,
      retry: defaultRetry,
      wait: { stable: false, quiet_ms: 10, timeout_ms: 500 },
    });
    expect(def.steps[2]).toEqual({
      id: 's3',
      action: 'click',
      by: { type: 'role', value: 'button', name: '登录' },
      frame_path: ['main', 'iframe-0'],
      within: 'e1-1',
      retry: defaultRetry,
      wait: defaultWait,
    });
    expect(def.steps[3]).toEqual({
      id: 's4',
      action: 'swipe',
      from: { x: 1, y: 2 },
      to: { x: 3, y: 4 },
      duration_ms: 500,
      retry: defaultRetry,
      wait: defaultWait,
    });
    expect(def.steps[4]).toEqual({
      id: 's5',
      action: 'input',
      text: 'hello',
      by: idBy,
      retry: defaultRetry,
      wait: defaultWait,
    });
    expect(def.steps[5]).toEqual({
      id: 's6',
      action: 'set_text',
      by: refBy,
      text: '',
      retry: defaultRetry,
      wait: defaultWait,
    });
    expect(def.steps[6]).toEqual({
      id: 's7',
      action: 'key',
      key: 'enter',
      retry: defaultRetry,
      wait: defaultWait,
    });
    expect(def.steps[7]).toEqual({ id: 's8', action: 'back', retry: defaultRetry, wait: defaultWait });
    expect(def.steps[8]).toEqual({
      id: 's9',
      action: 'launch',
      app: 'com.example.app',
      activity: 'com.example.app.MainActivity',
      retry: defaultRetry,
      wait: defaultWait,
    });
    expect(def.steps[9]).toEqual({
      id: 's10',
      action: 'install',
      app: 'com.example.app',
      apk_path: 'C:\\apks\\app.apk',
      retry: defaultRetry,
      wait: defaultWait,
    });
    expect(def.steps[10]).toEqual({
      id: 's11',
      action: 'uninstall',
      app: 'com.example.app',
      keep_data: true,
      retry: defaultRetry,
      wait: defaultWait,
    });
    expect(def.steps[11]).toEqual({
      id: 's12',
      action: 'navigate',
      url: 'https://example.com/',
      retry: defaultRetry,
      wait: defaultWait,
    });
    expect(def.steps[12]).toEqual({
      id: 's13',
      action: 'switch_context',
      frame_path: ['main'],
      retry: defaultRetry,
    });
    expect(def.steps[13]).toEqual({
      id: 's14',
      action: 'assert',
      assertions: [
        { id: 'a1', that: 'element_exists', by: idBy },
        {
          id: 'a2',
          that: 'text_contains',
          by: { type: 'text', value: '提示', exact: false },
          expected: '欢迎',
          case_sensitive: false,
        },
      ],
      frame_path: ['main'],
      continue_on_failure: false,
      retry: defaultRetry,
    });
    expect(def.steps[14]).toEqual({
      id: 's15',
      action: 'assert',
      that: 'count',
      by: idBy,
      expected: 2,
      op: 'gte',
      retry: defaultRetry,
    });
    expect(def.steps[15]).toEqual({
      id: 's16',
      action: 'metrics',
      scope: 'app',
      duration_ms: 2_000,
      retry: defaultRetry,
    });
  });

  it('does not mutate the caller raw case object', () => {
    const raw = minimal({ steps: [{ action: 'click', by: { ...idBy } }] });
    const snapshot = JSON.stringify(raw);
    validateCaseDefinition(raw);
    expect(JSON.stringify(raw)).toBe(snapshot);
  });
});

describe('case_hash stability and evidence override isolation', () => {
  it('is stable across key order and repeated calls, and changes with normalized inputs', () => {
    const a = validateCaseDefinition(
      withSteps({
        action: 'click',
        by: { type: 'id', value: 'btn_login' },
        wait: { stable: true, quiet_ms: 300, timeout_ms: 10_000 },
      }),
    );
    const reordered = validateCaseDefinition({
      steps: [
        {
          wait: { timeout_ms: 10_000, quiet_ms: 300, stable: true },
          by: { value: 'btn_login', type: 'id' },
          action: 'click',
        },
      ],
      target: 'android-fake-1',
      name: '最小用例',
      dsl_version: 1,
    });
    expect(reordered.case_hash).toBe(a.case_hash);
    expect(validateCaseDefinition(minimal()).case_hash).toBe(validateCaseDefinition(minimal()).case_hash);

    const differentName = validateCaseDefinition(minimal({ name: '另一个用例' }));
    const differentTarget = validateCaseDefinition(minimal({ target: 'web-fake-1' }));
    const differentTimeout = validateCaseDefinition(minimal({ timeout_ms: 300_001 }));
    const differentEvidence = validateCaseDefinition(minimal({ evidence: { screenshots: 'each_step' } }));
    const differentSteps = validateCaseDefinition(withSteps({ action: 'back' }));
    const hashes = new Set([
      a.case_hash,
      differentName.case_hash,
      differentTarget.case_hash,
      differentTimeout.case_hash,
      differentEvidence.case_hash,
      differentSteps.case_hash,
    ]);
    expect(hashes.size).toBe(6);
    const withDescription = validateCaseDefinition(minimal({ description: '说明' }));
    expect(withDescription.case_hash).not.toBe(validateCaseDefinition(minimal()).case_hash);
  });

  it('treats omitted defaults and explicitly specified defaults as the same hash', () => {
    const omitted = validateCaseDefinition(withSteps({ action: 'click', by: idBy }));
    const explicit = validateCaseDefinition(
      minimal({
        timeout_ms: 300_000,
        evidence: { screenshots: 'on_failure', structures: 'on_failure', metrics: false },
        steps: [{ action: 'click', by: idBy, wait: { stable: true, quiet_ms: 300, timeout_ms: 10_000 } }],
      }),
    );
    expect(explicit.case_hash).toBe(omitted.case_hash);
    expect(explicit.steps).toEqual(omitted.steps);
  });

  it('normalizes evidence and validates runtime overrides separately from case_hash', () => {
    expect(validateCaseDefinition(minimal({ evidence: { screenshots: 'each_step' } })).evidence).toEqual({
      screenshots: 'each_step',
      structures: 'on_failure',
      metrics: false,
    });
    expect(validateCaseDefinition(minimal({ evidence: {} })).evidence).toEqual({
      screenshots: 'on_failure',
      structures: 'on_failure',
      metrics: false,
    });
    invalid(minimal({ evidence: { screenshots: 'always' } }), '/evidence/screenshots');
    invalid(minimal({ evidence: { structures: 'never' } }), '/evidence/structures');
    invalid(minimal({ evidence: { metrics: 'yes' } }), '/evidence/metrics');
    invalid(minimal({ evidence: { extra: true } }), '/evidence/extra');
    invalid(minimal({ evidence: null }), '/evidence');
    invalid(minimal({ evidence: [] }), '/evidence');

    expect(validateEvidenceRuntimeOverride(undefined)).toEqual({});
    expect(validateEvidenceRuntimeOverride({ screenshots: 'none', metrics: true })).toEqual({
      screenshots: 'none',
      metrics: true,
    });
    let thrown: unknown;
    try {
      validateEvidenceRuntimeOverride({});
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AutomationError);
    expect((thrown as AutomationError).safe.details?.pointer).toBe('/evidence');
    try {
      validateEvidenceRuntimeOverride({ screenshots: 'each_step', extra: 1 });
    } catch (error) {
      thrown = error;
    }
    expect((thrown as AutomationError).safe.code).toBe('CASE_INVALID');
    expect((thrown as AutomationError).safe.details?.pointer).toBe('/evidence/extra');
    try {
      validateEvidenceRuntimeOverride({ screenshots: 'bad' });
    } catch (error) {
      thrown = error;
    }
    expect((thrown as AutomationError).safe.details?.pointer).toBe('/evidence/screenshots');

    const raw = minimal({ evidence: { screenshots: 'on_failure', structures: 'none', metrics: false } });
    const before = validateCaseDefinition(raw).case_hash;
    validateEvidenceRuntimeOverride({ screenshots: 'each_step' });
    expect(validateCaseDefinition(raw).case_hash).toBe(before);
  });

  it('normalizes omitted retry defaults consistently (known defect)', () => {
    // DEFECT: validateRetry keeps only provided fields and commonStepFields
    // omits retry entirely when absent, while the documented semantic default
    // is {max_attempts:1, backoff_ms:250}. The normalized definition and hash
    // therefore differ between an omitted retry and the explicit default.
    const omitted = validateCaseDefinition(withSteps({ action: 'home' }));
    const explicit = validateCaseDefinition(
      withSteps({ action: 'home', retry: { max_attempts: 1, backoff_ms: 250 } }),
    );
    expect(omitted.steps[0]!.retry).toEqual({ max_attempts: 1, backoff_ms: 250 });
    expect(explicit.case_hash).toBe(omitted.case_hash);
  });

  it('fills per-field defaults inside an explicit partial wait (known defect)', () => {
    // DEFECT: validateWait returns only the supplied keys. Runtime
    // normalizeWaitOptions applies stable/quiet_ms/timeout_ms defaults per
    // field, so the normalized definition and hash differ from runtime meaning.
    const partial = validateCaseDefinition(withSteps({ action: 'click', by: idBy, wait: { stable: false } }));
    const full = validateCaseDefinition(
      withSteps({ action: 'click', by: idBy, wait: { stable: false, quiet_ms: 300, timeout_ms: 10_000 } }),
    );
    expect(partial.steps[0]!.wait).toEqual({ stable: false, quiet_ms: 300, timeout_ms: 10_000 });
    expect(partial.case_hash).toBe(full.case_hash);
  });
});

describe('root and step structure validation', () => {
  it.each([
    ['null root', null, null],
    ['array root', [], null],
    ['string root', 'x', null],
    ['number root', 1, null],
  ] as const)('rejects %s without a pointer', (_label, raw, pointer) => {
    invalid(raw, pointer);
  });

  it('rejects unknown root keys, version drift, and bad name/description/target', () => {
    invalid(minimal({ extra: true }), '/extra');
    invalid({ ...ROOT, steps: [{ action: 'home' }], script: 'doEvil()' }, '/script');
    const missingVersion: Record<string, unknown> = { name: 'x', target: 't', steps: [{ action: 'home' }] };
    invalid(missingVersion, '/dsl_version');
    for (const version of [0, 2, '1', null, true]) invalid(minimal({ dsl_version: version }), '/dsl_version');
    invalid({ ...ROOT, name: undefined, steps: [{ action: 'home' }] }, '/name');
    invalid(minimal({ name: '' }), '/name');
    invalid(minimal({ name: 'x'.repeat(201) }), '/name');
    invalid(minimal({ name: 5 }), '/name');
    invalid(minimal({ description: 'x'.repeat(2001) }), '/description');
    invalid(minimal({ description: 5 }), '/description');

    const noTarget: Record<string, unknown> = { dsl_version: 1, name: 'x', steps: [{ action: 'home' }] };
    invalid(noTarget, '/target');
    invalid(minimal({ target: '' }), '/target');
    invalid(minimal({ target: 'x'.repeat(65) }), '/target');
    invalid(minimal({ target: 123 }), '/target');
    invalid(minimal({ target: {} }), '/target');
    invalid(minimal({ target: { kind: 'android', extra: 1 } }), '/target/extra');
    invalid(minimal({ target: { kind: 'windows' } }), '/target/kind');
    invalid(minimal({ target: { transport: 'ssh' } }), '/target/transport');
    invalid(minimal({ target: { kind: 1 } }), '/target/kind');
    invalid(minimal({ target: { app: '' } }), '/target/app');
    invalid(minimal({ target: { app: 'x'.repeat(129) } }), '/target/app');
    invalid(minimal({ target: { package: 'x'.repeat(129) } }), '/target/package');
    invalid(minimal({ target: { serial: '' } }), '/target/serial');
    invalid(minimal({ target: { origin: 'x'.repeat(257) } }), '/target/origin');
    // Valid selector forms still parse.
    expect(validateCaseDefinition(minimal({ target: { origin: 'https://example.com' } })).target).toEqual({
      origin: 'https://example.com',
    });
  });

  it('enforces case timeout bounds', () => {
    invalid(minimal({ timeout_ms: 999 }), '/timeout_ms');
    invalid(minimal({ timeout_ms: 3_600_001 }), '/timeout_ms');
    invalid(minimal({ timeout_ms: 1_500.5 }), '/timeout_ms');
    invalid(minimal({ timeout_ms: '5000' }), '/timeout_ms');
    expect(validateCaseDefinition(minimal({ timeout_ms: 1_000 })).timeout_ms).toBe(1_000);
    expect(validateCaseDefinition(minimal({ timeout_ms: 3_600_000 })).timeout_ms).toBe(3_600_000);
  });

  it('rejects case byte overflow and non-serializable input as CASE_INVALID', () => {
    invalid(minimal({ description: 'a'.repeat(300_000) }), null);
    const cyclic: Record<string, unknown> = minimal();
    cyclic.self = cyclic;
    invalid(cyclic, null);
  });

  it('rejects bad or oversized steps arrays', () => {
    invalid({ ...ROOT, steps: undefined }, '/steps');
    invalid({ ...ROOT, steps: {} }, '/steps');
    invalid({ ...ROOT, steps: [] }, '/steps');
    invalid(withSteps(...Array.from({ length: 201 }, () => ({ action: 'home' }))), '/steps');
    expect(
      validateCaseDefinition(withSteps(...Array.from({ length: 200 }, () => ({ action: 'home' })))).steps,
    ).toHaveLength(200);
    invalid(withSteps(null), '/steps/0');
    invalid(withSteps('home'), '/steps/0');
    invalid(withSteps({}), '/steps/0/action');
    invalid(withSteps({ action: 'jump' }), '/steps/0/action');
    invalid(withSteps({ action: 1 }), '/steps/0/action');
  });

  it('validates step ids, unique ids, timeout and retry fields', () => {
    invalid(withSteps({ action: 'home', id: '1bad' }), '/steps/0/id');
    invalid(withSteps({ action: 'home', id: 'a'.repeat(65) }), '/steps/0/id');
    invalid(withSteps({ action: 'home', id: 3 }), '/steps/0/id');
    invalid(withSteps({ id: 'dup', action: 'home' }, { id: 'dup', action: 'back' }), '/steps/1/id');
    expect(
      validateCaseDefinition(withSteps({ id: 'A' + 'a'.repeat(63), action: 'home' })).steps[0]!.id,
    ).toHaveLength(64);

    invalid(withSteps({ action: 'home', timeout_ms: 99 }), '/steps/0/timeout_ms');
    invalid(withSteps({ action: 'home', timeout_ms: 600_001 }), '/steps/0/timeout_ms');
    invalid(withSteps({ action: 'home', timeout_ms: 100.5 }), '/steps/0/timeout_ms');
    invalid(withSteps({ action: 'home', timeout_ms: '100' }), '/steps/0/timeout_ms');
    expect(validateCaseDefinition(withSteps({ action: 'home', timeout_ms: 100 })).steps[0]!.timeout_ms).toBe(
      100,
    );
    expect(
      validateCaseDefinition(withSteps({ action: 'home', timeout_ms: 600_000 })).steps[0]!.timeout_ms,
    ).toBe(600_000);

    invalid(withSteps({ action: 'home', retry: 'x' }), '/steps/0/retry');
    invalid(withSteps({ action: 'home', retry: { extra: 1 } }), '/steps/0/retry/extra');
    invalid(withSteps({ action: 'home', retry: { max_attempts: 0 } }), '/steps/0/retry/max_attempts');
    invalid(withSteps({ action: 'home', retry: { max_attempts: 6 } }), '/steps/0/retry/max_attempts');
    invalid(withSteps({ action: 'home', retry: { max_attempts: 1.5 } }), '/steps/0/retry/max_attempts');
    invalid(withSteps({ action: 'home', retry: { backoff_ms: -1 } }), '/steps/0/retry/backoff_ms');
    invalid(withSteps({ action: 'home', retry: { backoff_ms: 10_001 } }), '/steps/0/retry/backoff_ms');
    invalid(withSteps({ action: 'home', retry: { backoff_ms: 1.5 } }), '/steps/0/retry/backoff_ms');
    const retry = validateCaseDefinition(
      withSteps({ action: 'home', retry: { max_attempts: 5, backoff_ms: 10_000 } }),
    ).steps[0]!.retry;
    expect(retry).toEqual({ max_attempts: 5, backoff_ms: 10_000 });
  });

  it('validates wait objects and rejects them for actions that do not accept wait', () => {
    invalid(withSteps({ action: 'click', by: idBy, wait: 'x' }), '/steps/0/wait');
    invalid(withSteps({ action: 'click', by: idBy, wait: { extra: 1 } }), '/steps/0/wait/extra');
    invalid(withSteps({ action: 'click', by: idBy, wait: { stable: 1 } }), '/steps/0/wait/stable');
    invalid(withSteps({ action: 'click', by: idBy, wait: { quiet_ms: -1 } }), '/steps/0/wait/quiet_ms');
    invalid(withSteps({ action: 'click', by: idBy, wait: { quiet_ms: 10_001 } }), '/steps/0/wait/quiet_ms');
    invalid(withSteps({ action: 'click', by: idBy, wait: { quiet_ms: 1.5 } }), '/steps/0/wait/quiet_ms');
    invalid(withSteps({ action: 'click', by: idBy, wait: { timeout_ms: 99 } }), '/steps/0/wait/timeout_ms');
    invalid(
      withSteps({ action: 'click', by: idBy, wait: { timeout_ms: 600_001 } }),
      '/steps/0/wait/timeout_ms',
    );
    const wait = validateCaseDefinition(
      withSteps({ action: 'click', by: idBy, wait: { stable: false, quiet_ms: 0, timeout_ms: 100 } }),
    ).steps[0]!.wait;
    expect(wait).toEqual({ stable: false, quiet_ms: 0, timeout_ms: 100 });
    const maxWait = validateCaseDefinition(
      withSteps({ action: 'home', wait: { quiet_ms: 10_000, timeout_ms: 600_000 } }),
    ).steps[0]!.wait;
    expect(maxWait).toEqual({ stable: true, quiet_ms: 10_000, timeout_ms: 600_000 });

    invalid(withSteps({ action: 'wait_stable', wait: {} }), '/steps/0/wait');
    invalid(withSteps({ action: 'metrics', wait: {} }), '/steps/0/wait');
    invalid(withSteps({ action: 'switch_context', frame_path: [], wait: {} }), '/steps/0/wait');
    invalid(withSteps({ action: 'wait_stable', by: idBy }), '/steps/0/by');
    invalid(withSteps({ action: 'wait_stable', quiet_ms: 10_001 }), '/steps/0/quiet_ms');
    invalid(withSteps({ action: 'wait_stable', quiet_ms: -1 }), '/steps/0/quiet_ms');
    expect(
      validateCaseDefinition(withSteps({ action: 'wait_stable', quiet_ms: 0, timeout_ms: 100 })).steps[0],
    ).toEqual({
      action: 'wait_stable',
      quiet_ms: 0,
      timeout_ms: 100,
      retry: defaultRetry,
    });
  });
});

describe('DSL action matrix', () => {
  it('validates click locators, frame/within combinations, button and count', () => {
    invalid(withSteps({ action: 'click' }), '/steps/0/by');
    invalid(withSteps({ action: 'click', by: { type: 'point', x: 1 } }), '/steps/0/by/y');
    invalid(withSteps({ action: 'click', by: { type: 'point', x: -1, y: 2 } }), '/steps/0/by/x');
    invalid(withSteps({ action: 'click', by: { type: 'point', x: 1, y: '2' } }), '/steps/0/by/y');
    invalid(withSteps({ action: 'click', by: { type: 'point', x: 1, y: 2, extra: 1 } }), '/steps/0/by/extra');
    invalid(
      withSteps({ action: 'click', by: { type: 'point', x: 1, y: 2, space: 'css' } }),
      '/steps/0/by/space',
    );
    invalid(
      withSteps({ action: 'click', by: { type: 'point', x: 1, y: 2 }, frame_path: ['main'] }),
      '/steps/0',
    );
    invalid(withSteps({ action: 'click', by: { type: 'point', x: 1, y: 2 }, within: 'e1-1' }), '/steps/0');
    expect(
      validateCaseDefinition(
        withSteps({ action: 'click', by: { type: 'point', x: 1, y: 2, space: 'capture_px' } }),
      ).steps[0]!.by,
    ).toEqual({
      type: 'point',
      x: 1,
      y: 2,
    });

    invalid(withSteps({ action: 'click', by: { type: 'alias', value: 'x' } }), '/steps/0/by/type');
    invalid(withSteps({ action: 'click', by: { type: 'point', x: 1, y: 2, type2: 1 } }), '/steps/0/by/type2');
    invalid(withSteps({ action: 'click', by: { type: 'id', value: '' } }), '/steps/0/by/value');
    invalid(withSteps({ action: 'click', by: { type: 'id', value: 'x'.repeat(257) } }), '/steps/0/by/value');
    invalid(withSteps({ action: 'click', by: { type: 'id', value: 'x', extra: 1 } }), '/steps/0/by/extra');
    invalid(withSteps({ action: 'click', by: { type: 'ref', value: 'x' } }), '/steps/0/by/value');
    invalid(withSteps({ action: 'click', by: { type: 'text', value: '' } }), '/steps/0/by/value');
    invalid(
      withSteps({ action: 'click', by: { type: 'text', value: 'x', exact: 'yes' } }),
      '/steps/0/by/exact',
    );
    invalid(
      withSteps({ action: 'click', by: { type: 'role', value: 'button', name: '' } }),
      '/steps/0/by/name',
    );
    invalid(
      withSteps({ action: 'click', by: { type: 'accessibility_id', value: 'x'.repeat(257) } }),
      '/steps/0/by/value',
    );
    invalid(withSteps({ action: 'click', by: refBy, frame_path: ['main'] }), '/steps/0');
    invalid(withSteps({ action: 'click', by: refBy, within: 'e1-1' }), '/steps/0');
    expect(validateCaseDefinition(withSteps({ action: 'click', by: refBy })).steps[0]!.by).toEqual(refBy);
    invalid(withSteps({ action: 'click', by: idBy, frame_path: ['main', 'bad'] }), '/steps/0/frame_path/1');
    invalid(withSteps({ action: 'click', by: idBy, frame_path: 'main' }), '/steps/0/frame_path');
    invalid(
      withSteps({ action: 'click', by: idBy, frame_path: Array.from({ length: 9 }, () => 'main') }),
      '/steps/0/frame_path',
    );
    invalid(withSteps({ action: 'click', by: idBy, frame_path: [1] }), '/steps/0/frame_path/0');
    invalid(withSteps({ action: 'click', by: idBy, within: 'bad' }), '/steps/0/within');
    invalid(withSteps({ action: 'click', by: idBy, within: '' }), '/steps/0/within');
    invalid(withSteps({ action: 'click', by: idBy, within: 1 }), '/steps/0/within');
    expect(
      validateCaseDefinition(
        withSteps({ action: 'click', by: idBy, frame_path: ['main', 'iframe-0'], within: 'e1-1' }),
      ).steps[0]!.frame_path,
    ).toEqual(['main', 'iframe-0']);
    invalid(withSteps({ action: 'click', by: idBy, button: 'middle2' }), '/steps/0/button');
    invalid(withSteps({ action: 'click', by: idBy, count: 0 }), '/steps/0/count');
    invalid(withSteps({ action: 'click', by: idBy, count: 3 }), '/steps/0/count');
    invalid(withSteps({ action: 'click', by: idBy, count: 1.5 }), '/steps/0/count');
    expect(
      validateCaseDefinition(withSteps({ action: 'click', by: idBy, button: 'middle', count: 1 })).steps[0],
    ).toMatchObject({
      button: 'middle',
      count: 1,
    });
    invalid(withSteps({ action: 'click', by: idBy, text: 'x' }), '/steps/0/text');
  });

  it('validates swipe points, duration bounds and required endpoints', () => {
    invalid(withSteps({ action: 'swipe', to: { x: 1, y: 2 } }), '/steps/0/from');
    invalid(withSteps({ action: 'swipe', from: { x: 1, y: 2 } }), '/steps/0/to');
    invalid(withSteps({ action: 'swipe', from: { x: -1, y: 2 }, to: { x: 3, y: 4 } }), '/steps/0/from/x');
    invalid(withSteps({ action: 'swipe', from: { x: 1 }, to: { x: 3, y: 4 } }), '/steps/0/from');
    invalid(
      withSteps({ action: 'swipe', from: { x: 1, y: 2, extra: 1 }, to: { x: 3, y: 4 } }),
      '/steps/0/from/extra',
    );
    invalid(
      withSteps({ action: 'swipe', from: { x: 1, y: 2 }, to: { x: 3, y: Number.NaN } }),
      '/steps/0/to/y',
    );
    invalid(
      withSteps({ action: 'swipe', from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, duration_ms: 49 }),
      '/steps/0/duration_ms',
    );
    invalid(
      withSteps({ action: 'swipe', from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, duration_ms: 5_001 }),
      '/steps/0/duration_ms',
    );
    invalid(
      withSteps({ action: 'swipe', from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, duration_ms: 100.5 }),
      '/steps/0/duration_ms',
    );
    invalid(
      withSteps({ action: 'swipe', from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, by: idBy }),
      '/steps/0/by',
    );
    const swipe = validateCaseDefinition(
      withSteps({ action: 'swipe', from: { x: 0, y: 0 }, to: { x: 9, y: 9 } }),
    ).steps[0]!;
    expect(swipe).toEqual({
      action: 'swipe',
      from: { x: 0, y: 0 },
      to: { x: 9, y: 9 },
      duration_ms: 300,
      retry: defaultRetry,
      wait: { stable: true, quiet_ms: 300, timeout_ms: 10_000 },
    });
    expect(
      validateCaseDefinition(
        withSteps({ action: 'swipe', from: { x: 0, y: 0 }, to: { x: 1, y: 1 }, duration_ms: 50 }),
      ).steps[0]!.duration_ms,
    ).toBe(50);
    expect(
      validateCaseDefinition(
        withSteps({ action: 'swipe', from: { x: 0, y: 0 }, to: { x: 1, y: 1 }, duration_ms: 5_000 }),
      ).steps[0]!.duration_ms,
    ).toBe(5_000);
  });

  it('validates input and set_text text/locator constraints', () => {
    invalid(withSteps({ action: 'input' }), '/steps/0/text');
    invalid(withSteps({ action: 'input', text: '' }), '/steps/0/text');
    invalid(withSteps({ action: 'input', text: 'x'.repeat(4_097) }), '/steps/0/text');
    invalid(withSteps({ action: 'input', text: 5 }), '/steps/0/text');
    invalid(withSteps({ action: 'input', text: 'x', by: pointBy }), '/steps/0/by/type');
    invalid(withSteps({ action: 'input', text: 'x', by: refBy, frame_path: ['main'] }), '/steps/0');
    invalid(withSteps({ action: 'input', text: 'x', by: refBy, within: 'e1-1' }), '/steps/0');
    invalid(withSteps({ action: 'input', text: 'x', frame_path: ['main'] }), '/steps/0');
    invalid(withSteps({ action: 'input', text: 'x', within: 'e1-1' }), '/steps/0');
    invalid(
      withSteps({ action: 'input', text: 'x', by: { type: 'id', value: 'a' }, frame_path: ['bad'] }),
      '/steps/0/frame_path/0',
    );
    const input = validateCaseDefinition(
      withSteps({ action: 'input', text: 'x'.repeat(4_096), by: idBy, within: 'e1-1' }),
    ).steps[0]!;
    expect(input.text).toHaveLength(4_096);
    expect(input.by).toEqual(idBy);
    expect(input.within).toBe('e1-1');
    const noBy = validateCaseDefinition(withSteps({ action: 'input', text: 'hello' })).steps[0]!;
    expect(noBy).toEqual({
      action: 'input',
      text: 'hello',
      retry: defaultRetry,
      wait: { stable: true, quiet_ms: 300, timeout_ms: 10_000 },
    });

    invalid(withSteps({ action: 'set_text', text: 'x' }), '/steps/0/by');
    invalid(withSteps({ action: 'set_text', by: idBy }), '/steps/0/text');
    invalid(withSteps({ action: 'set_text', by: pointBy, text: 'x' }), '/steps/0/by/type');
    invalid(withSteps({ action: 'set_text', by: refBy, text: 'x', frame_path: ['main'] }), '/steps/0');
    invalid(withSteps({ action: 'set_text', by: refBy, text: 'x', within: 'e1-1' }), '/steps/0');
    invalid(withSteps({ action: 'set_text', by: idBy, text: 'x'.repeat(4_097) }), '/steps/0/text');
    const setText = validateCaseDefinition(withSteps({ action: 'set_text', by: idBy, text: '' })).steps[0]!;
    expect(setText).toEqual({
      action: 'set_text',
      by: idBy,
      text: '',
      retry: defaultRetry,
      wait: { stable: true, quiet_ms: 300, timeout_ms: 10_000 },
    });
  });

  it('validates key, home and back fields', () => {
    invalid(withSteps({ action: 'key' }), '/steps/0/key');
    invalid(withSteps({ action: 'key', key: 'space' }), '/steps/0/key');
    invalid(withSteps({ action: 'key', key: 1 }), '/steps/0/key');
    for (const key of ['enter', 'delete', 'tab', 'escape', 'volume_up', 'volume_down']) {
      expect(validateCaseDefinition(withSteps({ action: 'key', key })).steps[0]!.key).toBe(key);
    }
    invalid(withSteps({ action: 'key', key: 'enter', by: idBy }), '/steps/0/by');
    expect(validateCaseDefinition(withSteps({ action: 'home' })).steps[0]).toEqual({
      action: 'home',
      retry: defaultRetry,
      wait: { stable: true, quiet_ms: 300, timeout_ms: 10_000 },
    });
    expect(validateCaseDefinition(withSteps({ action: 'back' })).steps[0]).toEqual({
      action: 'back',
      retry: defaultRetry,
      wait: { stable: true, quiet_ms: 300, timeout_ms: 10_000 },
    });
    invalid(withSteps({ action: 'home', text: 'x' }), '/steps/0/text');
    invalid(withSteps({ action: 'back', by: idBy }), '/steps/0/by');
  });

  it('validates launch, install and uninstall package and activity rules', () => {
    invalid(withSteps({ action: 'launch' }), '/steps/0/app');
    invalid(withSteps({ action: 'launch', app: 'bad app' }), '/steps/0/app');
    invalid(withSteps({ action: 'launch', app: 'x'.repeat(201) }), '/steps/0/app');
    invalid(
      withSteps({ action: 'launch', app: 'com.example.app', activity: 'com.other.MainActivity' }),
      '/steps/0/activity',
    );
    invalid(
      withSteps({ action: 'launch', app: 'com.example.app', activity: 'MainActivity' }),
      '/steps/0/activity',
    );
    invalid(
      withSteps({ action: 'launch', app: 'com.example.app', activity: 'com.example.app/Other' }),
      '/steps/0/activity',
    );
    invalid(withSteps({ action: 'launch', app: 'com.example.app', by: idBy }), '/steps/0/by');
    const normalizedActivity: Array<[string, string]> = [
      ['.MainActivity', 'com.example.app.MainActivity'],
      ['com.example.app/.MainActivity', 'com.example.app/.MainActivity'],
      ['com.example.app.MainActivity', 'com.example.app.MainActivity'],
    ];
    for (const [input, expected] of normalizedActivity) {
      expect(
        validateCaseDefinition(withSteps({ action: 'launch', app: 'com.example.app', activity: input }))
          .steps[0]!.activity,
      ).toBe(expected);
    }
    expect(validateCaseDefinition(withSteps({ action: 'launch', app: 'com.example.app' })).steps[0]).toEqual({
      action: 'launch',
      app: 'com.example.app',
      retry: defaultRetry,
      wait: { stable: true, quiet_ms: 300, timeout_ms: 10_000 },
    });

    invalid(withSteps({ action: 'install' }), '/steps/0/app');
    invalid(withSteps({ action: 'install', app: 'bad app', apk_path: '/a.apk' }), '/steps/0/app');
    invalid(withSteps({ action: 'install', app: 'com.example.app' }), '/steps/0/apk_path');
    invalid(withSteps({ action: 'install', app: 'com.example.app', apk_path: '' }), '/steps/0/apk_path');
    invalid(
      withSteps({ action: 'install', app: 'com.example.app', apk_path: 'x'.repeat(4_097) }),
      '/steps/0/apk_path',
    );
    invalid(
      withSteps({ action: 'install', app: 'com.example.app', apk_path: '/a.apk', keep_data: true }),
      '/steps/0/keep_data',
    );
    expect(
      validateCaseDefinition(withSteps({ action: 'install', app: 'com.example.app', apk_path: '/a.apk' }))
        .steps[0],
    ).toEqual({
      action: 'install',
      app: 'com.example.app',
      apk_path: '/a.apk',
      retry: defaultRetry,
      wait: { stable: true, quiet_ms: 300, timeout_ms: 10_000 },
    });

    invalid(withSteps({ action: 'uninstall' }), '/steps/0/app');
    invalid(withSteps({ action: 'uninstall', app: 'bad app' }), '/steps/0/app');
    invalid(
      withSteps({ action: 'uninstall', app: 'com.example.app', keep_data: 'yes' }),
      '/steps/0/keep_data',
    );
    invalid(withSteps({ action: 'uninstall', app: 'com.example.app', by: idBy }), '/steps/0/by');
    expect(
      validateCaseDefinition(withSteps({ action: 'uninstall', app: 'com.example.app', keep_data: false }))
        .steps[0],
    ).toEqual({
      action: 'uninstall',
      app: 'com.example.app',
      keep_data: false,
      retry: defaultRetry,
      wait: { stable: true, quiet_ms: 300, timeout_ms: 10_000 },
    });
  });

  it('validates navigate and switch_context', () => {
    invalid(withSteps({ action: 'navigate' }), '/steps/0/url');
    invalid(withSteps({ action: 'navigate', url: '' }), '/steps/0/url');
    invalid(withSteps({ action: 'navigate', url: 'x'.repeat(4_097) }), '/steps/0/url');
    invalid(withSteps({ action: 'navigate', url: 5 }), '/steps/0/url');
    invalid(withSteps({ action: 'navigate', url: 'https://example.com', by: idBy }), '/steps/0/by');
    expect(
      validateCaseDefinition(withSteps({ action: 'navigate', url: 'https://example.com/' })).steps[0],
    ).toEqual({
      action: 'navigate',
      url: 'https://example.com/',
      retry: defaultRetry,
      wait: { stable: true, quiet_ms: 300, timeout_ms: 10_000 },
    });

    invalid(withSteps({ action: 'switch_context' }), '/steps/0/frame_path');
    invalid(withSteps({ action: 'switch_context', frame_path: 'main' }), '/steps/0/frame_path');
    invalid(withSteps({ action: 'switch_context', frame_path: ['iframe-0'] }), '/steps/0/frame_path');
    invalid(withSteps({ action: 'switch_context', frame_path: ['main', 'foo'] }), '/steps/0/frame_path/1');
    invalid(
      withSteps({ action: 'switch_context', frame_path: ['main', 'iframe-x'] }),
      '/steps/0/frame_path/1',
    );
    invalid(withSteps({ action: 'switch_context', frame_path: [1] }), '/steps/0/frame_path/0');
    invalid(
      withSteps({ action: 'switch_context', frame_path: Array.from({ length: 9 }, () => 'main') }),
      '/steps/0/frame_path',
    );
    expect(validateCaseDefinition(withSteps({ action: 'switch_context', frame_path: [] })).steps[0]).toEqual({
      action: 'switch_context',
      frame_path: ['main'],
      retry: defaultRetry,
    });
    expect(
      validateCaseDefinition(
        withSteps({ action: 'switch_context', frame_path: ['main', 'iframe-0', 'iframe-2'] }),
      ).steps[0]!.frame_path,
    ).toEqual(['main', 'iframe-0', 'iframe-2']);
  });

  it('validates metrics scope and duration bounds', () => {
    expect(validateCaseDefinition(withSteps({ action: 'metrics' })).steps[0]).toEqual({
      action: 'metrics',
      scope: 'target',
      duration_ms: 1_000,
      retry: defaultRetry,
    });
    for (const scope of ['target', 'app', 'transport', 'plugin']) {
      expect(validateCaseDefinition(withSteps({ action: 'metrics', scope })).steps[0]!.scope).toBe(scope);
    }
    invalid(withSteps({ action: 'metrics', scope: 'global' }), '/steps/0/scope');
    invalid(withSteps({ action: 'metrics', scope: 1 }), '/steps/0/scope');
    invalid(withSteps({ action: 'metrics', duration_ms: 99 }), '/steps/0/duration_ms');
    invalid(withSteps({ action: 'metrics', duration_ms: 600_001 }), '/steps/0/duration_ms');
    invalid(withSteps({ action: 'metrics', duration_ms: 100.5 }), '/steps/0/duration_ms');
    invalid(withSteps({ action: 'metrics', extra: true }), '/steps/0/extra');
    invalid(withSteps({ action: 'metrics', by: idBy }), '/steps/0/by');
    expect(
      validateCaseDefinition(withSteps({ action: 'metrics', duration_ms: 100 })).steps[0]!.duration_ms,
    ).toBe(100);
    expect(
      validateCaseDefinition(withSteps({ action: 'metrics', duration_ms: 600_000 })).steps[0]!.duration_ms,
    ).toBe(600_000);
  });
});

describe('DSL assert validation', () => {
  const exists = { that: 'element_exists', by: idBy };

  it('normalizes single and batch assert steps', () => {
    const single = validateCaseDefinition(withSteps({ action: 'assert', that: 'element_exists', by: idBy }))
      .steps[0]!;
    expect(single).toEqual({ action: 'assert', that: 'element_exists', by: idBy, retry: defaultRetry });
    expect(single).not.toHaveProperty('continue_on_failure');

    const textSingle = validateCaseDefinition(
      withSteps({
        action: 'assert',
        that: 'text_equals',
        by: textBy,
        expected: '提示',
        case_sensitive: false,
      }),
    ).steps[0]!;
    expect(textSingle).toEqual({
      action: 'assert',
      that: 'text_equals',
      by: textBy,
      expected: '提示',
      case_sensitive: false,
      retry: defaultRetry,
    });

    const batch = validateCaseDefinition(
      withSteps({
        action: 'assert',
        assertions: [exists, { id: 'a2', that: 'count', by: idBy, expected: 1, op: 'lte' }],
      }),
    ).steps[0]!;
    expect(batch).toEqual({
      action: 'assert',
      assertions: [
        { that: 'element_exists', by: idBy },
        { id: 'a2', that: 'count', by: idBy, expected: 1, op: 'lte' },
      ],
      continue_on_failure: true,
      retry: defaultRetry,
    });
    const noContinue = validateCaseDefinition(
      withSteps({ action: 'assert', assertions: [exists], frame_path: ['main'], continue_on_failure: false }),
    ).steps[0]!;
    expect(noContinue).toEqual({
      action: 'assert',
      assertions: [exists],
      frame_path: ['main'],
      continue_on_failure: false,
      retry: defaultRetry,
    });
  });

  it('enforces exactly one of that/assertions and forbids continue_on_failure on single asserts', () => {
    invalid(withSteps({ action: 'assert' }), '/steps/0');
    invalid(
      withSteps({ action: 'assert', that: 'element_exists', by: idBy, assertions: [exists] }),
      '/steps/0',
    );
    invalid(withSteps({ action: 'assert', assertions: [] }), '/steps/0/assertions');
    invalid(withSteps({ action: 'assert', assertions: {} }), '/steps/0/assertions');
    invalid(withSteps({ action: 'assert', assertions: 'x' }), '/steps/0/assertions');
    invalid(
      withSteps({ action: 'assert', assertions: Array.from({ length: 101 }, () => exists) }),
      '/steps/0/assertions',
    );
    invalid(withSteps({ action: 'assert', assertions: [null] }), '/steps/0/assertions/0');
    invalid(withSteps({ action: 'assert', assertions: [{}] }), '/steps/0/assertions/0/that');
    invalid(
      withSteps({
        action: 'assert',
        assertions: [exists, { ...exists, id: 'dup' }, { ...exists, id: 'dup' }],
      }),
      '/steps/0/assertions/2/id',
    );
    invalid(withSteps({ action: 'assert', assertions: [exists], extra: 1 }), '/steps/0/extra');
    invalid(withSteps({ action: 'assert', assertions: [exists], frame_path: 'main' }), '/steps/0/frame_path');
    invalid(
      withSteps({ action: 'assert', assertions: [exists], frame_path: ['bad'] }),
      '/steps/0/frame_path/0',
    );
    invalid(
      withSteps({ action: 'assert', assertions: [exists], continue_on_failure: 'yes' }),
      '/steps/0/continue_on_failure',
    );
    invalid(
      withSteps({ action: 'assert', that: 'element_exists', by: idBy, continue_on_failure: false }),
      '/steps/0/continue_on_failure',
    );
    invalid(
      withSteps({ action: 'assert', that: 'element_exists', by: idBy, continue_on_failure: true }),
      '/steps/0/continue_on_failure',
    );
    invalid(withSteps({ action: 'assert', that: 'element_exists', by: idBy, text: 'x' }), '/steps/0/text');
    invalid(withSteps({ action: 'assert', that: 'element_exists', by: idBy, wait: {} }), '/steps/0/wait');

    // 100 assertions is allowed.
    const max = validateCaseDefinition(
      withSteps({ action: 'assert', assertions: Array.from({ length: 100 }, () => exists) }),
    ).steps[0]!;
    expect(max.assertions).toHaveLength(100);
    // Same id in different assert steps is allowed.
    expect(
      validateCaseDefinition(
        withSteps(
          { action: 'assert', assertions: [{ ...exists, id: 'same' }] },
          { action: 'assert', assertions: [{ ...exists, id: 'same' }] },
        ),
      ).steps,
    ).toHaveLength(2);
  });

  it('validates assertion operators, expected values, op/case_sensitive usage, ids and pointers', () => {
    invalid(
      withSteps({ action: 'assert', assertions: [{ that: 'unknown', by: idBy }] }),
      '/steps/0/assertions/0/that',
    );
    invalid(
      withSteps({ action: 'assert', assertions: [{ that: 'element_exists' }] }),
      '/steps/0/assertions/0/by',
    );
    invalid(
      withSteps({ action: 'assert', assertions: [{ that: 'element_exists', by: pointBy }] }),
      '/steps/0/assertions/0/by/type',
    );
    invalid(
      withSteps({ action: 'assert', assertions: [{ ...exists, expected: 'x' }] }),
      '/steps/0/assertions/0/expected',
    );
    invalid(
      withSteps({ action: 'assert', assertions: [{ ...exists, op: 'eq' }] }),
      '/steps/0/assertions/0/op',
    );
    invalid(
      withSteps({ action: 'assert', assertions: [{ ...exists, case_sensitive: true }] }),
      '/steps/0/assertions/0/case_sensitive',
    );
    invalid(
      withSteps({ action: 'assert', assertions: [{ ...exists, extra: 1 }] }),
      '/steps/0/assertions/0/extra',
    );
    invalid(
      withSteps({ action: 'assert', that: 'element_exists', by: idBy, expected: 'x' }),
      '/steps/0/expected',
    );
    invalid(withSteps({ action: 'assert', that: 'element_exists', by: idBy, op: 'eq' }), '/steps/0/op');
    invalid(
      withSteps({ action: 'assert', that: 'element_exists', by: idBy, case_sensitive: true }),
      '/steps/0/case_sensitive',
    );
    invalid(
      withSteps({ action: 'assert', that: 'element_exists', by: idBy, within: 'bad' }),
      '/steps/0/within',
    );
    invalid(
      withSteps({ action: 'assert', that: 'element_exists', by: idBy, frame_path: ['bad'] }),
      '/steps/0/frame_path/0',
    );

    for (const op of ['eq', 'gte', 'lte', 'gt', 'lt']) {
      expect(
        validateCaseDefinition(
          withSteps({ action: 'assert', assertions: [{ that: 'count', by: idBy, expected: 1, op }] }),
        ).steps[0]!.assertions![0]!.op,
      ).toBe(op);
    }
    invalid(
      withSteps({ action: 'assert', assertions: [{ that: 'count', by: idBy, expected: 1, op: 'ne' }] }),
      '/steps/0/assertions/0/op',
    );
    invalid(
      withSteps({ action: 'assert', assertions: [{ that: 'count', by: idBy }] }),
      '/steps/0/assertions/0/expected',
    );
    invalid(
      withSteps({ action: 'assert', assertions: [{ that: 'count', by: idBy, expected: -1 }] }),
      '/steps/0/assertions/0/expected',
    );
    invalid(
      withSteps({ action: 'assert', assertions: [{ that: 'count', by: idBy, expected: 1.5 }] }),
      '/steps/0/assertions/0/expected',
    );
    invalid(
      withSteps({ action: 'assert', assertions: [{ that: 'count', by: idBy, expected: 2_147_483_648 }] }),
      '/steps/0/assertions/0/expected',
    );
    invalid(
      withSteps({ action: 'assert', assertions: [{ that: 'count', by: idBy, expected: '1' }] }),
      '/steps/0/assertions/0/expected',
    );
    invalid(
      withSteps({
        action: 'assert',
        assertions: [{ that: 'count', by: idBy, expected: 1, case_sensitive: true }],
      }),
      '/steps/0/assertions/0/case_sensitive',
    );
    expect(
      validateCaseDefinition(
        withSteps({ action: 'assert', assertions: [{ that: 'count', by: idBy, expected: 0 }] }),
      ).steps[0]!.assertions![0]!.expected,
    ).toBe(0);
    expect(
      validateCaseDefinition(
        withSteps({ action: 'assert', assertions: [{ that: 'count', by: idBy, expected: 2_147_483_647 }] }),
      ).steps[0]!.assertions![0]!.expected,
    ).toBe(2_147_483_647);

    invalid(
      withSteps({ action: 'assert', assertions: [{ that: 'text_equals', by: textBy }] }),
      '/steps/0/assertions/0/expected',
    );
    invalid(
      withSteps({ action: 'assert', assertions: [{ that: 'text_equals', by: textBy, expected: 5 }] }),
      '/steps/0/assertions/0/expected',
    );
    invalid(
      withSteps({
        action: 'assert',
        assertions: [{ that: 'text_equals', by: textBy, expected: 'x'.repeat(4_097) }],
      }),
      '/steps/0/assertions/0/expected',
    );
    invalid(
      withSteps({
        action: 'assert',
        assertions: [{ that: 'text_equals', by: textBy, expected: 'x', op: 'eq' }],
      }),
      '/steps/0/assertions/0/op',
    );
    invalid(
      withSteps({
        action: 'assert',
        assertions: [{ that: 'text_equals', by: textBy, expected: 'x', case_sensitive: 'no' }],
      }),
      '/steps/0/assertions/0/case_sensitive',
    );
    invalid(
      withSteps({ action: 'assert', assertions: [{ that: 'text_contains', by: textBy, expected: '' }] }),
      '/steps/0/assertions/0/expected',
    );
    invalid(
      withSteps({ action: 'assert', assertions: [{ that: 'text_contains', by: textBy, expected: '   \t' }] }),
      '/steps/0/assertions/0/expected',
    );
    expect(
      validateCaseDefinition(
        withSteps({
          action: 'assert',
          assertions: [{ that: 'text_equals', by: textBy, expected: '', case_sensitive: true }],
        }),
      ).steps[0]!.assertions![0],
    ).toEqual({ that: 'text_equals', by: textBy, expected: '', case_sensitive: true });

    for (const that of ['foreground_app', 'url_matches']) {
      invalid(withSteps({ action: 'assert', assertions: [{ that }] }), '/steps/0/assertions/0/expected');
      invalid(
        withSteps({ action: 'assert', assertions: [{ that, expected: 5 }] }),
        '/steps/0/assertions/0/expected',
      );
      invalid(
        withSteps({ action: 'assert', assertions: [{ that, expected: '' }] }),
        '/steps/0/assertions/0/expected',
      );
      invalid(
        withSteps({ action: 'assert', assertions: [{ that, expected: 'x', by: idBy }] }),
        '/steps/0/assertions/0/by',
      );
      invalid(
        withSteps({ action: 'assert', assertions: [{ that, expected: 'x', within: 'e1-1' }] }),
        '/steps/0/assertions/0/within',
      );
      invalid(
        withSteps({ action: 'assert', assertions: [{ that, expected: 'x', op: 'eq' }] }),
        '/steps/0/assertions/0/op',
      );
      invalid(
        withSteps({ action: 'assert', assertions: [{ that, expected: 'x', case_sensitive: false }] }),
        '/steps/0/assertions/0/case_sensitive',
      );
      expect(
        validateCaseDefinition(
          withSteps({ action: 'assert', assertions: [{ that, expected: 'x'.repeat(4_096) }] }),
        ).steps[0]!.assertions![0]!.expected,
      ).toHaveLength(4_096);
    }
    invalid(
      withSteps({ action: 'assert', assertions: [{ that: 'foreground_app', expected: 'x'.repeat(4_097) }] }),
      '/steps/0/assertions/0/expected',
    );

    invalid(
      withSteps({ action: 'assert', that: 'count', by: idBy, expected: 1, op: 'bogus' }),
      '/steps/0/op',
    );
    invalid(
      withSteps({ action: 'assert', that: 'text_equals', by: textBy, expected: 'x', case_sensitive: 'no' }),
      '/steps/0/case_sensitive',
    );
    invalid(
      withSteps({ action: 'assert', that: 'text_contains', by: textBy, expected: '  ' }),
      '/steps/0/expected',
    );
    invalid(
      withSteps({ action: 'assert', that: 'foreground_app', expected: 'com.example.app', by: idBy }),
      '/steps/0/by',
    );
    invalid(
      withSteps({ action: 'assert', that: 'url_matches', expected: 'https://*', within: 'e1-1' }),
      '/steps/0/within',
    );

    invalid(
      withSteps({ action: 'assert', assertions: [{ ...exists, id: '1bad' }] }),
      '/steps/0/assertions/0/id',
    );
    invalid(
      withSteps({ action: 'assert', assertions: [{ ...exists, id: 'a'.repeat(33) }] }),
      '/steps/0/assertions/0/id',
    );
    expect(
      validateCaseDefinition(
        withSteps({ action: 'assert', assertions: [{ ...exists, id: 'A' + 'a'.repeat(31) }] }),
      ).steps[0]!.assertions![0]!.id,
    ).toHaveLength(32);
    invalid(
      withSteps({ action: 'assert', assertions: [{ ...exists, within: 'bad' }] }),
      '/steps/0/assertions/0/within',
    );
    invalid(
      withSteps({ action: 'assert', assertions: [{ ...exists, frame_path: 'main' }] }),
      '/steps/0/assertions/0/frame_path',
    );
    invalid(
      withSteps({ action: 'assert', assertions: [{ ...exists, frame_path: ['bad'] }] }),
      '/steps/0/assertions/0/frame_path/0',
    );
    expect(
      validateCaseDefinition(
        withSteps({
          action: 'assert',
          assertions: [{ ...exists, within: 'e1-1', frame_path: ['main', 'iframe-0'] }],
        }),
      ).steps[0]!.assertions![0]!.frame_path,
    ).toEqual(['main', 'iframe-0']);

    // Locator forms accepted by assertions (including refs, text and role).
    for (const by of [
      { type: 'ref', value: 'e1-1' },
      { type: 'text', value: '提示', exact: true },
      { type: 'role', value: 'button', name: '登录' },
      { type: 'test_id', value: 'btn' },
      { type: 'css', value: '#btn' },
      { type: 'xpath', value: '//button' },
      { type: 'accessibility_id', value: 'btn' },
    ]) {
      expect(
        validateCaseDefinition(withSteps({ action: 'assert', assertions: [{ that: 'element_exists', by }] }))
          .steps[0]!.assertions![0]!.by,
      ).toEqual(by);
    }
  });

  it('rejects single-only fields on batch assert steps (known defect)', () => {
    // DEFECT: the batch branch of the assert validator ignores step-level
    // single-assert fields instead of rejecting them. The action matrix allows
    // only assertions/frame_path/continue_on_failure for the batch form.
    invalid(withSteps({ action: 'assert', assertions: [exists], by: idBy }), '/steps/0/by');
    invalid(withSteps({ action: 'assert', assertions: [exists], expected: 'x' }), '/steps/0/expected');
    invalid(withSteps({ action: 'assert', assertions: [exists], within: 'e1-1' }), '/steps/0/within');
    invalid(withSteps({ action: 'assert', assertions: [exists], op: 'eq' }), '/steps/0/op');
    invalid(
      withSteps({ action: 'assert', assertions: [exists], case_sensitive: true }),
      '/steps/0/case_sensitive',
    );
  });

  it('produces valid pointers from validateAssertionInput (known defect)', () => {
    // DEFECT: pointer manipulation in validateAssertionInput builds segments
    // such as "assertions/0" and then appends the split parts again, yielding
    // escaped pointers like /assertions~10/0/by instead of /assertions/0/by.
    let thrown: unknown;
    try {
      validateAssertionInput({ that: 'element_exists' }, '/assertions/0');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AutomationError);
    expect((thrown as AutomationError).safe.code).toBe('CASE_INVALID');
    expect((thrown as AutomationError).safe.details?.pointer).toBe('/assertions/0/by');
  });
});
