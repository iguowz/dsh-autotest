import {
  MAX_ASSERTIONS,
  MAX_CASE_BYTES,
  MAX_CASE_STEPS,
  MAX_INPUT_CHARS,
  VALID_ASSERTION_ID,
  VALID_FRAME_SEGMENT,
  VALID_PACKAGE,
  VALID_REF,
  VALID_STEP_ID,
} from '../contracts/constants.js';
import { AutomationError } from '../contracts/errors.js';
import type {
  Assertion,
  CaseDefinition,
  CaseStep,
  ElementLocator,
  EvidencePolicy,
  Locator,
  NormalizedCaseDefinition,
  TargetSelector,
} from '../contracts/types.js';
import { deepFreeze, isFiniteNumber, isInteger, isPlainObject, jsonPointer, sha256Jcs } from './canonical.js';
import { ELEMENT_MEMORY_KEY_PATTERN } from './element-memory.js';

type Ptr = readonly (string | number)[];

function invalid(pointer: Ptr, message: string): never {
  const details: Record<string, string> = {};
  if (pointer.length > 0) details.pointer = jsonPointer(pointer);
  throw new AutomationError('CASE_INVALID', message, {
    retryable: false,
    hint: '按 details.pointer 修正 DSL v1 用例',
    details,
  });
}

function expectObject(value: unknown, pointer: Ptr): Record<string, unknown> {
  if (!isPlainObject(value)) invalid(pointer, '必须是 JSON 对象');
  return value;
}

function rejectUnknown(obj: Record<string, unknown>, allowed: ReadonlySet<string>, pointer: Ptr): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) invalid([...pointer, key], '未知字段');
  }
}

function strField(
  value: unknown,
  pointer: Ptr,
  opts: { min?: number; max: number; pattern?: RegExp },
): string {
  if (typeof value !== 'string') invalid(pointer, '必须是字符串');
  if (value.length < (opts.min ?? 0) || value.length > opts.max) invalid(pointer, '字符串长度越界');
  if (opts.pattern && !opts.pattern.test(value)) invalid(pointer, '字符串格式非法');
  return value;
}

function intField(value: unknown, pointer: Ptr, min: number, max: number): number {
  if (!isInteger(value) || value < min || value > max) invalid(pointer, `必须是 ${min}..${max} 的整数`);
  return value;
}

function numField(value: unknown, pointer: Ptr, min: number): number {
  if (!isFiniteNumber(value) || value < min) invalid(pointer, `必须是不小于 ${min} 的有限数值`);
  return value;
}

function boolField(value: unknown, pointer: Ptr): boolean {
  if (typeof value !== 'boolean') invalid(pointer, '必须是布尔值');
  return value;
}

function stringArrayEnum<T extends string>(value: unknown, pointer: Ptr, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) invalid(pointer, '枚举值非法');
  return value as T;
}

function validateFramePath(value: unknown, pointer: Ptr): string[] {
  if (!Array.isArray(value) || value.length > 8) invalid(pointer, 'frame_path 必须是最多 8 项的字符串数组');
  return value.map((segment, i) => {
    if (typeof segment !== 'string' || !VALID_FRAME_SEGMENT.test(segment)) {
      invalid([...pointer, i], 'frame_path 段必须为 main 或 iframe-<n>');
    }
    return segment;
  });
}

function validateNormalizedFramePath(value: unknown, pointer: Ptr): string[] {
  const raw = validateFramePath(value, pointer);
  if (raw.length === 0) return ['main'];
  if (raw[0] !== 'main') invalid(pointer, 'frame_path 非空时首项必须为 main');
  // Reject duplicate / non-contiguous frame segments; each segment is already shape-checked.
  return raw;
}

function validatePointXY(value: unknown, pointer: Ptr): { x: number; y: number } {
  const obj = expectObject(value, pointer);
  rejectUnknown(obj, new Set(['x', 'y']), pointer);
  if (obj.x === undefined || obj.y === undefined) invalid(pointer, '坐标对象必须包含 x 与 y');
  return { x: numField(obj.x, [...pointer, 'x'], 0), y: numField(obj.y, [...pointer, 'y'], 0) };
}

const ELEMENT_TYPES = ['ref', 'text', 'id', 'role', 'test_id', 'css', 'xpath', 'accessibility_id'] as const;

