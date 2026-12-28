import type { AutomationToolSpec } from '../dsh-tools/register.js';

/**
 * Replace DSH's authoring-only `type: 'json'` pseudo type (and its property-level
 * `required: true` flags) with a portable JSON Schema accepted by MCP clients.
 * Both stdio and Streamable HTTP must use this single projection so their tool
 * lists cannot drift.
 */
export function mcpSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => mcpSchema(item));
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'required' && typeof item === 'boolean') continue;
    if (key === 'type' && item === 'json') continue;
    if (key === 'items' && item === 'json') {
      out[key] = {};
      continue;
    }
    out[key] = mcpSchema(item);
  }
  return out;
}

/** Build the standard top-level object schema advertised by tools/list. */
export function automationToolInputSchema(spec: AutomationToolSpec): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [key, raw] of Object.entries(spec.parameters)) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      properties[key] = mcpSchema(raw);
      continue;
    }
    const record = raw as Record<string, unknown>;
    const isRequired = record.required === true;
    properties[key] = mcpSchema(record);
    if (isRequired) required.push(key);
  }
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

/** MCP tools/list 可声明的行为提示；客户端据此决定是否请求用户确认或并行调用。 */
export interface AutomationMcpAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

interface AutomationMcpMetadata {
  title: string;
  annotations: AutomationMcpAnnotations;
}

/**
 * 自动化工具的 MCP 展示与安全元数据。只读工具明确标记 readOnlyHint；可能改变
 * 外部界面或卸载应用的动作标为 destructiveHint；带 cmd_id 幂等账本的写动作
 * 标为 idempotentHint，提醒客户端可安全重试同一命令而不是生成新 cmd_id。
 */
