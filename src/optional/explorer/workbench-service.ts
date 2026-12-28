import { AutomationError } from '../../contracts/errors.js';
import type {
  CaseDefinitionRecord,
  ElementMemoryCandidate,
  ElementMemoryContext,
  ElementMemoryRecord,
  TargetDescriptor,
} from '../../contracts/types.js';
import {
  buildMemoryContext,
  fitStoredMemoryContext,
  isUsableMemoryCandidate,
  memoryCandidatesByteLength,
  memoryContextHash,
  isMemoryQuarantined,
  memoryLabelByteLength,
  memoryTerminalForTarget,
  validateMemoryKey,
  type ResolvedMemoryContext,
} from '../../core/element-memory.js';
import { validateCaseDefinition } from '../../core/case-dsl.js';
import { truncateText } from '../../core/canonical.js';
import type { RuntimeCore } from '../../core/runtime-core.js';
import { REDACTION_TEXT } from '../../contracts/constants.js';
import type { DshLocalModelCatalog, DshLocalProviderOption } from '../local-ai/dsh-model-catalog.js';
import {
  readLocalModelSettings,
  saveLocalModelBinding,
  type LocalModelSettingsView,
} from '../local-ai/model-selection.js';

const MEMORY_CONTEXT_MAX_BYTES = 1024;
const MEMORY_LABEL_MAX_BYTES = 256;
const MEMORY_CANDIDATES_MAX_BYTES = 2048;
const MEMORY_CANDIDATES_MAX = 6;
const CASE_LIBRARY_MAX_ITEMS = 200;
const MEMORY_ALLOWED_LOCATORS = new Set(['id', 'test_id', 'accessibility_id', 'text', 'role']);

export interface WorkbenchCaller {
  readonly connection_id: string;
}

export interface MemoryCurrentContext extends ElementMemoryContext {
  hash: string;
}

export interface MemoryViewItem {
  memory_key: string;
  context_hash: string;
  context: ElementMemoryContext;
  role: string;
  label: string | null;
  candidates: ElementMemoryCandidate[];
  created_at: number;
  last_used_at: number;
  hits: number;
  misses: number;
  last_failure_at: number | null;
  last_failure_reason: string | null;
  quarantined: boolean;
}

export interface CaseDefinitionSummary {
  definition_id: string;
  name: string;
  case_hash: string;
  revision: number;
  created_at: number;
  updated_at: number;
  step_count: number;
  target: string;
  description: string | null;
}

export interface CaseDefinitionView extends CaseDefinitionSummary {
  dsl: Record<string, unknown>;
}

function invalid(pointer: string, message: string, reason?: string): never {
  throw new AutomationError('INVALID_ARGUMENT', message, {
    retryable: false,
    details: { pointer, ...(reason !== undefined ? { reason } : {}) },
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  pointer: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) invalid(`${pointer}/${key}`, `不支持的字段 ${key}`, 'unknown_field');
  }
}

function optionalText(
  value: unknown,
  pointer: string,
  opts: { maxChars: number; allowEmpty?: boolean },
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') invalid(pointer, '必须为字符串');
  const trimmed = value.trim();
  if (trimmed.length === 0 && opts.allowEmpty !== true) return null;
  if (trimmed.length > opts.maxChars) invalid(pointer, `长度不能超过 ${opts.maxChars} 个字符`);
  return trimmed;
}

function validateFramePath(value: unknown, pointer: string): string[] {
  if (value === undefined) return ['main'];
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) {
    invalid(pointer, 'frame_path 必须为 1..16 项字符串数组');
  }
  return value.map((entry, index) => {
    if (typeof entry !== 'string' || entry.trim().length === 0 || entry.length > 128) {
      invalid(`${pointer}/${index}`, 'frame_path 项必须为 1..128 字符字符串');
    }
    return entry;
  });
}