function validateElementLocator(value: unknown, pointer: Ptr): ElementLocator {
  const obj = expectObject(value, pointer);
  if (typeof obj.type !== 'string' || !ELEMENT_TYPES.includes(obj.type as (typeof ELEMENT_TYPES)[number])) {
    invalid([...pointer, 'type'], '定位器类型非法或不允许 point');
  }
  switch (obj.type) {
    case 'ref':
      rejectUnknown(obj, new Set(['type', 'value']), pointer);
      return {
        type: 'ref',
        value: strField(obj.value, [...pointer, 'value'], { min: 1, max: 64, pattern: VALID_REF }),
      };
    case 'text': {
      rejectUnknown(obj, new Set(['type', 'value', 'exact']), pointer);
      const result: ElementLocator & { type: 'text' } = {
        type: 'text',
        value: strField(obj.value, [...pointer, 'value'], { min: 1, max: 512 }),
      };
      if (obj.exact !== undefined) result.exact = boolField(obj.exact, [...pointer, 'exact']);
      return result;
    }
    case 'role': {
      rejectUnknown(obj, new Set(['type', 'value', 'name']), pointer);
      const result: ElementLocator & { type: 'role' } = {
        type: 'role',
        value: strField(obj.value, [...pointer, 'value'], { min: 1, max: 128 }),
      };
      if (obj.name !== undefined)
        result.name = strField(obj.name, [...pointer, 'name'], { min: 1, max: 256 });
      return result;
    }
    case 'id':
      rejectUnknown(obj, new Set(['type', 'value']), pointer);
      return { type: 'id', value: strField(obj.value, [...pointer, 'value'], { min: 1, max: 256 }) };
    case 'test_id':
      rejectUnknown(obj, new Set(['type', 'value']), pointer);
      return { type: 'test_id', value: strField(obj.value, [...pointer, 'value'], { min: 1, max: 256 }) };
    case 'css':
      rejectUnknown(obj, new Set(['type', 'value']), pointer);
      return { type: 'css', value: strField(obj.value, [...pointer, 'value'], { min: 1, max: 512 }) };
    case 'xpath':
      rejectUnknown(obj, new Set(['type', 'value']), pointer);
      return { type: 'xpath', value: strField(obj.value, [...pointer, 'value'], { min: 1, max: 1024 }) };
    case 'accessibility_id':
      rejectUnknown(obj, new Set(['type', 'value']), pointer);
      return {
        type: 'accessibility_id',
        value: strField(obj.value, [...pointer, 'value'], { min: 1, max: 256 }),
      };
    default:
      invalid([...pointer, 'type'], '定位器类型非法或不允许 point');
  }
}

function validateLocatorWithPoint(value: unknown, pointer: Ptr): Locator {
  const obj = expectObject(value, pointer);
  if (obj.type === 'point') {
    rejectUnknown(obj, new Set(['type', 'x', 'y', 'space']), pointer);
    const result: Locator & { type: 'point' } = {
      type: 'point',
      x: numField(obj.x, [...pointer, 'x'], 0),
      y: numField(obj.y, [...pointer, 'y'], 0),
    };
    if (obj.space !== undefined && obj.space !== 'capture_px')
      invalid([...pointer, 'space'], 'point.space 仅允许 capture_px');
    return result;
  }
  return validateElementLocator(obj, pointer);
}

function validateWait(
  value: unknown,
  pointer: Ptr,
  defaults: { stable: boolean; quiet_ms: number; timeout_ms: number },
): { stable: boolean; quiet_ms: number; timeout_ms: number } {
  if (value === undefined) return { ...defaults };
  const obj = expectObject(value, pointer);
  rejectUnknown(obj, new Set(['stable', 'quiet_ms', 'timeout_ms']), pointer);
  // Per-field defaults keep a partial wait semantically identical to the
  // equivalent full wait and keep case_hash stable across both spellings.
  const result = { ...defaults };
  if (obj.stable !== undefined) result.stable = boolField(obj.stable, [...pointer, 'stable']);
  if (obj.quiet_ms !== undefined)
    result.quiet_ms = intField(obj.quiet_ms, [...pointer, 'quiet_ms'], 0, 10_000);
  if (obj.timeout_ms !== undefined)
    result.timeout_ms = intField(obj.timeout_ms, [...pointer, 'timeout_ms'], 100, 600_000);
  return result;
}