const AUTOMATION_MCP_METADATA: Record<string, AutomationMcpMetadata> = {
  targets: {
    title: '发现目标',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  attach: {
    title: '管理目标附件',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  lease: {
    title: '管理控制租约',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  state: {
    title: '读取界面状态',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  wait_stable: {
    title: '等待界面稳定',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  query: {
    title: '查询界面元素',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  find_element: {
    title: '查找界面元素',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  memory: {
    title: '管理元素记忆',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  authorize: {
    title: '申请安全策略授权',
    annotations: {
      readOnlyHint: false,
      // 放宽白名单/系统键属于安全敏感变更；让支持审批提示的 MCP 客户端要求确认。
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  schedule: {
    title: '管理定时计划',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  act: {
    title: '执行受控动作',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  assert: {
    title: '评估界面断言',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  metrics: {
    title: '查询性能指标',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  health: {
    title: '查询健康状态',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  doctor: {
    title: '检查运行依赖',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  setup_dependency: {
    title: '记录依赖许可（不代装）',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  case: {
    title: '执行测试用例',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  evidence: {
    title: '读取用例证据',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  preview: {
    title: '获取安全预览',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  local_ai_status: {
    title: '查询本地模型状态',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  summarize: {
    title: '生成界面摘要',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
};

/** 所有工具共用的调用顺序与安全语义指引，随 initialize 返回。 */
export const AUTOMATION_MCP_INSTRUCTIONS =
  'dsh-autotest 通过受控引擎驱动 Android、iOS、HarmonyOS、Web 与 WebView 目标。推荐主流程：auto_targets 发现目标 → auto_attach 建立附件 → auto_state(dynamic/auto) 或 auto_find_element 读取界面 → auto_lease 申请写租约 → auto_act 携带稳定 cmd_id 执行 → auto_case/auto_evidence 运行用例并读取脱敏证据。读工具无需租约；写动作必须先持有有效租约，输入文本不会回显或写入证据。成功结果同时在 structuredContent 与 content[0].text 中返回；失败时 content[0].text 是包含 code、retryable、details 的 SafeError JSON；可取消的等待/用例在取消请求后会释放资源。DSH 宿主已经注册原生 auto_* 工具时，在 DSH 会话中优先直接调用原生 auto_*（无需 mcp__ 前缀）；只有外部 MCP 客户端或系统提示明确列出并可用的 mcp__<server>__ 工具才使用 MCP 前缀。若 mcp__dsh_autotest__load_tools 或未加载的 mcp__dsh_autotest__auto_state 返回 unknown tool，不要重试该 MCP 名称，直接改用原生 auto_* 工具。\n\n【渠道能力边界】动作可用性以 auto_targets 返回的 capabilities 与 transport 为准：Android ADB 支持 click/swipe/input/set_text/key/home/back/launch/install/uninstall；uiautodev 与 uiautomator2 支持常用操控但不支持 install/uninstall/navigate/switch_context；iOS（Appium/WDA、iphone-control、uiautodev）支持 click/swipe/input/set_text，key/home/launch 依 probe 声明，不支持 back/install/uninstall/navigate/switch_context；HarmonyOS 经 uiautodev harmony 驱动接入（platform="harmony"，kind=harmony，transport=uiautodev），支持 click/swipe/input/set_text/key/home/back/launch，不支持 install/uninstall/navigate/switch_context 与 xpath/css 定位器；Web（Playwright）与 WebView（CDP）支持 click/swipe/input/set_text/key（enter/delete/tab/escape）/navigate/switch_context，不支持 home/back/launch/install/uninstall，且受 allowed_origins 约束（白名单为空=无限制，黑名单优先）。key/home/back 需 allow_system_keys=true；未声明能力返回 CAPABILITY_UNSUPPORTED/INPUT_UNSUPPORTED，不得绕过策略。\n\n【安全策略授权】package_not_allowed、origin_not_allowed、system_keys_disabled 等 PERMISSION_DENIED 是策略门禁而不是故障。需要放宽时调用 auto_authorize：scope=allow_package（package + platform=android|ios|harmony）、allow_origin（具体 http(s) origin）、enable_system_keys。DSH 原生 auto_authorize 会弹出真正的审批对话框，只有用户点击允许后才持久化并立即热生效；MCP/无 UI 客户端返回 pending 的 request_id 与 question，必须先向用户展示并用 ask_user_question 或同等方式取得明确同意，再 action=confirm、decision=approve、user_confirmed=true；agent 不得自行假设用户同意或绕过审批。黑名单、脱敏与通道能力约束不可通过授权放宽。环境白名单为空时视为无限制（黑名单优先）；配置白名单后仅允许清单内且未被黑名单覆盖的条目，已允许项返回 already_allowed。依赖安装/启用（含 ADB 依赖、uiautodev、uiautomator2、Appium、WDA、Playwright、iphone-control 等）同样必须显式用户授权：auto_setup_dependency status 仅只读给出检测与官方指引，安装建议不等于授权；action=consent（安装，mode=ai|self）或 action=enable（启用/启动）在 DSH 原生调用中弹出审批对话框，在 MCP/无 UI 中返回 pending 的 request_id 与 question；必须先向用户展示并取得明确同意，再 action=confirm、decision=approve、user_confirmed=true，不得自行假设同意。安装许可与启用许可独立记录；插件不会自动下载、安装、启动服务或修改配置。\n\n【元素查找（先精简）】优先 auto_find_element(query/role/actionable_only)，它只在脱敏安全树中做确定性过滤和排序，默认排除隐藏/零面积节点，仅返回少量紧凑候选（ref、角色、文案、边界、clickable/inputable、短候选 selector、score、why），不返回大树或 xpath。auto_query 与 auto_state 默认 compact=true：状态元素先展示可交互/带标签项，安全树默认只保留可见的可操作节点（tree_filter=actionable）且去掉 xpath/css；只有调试定位器、复制完整结构或兼容旧调用时才传 compact=false / tree_filter=all。候选多时缩小为更具体的文案、role 或 actionable_only=true；中文长句可先简化为控件主要文案。动画/视频页很难形成静止帧时用 auto_state(mode=dynamic) 观察结构（dynamic 只读、不签发 ref），或使用 Explorer 的稳定元素实时 ref；不要在 dynamic 结果上假造可执行 ref。确定性查找无结果或描述非常抽象时，才用 auto_summarize 在当前有效静止帧上做本地小模型/规则语义增强，然后把返回的候选 ref 或标签用 auto_query 确认；本地模型不可用时自动降级为规则摘要，不影响核心流程。\n\n【用例生成】把用户目标写成 JSON DSL v1：只允许线性 steps、无变量/循环/条件，每步一个 action；click/input/set_text 用 auto_find_element 返回的候选或 auto_query 校验过的唯一 by 定位器，并在执行期间用当前 ref 或业务定位器；持久化用例不要保存 frame-scoped ref（只在新帧有效），改用 compact selector 中的资源 id/accessibility_id/test_id/text 并用 auto_query 验证唯一与可见。优先只读步骤开始，写操作使用稳定 cmd_id；动作步骤内置智能等待（wait.stable=true 快速采样并在变化后静默收敛），通常 quiet_ms 150–300 即可；用例中的显式 wait_stable 等待动作会保留并照常执行，动态视频/进度条可设 wait.stable=false。关键断言用 element_exists/enabled/visible、text_contains、count 与 foreground_app；证据建议 screenshots=each_step、structures=on_failure、metrics=true。Web/WebView 的 iframe 使用规范 frame_path（如 ["main","iframe-0"]）配合 switch_context，切换后 auto_find_element、auto_query、动作与断言默认沿用当前上下文（未切换时默认 ["main"]），显式 frame_path 可覆盖；输入值会进入会话秘密集合并被脱敏为 [REDACTED]，断言回显只匹配稳定标签/固定前缀/计数而不要匹配原始输入值，element_not_exists 只匹配已从树中移除的节点（隐藏但仍在 DOM 的节点仍存在）。浏览器场景可参考 examples/cases/web-*.dsl.json，或用 `dsh-autotest web-playground` 启动离线演练场。账号、支付、发布评论/弹幕等高风险写入必须由用户明确授权并使用专用测试账号；默认只设计只读/可回退场景。生成后先校验 DSL 字段（未知字段会被拒绝），失败时读取 failed_step/assertions[].reason 与证据修正，不要盲目重试未知是否有副作用的动作。\n\n【元素记忆（成功/失败反馈）】auto_memory(action="search", kind?, transport?, terminal?, query?, limit?, offset?) 可无需 target_id 跨终端/渠道只读查询全部已持久化记忆（Android ADB/uiautodev/uiautomator2、iOS Appium/WDA/uiautodev/iphone-control、HarmonyOS、Web Playwright、WebView CDP），返回 context.kind/transport/terminal 与 facets；不修改 hits/misses，list/remember/forget 仍需目标附件。auto_find_element 候选上的 memory_keys 是当前帧可隐式复用的只读提示，不增加计数；需要教学新元素时用 auto_memory(action="remember", target_id, memory_key, by=selector)，优先 test_id/资源 id/accessibility_id 等稳定标识，原生无页面身份页面不要依赖纯文案隐式复用。memory_key 使用稳定 ASCII 语义键，不含页面文案或凭据；不要保存 ref、坐标、XPath/CSS、敏感输入。auto_act 可同时给 memory_key 与 by：只有动作 applied 且终态提交成功才保存/刷新或命中计数；适配器失败、结果不确定、策略拒绝不计命中也不计 miss。纯记忆解析失败（element_memory_miss）会累计 misses，连续 3 次后软隔离（element_memory_stale），无 by 时不派发；不要反复盲试，重新 auto_find_element，用显式 by + 同一 memory_key 成功一次即可清零恢复，或 auto_memory(list/forget) 检查清理。用例中 click/input/set_text 可使用 memory_key；步骤 memory 与顶层 memory_summary 记录 saved/refreshed/hit/not_saved/miss/stale 等真实回执。hits/refreshed 表示动作 applied 且定位器复用成功，不等于整条用例通过；后续断言失败不回滚此前成功，只有记忆定位本身失败才记 miss。';

/**
 * 按实际 tool_prefix 改写共用指引中的工具名。MCP 服务允许配置自定义前缀，
 * 若继续下发硬编码的 auto_* 指引，客户端按指引调用会找不到工具；默认前缀
 * 仍返回原始常量，保持现有输出与测试完全一致。
 */
export function automationMcpInstructions(prefix = 'auto_'): string {
  if (prefix === 'auto_') return AUTOMATION_MCP_INSTRUCTIONS;
  return AUTOMATION_MCP_INSTRUCTIONS.split('auto_').join(prefix);
}

/** 投影与输入相同的可移植输出 JSON Schema（去除 DSH 专属伪类型与字段级 required）。 */
export function automationToolOutputSchema(spec: AutomationToolSpec): Record<string, unknown> {
  const projected = mcpSchema(spec.output.schema);
  if (projected === null || typeof projected !== 'object' || Array.isArray(projected)) {
    throw new Error(`MCP output schema for ${spec.name} must be an object`);
  }
  return projected as Record<string, unknown>;
}

/**
 * 生成 stdio 与 HTTP 共用的 tools/list 条目，确保名称、标题、描述、输入/输出
 * schema 与安全提示不会因传输不同而漂移。未知工具在注册期直接失败，避免发布
 * 没有安全提示的工具。
 */
export function automationMcpToolDefinition(
  spec: AutomationToolSpec,
  exposedName: string,
): {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  annotations: AutomationMcpAnnotations;
} {
  const metadata = AUTOMATION_MCP_METADATA[spec.name];
  if (metadata === undefined) {
    throw new Error(`MCP metadata missing for automation tool ${spec.name}`);
  }
  return {
    name: exposedName,
    title: metadata.title,
    description: spec.description,
    inputSchema: automationToolInputSchema(spec),
    outputSchema: automationToolOutputSchema(spec),
    annotations: { ...metadata.annotations },
  };
}

/**
 * A Standard Schema carrying the full JSON Schema for tools/list but deferring
 * argument validation to the shared DSH tool executor. The SDK's default AJV
 * preparse would otherwise replace structured SafeErrors with plain text,
 * making HTTP behave differently from stdio.
 */
export function passthroughInputSchema(jsonSchema: Record<string, unknown>): unknown {
  return {
    '~standard': {
      version: 1,
      vendor: 'dsh-autotest',
      jsonSchema: {
        input: () => jsonSchema,
        output: () => jsonSchema,
      },
      validate: (data: unknown) => ({ value: data }),
    },
  };
}