/** 仅允许记住已脱敏且能够稳定重放的定位器；坐标、ref、CSS、XPath 不入手工记忆。 */
function normalizeManualCandidates(raw: unknown, role: string): ElementMemoryCandidate[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MEMORY_CANDIDATES_MAX) {
    invalid('/candidates', `candidates 必须为 1..${MEMORY_CANDIDATES_MAX} 项数组`);
  }
  const seen = new Set<string>();
  const candidates: ElementMemoryCandidate[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const pointer = `/candidates/${index}`;
    const entry = raw[index];
    if (!isPlainObject(entry)) invalid(pointer, '候选必须为对象');
    rejectUnknownKeys(entry, ['locator', 'role'], pointer);
    if (entry.role !== role) invalid(`${pointer}/role`, '候选角色必须与记忆角色一致');
    if (!isPlainObject(entry.locator)) invalid(`${pointer}/locator`, 'locator 必须为对象');
    const locator = entry.locator;
    const type = locator.type;
    if (typeof type !== 'string' || !MEMORY_ALLOWED_LOCATORS.has(type)) {
      invalid(`${pointer}/locator/type`, '仅支持 id/test_id/accessibility_id/text/role 定位器');
    }
    rejectUnknownKeys(
      locator,
      type === 'role' ? ['type', 'value', 'name'] : ['type', 'value'],
      `${pointer}/locator`,
    );
    const value = optionalText(locator.value, `${pointer}/locator/value`, { maxChars: 256 });
    if (value === null) invalid(`${pointer}/locator/value`, '定位器值不能为空或超过 256 字符');
    if (value.includes(REDACTION_TEXT)) {
      invalid(`${pointer}/locator/value`, '脱敏占位符不能作为可重放的定位器');
    }
    let normalized: ElementMemoryCandidate;
    if (type === 'role') {
      if (value !== role) invalid(`${pointer}/locator/value`, 'role 定位器的值必须与角色一致');
      const name = optionalText(locator.name, `${pointer}/locator/name`, { maxChars: 256 });
      if (name === null) invalid(`${pointer}/locator/name`, 'role 定位器必须提供可访问名称');
      if (name.includes(REDACTION_TEXT)) {
        invalid(`${pointer}/locator/name`, '脱敏占位符不能作为 role 名称');
      }
      normalized = { locator: { type: 'role', value, name }, role };
    } else {
      normalized = {
        locator: { type: type as 'id' | 'test_id' | 'accessibility_id' | 'text', value },
        role,
      };
    }
    if (!isUsableMemoryCandidate(normalized)) {
      invalid(pointer, '候选无法通过记忆复用校验');
    }
    const key = JSON.stringify([normalized.role, normalized.locator]);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(normalized);
  }
  if (candidates.length === 0) invalid('/candidates', '至少需要一个去重后的有效候选');
  return candidates;
}

function validateManualRole(raw: unknown): string {
  if (typeof raw !== 'string') invalid('/role', 'role 必须为字符串');
  const role = raw.trim();
  if (role.length < 1 || role.length > 128) invalid('/role', 'role 长度必须为 1..128 个字符');
  if (role.includes(REDACTION_TEXT)) invalid('/role', 'role 不能包含脱敏占位符');
  return role;
}

function validateManualLabel(raw: unknown): string | null {
  const label = optionalText(raw, '/label', { maxChars: 512 });
  if (label === null) return null;
  if (label.includes(REDACTION_TEXT)) invalid('/label', 'label 不能包含脱敏占位符');
  if (memoryLabelByteLength(label) > MEMORY_LABEL_MAX_BYTES) {
    invalid('/label', `label 超过 ${MEMORY_LABEL_MAX_BYTES} UTF-8 字节上限`);
  }
  return label;
}