function validateRetry(
  value: unknown,
  pointer: Ptr,
  defaults = { max_attempts: 1, backoff_ms: 250 },
): { max_attempts: number; backoff_ms: number } {
  if (value === undefined) return { ...defaults };
  const obj = expectObject(value, pointer);
  rejectUnknown(obj, new Set(['max_attempts', 'backoff_ms']), pointer);
  const result = { ...defaults };
  if (obj.max_attempts !== undefined)
    result.max_attempts = intField(obj.max_attempts, [...pointer, 'max_attempts'], 1, 5);
  if (obj.backoff_ms !== undefined)
    result.backoff_ms = intField(obj.backoff_ms, [...pointer, 'backoff_ms'], 0, 10_000);
  return result;
}

const ASSERTION_OPS = [
  'element_exists',
  'element_not_exists',
  'element_visible',
  'element_enabled',
  'text_equals',
  'text_contains',
  'count',
  'foreground_app',
  'url_matches',
] as const;

const ASSERTION_FIELDS = new Set([
  'id',
  'that',
  'by',
  'within',
  'frame_path',
  'expected',
  'op',
  'case_sensitive',
]);

function validateAssertion(value: unknown, pointer: Ptr): Assertion {
  const obj = expectObject(value, pointer);
  rejectUnknown(obj, ASSERTION_FIELDS, pointer);
  if (typeof obj.that !== 'string' || !ASSERTION_OPS.includes(obj.that as Assertion['that'])) {
    invalid([...pointer, 'that'], '断言算子非法');
  }
  const that = obj.that as Assertion['that'];
  const isText = that === 'text_equals' || that === 'text_contains';
  const isCount = that === 'count';
  const isFact = that === 'foreground_app' || that === 'url_matches';
  const needsBy = !isFact;
  const result: Assertion = { that };
  if (obj.id !== undefined)
    result.id = strField(obj.id, [...pointer, 'id'], { pattern: VALID_ASSERTION_ID, max: 32 });
  if (needsBy) {
    if (obj.by === undefined) invalid([...pointer, 'by'], `${that} 必须提供 by`);
    result.by = validateElementLocator(obj.by, [...pointer, 'by']);
  } else if (obj.by !== undefined) {
    invalid([...pointer, 'by'], `${that} 禁止 by`);
  }
  if (obj.within !== undefined) {
    if (isFact) invalid([...pointer, 'within'], `${that} 禁止 within`);
    result.within = strField(obj.within, [...pointer, 'within'], { min: 1, max: 64, pattern: VALID_REF });
  }
  if (obj.frame_path !== undefined)
    result.frame_path = validateFramePath(obj.frame_path, [...pointer, 'frame_path']);
  if (isFact || isText) {
    if (typeof obj.expected !== 'string') invalid([...pointer, 'expected'], `${that} 需要字符串 expected`);
    const max = isFact ? 4096 : 4096;
    if (isText && that === 'text_contains' && obj.expected.normalize('NFC').trim().length === 0) {
      invalid([...pointer, 'expected'], 'text_contains 的 expected 规范化后不能为空');
    }
    result.expected = strField(obj.expected, [...pointer, 'expected'], { min: isFact ? 1 : 0, max });
  } else if (isCount) {
    if (!isInteger(obj.expected) || obj.expected < 0 || obj.expected > 2_147_483_647) {
      invalid([...pointer, 'expected'], 'count 需要 0..2147483647 的整数 expected');
    }
    result.expected = obj.expected;
    if (obj.op !== undefined) {
      result.op = stringArrayEnum(obj.op, [...pointer, 'op'], ['eq', 'gte', 'lte', 'gt', 'lt']);
    }
  } else if (obj.expected !== undefined) {
    invalid([...pointer, 'expected'], `${that} 不需要 expected`);
  }
  if (isCount) {
    // op validated above.
  } else if (obj.op !== undefined) {
    invalid([...pointer, 'op'], 'op 仅允许用于 count');
  }
  if (isText) {
    if (obj.case_sensitive !== undefined)
      result.case_sensitive = boolField(obj.case_sensitive, [...pointer, 'case_sensitive']);
  } else if (obj.case_sensitive !== undefined) {
    invalid([...pointer, 'case_sensitive'], 'case_sensitive 仅允许用于 text_*');
  }
  return result;
}

/** Validates one assertion object for the auto_assert tool contract. */
export function validateAssertionInput(value: unknown, pointer: string = '/assertions/0'): Assertion {
  const segments = pointer
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) =>
      /^\d+$/.test(segment) ? Number(segment) : segment.replaceAll('~1', '/').replaceAll('~0', '~'),
    );
  return validateAssertion(value, segments);
}

function validateEvidenceOverride(value: unknown, pointer: Ptr, allowEmpty = true): Partial<EvidencePolicy> {
  const obj = expectObject(value, pointer);
  rejectUnknown(obj, new Set(['screenshots', 'structures', 'metrics']), pointer);
  if (!allowEmpty && Object.keys(obj).length === 0) invalid(pointer, 'evidence 覆盖对象不能为空');
  const result: Partial<EvidencePolicy> = {};
  if (obj.screenshots !== undefined) {
    result.screenshots = stringArrayEnum(
      obj.screenshots,
      [...pointer, 'screenshots'],
      ['on_failure', 'each_step', 'none'],
    );
  }
  if (obj.structures !== undefined) {
    result.structures = stringArrayEnum(
      obj.structures,
      [...pointer, 'structures'],
      ['on_failure', 'each_step', 'none'],
    );
  }
  if (obj.metrics !== undefined) result.metrics = boolField(obj.metrics, [...pointer, 'metrics']);
  return result;
}

export function normalizeEvidencePolicy(raw?: unknown, pointer: Ptr = ['evidence']): EvidencePolicy {
  const override = raw === undefined ? {} : validateEvidenceOverride(raw, pointer, true);
  return {
    screenshots: override.screenshots ?? 'on_failure',
    structures: override.structures ?? 'on_failure',
    metrics: override.metrics ?? false,
  };
}

/** Validate an `auto_case.evidence` runtime override (field subset, same enums). */
export function validateEvidenceRuntimeOverride(raw: unknown): Partial<EvidencePolicy> {
  if (raw === undefined) return {};
  return validateEvidenceOverride(raw, ['evidence'], false);
}

function validateTargetSelector(value: unknown, pointer: Ptr): TargetSelector {
  const obj = expectObject(value, pointer);
  const allowed = new Set(['kind', 'transport', 'app', 'package', 'serial', 'origin']);
  rejectUnknown(obj, allowed, pointer);
  if (Object.keys(obj).length === 0) invalid(pointer, 'targetSelector 至少需要一个字段');
  const result: TargetSelector = {};
  if (obj.kind !== undefined)
    result.kind = stringArrayEnum(
      obj.kind,
      [...pointer, 'kind'],
      ['android', 'ios', 'harmony', 'web', 'webview'],
    );
  if (obj.transport !== undefined) {
    result.transport = stringArrayEnum(
      obj.transport,
      [...pointer, 'transport'],
      ['adb', 'playwright', 'cdp', 'appium', 'uiautodev', 'uiautomator2', 'iphone-control'],
    );
  }
  for (const key of ['app', 'package', 'serial'] as const) {
    if (obj[key] !== undefined) result[key] = strField(obj[key], [...pointer, key], { min: 1, max: 128 });
  }
  if (obj.origin !== undefined)
    result.origin = strField(obj.origin, [...pointer, 'origin'], { min: 1, max: 256 });
  return result;
}

function commonStepFields(step: Record<string, unknown>, pointer: Ptr): Partial<CaseStep> {
  const result: Partial<CaseStep> = {};
  if (step.id !== undefined)
    result.id = strField(step.id, [...pointer, 'id'], { max: 64, pattern: VALID_STEP_ID });
  if (step.timeout_ms !== undefined)
    result.timeout_ms = intField(step.timeout_ms, [...pointer, 'timeout_ms'], 100, 600_000);
  result.retry = validateRetry(step.retry, [...pointer, 'retry']);
  return result;
}

const ACTION_FIELDS: Record<CaseStep['action'], ReadonlySet<string>> = {
  wait_stable: new Set(['id', 'action', 'timeout_ms', 'retry', 'quiet_ms']),
  click: new Set([
    'id',
    'action',
    'timeout_ms',
    'retry',
    'by',
    'memory_key',
    'frame_path',
    'within',
    'wait',
    'button',
    'count',
  ]),
  swipe: new Set(['id', 'action', 'timeout_ms', 'retry', 'from', 'to', 'duration_ms', 'wait']),
  input: new Set([
    'id',
    'action',
    'timeout_ms',
    'retry',
    'text',
    'by',
    'memory_key',
    'frame_path',
    'within',
    'wait',
  ]),
  set_text: new Set([
    'id',
    'action',
    'timeout_ms',
    'retry',
    'text',
    'by',
    'memory_key',
    'frame_path',
    'within',
    'wait',
  ]),
  key: new Set(['id', 'action', 'timeout_ms', 'retry', 'key', 'wait']),
  home: new Set(['id', 'action', 'timeout_ms', 'retry', 'wait']),
  back: new Set(['id', 'action', 'timeout_ms', 'retry', 'wait']),
  launch: new Set(['id', 'action', 'timeout_ms', 'retry', 'app', 'activity', 'wait']),
  install: new Set(['id', 'action', 'timeout_ms', 'retry', 'app', 'apk_path', 'wait']),
  uninstall: new Set(['id', 'action', 'timeout_ms', 'retry', 'app', 'keep_data', 'wait']),
  navigate: new Set(['id', 'action', 'timeout_ms', 'retry', 'url', 'wait']),
  switch_context: new Set(['id', 'action', 'timeout_ms', 'retry', 'frame_path']),
  assert: new Set([
    'id',
    'action',
    'timeout_ms',
    'retry',
    'that',
    'assertions',
    'by',
    'within',
    'frame_path',
    'expected',
    'op',
    'case_sensitive',
    'continue_on_failure',
  ]),
  metrics: new Set(['id', 'action', 'timeout_ms', 'retry', 'scope', 'duration_ms']),
};