function validateContextForTarget(target: TargetDescriptor, raw: unknown): ResolvedMemoryContext {
  if (!isPlainObject(raw)) invalid('/context', 'context 必须为对象');
  rejectUnknownKeys(raw, ['terminal', 'kind', 'transport', 'app', 'page', 'frame_path'], '/context');
  const terminal = memoryTerminalForTarget(target);
  if (raw.terminal !== undefined && raw.terminal !== terminal) {
    invalid('/context/terminal', '上下文终端必须与目标一致');
  }
  if (raw.kind !== target.kind) invalid('/context/kind', '上下文平台必须与目标一致');
  if (raw.transport !== undefined && raw.transport !== target.transport) {
    invalid('/context/transport', '上下文通道必须与目标一致');
  }
  const app = optionalText(raw.app, '/context/app', { maxChars: 512 });
  const page = optionalText(raw.page, '/context/page', { maxChars: 1024 });
  const framePath = validateFramePath(raw.frame_path, '/context/frame_path');
  const context: ElementMemoryContext = {
    terminal,
    kind: target.kind,
    transport: target.transport,
    app,
    page,
    frame_path: framePath,
  };
  const hash = memoryContextHash(context);
  return { ...context, hash };
}

function memoryView(record: ElementMemoryRecord): MemoryViewItem {
  return {
    memory_key: record.memory_key,
    context_hash: record.context_hash,
    context: record.context,
    role: record.role,
    label: record.label,
    candidates: record.candidates,
    created_at: record.created_at,
    last_used_at: record.last_used_at,
    hits: record.hits,
    misses: record.misses ?? 0,
    last_failure_at: record.last_failure_at ?? null,
    last_failure_reason: record.last_failure_reason ?? null,
    quarantined: isMemoryQuarantined(record),
  };
}