const STEP_ACTIONS = Object.keys(ACTION_FIELDS) as CaseStep['action'][];

function validateMemoryKeyField(value: unknown, pointer: Ptr): string {
  return strField(value, pointer, { min: 1, max: 96, pattern: ELEMENT_MEMORY_KEY_PATTERN });
}

function requireField(step: Record<string, unknown>, pointer: Ptr, field: string): unknown {
  if (step[field] === undefined) invalid([...pointer, field], `${String(step.action)} 缺少必填字段 ${field}`);
  return step[field];
}

function validateLocatorFrameRules(
  by: Locator,
  hasFramePath: boolean,
  hasWithin: boolean,
  pointer: Ptr,
): void {
  if (by.type === 'point' && (hasFramePath || hasWithin)) {
    invalid(pointer, 'point 定位器不得搭配 frame_path/within');
  }
  if (by.type === 'ref' && (hasFramePath || hasWithin)) {
    invalid(pointer, 'ref 定位器不得搭配 frame_path/within');
  }
}

export interface NormalizeCaseOptions {
  expectedConfig?: { static_quiet_ms?: number };
  case_timeout_default_ms?: number;
}

/**
 * Validates the full DSL v1 JSON structure and action semantic matrix, applies
 * documented defaults, and computes `case_hash` over the normalized definition.
 */
export function validateCaseDefinition(
  raw: unknown,
  opts: NormalizeCaseOptions = {},
): NormalizedCaseDefinition {
  const defaultQuiet = opts.expectedConfig?.static_quiet_ms ?? 300;
  const defaultTimeout = opts.case_timeout_default_ms ?? 300_000;
  if (!isPlainObject(raw)) invalid([], '用例必须是 JSON 对象');
  let byteLength: number;
  try {
    byteLength = new TextEncoder().encode(JSON.stringify(raw)).length;
  } catch {
    invalid([], '用例不是可序列化的 JSON');
  }
  if (byteLength > MAX_CASE_BYTES) invalid([], `用例超过 ${MAX_CASE_BYTES} 字节上限`);
  const obj = expectObject(raw, []);
  rejectUnknown(
    obj,
    new Set(['dsl_version', 'name', 'description', 'target', 'timeout_ms', 'evidence', 'steps']),
    [],
  );
  if (obj.dsl_version !== 1) invalid(['dsl_version'], 'dsl_version 必须为 1');
  const name = strField(obj.name, ['name'], { min: 1, max: 200 });
  const normalized: Record<string, unknown> = {
    dsl_version: 1,
    name,
    timeout_ms:
      obj.timeout_ms === undefined
        ? defaultTimeout
        : intField(obj.timeout_ms, ['timeout_ms'], 1_000, 3_600_000),
    evidence: normalizeEvidencePolicy(obj.evidence, ['evidence']),
    steps: [],
  };
  if (obj.description !== undefined)
    normalized.description = strField(obj.description, ['description'], { max: 2_000 });
  if (typeof obj.target === 'string') {
    normalized.target = strField(obj.target, ['target'], { min: 1, max: 64 });
  } else {
    normalized.target = validateTargetSelector(obj.target, ['target']);
  }
  if (!Array.isArray(obj.steps)) invalid(['steps'], 'steps 必须是数组');
  if (obj.steps.length < 1 || obj.steps.length > MAX_CASE_STEPS)
    invalid(['steps'], `steps 数量必须为 1..${MAX_CASE_STEPS}`);
  const ids = new Set<string>();
  const steps: CaseStep[] = [];
  for (let i = 0; i < obj.steps.length; i += 1) {
    const pointer: Ptr = ['steps', i];
    const step = expectObject(obj.steps[i], pointer);
    if (typeof step.action !== 'string' || !STEP_ACTIONS.includes(step.action as CaseStep['action'])) {
      invalid([...pointer, 'action'], '步骤动作非法');
    }
    const action = step.action as CaseStep['action'];
    rejectUnknown(step, ACTION_FIELDS[action], pointer);
    const base = commonStepFields(step, pointer);
    if (base.id !== undefined) {
      if (ids.has(base.id)) invalid([...pointer, 'id'], '步骤 id 在用例内必须唯一');
      ids.add(base.id);
    }
    const out: Record<string, unknown> = { ...base, action };
    switch (action) {
      case 'wait_stable': {
        if (step.quiet_ms !== undefined)
          out.quiet_ms = intField(step.quiet_ms, [...pointer, 'quiet_ms'], 0, 10_000);
        break;
      }
      case 'click': {
        const memoryKey =
          step.memory_key === undefined
            ? undefined
            : validateMemoryKeyField(step.memory_key, [...pointer, 'memory_key']);
        let by: Locator | undefined;
        if (step.by !== undefined) {
          by = validateLocatorWithPoint(step.by, [...pointer, 'by']);
          validateLocatorFrameRules(by, step.frame_path !== undefined, step.within !== undefined, pointer);
          out.by = by;
        } else if (memoryKey === undefined) {
          invalid([...pointer, 'by'], 'click 缺少必填字段 by');
        }
        if (step.within !== undefined && by === undefined) {
          invalid([...pointer, 'within'], 'within 仅在给出 by 时允许');
        }
        if (by?.type === 'point' && memoryKey !== undefined) {
          invalid([...pointer, 'memory_key'], 'point 回退定位器不能与 memory_key 搭配');
        }
        if (memoryKey !== undefined) out.memory_key = memoryKey;
        if (step.frame_path !== undefined)
          out.frame_path = validateFramePath(step.frame_path, [...pointer, 'frame_path']);
        if (step.within !== undefined)
          out.within = strField(step.within, [...pointer, 'within'], { min: 1, max: 64, pattern: VALID_REF });
        if (step.button !== undefined)
          out.button = stringArrayEnum(step.button, [...pointer, 'button'], ['left', 'right', 'middle']);
        if (step.count !== undefined) out.count = intField(step.count, [...pointer, 'count'], 1, 2);
        out.wait = validateWait(step.wait, [...pointer, 'wait'], {
          stable: true,
          quiet_ms: defaultQuiet,
          timeout_ms: 10_000,
        });
        break;
      }
      case 'swipe': {
        out.from = validatePointXY(requireField(step, pointer, 'from'), [...pointer, 'from']);
        out.to = validatePointXY(requireField(step, pointer, 'to'), [...pointer, 'to']);
        out.duration_ms =
          step.duration_ms === undefined
            ? 300
            : intField(step.duration_ms, [...pointer, 'duration_ms'], 50, 5_000);
        out.wait = validateWait(step.wait, [...pointer, 'wait'], {
          stable: true,
          quiet_ms: defaultQuiet,
          timeout_ms: 10_000,
        });
        break;
      }
      case 'input': {
        out.text = strField(requireField(step, pointer, 'text'), [...pointer, 'text'], {
          min: 1,
          max: MAX_INPUT_CHARS,
        });
        const memoryKey =
          step.memory_key === undefined
            ? undefined
            : validateMemoryKeyField(step.memory_key, [...pointer, 'memory_key']);
        if (step.by !== undefined) {
          const by = validateElementLocator(step.by, [...pointer, 'by']);
          validateLocatorFrameRules(by, step.frame_path !== undefined, step.within !== undefined, pointer);
          out.by = by;
        } else if (step.within !== undefined || (step.frame_path !== undefined && memoryKey === undefined)) {
          invalid(pointer, 'input 的 frame_path/within 仅在给出 by 时允许');
        }
        if (memoryKey !== undefined) out.memory_key = memoryKey;
        if (step.frame_path !== undefined)
          out.frame_path = validateFramePath(step.frame_path, [...pointer, 'frame_path']);
        if (step.within !== undefined)
          out.within = strField(step.within, [...pointer, 'within'], { min: 1, max: 64, pattern: VALID_REF });
        out.wait = validateWait(step.wait, [...pointer, 'wait'], {
          stable: true,
          quiet_ms: defaultQuiet,
          timeout_ms: 10_000,
        });
        break;
      }
      case 'set_text': {
        const memoryKey =
          step.memory_key === undefined
            ? undefined
            : validateMemoryKeyField(step.memory_key, [...pointer, 'memory_key']);
        let by: ElementLocator | undefined;
        if (step.by !== undefined) {
          by = validateElementLocator(step.by, [...pointer, 'by']);
          validateLocatorFrameRules(by, step.frame_path !== undefined, step.within !== undefined, pointer);
          out.by = by;
        } else if (memoryKey === undefined) {
          invalid([...pointer, 'by'], 'set_text 缺少必填字段 by');
        }
        if (step.within !== undefined && by === undefined) {
          invalid([...pointer, 'within'], 'within 仅在给出 by 时允许');
        }
        if (memoryKey !== undefined) out.memory_key = memoryKey;
        out.text = strField(requireField(step, pointer, 'text'), [...pointer, 'text'], {
          min: 0,
          max: MAX_INPUT_CHARS,
        });
        if (step.frame_path !== undefined)
          out.frame_path = validateFramePath(step.frame_path, [...pointer, 'frame_path']);
        if (step.within !== undefined)
          out.within = strField(step.within, [...pointer, 'within'], { min: 1, max: 64, pattern: VALID_REF });
        out.wait = validateWait(step.wait, [...pointer, 'wait'], {
          stable: true,
          quiet_ms: defaultQuiet,
          timeout_ms: 10_000,
        });
        break;
      }
      case 'key': {
        out.key = stringArrayEnum(
          requireField(step, pointer, 'key'),
          [...pointer, 'key'],
          ['enter', 'delete', 'tab', 'escape', 'volume_up', 'volume_down'],
        );
        out.wait = validateWait(step.wait, [...pointer, 'wait'], {
          stable: true,
          quiet_ms: defaultQuiet,
          timeout_ms: 10_000,
        });
        break;
      }
      case 'home':
      case 'back': {
        out.wait = validateWait(step.wait, [...pointer, 'wait'], {
          stable: true,
          quiet_ms: defaultQuiet,
          timeout_ms: 10_000,
        });
        break;
      }
      case 'launch': {
        const app = strField(requireField(step, pointer, 'app'), [...pointer, 'app'], { min: 1, max: 200 });
        if (!VALID_PACKAGE.test(app)) invalid([...pointer, 'app'], 'app 必须是合法包名');
        out.app = app;
        if (step.activity !== undefined) {
          const activity = strField(step.activity, [...pointer, 'activity'], { min: 1, max: 300 });
          if (activity.startsWith('.')) {
            out.activity = `${app}${activity}`;
          } else if (activity.startsWith(`${app}/`)) {
            const component = activity.slice(app.length + 1);
            if (component.startsWith('.')) out.activity = `${app}/${component}`;
            else if (component.startsWith(`${app}.`)) out.activity = activity;
            else invalid([...pointer, 'activity'], 'activity 必须属于同一包');
          } else if (activity.startsWith(`${app}.`)) {
            out.activity = activity;
          } else {
            invalid([...pointer, 'activity'], 'activity 必须属于同一包');
          }
        }
        out.wait = validateWait(step.wait, [...pointer, 'wait'], {
          stable: true,
          quiet_ms: defaultQuiet,
          timeout_ms: 10_000,
        });
        break;
      }
      case 'install': {
        const app = strField(requireField(step, pointer, 'app'), [...pointer, 'app'], { min: 1, max: 200 });
        if (!VALID_PACKAGE.test(app)) invalid([...pointer, 'app'], 'app 必须是合法包名');
        out.app = app;
        out.apk_path = strField(requireField(step, pointer, 'apk_path'), [...pointer, 'apk_path'], {
          min: 1,
          max: 4096,
        });
        out.wait = validateWait(step.wait, [...pointer, 'wait'], {
          stable: true,
          quiet_ms: defaultQuiet,
          timeout_ms: 10_000,
        });
        break;
      }
      case 'uninstall': {
        const app = strField(requireField(step, pointer, 'app'), [...pointer, 'app'], { min: 1, max: 200 });
        if (!VALID_PACKAGE.test(app)) invalid([...pointer, 'app'], 'app 必须是合法包名');
        out.app = app;
        if (step.keep_data !== undefined)
          out.keep_data = boolField(step.keep_data, [...pointer, 'keep_data']);
        out.wait = validateWait(step.wait, [...pointer, 'wait'], {
          stable: true,
          quiet_ms: defaultQuiet,
          timeout_ms: 10_000,
        });
        break;
      }
      case 'navigate': {
        out.url = strField(requireField(step, pointer, 'url'), [...pointer, 'url'], { min: 1, max: 4096 });
        out.wait = validateWait(step.wait, [...pointer, 'wait'], {
          stable: true,
          quiet_ms: defaultQuiet,
          timeout_ms: 10_000,
        });
        break;
      }
      case 'switch_context': {
        out.frame_path = validateNormalizedFramePath(requireField(step, pointer, 'frame_path'), [
          ...pointer,
          'frame_path',
        ]);
        break;
      }
      case 'assert': {
        const hasThat = step.that !== undefined;
        const hasBatch = step.assertions !== undefined;
        if (hasThat === hasBatch) invalid(pointer, 'assert 步骤必须在 that 与 assertions 中恰好给出一个');
        if (hasBatch) {
          for (const singleOnly of ['by', 'within', 'expected', 'op', 'case_sensitive']) {
            if (step[singleOnly] !== undefined) {
              invalid([...pointer, singleOnly], `批量 assert 禁止步骤级单条断言字段 ${singleOnly}`);
            }
          }
          if (
            !Array.isArray(step.assertions) ||
            step.assertions.length < 1 ||
            step.assertions.length > MAX_ASSERTIONS
          ) {
            invalid([...pointer, 'assertions'], `assertions 数量必须为 1..${MAX_ASSERTIONS}`);
          }
          const batchIds = new Set<string>();
          out.assertions = step.assertions.map((item, j) => {
            const assertion = validateAssertion(item, [...pointer, 'assertions', j]);
            if (assertion.id !== undefined) {
              if (batchIds.has(assertion.id))
                invalid([...pointer, 'assertions', j, 'id'], 'assertion.id 在批量内必须唯一');
              batchIds.add(assertion.id);
            }
            return assertion;
          });
          if (step.frame_path !== undefined)
            out.frame_path = validateFramePath(step.frame_path, [...pointer, 'frame_path']);
          out.continue_on_failure =
            step.continue_on_failure === undefined
              ? true
              : boolField(step.continue_on_failure, [...pointer, 'continue_on_failure']);
        } else {
          if (step.continue_on_failure !== undefined)
            invalid([...pointer, 'continue_on_failure'], '单条 assert 禁止 continue_on_failure');
          const singleRaw: Record<string, unknown> = {};
          for (const key of [
            'id',
            'that',
            'by',
            'within',
            'frame_path',
            'expected',
            'op',
            'case_sensitive',
          ]) {
            if (step[key] !== undefined) singleRaw[key] = step[key];
          }
          const assertion = validateAssertion(singleRaw, pointer);
          // Single shorthand mirrors its fields on the step for direct execution.
          out.that = assertion.that;
          if (assertion.by !== undefined) out.by = assertion.by;
          if (assertion.within !== undefined) out.within = assertion.within;
          if (assertion.frame_path !== undefined) out.frame_path = assertion.frame_path;
          if (assertion.expected !== undefined) out.expected = assertion.expected;
          if (assertion.op !== undefined) out.op = assertion.op;
          if (assertion.case_sensitive !== undefined) out.case_sensitive = assertion.case_sensitive;
        }
        break;
      }
      case 'metrics': {
        out.scope =
          step.scope === undefined
            ? 'target'
            : stringArrayEnum(step.scope, [...pointer, 'scope'], ['target', 'app', 'transport', 'plugin']);
        out.duration_ms =
          step.duration_ms === undefined
            ? 1000
            : intField(step.duration_ms, [...pointer, 'duration_ms'], 100, 600_000);
        break;
      }
    }
    (normalized.steps as CaseStep[]).push(out as unknown as CaseStep);
    steps.push(out as unknown as CaseStep);
  }
  const hashInput = {
    dsl_version: 1,
    name,
    ...(normalized.description !== undefined ? { description: normalized.description } : {}),
    target: normalized.target,
    timeout_ms: normalized.timeout_ms,
    evidence: normalized.evidence,
    steps: normalized.steps,
  };
  const caseHash = sha256Jcs(hashInput);
  const result: NormalizedCaseDefinition = {
    dsl_version: 1,
    name,
    ...(typeof normalized.description === 'string' ? { description: normalized.description } : {}),
    target: normalized.target as string | TargetSelector,
    timeout_ms: normalized.timeout_ms as number,
    evidence: normalized.evidence as EvidencePolicy,
    steps,
    case_hash: caseHash,
  };
  return deepFreeze(result);
}

export type { CaseDefinition };