function parseStoredDsl(record: CaseDefinitionRecord): Record<string, unknown> {
  try {
    const parsed = JSON.parse(record.dsl_json) as unknown;
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function summarizeCaseDefinition(record: CaseDefinitionRecord): CaseDefinitionSummary {
  const dsl = parseStoredDsl(record);
  const steps = Array.isArray(dsl.steps) ? dsl.steps : [];
  const rawTarget = dsl.target;
  const target =
    typeof rawTarget === 'string' ? rawTarget : isPlainObject(rawTarget) ? JSON.stringify(rawTarget) : '—';
  const description = typeof dsl.description === 'string' ? dsl.description : null;
  return {
    definition_id: record.definition_id,
    name: record.name,
    case_hash: record.case_hash,
    revision: record.revision,
    created_at: record.created_at,
    updated_at: record.updated_at,
    step_count: steps.length,
    target,
    description,
  };
}

/**
 * AutoTest 工作台的数据应用服务。所有方法由 ExplorerService 在已验证的
 * owner 连接上下文中调用；这里只处理数据校验、持久化与安全投影，不访问网络。
 */
export class WorkbenchService {
  constructor(
    private readonly core: RuntimeCore,
    private readonly modelCatalog: DshLocalModelCatalog | null = null,
  ) {}

  /** 环境配置页读取 DSH 已配置的本地模型目录与当前选择；不返回任何密钥。 */
  async getLocalModelSettings(): Promise<LocalModelSettingsView> {
    return readLocalModelSettings(
      this.core.stateStore,
      this.modelCatalog,
      this.core.config.features.local_ai,
    );
  }

  /** 校验提供方/模型确实存在于 DSH 本地目录后持久化，下一次摘要调用即生效。 */
  async saveLocalModelSettings(
    req: Record<string, unknown>,
    updatedBy: string,
  ): Promise<LocalModelSettingsView> {
    if (this.modelCatalog === null) {
      throw new AutomationError('LOCAL_AI_UNAVAILABLE', '当前宿主未提供 DSH 模型服务', {
        retryable: false,
        details: { reason: 'dsh_llm_unavailable' },
      });
    }
    const providers: DshLocalProviderOption[] = (await this.modelCatalog.list()).providers;
    if (providers.length === 0) {
      throw new AutomationError('LOCAL_AI_UNAVAILABLE', '当前 DSH 没有可用的本地模型提供方', {
        retryable: false,
        details: { reason: 'no_local_model_providers' },
      });
    }
    await saveLocalModelBinding(
      this.core.stateStore,
      req,
      providers,
      updatedBy,
      this.core.clock.wall_now_ms(),
    );
    return readLocalModelSettings(
      this.core.stateStore,
      this.modelCatalog,
      this.core.config.features.local_ai,
    );
  }

  private targetDescriptor(targetId: string): TargetDescriptor {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(targetId)) {
      invalid('/target_id', 'target_id 格式非法');
    }
    const target = this.core.targets.get(targetId);
    if (!target) {
      throw new AutomationError('TARGET_NOT_FOUND', '未找到目标', {
        retryable: false,
        details: { reason: 'target_not_found' },
      });
    }
    return target;
  }

  /** 当前浏览/预览运行时的静止帧上下文；无活动帧时返回 null，由界面引导先加载预览。 */
  private currentRuntimeContext(target: TargetDescriptor, framePath?: string[]): MemoryCurrentContext | null {
    const runtime = this.core.runtimes.get(target.target_id);
    const frame = runtime?.gate.currentStatic();
    if (!runtime || !frame) return null;
    const context = buildMemoryContext(runtime.target, frame, framePath ?? this.currentFramePath(target));
    return {
      terminal: context.terminal,
      kind: context.kind,
      ...(context.transport !== undefined ? { transport: context.transport } : {}),
      app: context.app,
      page: context.page,
      frame_path: context.frame_path,
      hash: context.hash,
    };
  }

  /**
   * 工作台默认上下文应与最近一次自动动作使用的附件 frame 保持一致（例如
   * switch_context 后的 iframe）；没有附件时退回 main，避免永远只能查看 main。
   */
  private currentFramePath(target: TargetDescriptor): string[] {
    const runtime = this.core.runtimes.get(target.target_id);
    if (!runtime) return ['main'];
    const withFrame = [...runtime.attachments.values()]
      .filter((attachment) => Array.isArray(attachment.frame_path) && attachment.frame_path.length > 0)
      .sort((left, right) => right.last_used_mono_ms - left.last_used_mono_ms);
    return withFrame[0]?.frame_path !== undefined ? [...withFrame[0].frame_path] : ['main'];
  }

  async listMemory(req: {
    target_id?: string;
    query?: string;
    limit?: number;
    offset?: number;
    frame_path?: string[];
    kind?: string;
    transport?: string;
    terminal?: string;
  }): Promise<{
    scope: 'all' | 'target';
    target: { target_id: string; kind: string; transport: string; display_name?: string } | null;
    terminal: string | null;
    current_context: MemoryCurrentContext | null;
    items: MemoryViewItem[];
    total: number;
    returned: number;
    truncated: boolean;
    facets: Array<{ kind: string; transport: string | null; terminal: string; count: number }>;
  }> {
    const limit = req.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      invalid('/limit', 'limit 必须为 1..500');
    }
    const offset = req.offset ?? 0;
    if (!Number.isInteger(offset) || offset < 0 || offset > 1_000_000) {
      invalid('/offset', 'offset 必须为 0..1000000 的整数');
    }
    const query = typeof req.query === 'string' ? req.query.trim().toLowerCase() : '';
    if (query.length > 200) invalid('/query', 'query 超过 200 个字符');
    const allowedKinds = new Set(['android', 'ios', 'harmony', 'web', 'webview']);
    const allowedTransports = new Set([
      'adb',
      'playwright',
      'cdp',
      'appium',
      'uiautodev',
      'uiautomator2',
      'iphone-control',
    ]);
    const kind = typeof req.kind === 'string' && req.kind.length > 0 ? req.kind : undefined;
    if (kind !== undefined && !allowedKinds.has(kind)) invalid('/kind', 'kind 非法');
    const transport =
      typeof req.transport === 'string' && req.transport.length > 0 ? req.transport : undefined;
    if (transport !== undefined && !allowedTransports.has(transport)) invalid('/transport', 'transport 非法');
    let terminalFilter =
      typeof req.terminal === 'string' && req.terminal.length > 0 ? req.terminal : undefined;
    if (terminalFilter !== undefined && terminalFilter.length > 256) {
      invalid('/terminal', 'terminal 不能超过 256 个字符');
    }

    const target =
      typeof req.target_id === 'string' && req.target_id.length > 0
        ? this.targetDescriptor(req.target_id)
        : null;
    let currentContext: MemoryCurrentContext | null = null;
    if (target !== null) {
      // 目标模式保留原有语义：限定到该终端的全部上下文，同时校验显式渠道过滤
      // 不能与目标不一致。未指定 transport 时不按 transport 过滤，以兼容旧记录。
      terminalFilter = memoryTerminalForTarget(target);
      if (kind !== undefined && kind !== target.kind) invalid('/kind', '渠道平台与目标不一致');
      if (transport !== undefined && transport !== target.transport) {
        invalid('/transport', '渠道传输与目标不一致');
      }
      const framePath =
        req.frame_path !== undefined
          ? validateFramePath(req.frame_path, '/frame_path')
          : this.currentFramePath(target);
      currentContext = this.currentRuntimeContext(target, framePath);
    } else if (req.frame_path !== undefined) {
      // 跨渠道查询不依赖任何设备/附件，frame_path 属于目标模式参数。
      invalid('/frame_path', '跨渠道查询不需要 frame_path');
    }

    const result = await this.core.stateStore.transaction((tx) => {
      const queried = tx.elementMemory.query({
        ...(target !== null ? { kind: target.kind } : kind !== undefined ? { kind } : {}),
        ...(transport !== undefined ? { transport } : {}),
        ...(terminalFilter !== undefined ? { terminal: terminalFilter } : {}),
        ...(query.length > 0 ? { query } : {}),
        limit,
        offset,
      });
      return { ...queried, facets: tx.elementMemory.facets() };
    });
    const items = result.items.map(memoryView);
    return {
      scope: target === null ? 'all' : 'target',
      target:
        target === null
          ? null
          : {
              target_id: target.target_id,
              kind: target.kind,
              transport: target.transport,
              ...(target.display_name !== undefined ? { display_name: target.display_name } : {}),
            },
      terminal: target === null ? (terminalFilter ?? null) : memoryTerminalForTarget(target),
      current_context: currentContext,
      items,
      total: result.total,
      returned: items.length,
      truncated: result.total > offset + items.length,
      facets: result.facets,
    };
  }

  async saveMemory(req: Record<string, unknown>): Promise<{ item: MemoryViewItem; created: boolean }> {
    rejectUnknownKeys(
      req,
      [
        'target_id',
        'memory_key',
        'role',
        'label',
        'candidates',
        'context',
        'original_memory_key',
        'original_context_hash',
      ],
      '',
    );
    if (typeof req.target_id !== 'string') invalid('/target_id', 'target_id 必须为字符串');
    const target = this.targetDescriptor(req.target_id);
    const memoryKey = validateMemoryKey(req.memory_key, '/memory_key');
    const role = validateManualRole(req.role);
    const label = validateManualLabel(req.label);
    const candidates = normalizeManualCandidates(req.candidates, role);
    if (memoryCandidatesByteLength(candidates) > MEMORY_CANDIDATES_MAX_BYTES) {
      invalid('/candidates', `candidates 超过 ${MEMORY_CANDIDATES_MAX_BYTES} UTF-8 字节上限`);
    }
    const editing = req.original_memory_key !== undefined || req.original_context_hash !== undefined;
    const now = this.core.clock.wall_now_ms();
    let created = true;
    let item: MemoryViewItem;
    if (editing) {
      if (typeof req.original_memory_key !== 'string' || typeof req.original_context_hash !== 'string') {
        invalid('/original_memory_key', '编辑记忆必须同时提供原始 memory_key 与 context_hash');
      }
      const originalKey = validateMemoryKey(req.original_memory_key, '/original_memory_key');
      const originalHash = req.original_context_hash;
      if (!/^[a-f0-9]{64}$/.test(originalHash)) invalid('/original_context_hash', 'context_hash 格式非法');
      const result = await this.core.stateStore.transaction((tx) => {
        const existing = tx.elementMemory.get(originalKey, originalHash);
        if (!existing) {
          throw new AutomationError('ELEMENT_NOT_FOUND', '要编辑的元素记忆不存在或已被删除', {
            retryable: false,
            details: { reason: 'memory_not_found' },
          });
        }
        // 只允许编辑当前目标的记忆，防止用其它目标的记录绕过终端上下文校验。
        if (existing.context.terminal !== memoryTerminalForTarget(target)) {
          invalid('/target_id', '记忆记录的终端与目标不一致');
        }
        if (memoryKey !== originalKey && tx.elementMemory.get(memoryKey, originalHash) !== null) {
          throw new AutomationError('IDEMPOTENCY_CONFLICT', '新的 memory_key 在当前上下文中已存在', {
            retryable: false,
            details: { reason: 'memory_key_exists' },
          });
        }
        const record: ElementMemoryRecord = {
          memory_key: memoryKey,
          context_hash: originalHash,
          context: existing.context,
          role,
          label,
          candidates,
          created_at: existing.created_at,
          last_used_at: now,
          hits: existing.hits,
          // 用户手工编辑视为重新确认定位器，保留成功次数并重置失败/隔离状态。
          misses: 0,
          last_failure_at: null,
          last_failure_reason: null,
        };
        tx.elementMemory.save(record);
        // memory_key 是主键的一部分；重命名需在同一事务中移除旧行，避免留下重复记忆。
        if (memoryKey !== originalKey) tx.elementMemory.remove(originalKey, originalHash);
        return record;
      });
      created = false;
      item = memoryView(result);
    } else {
      // 新增优先使用调用方提交的上下文；未提交时取当前活动静止帧，保证哈希与自动记忆一致。
      const runtimeContext = this.currentRuntimeContext(target);
      let context: ResolvedMemoryContext;
      if (req.context !== undefined) {
        context = validateContextForTarget(target, req.context);
      } else if (runtimeContext !== null) {
        context = this.validateStoredContextRoundTrip(target, runtimeContext);
      } else {
        invalid('/context', '当前目标没有活动静止帧，请先预览或填写记忆上下文');
      }
      const storedContext = fitStoredMemoryContext(context);
      if (storedContext === null) {
        invalid('/context', `context 超过 ${MEMORY_CONTEXT_MAX_BYTES} UTF-8 字节上限`, 'context_too_large');
      }
      const result = await this.core.stateStore.transaction((tx) => {
        const existing = tx.elementMemory.get(memoryKey, context.hash);
        if (existing !== null) {
          throw new AutomationError('IDEMPOTENCY_CONFLICT', '当前上下文中已存在相同 memory_key 的记忆', {
            retryable: false,
            details: { reason: 'memory_key_exists' },
          });
        }
        const record: ElementMemoryRecord = {
          memory_key: memoryKey,
          context_hash: context.hash,
          context: storedContext,
          role,
          label,
          candidates,
          created_at: now,
          last_used_at: now,
          hits: 0,
        };
        tx.elementMemory.save(record);
        tx.elementMemory.prune(4096);
        return record;
      });
      item = memoryView(result);
    }
    this.core.logger.log('info', 'workbench.memory_saved', {
      connection_id: '',
      target_id: target.target_id,
      memory_key: memoryKey,
      created,
    });
    return { item, created };
  }

  private validateStoredContextRoundTrip(
    target: TargetDescriptor,
    runtimeContext: MemoryCurrentContext,
  ): ResolvedMemoryContext {
    const { hash, ...context } = runtimeContext;
    const expected = memoryContextHash(context);
    if (expected !== hash) invalid('/context', '当前帧上下文哈希不一致', 'context_hash_mismatch');
    const validated = validateContextForTarget(target, context);
    if (validated.hash !== hash) invalid('/context', '当前帧上下文哈希不一致', 'context_hash_mismatch');
    return validated;
  }

  async deleteMemory(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    rejectUnknownKeys(req, ['target_id', 'memory_key', 'context_hash'], '');
    if (req.target_id !== undefined && typeof req.target_id !== 'string') {
      invalid('/target_id', 'target_id 必须为字符串');
    }
    // 跨渠道列表中的记录用 context_hash 唯一定位；有 target_id 时仍校验终端归属。
    const target =
      typeof req.target_id === 'string' && req.target_id.length > 0
        ? this.targetDescriptor(req.target_id)
        : null;
    const memoryKey = validateMemoryKey(req.memory_key, '/memory_key');
    if (typeof req.context_hash !== 'string' || !/^[a-f0-9]{64}$/.test(req.context_hash)) {
      invalid('/context_hash', 'context_hash 必须为 64 位十六进制字符串');
    }
    const contextHash = req.context_hash;
    const removed = await this.core.stateStore.transaction((tx) => {
      const existing = tx.elementMemory.get(memoryKey, contextHash);
      if (existing === null) return false;
      if (target !== null && existing.context.terminal !== memoryTerminalForTarget(target)) {
        invalid('/target_id', '记忆记录的终端与目标不一致');
      }
      return tx.elementMemory.remove(memoryKey, contextHash);
    });
    this.core.logger.log('info', 'workbench.memory_deleted', {
      target_id: target?.target_id ?? null,
      memory_key: memoryKey,
      removed,
    });
    return {
      target_id: target?.target_id ?? null,
      memory_key: memoryKey,
      context_hash: contextHash,
      removed,
    };
  }

  async listCaseDefinitions(query: {
    limit?: number;
    query?: string;
  }): Promise<{ items: CaseDefinitionSummary[]; total: number; returned: number; truncated: boolean }> {
    const limit = query.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > CASE_LIBRARY_MAX_ITEMS) {
      invalid('/limit', `limit 必须为 1..${CASE_LIBRARY_MAX_ITEMS}`);
    }
    const needle = typeof query.query === 'string' ? query.query.trim().toLowerCase() : '';
    const { records, total } = await this.core.stateStore.transaction((tx) => ({
      records: tx.caseDefinitions.list(CASE_LIBRARY_MAX_ITEMS),
      total: tx.caseDefinitions.count(),
    }));
    const summaries = records.map(summarizeCaseDefinition);
    const filtered =
      needle.length === 0
        ? summaries
        : summaries.filter((item) =>
            [item.name, item.target, item.description ?? '', item.definition_id].some((value) =>
              value.toLowerCase().includes(needle),
            ),
          );
    const items = filtered.slice(0, limit);
    return {
      items,
      total: needle.length > 0 ? filtered.length : total,
      returned: items.length,
      truncated: (needle.length > 0 ? filtered.length : total) > items.length,
    };
  }

  async getCaseDefinition(req: Record<string, unknown>): Promise<CaseDefinitionView> {
    rejectUnknownKeys(req, ['definition_id'], '');
    const id = this.requireDefinitionId(req.definition_id);
    const record = await this.core.stateStore.transaction((tx) => tx.caseDefinitions.get(id));
    if (!record) {
      throw new AutomationError('EVIDENCE_NOT_FOUND', '用例定义不存在或已被删除', {
        retryable: false,
        details: { reason: 'case_definition_not_found' },
      });
    }
    return { ...summarizeCaseDefinition(record), dsl: parseStoredDsl(record) };
  }

  private requireDefinitionId(raw: unknown): string {
    if (typeof raw !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(raw)) {
      invalid('/definition_id', 'definition_id 格式非法');
    }
    return raw;
  }

  async saveCaseDefinition(
    req: Record<string, unknown>,
  ): Promise<{ item: CaseDefinitionView; created: boolean }> {
    rejectUnknownKeys(req, ['definition_id', 'expected_revision', 'dsl'], '');
    if (!isPlainObject(req.dsl)) invalid('/dsl', 'dsl 必须为 JSON 对象');
    // 先走与 CaseRunner 相同的完整 DSL 校验，非法定义不进入用例库。
    let normalized;
    try {
      normalized = validateCaseDefinition(req.dsl, {
        expectedConfig: { static_quiet_ms: this.core.config.frame.static_quiet_ms },
      });
    } catch (error) {
      if (error instanceof AutomationError && error.safe.code === 'CASE_INVALID') {
        throw new AutomationError('CASE_INVALID', error.safe.message, {
          retryable: false,
          ...(error.safe.hint !== undefined ? { hint: error.safe.hint } : {}),
          ...(error.safe.details !== undefined ? { details: error.safe.details } : {}),
        });
      }
      throw error;
    }
    let dslJson: string;
    try {
      dslJson = JSON.stringify(req.dsl);
    } catch {
      invalid('/dsl', 'dsl 不可序列化');
    }
    const now = this.core.clock.wall_now_ms();
    const editing = req.definition_id !== undefined;
    const definitionId = editing
      ? this.requireDefinitionId(req.definition_id)
      : this.core.ids.next('casedef');
    let expectedRevision: number | undefined;
    if (editing) {
      if (!Number.isInteger(req.expected_revision) || (req.expected_revision as number) < 1) {
        invalid('/expected_revision', '编辑用例必须提供有效的 expected_revision');
      }
      expectedRevision = req.expected_revision as number;
    }
    const safeName = truncateText(this.core.redactor.redactText(normalized.name).text, 200).value;
    const saved = await this.core.stateStore.transaction((tx) => {
      const existing = editing ? tx.caseDefinitions.get(definitionId) : null;
      if (editing && existing === null) {
        throw new AutomationError('EVIDENCE_NOT_FOUND', '用例定义不存在或已被删除', {
          retryable: false,
          details: { reason: 'case_definition_not_found' },
        });
      }
      if (existing !== null && existing.revision !== expectedRevision) {
        throw new AutomationError('IDEMPOTENCY_CONFLICT', '用例定义已被其他操作修改，请重新加载后再保存', {
          retryable: false,
          details: { reason: 'revision_mismatch', current_revision: existing.revision },
        });
      }
      const record: CaseDefinitionRecord = {
        definition_id: definitionId,
        name: safeName,
        dsl_json: dslJson,
        case_hash: normalized.case_hash,
        revision: existing === null ? 1 : existing.revision + 1,
        created_at: existing?.created_at ?? now,
        updated_at: now,
      };
      tx.caseDefinitions.put(record);
      return record;
    });
    this.core.logger.log(
      'info',
      editing ? 'workbench.case_definition_updated' : 'workbench.case_definition_created',
      {
        definition_id: saved.definition_id,
        revision: saved.revision,
      },
    );
    return {
      item: { ...summarizeCaseDefinition(saved), dsl: parseStoredDsl(saved) },
      created: !editing,
    };
  }

  async deleteCaseDefinition(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    rejectUnknownKeys(req, ['definition_id', 'expected_revision'], '');
    const definitionId = this.requireDefinitionId(req.definition_id);
    const expectedRevision = req.expected_revision === undefined ? undefined : req.expected_revision;
    if (
      expectedRevision !== undefined &&
      (!Number.isInteger(expectedRevision) || (expectedRevision as number) < 1)
    ) {
      invalid('/expected_revision', 'expected_revision 必须为正整数');
    }
    const removed = await this.core.stateStore.transaction((tx) => {
      const existing = tx.caseDefinitions.get(definitionId);
      if (existing === null) return false;
      if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
        throw new AutomationError('IDEMPOTENCY_CONFLICT', '用例定义已被其他操作修改，请重新加载后再删除', {
          retryable: false,
          details: { reason: 'revision_mismatch', current_revision: existing.revision },
        });
      }
      return tx.caseDefinitions.remove(definitionId);
    });
    this.core.logger.log('info', 'workbench.case_definition_deleted', {
      definition_id: definitionId,
      removed,
    });
    return { definition_id: definitionId, removed };
  }
}
