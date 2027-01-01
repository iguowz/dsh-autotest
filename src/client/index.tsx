/**
 * DSH AutoTest — optional Target Explorer browser panel.
 *
 * The panel is a thin, strictly read-mostly UI over the Host's authenticated
 * exact-Fetch routes (`/api/automation/explorer/*`). Every control action goes
 * through the same ExplorerService -> ActionService -> LeaseManager /
 * SafetyPolicy / CommandLedger path as the agent tools; the browser never
 * receives raw frames and never decides coordinates or authorization itself.
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { clipPreviewRect, mapPreviewClientPoint } from './preview-geometry';
import { TARGETS_REQUEST_TIMEOUT_MS, isConnectionLostError, reconnectDelayMs } from './request-policy';
import {
  BUILTIN_WEB_TEMPLATES,
  WEB_PLAYGROUND_DEFAULT_BASE_URL,
  buildBuiltinWebTemplateDsl,
  type BuiltinWebTemplateId,
} from '../core/builtin-case-templates';
import {
  buildTreeRows,
  elementCopyFields,
  findElementIndexForNode,
  findTreeNodeIndexForElement,
  nodeCopyFields,
  previewStaleReasonKey,
  visibleTreeRows,
  type CopyField,
  type InspectorElementLike,
  type InspectorNodeLike,
} from './inspector-model';
import { PerformanceChart } from './performance-chart';
import {
  buildExport,
  exportFilename,
  type ExportDocument,
  type ExportFormat,
  type ExportTable,
} from './collection-export';
import {
  PERFORMANCE_CSV_MIME,
  PERFORMANCE_JSON_MIME,
  buildPerformanceCsv,
  buildPerformanceJson,
  downloadTextFile,
  performanceExportFilename,
  type PerformanceSeries,
} from './performance-export';

type TFunc = (key: string, vars?: Record<string, string | number>) => string;
type LocaleDict = Record<string, string>;
type LanguagePreference = 'dsh' | 'system' | 'zh' | 'en';
const LANGUAGE_STORAGE_KEY = 'dsh-autotest.locale';

/** 纯函数解析：dsh 跟随宿主 t；system 按浏览器语言；zh/en 显式覆盖。 */
function translateWithPreference(
  key: string,
  vars: Record<string, string | number> | undefined,
  preference: LanguagePreference,
  dshT: TFunc,
  systemLanguage: string,
): string {
  if (preference === 'dsh') return dshT(key, vars);
  const language =
    preference === 'system' ? (systemLanguage.toLowerCase().startsWith('zh') ? 'zh' : 'en') : preference;
  const raw = (language === 'zh' ? zh : en)[key] ?? zh[key] ?? key;
  return raw.replace(/\{(\w+)\}/g, (match, name: string) =>
    vars !== undefined && Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match,
  );
}

function readLanguagePreference(): LanguagePreference {
  try {
    const saved = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (saved === 'dsh' || saved === 'system' || saved === 'zh' || saved === 'en') return saved;
  } catch {
    // 隐私模式/受限存储时退回跟随 DSH，不影响界面其他状态。
  }
  return 'dsh';
}

interface PreviewImageClick {
  clientX: number;
  clientY: number;
  currentTarget: HTMLImageElement;
}

interface StagePointerEvent extends PreviewImageClick {
  pointerId?: number;
  button?: number;
  currentTarget: HTMLImageElement & {
    setPointerCapture?: (pointerId: number) => void;
    releasePointerCapture?: (pointerId: number) => void;
  };
}

interface PreviewImageError {
  currentTarget: HTMLImageElement;
}

interface CheckboxChange {
  currentTarget: { checked: boolean };
}

interface TextControlChange {
  currentTarget: { value: string };
}

const NS = 'dsh-autotest.explorer';
const PANEL_ID = 'dsh-autotest';
const BASE = '/api/automation/explorer';

const zh: LocaleDict = {
  'panel.title': 'AutoTest',
  'panel.subtitle': '多设备自动化测试台',
  'status.connecting': '正在连接…',
  'status.connected': '已连接',
  'status.error': '连接失败',
  'status.retry': '重试连接',
  'common.refresh': '刷新',
  'common.close': '关闭',
  'common.ms': '毫秒',
  'common.seconds': '秒',
  'common.none': '无',
  'tab.control': '预览与控制',
  'tab.evidence': '证据',
  'target.title': '目标',
  'target.empty': '当前没有发现目标。请确认适配器可用并满足安全策略（白名单为空=无限制，黑名单优先）。',
  'target.select': '选择目标',
  'target.frameAge': '帧龄',
  'target.queue': '队列',
  'target.dropped': '丢帧',
  'target.leases': '活动租约',
  'target.capabilities': '能力',
  'target.noPreview': '暂无缩略图',
  'preview.title': '预览',
  'preview.mode': '模式',
  'preview.none': '请选择左侧目标；缩略图会在取得安全预览帧后出现。',
  'preview.highDef': '拉取高清帧',
  'preview.lowDef': '切回缩略图',
  'preview.enlarge': '查看原始尺寸',
  'preview.valid': '当前帧有效',
  'preview.stale': '帧已失效',
  'preview.readonly': '只读实时帧',
  'preview.tier': '帧层级',
  'preview.tier.static': '静止帧',
  'preview.tier.quasi_static': '准静止帧',
  'preview.tier.changing': '变化帧',
  'auto.detail.elementActionsNeedStatic':
    '界面元素尚未稳定：可在预览画面手动点击坐标；连续帧元素稳定后自动签发 ref 并开放元素动作。',
  'auto.detail.selectedElementNotStable':
    '该元素内容刚变化或尚未连续稳定，暂不可操作；待连续帧内容稳定后自动签发 ref 并开放元素动作。',
  'auto.detail.selectedElementNoArea':
    '该元素当前没有可见的可点击区域（宽或高为 0，或完全位于截图之外）；请选择其他元素或直接操作预览画面。',
  'preview.diff': '画面差异',
  'preview.frame': '帧',
  'auto.detail.staleReason.awaiting_static': '等待静止帧发布',
  'auto.detail.staleReason.frame_superseded': '已有更新帧',
  'auto.detail.staleReason.visual_changed': '画面仍在变化',
  'auto.detail.staleReason.structure_changed': '界面结构发生变化',
  'auto.detail.staleReason.geometry_changed': '屏幕几何发生变化',
  'auto.detail.staleReason.session_idle': '会话空闲，预览已暂停',
  'auto.detail.staleReason.epoch_retired': '会话世代已更新',
  'auto.detail.staleReason.session_closed': '会话已关闭',
  'auto.detail.staleReason.disposed': '预览资源已释放',
  'preview.seq': '序号',
  'preview.epoch': 'Epoch',
  'preview.captureSize': '采集尺寸',
  'preview.health': '健康',
  'preview.elements': '元素列表',
  'preview.noElements': '当前静止帧没有可列出的元素。',
  'preview.waiting': '等待首帧…',
  'preview.clickHint': '取得租约后可直接点击预览画面上的位置；坐标将换算到采集空间。',
  'elements.role': '角色',
  'elements.name': '名称',
  'elements.text': '文本',
  'elements.bounds': '区域',
  'elements.sensitive': '敏感',
  'elements.enabled': '可用',
  'elements.disabled': '不可用',
  'leases.title': '控制与租约',
  'leases.empty': '当前没有活动租约。',
  'leases.owner': '持有者',
  'leases.mode': '模式',
  'leases.ttl': '剩余 TTL',
  'leases.me': '本页面',
  'leases.other': '其他调用方',
  'leases.acquireExclusive': '申请独占租约',
  'leases.acquireShared': '申请共享写租约（有风险）',
  'leases.renew': '续期 120 秒',
  'leases.release': '释放租约',
  'leases.releaseControl': '释放控制附件',
  'leases.sharedRisk': '允许共享写（显式开启）',
  'leases.sharedHint': '共享写会与 Agent 或其他控制者并发写同一目标，存在冲突风险；请仅在确认必要时开启。',
  'leases.needLease': '需要先取得本页面的独占或共享租约，才能执行操作。',
  'leases.mode.exclusive': '独占',
  'leases.mode.shared': '共享写',
  'leases.current': '本页面持有一个有效租约。',
  'actions.title': '受控操作',
  'actions.inputLabel': '要输入的文本',
  'actions.inputPlaceholder': '输入文本（不会写入证据或日志）',
  'actions.input': '输入到选中元素',
  'actions.set_text': '替换选中元素文本',
  'actions.clickElement': '点击选中元素',
  'actions.clickPoint': '在预览上点击坐标',
  'actions.keys': '按键',
  'actions.key.enter': 'Enter',
  'actions.key.delete': 'Delete',
  'actions.key.tab': 'Tab',
  'actions.key.escape': 'Esc',
  'actions.key.volume_up': '音量+',
  'actions.key.volume_down': '音量−',
  'actions.key.home': 'Home',
  'actions.key.back': '返回',
  'actions.needLease': '请先取得租约。',
  'actions.needLiveFrame': '当前帧无效或已失效，请等待重新稳定。',
  'actions.needScreenSize': '尚未获取屏幕尺寸，无法生成滑动坐标，请等待预览首次捕获。',
  'actions.needElement': '请先在元素列表中选择一个元素。',
  'actions.notInputable': '选中的元素不可输入，请选择文本框类元素，或取消选择后输入到当前焦点元素。',
  'actions.done.action': '动作已提交',
  'actions.done.leaseAcquired': '租约已授予',
  'actions.done.leaseRenewed': '租约已续期',
  'actions.done.leaseReleased': '租约已释放',
  'actions.done.controlReleased': '控制附件已释放',
  'evidence.title': '用例证据',
  'evidence.cases': '用例运行记录',
  'evidence.loading': '正在加载…',
  'evidence.empty': '还没有已完成的用例记录。',
  'evidence.select': '选择左侧用例查看证据。',
  'evidence.details': '证据详情',
  'evidence.summary': '摘要',
  'evidence.artifacts': '证据附件',
  'evidence.open': '查看',
  'evidence.back': '返回用例列表',
  'evidence.noArtifacts': '这个用例没有可列出的附件。',
  'evidence.complete': '证据完整',
  'evidence.integrity': '完整性校验',
  'evidence.steps': '步骤',
  'evidence.status': '状态',
  'evidence.caseId': '用例 ID',
  'evidence.binary': '二进制附件，共 {bytes} 字节。',
  'evidence.truncated': '内容较大，仅显示前 {chars} 个字符。',
  'evidence.image': '图片附件',
  'evidence.verified': '已校验 {checked} 个文件',
  'error.network': '无法连接到 Host 自动化服务。',
  'error.generic': '操作未能完成。',
  'error.PERMISSION_DENIED': '没有权限执行该操作（可能连接已过期或安全策略拒绝）。',
  'error.LEASE_CONFLICT': '租约冲突：已有其他控制者持有租约或在途写。',
  'error.LEASE_EXPIRED': '租约或连接已过期，请重新取得租约。',
  'error.STALE_REF': '元素或预览引用已失效，请等待新帧。',
  'error.FRAME_STALE': '界面帧已失效，请等待重新稳定。',
  'error.ELEMENT_NOT_FOUND': '目标元素已不在当前界面中。',
  'error.INPUT_UNSUPPORTED': '当前通道不支持该输入方式。',
  'error.INVALID_ARGUMENT': '参数不合法。',
  'error.ADAPTER_UNAVAILABLE': '目标适配器当前不可用。',
  'error.STABILITY_TIMEOUT': '界面在限定时间内未稳定。',
  'error.ACTION_TIMEOUT': '动作在限定时间内未完成。',
  'error.ACTION_UNCERTAIN': '动作结果不确定，请重新观察界面；不会自动重放。',
  'error.RESOURCE_LIMIT': '资源达到上限。',
  'error.NETWORK_ERROR': '网络请求失败，正在自动重试。',
  'error.REQUEST_TIMEOUT': '请求超时，正在自动重试。',
  'a11y.targets': '目标列表',
  'a11y.preview': '目标预览',
  'a11y.elements': '预览元素列表',
  'a11y.notice': '操作通知',
  'auto.title': '多设备自动化测试台',
  'auto.subtitle': '集中发现设备、分发任务并跟踪实时进度与证据。',
  'auto.envLocal': 'LOCAL',
  'auto.envConcurrency': '并发上限 {n}',
  'auto.envCluster': '集群 · 本机',
  'auto.searchPlaceholder': '搜索设备、型号、序列号…',
  'auto.connect': '接入设备',
  'auto.connecting': '发现中…',
  'auto.settings': '环境配置',
  'auto.nav.about': '项目文档',
  'auto.docs.title': '项目介绍 · API · MCP',
  'auto.docs.sub': '了解能力边界、接入方式与责任分工；只展示公开契约，不含密钥或原始页面数据。',
  'auto.docs.introTitle': 'dsh-autotest 是什么',
  'auto.docs.intro':
    'DSH 宿主侧直驱的多通道 UI 自动化工作台与 MCP 工具集。人负责目标、授权和退出；AI 负责查找与受控执行；运行时负责租约、脱敏证据与审计。',
  'auto.docs.capabilitiesTitle': '核心能力',
  'auto.docs.cap1': '多通道：Android ADB / uiautodev / uiautomator2、Playwright Web、WebView CDP、可选 iOS。',
  'auto.docs.cap2': 'AI 友好：auto_find_element 返回紧凑候选，状态/查询默认 compact，避免整树与冗长 XPath。',
  'auto.docs.cap3': '可信执行：写动作需本人租约与稳定 cmd_id；ACTION_UNCERTAIN 永不自动重放；证据默认脱敏。',
  'auto.docs.cap4': '元素记忆：命中刷新、连续失败软隔离、显式回退可恢复；敏感值/坐标/ref/XPath 不入库。',
  'auto.docs.workflowTitle': 'AI 推荐流程',
  'auto.docs.workflow':
    'auto_targets → auto_attach → auto_state / auto_find_element → auto_lease → auto_act → auto_case / auto_evidence → 释放租约与附件',
  'auto.docs.apiTitle': '工作台 API 契约',
  'auto.docs.apiSub':
    '由 DSH Host 在认证连接上挂载，默认基路径 /api/automation/explorer。请求与响应为 JSON，失败统一 SafeError；浏览器不持有设备原始画面或越权坐标。',
  'auto.docs.apiAuth':
    '认证与连接：/connect、/disconnect、/targets；未认证请求拒绝，连接断开释放预览订阅与租约。',
  'auto.docs.apiDevice':
    '设备与操作：/preview/*、/leases、/lease/*、/act、/terminal/exec；写动作仍经 ActionService → 租约/安全策略/命令账本。',
  'auto.docs.apiData':
    '数据与治理：/cases、/case-library/*、/memory/*、/evidence/*、/tasks/*、/schedules/*、/safety-policy/*、/model-settings/*。',
  'auto.docs.mcpTitle': 'MCP 接入',
  'auto.docs.mcpSub':
    '支持 stdio 与 DSH 宿主挂载的 Streamable HTTP。独立运行命令：dsh-autotest mcp-serve --config <path>（需 features.mcp_bridge=true）。',
  'auto.docs.mcpTools':
    '工具按阶段分组：发现与诊断（targets / doctor / health）、观察（state / wait_stable / query / find_element）、受控执行（lease / act / assert / metrics）、用例与证据（case / evidence）、记忆与计划（memory / schedule）、可选本地模型（local_ai_status / summarize）。所有工具都有 title、只读/破坏性标注与输出 schema。',
  'auto.docs.mcpSkill':
    '建议加载随包发布的 skills/dsh-autotest/SKILL.md：先只读后写入、优先精简候选、不盲重放不确定动作、结束时释放租约与控制附件。',
  'auto.docs.safetyTitle': '人的责任与边界',
  'auto.docs.safety':
    '高风险操作（登录、支付、发送评论/消息、安装、共享租约）必须由用户明确授权；遇到权限弹窗、用户叫停或租约丢失立即停止。原始输入不回显，证据由安全派生件生成。',
  'auto.reconnect': '重新连接',
  'auto.retry': '重试连接',
  'auto.ready': '已连接',
  'auto.connectingState': '连接中…',
  'auto.connectionError': '连接异常',
  'auto.notice': '操作通知',
  'auto.kpi.online': '在线设备',
  'auto.kpi.running': '运行中任务',
  'auto.kpi.passRate': '今日通过率',
  'auto.kpi.avgDuration': '平均耗时',
  'auto.kpi.onlineHint': '共发现 {total} 台',
  'auto.kpi.runningHint': '{queued} 个排队中',
  'auto.kpi.passRateHint': '今日完成 {total} 次',
  'auto.kpi.avgHint': '基于今日完成用例',
  'auto.kpi.noData': '—',
  'auto.nav.main': '工作台',
  'auto.nav.resources': '资源',
  'auto.nav.devices': '设备总览',
  'auto.nav.tasks': '测试任务',
  'auto.nav.reports': '报告中心',
  'auto.nav.schedules': '定时计划',
  'auto.nav.cases': '用例库',
  'auto.nav.memories': '元素记忆',
  'auto.nav.settings': '环境配置',
  'auto.nav.aria': 'AutoTest 导航',
  'auto.status.all': '全部',
  'auto.status.idle': '空闲',
  'auto.status.running': '运行中',
  'auto.status.fault': '故障',
  'auto.status.offline': '离线',
  'auto.status.queued': '排队中',
  'auto.status.passed': '通过',
  'auto.status.failed': '失败',
  'auto.status.cancelled': '已取消',
  'auto.status.completed': '已完成',
  'auto.status.stopped': '已停止',
  'auto.status.skipped': '已跳过',
  'auto.status.not_run': '未运行',
  'auto.status.ready': '就绪',
  'auto.status.unavailable': '不可用',
  'auto.status.unauthorized': '未授权',
  'auto.devices.title': '设备总览',
  'auto.devices.sub': '勾选设备加入右侧确认区，或直接进入远程调试与投屏',
  'auto.devices.search': '筛选设备',
  'auto.devices.selectAll': '全选',
  'auto.devices.clear': '清空',
  'auto.devices.selectedCount': '已选 {selected} / {ready} 台就绪设备',
  'auto.devices.empty': '暂未发现可接入设备。请检查 ADB、uiautodev 或 Playwright 配置。',
  'auto.devices.noMatch': '没有符合筛选条件的设备',
  'auto.devices.metaOs': '系统',
  'auto.devices.metaResolution': '分辨率',
  'auto.devices.metaBattery': '电量',
  'auto.devices.unknown': '—',
  'auto.devices.autoChannel': '自动选路 · {primary}',
  'auto.devices.autoChannelHint': '已自动选择 {primary}，合并 {others}',
  'auto.devices.selectAria': '选择 {name}',
  'auto.devices.openDetail': '打开 {name} 详情',
  'auto.devices.mirror': '投屏',
  'auto.devices.remote': '远程调试',
  'auto.devices.noBattery': '电量 —',
  'auto.devices.activeLeases': '{n} 个租约',
  'auto.right.selected': '已选设备',
  'auto.right.selectedSub': '{n} 台已就绪，可一键分发',
  'auto.right.empty': '在左侧勾选设备卡片后，在这里确认并运行。',
  'auto.right.run': '运行选中',
  'auto.right.stop': '停止',
  'auto.right.clear': '清空',
  'auto.right.remove': '移除 {name}',
  'auto.right.inProgress': '正在执行',
  'auto.right.log': '实时日志',
  'auto.right.clearLog': '清空日志',
  'auto.right.logEmpty': '操作日志会实时显示在这里',
  'auto.right.queued': '排队中',
  'auto.tasks.title': '测试任务',
  'auto.tasks.sub': '真实用例队列 · 步骤进度 · 随时停止 · 可追溯报告',
  'auto.tasks.empty': '还没有测试任务',
  'auto.tasks.emptyHint': '回到设备总览勾选设备并点击「运行选中」',
  'auto.tasks.runName': '快速巡检 #{n}',
  'auto.tasks.runMeta': '{count} 台设备 · 开始于 {time}',
  'auto.tasks.totalProgress': '总进度 {pct}%',
  'auto.tasks.noMatch': '没有匹配的任务',
  'auto.tasks.loading': '正在加载任务队列…',
  'auto.tasks.refreshing': '刷新中…',
  'auto.tasks.starting': '分发中…',
  'auto.tasks.stopping': '停止中…',
  'auto.tasks.queueSummary': '执行中 {running} · 排队 {queued} · 并发上限 {limit}',
  'auto.tasks.triggerManual': '手动触发',
  'auto.tasks.triggerSchedule': '定时触发',
  'auto.tasks.resultCounts': '通过 {passed} · 失败 {failed} · 取消 {cancelled}',
  'auto.tasks.stepProgress': '步骤 {current}/{total}',
  'auto.tasks.liveHint': '任务由 Host 真实执行，进度与状态来自持久化队列；切换页面不会中断。',
  'auto.reports.title': '报告中心',
  'auto.reports.sub': '执行趋势与用例证据',
  'auto.reports.chartTitle': '近 7 天执行量 × 通过率',
  'auto.reports.chartSub': '按开始时间统计 · 不含取消的用例',
  'auto.reports.total': '执行次数',
  'auto.reports.passRate': '通过率',
  'auto.reports.avgDuration': '平均耗时',
  'auto.reports.todayRuns': '今日执行',
  'auto.reports.chartAria': '近 7 天执行量柱状图：{summary}',
  'auto.reports.chartEmpty': '近 7 天暂无执行记录',
  'auto.reports.barAria': '{date}：执行 {total} 次，通过率 {rate}%',
  'auto.reports.passed': '通过',
  'auto.reports.failed': '未通过',
  'auto.reports.cases': '最近用例',
  'auto.reports.casesLoading': '正在加载用例…',
  'auto.reports.casesEmpty': '暂无已完成的用例执行记录',
  'auto.reports.searchCases': '筛选用例',
  'auto.reports.noMatch': '没有匹配的用例',
  'auto.reports.openEvidence': '查看证据',
  'auto.reports.openHint': '点击任一条执行记录进入独立证据详情页，可沿时间线浏览截图与日志。',
  'auto.reports.timelineTab': '时间线',
  'auto.reports.overviewTab': '概览与步骤',
  'auto.reports.timelineCount': '时间线共 {count} 条',
  'auto.reports.timelineTitle': '证据时间线',
  'auto.reports.timelineFilter': '筛选时间线',
  'auto.reports.timelineAll': '全部',
  'auto.reports.timelineImages': '图片',
  'auto.reports.timelineLogs': '日志',
  'auto.reports.timelineImage': '截图',
  'auto.reports.timelineLogFile': '日志文件',
  'auto.reports.timelineStepLog': '执行日志',
  'auto.reports.timelineStepEvent': '执行步骤',
  'auto.reports.timelineShotBefore': '步骤 {step} 前截图',
  'auto.reports.timelineShotAfter': '步骤 {step} 后截图',
  'auto.reports.timelineShotFailure': '失败现场截图',
  'auto.reports.timelineScreenshot': '执行截图',
  'auto.reports.timelineStructureShot': '步骤 {step} 结构快照',
  'auto.reports.timelineStepTitle': '执行步骤 {step} · {action}',
  'auto.reports.timelineStepGroup': '步骤 {step}',
  'auto.reports.timelineStepFlow': '执行前截图 → 执行步骤 → 执行后截图',
  'auto.reports.overlayClick': '点击位置：({x}, {y})',
  'auto.reports.overlayCount': ' · ×{count}',
  'auto.reports.overlaySwipe': '滑动路径：({fromX}, {fromY}) → ({toX}, {toY})',
  'auto.reports.overlayDuration': ' · {duration} ms',
  'auto.reports.timelineRunFiles': '运行级附件',
  'auto.reports.timelineEmpty': '这次执行没有可展示的时间线记录',
  'auto.reports.timelineShown': '显示 {shown} / {total} 条',
  'auto.reports.timelineNoMatch': '当前筛选下没有记录',
  'auto.reports.timelineViewer': '内容查看器',
  'auto.reports.timelineSelectHint': '在左侧时间线选择一张截图或一条日志以查看内容。',
  'auto.reports.backToReports': '返回报告中心',
  'auto.reports.standaloneHint': '独立证据详情 · 所有内容均来自脱敏后的报告与附件',
  'auto.reports.startedAt': '开始时间',
  'auto.reports.finishedAt': '结束时间',
  'auto.reports.colSteps': '通过步骤',
  'auto.reports.evidenceTitle': '证据详情',
  'auto.reports.evidenceSummary': '摘要',
  'auto.reports.evidenceArtifacts': '证据附件',
  'auto.reports.evidenceIntegrity': '完整性校验',
  'auto.reports.evidenceVerified': '已校验 {count} 个文件',
  'auto.reports.evidenceComplete': '证据完整',
  'auto.reports.evidenceIncomplete': '证据不完整',
  'auto.reports.evidenceNoArtifacts': '这个用例没有可列出的附件',
  'auto.reports.evidenceSteps': '步骤',
  'auto.reports.evidenceStatus': '状态',
  'auto.reports.evidenceCaseId': '用例 ID',
  'auto.reports.evidenceLoading': '正在加载证据…',
  'auto.reports.evidenceError': '证据加载失败',
  'auto.reports.selectCase': '选择左侧用例查看证据报告',
  'auto.reports.artifactLoading': '正在读取附件…',
  'auto.reports.evidenceBinary': '二进制附件，共 {bytes} 字节。',
  'auto.reports.evidenceTruncated': '内容较大，仅显示前 {chars} 个字符。',
  'auto.reports.evidenceImage': '图片附件',
  'auto.reports.close': '关闭',
  'auto.reports.detailFinish': '结束原因',
  'auto.reports.detailDuration': '耗时',
  'auto.reports.detailTarget': '执行目标',
  'auto.reports.detailFailedStep': '失败步骤',
  'auto.reports.detailActionChain': '动作链',
  'auto.reports.detailNoSteps': '该报告没有步骤明细',
  'auto.reports.colStep': '步骤',
  'auto.reports.colAction': '动作',
  'auto.reports.colStatus': '状态',
  'auto.reports.colAttempts': '尝试',
  'auto.reports.colDuration': '耗时',
  'auto.reports.colError': '错误',
  'auto.schedules.title': '定时计划',
  'auto.schedules.sub': '由 Host 持久化并按时调度真实巡检任务',
  'auto.schedules.note':
    '计划配置由 Host 持久化，启用后后台调度器会在到期时对全部就绪设备创建真实任务；可随时停用，不影响已开始的任务。',
  'auto.schedules.enabled': '已启用',
  'auto.schedules.disabled': '已停用',
  'auto.schedules.next': '下次执行',
  'auto.schedules.last': '上次执行',
  'auto.schedules.never': '尚未执行',
  'auto.schedules.ruleSummary': '{frequency} {time}',
  'auto.schedules.frequency.daily': '每日',
  'auto.schedules.frequency.weekdays': '工作日',
  'auto.schedules.caseSource': '执行用例',
  'auto.schedules.presetSmoke': '快速巡检（内置真实用例）',
  'auto.schedules.missingSource': '用例已删除，请重新选择',
  'auto.schedules.running': '启动中…',
  'auto.schedules.saved': '计划「{name}」已保存',
  'auto.schedules.empty': '暂无定时计划',
  'auto.schedules.footHint': '启用计划前请先确认已授权设备与用例；计划按本机时区计算下次执行时间。',
  'auto.schedules.runNow': '立即运行',
  'auto.schedules.add': '新增计划',
  'auto.schedules.edit': '编辑',
  'auto.schedules.delete': '删除',
  'auto.schedules.confirmDelete': '确认删除',
  'auto.schedules.cancel': '取消',
  'auto.schedules.formTitleNew': '新增定时计划',
  'auto.schedules.formTitleEdit': '编辑定时计划',
  'auto.schedules.name': '计划名称',
  'auto.schedules.description': '计划说明（可选）',
  'auto.schedules.enabledLabel': '保存后立即启用',
  'auto.schedules.frequency': '执行频率',
  'auto.schedules.hour': '小时（0–23）',
  'auto.schedules.minute': '分钟（0–59）',
  'auto.schedules.save': '保存计划',
  'auto.schedules.saving': '保存中…',
  'auto.schedules.deleted': '计划「{name}」已删除',
  'auto.schedules.invalidName': '请输入计划名称（最多 200 个字符）',
  'auto.schedules.invalidTime': '小时必须为 0–23，分钟必须为 0–59 的整数',
  'auto.schedules.saveFailed': '保存计划失败：{error}',
  'auto.cases.title': '用例库',
  'auto.cases.sub': '可复用的真实用例与最近执行记录',
  'auto.cases.templates': '内置任务模板',
  'auto.cases.templateName': '快速巡检',
  'auto.cases.templateDesc':
    '在所选（或全部就绪）设备上真实执行内置巡检用例，进入任务队列并产出可查看的报告。',
  'auto.cases.templateTag': '冒烟',
  'auto.cases.tpl.web-form.name': '浏览器表单校验与提交',
  'auto.cases.tpl.web-form.desc':
    '必填校验、错误提示、输入与替换文本、复选框以及提交回显，覆盖完整 Web 表单链路。',
  'auto.cases.tpl.web-form.tag': 'Web 表单',
  'auto.cases.tpl.web-search.name': '浏览器搜索筛选与收藏',
  'auto.cases.tpl.web-search.desc':
    '搜索框过滤列表、动态数量校验、过滤后元素不可见、收藏计数与清空搜索恢复。',
  'auto.cases.tpl.web-search.tag': 'Web 交互',
  'auto.cases.tpl.web-navigation.name': '浏览器导航、链接跳转与 iframe',
  'auto.cases.tpl.web-navigation.desc':
    '链接跳转与 URL 断言、iframe 上下文切换与切回、内层与外层控件独立交互。',
  'auto.cases.tpl.web-navigation.tag': 'Web 导航',
  'auto.cases.runWebTemplate': '运行浏览器模板',
  'auto.cases.webTemplateRunning': '保存并创建任务…',
  'auto.cases.webTemplateNoTarget': '需要至少一个就绪的 Web 目标（Playwright）',
  'auto.cases.webTemplateQueued': '已保存内置 Web 模板并创建任务：{name}（{count} 个 Web 目标）',
  'auto.cases.webTemplatePlayground':
    '离线演练场：运行 dsh-autotest web-playground（默认 http://127.0.0.1:43179），即可无外网复现。',
  'auto.cases.exportAllTemplates': '导出内置模板',
  'auto.cases.recent': '最近执行用例',
  'auto.cases.recentSub': '来自真实用例运行记录，可打开证据报告',
  'auto.cases.empty': '暂无执行记录',
  'auto.cases.openReport': '查看报告',
  'auto.cases.runTemplate': '运行模板',
  'auto.cases.library': '已保存用例',
  'auto.cases.librarySub': '校验并持久化的 DSL v1 用例，可新增、编辑和删除',
  'auto.cases.new': '新增用例',
  'auto.cases.edit': '编辑',
  'auto.cases.run': '运行',
  'auto.cases.delete': '删除',
  'auto.cases.save': '保存用例',
  'auto.cases.saving': '保存中…',
  'auto.cases.cancel': '取消',
  'auto.cases.confirmDelete': '确认删除',
  'auto.cases.emptyLibrary': '用例库为空，点击“新增用例”创建 DSL v1 用例',
  'auto.cases.libraryLoading': '正在加载用例库…',
  'auto.cases.formTitleNew': '新增用例',
  'auto.cases.formTitleEdit': '编辑用例',
  'auto.cases.dslLabel': 'DSL v1 JSON',
  'auto.cases.stepCount': '{n} 步',
  'auto.cases.revision': '修订 r{n}',
  'auto.cases.target': '目标',
  'auto.cases.updatedAt': '更新于 {time}',
  'auto.cases.created': '用例「{name}」已创建',
  'auto.cases.updated': '用例「{name}」已更新',
  'auto.cases.deleted': '用例「{name}」已删除',
  'auto.cases.invalidJson': '用例 JSON 解析失败：{error}',
  'auto.cases.libraryFailed': '用例库加载失败',
  'auto.cases.saveFailed': '用例保存失败',
  'auto.cases.deleteFailed': '用例删除失败',
  'auto.memory.title': '元素记忆',
  'auto.memory.sub': '管理已记住的安全定位器；复用前仍会在当前页面重新匹配。',
  'auto.memory.target': '目标设备',
  'auto.memory.allTargets': '全部设备/终端（跨渠道查询）',
  'auto.memory.targetReadonlyHint': '跨渠道模式下新增/编辑请先选择具体目标；可继续查询、导出与删除。',
  'auto.memory.channel': '渠道筛选',
  'auto.memory.channelAll': '全部渠道',
  'auto.memory.channelAndroid': 'Android 全部通道',
  'auto.memory.channelAdb': 'Android · ADB',
  'auto.memory.channelUiautodev': 'Android · uiautodev',
  'auto.memory.channelUiautomator2': 'Android · uiautomator2',
  'auto.memory.channelIos': 'iOS 全部通道',
  'auto.memory.channelAppium': 'iOS · Appium/WDA',
  'auto.memory.channelIosUiautodev': 'iOS · uiautodev',
  'auto.memory.channelIphoneControl': 'iOS · iphone-control',
  'auto.memory.channelHarmony': 'HarmonyOS 全部通道',
  'auto.memory.channelHarmonyUiautodev': 'HarmonyOS · uiautodev',
  'auto.memory.channelWeb': 'Web 全部通道',
  'auto.memory.channelPlaywright': 'Web · Playwright',
  'auto.memory.channelWebview': 'WebView 全部通道',
  'auto.memory.channelCdp': 'WebView · CDP',
  'auto.memory.searchAll': '搜索全部渠道的键、角色、标签、页面、终端…',
  'auto.memory.scopeAll': '跨渠道查询（全部已持久化终端）',
  'auto.memory.search': '搜索键、角色、标签、页面…',
  'auto.memory.refresh': '刷新记忆',
  'auto.memory.add': '新增记忆',
  'auto.memory.empty': '该设备还没有元素记忆',
  'auto.memory.noMatch': '没有匹配的记忆',
  'auto.memory.loading': '正在加载元素记忆…',
  'auto.memory.colKey': '记忆键',
  'auto.memory.colRole': '角色',
  'auto.memory.colLabel': '标签',
  'auto.memory.colContext': '页面上下文',
  'auto.memory.colStats': '命中次数',
  'auto.memory.colMisses': '连续未命中',
  'auto.memory.quarantined': '已隔离·需重新确认',
  'auto.memory.reconfirm': '重新确认定位器',
  'auto.memory.quarantineHint':
    '连续未命中已暂时隔离，不会自动操作。请核对当前页面后重新确认定位器，或删除该记忆。',
  'auto.memory.colLastUsed': '最近使用',
  'auto.memory.colActions': '操作',
  'auto.memory.edit': '编辑',
  'auto.memory.delete': '删除',
  'auto.memory.confirmDelete': '确认删除',
  'auto.memory.cancel': '取消',
  'auto.memory.contextCurrent': '当前静止帧上下文',
  'auto.memory.contextNone': '当前没有活动静止帧，请先在远程调试加载预览，或手工填写页面上下文。',
  'auto.memory.contextLocked': '编辑时保留原始上下文与哈希。',
  'auto.memory.formTitleNew': '新增元素记忆',
  'auto.memory.formTitleEdit': '编辑元素记忆',
  'auto.memory.key': '记忆键',
  'auto.memory.keyHint': '1–96 位字母数字与 _ . : -',
  'auto.memory.role': '角色',
  'auto.memory.label': '标签（可选）',
  'auto.memory.app': '应用/包名',
  'auto.memory.page': '页面/URL',
  'auto.memory.framePath': 'frame_path（以 / 分隔）',
  'auto.memory.candidates': '定位候选',
  'auto.memory.candidateType': '类型',
  'auto.memory.candidateValue': '定位值',
  'auto.memory.candidateName': '可访问名称（role 必填）',
  'auto.memory.addCandidate': '添加候选',
  'auto.memory.removeCandidate': '移除',
  'auto.memory.save': '保存记忆',
  'auto.memory.saving': '保存中…',
  'auto.memory.saved': '已保存元素记忆「{key}」',
  'auto.memory.deleted': '已删除元素记忆「{key}」',
  'auto.memory.alreadyGone': '该记忆不存在或已被删除',
  'auto.memory.loadFailed': '元素记忆加载失败',
  'auto.memory.saveFailed': '元素记忆保存失败',
  'auto.memory.deleteFailed': '元素记忆删除失败',
  'auto.env.title': '环境配置',
  'auto.env.sub': '运行环境、连接参数、任务并发与本地模型设置',
  'auto.env.connection': '连接状态',
  'auto.env.serverTime': '服务端时间',
  'auto.env.runtime': '运行环境',
  'auto.env.local': '本地环境',
  'auto.env.concurrency': '并发上限',
  'auto.env.concurrencyHint':
    'Host 同时执行的真实任务项上限；超出后在持久化队列等待，调小上限不会中断正在执行的任务。',
  'auto.env.queueState': '当前执行中 {running} 项 · 排队 {queued} 项',
  'auto.env.cluster': '集群',
  'auto.env.clusterValue': '本机单实例',
  'auto.env.preview': '预览配置',
  'auto.env.readonlyGroup': '当前运行状态',
  'auto.env.readonlyHint': '只读展示 · 由宿主配置与环境决定，用于确认当前状态与安全边界',
  'auto.env.editableGroup': '可编辑设置',
  'auto.env.editableHint': '仅在此区域修改；保存前请确认影响范围、并发风险与退出/恢复方式',
  'auto.env.previewFps': '预览元数据刷新率',
  'auto.env.previewFull': '高清预览按需加载',
  'auto.env.previewTTL': '预览订阅 TTL',
  'auto.env.idleTimeout': '会话空闲超时',
  'auto.env.sharedWrites': '共享写租约',
  'auto.env.allowed': '允许',
  'auto.env.denied': '禁止',
  'auto.env.on': '开启',
  'auto.env.off': '关闭',
  'auto.env.about': '说明',
  'auto.env.aboutText':
    '设备操作、任务与 Agent 共用租约、安全策略、审计与脱敏链路；“运行选中 / 定时计划 / 用例库运行”都会通过真实 CaseService 执行并产出可追溯证据。',
  'auto.env.localModel': '本地模型（DSH）',
  'auto.env.localModelHint':
    '直接使用 DSH 已配置的本地模型（例如 Unsloth Studio，http://127.0.0.1:8888/v1）；密钥由 DSH 管理，不在此处保存或展示。',
  'auto.env.modelProvider': '提供方',
  'auto.env.textModel': '文本摘要模型',
  'auto.env.visionModel': '视觉/OCR 模型（可选）',
  'auto.env.visionNone': '不使用',
  'auto.env.saveModel': '保存模型设置',
  'auto.env.modelSaved': '本地模型设置已保存',
  'auto.env.modelUnavailable': '当前 DSH 没有可用的本地模型提供方',
  'auto.env.modelLoading': '正在读取 DSH 模型目录…',
  'auto.env.modelStored': '已保存的模型选择',
  'auto.env.modelAuto': '默认使用 DSH 本地模型列表首项',
  'auto.env.modelFailed': '本地模型设置加载失败',
  'auto.env.modelSaveFailed': '本地模型设置保存失败',
  'auto.env.modelVisionNote':
    'DSH 模型桥接当前用于文本摘要；无安全树时的 OCR 兜底仍使用静态 local_ai JSON 端点。',
  'auto.env.modelSaving': '保存中…',
  'auto.safety.title': '终端安全策略与系统按键',
  'auto.safety.sub':
    '按终端分别配置白名单与黑名单，可添加多项；黑名单优先。白名单为空时视为无限制；配置白名单后仅清单内条目允许（白名单内软件可直接安装/卸载）。保存后立即生效，无需重启插件。',
  'auto.safety.customized': '已自定义（保存在 Host）',
  'auto.safety.default': '当前沿用启动配置',
  'auto.safety.systemKeys': '允许系统按键与导航键',
  'auto.safety.systemKeysHint':
    '开启后，持有有效租约即可在设备详情使用 Home、返回、Enter 等按键；仍受终端白/黑名单与租约约束。',
  'auto.safety.terminal.android': 'Android / HarmonyOS 终端（应用包名）',
  'auto.safety.terminal.web': 'Web 终端（页面来源）',
  'auto.safety.terminal.ios': 'iOS 终端（Bundle ID）',
  'auto.safety.terminal.androidHint': '填写应用包名，例如 com.example.android.notepad 或鸿蒙应用包名。',
  'auto.safety.terminal.webHint': '填写来源，例如 https://example.com 或 https://*.example.com。',
  'auto.safety.terminal.iosHint': '填写 Bundle ID，例如 com.example.app。',
  'auto.safety.whitelist': '白名单',
  'auto.safety.blacklist': '黑名单（优先）',
  'auto.safety.addPlaceholder': '输入一项或多项，用逗号/空格分隔',
  'auto.safety.add': '添加',
  'auto.safety.remove': '移除 {value}',
  'auto.safety.save': '保存安全策略',
  'auto.safety.saving': '保存中…',
  'auto.safety.saved': '安全策略已保存并立即生效',
  'auto.safety.reset': '恢复配置默认',
  'auto.safety.resetDone': '已恢复启动配置默认策略',
  'auto.env.endpoints': '设备通道端点',
  'auto.env.endpointsHint':
    '配置 uiautodev、Appium 与 WDA 的地址/端口；保存后立即热更新，非回环地址必须使用 HTTPS。',
  'auto.env.uiautodevEndpoint': 'uiautodev 地址',
  'auto.env.appiumUrl': 'Appium 地址',
  'auto.env.wdaUrl': 'WDA 地址',
  'auto.env.endpointSave': '保存端点',
  'auto.env.endpointSaving': '保存中…',
  'auto.env.endpointSaved': '端点配置已保存并生效',
  'auto.env.endpointLoading': '加载端点配置…',
  'auto.env.humanize': '模拟人工',
  'auto.env.humanizeHint': '让点击与滑动更接近真实手指操作，同时保持目标时长与证据叠加',
  'auto.env.humanizeEnable': '启用模拟人工输入（humanize）',
  'auto.env.humanizeDetail':
    '开启后：元素点击在控件范围内随机落点（坐标点击保持精确），滑动使用弧度多点轨迹并校准总时长；ADB/u2 按设备实测开销选择点数与步数，Web/WebView 按目标时刻节拍发送。关闭后恢复精确坐标与直线滑动。保存后立即生效，无需重启插件。',
  'auto.env.humanizeSave': '保存模拟人工设置',
  'auto.env.humanizeSaving': '保存中…',
  'auto.env.humanizeSaved': '模拟人工设置已保存并立即生效',
  'auto.env.humanizeLoading': '正在加载模拟人工设置…',
  'auto.env.humanizeLoadFailed': '模拟人工设置加载失败',
  'auto.safety.loading': '正在读取安全策略…',
  'auto.safety.loadFailed': '安全策略加载失败',
  'auto.safety.empty': '暂无条目',
  'auto.safety.blacklistWins': '黑名单优先：同一项同时出现在白名单与黑名单时一律拒绝。',
  'auto.detail.back': '返回设备总览',
  'auto.detail.remoteTitle': '远程调试',
  'auto.detail.mirrorTitle': '实时投屏',
  'auto.detail.deviceInfo': '设备信息',
  'auto.detail.status': '状态',
  'auto.detail.channel': '接入通道',
  'auto.detail.closeMirror': '关闭投屏',
  'auto.detail.zoomIn': '放大画面',
  'auto.detail.zoomOut': '缩小画面',
  'auto.detail.rotateLeft': '向左旋转',
  'auto.detail.rotateRight': '向右旋转',
  'auto.detail.resetView': '重置视图',
  'auto.detail.zoom': '缩放 {n}%',
  'auto.detail.rotation': '{n}°',
  'auto.detail.tier': '帧层级',
  'auto.detail.liveReadonly': '只读实时帧',
  'auto.detail.waiting': '正在等待安全预览帧…',
  'auto.detail.previewError': '预览异常',
  'auto.detail.frameHint': '取得租约后可直接在预览画面上操作，坐标会自动换算到采集空间。',
  'auto.detail.actScreenHint': '点击画面执行点按，按住拖动执行滑动；无需先在元素列表中选中。',
  'auto.detail.actionPending': '正在处理上一条操作，请稍候…',
  'auto.detail.elements': '界面元素',
  'auto.detail.elementsEmpty': '当前静止帧没有可列出的元素。',
  'auto.detail.elementFilterClickable': '可点击',
  'auto.detail.elementFilterInputable': '可输入',
  'auto.detail.elementFilterHasLabel': '含标签',
  'auto.detail.elementsFilterEmpty': '没有符合筛选条件的界面元素。',
  'auto.detail.elementsTruncated': '共 {total} 个界面元素，当前展示前 {shown} 个。',
  'auto.detail.treeTruncatedCount': '共 {total} 个结构节点，当前展示前 {shown} 个。',
  'auto.detail.elementsHint':
    '选择元素后可在右侧操作面板精确点击、输入或替换文本，并在界面检查顶部复制定位信息。',
  'auto.detail.noSelection': '尚未选中元素，也可直接操作屏幕。',
  'auto.detail.control': '操作面板',
  'auto.detail.gestures': '屏幕手势',
  'auto.detail.keys': '按键',
  'auto.detail.screenSwipe': '屏幕滑动',
  'auto.detail.inspector': '界面检查',
  'auto.detail.inspectorHint': '界面元素、结构树、设备终端与设备信息集中在此，按需切换以减少干扰。',
  'auto.detail.tabElements': '界面元素',
  'auto.detail.tabTree': '结构树',
  'auto.detail.tabTerminal': '设备终端',
  'auto.detail.tabInfo': '设备信息',
  'auto.detail.alternateChannels': '备用通道',
  'auto.detail.mirrorHint': '实时投屏来自订阅图片流，支持缩放与旋转。',
  'auto.detail.mirrorReadonly': '投屏为只读视图；需要控制请进入远程调试。',
  'auto.detail.selected': '已选元素',
  'auto.detail.actMode': '操作模式',
  'auto.detail.inspectMode': '取色/检查',
  'auto.detail.inspectHint': '取色/检查模式下点击画面只读取颜色与元素层级，不会操作设备。',
  'auto.detail.webDebugControlHint':
    '点击黑色区域直接控制调试浏览器：滚轮或按住拖动上下滚动、点击按钮/链接、在输入框键入；页面标签与导航栏可切换或返回页面，全程无需租约。',
  'auto.detail.sampledColor': '取样颜色',
  'auto.detail.sampledPoint': '采集坐标',
  'auto.detail.hierarchy': '元素层级',
  'auto.detail.hierarchyEmpty': '该坐标没有匹配的元素节点',
  'auto.detail.nodeInfo': '节点信息',
  'auto.detail.visible': '可见',
  'auto.detail.invisible': '不可见',
  'auto.detail.clickable': '可点击',
  'auto.detail.inputable': '可输入',
  'auto.detail.sensitive': '敏感',
  'auto.detail.enabled': '可用',
  'auto.detail.disabled': '不可用',
  'auto.detail.tree': '结构树',
  'auto.detail.treeHint': '按父子层级展示结构树；点击节点同步高亮画面，并可复制文本、ID、XPath。',
  'auto.detail.treeHideInvisible': '隐藏不可见',
  'auto.detail.treeHideSmall': '隐藏小像素',
  'auto.detail.treeMinPx': '最小边长(px)',
  'auto.detail.treeInteractiveOnly': '仅可交互',
  'auto.detail.treeHasLabel': '仅含标签',
  'auto.detail.treeSearch': '搜索角色、标签、ID…',
  'auto.detail.treeShown': '显示 {shown} / {total} 个节点',
  'auto.detail.treeEmpty': '没有符合过滤条件的结构节点',
  'auto.detail.treeTruncated': '结构树已截断',
  'auto.detail.swipeUp': '上滑',
  'auto.detail.swipeDown': '下滑',
  'auto.detail.terminal': '设备终端',
  'auto.detail.terminalHint': '需要有效租约；命令仅通过 adb 在目标设备 shell 中执行，输出会脱敏。',
  'auto.detail.terminalPlaceholder': '输入设备 shell 命令，例如 getprop ro.product.model',
  'auto.detail.terminalRun': '执行',
  'auto.detail.terminalRunning': '执行中…',
  'auto.detail.terminalEmpty': '还没有终端输出',
  'auto.detail.terminalExit': '退出码 {code}',
  'auto.detail.terminalTimeout': '超时',
  'auto.detail.terminalTruncated': '输出已截断',
  'auto.detail.terminalNeedLease': '取得租约后可执行设备终端命令',
  'auto.detail.terminalUnsupported': '设备终端仅支持 Android 设备',
  'auto.detail.browserDebug': '远程调试（Playwright 浏览器）',
  'auto.detail.browserDebugHint':
    '直接打开本机可视 Chromium，不需要写租约；链接留空则打开 about:blank。页面来源遵循 allowed_origins（白名单为空=无限制，黑名单优先）。',
  'auto.detail.browserUrl': '自动访问链接（可选）',
  'auto.detail.browserDevice': '模拟机型（可选）',
  'auto.detail.browserNoDevice': '桌面默认',
  'auto.detail.browserWidth': '自定义宽度（可选）',
  'auto.detail.browserHeight': '自定义高度（可选）',
  'auto.detail.browserOpen': '打开调试浏览器',
  'auto.detail.browserClose': '关闭浏览器',
  'auto.detail.browserMirror': '投屏当前调试浏览器',
  'auto.detail.browserNoSession': '未打开或已关闭调试浏览器，投屏不可用',
  'auto.detail.browserDevices': '加载机型列表',
  'auto.detail.browserOpening': '打开中…',
  'auto.detail.browserBack': '后退',
  'auto.detail.browserForward': '前进',
  'auto.detail.browserReload': '刷新',
  'auto.detail.browserGo': '转到',
  'auto.detail.browserAddress': '当前页面地址',
  'auto.detail.browserPages': '页面标签',
  'auto.detail.browserPageN': '页面 {n}',
  'auto.detail.browserNavTimeout': '页面仍在加载，调试会话已保留；可稍后刷新或继续操作。',
  'auto.detail.browserNavFailed': '链接未能打开，调试会话仍可使用；请检查地址后重试。',
  'auto.detail.showRefs': '显示元素方框（ref）',
  'auto.detail.browserViewMode': '调试浏览器显示方式',
  'auto.detail.browserEmbedded': '内嵌预览（推荐）',
  'auto.detail.browserExternal': '外展窗口',
  'auto.detail.webWorkspace': 'Web 调试工作台',
  'auto.detail.webWorkspaceHint':
    '内嵌查看当前调试浏览器画面，并与元素、结构树联动排障；可随时关闭或切换外展。',
  'auto.detail.terminalFailed': '设备终端执行失败',
  'auto.devices.remoteConnect': '远程连接',
  'auto.devices.remoteConnectTitle': '连接远程设备',
  'auto.devices.remoteConnectHint': '通过本机 ADB 连接 TCP/IP 设备，例如 192.168.1.20:5555。',
  'auto.devices.remoteEndpoint': '设备地址',
  'auto.devices.remoteConnectAction': '连接',
  'auto.devices.remoteConnecting': '连接中…',
  'auto.devices.remoteClose': '关闭',
  'auto.devices.remoteConnected': '远程设备 {endpoint} 已连接',
  'auto.devices.remoteFailed': '远程连接失败：{message}',
  'auto.devices.remoteInvalid': '请输入 host:port 格式的设备地址',
  'auto.actions.sent': '{device} · {action} 已提交',
  'auto.actions.failed': '{device} · {action} 失败',
  'auto.actions.leaseAcquired': '{device} · 已取得{leaseMode}租约',
  'auto.actions.leaseRenewed': '{device} · 租约已续期',
  'auto.actions.leaseReleased': '{device} · 租约已释放',
  'auto.actions.controlReleased': '{device} · 控制附件已释放',
  'auto.logs.connected': '已连接自动化服务',
  'auto.logs.connectionFailed': '连接失败：{error}',
  'auto.logs.targetsLoaded': '已接入 {ready} 台可用设备（共发现 {total} 台）',
  'auto.logs.refreshed': '设备列表已刷新 · {ready} 台在线',
  'auto.logs.discoveryFailed': '设备发现失败：{error}',
  'auto.logs.detailOpened': '已打开 {device} 的远程调试',
  'auto.logs.mirrorOpened': '已打开 {device} 的实时投屏',
  'auto.logs.previewError': '{device} 预览异常：{error}',
  'auto.logs.runStarted': '已分发 {name} · {count} 台设备',
  'auto.logs.runSkipped': '已跳过非就绪设备：{names}',
  'auto.logs.runQueued': '{device} · 已排队',
  'auto.logs.runItemStarted': '{device} · 开始执行 {name}',
  'auto.logs.runProgress': '{device} · {name} {progress}%',
  'auto.logs.runItemDone': '{device} · {name} 完成',
  'auto.logs.runItemFailed': '{device} · {name} 执行失败：{error}',
  'auto.logs.runItemCancelled': '{device} · {name} 已取消',
  'auto.logs.runCompleted': '{name} · 全部完成',
  'auto.logs.runFailed': '{name} · 执行失败',
  'auto.logs.runCancelled': '{name} · 已取消',
  'auto.logs.runStopped': '{name} · 已请求停止，正在完成收尾与证据归档',
  'auto.logs.scheduleOn': '定时计划「{name}」已启用',
  'auto.logs.scheduleOff': '定时计划「{name}」已停用',
  'auto.logs.scheduleRun': '已从计划「{name}」分发任务',
  'auto.logs.scheduleDeleted': '已删除定时计划「{name}」',
  'auto.logs.evidenceOpened': '已打开用例报告：{name}',
  'auto.logs.evidenceFailed': '用例报告加载失败：{error}',
  'auto.logs.concurrency': '并发上限已调整为 {n}',
  'auto.logs.noTargets': '未发现可用设备，请检查接入配置',
  'auto.logs.leaseFailed': '租约操作失败：{error}',
  'auto.logs.evidenceLoaded': '证据报告已加载：{name}',
  'auto.logs.memorySaved': '已保存元素记忆「{key}」',
  'auto.logs.memoryDeleted': '已删除元素记忆「{key}」',
  'auto.logs.memoryFailed': '元素记忆操作失败：{error}',
  'auto.logs.caseSaved': '用例「{name}」已保存',
  'auto.logs.caseDeleted': '用例「{name}」已删除',
  'auto.logs.terminalDone': '终端命令完成 · 退出码 {code}',
  'auto.logs.terminalFailed': '设备终端执行失败：{error}',
  'auto.logs.remoteConnected': '已连接远程设备 {endpoint}',
  'auto.logs.remoteFailed': '远程设备 {endpoint} 连接失败',
  'auto.logs.modelSaved': '本地模型设置已保存',
  'auto.status.leased': '受控中',
  'auto.logs.leaseAutoAcquired': '{device} · 已自动取得独占租约',
  'auto.logs.leaseAutoAcquiring': '{device} · 正在自动申请租约',
  'auto.logs.leaseAutoFailed': '{device} · 自动租约失败：{error}',
  'leases.autoHint': '进入远程调试会自动申请独占租约并持续续期；主动释放后不会自动重新申请。',
  'leases.autoAcquiring': '正在自动申请独占租约…',
  'leases.autoHeld': '自动续期已开启',
  'leases.autoPaused': '已主动释放租约；需要时可手动重新申请。',
  'leases.autoConflict': '自动申请租约失败，将自动重试：{error}',
  'leases.autoRetry': '重新自动申请',
  'leases.autoAllowPackage': '允许此应用并重试',
  'leases.autoAllowPackageBusy': '正在加入白名单…',
  'leases.autoAllowPackageHint':
    '将当前前台应用加入此终端白名单，保存后立即重试自动租约；若白名单已为空（无限制）则只重试租约，不会收紧策略。',
  'leases.autoAllowPackageDone': '已将 {package} 加入白名单，正在重新申请租约',
  'leases.autoAllowPackageFailed': '添加白名单失败：{error}',
  'leases.autoAllowBlacklisted': '{package} 在黑名单中，请先在环境配置中移除后再重试。',
  'leases.autoWaiting': '正在准备自动租约…',
  'auto.detail.elementsCopyHint': '选中元素后可在界面检查顶部复制文本、ID、XPath 等定位信息。',
  'auto.detail.treeCollapse': '折叠子节点',
  'auto.detail.treeExpand': '展开子节点',
  'auto.detail.copyFields': '可复制定位信息',
  'auto.detail.copyEmpty': '该节点没有可复制的文本或定位信息。',
  'auto.copy.label': '复制',
  'auto.copy.copied': '已复制{label}',
  'auto.copy.failed': '复制失败，请手动选择文本复制',
  'auto.copy.field.role': '角色',
  'auto.copy.field.name': '名称',
  'auto.copy.field.text': '文本',
  'auto.copy.field.resource_id': 'Resource ID',
  'auto.copy.field.accessibility_id': 'Accessibility ID',
  'auto.copy.field.dom_id': 'DOM ID',
  'auto.copy.field.test_id': 'Test ID',
  'auto.copy.field.xpath': 'XPath',
  'auto.copy.field.css_path': 'CSS 路径',
  'auto.copy.field.bounds': '区域',
  'auto.copy.field.ref': 'Ref',
  'auto.density.label': '界面密度',
  'auto.language.label': '语言',
  'auto.language.dsh': '跟随 DSH',
  'auto.language.system': '跟随系统',
  'auto.language.zh': '简体中文',
  'auto.language.en': 'English',
  'auto.density.compact': '紧凑',
  'auto.density.standard': '标准',
  'auto.density.relaxed': '宽松',
  'auto.info.battery': '电池电量',
  'auto.info.batteryHint': '来自设备适配器的真实电量采样',
  'auto.info.batteryUnknown': '暂无电量采样',
  'auto.info.perf': '设备性能',
  'auto.info.perfHint': '只读取已采集的指标环、帧与动作统计，不额外触发设备采样。',
  'auto.info.window': '统计窗口',
  'auto.info.minute1': '1 分钟',
  'auto.info.minute5': '5 分钟',
  'auto.info.minute15': '15 分钟',
  'auto.info.minute30': '30 分钟',
  'auto.info.hour1': '1 小时',
  'auto.info.hour12': '12 小时',
  'auto.info.hour24': '24 小时',
  'auto.info.refresh': '刷新指标',
  'auto.info.loading': '读取性能指标…',
  'auto.info.unavailable': '当前设备或适配器未提供此类指标',
  'auto.info.cpu': '应用 CPU',
  'auto.info.memory': '应用内存',
  'auto.info.frameRate': '采集帧率',
  'auto.info.frameAge': '静止帧龄',
  'auto.info.dropped': '丢帧',
  'auto.info.captureOk': '采集成功',
  'auto.info.captureAttempts': '采集尝试',
  'auto.info.latencyP50': '动作延迟 P50',
  'auto.info.latencyP95': '动作延迟 P95',
  'auto.info.latencyP99': '动作延迟 P99',
  'auto.info.actions': '动作统计',
  'auto.info.actionsValue': '成功 {applied} · 失败 {failed} · 不确定 {uncertain}',
  'auto.info.queue': '队列与在途',
  'auto.info.queueValue': '写入 {write} · 在途 {inflight} · 等待 {pending}',
  'auto.info.subscribers': '预览订阅',
  'auto.info.samples': '{n} 个样本',
  'auto.info.basics': '基础信息',
  'auto.info.adapterMetrics': '适配器指标',
  'auto.info.avg': '均值 {value}',
  'auto.info.max': '峰值 {value}',
  'auto.info.last': '最新 {value}',
  'auto.info.notSampled': '尚未采集',
  'auto.info.unavailableList': '缺失指标：{names}',
  'auto.info.batterySamples': '{n} 个电量样本',
  'auto.info.noRuntime': '设备会话尚未开始采集',
  'auto.info.unknownMetric': '指标',
  'auto.info.refreshing': '刷新中…',
  'auto.info.exportCsv': '导出 CSV',
  'auto.info.exportJson': '导出 JSON',
  'auto.info.exported': '已导出 {filename}',
  'auto.info.exportFailed': '导出失败：{message}',
  'auto.export.html': 'HTML',
  'auto.export.csv': 'CSV',
  'auto.export.excel': 'Excel',
  'auto.export.json': 'JSON',
  'auto.export.share': '分享 HTML',
  'auto.export.single': '导出本条…',
  'auto.export.batch': '批量导出当前列表',
  'auto.export.simpleLabel': '简版报告',
  'auto.export.shareTitle': 'dsh-autotest 分享',
  'auto.export.shareFallback': '当前浏览器不支持文件分享，已下载 HTML 文件，可手动发送。',
  'auto.export.shared': '已调用系统分享：{filename}',
  'auto.info.chartTitle': '性能趋势图',
  'auto.info.chartHint': '折线只使用真实样本；超出点数预算时按时间桶聚合，不插值、不补零。',
  'auto.info.chartEmpty': '暂无真实采样，开始采集后自动绘制',
  'auto.info.chartAria': '{title}趋势图',
  'auto.info.chartSamples': '{n} 个样本',
  'auto.info.chartAggregated': '时间桶聚合',
  'auto.info.chartExpand': '放大查看',
  'auto.info.chartCollapse': '收起图表',
};

const en: LocaleDict = {
  'panel.title': 'AutoTest',
  'panel.subtitle': 'Multi-device automation test bench',
  'status.connecting': 'Connecting…',
  'status.connected': 'Connected',
  'status.error': 'Connection failed',
  'status.retry': 'Retry connection',
  'common.refresh': 'Refresh',
  'common.close': 'Close',
  'common.ms': 'ms',
  'common.seconds': 's',
  'common.none': 'None',
  'tab.control': 'Preview and control',
  'tab.evidence': 'Evidence',
  'target.title': 'Targets',
  'target.empty':
    'No targets discovered. Check adapters and the safety policy (empty whitelist = unrestricted, blacklist wins).',
  'target.select': 'Select target',
  'target.frameAge': 'Frame age',
  'target.queue': 'Queue',
  'target.dropped': 'Dropped',
  'target.leases': 'Leases',
  'target.capabilities': 'Capabilities',
  'target.noPreview': 'No thumbnail yet',
  'preview.title': 'Preview',
  'preview.mode': 'Mode',
  'preview.none': 'Select a target on the left. A thumbnail appears once a safe preview frame is available.',
  'preview.highDef': 'Load high-resolution frame',
  'preview.lowDef': 'Back to thumbnail',
  'preview.enlarge': 'View at original size',
  'preview.valid': 'Frame is valid',
  'preview.stale': 'Frame is stale',
  'preview.readonly': 'Live read-only frame',
  'preview.tier': 'Frame tier',
  'preview.tier.static': 'Static',
  'preview.tier.quasi_static': 'Quasi-static',
  'preview.tier.changing': 'Changing',
  'auto.detail.elementActionsNeedStatic':
    'Interface elements are not stable yet: tap the preview to send coordinates. Refs and element actions appear automatically once elements stay stable across frames.',
  'auto.detail.selectedElementNotStable':
    'This element just changed or is not stable across frames yet. Refs and element actions will be issued automatically once its content stays stable.',
  'auto.detail.selectedElementNoArea':
    'This element has no visible clickable area (zero width/height or entirely outside the capture). Select another element or operate directly on the preview.',
  'preview.diff': 'Visual diff',
  'preview.frame': 'Frame',
  'auto.detail.staleReason.awaiting_static': 'Waiting for a static frame',
  'auto.detail.staleReason.frame_superseded': 'A newer frame is available',
  'auto.detail.staleReason.visual_changed': 'Pixels are still changing',
  'auto.detail.staleReason.structure_changed': 'UI structure changed',
  'auto.detail.staleReason.geometry_changed': 'Screen geometry changed',
  'auto.detail.staleReason.session_idle': 'Session idle; preview paused',
  'auto.detail.staleReason.epoch_retired': 'Session epoch changed',
  'auto.detail.staleReason.session_closed': 'Session closed',
  'auto.detail.staleReason.disposed': 'Preview resources released',
  'preview.seq': 'Seq',
  'preview.epoch': 'Epoch',
  'preview.captureSize': 'Capture size',
  'preview.health': 'Health',
  'preview.elements': 'Elements',
  'preview.noElements': 'The current static frame has no elements to list.',
  'preview.waiting': 'Waiting for the first frame…',
  'preview.clickHint':
    'With a lease held, click directly on the preview; coordinates map into capture space.',
  'elements.role': 'Role',
  'elements.name': 'Name',
  'elements.text': 'Text',
  'elements.bounds': 'Bounds',
  'elements.sensitive': 'Sensitive',
  'elements.enabled': 'Enabled',
  'elements.disabled': 'Disabled',
  'leases.title': 'Control and leases',
  'leases.empty': 'There are no active leases.',
  'leases.owner': 'Owner',
  'leases.mode': 'Mode',
  'leases.ttl': 'Remaining TTL',
  'leases.me': 'This page',
  'leases.other': 'Another caller',
  'leases.acquireExclusive': 'Acquire exclusive lease',
  'leases.acquireShared': 'Acquire shared-write lease (risky)',
  'leases.renew': 'Renew 120 s',
  'leases.release': 'Release lease',
  'leases.releaseControl': 'Release control attachment',
  'leases.sharedRisk': 'Allow shared writes (explicit opt-in)',
  'leases.sharedHint':
    'Shared writes can race with the agent or another controller on the same target. Enable it only when you understand the risk.',
  'leases.needLease': 'Acquire an exclusive or shared lease for this page before acting.',
  'leases.mode.exclusive': 'Exclusive',
  'leases.mode.shared': 'Shared write',
  'leases.current': 'This page holds an active lease.',
  'actions.title': 'Controlled actions',
  'actions.inputLabel': 'Text to type',
  'actions.inputPlaceholder': 'Text to type (never written to evidence or logs)',
  'actions.input': 'Type into selected element',
  'actions.set_text': 'Replace selected element text',
  'actions.clickElement': 'Click selected element',
  'actions.clickPoint': 'Click a point on the preview',
  'actions.keys': 'Keys',
  'actions.key.enter': 'Enter',
  'actions.key.delete': 'Delete',
  'actions.key.tab': 'Tab',
  'actions.key.escape': 'Esc',
  'actions.key.volume_up': 'Volume up',
  'actions.key.volume_down': 'Volume down',
  'actions.key.home': 'Home',
  'actions.key.back': 'Back',
  'actions.needLease': 'Acquire a lease first.',
  'actions.needLiveFrame': 'The current frame is invalid or stale. Wait for it to stabilize.',
  'actions.needScreenSize':
    'Screen size is not known yet; wait for the first preview capture before swiping.',
  'actions.needElement': 'Select an element in the list first.',
  'actions.notInputable':
    'The selected element is not inputable. Pick a text field, or clear the selection to type into the focused element.',
  'actions.done.action': 'Action submitted',
  'actions.done.leaseAcquired': 'Lease granted',
  'actions.done.leaseRenewed': 'Lease renewed',
  'actions.done.leaseReleased': 'Lease released',
  'actions.done.controlReleased': 'Control attachment released',
  'evidence.title': 'Case evidence',
  'evidence.cases': 'Case runs',
  'evidence.loading': 'Loading…',
  'evidence.empty': 'No completed case runs yet.',
  'evidence.select': 'Select a case on the left to inspect its evidence.',
  'evidence.details': 'Evidence details',
  'evidence.summary': 'Summary',
  'evidence.artifacts': 'Evidence artifacts',
  'evidence.open': 'Open',
  'evidence.back': 'Back to case list',
  'evidence.noArtifacts': 'This case lists no artifacts.',
  'evidence.complete': 'Evidence complete',
  'evidence.integrity': 'Integrity',
  'evidence.steps': 'Steps',
  'evidence.status': 'Status',
  'evidence.caseId': 'Case ID',
  'evidence.binary': 'Binary artifact, {bytes} bytes.',
  'evidence.truncated': 'Large content: showing the first {chars} characters.',
  'evidence.image': 'Image artifact',
  'evidence.verified': 'Verified {checked} files',
  'error.network': 'Cannot reach the Host automation service.',
  'error.generic': 'The operation did not complete.',
  'error.PERMISSION_DENIED': 'Permission denied (connection may have expired or policy refused it).',
  'error.LEASE_CONFLICT': 'Lease conflict: another controller holds a lease or has an in-flight write.',
  'error.LEASE_EXPIRED': 'The lease or connection expired; acquire a new lease.',
  'error.STALE_REF': 'The element or preview reference is stale; wait for a new frame.',
  'error.FRAME_STALE': 'The frame is stale; wait for the screen to stabilize.',
  'error.ELEMENT_NOT_FOUND': 'The target element is no longer on screen.',
  'error.INPUT_UNSUPPORTED': 'This channel does not support that input method.',
  'error.INVALID_ARGUMENT': 'Invalid argument.',
  'error.ADAPTER_UNAVAILABLE': 'The target adapter is unavailable.',
  'error.STABILITY_TIMEOUT': 'The screen did not stabilize in time.',
  'error.ACTION_TIMEOUT': 'The action did not finish in time.',
  'error.ACTION_UNCERTAIN':
    'The action outcome is uncertain. Observe the screen; it will not be replayed automatically.',
  'error.RESOURCE_LIMIT': 'A resource limit was reached.',
  'error.NETWORK_ERROR': 'Network request failed; retrying automatically.',
  'error.REQUEST_TIMEOUT': 'Request timed out; retrying automatically.',
  'a11y.targets': 'Target list',
  'a11y.preview': 'Target preview',
  'a11y.elements': 'Preview elements',
  'a11y.notice': 'Operation notice',
  'auto.title': 'Multi-device automation test bench',
  'auto.subtitle': 'Discover devices, dispatch jobs, and track live progress and evidence.',
  'auto.envLocal': 'LOCAL',
  'auto.envConcurrency': 'Limit {n}',
  'auto.envCluster': 'Cluster · Local',
  'auto.searchPlaceholder': 'Search device, model, serial…',
  'auto.connect': 'Add devices',
  'auto.connecting': 'Discovering…',
  'auto.settings': 'Environment settings',
  'auto.nav.about': 'Docs & API',
  'auto.docs.title': 'Project · API · MCP',
  'auto.docs.sub':
    'Capabilities, integration contracts and responsibility boundaries; public contracts only, never secrets or raw page data.',
  'auto.docs.introTitle': 'What is dsh-autotest?',
  'auto.docs.intro':
    'A host-driven multi-channel UI automation workbench and MCP toolset for DSH. Humans own goals, authorization and exits; AI finds and acts under control; the runtime enforces leases, redacted evidence and audit.',
  'auto.docs.capabilitiesTitle': 'Core capabilities',
  'auto.docs.cap1':
    'Channels: Android ADB / uiautodev / uiautomator2, Playwright Web, WebView CDP and optional iOS.',
  'auto.docs.cap2':
    'AI-friendly: auto_find_element returns compact candidates; state/query default to compact, avoiding full trees and long XPath.',
  'auto.docs.cap3':
    'Trusted execution: writes need a caller-owned lease and stable cmd_id; ACTION_UNCERTAIN is never replayed; evidence is redacted by default.',
  'auto.docs.cap4':
    'Element memory: hits refresh, repeated misses soft-quarantine, explicit fallback restores; secrets/coordinates/refs/XPath are never stored.',
  'auto.docs.workflowTitle': 'Recommended AI flow',
  'auto.docs.workflow':
    'auto_targets → auto_attach → auto_state / auto_find_element → auto_lease → auto_act → auto_case / auto_evidence → release lease and attachment',
  'auto.docs.apiTitle': 'Workbench API contract',
  'auto.docs.apiSub':
    'Mounted by the DSH host on an authenticated connection, default base /api/automation/explorer. JSON in/out, unified SafeError; the browser never receives raw device pixels or unauthorized coordinates.',
  'auto.docs.apiAuth':
    'Auth & connection: /connect, /disconnect, /targets; unauthenticated requests are rejected, disconnects release preview subscriptions and leases.',
  'auto.docs.apiDevice':
    'Devices & actions: /preview/*, /leases, /lease/*, /act, /terminal/exec; writes still pass ActionService → lease / safety policy / command ledger.',
  'auto.docs.apiData':
    'Data & governance: /cases, /case-library/*, /memory/*, /evidence/*, /tasks/*, /schedules/*, /safety-policy/*, /model-settings/*.',
  'auto.docs.mcpTitle': 'MCP integration',
  'auto.docs.mcpSub':
    'Supports stdio and host-mounted Streamable HTTP. Standalone: dsh-autotest mcp-serve --config <path> (requires features.mcp_bridge=true).',
  'auto.docs.mcpTools':
    'Tools by stage: discovery & diagnostics (targets / doctor / health), observation (state / wait_stable / query / find_element), controlled execution (lease / act / assert / metrics), cases & evidence (case / evidence), memory & schedules (memory / schedule), optional local models (local_ai_status / summarize). Every tool has a title, read-only/destructive annotations and an output schema.',
  'auto.docs.mcpSkill':
    'Load the bundled skills/dsh-autotest/SKILL.md: read before write, prefer compact candidates, never blindly replay uncertain actions, and release leases/control attachments on exit.',
  'auto.docs.safetyTitle': 'Human responsibility and boundaries',
  'auto.docs.safety':
    'High-risk actions (login, payment, posting comments/messages, installs, shared leases) require explicit user authorization. Stop on permission prompts, user cancellation or lease loss. Raw input is never echoed; evidence is built from safe derivatives.',
  'auto.reconnect': 'Reconnect',
  'auto.retry': 'Retry connection',
  'auto.ready': 'Connected',
  'auto.connectingState': 'Connecting…',
  'auto.connectionError': 'Connection error',
  'auto.notice': 'Operation notice',
  'auto.kpi.online': 'Online devices',
  'auto.kpi.running': 'Running tasks',
  'auto.kpi.passRate': "Today's pass rate",
  'auto.kpi.avgDuration': 'Average duration',
  'auto.kpi.onlineHint': '{total} discovered',
  'auto.kpi.runningHint': '{queued} queued',
  'auto.kpi.passRateHint': '{total} completed today',
  'auto.kpi.avgHint': 'Completed cases today',
  'auto.kpi.noData': '—',
  'auto.nav.main': 'Workbench',
  'auto.nav.resources': 'Resources',
  'auto.nav.devices': 'Devices',
  'auto.nav.tasks': 'Test tasks',
  'auto.nav.reports': 'Reports',
  'auto.nav.schedules': 'Schedules',
  'auto.nav.cases': 'Case library',
  'auto.nav.memories': 'Element memory',
  'auto.nav.settings': 'Environment',
  'auto.nav.aria': 'AutoTest navigation',
  'auto.status.all': 'All',
  'auto.status.idle': 'Idle',
  'auto.status.running': 'Running',
  'auto.status.fault': 'Fault',
  'auto.status.offline': 'Offline',
  'auto.status.queued': 'Queued',
  'auto.status.passed': 'Passed',
  'auto.status.failed': 'Failed',
  'auto.status.cancelled': 'Cancelled',
  'auto.status.completed': 'Completed',
  'auto.status.stopped': 'Stopped',
  'auto.status.skipped': 'Skipped',
  'auto.status.not_run': 'Not run',
  'auto.status.ready': 'Ready',
  'auto.status.unavailable': 'Unavailable',
  'auto.status.unauthorized': 'Unauthorized',
  'auto.devices.title': 'Device overview',
  'auto.devices.sub':
    'Select devices for the confirmation panel, or open remote debugging and screen mirroring.',
  'auto.devices.search': 'Filter devices',
  'auto.devices.selectAll': 'Select all',
  'auto.devices.clear': 'Clear',
  'auto.devices.selectedCount': '{selected} of {ready} ready devices selected',
  'auto.devices.empty': 'No devices available. Check ADB, uiautodev, or Playwright configuration.',
  'auto.devices.noMatch': 'No devices match the filters',
  'auto.devices.metaOs': 'OS',
  'auto.devices.metaResolution': 'Resolution',
  'auto.devices.metaBattery': 'Battery',
  'auto.devices.unknown': '—',
  'auto.devices.autoChannel': 'Auto channel · {primary}',
  'auto.devices.autoChannelHint': 'Selected {primary} automatically, merged {others}',
  'auto.devices.selectAria': 'Select {name}',
  'auto.devices.openDetail': 'Open {name} details',
  'auto.devices.mirror': 'Mirror',
  'auto.devices.remote': 'Remote debug',
  'auto.devices.noBattery': 'Battery —',
  'auto.devices.activeLeases': '{n} lease(s)',
  'auto.right.selected': 'Selected devices',
  'auto.right.selectedSub': '{n} ready for dispatch',
  'auto.right.empty': 'Select device cards on the left to confirm and run here.',
  'auto.right.run': 'Run selected',
  'auto.right.stop': 'Stop',
  'auto.right.clear': 'Clear',
  'auto.right.remove': 'Remove {name}',
  'auto.right.inProgress': 'In progress',
  'auto.right.log': 'Live log',
  'auto.right.clearLog': 'Clear log',
  'auto.right.logEmpty': 'Actions and job progress will appear here',
  'auto.right.queued': 'Queued',
  'auto.tasks.title': 'Test tasks',
  'auto.tasks.sub': 'Real case queue · step progress · stop anytime · traceable reports',
  'auto.tasks.empty': 'No test tasks yet',
  'auto.tasks.emptyHint': 'Select devices on the overview and click "Run selected"',
  'auto.tasks.runName': 'Quick check #{n}',
  'auto.tasks.runMeta': '{count} devices · started {time}',
  'auto.tasks.totalProgress': 'Total {pct}%',
  'auto.tasks.noMatch': 'No matching tasks',
  'auto.tasks.loading': 'Loading task queue…',
  'auto.tasks.refreshing': 'Refreshing…',
  'auto.tasks.starting': 'Dispatching…',
  'auto.tasks.stopping': 'Stopping…',
  'auto.tasks.queueSummary': 'Running {running} · queued {queued} · limit {limit}',
  'auto.tasks.triggerManual': 'Manual',
  'auto.tasks.triggerSchedule': 'Scheduled',
  'auto.tasks.resultCounts': 'Passed {passed} · failed {failed} · cancelled {cancelled}',
  'auto.tasks.stepProgress': 'Step {current}/{total}',
  'auto.tasks.liveHint':
    'Tasks execute on the Host with real progress from the persistent queue; navigating away does not interrupt them.',
  'auto.reports.title': 'Reports',
  'auto.reports.sub': 'Execution trends and case evidence',
  'auto.reports.chartTitle': '7-day volume × pass rate',
  'auto.reports.chartSub': 'Grouped by started time · cancelled cases excluded',
  'auto.reports.total': 'Runs',
  'auto.reports.passRate': 'Pass rate',
  'auto.reports.avgDuration': 'Avg duration',
  'auto.reports.todayRuns': 'Today',
  'auto.reports.chartAria': '7-day execution bar chart: {summary}',
  'auto.reports.chartEmpty': 'No runs in the last 7 days',
  'auto.reports.barAria': '{date}: {total} runs, {rate}% pass rate',
  'auto.reports.passed': 'Passed',
  'auto.reports.failed': 'Failed',
  'auto.reports.cases': 'Recent cases',
  'auto.reports.casesLoading': 'Loading cases…',
  'auto.reports.casesEmpty': 'No completed case runs yet',
  'auto.reports.searchCases': 'Filter cases',
  'auto.reports.noMatch': 'No matching cases',
  'auto.reports.openEvidence': 'View evidence',
  'auto.reports.openHint':
    'Open any run in a standalone evidence page and follow its screenshots and logs on a timeline.',
  'auto.reports.timelineTab': 'Timeline',
  'auto.reports.overviewTab': 'Overview & steps',
  'auto.reports.timelineCount': '{count} timeline entries',
  'auto.reports.timelineTitle': 'Evidence timeline',
  'auto.reports.timelineFilter': 'Filter timeline',
  'auto.reports.timelineAll': 'All',
  'auto.reports.timelineImages': 'Images',
  'auto.reports.timelineLogs': 'Logs',
  'auto.reports.timelineImage': 'Screenshot',
  'auto.reports.timelineLogFile': 'Log file',
  'auto.reports.timelineStepLog': 'Execution log',
  'auto.reports.timelineStepEvent': 'Execution step',
  'auto.reports.timelineShotBefore': 'Step {step} before screenshot',
  'auto.reports.timelineShotAfter': 'Step {step} after screenshot',
  'auto.reports.timelineShotFailure': 'Failure screenshot',
  'auto.reports.timelineScreenshot': 'Run screenshot',
  'auto.reports.timelineStructureShot': 'Step {step} structure snapshot',
  'auto.reports.timelineStepTitle': 'Execution step {step} · {action}',
  'auto.reports.timelineStepGroup': 'Step {step}',
  'auto.reports.timelineStepFlow': 'Before screenshot → Execute step → After screenshot',
  'auto.reports.overlayClick': 'Tap position: ({x}, {y})',
  'auto.reports.overlayCount': ' · ×{count}',
  'auto.reports.overlaySwipe': 'Swipe path: ({fromX}, {fromY}) → ({toX}, {toY})',
  'auto.reports.overlayDuration': ' · {duration} ms',
  'auto.reports.timelineRunFiles': 'Run-level attachments',
  'auto.reports.timelineEmpty': 'No timeline entries for this run',
  'auto.reports.timelineShown': 'Showing {shown} / {total}',
  'auto.reports.timelineNoMatch': 'No entries match this filter',
  'auto.reports.timelineViewer': 'Content viewer',
  'auto.reports.timelineSelectHint': 'Select a screenshot or log entry in the timeline to view it.',
  'auto.reports.backToReports': 'Back to reports',
  'auto.reports.standaloneHint': 'Standalone evidence detail · redacted reports and artifacts only',
  'auto.reports.startedAt': 'Started',
  'auto.reports.finishedAt': 'Finished',
  'auto.reports.colSteps': 'Passed steps',
  'auto.reports.evidenceTitle': 'Evidence details',
  'auto.reports.evidenceSummary': 'Summary',
  'auto.reports.evidenceArtifacts': 'Artifacts',
  'auto.reports.evidenceIntegrity': 'Integrity',
  'auto.reports.evidenceVerified': 'Verified {count} files',
  'auto.reports.evidenceComplete': 'Evidence complete',
  'auto.reports.evidenceIncomplete': 'Evidence incomplete',
  'auto.reports.evidenceNoArtifacts': 'No artifacts listed for this case',
  'auto.reports.evidenceSteps': 'Steps',
  'auto.reports.evidenceStatus': 'Status',
  'auto.reports.evidenceCaseId': 'Case ID',
  'auto.reports.evidenceLoading': 'Loading evidence…',
  'auto.reports.evidenceError': 'Failed to load evidence',
  'auto.reports.selectCase': 'Select a case on the left to view evidence',
  'auto.reports.artifactLoading': 'Reading artifact…',
  'auto.reports.evidenceBinary': 'Binary artifact, {bytes} bytes.',
  'auto.reports.evidenceTruncated': 'Large content: showing the first {chars} characters.',
  'auto.reports.evidenceImage': 'Image artifact',
  'auto.reports.close': 'Close',
  'auto.reports.detailFinish': 'Finish reason',
  'auto.reports.detailDuration': 'Duration',
  'auto.reports.detailTarget': 'Target',
  'auto.reports.detailFailedStep': 'Failed step',
  'auto.reports.detailActionChain': 'Action chain',
  'auto.reports.detailNoSteps': 'No step details in this report',
  'auto.reports.colStep': 'Step',
  'auto.reports.colAction': 'Action',
  'auto.reports.colStatus': 'Status',
  'auto.reports.colAttempts': 'Attempts',
  'auto.reports.colDuration': 'Duration',
  'auto.reports.colError': 'Error',
  'auto.schedules.title': 'Schedules',
  'auto.schedules.sub': 'Persisted on the Host and dispatched as real checks on time',
  'auto.schedules.note':
    'Schedules are persisted by the Host. When enabled, the scheduler creates real runs for all ready devices at the due time; disabling never interrupts runs already started.',
  'auto.schedules.enabled': 'Enabled',
  'auto.schedules.disabled': 'Disabled',
  'auto.schedules.next': 'Next run',
  'auto.schedules.last': 'Last run',
  'auto.schedules.never': 'Never',
  'auto.schedules.ruleSummary': '{frequency} {time}',
  'auto.schedules.frequency.daily': 'Daily',
  'auto.schedules.frequency.weekdays': 'Weekdays',
  'auto.schedules.caseSource': 'Case to run',
  'auto.schedules.presetSmoke': 'Quick check (built-in real case)',
  'auto.schedules.missingSource': 'Case deleted; choose another',
  'auto.schedules.running': 'Starting…',
  'auto.schedules.saved': 'Schedule "{name}" saved',
  'auto.schedules.empty': 'No schedules',
  'auto.schedules.footHint':
    'Confirm device authorization and the selected case before enabling a schedule; next-run times use the host timezone.',
  'auto.schedules.runNow': 'Run now',
  'auto.schedules.add': 'New schedule',
  'auto.schedules.edit': 'Edit',
  'auto.schedules.delete': 'Delete',
  'auto.schedules.confirmDelete': 'Confirm delete',
  'auto.schedules.cancel': 'Cancel',
  'auto.schedules.formTitleNew': 'New schedule',
  'auto.schedules.formTitleEdit': 'Edit schedule',
  'auto.schedules.name': 'Schedule name',
  'auto.schedules.description': 'Description (optional)',
  'auto.schedules.enabledLabel': 'Enable immediately after saving',
  'auto.schedules.frequency': 'Frequency',
  'auto.schedules.hour': 'Hour (0–23)',
  'auto.schedules.minute': 'Minute (0–59)',
  'auto.schedules.save': 'Save schedule',
  'auto.schedules.saving': 'Saving…',
  'auto.schedules.deleted': 'Schedule "{name}" deleted',
  'auto.schedules.invalidName': 'Enter a schedule name (max 200 characters)',
  'auto.schedules.invalidTime': 'Hour must be 0–23 and minute must be 0–59',
  'auto.schedules.saveFailed': 'Failed to save schedule: {error}',
  'auto.cases.title': 'Case library',
  'auto.cases.sub': 'Reusable real cases and recent executions',
  'auto.cases.templates': 'Built-in templates',
  'auto.cases.templateName': 'Quick check',
  'auto.cases.templateDesc':
    'Run the built-in check as a real queued task on selected (or all ready) devices, with traceable reports.',
  'auto.cases.templateTag': 'Smoke',
  'auto.cases.tpl.web-form.name': 'Browser form validation and submit',
  'auto.cases.tpl.web-form.desc':
    'Required-field validation, error feedback, typing/replacing text, checkbox and submit echo across a full Web form flow.',
  'auto.cases.tpl.web-form.tag': 'Web form',
  'auto.cases.tpl.web-search.name': 'Browser search, filter and favorites',
  'auto.cases.tpl.web-search.desc':
    'Filter a list through the search box, verify visible counts, detached rows, favorite counters and reset behavior.',
  'auto.cases.tpl.web-search.tag': 'Web interaction',
  'auto.cases.tpl.web-navigation.name': 'Browser navigation, links and iframe',
  'auto.cases.tpl.web-navigation.desc':
    'Link navigation with URL assertions, iframe context switching and return, and independent inner/outer controls.',
  'auto.cases.tpl.web-navigation.tag': 'Web navigation',
  'auto.cases.runWebTemplate': 'Run browser template',
  'auto.cases.webTemplateRunning': 'Saving and queueing…',
  'auto.cases.webTemplateNoTarget': 'At least one ready Web target (Playwright) is required',
  'auto.cases.webTemplateQueued': 'Built-in Web template saved and queued: {name} ({count} Web targets)',
  'auto.cases.webTemplatePlayground':
    'Offline playground: run dsh-autotest web-playground (default http://127.0.0.1:43179) for a network-free rerun.',
  'auto.cases.exportAllTemplates': 'Export built-in templates',
  'auto.cases.recent': 'Recent executed cases',
  'auto.cases.recentSub': 'Real case records with evidence reports',
  'auto.cases.empty': 'No executed cases yet',
  'auto.cases.openReport': 'Open report',
  'auto.cases.runTemplate': 'Run template',
  'auto.cases.library': 'Saved cases',
  'auto.cases.librarySub': 'Validated and persisted DSL v1 cases; create, edit, or delete them',
  'auto.cases.new': 'New case',
  'auto.cases.edit': 'Edit',
  'auto.cases.run': 'Run',
  'auto.cases.delete': 'Delete',
  'auto.cases.save': 'Save case',
  'auto.cases.saving': 'Saving…',
  'auto.cases.cancel': 'Cancel',
  'auto.cases.confirmDelete': 'Confirm delete',
  'auto.cases.emptyLibrary': 'Case library is empty. Click "New case" to create a DSL v1 case.',
  'auto.cases.libraryLoading': 'Loading case library…',
  'auto.cases.formTitleNew': 'New case',
  'auto.cases.formTitleEdit': 'Edit case',
  'auto.cases.dslLabel': 'DSL v1 JSON',
  'auto.cases.stepCount': '{n} steps',
  'auto.cases.revision': 'revision r{n}',
  'auto.cases.target': 'Target',
  'auto.cases.updatedAt': 'updated {time}',
  'auto.cases.created': 'Case "{name}" created',
  'auto.cases.updated': 'Case "{name}" updated',
  'auto.cases.deleted': 'Case "{name}" deleted',
  'auto.cases.invalidJson': 'Invalid case JSON: {error}',
  'auto.cases.libraryFailed': 'Failed to load case library',
  'auto.cases.saveFailed': 'Failed to save case',
  'auto.cases.deleteFailed': 'Failed to delete case',
  'auto.memory.title': 'Element memory',
  'auto.memory.sub': 'Manage remembered safe locators; each reuse still re-matches on the current page.',
  'auto.memory.target': 'Target device',
  'auto.memory.allTargets': 'All devices / terminals (cross-channel)',
  'auto.memory.targetReadonlyHint':
    'In cross-channel mode, choose a specific target to add or edit; search, export and delete remain available.',
  'auto.memory.channel': 'Channel filter',
  'auto.memory.channelAll': 'All channels',
  'auto.memory.channelAndroid': 'Android — all transports',
  'auto.memory.channelAdb': 'Android · ADB',
  'auto.memory.channelUiautodev': 'Android · uiautodev',
  'auto.memory.channelUiautomator2': 'Android · uiautomator2',
  'auto.memory.channelIos': 'iOS — all transports',
  'auto.memory.channelAppium': 'iOS · Appium/WDA',
  'auto.memory.channelIosUiautodev': 'iOS · uiautodev',
  'auto.memory.channelIphoneControl': 'iOS · iphone-control',
  'auto.memory.channelHarmony': 'HarmonyOS — all transports',
  'auto.memory.channelHarmonyUiautodev': 'HarmonyOS · uiautodev',
  'auto.memory.channelWeb': 'Web — all transports',
  'auto.memory.channelPlaywright': 'Web · Playwright',
  'auto.memory.channelWebview': 'WebView — all transports',
  'auto.memory.channelCdp': 'WebView · CDP',
  'auto.memory.searchAll': 'Search keys, roles, labels, pages and terminals across all channels…',
  'auto.memory.scopeAll': 'Cross-channel query (all persisted terminals)',
  'auto.memory.search': 'Search key, role, label, page…',
  'auto.memory.refresh': 'Refresh memory',
  'auto.memory.add': 'Add memory',
  'auto.memory.empty': 'No element memory for this device yet',
  'auto.memory.noMatch': 'No matching memories',
  'auto.memory.loading': 'Loading element memory…',
  'auto.memory.colKey': 'Memory key',
  'auto.memory.colRole': 'Role',
  'auto.memory.colLabel': 'Label',
  'auto.memory.colContext': 'Page context',
  'auto.memory.colStats': 'Hits',
  'auto.memory.colMisses': 'Consecutive misses',
  'auto.memory.quarantined': 'Quarantined · reconfirm',
  'auto.memory.reconfirm': 'Reconfirm locator',
  'auto.memory.quarantineHint':
    'Paused after consecutive misses; it will not act automatically. Check the current page and reconfirm the locator, or delete it.',
  'auto.memory.colLastUsed': 'Last used',
  'auto.memory.colActions': 'Actions',
  'auto.memory.edit': 'Edit',
  'auto.memory.delete': 'Delete',
  'auto.memory.confirmDelete': 'Confirm delete',
  'auto.memory.cancel': 'Cancel',
  'auto.memory.contextCurrent': 'Current static-frame context',
  'auto.memory.contextNone':
    'No active static frame. Open remote debug to load a preview first, or fill in the page context manually.',
  'auto.memory.contextLocked': 'Editing keeps the original context and hash.',
  'auto.memory.formTitleNew': 'Add element memory',
  'auto.memory.formTitleEdit': 'Edit element memory',
  'auto.memory.key': 'Memory key',
  'auto.memory.keyHint': '1–96 alphanumeric characters and _ . : -',
  'auto.memory.role': 'Role',
  'auto.memory.label': 'Label (optional)',
  'auto.memory.app': 'App/package',
  'auto.memory.page': 'Page/URL',
  'auto.memory.framePath': 'frame_path (slash-separated)',
  'auto.memory.candidates': 'Locator candidates',
  'auto.memory.candidateType': 'Type',
  'auto.memory.candidateValue': 'Value',
  'auto.memory.candidateName': 'Accessible name (required for role)',
  'auto.memory.addCandidate': 'Add candidate',
  'auto.memory.removeCandidate': 'Remove',
  'auto.memory.save': 'Save memory',
  'auto.memory.saving': 'Saving…',
  'auto.memory.saved': 'Saved element memory "{key}"',
  'auto.memory.deleted': 'Deleted element memory "{key}"',
  'auto.memory.alreadyGone': 'This memory does not exist or was already deleted',
  'auto.memory.loadFailed': 'Failed to load element memory',
  'auto.memory.saveFailed': 'Failed to save element memory',
  'auto.memory.deleteFailed': 'Failed to delete element memory',
  'auto.env.title': 'Environment',
  'auto.env.sub': 'Runtime, connection parameters, task concurrency, and local model settings',
  'auto.env.connection': 'Connection',
  'auto.env.serverTime': 'Server time',
  'auto.env.runtime': 'Environment',
  'auto.env.local': 'Local',
  'auto.env.concurrency': 'Concurrency limit',
  'auto.env.concurrencyHint':
    'Maximum real task items running on the Host; extra items wait in the persistent queue. Lowering it does not interrupt running work.',
  'auto.env.queueState': 'Running {running} items · queued {queued} items',
  'auto.env.cluster': 'Cluster',
  'auto.env.clusterValue': 'Local single instance',
  'auto.env.preview': 'Preview settings',
  'auto.env.readonlyGroup': 'Current runtime status',
  'auto.env.readonlyHint':
    'Read-only · determined by host configuration and environment; confirms current state and safety boundaries',
  'auto.env.editableGroup': 'Editable settings',
  'auto.env.editableHint':
    'Changes are made only here; review scope, concurrency risk, and recovery before saving',
  'auto.env.previewFps': 'Preview metadata refresh rate',
  'auto.env.previewFull': 'Full-resolution preview on demand',
  'auto.env.previewTTL': 'Preview subscription TTL',
  'auto.env.idleTimeout': 'Session idle timeout',
  'auto.env.sharedWrites': 'Shared-write leases',
  'auto.env.allowed': 'Allowed',
  'auto.env.denied': 'Blocked',
  'auto.env.on': 'On',
  'auto.env.off': 'Off',
  'auto.env.about': 'Notes',
  'auto.env.aboutText':
    'Device actions, tasks, and the agent share leases, safety policy, audit, and redaction. Run selected, schedules, and case-library runs all execute through the real CaseService and produce traceable evidence.',
  'auto.env.localModel': 'Local model (DSH)',
  'auto.env.localModelHint':
    'Uses local models configured in DSH (for example Unsloth Studio at http://127.0.0.1:8888/v1). Credentials stay managed by DSH and are never stored or shown here.',
  'auto.env.modelProvider': 'Provider',
  'auto.env.textModel': 'Text summary model',
  'auto.env.visionModel': 'Vision/OCR model (optional)',
  'auto.env.visionNone': 'None',
  'auto.env.saveModel': 'Save model settings',
  'auto.env.modelSaved': 'Local model settings saved',
  'auto.env.modelUnavailable': 'DSH has no available local model providers',
  'auto.env.modelLoading': 'Reading the DSH model catalog…',
  'auto.env.modelStored': 'Saved model selection',
  'auto.env.modelAuto': 'Defaults to the first DSH local model',
  'auto.env.modelFailed': 'Failed to load local model settings',
  'auto.env.modelSaveFailed': 'Failed to save local model settings',
  'auto.env.modelVisionNote':
    'The DSH model bridge currently serves text summaries; OCR fallback without a safe tree still uses the static local_ai JSON endpoint.',
  'auto.env.modelSaving': 'Saving…',
  'auto.safety.title': 'Terminal safety policy & system keys',
  'auto.safety.sub':
    'Configure per-terminal whitelist and blacklist entries; blacklist wins. An empty whitelist means unrestricted (blacklist still wins); when a whitelist is configured only listed entries not covered by the blacklist are allowed (whitelisted software can be installed/uninstalled directly). Changes take effect immediately without restarting the plugin.',
  'auto.safety.customized': 'Customized (saved on Host)',
  'auto.safety.default': 'Using startup configuration',
  'auto.safety.systemKeys': 'Allow system keys and navigation keys',
  'auto.safety.systemKeysHint':
    'When enabled, a valid lease lets you use Home, Back, Enter and other keys on the device detail page under the same terminal lists and lease checks.',
  'auto.safety.terminal.android': 'Android / HarmonyOS terminal (application packages)',
  'auto.safety.terminal.web': 'Web terminal (page origins)',
  'auto.safety.terminal.ios': 'iOS terminal (bundle IDs)',
  'auto.safety.terminal.androidHint':
    'Enter package names, e.g. com.example.android.notepad or a HarmonyOS bundle name.',
  'auto.safety.terminal.webHint': 'Enter origins, e.g. https://example.com or https://*.example.com.',
  'auto.safety.terminal.iosHint': 'Enter bundle IDs, e.g. com.example.app.',
  'auto.safety.whitelist': 'Whitelist',
  'auto.safety.blacklist': 'Blacklist (wins)',
  'auto.safety.addPlaceholder': 'One or more entries separated by commas or spaces',
  'auto.safety.add': 'Add',
  'auto.safety.remove': 'Remove {value}',
  'auto.safety.save': 'Save safety policy',
  'auto.safety.saving': 'Saving…',
  'auto.safety.saved': 'Safety policy saved and applied immediately',
  'auto.safety.reset': 'Restore configuration defaults',
  'auto.safety.resetDone': 'Restored startup configuration defaults',
  'auto.env.endpoints': 'Device channel endpoints',
  'auto.env.endpointsHint':
    'Configure uiautodev, Appium and WDA URLs/ports; saved changes apply immediately. Non-loopback endpoints require HTTPS.',
  'auto.env.uiautodevEndpoint': 'uiautodev endpoint',
  'auto.env.appiumUrl': 'Appium URL',
  'auto.env.wdaUrl': 'WDA URL',
  'auto.env.endpointSave': 'Save endpoints',
  'auto.env.endpointSaving': 'Saving…',
  'auto.env.endpointSaved': 'Endpoint settings saved and applied',
  'auto.env.endpointLoading': 'Loading endpoint settings…',
  'auto.env.humanize': 'Simulate human input',
  'auto.env.humanizeHint':
    'Make clicks and swipes closer to real touch input while preserving target duration and evidence overlays',
  'auto.env.humanizeEnable': 'Enable simulated human input (humanize)',
  'auto.env.humanizeDetail':
    'When enabled: element clicks land at a random point inside the control (point clicks stay exact), swipes use a curved multi-point path calibrated to the target duration; ADB/u2 chooses points and per-segment steps from measured device cost, Web/WebView pace moves against absolute target times. When disabled, exact coordinates and straight swipes are restored. Changes apply immediately without restarting the plugin.',
  'auto.env.humanizeSave': 'Save human input settings',
  'auto.env.humanizeSaving': 'Saving…',
  'auto.env.humanizeSaved': 'Human input settings saved and applied',
  'auto.env.humanizeLoading': 'Loading human input settings…',
  'auto.env.humanizeLoadFailed': 'Failed to load human input settings',
  'auto.safety.loading': 'Loading safety policy…',
  'auto.safety.loadFailed': 'Failed to load safety policy',
  'auto.safety.empty': 'No entries',
  'auto.safety.blacklistWins': 'Blacklist wins: an entry present on both lists is always denied.',
  'auto.detail.back': 'Back to devices',
  'auto.detail.remoteTitle': 'Remote debug',
  'auto.detail.mirrorTitle': 'Live mirror',
  'auto.detail.deviceInfo': 'Device info',
  'auto.detail.status': 'Status',
  'auto.detail.channel': 'Channel',
  'auto.detail.closeMirror': 'Close mirror',
  'auto.detail.zoomIn': 'Zoom in',
  'auto.detail.zoomOut': 'Zoom out',
  'auto.detail.rotateLeft': 'Rotate left',
  'auto.detail.rotateRight': 'Rotate right',
  'auto.detail.resetView': 'Reset view',
  'auto.detail.zoom': 'Zoom {n}%',
  'auto.detail.rotation': '{n}°',
  'auto.detail.tier': 'Frame tier',
  'auto.detail.liveReadonly': 'Live read-only frame',
  'auto.detail.waiting': 'Waiting for a safe preview frame…',
  'auto.detail.previewError': 'Preview error',
  'auto.detail.frameHint':
    'With a lease, operate directly on the preview; coordinates map automatically to capture space.',
  'auto.detail.actScreenHint':
    'Click the screen to tap or press and drag to swipe; no element needs to be selected first.',
  'auto.detail.actionPending': 'Finishing the previous action, please wait…',
  'auto.detail.elements': 'UI elements',
  'auto.detail.elementsEmpty': 'No elements in the current static frame.',
  'auto.detail.elementFilterClickable': 'Clickable',
  'auto.detail.elementFilterInputable': 'Inputable',
  'auto.detail.elementFilterHasLabel': 'Labeled',
  'auto.detail.elementsFilterEmpty': 'No elements match the current filters.',
  'auto.detail.elementsTruncated': '{total} interface elements in total; showing the first {shown}.',
  'auto.detail.treeTruncatedCount': '{total} structure nodes in total; showing the first {shown}.',
  'auto.detail.elementsHint':
    'Select an element for precise clicks, input, or replacement, and copy its locators at the top of the inspect workspace.',
  'auto.detail.noSelection': 'No element selected; you can still operate the screen directly.',
  'auto.detail.control': 'Control panel',
  'auto.detail.gestures': 'Screen gestures',
  'auto.detail.keys': 'Keys',
  'auto.detail.screenSwipe': 'Screen swipe',
  'auto.detail.inspector': 'Inspect workspace',
  'auto.detail.inspectorHint':
    'Elements, structure tree, device terminal, and device info share this focused tabbed area.',
  'auto.detail.tabElements': 'UI elements',
  'auto.detail.tabTree': 'Structure tree',
  'auto.detail.tabTerminal': 'Device terminal',
  'auto.detail.tabInfo': 'Device info',
  'auto.detail.alternateChannels': 'Alternate channels',
  'auto.detail.mirrorHint': 'Live mirror uses the subscription image stream; zoom and rotate are available.',
  'auto.detail.mirrorReadonly': 'Mirror mode is read-only. Open remote debug to take control.',
  'auto.detail.selected': 'Selected element',
  'auto.detail.actMode': 'Act',
  'auto.detail.inspectMode': 'Pick color / inspect',
  'auto.detail.inspectHint':
    'In pick/inspect mode, clicking the screen only samples color and element hierarchy; it never acts on the device.',
  'auto.detail.webDebugControlHint':
    'Control the debug browser directly from the dark stage without a lease: wheel or drag to scroll, click buttons/links, type into fields, and use the navigation bar or page tabs to switch pages.',
  'auto.detail.sampledColor': 'Sampled color',
  'auto.detail.sampledPoint': 'Capture coordinate',
  'auto.detail.hierarchy': 'Element hierarchy',
  'auto.detail.hierarchyEmpty': 'No element node matches this coordinate',
  'auto.detail.nodeInfo': 'Node info',
  'auto.detail.visible': 'Visible',
  'auto.detail.invisible': 'Hidden',
  'auto.detail.clickable': 'Clickable',
  'auto.detail.inputable': 'Inputable',
  'auto.detail.sensitive': 'Sensitive',
  'auto.detail.enabled': 'Enabled',
  'auto.detail.disabled': 'Disabled',
  'auto.detail.tree': 'Structure tree',
  'auto.detail.treeHint':
    'Parent/child structure tree: click a node to highlight it on the preview and copy text, IDs, or XPath.',
  'auto.detail.treeHideInvisible': 'Hide invisible',
  'auto.detail.treeHideSmall': 'Hide tiny nodes',
  'auto.detail.treeMinPx': 'Min edge (px)',
  'auto.detail.treeInteractiveOnly': 'Interactive only',
  'auto.detail.treeHasLabel': 'Labeled only',
  'auto.detail.treeSearch': 'Search role, label, ID…',
  'auto.detail.treeShown': 'Showing {shown} / {total} nodes',
  'auto.detail.treeEmpty': 'No structure nodes match the filters',
  'auto.detail.treeTruncated': 'Structure tree truncated',
  'auto.detail.swipeUp': 'Swipe up',
  'auto.detail.swipeDown': 'Swipe down',
  'auto.detail.terminal': 'Device terminal',
  'auto.detail.terminalHint':
    'Requires an active lease. Commands run only through adb in the target device shell; output is redacted.',
  'auto.detail.terminalPlaceholder': 'Enter a device shell command, e.g. getprop ro.product.model',
  'auto.detail.terminalRun': 'Run',
  'auto.detail.terminalRunning': 'Running…',
  'auto.detail.terminalEmpty': 'No terminal output yet',
  'auto.detail.terminalExit': 'exit code {code}',
  'auto.detail.terminalTimeout': 'Timed out',
  'auto.detail.terminalTruncated': 'Output truncated',
  'auto.detail.terminalNeedLease': 'Acquire a lease to run device terminal commands',
  'auto.detail.terminalUnsupported': 'Device terminal is available for Android devices only',
  'auto.detail.browserDebug': 'Remote debugging (Playwright browser)',
  'auto.detail.browserDebugHint':
    'Opens a visible local Chromium without requiring a write lease; an empty URL opens about:blank. Page origins follow allowed_origins (empty whitelist = unrestricted, blacklist wins).',
  'auto.detail.browserUrl': 'Auto-open URL (optional)',
  'auto.detail.browserDevice': 'Emulated device (optional)',
  'auto.detail.browserNoDevice': 'Desktop default',
  'auto.detail.browserWidth': 'Custom width (optional)',
  'auto.detail.browserHeight': 'Custom height (optional)',
  'auto.detail.browserOpen': 'Open debugging browser',
  'auto.detail.browserClose': 'Close browser',
  'auto.detail.browserMirror': 'Mirror current debugging browser',
  'auto.detail.browserNoSession': 'No active debugging browser; mirroring is unavailable',
  'auto.detail.browserDevices': 'Load device list',
  'auto.detail.browserOpening': 'Opening…',
  'auto.detail.browserBack': 'Back',
  'auto.detail.browserForward': 'Forward',
  'auto.detail.browserReload': 'Reload',
  'auto.detail.browserGo': 'Go',
  'auto.detail.browserAddress': 'Current page address',
  'auto.detail.browserPages': 'Page tabs',
  'auto.detail.browserPageN': 'Page {n}',
  'auto.detail.browserNavTimeout':
    'The page is still loading; the debug session is kept. Refresh or keep working.',
  'auto.detail.browserNavFailed':
    'The link could not be opened; the debug session is still usable. Check the address and retry.',
  'auto.detail.showRefs': 'Show element boxes (ref)',
  'auto.detail.browserViewMode': 'Debug browser display mode',
  'auto.detail.browserEmbedded': 'Embedded preview (recommended)',
  'auto.detail.browserExternal': 'External window',
  'auto.detail.webWorkspace': 'Web debugging workspace',
  'auto.detail.webWorkspaceHint':
    'View the debugging browser inline alongside elements and the structure tree; close or switch to an external window anytime.',
  'auto.detail.terminalFailed': 'Device terminal command failed',
  'auto.devices.remoteConnect': 'Remote connect',
  'auto.devices.remoteConnectTitle': 'Connect remote device',
  'auto.devices.remoteConnectHint':
    'Connect a TCP/IP device through local ADB, for example 192.168.1.20:5555.',
  'auto.devices.remoteEndpoint': 'Device address',
  'auto.devices.remoteConnectAction': 'Connect',
  'auto.devices.remoteConnecting': 'Connecting…',
  'auto.devices.remoteClose': 'Close',
  'auto.devices.remoteConnected': 'Remote device {endpoint} connected',
  'auto.devices.remoteFailed': 'Remote connection failed: {message}',
  'auto.devices.remoteInvalid': 'Enter a device address in host:port format',
  'auto.actions.sent': '{device} · {action} submitted',
  'auto.actions.failed': '{device} · {action} failed',
  'auto.actions.leaseAcquired': '{device} · {leaseMode} lease acquired',
  'auto.actions.leaseRenewed': '{device} · lease renewed',
  'auto.actions.leaseReleased': '{device} · lease released',
  'auto.actions.controlReleased': '{device} · control attachment released',
  'auto.logs.connected': 'Connected to automation service',
  'auto.logs.connectionFailed': 'Connection failed: {error}',
  'auto.logs.targetsLoaded': '{ready} devices ready ({total} discovered)',
  'auto.logs.refreshed': 'Device list refreshed · {ready} online',
  'auto.logs.discoveryFailed': 'Discovery failed: {error}',
  'auto.logs.detailOpened': 'Opened remote debug for {device}',
  'auto.logs.mirrorOpened': 'Opened live mirror for {device}',
  'auto.logs.previewError': '{device} preview error: {error}',
  'auto.logs.runStarted': 'Dispatched {name} to {count} devices',
  'auto.logs.runSkipped': 'Skipped offline devices: {names}',
  'auto.logs.runQueued': '{device} · queued',
  'auto.logs.runItemStarted': '{device} · started {name}',
  'auto.logs.runProgress': '{device} · {name} {progress}%',
  'auto.logs.runItemDone': '{device} · {name} completed',
  'auto.logs.runItemFailed': '{device} · {name} failed: {error}',
  'auto.logs.runItemCancelled': '{device} · {name} cancelled',
  'auto.logs.runCompleted': '{name} · all completed',
  'auto.logs.runFailed': '{name} · failed',
  'auto.logs.runCancelled': '{name} · cancelled',
  'auto.logs.runStopped': '{name} · stop requested; finishing cleanup and evidence',
  'auto.logs.scheduleOn': 'Schedule "{name}" enabled',
  'auto.logs.scheduleOff': 'Schedule "{name}" disabled',
  'auto.logs.scheduleRun': 'Dispatched from schedule "{name}"',
  'auto.logs.scheduleDeleted': 'Deleted schedule "{name}"',
  'auto.logs.evidenceOpened': 'Opened case report: {name}',
  'auto.logs.evidenceFailed': 'Failed to load case report: {error}',
  'auto.logs.concurrency': 'Concurrency limit set to {n}',
  'auto.logs.noTargets': 'No devices available. Check adapter configuration.',
  'auto.logs.leaseFailed': 'Lease operation failed: {error}',
  'auto.logs.evidenceLoaded': 'Evidence loaded: {name}',
  'auto.logs.memorySaved': 'Saved element memory "{key}"',
  'auto.logs.memoryDeleted': 'Deleted element memory "{key}"',
  'auto.logs.memoryFailed': 'Element memory operation failed: {error}',
  'auto.logs.caseSaved': 'Case "{name}" saved',
  'auto.logs.caseDeleted': 'Case "{name}" deleted',
  'auto.logs.terminalDone': 'Terminal command finished · exit code {code}',
  'auto.logs.terminalFailed': 'Device terminal command failed: {error}',
  'auto.logs.remoteConnected': 'Remote device {endpoint} connected',
  'auto.logs.remoteFailed': 'Remote device {endpoint} connection failed',
  'auto.logs.modelSaved': 'Local model settings saved',
  'auto.status.leased': 'Controlled',
  'auto.logs.leaseAutoAcquired': '{device} · exclusive lease acquired automatically',
  'auto.logs.leaseAutoAcquiring': '{device} · requesting automatic lease',
  'auto.logs.leaseAutoFailed': '{device} · automatic lease failed: {error}',
  'leases.autoHint':
    'Opening remote debug automatically acquires an exclusive lease and keeps renewing it. Releasing it yourself pauses automatic acquisition.',
  'leases.autoAcquiring': 'Acquiring an exclusive lease automatically…',
  'leases.autoHeld': 'Automatic renewal is active',
  'leases.autoPaused': 'You released the lease; acquire it manually if needed.',
  'leases.autoConflict': 'Automatic lease acquisition failed; retrying automatically: {error}',
  'leases.autoRetry': 'Retry automatic lease',
  'leases.autoAllowPackage': 'Allow this app and retry',
  'leases.autoAllowPackageBusy': 'Adding to allowlist…',
  'leases.autoAllowPackageHint':
    'Add the current foreground app to this terminal allowlist; saving immediately retries the automatic lease. If the whitelist is empty (unrestricted), only the lease is retried without narrowing the policy.',
  'leases.autoAllowPackageDone': 'Added {package} to the allowlist; retrying the lease automatically',
  'leases.autoAllowPackageFailed': 'Failed to update the allowlist: {error}',
  'leases.autoAllowBlacklisted':
    '{package} is on the blacklist. Remove it from Environment settings before retrying.',
  'leases.autoWaiting': 'Preparing the automatic lease…',
  'auto.detail.elementsCopyHint':
    'Select an element to copy its text, IDs, XPath and other locator information at the top of the inspect workspace.',
  'auto.detail.treeCollapse': 'Collapse children',
  'auto.detail.treeExpand': 'Expand children',
  'auto.detail.copyFields': 'Copyable locator information',
  'auto.detail.copyEmpty': 'This node has no text or locator information to copy.',
  'auto.copy.label': 'Copy',
  'auto.copy.copied': 'Copied {label}',
  'auto.copy.failed': 'Copy failed; select and copy the value manually',
  'auto.copy.field.role': 'Role',
  'auto.copy.field.name': 'Name',
  'auto.copy.field.text': 'Text',
  'auto.copy.field.resource_id': 'Resource ID',
  'auto.copy.field.accessibility_id': 'Accessibility ID',
  'auto.copy.field.dom_id': 'DOM ID',
  'auto.copy.field.test_id': 'Test ID',
  'auto.copy.field.xpath': 'XPath',
  'auto.copy.field.css_path': 'CSS path',
  'auto.copy.field.bounds': 'Bounds',
  'auto.copy.field.ref': 'Ref',
  'auto.density.label': 'Interface density',
  'auto.language.label': 'Language',
  'auto.language.dsh': 'Follow DSH',
  'auto.language.system': 'Follow system',
  'auto.language.zh': '简体中文',
  'auto.language.en': 'English',
  'auto.density.compact': 'Compact',
  'auto.density.standard': 'Standard',
  'auto.density.relaxed': 'Relaxed',
  'auto.info.battery': 'Battery',
  'auto.info.batteryHint': 'Real battery samples from the device adapter',
  'auto.info.batteryUnknown': 'No battery sample yet',
  'auto.info.perf': 'Device performance',
  'auto.info.perfHint':
    'Reads existing metric rings plus frame/action statistics without triggering new device sampling.',
  'auto.info.window': 'Window',
  'auto.info.minute1': '1 minute',
  'auto.info.minute5': '5 minutes',
  'auto.info.minute15': '15 minutes',
  'auto.info.minute30': '30 minutes',
  'auto.info.hour1': '1 hour',
  'auto.info.hour12': '12 hours',
  'auto.info.hour24': '24 hours',
  'auto.info.refresh': 'Refresh metrics',
  'auto.info.loading': 'Reading performance metrics…',
  'auto.info.unavailable': 'This device or adapter does not provide these metrics',
  'auto.info.cpu': 'App CPU',
  'auto.info.memory': 'App memory',
  'auto.info.frameRate': 'Capture rate',
  'auto.info.frameAge': 'Static frame age',
  'auto.info.dropped': 'Dropped frames',
  'auto.info.captureOk': 'Successful captures',
  'auto.info.captureAttempts': 'Capture attempts',
  'auto.info.latencyP50': 'Action latency P50',
  'auto.info.latencyP95': 'Action latency P95',
  'auto.info.latencyP99': 'Action latency P99',
  'auto.info.actions': 'Action results',
  'auto.info.actionsValue': 'applied {applied} · failed {failed} · uncertain {uncertain}',
  'auto.info.queue': 'Queue and in-flight',
  'auto.info.queueValue': 'writes {write} · in-flight {inflight} · pending {pending}',
  'auto.info.subscribers': 'Preview subscribers',
  'auto.info.samples': '{n} samples',
  'auto.info.basics': 'Basic information',
  'auto.info.adapterMetrics': 'Adapter metrics',
  'auto.info.avg': 'avg {value}',
  'auto.info.max': 'max {value}',
  'auto.info.last': 'latest {value}',
  'auto.info.notSampled': 'Not sampled yet',
  'auto.info.unavailableList': 'Missing metrics: {names}',
  'auto.info.batterySamples': '{n} battery samples',
  'auto.info.noRuntime': 'The device session has not started sampling yet',
  'auto.info.unknownMetric': 'Metric',
  'auto.info.refreshing': 'Refreshing…',
  'auto.info.exportCsv': 'Export CSV',
  'auto.info.exportJson': 'Export JSON',
  'auto.info.exported': 'Exported {filename}',
  'auto.info.exportFailed': 'Export failed: {message}',
  'auto.export.html': 'HTML',
  'auto.export.csv': 'CSV',
  'auto.export.excel': 'Excel',
  'auto.export.json': 'JSON',
  'auto.export.share': 'Share HTML',
  'auto.export.single': 'Export this…',
  'auto.export.batch': 'Export visible list',
  'auto.export.simpleLabel': 'Summary report',
  'auto.export.shareTitle': 'dsh-autotest share',
  'auto.export.shareFallback':
    'File sharing is unavailable in this browser; the HTML file was downloaded for manual sharing.',
  'auto.export.shared': 'System share opened: {filename}',
  'auto.info.chartTitle': 'Performance charts',
  'auto.info.chartHint':
    'Lines use real samples only; beyond the point budget they are bucket-aggregated without interpolation or invented zeros.',
  'auto.info.chartEmpty': 'No real samples yet; the chart fills as data is collected',
  'auto.info.chartAria': '{title} trend chart',
  'auto.info.chartSamples': '{n} samples',
  'auto.info.chartAggregated': 'time-bucket aggregated',
  'auto.info.chartExpand': 'Enlarge chart',
  'auto.info.chartCollapse': 'Collapse chart',
};

interface SafeError {
  code: string;
  message: string;
  retryable?: boolean;
  hint?: string;
  details?: Record<string, unknown>;
}

/** 调试浏览器标签页；page_id 在会话内稳定，用于切换活动页与高亮当前标签。 */
interface DebugPageInfo {
  page_id: string;
  url: string;
  active: boolean;
}

/** 调试浏览器动作参数；坐标/滚动量均由黑区指针或操作面板换算后传入。 */
interface DebugActBody {
  action: 'click' | 'type' | 'press' | 'scroll' | 'swipe';
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  ref?: string;
  delta_x?: number;
  delta_y?: number;
  from_x?: number;
  from_y?: number;
  to_x?: number;
  to_y?: number;
  duration_ms?: number;
}

class ApiError extends Error {
  readonly safe: SafeError;

  constructor(safe: SafeError) {
    super(safe.message);
    this.name = 'ApiError';
    this.safe = safe;
  }
}

function toSafeError(error: unknown): SafeError {
  if (error instanceof ApiError) return error.safe;
  if (error && typeof error === 'object' && 'safe' in error) {
    const safe = (error as { safe?: SafeError }).safe;
    if (safe && typeof safe.code === 'string') return safe;
  }
  return { code: 'INTERNAL_ERROR', message: error instanceof Error ? error.message : String(error) };
}

interface ConnectConfig {
  thumbnail_fps: number;
  full_preview_on_demand: boolean;
  max_targets_grid: number;
  allow_shared_writes: boolean;
  preview_ttl_ms: number;
  idle_timeout_ms: number;
}

interface ConnectInfo {
  connection_id: string;
  config: ConnectConfig;
  server_time_ms: number;
}

type SafetyTerminal = 'android' | 'web' | 'ios';

interface SafetyTerminalPolicy {
  whitelist: string[];
  blacklist: string[];
}

interface SafetyPolicyView {
  version: 1;
  allow_system_keys: boolean;
  terminals: Record<SafetyTerminal, SafetyTerminalPolicy>;
  customized: boolean;
}

interface TargetCard {
  target_id: string;
  kind: string;
  transport: string;
  endpoint_hint?: string;
  status: string;
  display_name?: string;
  capabilities: string[];
  scope: Record<string, unknown>;
  preview: { artifact: string; captured_at_ms: number; stale: boolean } | null;
  frame_age_ms?: number | null;
  queue_depth?: number;
  dropped_frames?: number;
  active_leases?: number;
  model?: string;
  resolution?: { width: number; height: number } | null;
  battery_pct?: number | null;
  health?: 'healthy' | 'degraded' | 'unavailable';
  runtime_state?: 'active' | 'idle' | 'closed' | 'none';
  frame_tier?: 'static' | 'quasi_static' | 'changing' | null;
  alternate_transports?: string[];
}

interface AdapterMetricSummary {
  name: string;
  unit: string;
  source: string;
  samples: number;
  last: number;
  min: number;
  max: number;
  avg: number;
}

interface DevicePerformanceView {
  target_id: string;
  generated_at_ms: number;
  window_ms: number;
  effective_window_ms: number;
  window_clamped: boolean;
  battery_pct: number | null;
  adapter_metrics?: AdapterMetricSummary[];
  unavailable_metrics?: string[];
  insufficient_data?: boolean;
  frame?: Record<string, unknown> | null;
  actions?: Record<string, unknown> | null;
  queue?: Record<string, unknown>;
  session?: Record<string, unknown>;
  series?: Array<PerformanceSeries & { sample_count?: number; aggregated?: boolean }>;
  series_aggregated?: boolean;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface PreviewElement {
  ref?: string;
  /** 准静止/变化/失效帧的元素仅可只读查看与复制，绝不携带可执行 ref。 */
  read_only?: boolean;
  role?: string;
  name?: string;
  text?: string;
  resource_id?: string;
  accessibility_id?: string;
  dom_id?: string;
  test_id?: string;
  xpath?: string;
  css_path?: string;
  bounds?: Rect;
  enabled?: boolean;
  visible?: boolean;
  inputable?: boolean;
  sensitive?: boolean;
  clickable?: boolean;
}

interface PreviewTreeNode {
  /** 调试会话签发的元素 ref；容器节点没有 ref，仅展示结构。 */
  ref?: string;
  read_only?: boolean;
  role?: string;
  name?: string;
  text_masked?: string;
  resource_id?: string;
  accessibility_id?: string;
  dom_id?: string;
  test_id?: string;
  xpath?: string;
  css_path?: string;
  parent_index?: number;
  depth?: number;
  bounds_rounded?: Rect;
  enabled?: boolean;
  visible?: boolean;
  clickable?: boolean;
  inputable?: boolean;
  checked?: boolean;
  selected?: boolean;
  focused?: boolean;
  sensitive?: boolean;
}

interface PreviewTree {
  nodes?: PreviewTreeNode[];
  total_nodes?: number;
  truncated?: boolean;
  tree_hash?: string;
}

/** Stable identity of a preview element across preview refreshes. */
function samePreviewElement(a: PreviewElement, b: PreviewElement): boolean {
  // 服务端逐元素稳定 ref 是跨帧身份：位置/动画变化后仍选中同一控件，
  // 避免元素移动一下就把已选元素与动作面板重置为未选择。
  if (a.ref !== undefined && b.ref !== undefined && a.ref === b.ref) return true;
  if (a.role !== b.role || a.name !== b.name || a.text !== b.text) return false;
  const ab = a.bounds;
  const bb = b.bounds;
  if (ab === undefined || bb === undefined) return ab === bb;
  return ab.x === bb.x && ab.y === bb.y && ab.w === bb.w && ab.h === bb.h;
}

/** 宽松身份匹配：ref/稳定定位器或角色+文案一致即可跨帧延续已选元素，
 * 覆盖实时帧结构短暂不稳定导致 ref 暂缺或位置轻微抖动的场景。 */
function samePreviewElementLoose(a: PreviewElement, b: PreviewElement): boolean {
  if (a.ref !== undefined && b.ref !== undefined && a.ref === b.ref) return true;
  const aLocator = a.resource_id ?? a.test_id ?? a.accessibility_id ?? a.xpath ?? a.css_path;
  const bLocator = b.resource_id ?? b.test_id ?? b.accessibility_id ?? b.xpath ?? b.css_path;
  if (aLocator !== undefined && bLocator !== undefined && aLocator === bLocator) return true;
  if (a.role !== b.role) return false;
  const aLabel = a.name ?? a.text;
  const bLabel = b.name ?? b.text;
  return aLabel !== undefined && bLabel !== undefined && aLabel === bLabel;
}

interface PreviewView {
  target_id: string;
  session_id: string;
  epoch: string;
  seq: number;
  tree_hash?: string;
  valid: boolean;
  stale: boolean;
  stale_reason?: string;
  image: {
    uri: string;
    mime: string;
    width: number;
    height: number;
    bytes: number;
    variant: 'thumb' | 'full';
  };
  elements?: PreviewElement[];
  elements_total?: number;
  elements_truncated?: boolean;
  tree?: PreviewTree;
  health: Record<string, unknown>;
  captured_at_ms: number;
  frame_age_ms?: number;
  capture_width?: number;
  capture_height?: number;
  subscription_id?: string;
  live?: PreviewLiveInfo;
}

interface PreviewLiveInfo {
  version: number;
  tier: 'static' | 'quasi_static' | 'changing';
  seq: number;
  capture_seq: number;
  static_seq: number | null;
  tree_hash?: string;
  captured_at_ms: number;
  frame_age_ms: number;
  mime: string;
  width: number;
  height: number;
  byte_length: number;
  sha256: string;
  diff: {
    changed?: boolean;
    ratio?: number;
    structural_changed?: boolean;
    visual_changed?: boolean;
    geometry_changed?: boolean;
    full_screen?: boolean;
    regions?: Rect[];
  } | null;
  refs_executable: boolean;
}

interface PreviewEnvelope {
  subscription_id: string;
  ttl_ms: number;
  expires_at_mono_ms: number;
  version: number;
  changed: boolean;
  view: PreviewView | null;
}

interface PreviewIssue {
  state: 'pending' | 'error';
  error?: SafeError;
}

interface PreviewRefreshItem {
  subscription_id: string;
  changed: boolean;
  version: number;
  ttl_ms: number;
  expires_at_mono_ms: number;
  view: PreviewView;
}

interface LeaseEntry {
  lease_id?: string | null;
  owner_principal_id?: string | null;
  owner_label?: string;
  mine?: boolean;
  mode: 'exclusive' | 'shared';
  state: string;
  fence: number;
  remaining_ttl_ms: number;
  expires_at: number;
}

interface LeaseResponse {
  epoch: string;
  leases: LeaseEntry[];
  fence_high_water: number;
  allow_shared_writes: boolean;
}

interface CaseSummary {
  case_id: string;
  case_name_safe: string;
  status: string;
  finish_reason: string | null;
  started_at: number;
  finished_at: number | null;
  evidence_status: string;
}

interface EvidenceArtifactItem {
  path: string;
  kind?: string;
  media_type: string;
  bytes: number;
  redacted?: boolean;
  stale?: boolean;
  step?: number;
  phase?: string;
  action_overlay?: ActionOverlay;
}

interface ActionOverlayPoint {
  x: number;
  y: number;
}

interface ActionOverlay {
  schema_version: 1;
  action: 'click' | 'swipe';
  coordinate_space: 'image_px';
  image_width: number;
  image_height: number;
  click?: ActionOverlayPoint & { count?: number };
  swipe?: {
    from: ActionOverlayPoint;
    to: ActionOverlayPoint;
    duration_ms?: number;
    points?: ActionOverlayPoint[];
  };
}

interface EvidenceTimelineItem {
  id: string;
  kind: 'image' | 'log';
  at_ms: number;
  step: number | null;
  phase: 'before' | 'after' | 'failure' | null;
  title: string;
  summary: string | null;
  status: string | null;
  artifact_path: string | null;
  media_type: string | null;
  bytes: number | null;
  action_overlay?: ActionOverlay;
}

interface EvidenceView {
  case_id: string;
  status: string;
  complete: boolean;
  started_at_ms?: number;
  finished_at_ms?: number;
  name?: string;
  case_hash?: string;
  summary?: {
    total_steps?: number;
    passed_steps?: number;
    failed_steps?: number;
    not_run_steps?: number;
    failed_step?: number | null;
    text?: string;
  };
  integrity?: { verified?: boolean; checked?: number };
  steps?: Array<{
    index: number;
    id: string | null;
    action: string;
    status: string;
    attempts: number;
    duration_ms: number;
    cmd_id: string | null;
    error_code: string | null;
    error?: SafeError | null;
    frame_seq_before?: number | null;
    frame_seq_after?: number | null;
    input_summary?: { text_length: number; redacted: true };
    artifacts?: string[];
    assertions?: Array<Record<string, unknown>>;
    metrics?: unknown;
    post_wait?: Record<string, unknown>;
    memory?: Record<string, unknown>;
    action_overlay?: ActionOverlay;
  }>;
  finish_reason?: string;
  duration_ms?: number;
  target?: { target_id: string; kind: string; transport: string };
  failed_step?: number | null;
  action_chain?: Array<{
    step: number;
    cmd_id?: string;
    action: string;
    outcome: string;
    error_code?: string;
    at: number;
  }>;
  action_chain_truncated?: boolean;
  artifacts?: {
    items: EvidenceArtifactItem[];
    total: number;
    returned: number;
    truncated: boolean;
  };
  timeline?: EvidenceTimelineItem[];
  timeline_total?: number;
  memory_summary?: Record<string, unknown>;
  artifact?: {
    path: string;
    media_type: string;
    bytes: number;
    sha256: string;
    data_base64: string;
  };
}

interface MemoryCandidateView {
  locator: { type: string; value: string; name?: string };
  role: string;
}

interface MemoryContextView {
  terminal: string;
  kind: string;
  transport?: string;
  app: string | null;
  page: string | null;
  frame_path: string[];
}

interface MemoryItemView {
  memory_key: string;
  context_hash: string;
  context: MemoryContextView;
  role: string;
  label: string | null;
  candidates: MemoryCandidateView[];
  created_at: number;
  last_used_at: number;
  hits: number;
  misses?: number;
  quarantined?: boolean;
  last_failure_at?: number | null;
  last_failure_reason?: string | null;
}

interface MemoryListResponse {
  scope?: 'all' | 'target';
  target: { target_id: string; kind: string; transport: string; display_name?: string } | null;
  terminal: string | null;
  current_context: (MemoryContextView & { hash: string }) | null;
  items: MemoryItemView[];
  total: number;
  returned: number;
  truncated: boolean;
  facets?: Array<{ kind: string; transport: string | null; terminal: string; count: number }>;
}

interface MemoryEditorState {
  originalKey: string | null;
  originalContextHash: string | null;
  memoryKey: string;
  role: string;
  label: string;
  app: string;
  page: string;
  framePath: string;
  candidates: Array<{ type: string; value: string; name: string }>;
  contextLocked: boolean;
  contextSummary: string;
}

interface ScheduleEditorState {
  scheduleId: string | null;
  expectedRevision: number | null;
  name: string;
  description: string;
  enabled: boolean;
  frequency: ScheduleRuleView['frequency'];
  hour: string;
  minute: string;
  sourceValue: string;
}

interface CaseDefinitionSummary {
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

interface CaseDefinitionDetail extends CaseDefinitionSummary {
  dsl: Record<string, unknown>;
}

interface CaseDefinitionListResponse {
  items: CaseDefinitionSummary[];
  total: number;
  returned: number;
  truncated: boolean;
}

interface CaseEditorState {
  definitionId: string | null;
  expectedRevision: number | null;
  name: string;
  jsonText: string;
}

interface TerminalResult {
  target_id: string;
  exit_code: number | null;
  timed_out: boolean;
  stdout: string;
  stderr: string;
  stdout_bytes: number;
  stderr_bytes: number;
  truncated: boolean;
  redaction_masks: number;
  duration_ms: number;
}

interface TerminalEntry {
  id: number;
  command: string;
  at: number;
  result?: TerminalResult;
  error?: SafeError;
}

interface RemoteConnectResult {
  connected: boolean;
  endpoint: string;
  message: string;
  already_connected: boolean;
  duration_ms: number;
}

interface DshLocalModelOption {
  id: string;
  name: string;
  vision: boolean;
}

interface DshLocalProviderOption {
  id: string;
  name: string;
  endpoint_label: string | null;
  models: DshLocalModelOption[];
}

interface LocalModelBindingView {
  provider: string;
  model: string;
  vision_model: string | null;
}

interface LocalModelSettingsView {
  feature_enabled: boolean;
  available: boolean;
  source: 'dsh_llm';
  providers: DshLocalProviderOption[];
  selected: LocalModelBindingView | null;
  stored: boolean;
  vision_supported_via_dsh: boolean;
}
interface EndpointSettingsView {
  uiautodev_endpoint: string;
  appium_url: string;
  wda_url: string;
  revision: number;
}
interface HumanizeSettingsView {
  humanize: boolean;
  revision: number;
}

class ExplorerApi {
  private connectionId: string | null = null;

  get id(): string | null {
    return this.connectionId;
  }

  set id(value: string | null) {
    this.connectionId = value;
  }

  async call<T>(
    path: string,
    body: Record<string, unknown>,
    opts: { auth?: boolean; timeout_ms?: number } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (opts.auth !== false && this.connectionId !== null) {
      headers['x-automation-connection'] = this.connectionId;
    }
    let response: Response;
    const controller = opts.timeout_ms !== undefined ? new AbortController() : null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // AbortController 同时用于主动取消与超时；单独记录超时原因，
    // 才能把“请求超时”与“网络不可达”区分成不同的可恢复错误。
    let timedOut = false;
    if (controller !== null) {
      timer = setTimeout(
        () => {
          timedOut = true;
          controller.abort();
        },
        Math.max(1, opts.timeout_ms ?? 1),
      );
    }
    try {
      response = await fetch(`${BASE}${path}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify(body),
        ...(controller !== null ? { signal: controller.signal } : {}),
      });
    } catch {
      if (timer !== null) clearTimeout(timer);
      if (timedOut) {
        throw new ApiError({
          code: 'REQUEST_TIMEOUT',
          message: 'request timed out',
          retryable: true,
          details: { timeout_ms: opts.timeout_ms ?? 0 },
        });
      }
      throw new ApiError({ code: 'NETWORK_ERROR', message: 'network request failed', retryable: true });
    }
    let envelope: unknown;
    try {
      envelope = await response.json();
    } catch {
      if (timedOut) {
        throw new ApiError({
          code: 'REQUEST_TIMEOUT',
          message: 'request timed out',
          retryable: true,
          details: { timeout_ms: opts.timeout_ms ?? 0 },
        });
      }
      throw new ApiError({ code: 'NETWORK_ERROR', message: 'invalid response from host', retryable: true });
    } finally {
      // Keep the abort timer alive through body consumption: fetch resolves on
      // headers, but a stalled JSON body would otherwise hang the preview tick.
      if (timer !== null) clearTimeout(timer);
    }
    const record = envelope as { ok?: unknown; data?: unknown; error?: SafeError } | null;
    if (!record || record.ok !== true) {
      const safe =
        record && record.ok === false && record.error
          ? record.error
          : ({ code: 'INTERNAL_ERROR', message: `HTTP ${response.status}` } as SafeError);
      throw new ApiError(safe);
    }
    return record.data as T;
  }

  async connect(): Promise<ConnectInfo> {
    const result = await this.call<ConnectInfo>('/connect', {}, { auth: false, timeout_ms: 5_000 });
    this.connectionId = result.connection_id;
    return result;
  }

  async disconnect(): Promise<void> {
    const id = this.connectionId;
    if (id === null) return;
    this.connectionId = null;
    try {
      await fetch(`${BASE}/disconnect`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ connection_id: id }),
        keepalive: true,
      });
    } catch {
      // The Host also expires idle connections; a failed beacon is best effort.
    }
  }

  beaconDisconnect(): void {
    const id = this.connectionId;
    if (id === null) return;
    this.connectionId = null;
    try {
      const blob = new Blob([JSON.stringify({ connection_id: id })], { type: 'application/json' });
      navigator.sendBeacon(`${BASE}/disconnect`, blob);
    } catch {
      // Navigating away is inherently best effort; idle sweeping cleans up.
    }
  }

  targets(
    body: Record<string, unknown>,
  ): Promise<{ items: TargetCard[]; total: number; next_cursor?: string }> {
    // 目标发现可能串行探测 ADB/uiautodev/Playwright 并达到 Host 的 10s 总预算；
    // 客户端预算必须更大，否则会提前中止仍在正常工作的发现请求并误报重连。
    return this.call('/targets', body, { timeout_ms: TARGETS_REQUEST_TIMEOUT_MS });
  }

  subscribe(target_id: string, mode: 'thumb' | 'full', wait_ms = 1200): Promise<PreviewEnvelope> {
    return this.call(
      '/preview/subscribe',
      // include_tree 让结构树/元素层级检查使用真实安全树；元素列表仍由
      // Host 的优先级策略独立投影，不因树过滤而丢失可交互控件。
      { target_id, mode, wait_ms, include_tree: true },
      {
        timeout_ms: Math.max(3_000, wait_ms + 3_000),
      },
    );
  }

  refresh(subscription_ids: string[]): Promise<{
    items: PreviewRefreshItem[];
    errors: Array<{ subscription_id: string; error: SafeError }>;
  }> {
    // compact 轮询让 Host 对未变化的订阅省略 elements/tree 大数组；变化项仍
    // 返回完整 view，客户端据此更新图片并重渲染。
    return this.call('/preview/refresh', { subscription_ids, compact: true }, { timeout_ms: 5_000 });
  }

  renew(subscription_id: string): Promise<{ ttl_ms: number; expires_at_mono_ms: number }> {
    return this.call('/preview/renew', { subscription_id }, { timeout_ms: 5_000 });
  }

  async unsubscribe(subscription_id: string): Promise<void> {
    try {
      // Unsubscribe is idempotent and TTL-backed; bound it so a stalled Host
      // cannot leave the fire-and-forget release request pending indefinitely.
      await this.call('/preview/unsubscribe', { subscription_id }, { timeout_ms: 5_000 });
    } catch {
      // Expired subscriptions are already released by their TTL.
    }
  }

  leases(target_id: string): Promise<LeaseResponse> {
    return this.call('/leases', { target_id }, { timeout_ms: 5_000 });
  }

  devicePerformance(target_id: string, window_ms: number): Promise<DevicePerformanceView> {
    return this.call('/device/performance', { target_id, window_ms }, { timeout_ms: 10_000 });
  }

  acquireLease(
    target_id: string,
    mode: 'exclusive' | 'shared',
    ttl_ms: number,
  ): Promise<LeaseEntry & { lease_id: string }> {
    return this.call('/lease/acquire', { target_id, mode, ttl_ms });
  }

  renewLease(lease_id: string, ttl_ms: number): Promise<LeaseEntry> {
    return this.call('/lease/renew', { lease_id, ttl_ms });
  }

  releaseLease(lease_id: string): Promise<{ released: boolean; state: string }> {
    return this.call('/lease/release', { lease_id });
  }

  releaseControl(target_id: string): Promise<{ detached: boolean }> {
    return this.call('/control/release', { target_id });
  }

  act(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.call('/act', body);
  }

  cases(body: { limit?: number; cursor?: string }): Promise<{ items: CaseSummary[]; next_cursor?: string }> {
    // 只读列表请求加超时，Host 挂起时证据页显示错误而不是永久 loading。
    return this.call('/cases', body, { timeout_ms: 15_000 });
  }

  evidence(body: { case_id: string; artifact_path?: string }): Promise<EvidenceView> {
    // 仅加载报告元数据与时间线；附件内容按单条点击后再经独立接口读取，避免首屏传输多张图片。
    return this.call('/evidence', body, { timeout_ms: 30_000 });
  }

  evidenceArtifact(body: { case_id: string; path: string }): Promise<{ artifact: EvidenceView['artifact'] }> {
    // 独立附件请求一次只返回一个文件，30s 覆盖大图/长日志的读取与 base64 编码。
    return this.call('/evidence/artifact', body, { timeout_ms: 30_000 });
  }

  listTasks(body: { limit?: number; cursor?: string } = {}): Promise<TaskListResponse> {
    return this.call('/tasks/list', body, { timeout_ms: 15_000 });
  }

  getTask(run_id: string): Promise<TaskRunView> {
    return this.call('/tasks/get', { run_id }, { timeout_ms: 15_000 });
  }

  runTask(body: {
    target_ids: string[];
    preset?: 'smoke';
    definition_id?: string;
    name?: string;
  }): Promise<TaskRunView> {
    return this.call('/tasks/run', body, { timeout_ms: 20_000 });
  }

  cancelTask(run_id: string): Promise<TaskRunView> {
    return this.call('/tasks/cancel', { run_id }, { timeout_ms: 15_000 });
  }

  getTaskConfig(): Promise<TaskConfigView> {
    return this.call('/tasks/config', {}, { timeout_ms: 15_000 });
  }

  saveTaskConfig(concurrency: number): Promise<TaskConfigView> {
    return this.call('/tasks/config/save', { concurrency }, { timeout_ms: 15_000 });
  }

  listSchedules(): Promise<{ items: ScheduleView[]; now_ms: number }> {
    return this.call('/schedules/list', {}, { timeout_ms: 15_000 });
  }

  saveSchedule(body: {
    schedule_id?: string;
    name?: string;
    description?: string;
    enabled?: boolean;
    rule?: ScheduleRuleView;
    source?: TaskSource;
  }): Promise<ScheduleView> {
    return this.call('/schedules/save', body, { timeout_ms: 15_000 });
  }

  deleteSchedule(body: {
    schedule_id: string;
    expected_revision?: number;
  }): Promise<{ schedule_id: string; removed: boolean }> {
    return this.call('/schedules/delete', body, { timeout_ms: 15_000 });
  }

  runSchedule(schedule_id: string): Promise<{ schedule: ScheduleView; run: TaskRunView }> {
    return this.call('/schedules/run', { schedule_id }, { timeout_ms: 20_000 });
  }

  listMemory(body: {
    target_id?: string;
    query?: string;
    limit?: number;
    offset?: number;
    frame_path?: string[];
    kind?: string;
    transport?: string;
    terminal?: string;
  }): Promise<MemoryListResponse> {
    return this.call('/memory/list', body, { timeout_ms: 15_000 });
  }

  saveMemory(body: Record<string, unknown>): Promise<{ item: MemoryItemView; created: boolean }> {
    return this.call('/memory/save', body, { timeout_ms: 15_000 });
  }

  deleteMemory(body: {
    target_id?: string;
    memory_key: string;
    context_hash: string;
  }): Promise<{ removed: boolean }> {
    return this.call('/memory/delete', body, { timeout_ms: 15_000 });
  }

  listCaseDefinitions(body: { limit?: number; query?: string }): Promise<CaseDefinitionListResponse> {
    return this.call('/case-library/list', body, { timeout_ms: 15_000 });
  }

  getCaseDefinition(definition_id: string): Promise<CaseDefinitionDetail> {
    return this.call('/case-library/get', { definition_id }, { timeout_ms: 15_000 });
  }

  saveCaseDefinition(body: {
    definition_id?: string;
    expected_revision?: number;
    dsl: Record<string, unknown>;
  }): Promise<{ item: CaseDefinitionDetail; created: boolean }> {
    return this.call('/case-library/save', body, { timeout_ms: 15_000 });
  }

  deleteCaseDefinition(body: {
    definition_id: string;
    expected_revision?: number;
  }): Promise<{ removed: boolean }> {
    return this.call('/case-library/delete', body, { timeout_ms: 15_000 });
  }

  terminalExec(body: {
    target_id: string;
    lease_id: string;
    command: string;
    timeout_ms?: number;
  }): Promise<TerminalResult> {
    return this.call('/terminal/exec', body, { timeout_ms: 35_000 });
  }

  connectRemoteDevice(body: { endpoint: string }): Promise<RemoteConnectResult> {
    return this.call('/device/connect', body, { timeout_ms: 20_000 });
  }

  getBrowserDebugDevices(): Promise<{
    devices: Array<{ name: string; viewport: { width: number; height: number }; isMobile: boolean }>;
  }> {
    return this.call('/browser/debug/devices', {}, { timeout_ms: 15_000 });
  }
  openBrowserDebug(body: {
    url?: string;
    device?: string;
    browser?: string;
    viewport_width?: number;
    viewport_height?: number;
  }): Promise<{
    session_id: string;
    url: string;
    device: string | null;
    browser: string;
    viewport: { width: number; height: number };
    navigation_status?: 'completed' | 'timeout' | 'failed' | 'not_requested';
    page_id?: string;
    pages?: DebugPageInfo[];
  }> {
    return this.call('/browser/debug/open', body, { timeout_ms: 30_000 });
  }
  closeBrowserDebug(body: { session_id: string }): Promise<{ closed: boolean }> {
    return this.call('/browser/debug/close', body, { timeout_ms: 10_000 });
  }
  screenshotBrowserDebug(body: { session_id: string }): Promise<{
    session_id: string;
    media_type: string;
    data_base64: string;
    url: string;
    page_id?: string;
    pages?: DebugPageInfo[];
  }> {
    return this.call('/browser/debug/screenshot', body, { timeout_ms: 10_000 });
  }
  inspectBrowserDebug(body: { session_id: string }): Promise<{
    session_id: string;
    elements: InspectorElementLike[];
    nodes: InspectorNodeLike[];
    url: string;
    title: string;
    viewport: { width: number; height: number };
    total_elements: number;
    total_nodes: number;
    truncated: boolean;
    page_id?: string;
    pages?: DebugPageInfo[];
  }> {
    return this.call('/browser/debug/inspect', body, { timeout_ms: 10_000 });
  }
  actBrowserDebug(body: {
    session_id: string;
    action: 'click' | 'type' | 'press' | 'scroll' | 'swipe';
    x?: number;
    y?: number;
    text?: string;
    key?: string;
    ref?: string;
    delta_x?: number;
    delta_y?: number;
    from_x?: number;
    from_y?: number;
    to_x?: number;
    to_y?: number;
    duration_ms?: number;
  }): Promise<{ applied: boolean; page_id?: string; url?: string; pages?: DebugPageInfo[] }> {
    return this.call('/browser/debug/act', body, { timeout_ms: 10_000 });
  }
  navigateBrowserDebug(body: {
    session_id: string;
    op: 'goto' | 'back' | 'forward' | 'reload' | 'switch_page';
    url?: string;
    page_id?: string;
  }): Promise<{
    applied: boolean;
    op: string;
    navigation_status?: 'completed' | 'timeout' | 'failed';
    page_id: string;
    url: string;
    pages: DebugPageInfo[];
  }> {
    // goto 最多等待 15s 导航提交，客户端预算留出传输与渲染余量。
    return this.call('/browser/debug/navigate', body, { timeout_ms: 25_000 });
  }

  getModelSettings(): Promise<LocalModelSettingsView> {
    return this.call('/settings/model', {}, { timeout_ms: 15_000 });
  }

  saveModelSettings(body: {
    provider: string;
    model: string;
    vision_model?: string | null;
  }): Promise<LocalModelSettingsView> {
    return this.call('/settings/model/save', body, { timeout_ms: 15_000 });
  }

  getSafetyPolicy(): Promise<SafetyPolicyView> {
    return this.call('/settings/safety', {}, { timeout_ms: 15_000 });
  }

  saveSafetyPolicy(body: {
    allow_system_keys: boolean;
    terminals: Record<SafetyTerminal, SafetyTerminalPolicy>;
  }): Promise<SafetyPolicyView> {
    return this.call('/settings/safety/save', body, { timeout_ms: 15_000 });
  }

  resetSafetyPolicy(): Promise<SafetyPolicyView> {
    return this.call('/settings/safety/reset', {}, { timeout_ms: 15_000 });
  }

  getEndpointSettings(): Promise<EndpointSettingsView> {
    return this.call('/settings/endpoints', {}, { timeout_ms: 15_000 });
  }

  saveEndpointSettings(body: {
    uiautodev_endpoint: string;
    appium_url: string;
    wda_url: string;
    expected_revision?: number;
  }): Promise<EndpointSettingsView> {
    return this.call('/settings/endpoints/save', body, { timeout_ms: 15_000 });
  }

  getHumanizeSettings(): Promise<HumanizeSettingsView> {
    return this.call('/settings/humanize', {}, { timeout_ms: 15_000 });
  }

  saveHumanizeSettings(body: {
    humanize: boolean;
    expected_revision?: number;
  }): Promise<HumanizeSettingsView> {
    return this.call('/settings/humanize/save', body, { timeout_ms: 15_000 });
  }

  imageUrl(uri: string): string {
    const connection = this.connectionId ?? '';
    return `${BASE}/artifact?uri=${encodeURIComponent(uri)}&connection=${encodeURIComponent(connection)}`;
  }

  previewStreamUrl(subscription_id: string): string {
    const connection = this.connectionId ?? '';
    return `${BASE}/preview/stream?subscription_id=${encodeURIComponent(subscription_id)}&connection=${encodeURIComponent(connection)}`;
  }
}

function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value < 1000) return `${Math.max(0, Math.round(value))} ms`;
  return `${(value / 1000).toFixed(1)} s`;
}

function formatTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

function decodeBase64Text(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new TextDecoder().decode(bytes);
}

function errorSummary(t: TFunc, error: SafeError): string {
  // 权限拒绝可能来自连接过期、租约属主或前台包白名单等完全不同的原因；
  // 服务端已经给出具体且已脱敏的原因，优先展示它，避免把白名单拒绝误报为
  // 连接过期，误导用户反复重连。
  if (error.code === 'PERMISSION_DENIED' && error.message.length > 0) {
    return error.hint ? `${error.message} · ${error.hint}` : error.message;
  }
  const key = `error.${error.code}`;
  const localized = t(key);
  const fallback = localized === key ? error.message || t('error.generic') : localized;
  // 非权限错误此前只显示通用错误码文案，遮蔽了后端给出的可修复原因
  // （例如 Playwright 未安装、浏览器可执行文件缺失）。这里在本地化错误类型后
  // 附加服务端已脱敏的具体消息，同时过滤客户端内部占位的英文网络错误文本。
  const detail = typeof error.message === 'string' ? error.message.trim() : '';
  const internalPlaceholders = new Set([
    'request timed out',
    'network request failed',
    'invalid response from host',
  ]);
  const actionable =
    detail !== '' &&
    !internalPlaceholders.has(detail) &&
    detail !== fallback &&
    detail !== localized &&
    detail !== key &&
    detail !== error.code;
  const summary = actionable ? `${fallback}：${detail}` : fallback;
  return error.hint ? `${summary} · ${error.hint}` : summary;
}

/** 页面标签上的地址摘要：去掉协议并限长，完整 URL 放 title 提示。 */
function shortDebugPageUrl(url: string): string {
  const trimmed = url.replace(/^https?:\/\//, '');
  return trimmed.length > 44 ? `${trimmed.slice(0, 44)}…` : trimmed || 'about:blank';
}

interface Notice {
  kind: 'success' | 'error';
  text?: string;
  error?: SafeError;
}

export function AutomationIcon({ size = 16, active = false }: { size?: number; active?: boolean }) {
  // Icon is inherited from the host text color; active state is conveyed by
  // the sidebar row itself, so only an accessible hidden glyph is rendered.
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-active={active ? 'true' : 'false'}
    >
      <rect x="3" y="4" width="18" height="13" rx="2" />
      <path d="M8 21h8M12 17v4" />
      <rect x="6.5" y="7.5" width="4" height="3" rx="0.6" />
      <path d="M13.5 8h4M13.5 10.5h2.5M7 14h10" />
    </svg>
  );
}

/* ===== AutoTest modern workbench ===== */

type NavKey = 'devices' | 'tasks' | 'reports' | 'schedules' | 'cases' | 'memories' | 'about' | 'settings';
type DeviceStatus = 'idle' | 'leased' | 'running' | 'fault' | 'offline';
type InterfaceDensity = 'compact' | 'standard' | 'relaxed';
type LogLevel = 'info' | 'success' | 'warn' | 'error';

interface LogEntry {
  id: number;
  at: number;
  level: LogLevel;
  text: string;
}

type TaskSource = { type: 'preset'; preset: 'smoke' } | { type: 'definition'; definition_id: string };

interface TaskItemView {
  item_index: number;
  target_id: string;
  target_name: string;
  target_kind: string | null;
  target_transport: string | null;
  status: 'queued' | 'running' | 'passed' | 'failed' | 'cancelled' | 'skipped';
  progress: number;
  step_index: number;
  step_total: number;
  case_id: string | null;
  finish_reason: string | null;
  error_code: string | null;
  error_message: string | null;
  started_at: number | null;
  finished_at: number | null;
  duration_ms: number | null;
}

interface TaskRunView {
  run_id: string;
  name: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  trigger: 'manual' | 'schedule';
  schedule_id: string | null;
  source: TaskSource;
  source_name: string;
  total_items: number;
  passed_items: number;
  failed_items: number;
  cancelled_items: number;
  running_items: number;
  queued_items: number;
  progress: number;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  duration_ms: number | null;
  items: TaskItemView[];
}

interface TaskListResponse {
  items: TaskRunView[];
  total: number;
  returned: number;
  next_cursor?: string;
}

interface TaskConfigView {
  concurrency: number;
  max_concurrency: number;
  running_items: number;
  queued_items: number;
}

interface ScheduleRuleView {
  frequency: 'daily' | 'weekdays';
  hour: number;
  minute: number;
}

interface ScheduleView {
  schedule_id: string;
  name: string;
  description: string;
  enabled: boolean;
  rule: ScheduleRuleView;
  source: TaskSource;
  source_name: string | null;
  revision: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_run_id: string | null;
  last_status: string | null;
  created_at: number;
  updated_at: number;
}

interface ArtifactViewState {
  path: string;
  mime: string;
  kind: 'image' | 'text' | 'binary' | 'loading';
  data?: string;
  bytes?: number;
  truncated?: boolean;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function formatClock(ms: number): string {
  const date = new Date(ms);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

function formatClockMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const date = new Date(ms);
  return `${formatClock(ms)}.${String(date.getMilliseconds()).padStart(3, '0')}`;
}

function formatDateTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return '—';
  const date = new Date(ms);
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(
    date.getMinutes(),
  )}`;
}

function toEpochMs(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return null;
  // 后端时间为毫秒；兼容秒级时间戳的展示。
  return value < 1_000_000_000_000 ? value * 1_000 : value;
}

function localDayKey(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function localDayStart(daysAgo: number, nowMs: number = Date.now()): number {
  const now = new Date(nowMs);
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).getTime();
}

function formatShortDay(ms: number): string {
  const date = new Date(ms);
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

type DailyBucket = {
  key: string;
  label: string;
  total: number;
  passed: number;
  failed: number;
  rate: number;
};

function buildDailyBuckets(cases: CaseSummary[], nowMs: number = Date.now()): DailyBucket[] {
  const buckets: DailyBucket[] = [];
  const byKey = new Map<string, DailyBucket>();
  for (let daysAgo = 6; daysAgo >= 0; daysAgo -= 1) {
    const start = localDayStart(daysAgo, nowMs);
    const bucket: DailyBucket = {
      key: localDayKey(start),
      label: formatShortDay(start),
      total: 0,
      passed: 0,
      failed: 0,
      rate: 0,
    };
    buckets.push(bucket);
    byKey.set(bucket.key, bucket);
  }
  for (const item of cases) {
    if (item.status !== 'passed' && item.status !== 'failed') continue;
    const started = toEpochMs(item.started_at);
    if (started === null) continue;
    const bucket = byKey.get(localDayKey(started));
    if (!bucket) continue;
    bucket.total += 1;
    if (item.status === 'passed') bucket.passed += 1;
    else bucket.failed += 1;
  }
  for (const bucket of buckets) {
    bucket.rate = bucket.total > 0 ? bucket.passed / bucket.total : 0;
  }
  return buckets;
}

function kindLabel(kind: string): string {
  switch (kind) {
    case 'android':
      return 'Android';
    case 'ios':
      return 'iOS';
    case 'harmony':
      return 'HarmonyOS';
    case 'webview':
      return 'WebView';
    case 'web':
      return 'Web';
    default:
      return kind;
  }
}

function deviceDisplayName(target: TargetCard): string {
  const model = target.model?.trim();
  if (model !== undefined && model.length > 0) return `${kindLabel(target.kind)} · ${model}`;
  const fallback = target.display_name?.trim();
  if (fallback !== undefined && fallback.length > 0) return fallback;
  return target.target_id;
}

/**
 * 自动租约失败后是否值得在后台重试：
 * - 可重试错误（占用冲突、适配器暂不可用等）会随时间恢复；
 * - 包/来源/目标状态策略拒绝会在用户切换应用、页面或设备状态后恢复；
 * - 其余永久性错误（参数错误、配置错误等）不高频重试，避免无意义请求。
 */
function shouldAutoRetryLease(error: SafeError): boolean {
  if (error.retryable === true) return true;
  if (error.code !== 'PERMISSION_DENIED') return false;
  const reason = error.details?.reason;
  return (
    reason === 'package_not_allowed' ||
    reason === 'origin_not_allowed' ||
    reason === 'target_unavailable' ||
    reason === 'device_unauthorized'
  );
}

function DeviceGlyph({ kind }: { kind: string }) {
  if (kind === 'web') {
    return (
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.5">
        <rect x="3" y="4" width="18" height="12" rx="2" />
        <path d="M8 20h8M12 16v4M7 8h6M7 11h4" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.5">
      <rect x="6.5" y="2.5" width="11" height="19" rx="2.4" />
      <path d="M10 5.2h4M10.7 18.3h2.6" />
      {kind === 'webview' ? <path d="M8.5 9.5h7M8.5 12.5h4.5" /> : null}
      {kind === 'ios' ? <circle cx="12" cy="17.6" r="0.7" fill="currentColor" /> : null}
      {kind === 'harmony' ? <path d="M9.4 18.3h5.2" /> : null}
    </svg>
  );
}

function NavGlyph({ name }: { name: NavKey }) {
  const common = {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.6,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };
  switch (name) {
    case 'devices':
      return (
        <svg {...common}>
          <rect x="6" y="3" width="12" height="18" rx="2" />
          <path d="M10 18h4" />
        </svg>
      );
    case 'tasks':
      return (
        <svg {...common}>
          <path d="M9 6h11M9 12h11M9 18h11" />
          <path d="M4 6l1 1 1-2M4 12l1 1 1-2M4 18l1 1 1-2" />
        </svg>
      );
    case 'reports':
      return (
        <svg {...common}>
          <path d="M4 20V4M4 20h16" />
          <rect x="8" y="11" width="3" height="6" rx="0.5" />
          <rect x="13" y="7" width="3" height="10" rx="0.5" />
          <rect x="18" y="13" width="2" height="4" rx="0.5" />
        </svg>
      );
    case 'schedules':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 7v5l3 2" />
        </svg>
      );
    case 'cases':
      return (
        <svg {...common}>
          <path d="M5 4h14v16H5zM8 8h8M8 12h8M8 16h5" />
        </svg>
      );
    case 'memories':
      // 书签式记忆图标：与设备/任务/报告/计划的线性图标保持一致的语义区分。
      return (
        <svg {...common}>
          <path d="M6.5 3.5h11a1 1 0 0 1 1 1V21l-6.5-4.2L5.5 21V4.5a1 1 0 0 1 1-1z" />
          <path d="M9 8.5h6M9 12h4" />
        </svg>
      );
    case 'settings':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="3" />
          <path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6L17 7M7 17l-1.4 1.4" />
        </svg>
      );
    case 'about':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 11v6M12 7.5h.01" />
        </svg>
      );
  }
}

function durationOfCase(item: CaseSummary): number | null {
  const start = toEpochMs(item.started_at);
  const finish = toEpochMs(item.finished_at);
  if (start === null || finish === null || finish < start) return null;
  return finish - start;
}

function aggregateCaseStats(
  cases: CaseSummary[],
  nowMs: number = Date.now(),
): {
  todayCount: number;
  todayRate: number | null;
  todayAvgMs: number | null;
  totals: { total: number; passed: number; rate: number | null; avgMs: number | null };
} {
  const startOfToday = localDayStart(0, nowMs);
  const startOfTomorrow = localDayStart(-1, nowMs);
  let todayTotal = 0;
  let todayPassed = 0;
  let todayDurationSum = 0;
  let todayDurationCount = 0;
  for (const item of cases) {
    const started = toEpochMs(item.started_at);
    if (started === null || started < startOfToday || started >= startOfTomorrow) continue;
    if (item.status !== 'passed' && item.status !== 'failed') continue;
    todayTotal += 1;
    if (item.status === 'passed') todayPassed += 1;
    const duration = durationOfCase(item);
    if (duration !== null) {
      todayDurationSum += duration;
      todayDurationCount += 1;
    }
  }
  let total = 0;
  let passed = 0;
  let durationSum = 0;
  let durationCount = 0;
  for (const item of cases) {
    if (item.status !== 'passed' && item.status !== 'failed') continue;
    total += 1;
    if (item.status === 'passed') passed += 1;
    const duration = durationOfCase(item);
    if (duration !== null) {
      durationSum += duration;
      durationCount += 1;
    }
  }
  return {
    todayCount: todayTotal,
    todayRate: todayTotal > 0 ? todayPassed / todayTotal : null,
    todayAvgMs: todayDurationCount > 0 ? todayDurationSum / todayDurationCount : null,
    totals: {
      total,
      passed,
      rate: total > 0 ? passed / total : null,
      avgMs: durationCount > 0 ? durationSum / durationCount : null,
    },
  };
}

function previewTreeLabel(node: PreviewTreeNode): string {
  const label = node.name ?? node.text_masked ?? '';
  return label === '—' ? '' : label;
}

function previewTreeNodeId(node: PreviewTreeNode): string {
  return node.resource_id ?? node.test_id ?? node.accessibility_id ?? node.dom_id ?? '';
}

function parsePxFilter(value: string): number {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(100_000, parsed)) : 0;
}

const LEASE_TTL_MS = 120_000;
const LEASE_RENEW_INTERVAL_MS = 25_000;
// 失败后的首次自动重试间隔与指数退避上限（1s→2s→4s→8s→10s）：
// 既能在切换回白名单应用后快速自动接管，也避免长时间停留在未授权应用时
// 高频请求安全接口。
const LEASE_AUTO_RETRY_TICK_MS = 1_000;
const LEASE_AUTO_RETRY_MAX_MS = 10_000;
const AUTO_LEASE_STORAGE_DEBOUNCE_MS = 350;
const DENSITY_STORAGE_KEY = 'dsh-autotest.interface-density';
const SAFETY_TERMINALS: readonly SafetyTerminal[] = ['android', 'web', 'ios'];

function cloneSafetyTerminals(
  terminals: Record<SafetyTerminal, SafetyTerminalPolicy>,
): Record<SafetyTerminal, SafetyTerminalPolicy> {
  return {
    android: { whitelist: [...terminals.android.whitelist], blacklist: [...terminals.android.blacklist] },
    web: { whitelist: [...terminals.web.whitelist], blacklist: [...terminals.web.blacklist] },
    ios: { whitelist: [...terminals.ios.whitelist], blacklist: [...terminals.ios.blacklist] },
  };
}

function emptySafetyTerminals(): Record<SafetyTerminal, SafetyTerminalPolicy> {
  return {
    android: { whitelist: [], blacklist: [] },
    web: { whitelist: [], blacklist: [] },
    ios: { whitelist: [], blacklist: [] },
  };
}

function splitPolicyEntries(raw: string): string[] {
  return raw
    .split(/[\s,，;；]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function readDensityPreference(): InterfaceDensity {
  try {
    const raw = window.localStorage.getItem(DENSITY_STORAGE_KEY);
    if (raw === 'compact' || raw === 'standard' || raw === 'relaxed') return raw;
  } catch {
    // 隐私模式或嵌入环境可能禁止 localStorage；显示偏好不可用时退回标准密度。
  }
  return 'standard';
}

function finiteNumber(value: unknown, fallback: number | null = null): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function recordNumber(record: Record<string, unknown> | null | undefined, key: string): number | null {
  return record ? finiteNumber(record[key]) : null;
}

function formatMetricValue(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const rounded = Math.round(value * 10 ** digits) / 10 ** digits;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(digits);
}

function formatDurationMetric(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return value >= 1000 ? `${formatMetricValue(value / 1000, 2)} s` : `${formatMetricValue(value, 1)} ms`;
}

function formatBytesMetric(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value >= 1024 * 1024 * 1024) return `${formatMetricValue(value / 1024 ** 3, 2)} GB`;
  if (value >= 1024 * 1024) return `${formatMetricValue(value / 1024 ** 2, 1)} MB`;
  if (value >= 1024) return `${formatMetricValue(value / 1024, 1)} KB`;
  return `${formatMetricValue(value, 0)} B`;
}

function formatAdapterMetricValue(metric: AdapterMetricSummary, value: number): string {
  if (metric.unit === 'bytes') return formatBytesMetric(value);
  if (metric.unit === 'pct') return `${formatMetricValue(value, 1)}%`;
  if (metric.unit === 'ms') return formatDurationMetric(value);
  if (metric.unit === 'fps') return `${formatMetricValue(value, 1)} fps`;
  if (metric.unit === 'count' || metric.unit === 'ratio' || metric.unit.length === 0) {
    return formatMetricValue(value, 2);
  }
  return `${formatMetricValue(value, 1)} ${metric.unit}`;
}

async function writeClipboardText(value: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // 非安全上下文或剪贴板权限被拒时尝试兼容旧浏览器的复制命令。
  }
  try {
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, value.length);
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

// 设备信息页的四张核心趋势图：名称与后端序列契约一致，单位/颜色/标题仅决定
// 展示，不填补缺失序列；没有采样时仍显示明确的空态。
const PERFORMANCE_CHART_DEFS = [
  { key: 'cpu', seriesName: 'app.cpu_pct', unit: 'pct', titleKey: 'auto.info.cpu', color: '#2563eb' },
  {
    key: 'memory',
    seriesName: 'app.mem_bytes',
    unit: 'bytes',
    titleKey: 'auto.info.memory',
    color: '#0891b2',
  },
  { key: 'battery', seriesName: 'battery_pct', unit: 'pct', titleKey: 'auto.info.battery', color: '#16a34a' },
  {
    key: 'frame_rate',
    seriesName: 'frame.rate_hz',
    unit: 'fps',
    titleKey: 'auto.info.frameRate',
    color: '#7c3aed',
  },
] as const;

export function AutoTestPanel({ t: dshT }: { t: TFunc }) {
  const [languagePreference, setLanguagePreference] = useState<LanguagePreference>(readLanguagePreference);
  const t = useMemo<TFunc>(
    () => (key, vars) =>
      translateWithPreference(key, vars, languagePreference, dshT, navigator.language || 'zh-CN'),
    [dshT, languagePreference],
  );
  useEffect(() => {
    try {
      window.localStorage.setItem(LANGUAGE_STORAGE_KEY, languagePreference);
    } catch {
      // 存储不可用时仅本次会话生效，不阻断工作台功能。
    }
  }, [languagePreference]);
  const api = useMemo(() => new ExplorerApi(), []);
  const tRef = useRef(t);
  tRef.current = t;

  const [phase, setPhase] = useState<'connecting' | 'ready' | 'error'>('connecting');
  const [connError, setConnError] = useState<SafeError | null>(null);
  const [connConfig, setConnConfig] = useState<ConnectConfig | null>(null);
  const [connectInfo, setConnectInfo] = useState<ConnectInfo | null>(null);
  const [targets, setTargets] = useState<TargetCard[]>([]);
  const [cases, setCases] = useState<CaseSummary[]>([]);
  const [listError, setListError] = useState<SafeError | null>(null);
  const [casesError, setCasesError] = useState<SafeError | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [casesLoading, setCasesLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'all' | DeviceStatus>('all');
  const [nav, setNav] = useState<NavKey>('devices');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [detailTargetId, setDetailTargetId] = useState<string | null>(null);
  const [mirrorTargetId, setMirrorTargetId] = useState<string | null>(null);
  const [previewRetryNonce, setPreviewRetryNonce] = useState(0);
  const [views, setViews] = useState<Record<string, PreviewView>>({});
  const [previewIssues, setPreviewIssues] = useState<Record<string, PreviewIssue>>({});
  const [leases, setLeases] = useState<LeaseEntry[]>([]);
  const [allowShared, setAllowShared] = useState(false);
  const [sharedOptIn, setSharedOptIn] = useState(false);
  const [autoLeaseStatus, setAutoLeaseStatus] = useState<'idle' | 'acquiring' | 'held' | 'paused' | 'error'>(
    'idle',
  );
  const [autoLeaseError, setAutoLeaseError] = useState<SafeError | null>(null);
  const [quickWhitelistBusy, setQuickWhitelistBusy] = useState(false);
  const [quickWhitelistError, setQuickWhitelistError] = useState<SafeError | null>(null);
  // 切换设备或自动租约错误变化后，旧的快捷白名单错误与忙碌视图不再适用。
  useEffect(() => {
    setQuickWhitelistError(null);
    setQuickWhitelistBusy(false);
  }, [detailTargetId]);
  useEffect(() => {
    setQuickWhitelistError(null);
  }, [autoLeaseError]);
  const [interfaceDensity, setInterfaceDensity] = useState<InterfaceDensity>(() => readDensityPreference());
  const [selectedTreeNodeIndex, setSelectedTreeNodeIndex] = useState<number | null>(null);
  const [treeCollapsed, setTreeCollapsed] = useState<Set<number>>(() => new Set());
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [performance, setPerformance] = useState<DevicePerformanceView | null>(null);
  const [performanceLoading, setPerformanceLoading] = useState(false);
  const [performanceError, setPerformanceError] = useState<SafeError | null>(null);
  const [performanceWindowMs, setPerformanceWindowMs] = useState(60_000);
  const [expandedChart, setExpandedChart] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [inputText, setInputText] = useState('');
  const [pickedElement, setPickedElement] = useState<PreviewElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [detailTab, setDetailTab] = useState<'elements' | 'tree' | 'terminal' | 'info'>('elements');
  const [touchFeedback, setTouchFeedback] = useState<{
    x: number;
    y: number;
    kind: 'tap' | 'swipe';
  } | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [tasks, setTasks] = useState<TaskRunView[]>([]);
  const [tasksLoading, setTasksLoading] = useState(false);
  const [tasksError, setTasksError] = useState<SafeError | null>(null);
  const [runBusy, setRunBusy] = useState(false);
  const [webTemplateBusy, setWebTemplateBusy] = useState<BuiltinWebTemplateId | null>(null);
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);
  const [taskConfig, setTaskConfig] = useState<TaskConfigView | null>(null);
  const [configBusy, setConfigBusy] = useState(false);
  const [schedules, setSchedules] = useState<ScheduleView[]>([]);
  const [schedulesLoading, setSchedulesLoading] = useState(false);
  const [schedulesError, setSchedulesError] = useState<SafeError | null>(null);
  const [scheduleBusyId, setScheduleBusyId] = useState<string | null>(null);
  const [scheduleSaveId, setScheduleSaveId] = useState<string | null>(null);
  const [scheduleEditor, setScheduleEditor] = useState<ScheduleEditorState | null>(null);
  const [scheduleFormError, setScheduleFormError] = useState<SafeError | null>(null);
  const [scheduleDeleteId, setScheduleDeleteId] = useState<string | null>(null);
  const [scheduleDeletingId, setScheduleDeletingId] = useState<string | null>(null);
  const [selectedCaseId, setSelectedCaseId] = useState<string | null>(null);
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [evidenceTab, setEvidenceTab] = useState<'timeline' | 'overview'>('timeline');
  const [timelineFilter, setTimelineFilter] = useState<'all' | 'image' | 'log'>('all');
  const [activeTimelineId, setActiveTimelineId] = useState<string | null>(null);
  const [evidence, setEvidence] = useState<EvidenceView | null>(null);
  const [evidenceLoading, setEvidenceLoading] = useState(false);
  const [evidenceError, setEvidenceError] = useState<SafeError | null>(null);
  const [artifactView, setArtifactView] = useState<ArtifactViewState | null>(null);
  const [artifactLoading, setArtifactLoading] = useState(false);
  const [zoomed, setZoomed] = useState<{
    src: string;
    alt: string;
    overlay?: ActionOverlay;
  } | null>(null);
  const [concurrency, setConcurrency] = useState<number>(4);
  // 工作台持久化数据 UI 状态：元素记忆、用例库、远程连接与调试检查。
  const [memoryTargetId, setMemoryTargetId] = useState('');
  const [memoryChannel, setMemoryChannel] = useState('');
  const [memoryQuery, setMemoryQuery] = useState('');
  const [memoryData, setMemoryData] = useState<MemoryListResponse | null>(null);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryError, setMemoryError] = useState<SafeError | null>(null);
  const [memoryEditor, setMemoryEditor] = useState<MemoryEditorState | null>(null);
  const [memorySaving, setMemorySaving] = useState(false);
  const [memoryFormError, setMemoryFormError] = useState<SafeError | null>(null);
  const [memoryDeleteId, setMemoryDeleteId] = useState<string | null>(null);
  const [memoryDeletingId, setMemoryDeletingId] = useState<string | null>(null);
  const [caseDefs, setCaseDefs] = useState<CaseDefinitionSummary[]>([]);
  const [caseDefsTotal, setCaseDefsTotal] = useState(0);
  const [caseDefsLoading, setCaseDefsLoading] = useState(false);
  const [caseDefsError, setCaseDefsError] = useState<SafeError | null>(null);
  const [caseEditor, setCaseEditor] = useState<CaseEditorState | null>(null);
  const [caseEditorLoading, setCaseEditorLoading] = useState(false);
  const [caseEditorError, setCaseEditorError] = useState<SafeError | null>(null);
  const [caseSaving, setCaseSaving] = useState(false);
  const [caseDeleteId, setCaseDeleteId] = useState<string | null>(null);
  const [caseDeletingId, setCaseDeletingId] = useState<string | null>(null);
  const [inspectMode, setInspectMode] = useState(false);
  const [inspectedPoint, setInspectedPoint] = useState<{
    x: number;
    y: number;
    hex: string;
    color: string;
    seq: number;
    node?: PreviewTreeNode;
    chain?: PreviewTreeNode[];
  } | null>(null);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [treeHideInvisible, setTreeHideInvisible] = useState(true);
  const [treeHideSmall, setTreeHideSmall] = useState(true);
  const [treeMinPx, setTreeMinPx] = useState('8');
  const [treeInteractiveOnly, setTreeInteractiveOnly] = useState(false);
  const [treeHasLabel, setTreeHasLabel] = useState(false);
  const [treeSearch, setTreeSearch] = useState('');
  // 界面元素列表筛选：可点击、可输入、含标签；默认全不选（展示全部元素）。
  const [elementFilterClickable, setElementFilterClickable] = useState(false);
  const [elementFilterInputable, setElementFilterInputable] = useState(false);
  const [elementFilterHasLabel, setElementFilterHasLabel] = useState(false);
  const [terminalCommand, setTerminalCommand] = useState('');
  const [terminalEntries, setTerminalEntries] = useState<TerminalEntry[]>([]);
  const [terminalBusy, setTerminalBusy] = useState(false);
  const [remoteOpen, setRemoteOpen] = useState(false);
  const [remoteEndpoint, setRemoteEndpoint] = useState('');
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteResult, setRemoteResult] = useState<RemoteConnectResult | null>(null);
  const [remoteError, setRemoteError] = useState<SafeError | null>(null);
  const [debugDevices, setDebugDevices] = useState<
    Array<{ name: string; viewport: { width: number; height: number } }>
  >([]);
  const [debugUrl, setDebugUrl] = useState('');
  const [debugDevice, setDebugDevice] = useState('');
  const [debugBrowser, setDebugBrowser] = useState('chromium');
  const [debugWidth, setDebugWidth] = useState('');
  const [debugHeight, setDebugHeight] = useState('');
  const [debugSession, setDebugSession] = useState<{
    session_id: string;
    url: string;
    device: string | null;
    browser: string;
    viewport: { width: number; height: number };
  } | null>(null);
  const [debugShot, setDebugShot] = useState<string | null>(null);
  const [debugBusy, setDebugBusy] = useState(false);
  const [debugError, setDebugError] = useState<SafeError | null>(null);
  // 调试浏览器的多标签与地址栏状态：轮询/动作响应都会带回最新页面列表，
  // 用户正在编辑地址时不覆盖输入，避免高频刷新吞掉键入内容。
  const [debugPages, setDebugPages] = useState<DebugPageInfo[]>([]);
  const [debugPageId, setDebugPageId] = useState<string | null>(null);
  const [debugNavUrl, setDebugNavUrl] = useState('');
  const [debugNavNotice, setDebugNavNotice] = useState<string | null>(null);
  // 调试会话的 DOM 快照与自动化预览共用元素/结构树模型，避免用 any 绕过类型检查；
  // 后端 inspect 返回的字段与该模型兼容，可直接参与选中、高亮与几何裁剪。
  const [debugInspect, setDebugInspect] = useState<{
    elements: PreviewElement[];
    nodes: PreviewTreeNode[];
    url: string;
    title: string;
    viewport: { width: number; height: number };
    total_elements: number;
    total_nodes: number;
    truncated: boolean;
  } | null>(null);
  const [debugModalOpen, setDebugModalOpen] = useState(false);
  const [debugPendingTarget, setDebugPendingTarget] = useState<TargetCard | null>(null);
  // 元素方框默认勾选，打开设备详情即可看到可操作元素的覆盖框；用户仍可手动取消。
  const [showRefs, setShowRefs] = useState(true);
  const [debugEmbedded, setDebugEmbedded] = useState(true);
  const [modelSettings, setModelSettings] = useState<LocalModelSettingsView | null>(null);
  const [modelLoading, setModelLoading] = useState(false);
  const [modelSaving, setModelSaving] = useState(false);
  const [modelError, setModelError] = useState<SafeError | null>(null);
  const [modelProvider, setModelProvider] = useState('');
  const [modelId, setModelId] = useState('');
  const [safetyPolicy, setSafetyPolicy] = useState<SafetyPolicyView | null>(null);
  const [safetyTerminals, setSafetyTerminals] =
    useState<Record<SafetyTerminal, SafetyTerminalPolicy>>(emptySafetyTerminals);
  // 默认启用系统按键/导航键；加载服务端策略后以真实运行时策略为准。
  const [safetyAllowSystemKeys, setSafetyAllowSystemKeys] = useState(true);
  const [safetyInputs, setSafetyInputs] = useState<
    Record<SafetyTerminal, { whitelist: string; blacklist: string }>
  >({
    android: { whitelist: '', blacklist: '' },
    web: { whitelist: '', blacklist: '' },
    ios: { whitelist: '', blacklist: '' },
  });
  const [safetyLoading, setSafetyLoading] = useState(false);
  const [safetySaving, setSafetySaving] = useState(false);
  const [safetyError, setSafetyError] = useState<SafeError | null>(null);
  const [endpointSettings, setEndpointSettings] = useState<EndpointSettingsView | null>(null);
  const [endpointForm, setEndpointForm] = useState({ uiautodev_endpoint: '', appium_url: '', wda_url: '' });
  const [endpointLoading, setEndpointLoading] = useState(false);
  const [endpointSaving, setEndpointSaving] = useState(false);
  const [endpointError, setEndpointError] = useState<SafeError | null>(null);
  const [humanizeSettings, setHumanizeSettings] = useState<HumanizeSettingsView | null>(null);
  const [humanizeForm, setHumanizeForm] = useState(true);
  const [humanizeLoading, setHumanizeLoading] = useState(false);
  const [humanizeSaving, setHumanizeSaving] = useState(false);
  const [humanizeError, setHumanizeError] = useState<SafeError | null>(null);

  const tasksRef = useRef<TaskRunView[]>([]);
  const taskStatusRef = useRef<Map<string, { status: string; items: Map<number, string> }>>(new Map());
  const logSeqRef = useRef(0);
  const evidenceReqRef = useRef(0);
  const artifactReqRef = useRef(0);
  const artifactCacheRef = useRef<Map<string, ArtifactViewState>>(new Map());
  const stagePointerRef = useRef<{
    clientX: number;
    clientY: number;
    pointerId: number | null;
  } | null>(null);
  const actionGateRef = useRef(false);
  const lastCaptureDimsRef = useRef<Record<string, { width: number; height: number }>>({});
  const managedLeaseRef = useRef<{ targetId: string; leaseId: string } | null>(null);
  const autoLeasePausedRef = useRef(false);
  const leaseOperationRef = useRef(false);
  const autoLeaseEpochRef = useRef(0);
  const autoLeaseRetryAtRef = useRef(0);
  const autoLeaseRetryDelayRef = useRef(LEASE_AUTO_RETRY_TICK_MS);
  const autoLeaseErrorKeyRef = useRef<string | null>(null);
  const memoryReqRef = useRef(0);
  // 调试投屏/结构快照请求序号：轮询与动作后刷新可能并发，只接受最新一次请求结果，
  // 防止慢响应覆盖刚完成动作的新截图与新 DOM。
  const debugSnapshotSeqRef = useRef(0);
  // 调试动作串行门闩：在 React 状态刷新前拦截重复点击，防止一次操作派发多次。
  const debugActionGateRef = useRef(false);
  const debugImgRef = useRef<HTMLImageElement | null>(null);
  const debugStageRef = useRef<HTMLDivElement | null>(null);
  const debugNavFocusedRef = useRef(false);
  // 滚轮累积器：连续滚动事件按帧合并为一次 scroll 动作；动作在途时新的滚动量
  // 继续累积，动作完成后再派发，避免高频滚动压垮页面或产生大量截图请求。
  const debugWheelRef = useRef<{ dx: number; dy: number; x: number; y: number; timer: number | null }>({
    dx: 0,
    dy: 0,
    x: 0,
    y: 0,
    timer: null,
  });
  const debugDispatchRef = useRef<((body: DebugActBody) => boolean) | null>(null);
  const debugWheelPumpRef = useRef<(() => void) | null>(null);
  // 供滚轮定时器判断会话是否仍打开，避免定时器闭包读取过期的 React 状态。
  const debugSessionRef = useRef<{ session_id: string } | null>(null);
  debugSessionRef.current = debugSession;
  // 设备发现单飞与排队：慢发现期间跳过静默轮询，手动刷新最多排队一次，
  // 并用请求代号丢弃旧响应，避免过期列表覆盖新模式或清空新连接的错误状态。
  const targetsActiveReqRef = useRef(0);
  const targetsInFlightRef = useRef(false);
  const targetsQueuedModeRef = useRef<'silent' | 'loaded' | 'refresh' | null>(null);
  const refreshTargetsRef = useRef<(mode: 'silent' | 'loaded' | 'refresh') => Promise<void>>(
    async () => undefined,
  );
  const reconnectAttemptRef = useRef(0);
  const terminalSeqRef = useRef(0);
  const performanceReqRef = useRef(0);
  const connectWallRef = useRef(Date.now());
  const logEndRef = useRef<HTMLDivElement | null>(null);
  const targetsRef = useRef<TargetCard[]>([]);
  targetsRef.current = targets;
  tasksRef.current = tasks;
  const detailTargetIdRef = useRef<string | null>(null);
  detailTargetIdRef.current = detailTargetId;

  const appendLogs = useCallback((entries: Array<{ level: LogLevel; text: string }>): void => {
    if (entries.length === 0) return;
    setLogs((previous) => {
      const next = [...previous];
      for (const entry of entries) {
        logSeqRef.current += 1;
        next.push({ id: logSeqRef.current, at: Date.now(), level: entry.level, text: entry.text });
      }
      return next.length > 180 ? next.slice(next.length - 180) : next;
    });
  }, []);

  const appendLog = useCallback(
    (level: LogLevel, text: string): void => {
      appendLogs([{ level, text }]);
    },
    [appendLogs],
  );

  const loadEvidence = useCallback(
    async (caseId: string): Promise<void> => {
      const requestId = evidenceReqRef.current + 1;
      evidenceReqRef.current = requestId;
      setSelectedCaseId(caseId);
      setEvidenceLoading(true);
      setEvidenceError(null);
      setEvidence(null);
      setArtifactView(null);
      setArtifactLoading(false);
      setEvidenceTab('timeline');
      setTimelineFilter('all');
      setActiveTimelineId(null);
      artifactReqRef.current += 1;
      try {
        const result = await api.evidence({ case_id: caseId });
        if (evidenceReqRef.current !== requestId) return;
        setEvidence(result);
        appendLog('info', tRef.current('auto.logs.evidenceLoaded', { name: result.name ?? result.case_id }));
      } catch (error) {
        if (evidenceReqRef.current !== requestId) return;
        const safe = toSafeError(error);
        setEvidenceError(safe);
        appendLog(
          'error',
          tRef.current('auto.logs.evidenceFailed', { error: errorSummary(tRef.current, safe) }),
        );
      } finally {
        if (evidenceReqRef.current === requestId) setEvidenceLoading(false);
      }
    },
    [api, appendLog],
  );

  const previewMode: 'thumb' | 'full' = connConfig?.full_preview_on_demand === false ? 'thumb' : 'full';
  const previewTargetId = mirrorTargetId ?? detailTargetId;
  const previewKey = previewTargetId !== null ? `${previewTargetId}:${previewMode}` : null;
  const previewTarget = useMemo(
    () => targets.find((item) => item.target_id === previewTargetId) ?? null,
    [targets, previewTargetId],
  );
  const detailTarget = useMemo(
    () =>
      detailTargetId !== null ? (targets.find((item) => item.target_id === detailTargetId) ?? null) : null,
    [targets, detailTargetId],
  );
  const mirrorTarget = useMemo(
    () =>
      mirrorTargetId !== null ? (targets.find((item) => item.target_id === mirrorTargetId) ?? null) : null,
    [targets, mirrorTargetId],
  );
  const detailView = detailTargetId !== null ? views[`${detailTargetId}:${previewMode}`] : undefined;
  const mirrorView = mirrorTargetId !== null ? views[`${mirrorTargetId}:${previewMode}`] : undefined;
  const activePreviewIssue = previewKey !== null ? previewIssues[previewKey] : undefined;
  const detailLive = detailView?.live;
  // Web 调试会话内嵌时，以真实调试浏览器的实时 DOM 快照替换自动化目标旧帧的结构。
  const debugPreviewActive =
    detailTarget?.kind === 'web' && debugSession !== null && debugEmbedded && detailTab !== undefined;
  const detailStaleReasonKey =
    detailView?.stale_reason !== undefined ? previewStaleReasonKey(detailView.stale_reason) : null;
  const detailTier = detailLive?.tier ?? (detailView?.valid ? 'static' : null);
  const detailElements = debugPreviewActive ? (debugInspect?.elements ?? []) : (detailView?.elements ?? []);
  const detailTreeNodes = debugPreviewActive ? (debugInspect?.nodes ?? []) : (detailView?.tree?.nodes ?? []);
  const selectedTreeNode =
    selectedTreeNodeIndex !== null ? detailTreeNodes[selectedTreeNodeIndex] : undefined;
  const selectedTreeNodeElementIndex = findElementIndexForNode(detailElements, selectedTreeNode);
  const pickedIndex =
    pickedElement === null
      ? -1
      : detailElements.findIndex((candidate) => samePreviewElement(candidate, pickedElement));
  const pickedLooseIndex =
    pickedElement === null || pickedIndex >= 0
      ? pickedIndex
      : detailElements.findIndex((candidate) => samePreviewElementLoose(candidate, pickedElement));
  // 点击结构树中不在元素摘要里的容器时，不再把首项当作选中项，确保高亮只落在树节点边界。
  const safeIndex =
    detailElements.length === 0
      ? -1
      : pickedElement === null
        ? selectedTreeNode !== undefined && selectedTreeNodeElementIndex < 0
          ? -1
          : 0
        : pickedLooseIndex;
  const selectedElement = safeIndex >= 0 ? detailElements[safeIndex] : undefined;
  // 可复制定位信息统一放在界面检查模块顶部：界面元素页优先当前选中元素，
  // 结构树页优先当前选中树节点；终端/设备信息页不展示定位信息面板。
  const inspectorCopy =
    detailTab === 'elements' && selectedElement !== undefined
      ? {
          scope: `element-${safeIndex}`,
          fields: elementCopyFields(selectedElement as InspectorElementLike),
          testId: 'autotest-element-copy',
        }
      : detailTab === 'tree' && selectedTreeNode !== undefined
        ? {
            scope: `tree-${selectedTreeNodeIndex}`,
            fields: nodeCopyFields(selectedTreeNode as InspectorNodeLike),
            testId: 'autotest-tree-copy',
          }
        : null;
  const ownLease =
    detailTargetId !== null
      ? leases.find(
          (entry) => entry.mine === true && typeof entry.lease_id === 'string' && entry.lease_id.length > 0,
        )
      : undefined;
  // 手动屏幕控制只要求已连接、持有本人租约且没有进行中的写动作；不再要求
  // 预览帧仍处于静止有效状态。否则页面一动/采集过渡就会把 Home、返回、按键、
  // 滑动整体禁用，明明仍持有受控租约却无法让设备回到可操作界面。
  const canOperate = Boolean(phase === 'ready' && ownLease && busy === null);
  // 屏幕图片（包括失效/过渡帧）只用于坐标映射与选点，有租约即可直接操作。
  const previewActionable = Boolean(canOperate && detailView);
  // 元素动作以界面元素稳定性为准：static 帧或 live.refs_executable=true 的
  // 元素稳定实时帧都可执行；结构变化过渡中的 old/read-only 元素仍禁用。
  const previewElementsExecutable =
    debugPreviewActive ||
    Boolean(
      detailView &&
      (detailView.live !== undefined
        ? detailView.live.refs_executable === true
        : detailView.valid && !detailView.stale),
    );
  // 调试浏览器与自动化租约是两条互不占用的控制通道：调试模式下即使没有
  // 自动化租约，滑动、方向键/按键、输入与“点击选中元素”也必须全部可用。
  const canUseControlPanel = Boolean(canOperate || debugPreviewActive);
  const canAct = Boolean(canUseControlPanel && previewElementsExecutable);
  const detailCaptureWidth = debugPreviewActive
    ? (debugInspect?.viewport.width ?? debugSession?.viewport.width ?? 0)
    : (detailView?.live?.width ?? detailView?.capture_width ?? detailView?.image.width ?? 0);
  const detailCaptureHeight = debugPreviewActive
    ? (debugInspect?.viewport.height ?? debugSession?.viewport.height ?? 0)
    : (detailView?.live?.height ?? detailView?.capture_height ?? detailView?.image.height ?? 0);
  // 真实设备的无障碍树常含 0 宽/越界的占位布局节点；它们可保留在列表中
  // 只读查看，但没有可点击区域，不能作为元素动作的依据或落点。
  // 列表刷新可能因元素换 ref/轻微位移而暂时匹配不到当前选中项：高亮框回退到
  // 上次选中的几何与最新采集尺寸，保证“选中的元素始终有框”，直到选中被清除。
  const highlightElement = selectedElement ?? pickedElement ?? undefined;
  const selectedElementBounds = clipPreviewRect(
    highlightElement?.bounds,
    detailCaptureWidth,
    detailCaptureHeight,
  );
  const selectedElementHasArea =
    selectedElement !== undefined && selectedElement.visible !== false && selectedElementBounds !== null;
  const highlightElementHasArea =
    highlightElement !== undefined && highlightElement.visible !== false && selectedElementBounds !== null;
  // 元素动作（含“点击选中元素”的坐标换算）只允许来自服务端签发 ref、
  // 非只读且有正面积可见区域的元素；内容未稳定或没有可点区域都禁止执行。
  const selectedElementExecutable = Boolean(
    canAct &&
    selectedElement &&
    selectedElementHasArea &&
    selectedElement.read_only !== true &&
    typeof selectedElement.ref === 'string' &&
    selectedElement.ref.length > 0,
  );
  if (detailTargetId !== null && detailView) {
    const observedWidth = detailView.live?.width ?? detailView.capture_width ?? detailView.image.width;
    const observedHeight = detailView.live?.height ?? detailView.capture_height ?? detailView.image.height;
    if (observedWidth > 0 && observedHeight > 0) {
      lastCaptureDimsRef.current[detailTargetId] = { width: observedWidth, height: observedHeight };
    }
  }
  // 默认不绘制元素位置方框；仅当实时元素可执行且用户显式开启时显示。
  const overlayEnabled = previewElementsExecutable && showRefs;

  const connectionLost = useCallback((error: SafeError): boolean => {
    if (!isConnectionLostError(error)) return false;
    setConnError(error);
    setPhase('error');
    return true;
  }, []);

  const connectNow = useCallback(async (): Promise<void> => {
    setPhase('connecting');
    setConnError(null);
    // 旧连接上的发现请求即使稍后返回也不得写入新会话；同时解除单飞占用，
    // 让重连后的首次发现可以立即开始。
    targetsActiveReqRef.current += 1;
    targetsInFlightRef.current = false;
    targetsQueuedModeRef.current = null;
    setRefreshing(false);
    setListError(null);
    setCasesError(null);
    setViews({});
    setPreviewIssues({});
    setLeases([]);
    setEvidenceOpen(false);
    setEvidence(null);
    setSelectedCaseId(null);
    setTasks([]);
    setTasksError(null);
    setSchedules([]);
    setSchedulesError(null);
    taskStatusRef.current = new Map();
    try {
      await api.disconnect();
    } catch {
      // 旧连接释放失败不阻塞重新连接；Host 同时有连接空闲回收兜底。
    }
    try {
      const info = await api.connect();
      connectWallRef.current = Date.now();
      setConnectInfo(info);
      setConnConfig(info.config);
      setPhase('ready');
      appendLog('success', tRef.current('auto.logs.connected'));
    } catch (error) {
      const safe = toSafeError(error);
      setConnError(safe);
      setPhase('error');
      appendLog(
        'error',
        tRef.current('auto.logs.connectionFailed', { error: errorSummary(tRef.current, safe) }),
      );
    }
  }, [api, appendLog]);

  useEffect(() => {
    void connectNow();
    // 页面关闭/刷新时 React 清理不保证执行；pagehide 的 beacon 让 Host 立即
    // 撤销该连接名下的租约与控制附件，避免异常离开后长期占住设备。
    const handlePageHide = (): void => {
      api.beaconDisconnect();
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      void api.disconnect();
    };
  }, [api, connectNow]);

  // 连接失效（Host 返回 connection_unknown）或首次连接失败后自动重连，退避封顶 15s；
  // 手动点击重连会切到 connecting 清理本定时器，成功后 phase=ready 重置退避计数。
  useEffect(() => {
    if (phase === 'ready') {
      reconnectAttemptRef.current = 0;
      return;
    }
    if (phase !== 'error') return;
    const delay = reconnectDelayMs(reconnectAttemptRef.current);
    reconnectAttemptRef.current += 1;
    const timer = window.setTimeout(() => {
      void connectNow();
    }, delay);
    return () => window.clearTimeout(timer);
  }, [phase, connectNow]);

  const refreshTargets = useCallback(
    async (mode: 'silent' | 'loaded' | 'refresh'): Promise<void> => {
      if (api.id === null) {
        if (mode === 'refresh') setRefreshing(false);
        return;
      }
      // 页面隐藏时不做后台静默发现，避免无意义的 ADB/Playwright 探测与电量消耗；
      // 手动刷新和首次加载仍由用户操作触发。
      if (mode === 'silent' && document.visibilityState === 'hidden') return;
      if (targetsInFlightRef.current) {
        // 慢发现期间 5s 定时器不叠加请求；手动刷新排队一次，等当前请求结束后补跑。
        if (mode === 'refresh') {
          targetsQueuedModeRef.current = 'refresh';
          setRefreshing(true);
        } else if (mode === 'loaded' && targetsQueuedModeRef.current === null) {
          targetsQueuedModeRef.current = 'loaded';
        }
        return;
      }
      const requestId = targetsActiveReqRef.current + 1;
      targetsActiveReqRef.current = requestId;
      targetsInFlightRef.current = true;
      if (mode === 'refresh') setRefreshing(true);
      try {
        const result = await api.targets(mode === 'refresh' ? { refresh: true } : {});
        // 重连或更新的请求已开启时，这份旧响应已经过期。
        if (targetsActiveReqRef.current !== requestId) return;
        setTargets(result.items);
        setListError(null);
        const readyCount = result.items.filter((item) => item.status === 'ready').length;
        if (mode === 'loaded') {
          appendLog(
            'success',
            tRef.current('auto.logs.targetsLoaded', { ready: readyCount, total: result.items.length }),
          );
        } else if (mode === 'refresh') {
          appendLog('info', tRef.current('auto.logs.refreshed', { ready: readyCount }));
          if (readyCount === 0) appendLog('warn', tRef.current('auto.logs.noTargets'));
        }
      } catch (error) {
        if (targetsActiveReqRef.current !== requestId) return;
        const safe = toSafeError(error);
        setListError(safe);
        if (mode !== 'silent') {
          appendLog(
            'error',
            tRef.current('auto.logs.discoveryFailed', { error: errorSummary(tRef.current, safe) }),
          );
        }
        connectionLost(safe);
      } finally {
        if (targetsActiveReqRef.current === requestId) {
          targetsInFlightRef.current = false;
          const queued = targetsQueuedModeRef.current;
          targetsQueuedModeRef.current = null;
          if (queued !== null && api.id !== null) {
            // 排队请求自己负责 refreshing 状态；此处不提前清除转圈提示。
            void refreshTargetsRef.current(queued);
          } else if (mode === 'refresh' || queued === 'refresh') {
            setRefreshing(false);
          }
        }
      }
    },
    [api, appendLog, connectionLost],
  );
  refreshTargetsRef.current = refreshTargets;

  const refreshCases = useCallback(
    async (force = false): Promise<void> => {
      if (api.id === null) return;
      if (force) setCasesLoading(true);
      try {
        const result = await api.cases({ limit: 200 });
        setCases(result.items);
        setCasesError(null);
      } catch (error) {
        const safe = toSafeError(error);
        setCasesError(safe);
        connectionLost(safe);
      } finally {
        if (force) setCasesLoading(false);
      }
    },
    [api, connectionLost],
  );

  const loadMemories = useCallback(
    async (targetId: string, query: string, channel: string): Promise<void> => {
      if (api.id === null) {
        setMemoryData(null);
        return;
      }
      const requestId = memoryReqRef.current + 1;
      memoryReqRef.current = requestId;
      setMemoryLoading(true);
      try {
        // 选择“全部渠道”时不带 target_id，由服务端跨全部已持久化终端/渠道
        // 离线查询；否则仍限定当前目标的稳定终端，并叠加显式渠道过滤。
        const channelKind = channel.includes(':') ? channel.slice(0, channel.indexOf(':')) : channel;
        const channelTransport = channel.includes(':') ? channel.slice(channel.indexOf(':') + 1) : '';
        const result = await api.listMemory({
          ...(targetId === '__all__' || targetId.length === 0 ? {} : { target_id: targetId }),
          query: query.trim(),
          limit: 500,
          ...(channelKind.length > 0 ? { kind: channelKind } : {}),
          ...(channelTransport.length > 0 ? { transport: channelTransport } : {}),
        });
        if (memoryReqRef.current !== requestId) return;
        setMemoryData(result);
        setMemoryError(null);
      } catch (error) {
        if (memoryReqRef.current !== requestId) return;
        const safe = toSafeError(error);
        setMemoryError(safe);
        connectionLost(safe);
      } finally {
        if (memoryReqRef.current === requestId) setMemoryLoading(false);
      }
    },
    [api, connectionLost],
  );

  const loadCaseDefinitions = useCallback(async (): Promise<void> => {
    if (api.id === null) return;
    setCaseDefsLoading(true);
    try {
      const result = await api.listCaseDefinitions({ limit: 200 });
      setCaseDefs(result.items);
      setCaseDefsTotal(result.total);
      setCaseDefsError(null);
    } catch (error) {
      const safe = toSafeError(error);
      setCaseDefsError(safe);
      connectionLost(safe);
    } finally {
      setCaseDefsLoading(false);
    }
  }, [api, connectionLost]);

  const loadModelSettings = useCallback(async (): Promise<void> => {
    if (api.id === null) return;
    setModelLoading(true);
    try {
      const result = await api.getModelSettings();
      setModelSettings(result);
      setModelError(null);
      const provider =
        result.selected !== null && result.providers.some((item) => item.id === result.selected?.provider)
          ? result.selected.provider
          : (result.providers[0]?.id ?? '');
      const providerOption = result.providers.find((item) => item.id === provider);
      const model =
        result.selected !== null &&
        result.selected.provider === provider &&
        providerOption?.models.some((item) => item.id === result.selected?.model)
          ? result.selected.model
          : (providerOption?.models[0]?.id ?? '');
      setModelProvider(provider);
      setModelId(model);
    } catch (error) {
      const safe = toSafeError(error);
      setModelError(safe);
      connectionLost(safe);
    } finally {
      setModelLoading(false);
    }
  }, [api, connectionLost]);

  const loadSafetyPolicy = useCallback(async (): Promise<void> => {
    if (api.id === null) return;
    setSafetyLoading(true);
    try {
      const result = await api.getSafetyPolicy();
      setSafetyPolicy(result);
      setSafetyTerminals(cloneSafetyTerminals(result.terminals));
      setSafetyAllowSystemKeys(result.allow_system_keys);
      setSafetyError(null);
    } catch (error) {
      const safe = toSafeError(error);
      setSafetyError(safe);
      connectionLost(safe);
    } finally {
      setSafetyLoading(false);
    }
  }, [api, connectionLost]);

  const loadEndpointSettings = useCallback(async (): Promise<void> => {
    if (api.id === null) return;
    setEndpointLoading(true);
    try {
      const result = await api.getEndpointSettings();
      setEndpointSettings(result);
      setEndpointForm({
        uiautodev_endpoint: result.uiautodev_endpoint,
        appium_url: result.appium_url,
        wda_url: result.wda_url,
      });
      setEndpointError(null);
    } catch (error) {
      const safe = toSafeError(error);
      setEndpointError(safe);
      connectionLost(safe);
    } finally {
      setEndpointLoading(false);
    }
  }, [api, connectionLost]);

  const loadHumanizeSettings = useCallback(async (): Promise<void> => {
    if (api.id === null) return;
    setHumanizeLoading(true);
    try {
      const result = await api.getHumanizeSettings();
      setHumanizeSettings(result);
      setHumanizeForm(result.humanize);
      setHumanizeError(null);
    } catch (error) {
      const safe = toSafeError(error);
      setHumanizeError(safe);
      connectionLost(safe);
    } finally {
      setHumanizeLoading(false);
    }
  }, [api, connectionLost]);

  const loadTaskConfig = useCallback(async (): Promise<void> => {
    if (api.id === null) return;
    try {
      const config = await api.getTaskConfig();
      setTaskConfig(config);
      setConcurrency(config.concurrency);
    } catch (error) {
      const safe = toSafeError(error);
      setTasksError(safe);
      connectionLost(safe);
    }
  }, [api, connectionLost]);

  const refreshSchedules = useCallback(
    async (force = false): Promise<void> => {
      if (api.id === null) return;
      if (force) setSchedulesLoading(true);
      try {
        const result = await api.listSchedules();
        setSchedules(result.items);
        setSchedulesError(null);
      } catch (error) {
        const safe = toSafeError(error);
        setSchedulesError(safe);
        connectionLost(safe);
      } finally {
        if (force) setSchedulesLoading(false);
      }
    },
    [api, connectionLost],
  );

  const refreshTasks = useCallback(
    async (force = false): Promise<void> => {
      if (api.id === null) return;
      if (force) setTasksLoading(true);
      try {
        const result = await api.listTasks({ limit: 100 });
        const previous = taskStatusRef.current;
        const nextStatus = new Map<string, { status: string; items: Map<number, string> }>();
        const newLogs: Array<{ level: LogLevel; text: string }> = [];
        const isActive = (status: string): boolean => status === 'queued' || status === 'running';
        for (const run of result.items) {
          const before = previous.get(run.run_id);
          const items = new Map<number, string>();
          for (const item of run.items) {
            const previousItem = before?.items.get(item.item_index);
            if (before !== undefined && previousItem !== item.status) {
              if (item.status === 'running') {
                newLogs.push({
                  level: 'info',
                  text: tRef.current('auto.logs.runItemStarted', {
                    device: item.target_name,
                    name: run.name,
                  }),
                });
              } else if (item.status === 'passed') {
                newLogs.push({
                  level: 'success',
                  text: tRef.current('auto.logs.runItemDone', {
                    device: item.target_name,
                    name: run.name,
                  }),
                });
              } else if (item.status === 'failed') {
                newLogs.push({
                  level: 'error',
                  text: tRef.current('auto.logs.runItemFailed', {
                    device: item.target_name,
                    name: run.name,
                    error: item.error_code ?? item.finish_reason ?? 'failed',
                  }),
                });
              } else if (item.status === 'cancelled') {
                newLogs.push({
                  level: 'warn',
                  text: tRef.current('auto.logs.runItemCancelled', {
                    device: item.target_name,
                    name: run.name,
                  }),
                });
              }
            }
            items.set(item.item_index, item.status);
          }
          if (before !== undefined && before.status !== run.status) {
            if (!isActive(before.status) || !isActive(run.status)) {
              if (run.status === 'completed') {
                newLogs.push({
                  level: 'success',
                  text: tRef.current('auto.logs.runCompleted', { name: run.name }),
                });
              } else if (run.status === 'failed') {
                newLogs.push({
                  level: 'error',
                  text: tRef.current('auto.logs.runFailed', { name: run.name }),
                });
              } else if (run.status === 'cancelled') {
                newLogs.push({
                  level: 'warn',
                  text: tRef.current('auto.logs.runCancelled', { name: run.name }),
                });
              }
            }
          }
          nextStatus.set(run.run_id, { status: run.status, items });
        }
        const hadActive = [...previous.values()].some((entry) => isActive(entry.status));
        const hasActive = result.items.some((run) => isActive(run.status));
        taskStatusRef.current = nextStatus;
        tasksRef.current = result.items;
        setTasks(result.items);
        setTasksError(null);
        if (newLogs.length > 0) appendLogs(newLogs);
        // 任务终态才是新证据可读的时点；只在有活动任务全部结束的边沿刷新报告
        // 与计划状态，让 latest last_status/next_run_at 无需等待较慢的计划轮询。
        if (hadActive && !hasActive) {
          void refreshCases(false);
          void refreshSchedules(false);
        }
      } catch (error) {
        const safe = toSafeError(error);
        setTasksError(safe);
        connectionLost(safe);
      } finally {
        if (force) setTasksLoading(false);
      }
    },
    [api, appendLogs, connectionLost, refreshCases, refreshSchedules],
  );

  useEffect(() => {
    if (phase !== 'ready') return;
    let stopped = false;
    void refreshTargets('loaded');
    void refreshCases(true);
    void loadCaseDefinitions();
    void loadTaskConfig();
    void refreshTasks(true);
    void refreshSchedules(true);
    const targetTimer = window.setInterval(() => {
      if (!stopped) void refreshTargets('silent');
    }, 3_000);
    // 从其他标签页/窗口切回工作台时立即刷新一次，不再等下一个轮询周期；
    // 设备插拔/授权状态变化能在回到页面的一瞬间反映出来。
    const refreshOnVisible = (): void => {
      if (!stopped && document.visibilityState === 'visible') void refreshTargets('silent');
    };
    document.addEventListener('visibilitychange', refreshOnVisible);
    window.addEventListener('focus', refreshOnVisible);
    const caseTimer = window.setInterval(() => {
      if (!stopped) void refreshCases(false);
    }, 10_000);
    // 任务/计划状态由 Host 真实队列更新；轻量轮询只在页面存活时运行，
    // 有活动任务时加快到 1s，空闲时 5s，避免无谓的高频请求。
    let taskTimer: number | null = null;
    const scheduleTaskPoll = (): void => {
      if (stopped) return;
      const active = tasksRef.current.some((run) => run.status === 'queued' || run.status === 'running');
      taskTimer = window.setTimeout(
        () => {
          void refreshTasks(false).finally(scheduleTaskPoll);
        },
        active ? 1_000 : 5_000,
      );
    };
    scheduleTaskPoll();
    const scheduleTimer = window.setInterval(() => {
      if (!stopped) void refreshSchedules(false);
    }, 15_000);
    return () => {
      stopped = true;
      window.clearInterval(targetTimer);
      window.clearInterval(caseTimer);
      window.clearInterval(scheduleTimer);
      document.removeEventListener('visibilitychange', refreshOnVisible);
      window.removeEventListener('focus', refreshOnVisible);
      if (taskTimer !== null) window.clearTimeout(taskTimer);
    };
  }, [
    phase,
    refreshTargets,
    refreshCases,
    loadCaseDefinitions,
    loadTaskConfig,
    refreshTasks,
    refreshSchedules,
  ]);

  // 元素记忆页按目标与查询词加载；目标列表变化时自动校正已选目标。
  useEffect(() => {
    if (phase !== 'ready' || nav !== 'memories') return;
    const preferred =
      memoryTargetId === '__all__'
        ? '__all__'
        : memoryTargetId.length > 0 && targets.some((item) => item.target_id === memoryTargetId)
          ? memoryTargetId
          : (targets.find((item) => item.status === 'ready')?.target_id ??
            targets[0]?.target_id ??
            '__all__');
    if (preferred !== memoryTargetId) {
      setMemoryTargetId(preferred);
      return;
    }
    const timer = window.setTimeout(() => {
      void loadMemories(preferred, memoryQuery, memoryChannel);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [phase, nav, memoryTargetId, memoryQuery, memoryChannel, targets, loadMemories]);

  // 元素记忆页独立自动刷新：即使没有新的目标列表轮询，也能及时看到
  // 其他调用方（Agent/MCP）命中后的 hits、last_used_at 与刷新后的标签。
  // 编辑/删除保存期间暂停，避免用旧快照覆盖用户正在操作的视图。
  useEffect(() => {
    if (phase !== 'ready' || nav !== 'memories' || memoryTargetId.length === 0) return;
    const refresh = (): void => {
      if (document.visibilityState === 'hidden') return;
      if (memorySaving || memoryDeletingId !== null) return;
      void loadMemories(memoryTargetId, memoryQuery, memoryChannel);
    };
    const timer = window.setInterval(refresh, 5_000);
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [phase, nav, memoryTargetId, memoryQuery, memoryChannel, loadMemories, memorySaving, memoryDeletingId]);

  // 环境配置页进入时读取 DSH 本地模型目录与已保存绑定；保存后重新读取同一视图。
  useEffect(() => {
    if (phase !== 'ready' || nav !== 'settings') return;
    void loadModelSettings();
    void loadSafetyPolicy();
    void loadEndpointSettings();
    void loadHumanizeSettings();
  }, [phase, nav, loadModelSettings, loadSafetyPolicy, loadEndpointSettings, loadHumanizeSettings]);

  // 详情预览开始后刷新一次目标卡片，让分辨率/电量尽快补齐（Host 指标环
  // 的首个采样通常在预览启动后 1 秒内出现）；不等待常规轮询。
  useEffect(() => {
    if (phase !== 'ready' || detailTargetId === null || detailView === undefined) return;
    const timer = window.setTimeout(() => {
      void refreshTargets('silent');
    }, 1_200);
    return () => window.clearTimeout(timer);
  }, [phase, detailTargetId, detailView !== undefined, refreshTargets]);

  // Keep selected IDs in sync after auto-dedup/target removal.
  useEffect(() => {
    const ids = new Set(targets.map((item) => item.target_id));
    setSelectedIds((previous) => {
      const next = previous.filter((id) => ids.has(id));
      return next.length === previous.length ? previous : next;
    });
  }, [targets]);

  // Preview subscription/refresh loop for the single active detail or mirror target.
  useEffect(() => {
    if (phase !== 'ready' || api.id === null || previewTargetId === null || previewKey === null) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let subId: string | null = null;
    let version = 0;
    let reportedError = false;
    const interval = Math.max(
      180,
      Math.min(1_000, Math.round(1_000 / Math.max(0.2, connConfig?.thumbnail_fps ?? 8))),
    );
    const setIssue = (issue: PreviewIssue): void => {
      if (stopped) return;
      setPreviewIssues((previous) => ({ ...previous, [previewKey]: issue }));
    };
    const clearIssue = (): void => {
      setPreviewIssues((previous) => {
        if (!(previewKey in previous)) return previous;
        const next = { ...previous };
        delete next[previewKey];
        return next;
      });
    };
    const schedule = (): void => {
      if (stopped) return;
      timer = setTimeout(() => {
        void tick();
      }, interval);
    };
    const tick = async (): Promise<void> => {
      if (stopped) return;
      try {
        if (subId === null) {
          const opened = await api.subscribe(previewTargetId, previewMode, 1200);
          if (stopped) {
            void api.unsubscribe(opened.subscription_id);
            return;
          }
          subId = opened.subscription_id;
          version = opened.version;
          if (opened.view) {
            setViews((previous) => ({
              ...previous,
              [previewKey]: { ...opened.view!, subscription_id: subId! },
            }));
            clearIssue();
          } else {
            setIssue({ state: 'pending' });
          }
        } else {
          const refreshed = await api.refresh([subId]);
          if (stopped) return;
          const item = refreshed.items.find((entry) => entry.subscription_id === subId);
          if (item) {
            setViews((previous) => {
              const current = previous[previewKey];
              if (current && current.subscription_id === subId && item.version === version && !item.changed) {
                return previous;
              }
              return { ...previous, [previewKey]: { ...item.view, subscription_id: subId! } };
            });
            if (item.version !== version || item.changed || version === 0) {
              version = item.version;
            }
            clearIssue();
            reportedError = false;
          }
          const failure = refreshed.errors.find((entry) => entry.subscription_id === subId);
          if (failure) {
            const code = failure.error.code;
            if (code === 'STALE_REF' || code === 'PERMISSION_DENIED' || code === 'SESSION_NOT_FOUND') {
              const staleId = subId;
              subId = null;
              version = 0;
              if (staleId !== null) void api.unsubscribe(staleId);
              setIssue({ state: 'pending' });
            } else if (code === 'STABILITY_TIMEOUT' || code === 'FRAME_STALE') {
              setIssue({ state: 'pending' });
            } else {
              setIssue({ state: 'error', error: failure.error });
              if (!reportedError) {
                reportedError = true;
                appendLog(
                  'error',
                  tRef.current('auto.logs.previewError', {
                    device: previewTarget?.target_id ?? previewTargetId,
                    error: errorSummary(tRef.current, failure.error),
                  }),
                );
              }
            }
          }
        }
      } catch (error) {
        if (stopped) return;
        const safe = toSafeError(error);
        if (connectionLost(safe)) return;
        const recoverableOpen =
          safe.code === 'STABILITY_TIMEOUT' ||
          safe.code === 'FRAME_STALE' ||
          safe.code === 'SESSION_NOT_FOUND';
        setIssue(recoverableOpen ? { state: 'pending' } : { state: 'error', error: safe });
        if (!recoverableOpen && !reportedError) {
          reportedError = true;
          appendLog(
            'error',
            tRef.current('auto.logs.previewError', {
              device: previewTarget?.target_id ?? previewTargetId,
              error: errorSummary(tRef.current, safe),
            }),
          );
        }
      } finally {
        if (!stopped) schedule();
      }
    };
    void tick();
    return () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      setViews((previous) => {
        if (!(previewKey in previous)) return previous;
        const next = { ...previous };
        delete next[previewKey];
        return next;
      });
      if (subId !== null) void api.unsubscribe(subId);
    };
    // previewTarget is used only for display name in error logs; subscribing is keyed by ID/mode.
  }, [
    phase,
    api,
    previewTargetId,
    previewKey,
    previewMode,
    previewRetryNonce,
    connConfig?.thumbnail_fps,
    appendLog,
    connectionLost,
  ]);

  const loadLeaseState = useCallback(
    async (targetId: string): Promise<void> => {
      try {
        const info = await api.leases(targetId);
        setLeases(info.leases);
        setAllowShared(info.allow_shared_writes);
      } catch {
        // 租约是辅助状态：无附件/读取暂时失败时保留空列表，操作仍由 Host 严格校验。
      }
    },
    [api],
  );

  const targetNameById = useCallback((targetId: string): string => {
    const found = targetsRef.current.find((item) => item.target_id === targetId);
    return found ? deviceDisplayName(found) : targetId;
  }, []);

  /**
   * 退出详情后的权威清理：先释放本页自己托管的租约，再释放控制附件。
   * 仍在收尾的在途动作可能短暂返回 LEASE_CONFLICT，因此有界重试；连接已关闭时
   * 由 Host 的 disconnect 统一撤销，本函数不再发失效请求。
   */
  const cleanupManagedLease = useCallback(
    (targetId: string): void => {
      const managed = managedLeaseRef.current;
      if (managed === null || managed.targetId !== targetId) return;
      managedLeaseRef.current = null;
      const leaseId = managed.leaseId;
      if (api.id === null) return;
      void (async () => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (api.id === null) return;
          try {
            await api.releaseLease(leaseId);
          } catch {
            // 租约可能已过期/外部释放，也可能是动作尚在收尾；统一再尝试释放控制附件并按需重试。
          }
          if (api.id === null) return;
          try {
            await api.releaseControl(targetId);
            // 退出详情后立即刷新目标摘要，让总览状态及时从“受控中”恢复为空闲。
            void refreshTargets('silent');
            return;
          } catch (error) {
            const code = toSafeError(error).code;
            if (code === 'TARGET_NOT_FOUND' || code === 'NOT_FOUND') return;
            // 若本次租约还没释放成功，先继续重试释放；否则控制附件冲突也等待在途写结束。
          }
          if (attempt < 2) {
            await new Promise<void>((resolve) =>
              window.setTimeout(resolve, AUTO_LEASE_STORAGE_DEBOUNCE_MS * (attempt + 1)),
            );
          }
        }
      })();
    },
    [api, refreshTargets],
  );

  /**
   * 自动租约入口：先查询本连接是否已有自己的租约（例如页面同会话重挂载），
   * 没有才申请独占租约。epoch 在离开详情时递增，使迟到的申请结果立即释放而不泄漏。
   * background=true 用于失败后的退避重试：保留错误提示，不反复闪回“申请中”，
   * 相同错误也不重复刷日志；成功后才切回 held 并清除错误。
   */
  const ensureManagedLease = useCallback(
    async (targetId: string, epoch: number, opts: { background?: boolean } = {}): Promise<void> => {
      if (api.id === null || autoLeasePausedRef.current || leaseOperationRef.current) return;
      leaseOperationRef.current = true;
      const background = opts.background === true;
      if (!background) {
        setAutoLeaseStatus('acquiring');
        setAutoLeaseError(null);
      }
      try {
        const info = await api.leases(targetId);
        if (api.id === null || autoLeasePausedRef.current || autoLeaseEpochRef.current !== epoch) {
          return;
        }
        let own = info.leases.find(
          (entry) => entry.mine === true && typeof entry.lease_id === 'string' && entry.lease_id.length > 0,
        );
        let newlyAcquired = false;
        if (own?.lease_id === undefined) {
          // 后台退避重试不再重复记录“正在申请”，避免等待用户切回允许应用时刷屏。
          if (!background) {
            appendLog(
              'info',
              tRef.current('auto.logs.leaseAutoAcquiring', { device: targetNameById(targetId) }),
            );
          }
          const created = await api.acquireLease(targetId, 'exclusive', LEASE_TTL_MS);
          own = created;
          newlyAcquired = true;
        }
        const leaseId = own.lease_id;
        if (typeof leaseId !== 'string') return;
        if (api.id === null || autoLeasePausedRef.current || autoLeaseEpochRef.current !== epoch) {
          // 用户已退出详情或主动释放；刚拿到的租约必须立刻归还，不能留在后台占住设备。
          if (newlyAcquired) void api.releaseLease(leaseId).catch(() => undefined);
          return;
        }
        managedLeaseRef.current = { targetId, leaseId };
        // 申请/接管成功即复位重试状态；后续由 25s 续期定时器接管。
        autoLeaseRetryAtRef.current = 0;
        autoLeaseRetryDelayRef.current = LEASE_AUTO_RETRY_TICK_MS;
        autoLeaseErrorKeyRef.current = null;
        setAutoLeaseStatus('held');
        setAutoLeaseError(null);
        await loadLeaseState(targetId);
        await refreshTargets('silent');
        if (newlyAcquired) {
          appendLog(
            'success',
            tRef.current('auto.logs.leaseAutoAcquired', { device: targetNameById(targetId) }),
          );
          setNotice({ kind: 'success', text: tRef.current('actions.done.leaseAcquired') });
        }
      } catch (error) {
        if (api.id === null || autoLeaseEpochRef.current !== epoch) return;
        const safe = toSafeError(error);
        const reason = String(safe.details?.reason ?? '');
        const blockedPackage = String(safe.details?.package ?? '');
        const errorKey = `${safe.code}:${safe.message}:${reason}:${blockedPackage}`;
        // 相同失败在后台退避重试期间保持原错误横幅，不重复触发渲染与日志；
        // 错误变化（例如从白名单拒绝变为租约冲突）时立即更新为最新原因。
        if (!background || autoLeaseErrorKeyRef.current !== errorKey) {
          setAutoLeaseError(safe);
          setAutoLeaseStatus('error');
          appendLog(
            'error',
            tRef.current('auto.logs.leaseAutoFailed', {
              device: targetNameById(targetId),
              error: errorSummary(tRef.current, safe),
            }),
          );
        }
        autoLeaseErrorKeyRef.current = errorKey;
        if (shouldAutoRetryLease(safe)) {
          autoLeaseRetryAtRef.current = Date.now() + autoLeaseRetryDelayRef.current;
          autoLeaseRetryDelayRef.current = Math.min(
            LEASE_AUTO_RETRY_MAX_MS,
            autoLeaseRetryDelayRef.current * 2,
          );
        } else {
          autoLeaseRetryAtRef.current = 0;
        }
      } finally {
        leaseOperationRef.current = false;
      }
    },
    [api, appendLog, loadLeaseState, refreshTargets, targetNameById],
  );

  /** 定期续期；若外部释放/过期导致续期失败，清除旧记录后重新申请一次。 */
  const renewManagedLease = useCallback(
    async (targetId: string, epoch: number): Promise<void> => {
      if (api.id === null || autoLeasePausedRef.current || leaseOperationRef.current) return;
      const managed = managedLeaseRef.current;
      if (managed === null || managed.targetId !== targetId) return;
      if (autoLeaseEpochRef.current !== epoch) return;
      leaseOperationRef.current = true;
      let lost = false;
      try {
        await api.renewLease(managed.leaseId, LEASE_TTL_MS);
        if (api.id === null || autoLeaseEpochRef.current !== epoch || autoLeasePausedRef.current) return;
        await loadLeaseState(targetId);
      } catch {
        lost = true;
      } finally {
        leaseOperationRef.current = false;
      }
      if (lost && api.id !== null && !autoLeasePausedRef.current && autoLeaseEpochRef.current === epoch) {
        if (managedLeaseRef.current?.leaseId === managed.leaseId) managedLeaseRef.current = null;
        await ensureManagedLease(targetId, epoch);
      }
    },
    [api, ensureManagedLease, loadLeaseState],
  );

  useEffect(() => {
    if (phase !== 'ready' || detailTargetId === null || api.id === null) {
      autoLeaseEpochRef.current += 1;
      managedLeaseRef.current = null;
      autoLeasePausedRef.current = false;
      autoLeaseRetryAtRef.current = 0;
      autoLeaseRetryDelayRef.current = LEASE_AUTO_RETRY_TICK_MS;
      autoLeaseErrorKeyRef.current = null;
      setAutoLeaseStatus('idle');
      setAutoLeaseError(null);
      return;
    }
    const targetId = detailTargetId;
    const epoch = autoLeaseEpochRef.current + 1;
    autoLeaseEpochRef.current = epoch;
    autoLeasePausedRef.current = false;
    managedLeaseRef.current = null;
    autoLeaseRetryAtRef.current = 0;
    autoLeaseRetryDelayRef.current = LEASE_AUTO_RETRY_TICK_MS;
    autoLeaseErrorKeyRef.current = null;
    setAutoLeaseError(null);
    void ensureManagedLease(targetId, epoch);
    const timer = window.setInterval(() => {
      void renewManagedLease(targetId, epoch);
    }, LEASE_RENEW_INTERVAL_MS);
    // 首次自动申请失败后 managedLeaseRef 为空，只有续期定时器会一直空转，
    // 设备切回白名单应用或占用方释放后仍永远停在错误态。独立退避重试只在
    // 未主动释放、当前没有托管租约且到达重试时刻时重新走 ensure（内部仍
    // 完整校验白名单/租约/附件），成功后恢复常规 25s 续期。
    const retryTimer = window.setInterval(() => {
      if (autoLeasePausedRef.current || leaseOperationRef.current) return;
      if (managedLeaseRef.current !== null) return;
      const retryAt = autoLeaseRetryAtRef.current;
      if (retryAt === 0 || Date.now() < retryAt) return;
      autoLeaseRetryAtRef.current = 0;
      void ensureManagedLease(targetId, epoch, { background: true });
    }, LEASE_AUTO_RETRY_TICK_MS);
    return () => {
      window.clearInterval(timer);
      window.clearInterval(retryTimer);
      if (autoLeaseEpochRef.current === epoch) autoLeaseEpochRef.current += 1;
      cleanupManagedLease(targetId);
    };
  }, [phase, detailTargetId, api, ensureManagedLease, renewManagedLease, cleanupManagedLease]);

  useEffect(() => {
    if (phase !== 'ready' || detailTargetId === null || api.id === null) {
      setLeases([]);
      setSharedOptIn(false);
      return;
    }
    setLeases([]);
    void loadLeaseState(detailTargetId);
    const timer = window.setInterval(() => {
      void loadLeaseState(detailTargetId);
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [phase, detailTargetId, api, loadLeaseState]);

  useEffect(() => {
    logEndRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [logs.length]);

  useEffect(() => {
    if (notice === null) return;
    const timer = window.setTimeout(() => setNotice(null), 3_600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (detailTargetId === null) {
      setPickedElement(null);
      setInputText('');
      return;
    }
    setPickedElement(null);
    setInputText('');
    setSharedOptIn(false);
    setZoom(1);
    setRotation(0);
    setExpandedChart(null);
    setDetailTab('elements');
    setTouchFeedback(null);
    setLeases([]);
    setInspectMode(false);
    setInspectedPoint(null);
    setInspectError(null);
    setTerminalCommand('');
    setTerminalEntries([]);
    setTreeSearch('');
    setSelectedTreeNodeIndex(null);
    setTreeCollapsed(new Set());
    setCopiedKey(null);
    setPerformance(null);
    setPerformanceError(null);
    setPerformanceLoading(false);
  }, [detailTargetId]);

  useEffect(() => {
    if (copiedKey === null) return;
    const timer = window.setTimeout(() => setCopiedKey(null), 1_600);
    return () => window.clearTimeout(timer);
  }, [copiedKey]);

  useEffect(() => {
    try {
      window.localStorage.setItem(DENSITY_STORAGE_KEY, interfaceDensity);
    } catch {
      // 存储不可用时仍应用当前会话密度，不影响操作。
    }
  }, [interfaceDensity]);

  const loadPerformance = useCallback(
    async (targetId: string, windowMs: number, silent: boolean): Promise<void> => {
      const requestId = performanceReqRef.current + 1;
      performanceReqRef.current = requestId;
      if (!silent) setPerformanceLoading(true);
      try {
        const result = await api.devicePerformance(targetId, windowMs);
        if (performanceReqRef.current !== requestId) return;
        setPerformance(result);
        setPerformanceError(null);
      } catch (error) {
        if (performanceReqRef.current !== requestId) return;
        const safe = toSafeError(error);
        setPerformanceError(safe);
        if (connectionLost(safe)) return;
      } finally {
        if (performanceReqRef.current === requestId) setPerformanceLoading(false);
      }
    },
    [api, connectionLost],
  );

  useEffect(() => {
    if (phase !== 'ready' || detailTargetId === null || api.id === null || detailTab !== 'info') {
      return;
    }
    void loadPerformance(detailTargetId, performanceWindowMs, false);
    // 性能只在设备信息标签可见时按 3 秒刷新；后台读 ring 快照，不触发适配器采样。
    const timer = window.setInterval(() => {
      void loadPerformance(detailTargetId, performanceWindowMs, true);
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [phase, detailTargetId, api, detailTab, performanceWindowMs, loadPerformance]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      if (mirrorTargetId !== null) {
        setMirrorTargetId(null);
      } else if (zoomed !== null) {
        setZoomed(null);
      } else if (remoteOpen) {
        setRemoteOpen(false);
      } else if (evidenceOpen) {
        setEvidenceOpen(false);
      } else if (memoryEditor !== null) {
        setMemoryEditor(null);
        setMemoryFormError(null);
      } else if (caseEditor !== null) {
        setCaseEditor(null);
        setCaseEditorError(null);
      } else if (logsOpen) {
        setLogsOpen(false);
      } else if (detailTargetId !== null) {
        setDetailTargetId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mirrorTargetId, detailTargetId, zoomed, remoteOpen, evidenceOpen, memoryEditor, caseEditor, logsOpen]);

  const readyTargets = targets.filter((target) => target.status === 'ready');
  // 使用服务端时间基准计算“今日/近 7 天”，避免 Host 与浏览器时钟偏差
  // （以及测试假时钟）把用例错分到其他日期。
  const nowMs =
    connectInfo !== null
      ? connectInfo.server_time_ms + Math.max(0, Date.now() - connectWallRef.current)
      : Date.now();
  const selectedSet = new Set(selectedIds);
  const selectedTargets = targets.filter((target) => selectedSet.has(target.target_id));
  const selectedReadyTargets = selectedTargets.filter((target) => target.status === 'ready');
  const activeTaskByTarget = new Map<string, { run: TaskRunView; item: TaskItemView }>();
  const activeEntries: Array<{ run: TaskRunView; item: TaskItemView }> = [];
  for (const run of tasks) {
    if (run.status !== 'queued' && run.status !== 'running') continue;
    for (const item of run.items) {
      if (item.status !== 'running' && item.status !== 'queued') continue;
      activeTaskByTarget.set(item.target_id, { run, item });
      activeEntries.push({ run, item });
    }
  }
  const statusOfTarget = (target: TargetCard): DeviceStatus => {
    if (activeTaskByTarget.has(target.target_id)) return 'running';
    if (target.status !== 'ready') return 'offline';
    if (target.health === 'degraded' || target.health === 'unavailable') return 'fault';
    // 有效租约代表设备正被某个控制者占用；本页刚授予/待列表刷新的租约也立即体现，
    // 不能因目标列表的 active_leases 尚未回读而错误显示为空闲。
    if ((target.active_leases ?? 0) > 0 || (target.target_id === detailTargetId && leases.length > 0)) {
      return 'leased';
    }
    return 'idle';
  };
  const filterCounts: Record<'all' | DeviceStatus, number> = {
    all: targets.length,
    idle: 0,
    leased: 0,
    running: 0,
    fault: 0,
    offline: 0,
  };
  for (const target of targets) filterCounts[statusOfTarget(target)] += 1;
  const runningTaskCount = activeEntries.filter((entry) => entry.item.status === 'running').length;
  const queuedTaskCount = activeEntries.length - runningTaskCount;
  const hasActiveTasks = activeEntries.length > 0;
  const searchLower = search.trim().toLowerCase();
  const matchesSearch = (values: Array<string | null | undefined>): boolean =>
    searchLower.length === 0 ||
    values.some((value) => typeof value === 'string' && value.toLowerCase().includes(searchLower));
  const visibleTargets = targets.filter(
    (target) =>
      (filter === 'all' || statusOfTarget(target) === filter) &&
      matchesSearch([
        deviceDisplayName(target),
        target.target_id,
        target.display_name,
        target.kind,
        target.transport,
        target.model,
        ...(target.alternate_transports ?? []),
      ]),
  );
  const aggregate = aggregateCaseStats(cases, nowMs);
  const buckets = buildDailyBuckets(cases, nowMs);
  const maxBucket = Math.max(1, ...buckets.map((bucket) => bucket.total));
  const sortedCases = [...cases].sort(
    (a, b) => (toEpochMs(b.started_at) ?? 0) - (toEpochMs(a.started_at) ?? 0),
  );
  const visibleCases = sortedCases.filter((item) =>
    matchesSearch([item.case_name_safe, item.case_id, item.status]),
  );
  const visibleRuns = tasks.filter((run) =>
    matchesSearch([run.name, run.source_name, ...run.items.map((item) => item.target_name)]),
  );
  const elementHint = (element: PreviewElement): Record<string, unknown> => ({
    ...(element.role !== undefined ? { role: element.role } : {}),
    ...(element.name !== undefined ? { name: element.name } : {}),
    ...(element.text !== undefined ? { text: element.text } : {}),
    ...(element.bounds !== undefined ? { bounds: { ...element.bounds } } : {}),
  });

  const elementBoxStyle = (bounds: Rect): Record<string, string> => {
    if (!detailView) return {};
    const width = detailView.live?.width ?? detailView.capture_width ?? detailView.image.width;
    const height = detailView.live?.height ?? detailView.capture_height ?? detailView.image.height;
    if (width <= 0 || height <= 0) return {};
    return {
      left: `${(bounds.x / width) * 100}%`,
      top: `${(bounds.y / height) * 100}%`,
      width: `${(bounds.w / width) * 100}%`,
      height: `${(bounds.h / height) * 100}%`,
    };
  };

  const reportError = (error: unknown, prefix = ''): void => {
    const safe = toSafeError(error);
    setNotice({ kind: 'error', error: safe });
    const detail = errorSummary(tRef.current, safe);
    appendLog('error', prefix.length > 0 ? `${prefix} · ${detail}` : detail);
  };

  const requestLease = (mode: 'exclusive' | 'shared'): void => {
    if (!detailTarget || busy !== null || leaseOperationRef.current) return;
    const target = detailTarget;
    const name = deviceDisplayName(target);
    const epoch = autoLeaseEpochRef.current;
    autoLeasePausedRef.current = false;
    autoLeaseRetryAtRef.current = 0;
    autoLeaseRetryDelayRef.current = LEASE_AUTO_RETRY_TICK_MS;
    autoLeaseErrorKeyRef.current = null;
    leaseOperationRef.current = true;
    setBusy('lease');
    void (async () => {
      try {
        const created = await api.acquireLease(target.target_id, mode, LEASE_TTL_MS);
        if (api.id === null || autoLeaseEpochRef.current !== epoch) {
          // 请求返回时已离开详情：归还刚取得的租约，防止异步结果把设备锁在后台。
          void api.releaseLease(created.lease_id).catch(() => undefined);
          return;
        }
        managedLeaseRef.current = { targetId: target.target_id, leaseId: created.lease_id };
        autoLeaseRetryAtRef.current = 0;
        autoLeaseRetryDelayRef.current = LEASE_AUTO_RETRY_TICK_MS;
        autoLeaseErrorKeyRef.current = null;
        setAutoLeaseStatus('held');
        setAutoLeaseError(null);
        await loadLeaseState(target.target_id);
        await refreshTargets('silent');
        setSharedOptIn(false);
        appendLog(
          'success',
          tRef.current('auto.actions.leaseAcquired', {
            device: name,
            leaseMode: tRef.current(`leases.mode.${mode}`),
          }),
        );
        setNotice({ kind: 'success', text: tRef.current('actions.done.leaseAcquired') });
      } catch (error) {
        const safe = toSafeError(error);
        setAutoLeaseError(safe);
        setAutoLeaseStatus('error');
        if (shouldAutoRetryLease(safe)) {
          autoLeaseRetryAtRef.current = Date.now() + autoLeaseRetryDelayRef.current;
          autoLeaseRetryDelayRef.current = Math.min(
            LEASE_AUTO_RETRY_MAX_MS,
            autoLeaseRetryDelayRef.current * 2,
          );
        } else {
          autoLeaseRetryAtRef.current = 0;
        }
        autoLeaseErrorKeyRef.current = `${safe.code}:${safe.message}:${String(safe.details?.reason ?? '')}:${String(safe.details?.package ?? '')}`;
        setNotice({ kind: 'error', error: safe });
        appendLog(
          'error',
          tRef.current('auto.logs.leaseFailed', { error: errorSummary(tRef.current, safe) }),
        );
      } finally {
        leaseOperationRef.current = false;
        setBusy(null);
      }
    })();
  };

  const renewLease = (): void => {
    if (!detailTarget || !ownLease?.lease_id || leaseOperationRef.current) return;
    const target = detailTarget;
    const leaseId = ownLease.lease_id;
    const name = deviceDisplayName(target);
    const epoch = autoLeaseEpochRef.current;
    leaseOperationRef.current = true;
    setBusy('lease');
    void (async () => {
      try {
        await api.renewLease(leaseId, LEASE_TTL_MS);
        if (api.id === null || autoLeaseEpochRef.current !== epoch) return;
        autoLeasePausedRef.current = false;
        managedLeaseRef.current = { targetId: target.target_id, leaseId };
        autoLeaseRetryAtRef.current = 0;
        autoLeaseRetryDelayRef.current = LEASE_AUTO_RETRY_TICK_MS;
        autoLeaseErrorKeyRef.current = null;
        setAutoLeaseStatus('held');
        await loadLeaseState(target.target_id);
        appendLog('success', tRef.current('auto.actions.leaseRenewed', { device: name }));
        setNotice({ kind: 'success', text: tRef.current('actions.done.leaseRenewed') });
      } catch (error) {
        reportError(error, name);
      } finally {
        leaseOperationRef.current = false;
        setBusy(null);
      }
    })();
  };

  const releaseLease = (): void => {
    if (!detailTarget || !ownLease?.lease_id || leaseOperationRef.current) return;
    const target = detailTarget;
    const leaseId = ownLease.lease_id;
    const name = deviceDisplayName(target);
    // 主动释放后暂停自动续期与自动重申请，直到用户手动重新获取或重新进入详情。
    autoLeasePausedRef.current = true;
    autoLeaseRetryAtRef.current = 0;
    autoLeaseErrorKeyRef.current = null;
    leaseOperationRef.current = true;
    setBusy('lease');
    void (async () => {
      try {
        await api.releaseLease(leaseId);
        if (managedLeaseRef.current?.leaseId === leaseId) managedLeaseRef.current = null;
        setAutoLeaseStatus('paused');
        setAutoLeaseError(null);
        await loadLeaseState(target.target_id);
        await refreshTargets('silent');
        appendLog('success', tRef.current('auto.actions.leaseReleased', { device: name }));
        setNotice({ kind: 'success', text: tRef.current('actions.done.leaseReleased') });
      } catch (error) {
        // 释放失败时恢复托管，避免一台仍由本页持有的设备在后台失去自动续期。
        autoLeasePausedRef.current = false;
        setAutoLeaseStatus(managedLeaseRef.current !== null ? 'held' : 'error');
        reportError(error, name);
      } finally {
        leaseOperationRef.current = false;
        setBusy(null);
      }
    })();
  };

  const releaseControl = (): void => {
    if (!detailTarget || busy !== null || leaseOperationRef.current) return;
    const target = detailTarget;
    const name = deviceDisplayName(target);
    // 释放控制附件也是用户主动断开控制：阻止自动租约立刻把设备重新接管。
    autoLeasePausedRef.current = true;
    autoLeaseRetryAtRef.current = 0;
    autoLeaseErrorKeyRef.current = null;
    leaseOperationRef.current = true;
    setBusy('lease');
    void (async () => {
      try {
        await api.releaseControl(target.target_id);
        managedLeaseRef.current = null;
        setAutoLeaseStatus('paused');
        setAutoLeaseError(null);
        setLeases([]);
        await refreshTargets('silent');
        appendLog('success', tRef.current('auto.actions.controlReleased', { device: name }));
        setNotice({ kind: 'success', text: tRef.current('actions.done.controlReleased') });
      } catch (error) {
        autoLeasePausedRef.current = false;
        reportError(error, name);
      } finally {
        leaseOperationRef.current = false;
        setBusy(null);
      }
    })();
  };

  const retryAutoLease = (): void => {
    if (!detailTarget || api.id === null || leaseOperationRef.current) return;
    autoLeasePausedRef.current = false;
    autoLeaseRetryAtRef.current = 0;
    autoLeaseRetryDelayRef.current = LEASE_AUTO_RETRY_TICK_MS;
    autoLeaseErrorKeyRef.current = null;
    setAutoLeaseError(null);
    void ensureManagedLease(detailTarget.target_id, autoLeaseEpochRef.current);
  };

  /**
   * 设备页白名单拦截的一键修复：只把当前被拒绝的前台包追加到对应终端白名单，
   * 保留其余终端与黑白名单；黑名单优先，绝不通过快捷操作绕过显式拒绝。
   * 保存成功后立即重新申请自动租约，用户无需跳转环境配置或刷新页面。
   */
  const allowBlockedPackageAndRetry = (): void => {
    if (!detailTarget || api.id === null || quickWhitelistBusy) return;
    const reason = autoLeaseError?.details?.reason;
    const pkg = typeof autoLeaseError?.details?.package === 'string' ? autoLeaseError.details.package : '';
    if (
      autoLeaseError?.code !== 'PERMISSION_DENIED' ||
      reason !== 'package_not_allowed' ||
      pkg.length === 0
    ) {
      return;
    }
    const terminal: SafetyTerminal =
      detailTarget.kind === 'ios' ? 'ios' : detailTarget.kind === 'web' ? 'web' : 'android';
    if (terminal === 'web') return;
    setQuickWhitelistBusy(true);
    setQuickWhitelistError(null);
    void (async () => {
      try {
        // 读取服务端最新策略而不是使用可能未加载/已过期的本地设置页草稿。
        const policy = await api.getSafetyPolicy();
        if (api.id === null) return;
        const currentTerminal = policy.terminals[terminal];
        if (currentTerminal.blacklist.includes(pkg)) {
          const blocked: SafeError = {
            code: 'PERMISSION_DENIED',
            message: tRef.current('leases.autoAllowBlacklisted', { package: pkg }),
            retryable: false,
            details: { reason: 'package_blacklisted', package: pkg },
          };
          setQuickWhitelistError(blocked);
          setNotice({ kind: 'error', error: blocked });
          return;
        }
        if (currentTerminal.whitelist.length === 0) {
          // 旧错误提示可能滞后于环境设置：服务端白名单已被清空为无限制时
          // 不应再追加单项（那会把无限制收紧为仅此包），直接重试自动租约。
          setQuickWhitelistError(null);
          retryAutoLease();
          return;
        }
        if (!currentTerminal.whitelist.includes(pkg)) {
          const terminals = cloneSafetyTerminals(policy.terminals);
          terminals[terminal] = {
            ...terminals[terminal],
            whitelist: [...new Set([...terminals[terminal].whitelist, pkg])].sort(),
          };
          const saved = await api.saveSafetyPolicy({
            allow_system_keys: policy.allow_system_keys,
            terminals,
          });
          if (api.id === null) return;
          applySafetyPolicyView(saved);
          const doneText = tRef.current('leases.autoAllowPackageDone', { package: pkg });
          setNotice({ kind: 'success', text: doneText });
          appendLog('success', doneText);
        }
        setQuickWhitelistError(null);
        // ensureManagedLease 会清除旧错误并在成功后恢复常规自动续期。
        retryAutoLease();
      } catch (error) {
        const safe = toSafeError(error);
        setQuickWhitelistError(safe);
        setNotice({ kind: 'error', error: safe });
        appendLog(
          'error',
          tRef.current('leases.autoAllowPackageFailed', {
            error: errorSummary(tRef.current, safe),
          }),
        );
      } finally {
        setQuickWhitelistBusy(false);
      }
    })();
  };

  const actWithLease = (body: Record<string, unknown>, actionLabel: string, after?: () => void): void => {
    // 屏幕操作可能连续点击或拖动；用同步门闩避免在 React 还未来得及应用
    // busy 状态前重复派发第二个设备写动作。
    if (!detailTarget || !ownLease?.lease_id || actionGateRef.current) return;
    const target = detailTarget;
    const leaseId = ownLease.lease_id;
    const name = deviceDisplayName(target);
    actionGateRef.current = true;
    setBusy('act');
    void (async () => {
      try {
        await api.act({
          target_id: target.target_id,
          lease_id: leaseId,
          wait: { stable: false },
          ...body,
          // 预览处于采集过渡帧时，Host 可以等待新的可执行静止帧后再派发；
          // 仅对明确标识为派发前失效的拒绝做安全重试，设备动作不会被重复发送。
          wait_static_ms: 3_000,
        });
        after?.();
        appendLog('success', tRef.current('auto.actions.sent', { device: name, action: actionLabel }));
        setNotice({ kind: 'success', text: tRef.current('actions.done.action') });
      } catch (error) {
        reportError(error, `${name} · ${actionLabel}`);
      } finally {
        actionGateRef.current = false;
        setBusy(null);
      }
    })();
  };

  // 调试会话的页面状态统一从这里写入：响应可能来自截图、DOM 检查、动作或导航，
  // 以服务端返回的 pages 为准；用户正在地址栏输入时保留草稿，不打断编辑。
  const applyDebugPages = (info: {
    page_id?: string | undefined;
    url?: string | undefined;
    pages?: DebugPageInfo[] | undefined;
  }): void => {
    const pages = info.pages;
    if (pages !== undefined && pages.length > 0) {
      setDebugPages(pages);
      const active = pages.find((page) => page.active === true);
      const activeId = active?.page_id ?? info.page_id ?? null;
      if (activeId !== null) setDebugPageId(activeId);
      const nextUrl = active?.url ?? info.url ?? '';
      if (nextUrl !== '' && !debugNavFocusedRef.current) setDebugNavUrl(nextUrl);
      return;
    }
    if (typeof info.page_id === 'string' && info.page_id !== '') setDebugPageId(info.page_id);
    if (typeof info.url === 'string' && info.url !== '' && !debugNavFocusedRef.current)
      setDebugNavUrl(info.url);
  };

  // 滚轮事件合并与节流：短时间内的多次滚动合并成一次 scroll 动作；调试动作
  // 尚未完成时保留累计值，待完成后由 finally 再次触发泵送，避免丢滚动或并发。
  const pumpDebugWheel = (): void => {
    const wheel = debugWheelRef.current;
    if (wheel.timer !== null) return;
    wheel.timer = window.setTimeout(() => {
      wheel.timer = null;
      const pending = debugWheelRef.current;
      if (pending.dx === 0 && pending.dy === 0) return;
      const dispatcher = debugDispatchRef.current;
      if (dispatcher === null) {
        pending.dx = 0;
        pending.dy = 0;
        return;
      }
      const started = dispatcher({
        action: 'scroll',
        x: Math.round(pending.x),
        y: Math.round(pending.y),
        delta_x: Math.max(-4000, Math.min(4000, Math.round(pending.dx))),
        delta_y: Math.max(-4000, Math.min(4000, Math.round(pending.dy))),
      });
      if (started) {
        pending.dx = 0;
        pending.dy = 0;
      } else if (debugSessionRef.current !== null) {
        // 当前有动作在途：下个短周期重试；会话已关闭时清空累计值避免空转。
        debugWheelPumpRef.current?.();
      } else {
        pending.dx = 0;
        pending.dy = 0;
      }
    }, 45);
  };
  debugWheelPumpRef.current = pumpDebugWheel;

  const refreshDebugSnapshot = async (sessionId: string, seq: number): Promise<boolean> => {
    const [shot, inspected] = await Promise.all([
      api.screenshotBrowserDebug({ session_id: sessionId }),
      api.inspectBrowserDebug({ session_id: sessionId }),
    ]);
    if (debugSnapshotSeqRef.current !== seq) return false;
    setDebugShot(`data:${shot.media_type};base64,${shot.data_base64}`);
    setDebugInspect({
      elements: inspected.elements,
      nodes: inspected.nodes,
      url: inspected.url,
      title: inspected.title,
      viewport: inspected.viewport,
      total_elements: inspected.total_elements,
      total_nodes: inspected.total_nodes,
      truncated: inspected.truncated,
    });
    applyDebugPages({ page_id: inspected.page_id, url: inspected.url, pages: inspected.pages });
    return true;
  };

  const actDebugThenRefresh = (body: DebugActBody): boolean => {
    if (debugSession === null || debugActionGateRef.current) return false;
    const sessionId = debugSession.session_id;
    debugActionGateRef.current = true;
    const seq = debugSnapshotSeqRef.current + 1;
    debugSnapshotSeqRef.current = seq;
    setDebugBusy(true);
    setDebugError(null);
    void (async () => {
      try {
        const acted = await api.actBrowserDebug({ session_id: sessionId, ...body });
        if (debugSnapshotSeqRef.current === seq) {
          applyDebugPages({ page_id: acted.page_id, url: acted.url, pages: acted.pages });
        }
        await refreshDebugSnapshot(sessionId, seq);
      } catch (error) {
        if (debugSnapshotSeqRef.current === seq) setDebugError(toSafeError(error));
      } finally {
        // 只有仍属于当前会话/请求代次的动作才释放门闩，防止关闭或重开后
        // 旧请求的 finally 误放行新会话的并发动作。
        if (debugSnapshotSeqRef.current === seq) {
          debugActionGateRef.current = false;
          setDebugBusy(false);
          debugWheelPumpRef.current?.();
        }
      }
    })();
    return true;
  };
  debugDispatchRef.current = actDebugThenRefresh;

  const navigateBrowserDebug = (
    op: 'goto' | 'back' | 'forward' | 'reload' | 'switch_page',
    options: { url?: string; page_id?: string } = {},
  ): boolean => {
    if (debugSession === null || debugActionGateRef.current) return false;
    const sessionId = debugSession.session_id;
    debugActionGateRef.current = true;
    const seq = debugSnapshotSeqRef.current + 1;
    debugSnapshotSeqRef.current = seq;
    setDebugBusy(true);
    setDebugError(null);
    setDebugNavNotice(null);
    void (async () => {
      try {
        const result = await api.navigateBrowserDebug({ session_id: sessionId, op, ...options });
        if (debugSnapshotSeqRef.current !== seq) return;
        applyDebugPages(result);
        if (result.navigation_status === 'timeout')
          setDebugNavNotice(tRef.current('auto.detail.browserNavTimeout'));
        else if (result.navigation_status === 'failed')
          setDebugNavNotice(tRef.current('auto.detail.browserNavFailed'));
        await refreshDebugSnapshot(sessionId, seq);
      } catch (error) {
        if (debugSnapshotSeqRef.current === seq) setDebugError(toSafeError(error));
      } finally {
        if (debugSnapshotSeqRef.current === seq) {
          debugActionGateRef.current = false;
          setDebugBusy(false);
          debugWheelPumpRef.current?.();
        }
      }
    })();
    return true;
  };

  const clickSelectedElement = (): void => {
    if (!selectedElementExecutable || selectedElementBounds === null) return;
    // 部分越界元素的可见区域可能只是原 bounds 的一角；取裁剪后区域中心，
    // 保证派发点落在截图与控件的交集内，而不是不可见的外扩区域。
    const bounds = selectedElementBounds;
    if (debugPreviewActive) {
      actDebugThenRefresh({
        action: 'click',
        x: Math.round(bounds.x + bounds.w / 2),
        y: Math.round(bounds.y + bounds.h / 2),
      });
      return;
    }
    actWithLease(
      {
        action: 'click',
        by: {
          type: 'point',
          x: Math.round(bounds.x + bounds.w / 2),
          y: Math.round(bounds.y + bounds.h / 2),
        },
      },
      tRef.current('actions.clickElement'),
    );
  };

  const inputIntoSelected = (mode: 'input' | 'set_text'): void => {
    if (!canAct) return;
    if (inputText.length === 0) return;
    const text = inputText;
    const inputable = selectedElement?.inputable === true;
    if (mode === 'set_text' && (!selectedElementExecutable || !inputable)) return;
    if (mode === 'input' && selectedElement !== undefined && (!selectedElementExecutable || !inputable))
      return;
    if (debugPreviewActive) {
      if (selectedElement !== undefined && typeof selectedElement.ref === 'string') {
        // 调试浏览器用 Playwright ref 填值，替换整个输入框内容并触发 input 事件。
        if (actDebugThenRefresh({ action: 'type', text, ref: selectedElement.ref })) setInputText('');
      } else if (selectedElement === undefined) {
        // 未选中元素时向当前焦点键入；用户可先点击黑区中的输入框，再使用输入面板。
        if (actDebugThenRefresh({ action: 'type', text })) setInputText('');
      }
      return;
    }
    actWithLease(
      {
        action: mode,
        ...(selectedElement !== undefined ? { element: elementHint(selectedElement) } : {}),
        params: { text },
      },
      tRef.current(mode === 'set_text' ? 'actions.set_text' : 'actions.input'),
      () => setInputText(''),
    );
  };

  const sendKey = (key: string): void => {
    if (debugPreviewActive) {
      // 面板键名使用小写语义名；Playwright 的按键名区分规范写法（Enter/Escape/Tab 等），
      // 在派发前做一次显式映射，音量键映射为方向键供网页滚动/拖动使用。
      const keyMap: Record<string, string> = {
        enter: 'Enter',
        delete: 'Delete',
        tab: 'Tab',
        escape: 'Escape',
        back: 'Escape',
        volume_up: 'ArrowUp',
        volume_down: 'ArrowDown',
      };
      const mapped = keyMap[key] ?? key;
      actDebugThenRefresh({ action: 'press', key: mapped });
      return;
    }
    actWithLease(
      { action: 'key', params: { key } },
      `${tRef.current('actions.keys')} · ${tRef.current(`actions.key.${key}`)}`,
    );
  };

  const sendKeyAction = (action: 'home' | 'back'): void => {
    if (debugPreviewActive) {
      // 调试浏览器没有 Android Home/Back：返回映射为浏览器历史后退，
      // Home 映射为键盘 Home（滚动到页首），让面板按钮语义可预期且无需租约。
      if (action === 'back') navigateBrowserDebug('back');
      else actDebugThenRefresh({ action: 'press', key: 'Home' });
      return;
    }
    actWithLease({ action }, tRef.current(`actions.key.${action}`));
  };

  /**
   * 将预览图上的一次指针事件换算为采集坐标；缩放/旋转后的变换可逆，
   * 操作与取色共用同一换算，避免两套坐标在旋转时不一致。
   */
  const capturePointFromEvent = (
    image: HTMLImageElement,
    clientX: number,
    clientY: number,
    clampToImage = false,
  ): { x: number; y: number; localX: number; localY: number } | null => {
    // 调试会话的画面尺寸来自真实调试浏览器 viewport；调试 stage 没有缩放/旋转，
    // 按渲染后图片矩形线性映射即可，不依赖自动化预览帧是否存在。
    if (debugPreviewActive) {
      const viewport = debugInspect?.viewport ?? debugSession?.viewport;
      if (viewport === undefined || viewport.width <= 0 || viewport.height <= 0) return null;
      const rect = image.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      let localX = clientX - rect.left;
      let localY = clientY - rect.top;
      if (clampToImage) {
        // 拖动滑动可能越过图片边界：起点/终点钳制到画面边缘，仍产生完整滚动距离。
        localX = Math.max(0, Math.min(rect.width, localX));
        localY = Math.max(0, Math.min(rect.height, localY));
      } else if (localX < 0 || localY < 0 || localX > rect.width || localY > rect.height) {
        return null;
      }
      return {
        x: (localX / rect.width) * viewport.width,
        y: (localY / rect.height) * viewport.height,
        localX,
        localY,
      };
    }
    if (!detailView) return null;
    const rect = image.getBoundingClientRect();
    const captureWidth = detailView.capture_width ?? detailView.image.width;
    const captureHeight = detailView.capture_height ?? detailView.image.height;
    return mapPreviewClientPoint({
      clientX,
      clientY,
      rectLeft: rect.left,
      rectTop: rect.top,
      rectWidth: rect.width,
      rectHeight: rect.height,
      clientWidth: image.clientWidth,
      clientHeight: image.clientHeight,
      zoom,
      rotation,
      captureWidth,
      captureHeight,
    });
  };

  /** 根据采集坐标选中最深层命中元素，让屏幕直接操作与元素列表保持同步。 */
  const selectElementAtPoint = (x: number, y: number): void => {
    let bestIndex = -1;
    let bestArea = Number.POSITIVE_INFINITY;
    for (let index = 0; index < detailElements.length; index += 1) {
      const element = detailElements[index]!;
      const bounds = element.bounds;
      if (bounds === undefined || element.visible === false || bounds.w <= 0 || bounds.h <= 0) continue;
      if (x < bounds.x || y < bounds.y || x > bounds.x + bounds.w || y > bounds.y + bounds.h) continue;
      const area = bounds.w * bounds.h;
      if (area <= bestArea) {
        bestArea = area;
        bestIndex = index;
      }
    }
    if (bestIndex >= 0) pickElement(bestIndex);
  };

  const clickPreviewPoint = (event: PreviewImageClick): void => {
    if (!previewActionable || !detailView) return;
    const point = capturePointFromEvent(event.currentTarget, event.clientX, event.clientY);
    if (point === null) return;
    // 操作模式的核心路径：预览图本身接收点击，不再被可点击 overlay 拦截；
    // 同时同步选中命中的元素，随后仍可用输入/按键面板继续精细控制。
    selectElementAtPoint(point.x, point.y);
    setTouchFeedback({ x: point.x, y: point.y, kind: 'tap' });
    actWithLease(
      { action: 'click', by: { type: 'point', x: point.x, y: point.y } },
      tRef.current('actions.clickPoint'),
    );
  };

  const performSwipe = (direction: 'up' | 'down'): void => {
    // 调试浏览器手势：按真实 viewport 高度生成中心滑动向量，桌面内核映射为
    // 滚轮滚动、触屏仿真设备通过 CDP 发送真实触摸滑动；不依赖自动化租约。
    if (debugPreviewActive && debugSession !== null) {
      const width = debugInspect?.viewport.width ?? debugSession.viewport.width;
      const height = debugInspect?.viewport.height ?? debugSession.viewport.height;
      if (width <= 0 || height <= 0) return;
      const x = Math.round(width / 2);
      const fromY = Math.round(height * (direction === 'up' ? 0.72 : 0.28));
      const toY = Math.round(height * (direction === 'up' ? 0.28 : 0.72));
      actDebugThenRefresh({
        action: 'swipe',
        from_x: x,
        from_y: fromY,
        to_x: x,
        to_y: toY,
        duration_ms: 260,
      });
      return;
    }
    // 静止帧失效时仍使用该目标最近一次真实捕获的宽高来生成上/下滑动比例；
    // 没有可用预览时退回目标卡片上的实时分辨率。两者都只是坐标生成依据，
    // 设备端是否越界由适配器按实时几何再次校验并拒绝，不伪造成功。
    const cachedDims = detailTarget ? lastCaptureDimsRef.current[detailTarget.target_id] : undefined;
    const fallbackWidth = detailTarget?.resolution?.width ?? cachedDims?.width;
    const fallbackHeight = detailTarget?.resolution?.height ?? cachedDims?.height;
    const width = detailView
      ? (detailView.live?.width ?? detailView.capture_width ?? detailView.image.width)
      : (fallbackWidth ?? 0);
    const height = detailView
      ? (detailView.live?.height ?? detailView.capture_height ?? detailView.image.height)
      : (fallbackHeight ?? 0);
    if (width <= 0 || height <= 0) {
      setNotice({ kind: 'error', text: tRef.current('actions.needScreenSize') });
      return;
    }
    const x = Math.round(width / 2);
    const fromY = Math.round(height * (direction === 'up' ? 0.75 : 0.25));
    const toY = Math.round(height * (direction === 'up' ? 0.25 : 0.75));
    actWithLease(
      {
        action: 'swipe',
        params: { from: { x, y: fromY }, to: { x, y: toY }, duration_ms: 320 },
      },
      tRef.current(direction === 'up' ? 'auto.detail.swipeUp' : 'auto.detail.swipeDown'),
    );
  };

  /**
   * 取色/检查模式：读取预览图当前像素并沿安全树的几何包含关系给出
   * 从外层容器到最内层节点的层级，不向设备派发任何动作。
   */
  const inspectPreviewPoint = (event: PreviewImageClick): void => {
    if (!detailView && !debugPreviewActive) return;
    const image = event.currentTarget;
    const point = capturePointFromEvent(image, event.clientX, event.clientY);
    if (point === null) return;
    const seq = debugPreviewActive
      ? debugSnapshotSeqRef.current
      : (detailView?.live?.seq ?? detailView?.seq ?? 0);
    try {
      const canvas = document.createElement('canvas');
      const fallbackWidth = debugPreviewActive
        ? detailCaptureWidth
        : (detailView?.capture_width ?? detailView?.image.width ?? 0);
      const fallbackHeight = debugPreviewActive
        ? detailCaptureHeight
        : (detailView?.capture_height ?? detailView?.image.height ?? 0);
      const naturalWidth = image.naturalWidth || fallbackWidth;
      const naturalHeight = image.naturalHeight || fallbackHeight;
      if (naturalWidth <= 0 || naturalHeight <= 0) {
        setInspectError(tRef.current('auto.detail.hierarchyEmpty'));
        return;
      }
      canvas.width = naturalWidth;
      canvas.height = naturalHeight;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (context === null) {
        setInspectError(tRef.current('auto.detail.hierarchyEmpty'));
        return;
      }
      context.drawImage(image, 0, 0, naturalWidth, naturalHeight);
      const pixelX = Math.max(
        0,
        Math.min(naturalWidth - 1, Math.floor((point.localX / image.clientWidth) * naturalWidth)),
      );
      const pixelY = Math.max(
        0,
        Math.min(naturalHeight - 1, Math.floor((point.localY / image.clientHeight) * naturalHeight)),
      );
      const [r, g, b] = context.getImageData(pixelX, pixelY, 1, 1).data;
      const hex = `#${[r ?? 0, g ?? 0, b ?? 0].map((value) => value.toString(16).padStart(2, '0')).join('')}`;
      const treeNodes =
        detailTreeNodes.length > 0
          ? detailTreeNodes
          : detailElements
              .filter((element) => element.bounds !== undefined)
              .map((element): PreviewTreeNode => ({
                ...(element.role !== undefined ? { role: element.role } : {}),
                ...(element.name !== undefined ? { name: element.name } : {}),
                ...(element.text !== undefined ? { text_masked: element.text } : {}),
                ...(element.bounds !== undefined ? { bounds_rounded: element.bounds } : {}),
                ...(element.visible !== undefined ? { visible: element.visible } : {}),
                ...(element.clickable !== undefined ? { clickable: element.clickable } : {}),
                ...(element.inputable !== undefined ? { inputable: element.inputable } : {}),
                ...(element.sensitive !== undefined ? { sensitive: element.sensitive } : {}),
              }));
      const areaOf = (node: PreviewTreeNode): number => {
        const bounds = node.bounds_rounded;
        return bounds === undefined ? 0 : Math.max(0, bounds.w * bounds.h);
      };
      const containing = treeNodes
        .filter((node) => {
          if (node.visible === false) return false;
          const bounds = node.bounds_rounded;
          if (bounds === undefined || bounds.w <= 0 || bounds.h <= 0) return false;
          return (
            point.x >= bounds.x &&
            point.y >= bounds.y &&
            point.x <= bounds.x + bounds.w &&
            point.y <= bounds.y + bounds.h
          );
        })
        .sort((left, right) => areaOf(right) - areaOf(left));
      // 按面积从大到小得到外层→内层；同面积重复节点去重，最多展示 24 层。
      const chain: PreviewTreeNode[] = [];
      const seen = new Set<string>();
      for (const node of containing) {
        const bounds = node.bounds_rounded!;
        const key = `${node.role ?? ''}|${previewTreeLabel(node)}|${bounds.x},${bounds.y},${bounds.w},${bounds.h}`;
        if (seen.has(key)) continue;
        seen.add(key);
        chain.push(node);
        if (chain.length >= 24) break;
      }
      const deepest = chain[chain.length - 1];
      setInspectedPoint({
        x: point.x,
        y: point.y,
        hex,
        color: `rgb(${r ?? 0}, ${g ?? 0}, ${b ?? 0})`,
        seq,
        ...(deepest !== undefined ? { node: deepest } : {}),
        chain,
      });
      setInspectError(null);
      // 同步选中元素列表中的最小命中控件，便于接着使用输入/点击按钮。
      if (deepest !== undefined) {
        const treeIndex = detailTreeNodes.indexOf(deepest);
        if (treeIndex >= 0) setSelectedTreeNodeIndex(treeIndex);
        const matchedIndex = detailElements.findIndex((element) => {
          const bounds = element.bounds;
          if (bounds === undefined) return false;
          return (
            bounds.x === deepest.bounds_rounded?.x &&
            bounds.y === deepest.bounds_rounded?.y &&
            bounds.w === deepest.bounds_rounded?.w &&
            bounds.h === deepest.bounds_rounded?.h
          );
        });
        if (matchedIndex >= 0) {
          const candidate = detailElements[matchedIndex]!;
          setPickedElement({
            ...candidate,
            ...(candidate.bounds !== undefined ? { bounds: { ...candidate.bounds } } : {}),
          });
        }
      }
    } catch {
      setInspectError(tRef.current('auto.detail.hierarchyEmpty'));
    }
  };

  const handleStagePointerDown = (event: StagePointerEvent): void => {
    if (event.button !== undefined && event.button !== 0) return;
    // 检查模式无需租约；手动操作只需要本页面租约，允许对失效/过渡中的预览
    // 继续点击或拖动，由后端按实时几何校验坐标。
    if (!inspectMode && !previewActionable && !debugPreviewActive) return;
    if (event.pointerId !== undefined) {
      try {
        event.currentTarget.setPointerCapture?.(event.pointerId);
      } catch {
        // 某些嵌入式 WebView 不支持 pointer capture；仍可完成普通点击。
      }
    }
    stagePointerRef.current = {
      clientX: event.clientX,
      clientY: event.clientY,
      pointerId: event.pointerId ?? null,
    };
  };

  const handleStagePointerUp = (event: StagePointerEvent): void => {
    const start = stagePointerRef.current;
    stagePointerRef.current = null;
    if (start !== null && event.pointerId !== undefined) {
      try {
        event.currentTarget.releasePointerCapture?.(event.pointerId);
      } catch {
        // 指针可能已被浏览器释放；不影响后续动作。
      }
    }
    if (start === null) return;
    const dx = event.clientX - start.clientX;
    const dy = event.clientY - start.clientY;
    if (inspectMode) {
      if (Math.hypot(dx, dy) < 12) inspectPreviewPoint(event);
      return;
    }
    // 内嵌调试浏览器：点击黑色区域直接换算到 Playwright 页面 viewport 坐标并派发鼠标点击，
    // 不依赖自动化租约；复用 actDebugThenRefresh 的请求序号与截图/DOM 刷新，
    // 防止轮询旧响应覆盖动作后的新状态。
    if (debugPreviewActive) {
      const distance = Math.hypot(dx, dy);
      if (detailCaptureWidth <= 0 || detailCaptureHeight <= 0) return;
      const maxX = Math.max(0, detailCaptureWidth - 1);
      const maxY = Math.max(0, detailCaptureHeight - 1);
      if (distance < 7) {
        const point = capturePointFromEvent(event.currentTarget, event.clientX, event.clientY);
        if (point === null) return;
        const x = Math.min(maxX, Math.max(0, Math.round(point.x)));
        const y = Math.min(maxY, Math.max(0, Math.round(point.y)));
        // 点击画面同时同步元素列表与结构树选中项，便于继续输入/按键。
        selectElementAtPoint(x, y);
        actDebugThenRefresh({ action: 'click', x, y });
        return;
      }
      // 按住拖动超过阈值视为滑动手势：桌面内核滚动页面、触屏仿真发送真实触摸滑动。
      // 起止坐标钳制在画面内，拖出边缘也能完成完整滚动距离。
      const from = capturePointFromEvent(event.currentTarget, start.clientX, start.clientY, true);
      const to = capturePointFromEvent(event.currentTarget, event.clientX, event.clientY, true);
      if (from === null || to === null) return;
      const fromX = Math.min(maxX, Math.max(0, Math.round(from.x)));
      const fromY = Math.min(maxY, Math.max(0, Math.round(from.y)));
      const toX = Math.min(maxX, Math.max(0, Math.round(to.x)));
      const toY = Math.min(maxY, Math.max(0, Math.round(to.y)));
      if (fromX === toX && fromY === toY) return;
      actDebugThenRefresh({
        action: 'swipe',
        from_x: fromX,
        from_y: fromY,
        to_x: toX,
        to_y: toY,
        duration_ms: Math.max(140, Math.min(520, Math.round(160 + distance))),
      });
      return;
    }
    if (!previewActionable || !detailView) return;
    if (Math.hypot(dx, dy) < 12) {
      clickPreviewPoint(event);
      return;
    }
    const from = capturePointFromEvent(event.currentTarget, start.clientX, start.clientY);
    const to = capturePointFromEvent(event.currentTarget, event.clientX, event.clientY);
    if (from === null || to === null) return;
    if (from.x === to.x && from.y === to.y) return;
    setTouchFeedback({ x: to.x, y: to.y, kind: 'swipe' });
    // 鼠标/触摸拖动直接映射为屏幕滑动手势，仍经同一租约与 ActionService 派发。
    actWithLease(
      {
        action: 'swipe',
        params: {
          from: { x: from.x, y: from.y },
          to: { x: to.x, y: to.y },
          duration_ms: Math.max(180, Math.min(800, Math.round(240 + Math.hypot(dx, dy)))),
        },
      },
      tRef.current('auto.detail.screenSwipe'),
    );
  };

  const memoryIdentity = (item: Pick<MemoryItemView, 'memory_key' | 'context_hash'>): string =>
    `${item.memory_key}\u0000${item.context_hash}`;

  const openMemoryEditor = (item?: MemoryItemView): void => {
    const target = targets.find((candidate) => candidate.target_id === memoryTargetId);
    if (target === undefined) return;
    setMemoryFormError(null);
    if (item !== undefined) {
      setMemoryEditor({
        originalKey: item.memory_key,
        originalContextHash: item.context_hash,
        memoryKey: item.memory_key,
        role: item.role,
        label: item.label ?? '',
        app: item.context.app ?? '',
        page: item.context.page ?? '',
        framePath: item.context.frame_path.join('/'),
        candidates: item.candidates.map((candidate) => ({
          type: candidate.locator.type,
          value: candidate.locator.value,
          name: candidate.locator.type === 'role' ? (candidate.locator.name ?? '') : '',
        })),
        contextLocked: true,
        contextSummary: `${item.context.app ?? '—'} · ${item.context.page ?? '—'} · ${item.context.frame_path.join('/')}`,
      });
      return;
    }
    const current = memoryData?.current_context;
    const scopeApp =
      typeof target.scope.package === 'string'
        ? target.scope.package
        : typeof target.scope.app === 'string'
          ? target.scope.app
          : '';
    setMemoryEditor({
      originalKey: null,
      originalContextHash: null,
      memoryKey: '',
      role: 'button',
      label: '',
      app: current?.app ?? scopeApp,
      page: current?.page ?? '',
      framePath: (current?.frame_path ?? ['main']).join('/'),
      candidates: [{ type: 'id', value: '', name: '' }],
      contextLocked: false,
      contextSummary: current !== null ? tRef.current('auto.memory.contextCurrent') : '',
    });
  };

  const saveMemoryEditor = (): void => {
    if (memoryEditor === null || memorySaving) return;
    const target = targets.find((candidate) => candidate.target_id === memoryTargetId);
    if (target === undefined) return;
    const role = memoryEditor.role.trim();
    const key = memoryEditor.memoryKey.trim();
    if (key.length === 0 || role.length === 0) {
      setMemoryFormError({
        code: 'INVALID_ARGUMENT',
        message: tRef.current('auto.memory.keyHint'),
      });
      return;
    }
    const candidates = memoryEditor.candidates
      .filter((candidate) => candidate.value.trim().length > 0)
      .map((candidate) => ({
        role,
        locator:
          candidate.type === 'role'
            ? { type: 'role', value: candidate.value.trim(), name: candidate.name.trim() }
            : { type: candidate.type, value: candidate.value.trim() },
      }));
    if (candidates.length === 0) {
      setMemoryFormError({
        code: 'INVALID_ARGUMENT',
        message: tRef.current('auto.memory.candidates'),
      });
      return;
    }
    const editing = memoryEditor.originalKey !== null && memoryEditor.originalContextHash !== null;
    const framePath = memoryEditor.framePath
      .split('/')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    const body: Record<string, unknown> = {
      target_id: target.target_id,
      memory_key: key,
      role,
      label: memoryEditor.label.trim().length > 0 ? memoryEditor.label.trim() : null,
      candidates,
      ...(editing
        ? {
            original_memory_key: memoryEditor.originalKey,
            original_context_hash: memoryEditor.originalContextHash,
          }
        : {
            context: {
              kind: target.kind,
              app: memoryEditor.app.trim().length > 0 ? memoryEditor.app.trim() : null,
              page: memoryEditor.page.trim().length > 0 ? memoryEditor.page.trim() : null,
              frame_path: framePath.length > 0 ? framePath : ['main'],
            },
          }),
    };
    setMemorySaving(true);
    setMemoryFormError(null);
    void (async () => {
      try {
        const result = await api.saveMemory(body);
        setMemoryEditor(null);
        const text = tRef.current('auto.memory.saved', { key: result.item.memory_key });
        setNotice({ kind: 'success', text });
        appendLog('success', tRef.current('auto.logs.memorySaved', { key: result.item.memory_key }));
        await loadMemories(target.target_id, memoryQuery, memoryChannel);
      } catch (error) {
        const safe = toSafeError(error);
        setMemoryFormError(safe);
        appendLog(
          'error',
          tRef.current('auto.logs.memoryFailed', { error: errorSummary(tRef.current, safe) }),
        );
      } finally {
        setMemorySaving(false);
      }
    })();
  };

  const deleteMemoryItem = (item: MemoryItemView): void => {
    const identity = memoryIdentity(item);
    if (memoryDeletingId !== null) return;
    setMemoryDeletingId(identity);
    void (async () => {
      try {
        const deleted = await api.deleteMemory({
          ...(memoryTargetId === '__all__' ? {} : { target_id: memoryTargetId }),
          memory_key: item.memory_key,
          context_hash: item.context_hash,
        });
        if (!deleted.removed) {
          setMemoryDeleteId(null);
          await loadMemories(memoryTargetId, memoryQuery, memoryChannel);
          throw new ApiError({
            code: 'ELEMENT_NOT_FOUND',
            message: tRef.current('auto.memory.alreadyGone'),
            retryable: false,
          });
        }
        setMemoryDeleteId(null);
        setNotice({ kind: 'success', text: tRef.current('auto.memory.deleted', { key: item.memory_key }) });
        appendLog('success', tRef.current('auto.logs.memoryDeleted', { key: item.memory_key }));
        await loadMemories(memoryTargetId, memoryQuery, memoryChannel);
      } catch (error) {
        const safe = toSafeError(error);
        setMemoryError(safe);
        appendLog(
          'error',
          tRef.current('auto.logs.memoryFailed', { error: errorSummary(tRef.current, safe) }),
        );
        setNotice({ kind: 'error', error: safe });
      } finally {
        setMemoryDeletingId(null);
      }
    })();
  };

  const openNewCaseEditor = (): void => {
    // 没有任何目标时保留空字符串，由用例校验提示用户填写真实 target_id；
    // 不能写入测试替身 ID 冒充可用目标，否则保存/运行时才暴露错误。
    const targetId = readyTargets[0]?.target_id ?? targets[0]?.target_id ?? '';
    const template = {
      dsl_version: 1,
      name: tRef.current('auto.cases.templateName'),
      target: targetId,
      steps: [{ action: 'wait_stable', quiet_ms: 300, timeout_ms: 5000 }],
    };
    setCaseEditorError(null);
    setCaseEditor({
      definitionId: null,
      expectedRevision: null,
      name: template.name,
      jsonText: JSON.stringify(template, null, 2),
    });
  };

  const editCaseDefinition = (summary: CaseDefinitionSummary): void => {
    if (caseEditorLoading) return;
    setCaseEditorLoading(true);
    setCaseDefsError(null);
    void (async () => {
      try {
        const detail = await api.getCaseDefinition(summary.definition_id);
        setCaseEditorError(null);
        setCaseEditor({
          definitionId: detail.definition_id,
          expectedRevision: detail.revision,
          name: detail.name,
          jsonText: JSON.stringify(detail.dsl, null, 2),
        });
      } catch (error) {
        const safe = toSafeError(error);
        setCaseDefsError(safe);
        setNotice({ kind: 'error', error: safe });
        connectionLost(safe);
      } finally {
        setCaseEditorLoading(false);
      }
    })();
  };

  const saveCaseEditor = (): void => {
    if (caseEditor === null || caseSaving) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(caseEditor.jsonText) as unknown;
    } catch (error) {
      setCaseEditorError({
        code: 'INVALID_ARGUMENT',
        message: tRef.current('auto.cases.invalidJson', {
          error: error instanceof Error ? error.message : String(error),
        }),
      });
      return;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setCaseEditorError({
        code: 'INVALID_ARGUMENT',
        message: tRef.current('auto.cases.invalidJson', { error: 'root must be an object' }),
      });
      return;
    }
    const dsl = parsed as Record<string, unknown>;
    const editing = caseEditor.definitionId !== null && caseEditor.expectedRevision !== null;
    setCaseSaving(true);
    setCaseEditorError(null);
    void (async () => {
      try {
        const result = await api.saveCaseDefinition({
          ...(editing
            ? {
                definition_id: caseEditor.definitionId!,
                expected_revision: caseEditor.expectedRevision!,
              }
            : {}),
          dsl,
        });
        setCaseEditor(null);
        setCaseDeleteId(null);
        const text = tRef.current(editing ? 'auto.cases.updated' : 'auto.cases.created', {
          name: result.item.name,
        });
        setNotice({ kind: 'success', text });
        appendLog('success', tRef.current('auto.logs.caseSaved', { name: result.item.name }));
        await loadCaseDefinitions();
      } catch (error) {
        const safe = toSafeError(error);
        setCaseEditorError(safe);
        setNotice({ kind: 'error', error: safe });
      } finally {
        setCaseSaving(false);
      }
    })();
  };

  const deleteCaseDefinitionItem = (summary: CaseDefinitionSummary): void => {
    if (caseDeletingId !== null) return;
    setCaseDeletingId(summary.definition_id);
    void (async () => {
      try {
        await api.deleteCaseDefinition({
          definition_id: summary.definition_id,
          expected_revision: summary.revision,
        });
        setCaseDeleteId(null);
        setNotice({ kind: 'success', text: tRef.current('auto.cases.deleted', { name: summary.name }) });
        appendLog('success', tRef.current('auto.logs.caseDeleted', { name: summary.name }));
        await loadCaseDefinitions();
      } catch (error) {
        const safe = toSafeError(error);
        setCaseDefsError(safe);
        setNotice({ kind: 'error', error: safe });
      } finally {
        setCaseDeletingId(null);
      }
    })();
  };

  const runTerminalCommand = (): void => {
    if (!detailTarget || !ownLease?.lease_id || terminalBusy) return;
    const command = terminalCommand.trim();
    if (command.length === 0) return;
    const targetId = detailTarget.target_id;
    const leaseId = ownLease.lease_id;
    const entryId = terminalSeqRef.current + 1;
    terminalSeqRef.current = entryId;
    setTerminalEntries((previous) => [...previous.slice(-19), { id: entryId, command, at: Date.now() }]);
    setTerminalCommand('');
    setTerminalBusy(true);
    void (async () => {
      try {
        const result = await api.terminalExec({ target_id: targetId, lease_id: leaseId, command });
        setTerminalEntries((previous) =>
          previous.map((entry) => (entry.id === entryId ? { ...entry, result } : entry)),
        );
        const summary = result.timed_out
          ? tRef.current('auto.detail.terminalTimeout')
          : tRef.current('auto.detail.terminalExit', { code: result.exit_code ?? '—' });
        appendLog(
          result.timed_out || result.exit_code !== 0 ? 'warn' : 'success',
          `${tRef.current('auto.logs.terminalDone', { code: result.exit_code ?? '—' })} · ${summary}`,
        );
      } catch (error) {
        const safe = toSafeError(error);
        setTerminalEntries((previous) =>
          previous.map((entry) => (entry.id === entryId ? { ...entry, error: safe } : entry)),
        );
        appendLog(
          'error',
          tRef.current('auto.logs.terminalFailed', { error: errorSummary(tRef.current, safe) }),
        );
        setNotice({ kind: 'error', error: safe });
      } finally {
        setTerminalBusy(false);
      }
    })();
  };

  const openRemoteConnect = (): void => {
    setRemoteOpen(true);
    setRemoteError(null);
    setRemoteResult(null);
  };

  const submitRemoteConnect = (): void => {
    if (remoteBusy) return;
    const endpoint = remoteEndpoint.trim();
    if (endpoint.length === 0) {
      setRemoteError({ code: 'INVALID_ARGUMENT', message: tRef.current('auto.devices.remoteInvalid') });
      return;
    }
    setRemoteBusy(true);
    setRemoteError(null);
    setRemoteResult(null);
    void (async () => {
      try {
        const result = await api.connectRemoteDevice({ endpoint });
        setRemoteResult(result);
        if (result.connected) {
          setRemoteEndpoint('');
          setNotice(
            result.already_connected
              ? {
                  kind: 'success',
                  text: tRef.current('auto.devices.remoteConnected', { endpoint: result.endpoint }),
                }
              : {
                  kind: 'success',
                  text: tRef.current('auto.devices.remoteConnected', { endpoint: result.endpoint }),
                },
          );
          appendLog('success', tRef.current('auto.logs.remoteConnected', { endpoint: result.endpoint }));
          await refreshTargets('refresh');
        } else {
          appendLog('warn', tRef.current('auto.logs.remoteFailed', { endpoint: result.endpoint }));
        }
      } catch (error) {
        const safe = toSafeError(error);
        setRemoteError(safe);
        setNotice({ kind: 'error', error: safe });
      } finally {
        setRemoteBusy(false);
      }
    })();
  };

  const saveLocalModelSettings = (): void => {
    if (modelSaving || modelProvider.length === 0 || modelId.length === 0) return;
    setModelSaving(true);
    setModelError(null);
    void (async () => {
      try {
        const result = await api.saveModelSettings({
          provider: modelProvider,
          model: modelId,
          vision_model: null,
        });
        setModelSettings(result);
        setModelProvider(result.selected?.provider ?? modelProvider);
        setModelId(result.selected?.model ?? modelId);
        setNotice({ kind: 'success', text: tRef.current('auto.env.modelSaved') });
        appendLog('success', tRef.current('auto.logs.modelSaved'));
      } catch (error) {
        const safe = toSafeError(error);
        setModelError(safe);
        setNotice({ kind: 'error', error: safe });
      } finally {
        setModelSaving(false);
      }
    })();
  };

  const applySafetyPolicyView = (view: SafetyPolicyView): void => {
    setSafetyPolicy(view);
    setSafetyTerminals(cloneSafetyTerminals(view.terminals));
    setSafetyAllowSystemKeys(view.allow_system_keys);
  };

  const addSafetyEntries = (terminal: SafetyTerminal, kind: keyof SafetyTerminalPolicy): void => {
    const tokens = splitPolicyEntries(safetyInputs[terminal][kind]);
    if (tokens.length === 0) return;
    setSafetyTerminals((previous) => ({
      ...previous,
      [terminal]: {
        ...previous[terminal],
        [kind]: [...new Set([...previous[terminal][kind], ...tokens])].sort(),
      },
    }));
    setSafetyInputs((previous) => ({
      ...previous,
      [terminal]: { ...previous[terminal], [kind]: '' },
    }));
  };

  const removeSafetyEntry = (
    terminal: SafetyTerminal,
    kind: keyof SafetyTerminalPolicy,
    value: string,
  ): void => {
    setSafetyTerminals((previous) => ({
      ...previous,
      [terminal]: {
        ...previous[terminal],
        [kind]: previous[terminal][kind].filter((entry) => entry !== value),
      },
    }));
  };

  const saveSafetyPolicy = (): void => {
    if (safetySaving || safetyPolicy === null) return;
    setSafetySaving(true);
    setSafetyError(null);
    void (async () => {
      try {
        const result = await api.saveSafetyPolicy({
          allow_system_keys: safetyAllowSystemKeys,
          terminals: cloneSafetyTerminals(safetyTerminals),
        });
        applySafetyPolicyView(result);
        setNotice({ kind: 'success', text: tRef.current('auto.safety.saved') });
        appendLog('success', tRef.current('auto.safety.saved'));
      } catch (error) {
        const safe = toSafeError(error);
        setSafetyError(safe);
        setNotice({ kind: 'error', error: safe });
      } finally {
        setSafetySaving(false);
      }
    })();
  };

  const resetSafetyPolicy = (): void => {
    if (safetySaving || safetyPolicy === null) return;
    setSafetySaving(true);
    setSafetyError(null);
    void (async () => {
      try {
        const result = await api.resetSafetyPolicy();
        applySafetyPolicyView(result);
        setSafetyInputs({
          android: { whitelist: '', blacklist: '' },
          web: { whitelist: '', blacklist: '' },
          ios: { whitelist: '', blacklist: '' },
        });
        setNotice({ kind: 'success', text: tRef.current('auto.safety.resetDone') });
        appendLog('info', tRef.current('auto.safety.resetDone'));
      } catch (error) {
        const safe = toSafeError(error);
        setSafetyError(safe);
        setNotice({ kind: 'error', error: safe });
      } finally {
        setSafetySaving(false);
      }
    })();
  };

  const saveEndpointSettings = (): void => {
    if (endpointSaving || endpointSettings === null) return;
    setEndpointSaving(true);
    setEndpointError(null);
    void (async () => {
      try {
        const result = await api.saveEndpointSettings({
          ...endpointForm,
          expected_revision: endpointSettings.revision,
        });
        setEndpointSettings(result);
        setEndpointForm({
          uiautodev_endpoint: result.uiautodev_endpoint,
          appium_url: result.appium_url,
          wda_url: result.wda_url,
        });
        setNotice({ kind: 'success', text: tRef.current('auto.env.endpointSaved') });
        appendLog('success', tRef.current('auto.env.endpointSaved'));
      } catch (error) {
        const safe = toSafeError(error);
        setEndpointError(safe);
        setNotice({ kind: 'error', error: safe });
      } finally {
        setEndpointSaving(false);
      }
    })();
  };

  const saveHumanizeSettings = (): void => {
    if (humanizeSaving || humanizeSettings === null) return;
    setHumanizeSaving(true);
    setHumanizeError(null);
    void (async () => {
      try {
        const result = await api.saveHumanizeSettings({
          humanize: humanizeForm,
          expected_revision: humanizeSettings.revision,
        });
        setHumanizeSettings(result);
        setHumanizeForm(result.humanize);
        setNotice({ kind: 'success', text: tRef.current('auto.env.humanizeSaved') });
        appendLog('success', tRef.current('auto.env.humanizeSaved'));
      } catch (error) {
        const safe = toSafeError(error);
        setHumanizeError(safe);
        setNotice({ kind: 'error', error: safe });
      } finally {
        setHumanizeSaving(false);
      }
    })();
  };

  const openDetail = (target: TargetCard): void => {
    setNav('devices');
    setEvidenceOpen(false);
    setDetailTargetId(target.target_id);
    setLogsOpen(false);
    appendLog('info', tRef.current('auto.logs.detailOpened', { device: deviceDisplayName(target) }));
  };

  // 内嵌调试视图：仅在调试会话打开且用户选择内嵌时低频刷新截图（1.5s），
  // 使用独立请求避免与“打开/关闭”操作状态互相阻塞，页面隐藏时暂停节省资源。
  // 同一时刻只允许一批截图+检查在途，慢页面不会因定时器叠加请求；结果按序号丢弃过期响应。
  useEffect(() => {
    if (!debugEmbedded || debugSession === null || api.id === null) return;
    const sessionId = debugSession.session_id;
    let cancelled = false;
    let inFlight = false;
    const capture = (): void => {
      // 用户动作在途时不启动新一轮轮询：动作完成后会立即刷新完整状态，
      // 轮询若并发只会增加请求量并可能与动作后的截图/DOM 快照交错。
      if (cancelled || inFlight || debugActionGateRef.current || document.visibilityState === 'hidden')
        return;
      inFlight = true;
      const seq = debugSnapshotSeqRef.current + 1;
      debugSnapshotSeqRef.current = seq;
      void Promise.allSettled([
        api.screenshotBrowserDebug({ session_id: sessionId }),
        api.inspectBrowserDebug({ session_id: sessionId }),
      ])
        .then(([shotResult, inspectResult]) => {
          // 取消、下一轮请求或用户动作已刷新时丢弃这批过期结果。
          if (cancelled || debugSnapshotSeqRef.current !== seq) return;
          if (shotResult.status === 'fulfilled') {
            const shot = shotResult.value;
            setDebugShot(`data:${shot.media_type};base64,${shot.data_base64}`);
            applyDebugPages({ page_id: shot.page_id, url: shot.url, pages: shot.pages });
          } else {
            setDebugError(toSafeError(shotResult.reason));
          }
          if (inspectResult.status === 'fulfilled') {
            const data = inspectResult.value;
            setDebugInspect({
              elements: data.elements,
              nodes: data.nodes,
              url: data.url,
              title: data.title,
              viewport: data.viewport,
              total_elements: data.total_elements,
              total_nodes: data.total_nodes,
              truncated: data.truncated,
            });
            applyDebugPages({ page_id: data.page_id, url: data.url, pages: data.pages });
          }
        })
        .finally(() => {
          inFlight = false;
        });
    };
    capture();
    const timer = window.setInterval(capture, 1_500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [api, debugSession, debugEmbedded]);

  // 内嵌调试黑区的滚轮滚动：React 的合成 wheel 监听在根节点是被动监听，
  // 无法阻止宿主页面跟随滚动；这里给 stage 挂非 passive 原生监听器，阻止
  // 默认滚动后把事件换算为调试浏览器 viewport 坐标，再累积节流派发。
  useEffect(() => {
    const stage = debugStageRef.current;
    if (!debugPreviewActive || debugSession === null || inspectMode || stage === null) return;
    const onWheel = (event: WheelEvent): void => {
      // Ctrl+滚轮保留给浏览器缩放，不拦截为页面滚动。
      if (event.ctrlKey) return;
      const image = debugImgRef.current;
      if (image === null) return;
      const viewport = debugInspect?.viewport ?? debugSession.viewport;
      if (viewport.width <= 0 || viewport.height <= 0) return;
      const rect = image.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      if (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      ) {
        return;
      }
      event.preventDefault();
      // deltaMode=1 为按行、=2 为按页；统一换算为像素，保证 Firefox 等浏览器的
      // 滚轮速度与 Chromium 一致。
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.height : 1;
      const dx = event.deltaX * unit;
      const dy = event.deltaY * unit;
      if (dx === 0 && dy === 0) return;
      const x = Math.max(
        0,
        Math.min(viewport.width - 1, Math.round(((event.clientX - rect.left) / rect.width) * viewport.width)),
      );
      const y = Math.max(
        0,
        Math.min(
          viewport.height - 1,
          Math.round(((event.clientY - rect.top) / rect.height) * viewport.height),
        ),
      );
      const wheel = debugWheelRef.current;
      wheel.x = x;
      wheel.y = y;
      wheel.dx += dx;
      wheel.dy += dy;
      debugWheelPumpRef.current?.();
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      stage.removeEventListener('wheel', onWheel);
      const wheel = debugWheelRef.current;
      if (wheel.timer !== null) {
        window.clearTimeout(wheel.timer);
        wheel.timer = null;
      }
      wheel.dx = 0;
      wheel.dy = 0;
    };
  }, [
    debugPreviewActive,
    debugSession,
    debugInspect?.viewport.width,
    debugInspect?.viewport.height,
    inspectMode,
  ]);

  /** 清空滚轮累积与定时器：打开/关闭调试会话或会话切换时调用，避免旧滚动落到新页面。 */
  const resetDebugWheel = (): void => {
    const wheel = debugWheelRef.current;
    if (wheel.timer !== null) {
      window.clearTimeout(wheel.timer);
      wheel.timer = null;
    }
    wheel.dx = 0;
    wheel.dy = 0;
  };

  const openBrowserDebug = (): void => {
    if (debugBusy || debugActionGateRef.current) return;
    debugActionGateRef.current = true;
    setDebugBusy(true);
    setDebugError(null);
    void (async () => {
      try {
        const body: {
          url?: string;
          device?: string;
          browser?: string;
          viewport_width?: number;
          viewport_height?: number;
        } = { browser: debugBrowser };
        if (debugUrl.trim() !== '') body.url = debugUrl.trim();
        if (debugDevice !== '') body.device = debugDevice;
        if (debugWidth !== '' || debugHeight !== '') {
          const w = Number(debugWidth);
          const h = Number(debugHeight);
          if (!Number.isInteger(w) || !Number.isInteger(h))
            throw new ApiError({
              code: 'INVALID_ARGUMENT',
              message: '自定义分辨率需要同时填写整数宽和高',
              retryable: false,
            });
          body.viewport_width = w;
          body.viewport_height = h;
        }
        const opened = await api.openBrowserDebug(body);
        debugSnapshotSeqRef.current += 1;
        resetDebugWheel();
        setDebugSession(opened);
        setDebugModalOpen(false);
        setDebugShot(null);
        setDebugInspect(null);
        setDebugPages([]);
        setDebugPageId(opened.page_id ?? null);
        setDebugNavUrl(opened.url ?? '');
        debugNavFocusedRef.current = false;
        setDebugNavNotice(
          opened.navigation_status === 'timeout'
            ? tRef.current('auto.detail.browserNavTimeout')
            : opened.navigation_status === 'failed'
              ? tRef.current('auto.detail.browserNavFailed')
              : null,
        );
        applyDebugPages({ page_id: opened.page_id, url: opened.url, pages: opened.pages });
        if (debugPendingTarget !== null) {
          const pending = debugPendingTarget;
          setDebugPendingTarget(null);
          openDetail(pending);
        }
      } catch (error) {
        setDebugError(toSafeError(error));
      } finally {
        debugActionGateRef.current = false;
        setDebugBusy(false);
      }
    })();
  };
  const closeBrowserDebug = (): void => {
    if (debugSession === null) return;
    const id = debugSession.session_id;
    // 先推进序号让在途轮询/动作刷新响应失效，避免关闭后旧数据回填到下一次会话。
    debugSnapshotSeqRef.current += 1;
    debugActionGateRef.current = false;
    resetDebugWheel();
    setDebugBusy(false);
    setDebugSession(null);
    setDebugShot(null);
    setDebugInspect(null);
    setDebugPages([]);
    setDebugPageId(null);
    setDebugNavUrl('');
    setDebugNavNotice(null);
    debugNavFocusedRef.current = false;
    setDebugError(null);
    void api.closeBrowserDebug({ session_id: id }).catch(() => undefined);
  };
  const captureBrowserDebug = (): void => {
    if (debugSession === null || debugActionGateRef.current) return;
    const sessionId = debugSession.session_id;
    debugActionGateRef.current = true;
    const seq = debugSnapshotSeqRef.current + 1;
    debugSnapshotSeqRef.current = seq;
    setDebugBusy(true);
    setDebugError(null);
    void (async () => {
      try {
        await refreshDebugSnapshot(sessionId, seq);
      } catch (error) {
        if (debugSnapshotSeqRef.current === seq) setDebugError(toSafeError(error));
      } finally {
        if (debugSnapshotSeqRef.current === seq) {
          debugActionGateRef.current = false;
          setDebugBusy(false);
          debugWheelPumpRef.current?.();
        }
      }
    })();
  };
  const loadBrowserDebugDevices = (): void => {
    void api
      .getBrowserDebugDevices()
      .then((result) => setDebugDevices(result.devices))
      .catch((error) => setDebugError(toSafeError(error)));
  };

  const openMirror = (target: TargetCard): void => {
    setMirrorTargetId(target.target_id);
    setZoom(1);
    setRotation(0);
    appendLog('info', tRef.current('auto.logs.mirrorOpened', { device: deviceDisplayName(target) }));
  };

  const closeMirror = (): void => setMirrorTargetId(null);
  const backToOverview = (): void => {
    closeBrowserDebug();
    setDetailTargetId(null);
    setLogsOpen(false);
    setPickedElement(null);
    setTouchFeedback(null);
    setInputText('');
  };

  const goNav = (key: NavKey): void => {
    closeBrowserDebug();
    setMirrorTargetId(null);
    setDetailTargetId(null);
    setEvidenceOpen(false);
    setLogsOpen(false);
    artifactReqRef.current += 1;
    setNav(key);
  };

  const toggleSelected = (targetId: string, checked: boolean): void => {
    setSelectedIds((previous) => {
      if (checked) return previous.includes(targetId) ? previous : [...previous, targetId];
      return previous.filter((id) => id !== targetId);
    });
  };

  const selectAllVisible = (): void => {
    const ids = visibleTargets
      .filter((target) => target.status === 'ready')
      .map((target) => target.target_id);
    setSelectedIds((previous) => [...new Set([...previous, ...ids])]);
  };

  const clearSelection = (): void => setSelectedIds([]);

  const upsertTask = (run: TaskRunView): void => {
    const next = [run, ...tasksRef.current.filter((item) => item.run_id !== run.run_id)];
    tasksRef.current = next;
    taskStatusRef.current.set(run.run_id, {
      status: run.status,
      items: new Map(run.items.map((item) => [item.item_index, item.status])),
    });
    setTasks(next);
  };

  const openEvidence = (caseId: string): void => {
    setNav('reports');
    setDetailTargetId(null);
    setMirrorTargetId(null);
    setEvidenceOpen(true);
    setLogsOpen(false);
    void loadEvidence(caseId);
  };

  const closeEvidence = (): void => {
    setEvidenceOpen(false);
    setArtifactLoading(false);
    artifactReqRef.current += 1;
  };

  const startRun = (
    targetIds?: string[],
    options: { definitionId?: string; sourceName?: string; name?: string } = {},
  ): void => {
    if (runBusy) return;
    const requestedIds = targetIds ?? selectedIds;
    const requestedTargets = requestedIds
      .map((id) => targets.find((target) => target.target_id === id))
      .filter((target): target is TargetCard => target !== undefined);
    const ready = requestedTargets.filter((target) => target.status === 'ready');
    const skipped = requestedTargets.filter((target) => target.status !== 'ready');
    if (ready.length === 0) {
      appendLog('warn', tRef.current('auto.logs.noTargets'));
      setNotice({ kind: 'error', text: tRef.current('auto.logs.noTargets') });
      return;
    }
    setRunBusy(true);
    void (async () => {
      try {
        const run = await api.runTask({
          target_ids: ready.map((target) => target.target_id),
          ...(options.definitionId !== undefined
            ? { definition_id: options.definitionId }
            : { preset: 'smoke' as const }),
          ...(options.name !== undefined ? { name: options.name } : {}),
        });
        upsertTask(run);
        appendLog('info', tRef.current('auto.logs.runStarted', { name: run.name, count: run.total_items }));
        if (skipped.length > 0) {
          appendLog(
            'warn',
            tRef.current('auto.logs.runSkipped', {
              names: skipped.map((target) => deviceDisplayName(target)).join(' / '),
            }),
          );
        }
        setNotice({
          kind: 'success',
          text: tRef.current('auto.logs.runStarted', { name: run.name, count: run.total_items }),
        });
        void refreshTasks(false);
      } catch (error) {
        reportError(error, options.sourceName ?? 'run');
      } finally {
        setRunBusy(false);
      }
    })();
  };

  const stopActiveRuns = (): void => {
    if (!hasActiveTasks) return;
    const activeRuns = tasksRef.current.filter((run) => run.status === 'queued' || run.status === 'running');
    if (activeRuns.length === 0) return;
    setCancellingRunId(activeRuns[0]!.run_id);
    void (async () => {
      try {
        const results = await Promise.allSettled(activeRuns.map((run) => api.cancelTask(run.run_id)));
        for (const result of results) {
          if (result.status === 'fulfilled') upsertTask(result.value);
        }
        const firstFailure = results.find(
          (result): result is PromiseRejectedResult => result.status === 'rejected',
        );
        if (firstFailure !== undefined) reportError(firstFailure.reason);
        const names = activeRuns.map((run) => run.name).join(' / ');
        const text = tRef.current('auto.logs.runStopped', { name: names });
        appendLog('warn', text);
        setNotice({ kind: 'success', text });
        void refreshTasks(false);
      } finally {
        setCancellingRunId(null);
      }
    })();
  };

  /**
   * 运行内置 Web 模板：只选择就绪的 Web 目标；先按名称复用/更新用例库中的模板定义，
   * 再通过真实任务队列执行，与手工保存用例走完全相同的校验、租约、证据与报告链路。
   */
  const runBuiltinWebTemplate = (templateId: BuiltinWebTemplateId): void => {
    if (runBusy || webTemplateBusy !== null) return;
    const webTargets = readyTargets.filter((target) => target.kind === 'web');
    if (webTargets.length === 0) {
      setNotice({ kind: 'error', text: tRef.current('auto.cases.webTemplateNoTarget') });
      return;
    }
    setWebTemplateBusy(templateId);
    void (async () => {
      try {
        const name = tRef.current(`auto.cases.tpl.${templateId}.name`);
        const description = tRef.current(`auto.cases.tpl.${templateId}.desc`);
        const tag = tRef.current(`auto.cases.tpl.${templateId}.tag`);
        const dsl = buildBuiltinWebTemplateDsl(templateId, {
          target: webTargets[0]!.target_id,
          baseUrl: WEB_PLAYGROUND_DEFAULT_BASE_URL,
          name,
        });
        // 模板描述用于用例库展示，写入本地化后的说明与标签。
        dsl.description = `${description} · ${tag}`;
        const listed = await api.listCaseDefinitions({ limit: 200, query: name });
        const existing = listed.items.find((item) => item.name === name);
        const saved = await api.saveCaseDefinition({
          ...(existing !== undefined
            ? { definition_id: existing.definition_id, expected_revision: existing.revision }
            : {}),
          dsl,
        });
        await loadCaseDefinitions();
        startRun(
          webTargets.map((target) => target.target_id),
          {
            definitionId: saved.item.definition_id,
            sourceName: saved.item.name,
            name: `${saved.item.name} · ${webTargets.length}`,
          },
        );
        const text = tRef.current('auto.cases.webTemplateQueued', {
          name: saved.item.name,
          count: webTargets.length,
        });
        appendLog('info', text);
      } catch (error) {
        reportError(error, templateId);
      } finally {
        setWebTemplateBusy(null);
      }
    })();
  };

  const replaceSchedule = (updated: ScheduleView): void => {
    setSchedules((previous) =>
      previous.some((item) => item.schedule_id === updated.schedule_id)
        ? previous.map((item) => (item.schedule_id === updated.schedule_id ? updated : item))
        : [...previous, updated],
    );
  };

  const toggleSchedule = (schedule: ScheduleView): void => {
    if (scheduleSaveId !== null) return;
    const nextValue = !schedule.enabled;
    setScheduleSaveId(schedule.schedule_id);
    setSchedulesError(null);
    void (async () => {
      try {
        const updated = await api.saveSchedule({
          schedule_id: schedule.schedule_id,
          enabled: nextValue,
        });
        replaceSchedule(updated);
        appendLog(
          nextValue ? 'info' : 'warn',
          tRef.current(nextValue ? 'auto.logs.scheduleOn' : 'auto.logs.scheduleOff', {
            name: updated.name,
          }),
        );
        setNotice({
          kind: 'success',
          text: `${updated.name} · ${tRef.current(nextValue ? 'auto.schedules.enabled' : 'auto.schedules.disabled')}`,
        });
      } catch (error) {
        const safe = toSafeError(error);
        setSchedulesError(safe);
        reportError(error, schedule.name);
      } finally {
        setScheduleSaveId(null);
      }
    })();
  };

  const saveScheduleSource = (schedule: ScheduleView, source: TaskSource): void => {
    if (scheduleSaveId !== null) return;
    setScheduleSaveId(schedule.schedule_id);
    setSchedulesError(null);
    void (async () => {
      try {
        const updated = await api.saveSchedule({
          schedule_id: schedule.schedule_id,
          source,
        });
        replaceSchedule(updated);
        setNotice({ kind: 'success', text: tRef.current('auto.schedules.saved', { name: updated.name }) });
      } catch (error) {
        const safe = toSafeError(error);
        setSchedulesError(safe);
        reportError(error, schedule.name);
      } finally {
        setScheduleSaveId(null);
      }
    })();
  };

  const scheduleSourceValue = (source: TaskSource): string =>
    source.type === 'preset' ? `preset:${source.preset}` : `definition:${source.definition_id}`;

  const parseScheduleSourceValue = (value: string): TaskSource | null => {
    if (value === 'preset:smoke') return { type: 'preset', preset: 'smoke' };
    if (value.startsWith('definition:') && value.length > 'definition:'.length) {
      return { type: 'definition', definition_id: value.slice('definition:'.length) };
    }
    return null;
  };

  const openScheduleEditor = (schedule?: ScheduleView): void => {
    setScheduleFormError(null);
    setScheduleDeleteId(null);
    if (schedule !== undefined) {
      setScheduleEditor({
        scheduleId: schedule.schedule_id,
        expectedRevision: schedule.revision,
        name: schedule.name,
        description: schedule.description,
        enabled: schedule.enabled,
        frequency: schedule.rule.frequency,
        hour: pad2(schedule.rule.hour),
        minute: pad2(schedule.rule.minute),
        sourceValue: scheduleSourceValue(schedule.source),
      });
      return;
    }
    setScheduleEditor({
      scheduleId: null,
      expectedRevision: null,
      name: '',
      description: '',
      enabled: false,
      frequency: 'daily',
      hour: '09',
      minute: '00',
      sourceValue: 'preset:smoke',
    });
  };

  const saveScheduleEditor = (): void => {
    if (scheduleEditor === null || scheduleSaveId !== null) return;
    const name = scheduleEditor.name.trim();
    if (name.length === 0 || name.length > 200) {
      setScheduleFormError({ code: 'INVALID_ARGUMENT', message: tRef.current('auto.schedules.invalidName') });
      return;
    }
    const hour = Number(scheduleEditor.hour);
    const minute = Number(scheduleEditor.minute);
    if (
      !Number.isInteger(hour) ||
      !Number.isInteger(minute) ||
      hour < 0 ||
      hour > 23 ||
      minute < 0 ||
      minute > 59
    ) {
      setScheduleFormError({
        code: 'INVALID_ARGUMENT',
        message: tRef.current('auto.schedules.invalidTime'),
      });
      return;
    }
    const source = parseScheduleSourceValue(scheduleEditor.sourceValue);
    if (source === null) {
      setScheduleFormError({ code: 'INVALID_ARGUMENT', message: tRef.current('auto.schedules.caseSource') });
      return;
    }
    const editor = scheduleEditor;
    setScheduleFormError(null);
    setScheduleSaveId(editor.scheduleId ?? '__new__');
    void (async () => {
      try {
        const saved = await api.saveSchedule({
          ...(editor.scheduleId !== null ? { schedule_id: editor.scheduleId } : {}),
          name,
          description: editor.description.trim(),
          enabled: editor.enabled,
          rule: { frequency: editor.frequency, hour, minute },
          source,
        });
        replaceSchedule(saved);
        setScheduleEditor(null);
        setSchedulesError(null);
        setNotice({ kind: 'success', text: tRef.current('auto.schedules.saved', { name: saved.name }) });
        appendLog('success', tRef.current('auto.schedules.saved', { name: saved.name }));
        // 编辑器可能新建或改动来源名称，重新拉取一次保证排序/来源展示与 Host 权威一致。
        void refreshSchedules(false);
      } catch (error) {
        const safe = toSafeError(error);
        setScheduleFormError(safe);
        setSchedulesError(safe);
        appendLog(
          'error',
          tRef.current('auto.schedules.saveFailed', { error: errorSummary(tRef.current, safe) }),
        );
      } finally {
        setScheduleSaveId(null);
      }
    })();
  };

  const deleteScheduleItem = (schedule: ScheduleView): void => {
    if (scheduleDeletingId !== null || scheduleSaveId !== null) return;
    setScheduleDeletingId(schedule.schedule_id);
    setSchedulesError(null);
    void (async () => {
      try {
        await api.deleteSchedule({
          schedule_id: schedule.schedule_id,
          expected_revision: schedule.revision,
        });
        setSchedules((previous) => previous.filter((item) => item.schedule_id !== schedule.schedule_id));
        setScheduleDeleteId(null);
        if (scheduleEditor?.scheduleId === schedule.schedule_id) setScheduleEditor(null);
        setNotice({ kind: 'success', text: tRef.current('auto.schedules.deleted', { name: schedule.name }) });
        appendLog('success', tRef.current('auto.logs.scheduleDeleted', { name: schedule.name }));
      } catch (error) {
        const safe = toSafeError(error);
        setSchedulesError(safe);
        reportError(error, schedule.name);
      } finally {
        setScheduleDeletingId(null);
      }
    })();
  };

  const runSchedule = (schedule: ScheduleView): void => {
    if (!schedule.enabled || scheduleBusyId !== null) return;
    setScheduleBusyId(schedule.schedule_id);
    setSchedulesError(null);
    void (async () => {
      try {
        const result = await api.runSchedule(schedule.schedule_id);
        replaceSchedule(result.schedule);
        upsertTask(result.run);
        appendLog('info', tRef.current('auto.logs.scheduleRun', { name: schedule.name }));
        setNotice({
          kind: 'success',
          text: tRef.current('auto.logs.runStarted', {
            name: result.run.name,
            count: result.run.total_items,
          }),
        });
        void refreshTasks(false);
      } catch (error) {
        const safe = toSafeError(error);
        setSchedulesError(safe);
        reportError(error, schedule.name);
      } finally {
        setScheduleBusyId(null);
      }
    })();
  };

  const changeConcurrency = (value: number): void => {
    const next = Math.max(1, Math.min(8, value));
    if (configBusy || next === concurrency) return;
    setConfigBusy(true);
    void (async () => {
      try {
        const updated = await api.saveTaskConfig(next);
        setTaskConfig(updated);
        setConcurrency(updated.concurrency);
        appendLog('info', tRef.current('auto.logs.concurrency', { n: updated.concurrency }));
        setNotice({
          kind: 'success',
          text: tRef.current('auto.logs.concurrency', { n: updated.concurrency }),
        });
      } catch (error) {
        reportError(error);
      } finally {
        setConfigBusy(false);
      }
    })();
  };

  const handleConnectDevices = (): void => {
    setNav('devices');
    setDetailTargetId(null);
    setMirrorTargetId(null);
    void refreshTargets('refresh');
  };

  const openArtifactPath = async (path: string, mimeHint: string | null = null): Promise<void> => {
    const caseId = evidence?.case_id ?? selectedCaseId;
    if (caseId === null || caseId === undefined) return;
    const cacheKey = `${caseId}\u0000${path}`;
    const cached = artifactCacheRef.current.get(cacheKey);
    if (cached !== undefined) {
      artifactReqRef.current += 1;
      setArtifactView(cached);
      setArtifactLoading(false);
      return;
    }
    const requestId = artifactReqRef.current + 1;
    artifactReqRef.current = requestId;
    setArtifactView({ path, mime: mimeHint ?? '', kind: 'loading' });
    setArtifactLoading(true);
    try {
      const result = await api.evidenceArtifact({ case_id: caseId, path });
      if (artifactReqRef.current !== requestId) return;
      const artifact = result.artifact;
      if (!artifact) {
        setArtifactView(null);
        return;
      }
      const mime = artifact.media_type || mimeHint || '';
      let next: ArtifactViewState;
      if (mime.startsWith('image/')) {
        next = {
          path: artifact.path,
          mime,
          kind: 'image',
          data: artifact.data_base64,
          bytes: artifact.bytes,
        };
      } else if (
        mime.startsWith('text/') ||
        mime.includes('json') ||
        /\.(json|jsonl|md|txt|log)$/i.test(artifact.path)
      ) {
        const full = decodeBase64Text(artifact.data_base64);
        const maxChars = 60_000;
        next = {
          path: artifact.path,
          mime,
          kind: 'text',
          data: full.slice(0, maxChars),
          bytes: artifact.bytes,
          truncated: full.length > maxChars,
        };
      } else {
        next = {
          path: artifact.path,
          mime,
          kind: 'binary',
          bytes: artifact.bytes,
        };
      }
      artifactCacheRef.current.set(cacheKey, next);
      while (artifactCacheRef.current.size > 8) {
        const oldest = artifactCacheRef.current.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        artifactCacheRef.current.delete(oldest);
      }
      setArtifactView(next);
    } catch (error) {
      if (artifactReqRef.current === requestId) {
        setArtifactView(null);
        reportError(error);
      }
    } finally {
      if (artifactReqRef.current === requestId) setArtifactLoading(false);
    }
  };

  // 独立证据详情打开后自动定位第一条可查看内容：优先截图，其次日志附件，
  // 避免首屏只显示空查看器；仍然只按选中项单文件拉取，不批量下载所有证据。
  useEffect(() => {
    if (!evidenceOpen || evidence === null || activeTimelineId !== null) return;
    const timeline = evidence.timeline ?? [];
    const preferred =
      timeline.find((item) => item.kind === 'image' && item.artifact_path !== null) ??
      timeline.find((item) => item.artifact_path !== null) ??
      timeline[0];
    if (preferred === undefined) return;
    setActiveTimelineId(preferred.id);
    if (preferred.artifact_path !== null) {
      void openArtifactPath(preferred.artifact_path, preferred.media_type);
    }
  }, [evidenceOpen, evidence, activeTimelineId, openArtifactPath]);

  const previewImageSrc = (view: PreviewView): string =>
    view.subscription_id && api.id
      ? api.previewStreamUrl(view.subscription_id)
      : api.imageUrl(view.image.uri);

  const retryLiveImage = (event: PreviewImageError, view: PreviewView): void => {
    const id = view.subscription_id;
    if (!id || !api.id) return;
    const img = event.currentTarget;
    const retries = Number(img.dataset.retry ?? '0');
    if (retries >= 5) return;
    img.dataset.retry = String(retries + 1);
    const delay = Math.min(5_000, 500 * 2 ** Math.min(retries, 4));
    window.setTimeout(() => {
      if (!img.isConnected) return;
      if (!img.src.includes(encodeURIComponent(id))) return;
      img.src = `${api.previewStreamUrl(id)}&r=${Date.now()}`;
    }, delay);
  };

  const zoomIn = (): void => setZoom((value) => Math.min(3, Math.round((value + 0.25) * 100) / 100));
  const zoomOut = (): void => setZoom((value) => Math.max(0.5, Math.round((value - 0.25) * 100) / 100));
  const rotateBy = (delta: number): void => setRotation((value) => (((value + delta) % 360) + 360) % 360);
  const resetView = (): void => {
    setZoom(1);
    setRotation(0);
  };

  const statusBadge = (status: DeviceStatus | string): { className: string; label: string } => {
    const map: Record<string, string> = {
      idle: 'auto.status.idle',
      leased: 'auto.status.leased',
      running: 'auto.status.running',
      fault: 'auto.status.fault',
      offline: 'auto.status.offline',
      passed: 'auto.status.passed',
      failed: 'auto.status.failed',
      cancelled: 'auto.status.cancelled',
      queued: 'auto.status.queued',
      skipped: 'auto.status.skipped',
      completed: 'auto.status.completed',
      stopped: 'auto.status.stopped',
    };
    const key = map[status] ?? 'auto.status.offline';
    return { className: `autotest-status autotest-status-${status}`, label: t(key) };
  };

  const viewerControls = (
    <div className="autotest-viewerControls" role="group" aria-label={t('auto.detail.zoom')}>
      <button
        type="button"
        className="autotest-iconBtn"
        onClick={zoomOut}
        disabled={zoom <= 0.5}
        aria-label={t('auto.detail.zoomOut')}
        title={t('auto.detail.zoomOut')}
      >
        −
      </button>
      <span className="autotest-zoomValue" aria-live="polite">
        {t('auto.detail.zoom', { n: Math.round(zoom * 100) })}
      </span>
      <button
        type="button"
        className="autotest-iconBtn"
        onClick={zoomIn}
        disabled={zoom >= 3}
        aria-label={t('auto.detail.zoomIn')}
        title={t('auto.detail.zoomIn')}
      >
        ＋
      </button>
      <span className="autotest-toolbarDivider" />
      <button
        type="button"
        className="autotest-iconBtn"
        onClick={() => rotateBy(-90)}
        aria-label={t('auto.detail.rotateLeft')}
        title={t('auto.detail.rotateLeft')}
      >
        ↺
      </button>
      <span className="autotest-rotationValue" aria-live="polite">
        {t('auto.detail.rotation', { n: rotation })}
      </span>
      <button
        type="button"
        className="autotest-iconBtn"
        onClick={() => rotateBy(90)}
        aria-label={t('auto.detail.rotateRight')}
        title={t('auto.detail.rotateRight')}
      >
        ↻
      </button>
      <button
        type="button"
        className="autotest-btnSmall"
        onClick={resetView}
        disabled={zoom === 1 && rotation === 0}
      >
        {t('auto.detail.resetView')}
      </button>
    </div>
  );

  const pickElement = (index: number): void => {
    const candidate = detailElements[index];
    if (candidate === undefined) {
      setPickedElement(null);
      return;
    }
    setPickedElement({
      ...candidate,
      ...(candidate.bounds !== undefined ? { bounds: { ...candidate.bounds } } : {}),
    });
    // 双向同步：在界面元素列表中点选时，结构树定位到对应节点，预览框不丢选中。
    const treeIndex = findTreeNodeIndexForElement(detailTreeNodes, candidate);
    setSelectedTreeNodeIndex(treeIndex >= 0 ? treeIndex : null);
  };

  const selectTreeNode = (index: number): void => {
    const node = detailTreeNodes[index];
    if (node === undefined) return;
    setSelectedTreeNodeIndex(index);
    // 结构树节点可能是不可交互的容器；有对应元素摘要时同步选中以便直接操作，
    // 否则清空元素选择，仅用结构树边界在预览图上高亮，避免误亮第一个元素。
    const elementIndex = findElementIndexForNode(detailElements, node);
    if (elementIndex >= 0) {
      const candidate = detailElements[elementIndex]!;
      setPickedElement({
        ...candidate,
        ...(candidate.bounds !== undefined ? { bounds: { ...candidate.bounds } } : {}),
      });
    } else {
      setPickedElement(null);
    }
  };

  const toggleTreeNode = (index: number): void => {
    setTreeCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const copyField = (scope: string, field: CopyField, labelKey: string): void => {
    void writeClipboardText(field.value).then((ok) => {
      if (!ok) {
        setNotice({ kind: 'error', text: tRef.current('auto.copy.failed') });
        return;
      }
      setCopiedKey(`${scope}:${field.field}`);
      setNotice({
        kind: 'success',
        text: tRef.current('auto.copy.copied', { label: tRef.current(labelKey) }),
      });
    });
  };

  const renderCopyPanel = (scope: string, fields: CopyField[], testId: string | null): unknown => (
    <div className="autotest-copyPanel" {...(testId !== null ? { 'data-testid': testId } : {})}>
      <div className="autotest-copyTitle">{t('auto.detail.copyFields')}</div>
      {fields.length === 0 ? (
        <p className="autotest-hint">{t('auto.detail.copyEmpty')}</p>
      ) : (
        <div className="autotest-copyGrid">
          {fields.map((field) => {
            const labelKey = `auto.copy.field.${field.field}`;
            const label = t(labelKey);
            const copied = copiedKey === `${scope}:${field.field}`;
            return (
              <div className="autotest-copyField" key={field.field} data-copy-row={field.field}>
                <span className="autotest-copyLabel">{label}</span>
                <code className="autotest-copyValue" title={field.value}>
                  {field.value}
                </code>
                <button
                  type="button"
                  className={`autotest-btnSmall autotest-copyBtn ${copied ? 'isCopied' : ''}`}
                  data-copy-field={field.field}
                  aria-label={`${t('auto.copy.label')} ${label}`}
                  title={`${t('auto.copy.label')} ${label}`}
                  onClick={() => copyField(scope, field, labelKey)}
                >
                  {copied ? '✓' : t('auto.copy.label')}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  const caseStatusKey = (status: string): string => {
    if (status === 'passed' || status === 'failed' || status === 'cancelled' || status === 'running') {
      return `auto.status.${status}`;
    }
    return 'auto.status.completed';
  };

  const renderDeviceCard = (target: TargetCard): unknown => {
    const status = statusOfTarget(target);
    const badge = statusBadge(status);
    const active = activeTaskByTarget.get(target.target_id);
    const progress = active?.item.progress ?? 0;
    const ready = target.status === 'ready';
    const checked = selectedSet.has(target.target_id);
    const name = deviceDisplayName(target);
    const resolution =
      target.resolution !== null && target.resolution !== undefined
        ? `${target.resolution.width} × ${target.resolution.height}`
        : t('auto.devices.unknown');
    const battery =
      target.battery_pct !== null && target.battery_pct !== undefined
        ? `${Math.round(target.battery_pct)}%`
        : t('auto.devices.unknown');
    const alternatives = target.alternate_transports ?? [];
    const channelTitle =
      alternatives.length > 0
        ? t('auto.devices.autoChannelHint', {
            primary: target.transport,
            others: alternatives.join(' / '),
          })
        : target.transport;
    return (
      <article
        key={target.target_id}
        className={`autotest-deviceCard ${checked ? 'isSelected' : ''} ${status === 'running' ? 'isRunning' : ''} ${target.kind === 'web' ? 'is-web' : ''}`}
        data-target-id={target.target_id}
        data-status={status}
        data-transport={target.transport}
        data-kind={target.kind}
      >
        <div className="autotest-cardTop">
          <label className="autotest-checkbox" title={t('auto.devices.selectAria', { name })}>
            <input
              type="checkbox"
              checked={checked}
              disabled={!ready}
              onChange={(event: CheckboxChange) =>
                toggleSelected(target.target_id, event.currentTarget.checked)
              }
              aria-label={t('auto.devices.selectAria', { name })}
            />
            <span className="autotest-checkboxUi" aria-hidden="true">
              {checked ? '✓' : ''}
            </span>
          </label>
          <span className="autotest-kindIcon" data-kind={target.kind} aria-hidden="true">
            <DeviceGlyph kind={target.kind} />
          </span>
          <span className={`autotest-badge ${badge.className}`}>
            <span className="autotest-statusDot" aria-hidden="true" />
            {badge.label}
          </span>
        </div>
        <button
          type="button"
          className="autotest-cardBody"
          onClick={() => openDetail(target)}
          aria-label={t('auto.devices.openDetail', { name })}
        >
          <span className="autotest-deviceName">{name}</span>
          <span className="autotest-deviceSub">
            {kindLabel(target.kind)} · {target.target_id}
          </span>
          {target.kind === 'web' ? (
            <span
              className="autotest-cardMetaGrid autotest-webCardOverview"
              data-testid={`autotest-web-card-overview-${target.target_id}`}
            >
              <span className="autotest-metaItem">
                <span className="autotest-metaLabel">URL / 页面</span>
                <span className="autotest-metaValue">{name}</span>
              </span>
              <span className="autotest-metaItem">
                <span className="autotest-metaLabel">浏览器 / 通道</span>
                <span className="autotest-metaValue">{target.endpoint_hint ?? target.transport}</span>
              </span>
              <span className="autotest-metaItem">
                <span className="autotest-metaLabel">{t('auto.devices.metaResolution')}</span>
                <span className="autotest-metaValue">{resolution}</span>
              </span>
              <span className="autotest-metaItem">
                <span className="autotest-metaLabel">自动化状态</span>
                <span className="autotest-metaValue">
                  {target.runtime_state ?? 'none'} · leases {target.active_leases ?? 0}
                </span>
              </span>
            </span>
          ) : (
            <span className="autotest-cardMetaGrid">
              <span className="autotest-metaItem">
                <span className="autotest-metaLabel">{t('auto.devices.metaOs')}</span>
                <span className="autotest-metaValue">{kindLabel(target.kind)}</span>
              </span>
              <span className="autotest-metaItem">
                <span className="autotest-metaLabel">{t('auto.devices.metaResolution')}</span>
                <span className="autotest-metaValue">{resolution}</span>
              </span>
              <span className="autotest-metaItem">
                <span className="autotest-metaLabel">{t('auto.devices.metaBattery')}</span>
                <span className="autotest-metaValue">{battery}</span>
              </span>
            </span>
          )}
          <span className="autotest-channel" title={channelTitle}>
            {alternatives.length > 0
              ? t('auto.devices.autoChannel', { primary: target.transport })
              : target.transport}
            {alternatives.length > 0 ? ` · ${alternatives.join(' / ')}` : ''}
          </span>
        </button>
        {active !== undefined && (
          <div className="autotest-cardProgress">
            <div className="autotest-progressTrack" aria-hidden="true">
              <div
                className={`autotest-progressFill ${active.item.status === 'queued' ? 'isQueued' : ''}`}
                style={{ width: `${progress}%` }}
              />
            </div>
            <span className="autotest-progressLabel">
              {active.item.status === 'queued'
                ? t('auto.right.queued')
                : `${t('auto.right.inProgress')} ${progress}%`}
            </span>
          </div>
        )}
        <div className="autotest-cardActions">
          <button type="button" className="autotest-btnSmall" onClick={() => openMirror(target)}>
            {t('auto.devices.mirror')}
          </button>
          <button
            type="button"
            className="autotest-btnSmall autotest-btnSmallPrimary"
            onClick={() => {
              if (target.kind === 'web') {
                setDebugPendingTarget(target);
                setDebugModalOpen(true);
                loadBrowserDebugDevices();
              } else {
                openDetail(target);
              }
            }}
          >
            {t('auto.devices.remote')}
          </button>
        </div>
      </article>
    );
  };

  const renderOverview = (): unknown => {
    const filterKeys: Array<'all' | DeviceStatus> = ['all', 'idle', 'leased', 'running', 'fault', 'offline'];
    return (
      <div className="autotest-page">
        {debugModalOpen && debugPendingTarget !== null && (
          <div
            className="autotest-modalBackdrop"
            role="dialog"
            aria-modal="true"
            aria-label={t('auto.detail.browserDebug')}
            data-testid="autotest-debug-modal-overview"
          >
            <div
              className="autotest-panel autotest-settingsCard"
              style={{ maxWidth: 640, width: 'min(92vw, 640px)' }}
            >
              <div className="autotest-panelHead">
                <div>
                  <h3 className="autotest-h3">
                    {t('auto.detail.browserDebug')} · {deviceDisplayName(debugPendingTarget)}
                  </h3>
                  <p className="autotest-pageSub">{t('auto.detail.browserDebugHint')}</p>
                </div>
                <button
                  type="button"
                  className="autotest-btnSmall"
                  onClick={() => {
                    setDebugModalOpen(false);
                    setDebugPendingTarget(null);
                  }}
                >
                  ×
                </button>
              </div>
              {debugError !== null && (
                <p className="autotest-warnText">
                  [{debugError.code}] {errorSummary(t, debugError)}
                </p>
              )}
              <label className="autotest-fieldLabel" htmlFor="autotest-overview-debug-url">
                {t('auto.detail.browserUrl')}
              </label>
              <input
                id="autotest-overview-debug-url"
                className="autotest-textInput"
                type="url"
                value={debugUrl}
                placeholder="https://example.com"
                disabled={debugBusy}
                onChange={(event: TextControlChange) => setDebugUrl(event.currentTarget.value)}
              />
              <div className="autotest-inlineActions">
                <select
                  className="autotest-select"
                  aria-label="Browser"
                  value={debugBrowser}
                  disabled={debugBusy}
                  onChange={(event: TextControlChange) => setDebugBrowser(event.currentTarget.value)}
                >
                  <option value="chromium">Chromium（默认）</option>
                  <option value="chrome">Google Chrome</option>
                  <option value="msedge">Microsoft Edge</option>
                  <option value="firefox">Mozilla Firefox</option>
                  <option value="webkit">WebKit / Safari</option>
                </select>
                <select
                  className="autotest-select"
                  aria-label={t('auto.detail.browserDevice')}
                  value={debugDevice}
                  disabled={debugBusy}
                  onChange={(event: TextControlChange) => setDebugDevice(event.currentTarget.value)}
                >
                  <option value="">{t('auto.detail.browserNoDevice')}</option>
                  {[
                    'iPhone 13',
                    'iPhone 14 Pro Max',
                    'Pixel 7',
                    'Galaxy S9+',
                    'iPad Pro 11',
                    ...debugDevices
                      .map((item) => item.name)
                      .filter(
                        (name) =>
                          ![
                            'iPhone 13',
                            'iPhone 14 Pro Max',
                            'Pixel 7',
                            'Galaxy S9+',
                            'iPad Pro 11',
                          ].includes(name),
                      ),
                  ].map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="autotest-btnSmall"
                  onClick={loadBrowserDebugDevices}
                  disabled={debugBusy}
                >
                  {t('auto.detail.browserDevices')}
                </button>
              </div>
              <div className="autotest-inlineActions">
                <input
                  className="autotest-textInput"
                  type="number"
                  aria-label={t('auto.detail.browserWidth')}
                  placeholder={t('auto.detail.browserWidth')}
                  value={debugWidth}
                  disabled={debugBusy}
                  onChange={(event: TextControlChange) => setDebugWidth(event.currentTarget.value)}
                />
                <input
                  className="autotest-textInput"
                  type="number"
                  aria-label={t('auto.detail.browserHeight')}
                  placeholder={t('auto.detail.browserHeight')}
                  value={debugHeight}
                  disabled={debugBusy}
                  onChange={(event: TextControlChange) => setDebugHeight(event.currentTarget.value)}
                />
                <select
                  className="autotest-select"
                  aria-label={t('auto.detail.browserViewMode')}
                  value={debugEmbedded ? 'embedded' : 'external'}
                  disabled={debugBusy}
                  onChange={(event: TextControlChange) =>
                    setDebugEmbedded(event.currentTarget.value === 'embedded')
                  }
                >
                  <option value="embedded">{t('auto.detail.browserEmbedded')}</option>
                  <option value="external">{t('auto.detail.browserExternal')}</option>
                </select>
              </div>
              <div className="autotest-inlineActions">
                <button
                  type="button"
                  className="autotest-btn autotest-btnPrimary"
                  data-testid="autotest-debug-confirm-overview"
                  onClick={openBrowserDebug}
                  disabled={debugBusy || phase !== 'ready'}
                >
                  {debugBusy ? t('auto.detail.browserOpening') : t('auto.detail.browserOpen')}
                </button>
                <button
                  type="button"
                  className="autotest-btnSmall"
                  onClick={() => {
                    setDebugModalOpen(false);
                    setDebugPendingTarget(null);
                  }}
                  disabled={debugBusy}
                >
                  {t('auto.cases.cancel')}
                </button>
              </div>
            </div>
          </div>
        )}
        <div className="autotest-pageHead">
          <div>
            <h2 className="autotest-h2">{t('auto.devices.title')}</h2>
            <p className="autotest-pageSub">{t('auto.devices.sub')}</p>
          </div>
          <div className="autotest-headActions">
            <button
              type="button"
              className="autotest-btnSmall autotest-btnSmallPrimary"
              onClick={openRemoteConnect}
              disabled={phase !== 'ready'}
            >
              ⇄ {t('auto.devices.remoteConnect')}
            </button>
            <span className="autotest-muted autotest-selectedCount">
              {t('auto.devices.selectedCount', {
                selected: selectedReadyTargets.length,
                ready: readyTargets.length,
              })}
            </span>
            <button
              type="button"
              className="autotest-btnSmall"
              onClick={selectAllVisible}
              disabled={visibleTargets.every((target) => target.status !== 'ready')}
            >
              {t('auto.devices.selectAll')}
            </button>
            <button
              type="button"
              className="autotest-btnSmall"
              onClick={clearSelection}
              disabled={selectedIds.length === 0}
            >
              {t('auto.devices.clear')}
            </button>
          </div>
        </div>
        {listError !== null && (
          <div className="autotest-banner autotest-bannerWarn" role="alert">
            <span>{errorSummary(t, listError)}</span>
            <button
              type="button"
              className="autotest-btnSmall"
              onClick={() => void refreshTargets('refresh')}
            >
              {t('auto.retry')}
            </button>
          </div>
        )}
        <div className="autotest-filterRow">
          <div className="autotest-chips" role="group" aria-label={t('auto.devices.search')}>
            {filterKeys.map((key) => (
              <button
                key={key}
                type="button"
                className={`autotest-filterChip ${filter === key ? 'isActive' : ''}`}
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
              >
                {t(`auto.status.${key}`)}
                <span className="autotest-chipCount">{filterCounts[key]}</span>
              </button>
            ))}
          </div>
        </div>
        {targets.length === 0 ? (
          <div className="autotest-panel autotest-emptyPanel">
            <p className="autotest-emptyTitle">{t('auto.devices.empty')}</p>
          </div>
        ) : visibleTargets.length === 0 ? (
          <div className="autotest-panel autotest-emptyPanel">
            <p className="autotest-emptyTitle">{t('auto.devices.noMatch')}</p>
          </div>
        ) : (
          <div className="autotest-cardGrid">{visibleTargets.map(renderDeviceCard)}</div>
        )}
      </div>
    );
  };

  const renderDetail = (): unknown => {
    if (detailTarget === null) {
      return (
        <div className="autotest-page">
          <div className="autotest-pageHead">
            <button type="button" className="autotest-btnSmall" onClick={backToOverview}>
              ← {t('auto.detail.back')}
            </button>
          </div>
          <div className="autotest-panel autotest-emptyPanel">
            <p className="autotest-emptyTitle">{t('auto.devices.empty')}</p>
          </div>
        </div>
      );
    }
    const name = deviceDisplayName(detailTarget);
    const badge = statusBadge(statusOfTarget(detailTarget));
    const live = detailLive;
    const captureWidth = live?.width ?? detailView?.capture_width ?? detailView?.image.width;
    const captureHeight = live?.height ?? detailView?.capture_height ?? detailView?.image.height;
    const clipElementBounds = (bounds: Rect | undefined): Rect | null =>
      clipPreviewRect(bounds, captureWidth ?? 0, captureHeight ?? 0);
    const selectedInputable = selectedElement?.inputable === true;
    const keyNames = ['enter', 'delete', 'tab', 'escape', 'volume_up', 'volume_down'] as const;
    const rawTreeNodes = detailTreeNodes;
    // 界面元素筛选：三个条件取交集；保留原始下标用于选择/高亮/复制与 ref 对应。
    const elementFiltersActive = elementFilterClickable || elementFilterInputable || elementFilterHasLabel;
    const elementHasLabel = (element: PreviewElement): boolean =>
      (typeof element.name === 'string' && element.name.length > 0 && element.name !== '—') ||
      (typeof element.text === 'string' && element.text.length > 0 && element.text !== '[REDACTED]');
    const displayedDetailElements = detailElements
      .map((element, index) => ({ element, index }))
      .filter(({ element }) => {
        if (elementFilterClickable && element.clickable !== true) return false;
        if (elementFilterInputable && element.inputable !== true) return false;
        if (elementFilterHasLabel && !elementHasLabel(element)) return false;
        return true;
      });
    // 调试会话的结构树与自动化预览是两套数据源，节点总数/截断必须跟随当前来源，
    // 否则会显示旧自动化帧的计数或截断提示。
    const totalTreeNodes = debugPreviewActive
      ? (debugInspect?.total_nodes ?? rawTreeNodes.length)
      : (detailView?.tree?.total_nodes ?? rawTreeNodes.length);
    const minTreePx = parsePxFilter(treeMinPx);
    const treeQuery = treeSearch.trim().toLowerCase();
    const treeMatches = (node: PreviewTreeNode): boolean => {
      const bounds = node.bounds_rounded;
      if (treeHideInvisible && node.visible === false) return false;
      if (treeHideSmall && (bounds === undefined || bounds.w < minTreePx || bounds.h < minTreePx)) {
        return false;
      }
      if (treeInteractiveOnly && node.clickable !== true && node.inputable !== true) return false;
      const label = previewTreeLabel(node);
      if (treeHasLabel && label.length === 0 && previewTreeNodeId(node).length === 0) return false;
      if (treeQuery.length === 0) return true;
      return [node.role ?? '', label, previewTreeNodeId(node), node.xpath ?? '', node.css_path ?? ''].some(
        (value) => value.toLowerCase().includes(treeQuery),
      );
    };
    const treeRows = buildTreeRows(rawTreeNodes, treeMatches);
    const displayedTreeRows = visibleTreeRows(treeRows, treeCollapsed);
    const stageInteractive = detailView !== undefined && (inspectMode || previewActionable);
    const touchMarkStyle: Record<string, string> | undefined =
      touchFeedback !== null &&
      captureWidth !== undefined &&
      captureHeight !== undefined &&
      captureWidth > 0 &&
      captureHeight > 0
        ? {
            left: `${(touchFeedback.x / captureWidth) * 100}%`,
            top: `${(touchFeedback.y / captureHeight) * 100}%`,
          }
        : undefined;
    const autoLeaseMessage =
      autoLeaseStatus === 'acquiring'
        ? t('leases.autoAcquiring')
        : autoLeaseStatus === 'error' && autoLeaseError !== null
          ? t('leases.autoConflict', { error: errorSummary(t, autoLeaseError) })
          : null;
    // 只有“白名单未允许当前前台包”可一键修复；黑名单命中、来源限制或其它
    // 权限错误必须保留显式拒绝语义，不提供绕过按钮。
    const knownEmptyWhitelist =
      safetyPolicy !== null &&
      safetyPolicy.terminals[
        detailTarget.kind === 'ios' ? 'ios' : detailTarget.kind === 'web' ? 'web' : 'android'
      ].whitelist.length === 0;
    const blockedPackageForWhitelist =
      autoLeaseStatus === 'error' &&
      autoLeaseError !== null &&
      autoLeaseError.code === 'PERMISSION_DENIED' &&
      autoLeaseError.details?.reason === 'package_not_allowed' &&
      typeof autoLeaseError.details?.package === 'string' &&
      autoLeaseError.details.package.length > 0 &&
      detailTarget.kind !== 'web' &&
      !knownEmptyWhitelist
        ? autoLeaseError.details.package
        : null;
    const actBlockedMessage = debugPreviewActive
      ? null
      : !ownLease && !inspectMode
        ? (autoLeaseMessage ?? t('actions.needLease'))
        : busy !== null && !inspectMode
          ? t('auto.detail.actionPending')
          : null;
    const perf = performance?.target_id === detailTargetId ? performance : null;
    const batteryValue = perf?.battery_pct ?? detailTarget.battery_pct ?? null;
    const batteryText =
      batteryValue !== null && batteryValue !== undefined
        ? `${Math.round(batteryValue)}%`
        : t('auto.devices.unknown');
    const activeLeaseCount = Math.max(detailTarget.active_leases ?? 0, leases.length);
    const adapterMetrics = perf?.adapter_metrics ?? [];
    const metricCpu = adapterMetrics.find((item) => item.name === 'app.cpu_pct');
    const metricMem = adapterMetrics.find((item) => item.name === 'app.mem_bytes');
    const metricBattery = adapterMetrics.find((item) => item.name === 'battery_pct');
    const extraMetrics = adapterMetrics.filter(
      (item) => item.name !== 'battery_pct' && item.name !== 'app.cpu_pct' && item.name !== 'app.mem_bytes',
    );
    const frameStats = perf?.frame ?? null;
    const actionStats = perf?.actions ?? null;
    const latencyStats =
      actionStats?.latency_ms !== null && typeof actionStats?.latency_ms === 'object'
        ? (actionStats.latency_ms as Record<string, unknown>)
        : null;
    const queueStats = perf?.queue ?? null;
    const batteryPercent =
      batteryValue === null || batteryValue === undefined ? null : Math.max(0, Math.min(100, batteryValue));
    // 导出直接使用当前已脱敏视图：CSV 逐行导出真实样本，JSON 保留完整指标/帧/
    // 动作/队列统计与序列；两种格式都不补造数据，且由本地 Blob 下载，不经服务器。
    const exportPerformance = (format: 'csv' | 'json'): void => {
      if (perf === null) return;
      try {
        const filename = performanceExportFilename(perf, format);
        const content = format === 'csv' ? buildPerformanceCsv(perf) : buildPerformanceJson(perf);
        downloadTextFile(filename, content, format === 'csv' ? PERFORMANCE_CSV_MIME : PERFORMANCE_JSON_MIME);
        setNotice({ kind: 'success', text: t('auto.info.exported', { filename }) });
      } catch (error) {
        setNotice({
          kind: 'error',
          text: t('auto.info.exportFailed', {
            message: error instanceof Error ? error.message : String(error),
          }),
        });
      }
    };
    return (
      <div className={`autotest-page autotest-detailPage is-${detailTarget.kind}`}>
        {detailTarget.kind === 'web' && debugModalOpen && debugSession === null && (
          <div
            className="autotest-modalBackdrop"
            role="dialog"
            aria-modal="true"
            aria-label={t('auto.detail.browserDebug')}
            data-testid="autotest-debug-modal"
          >
            <div
              className="autotest-panel autotest-settingsCard"
              style={{ maxWidth: 620, width: 'min(92vw, 620px)' }}
            >
              <div className="autotest-panelHead">
                <div>
                  <h3 className="autotest-h3">{t('auto.detail.browserDebug')}</h3>
                  <p className="autotest-pageSub">{t('auto.detail.browserDebugHint')}</p>
                </div>
                <button type="button" className="autotest-btnSmall" onClick={() => setDebugModalOpen(false)}>
                  ×
                </button>
              </div>
              {debugError !== null && (
                <p className="autotest-warnText">
                  [{debugError.code}] {errorSummary(t, debugError)}
                </p>
              )}
              <label className="autotest-fieldLabel" htmlFor="autotest-modal-debug-url">
                {t('auto.detail.browserUrl')}
              </label>
              <input
                id="autotest-modal-debug-url"
                className="autotest-textInput"
                type="url"
                value={debugUrl}
                placeholder="https://example.com"
                disabled={debugBusy}
                onChange={(event: TextControlChange) => setDebugUrl(event.currentTarget.value)}
              />
              <div className="autotest-inlineActions">
                <select
                  className="autotest-select"
                  aria-label="Browser"
                  value={debugBrowser}
                  disabled={debugBusy}
                  onChange={(event: TextControlChange) => setDebugBrowser(event.currentTarget.value)}
                >
                  <option value="chromium">Chromium（默认）</option>
                  <option value="chrome">Google Chrome</option>
                  <option value="msedge">Microsoft Edge</option>
                  <option value="firefox">Mozilla Firefox</option>
                  <option value="webkit">WebKit / Safari</option>
                </select>
                <select
                  className="autotest-select"
                  aria-label={t('auto.detail.browserDevice')}
                  value={debugDevice}
                  disabled={debugBusy}
                  onChange={(event: TextControlChange) => setDebugDevice(event.currentTarget.value)}
                >
                  <option value="">{t('auto.detail.browserNoDevice')}</option>
                  {[
                    'iPhone 13',
                    'iPhone 14 Pro Max',
                    'Pixel 7',
                    'Galaxy S9+',
                    'iPad Pro 11',
                    ...debugDevices
                      .map((item) => item.name)
                      .filter(
                        (name) =>
                          ![
                            'iPhone 13',
                            'iPhone 14 Pro Max',
                            'Pixel 7',
                            'Galaxy S9+',
                            'iPad Pro 11',
                          ].includes(name),
                      ),
                  ].map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="autotest-btnSmall"
                  onClick={loadBrowserDebugDevices}
                  disabled={debugBusy}
                >
                  {t('auto.detail.browserDevices')}
                </button>
              </div>
              <div className="autotest-inlineActions">
                <input
                  className="autotest-textInput"
                  type="number"
                  aria-label={t('auto.detail.browserWidth')}
                  placeholder={t('auto.detail.browserWidth')}
                  value={debugWidth}
                  disabled={debugBusy}
                  onChange={(event: TextControlChange) => setDebugWidth(event.currentTarget.value)}
                />
                <input
                  className="autotest-textInput"
                  type="number"
                  aria-label={t('auto.detail.browserHeight')}
                  placeholder={t('auto.detail.browserHeight')}
                  value={debugHeight}
                  disabled={debugBusy}
                  onChange={(event: TextControlChange) => setDebugHeight(event.currentTarget.value)}
                />
              </div>
              <div className="autotest-inlineActions">
                <select
                  className="autotest-select"
                  aria-label={t('auto.detail.browserViewMode')}
                  value={debugEmbedded ? 'embedded' : 'external'}
                  disabled={debugBusy}
                  onChange={(event: TextControlChange) =>
                    setDebugEmbedded(event.currentTarget.value === 'embedded')
                  }
                >
                  <option value="embedded">{t('auto.detail.browserEmbedded')}</option>
                  <option value="external">{t('auto.detail.browserExternal')}</option>
                </select>
                <button
                  type="button"
                  className="autotest-btn autotest-btnPrimary"
                  data-testid="autotest-debug-confirm"
                  onClick={openBrowserDebug}
                  disabled={debugBusy || phase !== 'ready'}
                >
                  {debugBusy ? t('auto.detail.browserOpening') : t('auto.detail.browserOpen')}
                </button>
                <button
                  type="button"
                  className="autotest-btnSmall"
                  onClick={() => setDebugModalOpen(false)}
                  disabled={debugBusy}
                >
                  {t('auto.cases.cancel')}
                </button>
              </div>
            </div>
          </div>
        )}
        <div className="autotest-pageHead autotest-detailHero">
          <div className="autotest-detailIdentity">
            <button type="button" className="autotest-btnSmall autotest-backBtn" onClick={backToOverview}>
              ← {t('auto.detail.back')}
            </button>
            <div className="autotest-detailIdentityMain">
              <h2 className="autotest-h2 autotest-detailTitle">
                {name}
                <span className={`autotest-badge ${badge.className}`}>
                  <span className="autotest-statusDot" aria-hidden="true" />
                  {badge.label}
                </span>
              </h2>
              <div className="autotest-detailMetaRow">
                <span className="autotest-metaChip">{kindLabel(detailTarget.kind)}</span>
                <span className="autotest-metaChip">{detailTarget.transport}</span>
                <span className="autotest-metaChip autotest-mono">{detailTarget.target_id}</span>
                <span className="autotest-metaChip">
                  {t('auto.devices.metaResolution')} {captureWidth ?? '—'} × {captureHeight ?? '—'}
                </span>
                <span className="autotest-metaChip">
                  {t('auto.devices.metaBattery')} {batteryText}
                </span>
                <span className="autotest-metaChip">
                  {t('auto.devices.activeLeases', { n: activeLeaseCount })}
                </span>
              </div>
            </div>
          </div>
          <div className="autotest-headActions">
            <button
              type="button"
              className="autotest-btnSmall"
              aria-expanded={logsOpen}
              onClick={() => setLogsOpen((value) => !value)}
            >
              {t('auto.right.log')}
            </button>
            <button type="button" className="autotest-btnSmall" onClick={() => openMirror(detailTarget)}>
              {t('auto.devices.mirror')}
            </button>
          </div>
        </div>
        {detailTarget.kind === 'web' && (
          <section className="autotest-panel autotest-webWorkspace" data-testid="autotest-web-workspace">
            <div className="autotest-panelHead">
              <div>
                <h3 className="autotest-h3">{t('auto.detail.webWorkspace')}</h3>
                <p className="autotest-pageSub">{t('auto.detail.webWorkspaceHint')}</p>
              </div>
              <div className="autotest-inlineActions">
                {debugSession !== null && debugEmbedded && (
                  <button type="button" className="autotest-btnSmall" onClick={() => setDebugEmbedded(false)}>
                    {t('auto.detail.browserExternal')}
                  </button>
                )}
                {debugSession !== null && !debugEmbedded && (
                  <button type="button" className="autotest-btnSmall" onClick={() => setDebugEmbedded(true)}>
                    {t('auto.detail.browserEmbedded')}
                  </button>
                )}
                {debugSession === null ? (
                  <button
                    type="button"
                    className="autotest-btnSmall autotest-btnSmallPrimary"
                    onClick={() => {
                      setDebugModalOpen(true);
                      loadBrowserDebugDevices();
                    }}
                  >
                    {t('auto.detail.browserDebug')}
                  </button>
                ) : (
                  <button type="button" className="autotest-btnSmall" onClick={closeBrowserDebug}>
                    {t('auto.detail.browserClose')}
                  </button>
                )}
              </div>
            </div>
            {debugSession !== null && (
              <div className="autotest-webDebugNav" data-testid="autotest-web-debug-nav">
                <div className="autotest-inlineActions">
                  <button
                    type="button"
                    className="autotest-btnSmall"
                    data-testid="autotest-debug-back"
                    onClick={() => navigateBrowserDebug('back')}
                    disabled={debugBusy}
                  >
                    ← {t('auto.detail.browserBack')}
                  </button>
                  <button
                    type="button"
                    className="autotest-btnSmall"
                    data-testid="autotest-debug-forward"
                    onClick={() => navigateBrowserDebug('forward')}
                    disabled={debugBusy}
                  >
                    {t('auto.detail.browserForward')} →
                  </button>
                  <button
                    type="button"
                    className="autotest-btnSmall"
                    data-testid="autotest-debug-reload"
                    onClick={() => navigateBrowserDebug('reload')}
                    disabled={debugBusy}
                  >
                    ⟳ {t('auto.detail.browserReload')}
                  </button>
                </div>
                <form
                  className="autotest-webDebugAddress"
                  onSubmit={(event: { preventDefault: () => void }) => {
                    event.preventDefault();
                    const target = debugNavUrl.trim();
                    if (target === '') return;
                    debugNavFocusedRef.current = false;
                    navigateBrowserDebug('goto', { url: target });
                  }}
                >
                  <input
                    className="autotest-textInput autotest-mono"
                    type="text"
                    inputMode="url"
                    aria-label={t('auto.detail.browserAddress')}
                    data-testid="autotest-debug-address"
                    value={debugNavUrl}
                    placeholder="https://example.com"
                    onChange={(event: TextControlChange) => setDebugNavUrl(event.currentTarget.value)}
                    onFocus={() => {
                      debugNavFocusedRef.current = true;
                    }}
                    onBlur={() => {
                      debugNavFocusedRef.current = false;
                    }}
                  />
                  <button
                    type="submit"
                    className="autotest-btnSmall autotest-btnSmallPrimary"
                    data-testid="autotest-debug-go"
                    disabled={debugBusy || debugNavUrl.trim() === ''}
                  >
                    {t('auto.detail.browserGo')}
                  </button>
                </form>
                {debugPages.length > 0 && (
                  <div
                    className="autotest-webDebugTabs"
                    role="tablist"
                    aria-label={t('auto.detail.browserPages')}
                  >
                    {debugPages.map((page, index) => (
                      <button
                        key={page.page_id}
                        type="button"
                        role="tab"
                        aria-selected={page.page_id === debugPageId}
                        className={`autotest-webDebugTab ${page.page_id === debugPageId ? 'isActive' : ''}`}
                        data-testid={`autotest-debug-tab-${page.page_id}`}
                        title={page.url}
                        onClick={() => {
                          if (page.page_id !== debugPageId)
                            navigateBrowserDebug('switch_page', { page_id: page.page_id });
                        }}
                        disabled={debugBusy}
                      >
                        <span className="autotest-webDebugTabIndex">
                          {t('auto.detail.browserPageN', { n: index + 1 })}
                        </span>
                        {shortDebugPageUrl(page.url)}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            {debugNavNotice !== null && (
              <p className="autotest-hint" data-testid="autotest-debug-nav-notice">
                {debugNavNotice}
              </p>
            )}
            {debugSession === null ? (
              <>
                <div className="autotest-webSummaryGrid">
                  <span className="autotest-metaChip">URL / 页面 · {name}</span>
                  <span className="autotest-metaChip">
                    浏览器 / 通道 · {detailTarget.endpoint_hint ?? detailTarget.transport}
                  </span>
                  <span className="autotest-metaChip">
                    分辨率 · {captureWidth ?? '—'} × {captureHeight ?? '—'}
                  </span>
                  <span className="autotest-metaChip">
                    自动化 · {detailTarget.runtime_state ?? 'none'} · leases {detailTarget.active_leases ?? 0}
                  </span>
                </div>
                <p className="autotest-hint">{t('auto.detail.browserNoSession')}</p>
              </>
            ) : (
              <>
                <p className="autotest-metaChip">
                  {debugSession.browser} · {debugSession.device ?? 'desktop'} · {debugSession.viewport.width}×
                  {debugSession.viewport.height} · {debugSession.url}
                </p>
                <p className="autotest-hint">
                  {debugEmbedded ? t('auto.detail.webWorkspaceHint') : t('auto.detail.browserExternal')}
                </p>
              </>
            )}
          </section>
        )}
        <div className="autotest-detailGrid">
          <div className="autotest-detailWorkbench">
            <section className="autotest-panel autotest-previewPanel">
              <div className="autotest-viewerHead">
                <div className="autotest-viewerSummary">
                  <div className="autotest-modeSwitch" role="group" aria-label={t('auto.detail.inspectMode')}>
                    <button
                      type="button"
                      className={`autotest-segment ${!inspectMode ? 'isActive' : ''}`}
                      aria-pressed={!inspectMode}
                      onClick={() => {
                        setInspectMode(false);
                        setInspectError(null);
                        setTouchFeedback(null);
                      }}
                    >
                      {t('auto.detail.actMode')}
                    </button>
                    <button
                      type="button"
                      className={`autotest-segment ${inspectMode ? 'isActive' : ''}`}
                      aria-pressed={inspectMode}
                      onClick={() => {
                        setInspectMode(true);
                        setInspectError(null);
                        setTouchFeedback(null);
                      }}
                    >
                      {t('auto.detail.inspectMode')}
                    </button>
                    <label className="autotest-checkRow" title={t('auto.detail.showRefs')}>
                      <input
                        type="checkbox"
                        data-testid="autotest-toggle-ref-boxes"
                        checked={showRefs}
                        onChange={(event: CheckboxChange) => setShowRefs(event.currentTarget.checked)}
                      />
                      {t('auto.detail.showRefs')}
                    </label>
                  </div>
                  <span className={`autotest-tier autotest-tier-${detailTier ?? 'pending'}`}>
                    {t('auto.detail.tier')} ·{' '}
                    {detailTier !== null ? t(`preview.tier.${detailTier}`) : t('auto.detail.waiting')}
                  </span>
                  {live !== undefined && live.diff !== null && typeof live.diff.ratio === 'number' && (
                    <span className="autotest-metaChip">
                      {t('preview.diff')}: {(live.diff.ratio * 100).toFixed(1)}%
                      {live.diff.structural_changed ? ' · S' : ''}
                    </span>
                  )}
                  <span className="autotest-metaChip">
                    {t('preview.seq')} {live?.seq ?? detailView?.seq ?? '—'}
                  </span>
                  <span className="autotest-metaChip">
                    {t('target.frameAge')} {formatMs(live?.frame_age_ms ?? detailView?.frame_age_ms)}
                  </span>
                </div>
                {viewerControls}
              </div>
              <div className="autotest-viewport" aria-label={t('a11y.preview')}>
                {detailTarget.kind === 'web' && debugSession !== null && debugEmbedded ? (
                  <div
                    ref={debugStageRef}
                    className="autotest-stage autotest-webDebugStage"
                    data-testid="autotest-web-embedded-preview"
                  >
                    {debugShot !== null ? (
                      <img
                        ref={debugImgRef}
                        className={`autotest-stageImg autotest-webDebugImg ${
                          inspectMode ? 'isInspecting' : 'isActionable'
                        }`}
                        data-testid="autotest-web-embedded-screenshot"
                        src={debugShot}
                        alt={t('auto.detail.webWorkspace')}
                        draggable={false}
                        decoding="async"
                        onPointerDown={handleStagePointerDown}
                        onPointerUp={handleStagePointerUp}
                        onPointerCancel={() => {
                          stagePointerRef.current = null;
                        }}
                      />
                    ) : (
                      <div className="autotest-stageEmpty">
                        <span className="autotest-spinner" aria-hidden="true" />
                        <p>{t('auto.detail.browserOpening')}</p>
                      </div>
                    )}
                    {debugShot !== null &&
                      overlayEnabled &&
                      detailElements.map((element, index) => {
                        if (index === safeIndex) return null;
                        const box = clipElementBounds(element.bounds);
                        if (box === null || element.visible === false || element.read_only === true)
                          return null;
                        return (
                          <div
                            key={`debug-${element.ref ?? index}`}
                            aria-hidden="true"
                            data-debug-element-ref={element.ref}
                            className={`autotest-box ${index === safeIndex ? 'isSelected' : ''}`}
                            style={elementBoxStyle(box)}
                            onClick={() => pickElement(index)}
                          />
                        );
                      })}
                    {highlightElementHasArea && selectedElementBounds !== null && (
                      <div
                        aria-hidden="true"
                        data-testid="autotest-debug-selected-element-highlight"
                        className="autotest-box isSelected autotest-selectedBox"
                        style={elementBoxStyle(selectedElementBounds)}
                      />
                    )}
                    {debugShot !== null &&
                      selectedTreeNode !== undefined &&
                      previewElementsExecutable &&
                      // 树选中高亮不依赖“显示元素方框”开关：即使取消勾选元素方框，
                      // 仍要显示当前树节点高亮；方框开启且已映射到元素时由元素框负责选中态。
                      (!overlayEnabled || selectedTreeNodeElementIndex < 0) &&
                      selectedTreeNode.visible !== false &&
                      clipElementBounds(selectedTreeNode.bounds_rounded) !== null && (
                        <div
                          aria-hidden="true"
                          data-testid="autotest-debug-tree-highlight"
                          className="autotest-box isSelected isTreeSelected"
                          style={elementBoxStyle(clipElementBounds(selectedTreeNode.bounds_rounded)!)}
                        />
                      )}
                  </div>
                ) : detailView ? (
                  <div
                    className={`autotest-stage ${inspectMode ? 'isInspecting' : ''}`}
                    style={{ transform: `scale(${zoom}) rotate(${rotation}deg)` }}
                  >
                    <img
                      key={detailView.subscription_id ?? detailView.image.uri ?? 'preview'}
                      className={`autotest-stageImg ${
                        previewActionable && !inspectMode ? 'isActionable' : ''
                      } ${detailView !== undefined && inspectMode ? 'isInspecting' : ''}`}
                      src={previewImageSrc(detailView)}
                      alt={`${t('a11y.preview')} ${name}`}
                      draggable={false}
                      decoding="async"
                      onError={(event: PreviewImageError) => retryLiveImage(event, detailView)}
                      onPointerDown={handleStagePointerDown}
                      onPointerUp={handleStagePointerUp}
                      onPointerCancel={() => {
                        stagePointerRef.current = null;
                      }}
                    />
                    {overlayEnabled &&
                      detailElements.map((element, index) => {
                        if (index === safeIndex) return null;
                        // 先裁剪到截图范围：无障碍树里的零宽/越界占位节点若照原
                        // bounds 绘制，会画出伪边框并撑出横向滚动条；裁剪后没有
                        // 正面积时只保留列表条目，不生成视觉或动作区域。
                        const box = clipElementBounds(element.bounds);
                        if (box === null) return null;
                        // 逐元素签权：只有服务端已签发 ref、非只读且可见的稳定
                        // 元素才渲染可执行坐标框；刚变化/新增的只读元素不画框。
                        if (
                          element.visible === false ||
                          element.read_only === true ||
                          typeof element.ref !== 'string' ||
                          element.ref.length === 0
                        ) {
                          return null;
                        }
                        const hasLabel =
                          (typeof element.name === 'string' &&
                            element.name.length > 0 &&
                            element.name !== '—') ||
                          (typeof element.text === 'string' &&
                            element.text.length > 0 &&
                            element.text !== '[REDACTED]');
                        if (
                          index !== safeIndex &&
                          element.clickable !== true &&
                          element.inputable !== true &&
                          !hasLabel
                        ) {
                          return null;
                        }
                        // 结构框仅用于可视化命中范围：pointer-events 在 CSS 中关闭，
                        // 让真实的指针事件始终命中底层图片并换算到采集坐标。
                        return (
                          <div
                            key={`${element.ref ?? index}`}
                            aria-hidden="true"
                            data-element-ref={element.ref}
                            className={`autotest-box ${index === safeIndex ? 'isSelected' : ''}`}
                            style={elementBoxStyle(box)}
                            onClick={() => pickElement(index)}
                          />
                        );
                      })}
                    {highlightElementHasArea && selectedElementBounds !== null && (
                      <div
                        aria-hidden="true"
                        data-testid="autotest-selected-element-highlight"
                        className="autotest-box isSelected autotest-selectedBox"
                        style={elementBoxStyle(selectedElementBounds)}
                      />
                    )}
                    {selectedTreeNode !== undefined &&
                      previewElementsExecutable &&
                      // 同调试分支：树选中是用户显式定位结果，不应被取消勾选的
                      // ref 方框开关隐藏，否则选中结构树后预览区没有任何反馈。
                      (!overlayEnabled || selectedTreeNodeElementIndex < 0) &&
                      selectedTreeNode.visible !== false &&
                      clipElementBounds(selectedTreeNode.bounds_rounded) !== null && (
                        <div
                          aria-hidden="true"
                          data-testid="autotest-tree-highlight"
                          className="autotest-box isSelected isTreeSelected"
                          style={elementBoxStyle(clipElementBounds(selectedTreeNode.bounds_rounded)!)}
                        />
                      )}
                    {touchMarkStyle !== undefined && touchFeedback !== null && (
                      <span
                        className={`autotest-touchMark autotest-touchMark-${touchFeedback.kind}`}
                        style={touchMarkStyle}
                        aria-hidden="true"
                      />
                    )}
                  </div>
                ) : (
                  <div className="autotest-stageEmpty">
                    {activePreviewIssue?.state === 'error' && activePreviewIssue.error ? (
                      <>
                        <p className="autotest-errorText">
                          [{activePreviewIssue.error.code}] {errorSummary(t, activePreviewIssue.error)}
                        </p>
                        <button
                          type="button"
                          className="autotest-btnSmall"
                          onClick={() => setPreviewRetryNonce((value) => value + 1)}
                        >
                          {t('auto.retry')}
                        </button>
                      </>
                    ) : (
                      <>
                        <span className="autotest-spinner" aria-hidden="true" />
                        <p>{t('auto.detail.waiting')}</p>
                      </>
                    )}
                  </div>
                )}
              </div>
              <div className="autotest-previewFoot">
                <span className={actBlockedMessage !== null ? 'autotest-warnText' : 'autotest-hint'}>
                  {inspectMode
                    ? t('auto.detail.inspectHint')
                    : debugPreviewActive
                      ? t('auto.detail.webDebugControlHint')
                      : (actBlockedMessage ??
                        (stageInteractive && !inspectMode
                          ? t('auto.detail.actScreenHint')
                          : t('auto.detail.frameHint')))}
                </span>
                {captureWidth !== undefined && captureHeight !== undefined && (
                  <span className="autotest-metaChip">
                    {t('preview.captureSize')} {captureWidth} × {captureHeight}
                  </span>
                )}
                {detailView?.stale_reason && !detailView.valid && (
                  <span className="autotest-warnText">
                    {t('preview.frame')}:{' '}
                    {detailStaleReasonKey !== null ? t(detailStaleReasonKey) : detailView.stale_reason}
                  </span>
                )}
              </div>
              {inspectMode && (
                <div className="autotest-inspectPanel" aria-live="polite">
                  {inspectError && <p className="autotest-warnText">{inspectError}</p>}
                  {inspectedPoint && (
                    <>
                      <div className="autotest-inspectSummary">
                        <span
                          className="autotest-colorSwatch"
                          style={{ background: inspectedPoint.hex }}
                          aria-hidden="true"
                        />
                        <strong className="autotest-mono" data-testid="autotest-picked-color">
                          {inspectedPoint.hex} · {inspectedPoint.color}
                        </strong>
                        <span className="autotest-metaChip">
                          {t('auto.detail.sampledPoint')}: {inspectedPoint.x}, {inspectedPoint.y}
                        </span>
                        <span className="autotest-metaChip">
                          {t('preview.seq')} {inspectedPoint.seq}
                        </span>
                      </div>
                      <div className="autotest-inspectGrid">
                        <div>
                          <h4 className="autotest-h4">{t('auto.detail.hierarchy')}</h4>
                          {inspectedPoint.chain === undefined || inspectedPoint.chain.length === 0 ? (
                            <p className="autotest-empty autotest-smallEmpty">
                              {t('auto.detail.hierarchyEmpty')}
                            </p>
                          ) : (
                            <ol className="autotest-hierarchyList" data-testid="autotest-hierarchy">
                              {inspectedPoint.chain.map((node, index) => (
                                <li
                                  key={`${node.role ?? 'node'}-${index}`}
                                  className={node === inspectedPoint.node ? 'isDeepest' : ''}
                                >
                                  <span className="autotest-elementRole">{node.role ?? 'element'}</span>
                                  <span>{previewTreeLabel(node) || previewTreeNodeId(node) || '—'}</span>
                                  {node.bounds_rounded && (
                                    <span className="autotest-elementMeta">
                                      {node.bounds_rounded.x},{node.bounds_rounded.y} {node.bounds_rounded.w}×
                                      {node.bounds_rounded.h}
                                    </span>
                                  )}
                                </li>
                              ))}
                            </ol>
                          )}
                        </div>
                        {inspectedPoint.node !== undefined && (
                          <div>
                            <h4 className="autotest-h4">{t('auto.detail.nodeInfo')}</h4>
                            <div className="autotest-nodeSummary">
                              <span className="autotest-chip autotest-chipBlue">
                                {inspectedPoint.node.role ?? 'element'}
                              </span>
                              {previewTreeLabel(inspectedPoint.node) && (
                                <span>{previewTreeLabel(inspectedPoint.node)}</span>
                              )}
                              {previewTreeNodeId(inspectedPoint.node) && (
                                <span className="autotest-mono">
                                  {previewTreeNodeId(inspectedPoint.node)}
                                </span>
                              )}
                            </div>
                            {inspectedPoint.node.bounds_rounded && (
                              <p className="autotest-mono">
                                {inspectedPoint.node.bounds_rounded.x},{inspectedPoint.node.bounds_rounded.y}{' '}
                                {inspectedPoint.node.bounds_rounded.w}×{inspectedPoint.node.bounds_rounded.h}
                              </p>
                            )}
                            <div className="autotest-nodeFlags">
                              <span className="autotest-metaChip">
                                {inspectedPoint.node.visible === false
                                  ? t('auto.detail.invisible')
                                  : t('auto.detail.visible')}
                              </span>
                              {inspectedPoint.node.clickable === true && (
                                <span className="autotest-metaChip">{t('auto.detail.clickable')}</span>
                              )}
                              {inspectedPoint.node.inputable === true && (
                                <span className="autotest-metaChip">{t('auto.detail.inputable')}</span>
                              )}
                              {inspectedPoint.node.sensitive === true && (
                                <span className="autotest-metaChip">{t('auto.detail.sensitive')}</span>
                              )}
                              <span className="autotest-metaChip">
                                {inspectedPoint.node.enabled === false
                                  ? t('auto.detail.disabled')
                                  : t('auto.detail.enabled')}
                              </span>
                            </div>
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}
            </section>
            <section className="autotest-panel autotest-controlPanel">
              <div className="autotest-panelHead">
                <h3 className="autotest-h3">{t('auto.detail.control')}</h3>
                {ownLease && (
                  <div className="autotest-inlineActions">
                    {autoLeaseStatus === 'held' && (
                      <span className="autotest-chip autotest-chipBlue">{t('leases.autoHeld')}</span>
                    )}
                    <span className="autotest-metaChip">
                      {t(`leases.mode.${ownLease.mode}`)} · {formatMs(ownLease.remaining_ttl_ms)}
                    </span>
                  </div>
                )}
              </div>
              {ownLease ? (
                <div className="autotest-leaseBox">
                  <p className="autotest-okText">{t('leases.current')}</p>
                  <p className="autotest-hint">{t('leases.autoHint')}</p>
                  <div className="autotest-inlineActions">
                    <button
                      type="button"
                      className="autotest-btnSmall"
                      onClick={renewLease}
                      disabled={busy !== null}
                    >
                      {t('leases.renew')}
                    </button>
                    <button
                      type="button"
                      className="autotest-btnSmall autotest-btnDanger"
                      onClick={releaseLease}
                      disabled={busy !== null}
                    >
                      {t('leases.release')}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="autotest-leaseBox" data-testid="autotest-auto-lease-state">
                  {autoLeaseStatus === 'acquiring' && (
                    <p className="autotest-hint autotest-inlineActions" role="status">
                      <span className="autotest-spinner" aria-hidden="true" />
                      {t('leases.autoAcquiring')}
                    </p>
                  )}
                  {autoLeaseStatus === 'paused' && (
                    <p className="autotest-hint" role="status">
                      {t('leases.autoPaused')}
                    </p>
                  )}
                  {autoLeaseStatus === 'error' && autoLeaseError !== null && (
                    <div className="autotest-banner autotest-bannerWarn" role="alert">
                      <div className="autotest-bannerContent">
                        <span>{t('leases.autoConflict', { error: errorSummary(t, autoLeaseError) })}</span>
                        {quickWhitelistError !== null && (
                          <span className="autotest-bannerDetail">
                            {errorSummary(t, quickWhitelistError)}
                          </span>
                        )}
                      </div>
                      <div className="autotest-inlineActions autotest-bannerActions">
                        {blockedPackageForWhitelist !== null && (
                          <button
                            type="button"
                            className="autotest-btnSmall autotest-btnQuickAllow"
                            data-testid="autotest-lease-whitelist-add"
                            data-package={blockedPackageForWhitelist}
                            title={t('leases.autoAllowPackageHint')}
                            onClick={allowBlockedPackageAndRetry}
                            disabled={quickWhitelistBusy || busy !== null}
                          >
                            <span aria-hidden="true">＋</span>{' '}
                            {quickWhitelistBusy
                              ? t('leases.autoAllowPackageBusy')
                              : t('leases.autoAllowPackage')}
                          </button>
                        )}
                        <button
                          type="button"
                          className="autotest-btnSmall"
                          onClick={retryAutoLease}
                          disabled={quickWhitelistBusy}
                        >
                          {t('leases.autoRetry')}
                        </button>
                      </div>
                    </div>
                  )}
                  <p className="autotest-hint">{t('leases.autoHint')}</p>
                  {allowShared && (
                    <label className="autotest-checkRow">
                      <input
                        type="checkbox"
                        checked={sharedOptIn}
                        onChange={(event: CheckboxChange) => setSharedOptIn(event.currentTarget.checked)}
                      />
                      {t('leases.sharedRisk')}
                    </label>
                  )}
                  {allowShared && sharedOptIn && (
                    <p className="autotest-warnText">{t('leases.sharedHint')}</p>
                  )}
                  <div className="autotest-inlineActions">
                    <button
                      type="button"
                      className="autotest-btn autotest-btnPrimary"
                      onClick={() => requestLease('exclusive')}
                      disabled={busy !== null || phase !== 'ready' || autoLeaseStatus === 'acquiring'}
                    >
                      {t('leases.acquireExclusive')}
                    </button>
                    {allowShared && (
                      <button
                        type="button"
                        className="autotest-btn autotest-btnDanger"
                        onClick={() => requestLease('shared')}
                        disabled={
                          busy !== null ||
                          !sharedOptIn ||
                          phase !== 'ready' ||
                          autoLeaseStatus === 'acquiring'
                        }
                      >
                        {t('leases.acquireShared')}
                      </button>
                    )}
                  </div>
                </div>
              )}
              {leases.length > 0 && (
                <ul className="autotest-leaseList">
                  {leases.map((entry, index) => (
                    <li key={entry.lease_id ?? `lease-${index}`}>
                      <span>{entry.mine ? t('leases.me') : (entry.owner_label ?? t('leases.other'))}</span>
                      <span>
                        {t(`leases.mode.${entry.mode}`)} · {formatMs(entry.remaining_ttl_ms)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <div className="autotest-controlDivider" />
              {actBlockedMessage !== null && <p className="autotest-warnText">{actBlockedMessage}</p>}
              <div className="autotest-controlSection">
                <div className="autotest-controlSectionTitle">{t('auto.detail.gestures')}</div>
                <div className="autotest-gestureRow">
                  <button
                    type="button"
                    className="autotest-keyBtn"
                    disabled={!canUseControlPanel || debugBusy}
                    onClick={() => performSwipe('up')}
                  >
                    ↑ {t('auto.detail.swipeUp')}
                  </button>
                  <button
                    type="button"
                    className="autotest-keyBtn"
                    disabled={!canUseControlPanel || debugBusy}
                    onClick={() => performSwipe('down')}
                  >
                    ↓ {t('auto.detail.swipeDown')}
                  </button>
                  <button
                    type="button"
                    className="autotest-keyBtn"
                    disabled={!canUseControlPanel || debugBusy}
                    onClick={() => sendKeyAction('home')}
                  >
                    {t('actions.key.home')}
                  </button>
                  <button
                    type="button"
                    className="autotest-keyBtn"
                    disabled={!canUseControlPanel || debugBusy}
                    onClick={() => sendKeyAction('back')}
                  >
                    {t('actions.key.back')}
                  </button>
                </div>
              </div>
              <div className="autotest-controlSection">
                <label className="autotest-fieldLabel" htmlFor="autotest-input">
                  {t('actions.inputLabel')}
                </label>
                <textarea
                  id="autotest-input"
                  className="autotest-textInput"
                  rows={2}
                  value={inputText}
                  placeholder={t('actions.inputPlaceholder')}
                  onChange={(event: TextControlChange) => setInputText(event.currentTarget.value)}
                />
                <div className="autotest-inlineActions">
                  <button
                    type="button"
                    className="autotest-btnSmall"
                    disabled={
                      !canAct ||
                      debugBusy ||
                      inputText.length === 0 ||
                      (selectedElement !== undefined && (!selectedInputable || !selectedElementExecutable))
                    }
                    onClick={() => inputIntoSelected('input')}
                  >
                    {t('actions.input')}
                  </button>
                  <button
                    type="button"
                    className="autotest-btnSmall"
                    disabled={
                      !canAct ||
                      debugBusy ||
                      inputText.length === 0 ||
                      !selectedInputable ||
                      !selectedElementExecutable
                    }
                    onClick={() => inputIntoSelected('set_text')}
                  >
                    {t('actions.set_text')}
                  </button>
                  <button
                    type="button"
                    className="autotest-btnSmall autotest-btnSmallPrimary"
                    disabled={!selectedElementExecutable || debugBusy}
                    onClick={clickSelectedElement}
                  >
                    {t('actions.clickElement')}
                  </button>
                </div>
                {(!canAct || (selectedElement !== undefined && !selectedElementExecutable)) && (
                  <p
                    className="autotest-hint autotest-readonlyHint"
                    data-testid="autotest-element-actions-disabled-hint"
                  >
                    {selectedElement !== undefined && !selectedElementExecutable
                      ? !selectedElementHasArea
                        ? t('auto.detail.selectedElementNoArea')
                        : t('auto.detail.selectedElementNotStable')
                      : t('auto.detail.elementActionsNeedStatic')}
                  </p>
                )}
              </div>
              <div className="autotest-controlSection">
                <div className="autotest-controlSectionTitle">{t('auto.detail.keys')}</div>
                <div className="autotest-keyGrid">
                  {keyNames.map((key) => (
                    <button
                      key={key}
                      type="button"
                      className="autotest-keyBtn"
                      disabled={!canUseControlPanel || debugBusy}
                      onClick={() => sendKey(key)}
                    >
                      {t(`actions.key.${key}`)}
                    </button>
                  ))}
                </div>
              </div>
              <div className="autotest-controlFoot">
                {selectedElement ? (
                  <span className="autotest-selectedElement">
                    {t('auto.detail.selected')}: {selectedElement.role ?? 'element'}
                    {selectedElement.name ? ` · ${selectedElement.name}` : ''}
                  </span>
                ) : (
                  <span className="autotest-selectedElement">{t('auto.detail.noSelection')}</span>
                )}
                <button
                  type="button"
                  className="autotest-btnSmall"
                  onClick={releaseControl}
                  disabled={busy !== null || phase !== 'ready'}
                >
                  {t('leases.releaseControl')}
                </button>
              </div>
            </section>
          </div>
          <section className="autotest-panel autotest-inspectorPanel">
            <div className="autotest-inspectorHead">
              <div>
                <h3 className="autotest-h3">{t('auto.detail.inspector')}</h3>
                <p className="autotest-pageSub">{t('auto.detail.inspectorHint')}</p>
              </div>
              <div className="autotest-inspectorTabs" role="tablist" aria-label={t('auto.detail.inspector')}>
                <button
                  id="autotest-detail-tab-elements"
                  type="button"
                  role="tab"
                  aria-selected={detailTab === 'elements'}
                  aria-controls="autotest-detail-tabpanel"
                  className={`autotest-inspectorTab ${detailTab === 'elements' ? 'isActive' : ''}`}
                  onClick={() => setDetailTab('elements')}
                >
                  {t('auto.detail.tabElements')}
                  <span className="autotest-tabCount" data-testid="autotest-element-count">
                    {elementFiltersActive
                      ? `${displayedDetailElements.length}/${detailElements.length}`
                      : detailElements.length}
                  </span>
                </button>
                <button
                  id="autotest-detail-tab-tree"
                  type="button"
                  role="tab"
                  aria-selected={detailTab === 'tree'}
                  aria-controls="autotest-detail-tabpanel"
                  className={`autotest-inspectorTab ${detailTab === 'tree' ? 'isActive' : ''}`}
                  onClick={() => setDetailTab('tree')}
                >
                  {t('auto.detail.tabTree')}
                  <span className="autotest-tabCount" data-testid="autotest-tree-count">
                    {treeRows.length}/{totalTreeNodes}
                  </span>
                </button>
                <button
                  id="autotest-detail-tab-terminal"
                  type="button"
                  role="tab"
                  aria-selected={detailTab === 'terminal'}
                  aria-controls="autotest-detail-tabpanel"
                  className={`autotest-inspectorTab ${detailTab === 'terminal' ? 'isActive' : ''}`}
                  onClick={() => setDetailTab('terminal')}
                >
                  {t('auto.detail.tabTerminal')}
                </button>
                <button
                  id="autotest-detail-tab-info"
                  type="button"
                  role="tab"
                  aria-selected={detailTab === 'info'}
                  aria-controls="autotest-detail-tabpanel"
                  className={`autotest-inspectorTab ${detailTab === 'info' ? 'isActive' : ''}`}
                  onClick={() => setDetailTab('info')}
                >
                  {t('auto.detail.tabInfo')}
                </button>
              </div>
            </div>
            {inspectorCopy !== null &&
              renderCopyPanel(inspectorCopy.scope, inspectorCopy.fields, inspectorCopy.testId)}
            <div
              id="autotest-detail-tabpanel"
              className="autotest-inspectorBody"
              role="tabpanel"
              aria-labelledby={`autotest-detail-tab-${detailTab}`}
            >
              {detailTab === 'elements' && (
                <div className="autotest-elementsPanel">
                  <div className="autotest-treeFilters">
                    <label className="autotest-checkRow">
                      <input
                        type="checkbox"
                        data-testid="autotest-element-filter-clickable"
                        checked={elementFilterClickable}
                        onChange={(event: CheckboxChange) =>
                          setElementFilterClickable(event.currentTarget.checked)
                        }
                      />
                      {t('auto.detail.elementFilterClickable')}
                    </label>
                    <label className="autotest-checkRow">
                      <input
                        type="checkbox"
                        data-testid="autotest-element-filter-inputable"
                        checked={elementFilterInputable}
                        onChange={(event: CheckboxChange) =>
                          setElementFilterInputable(event.currentTarget.checked)
                        }
                      />
                      {t('auto.detail.elementFilterInputable')}
                    </label>
                    <label className="autotest-checkRow">
                      <input
                        type="checkbox"
                        data-testid="autotest-element-filter-has-label"
                        checked={elementFilterHasLabel}
                        onChange={(event: CheckboxChange) =>
                          setElementFilterHasLabel(event.currentTarget.checked)
                        }
                      />
                      {t('auto.detail.elementFilterHasLabel')}
                    </label>
                  </div>
                  <p className="autotest-hint">{t('auto.detail.elementsHint')}</p>
                  {detailView?.elements_truncated === true ||
                  (detailView?.elements_total ?? 0) > detailElements.length ? (
                    <p className="autotest-hint" data-testid="autotest-elements-truncated">
                      {t('auto.detail.elementsTruncated', {
                        total: detailView?.elements_total ?? detailElements.length,
                        shown: detailElements.length,
                      })}
                    </p>
                  ) : null}
                  {detailElements.length === 0 ? (
                    <p className="autotest-empty autotest-smallEmpty">{t('auto.detail.elementsEmpty')}</p>
                  ) : displayedDetailElements.length === 0 ? (
                    <p className="autotest-empty autotest-smallEmpty">
                      {t('auto.detail.elementsFilterEmpty')}
                    </p>
                  ) : (
                    <div className="autotest-elementList" role="list">
                      {displayedDetailElements.map(({ element, index }) => (
                        <button
                          key={`${element.ref ?? index}`}
                          type="button"
                          role="listitem"
                          aria-pressed={index === safeIndex}
                          className={`autotest-element ${index === safeIndex ? 'isSelected' : ''}`}
                          data-element-ref={element.ref ?? ''}
                          data-readonly={element.read_only === true ? 'true' : 'false'}
                          data-clickable={element.clickable === true ? 'true' : 'false'}
                          data-inputable={element.inputable === true ? 'true' : 'false'}
                          onClick={() => pickElement(index)}
                        >
                          <span className="autotest-elementRole">{element.role ?? 'element'}</span>
                          <span className="autotest-elementText">
                            {element.name ?? element.text ?? (showRefs ? element.ref : undefined) ?? '—'}
                          </span>
                          <span className="autotest-elementFlags">
                            {element.clickable === true && (
                              <span className="autotest-chip autotest-chipBlue" data-flag="clickable">
                                {t('auto.detail.clickable')}
                              </span>
                            )}
                            {element.inputable === true && (
                              <span className="autotest-chip autotest-chipBlue" data-flag="inputable">
                                {t('auto.detail.inputable')}
                              </span>
                            )}
                          </span>
                          <span className="autotest-elementMeta">
                            {element.bounds !== undefined
                              ? `${Math.round(element.bounds.x)},${Math.round(element.bounds.y)} ${Math.round(
                                  element.bounds.w,
                                )}×${Math.round(element.bounds.h)}`
                              : '—'}
                            {element.sensitive ? ` · ${t('elements.sensitive')}` : ''}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {detailTab === 'tree' && (
                <div className="autotest-treePanel">
                  {detailView?.tree?.truncated === true ? (
                    <p className="autotest-hint" data-testid="autotest-tree-truncated">
                      {t('auto.detail.treeTruncatedCount', {
                        total: detailView.tree.total_nodes ?? totalTreeNodes,
                        shown: rawTreeNodes.length,
                      })}
                    </p>
                  ) : null}
                  <div className="autotest-treeFilters">
                    <label className="autotest-checkRow">
                      <input
                        type="checkbox"
                        checked={treeHideInvisible}
                        onChange={(event: CheckboxChange) =>
                          setTreeHideInvisible(event.currentTarget.checked)
                        }
                      />
                      {t('auto.detail.treeHideInvisible')}
                    </label>
                    <label className="autotest-checkRow">
                      <input
                        type="checkbox"
                        checked={treeHideSmall}
                        onChange={(event: CheckboxChange) => setTreeHideSmall(event.currentTarget.checked)}
                      />
                      {t('auto.detail.treeHideSmall')}
                    </label>
                    <label className="autotest-treePx">
                      <span>{t('auto.detail.treeMinPx')}</span>
                      <input
                        className="autotest-input autotest-pxInput"
                        type="number"
                        min={0}
                        max={10000}
                        step={1}
                        value={treeMinPx}
                        onChange={(event: TextControlChange) => setTreeMinPx(event.currentTarget.value)}
                      />
                    </label>
                    <label className="autotest-checkRow">
                      <input
                        type="checkbox"
                        checked={treeInteractiveOnly}
                        onChange={(event: CheckboxChange) =>
                          setTreeInteractiveOnly(event.currentTarget.checked)
                        }
                      />
                      {t('auto.detail.treeInteractiveOnly')}
                    </label>
                    <label className="autotest-checkRow">
                      <input
                        type="checkbox"
                        checked={treeHasLabel}
                        onChange={(event: CheckboxChange) => setTreeHasLabel(event.currentTarget.checked)}
                      />
                      {t('auto.detail.treeHasLabel')}
                    </label>
                    <input
                      className="autotest-input autotest-treeSearch"
                      type="search"
                      aria-label={t('auto.detail.treeSearch')}
                      placeholder={t('auto.detail.treeSearch')}
                      value={treeSearch}
                      onChange={(event: TextControlChange) => setTreeSearch(event.currentTarget.value)}
                    />
                  </div>
                  {(debugPreviewActive
                    ? debugInspect?.truncated === true
                    : detailView?.tree?.truncated === true) && (
                    <p className="autotest-warnText">{t('auto.detail.treeTruncated')}</p>
                  )}
                  <p className="autotest-hint">{t('auto.detail.treeHint')}</p>
                  {rawTreeNodes.length === 0 ? (
                    <p className="autotest-empty autotest-smallEmpty">{t('auto.detail.elementsEmpty')}</p>
                  ) : treeRows.length === 0 ? (
                    <p className="autotest-empty autotest-smallEmpty">{t('auto.detail.treeEmpty')}</p>
                  ) : (
                    <div
                      className="autotest-treeList"
                      role="tree"
                      aria-label={t('auto.detail.tree')}
                      data-testid="autotest-tree-list"
                    >
                      {displayedTreeRows.map((row) => {
                        const node = rawTreeNodes[row.index]!;
                        const bounds = node.bounds_rounded;
                        const label = previewTreeLabel(node);
                        const nodeId = previewTreeNodeId(node);
                        const selected = selectedTreeNodeIndex === row.index;
                        const collapsed = treeCollapsed.has(row.index);
                        return (
                          <div
                            key={`${row.index}-${node.role ?? 'node'}-${bounds?.x ?? 0}-${bounds?.y ?? 0}`}
                            role="treeitem"
                            tabIndex={0}
                            aria-level={row.depth + 1}
                            aria-selected={selected}
                            aria-expanded={row.hasChildren ? !collapsed : undefined}
                            data-tree-index={row.index}
                            data-depth={row.depth}
                            data-parent-index={row.parentIndex ?? ''}
                            data-matched={row.matched ? 'true' : 'false'}
                            className={`autotest-treeRow ${node.visible === false ? 'isHidden' : ''} ${
                              node.sensitive === true ? 'isSensitive' : ''
                            } ${selected ? 'isSelected' : ''} ${!row.matched ? 'isContext' : ''}`}
                            data-visible={node.visible === false ? 'false' : 'true'}
                            // 深层真实树（实测可达 20+ 层）视觉缩进封顶，避免把节点内容挤出窄屏；
                            // 实际 depth 仍完整保留在 data-depth 与 aria-level 中。
                            style={{ paddingLeft: `${8 + Math.min(row.depth, 12) * 16}px` }}
                            onClick={() => selectTreeNode(row.index)}
                            onKeyDown={(event: { key: string; preventDefault: () => void }) => {
                              if (event.key !== 'Enter' && event.key !== ' ') return;
                              event.preventDefault();
                              selectTreeNode(row.index);
                            }}
                          >
                            {row.hasChildren ? (
                              <button
                                type="button"
                                className="autotest-treeToggle"
                                aria-label={
                                  collapsed ? t('auto.detail.treeExpand') : t('auto.detail.treeCollapse')
                                }
                                aria-expanded={!collapsed}
                                onClick={(event: { stopPropagation: () => void }) => {
                                  event.stopPropagation();
                                  toggleTreeNode(row.index);
                                }}
                              >
                                {collapsed ? '▸' : '▾'}
                              </button>
                            ) : (
                              <span className="autotest-treeToggleSpacer" aria-hidden="true" />
                            )}
                            <span className="autotest-elementRole">{node.role ?? 'element'}</span>
                            <span className="autotest-treeLabel">
                              {label || '—'}
                              {showRefs && nodeId && (
                                <span className="autotest-mono autotest-treeNodeId"> · {nodeId}</span>
                              )}
                            </span>
                            <span className="autotest-treeFlags">
                              {node.visible === false && (
                                <span className="autotest-chip">{t('auto.detail.invisible')}</span>
                              )}
                              {node.clickable === true && (
                                <span className="autotest-chip autotest-chipBlue">
                                  {t('auto.detail.clickable')}
                                </span>
                              )}
                              {node.inputable === true && (
                                <span className="autotest-chip autotest-chipBlue">
                                  {t('auto.detail.inputable')}
                                </span>
                              )}
                              {node.sensitive === true && (
                                <span className="autotest-chip">{t('auto.detail.sensitive')}</span>
                              )}
                            </span>
                            <span className="autotest-elementMeta">
                              {bounds ? `${bounds.x},${bounds.y} ${bounds.w}×${bounds.h}` : '—'}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
              {detailTab === 'terminal' && (
                <div className="autotest-terminalPanel">
                  {detailTarget.kind !== 'android' ? (
                    detailTarget.kind === 'web' ? (
                      <div className="autotest-browserDebug">
                        <h4 className="autotest-h4">{t('auto.detail.browserDebug')}</h4>
                        <p className="autotest-hint">{t('auto.detail.browserDebugHint')}</p>
                        {debugError !== null && (
                          <p className="autotest-warnText">
                            [{debugError.code}] {errorSummary(t, debugError)}
                          </p>
                        )}
                        <label className="autotest-fieldLabel" htmlFor="autotest-debug-url">
                          {t('auto.detail.browserUrl')}
                        </label>
                        <input
                          id="autotest-debug-url"
                          className="autotest-textInput"
                          type="url"
                          value={debugUrl}
                          placeholder="https://example.com"
                          disabled={debugBusy || debugSession !== null}
                          onChange={(event: TextControlChange) => setDebugUrl(event.currentTarget.value)}
                        />
                        <div className="autotest-inlineActions">
                          <select
                            id="autotest-debug-browser"
                            className="autotest-select"
                            aria-label="Browser"
                            value={debugBrowser}
                            disabled={debugBusy || debugSession !== null}
                            onChange={(event: TextControlChange) =>
                              setDebugBrowser(event.currentTarget.value)
                            }
                          >
                            <option value="chromium">Chromium（默认）</option>
                            <option value="chrome">Google Chrome</option>
                            <option value="msedge">Microsoft Edge</option>
                            <option value="firefox">Mozilla Firefox</option>
                            <option value="webkit">WebKit / Safari</option>
                          </select>
                          <select
                            id="autotest-debug-device"
                            className="autotest-select"
                            aria-label={t('auto.detail.browserDevice')}
                            value={debugDevice}
                            disabled={debugBusy || debugSession !== null}
                            onChange={(event: TextControlChange) => setDebugDevice(event.currentTarget.value)}
                          >
                            <option value="">{t('auto.detail.browserNoDevice')}</option>
                            {debugDevices.map((item) => (
                              <option key={item.name} value={item.name}>
                                {item.name} · {item.viewport.width}×{item.viewport.height}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className="autotest-btnSmall"
                            onClick={loadBrowserDebugDevices}
                            disabled={debugBusy}
                          >
                            {t('auto.detail.browserDevices')}
                          </button>
                        </div>
                        <div className="autotest-inlineActions">
                          <input
                            id="autotest-debug-width"
                            className="autotest-textInput"
                            type="number"
                            aria-label={t('auto.detail.browserWidth')}
                            placeholder={t('auto.detail.browserWidth')}
                            value={debugWidth}
                            disabled={debugBusy || debugSession !== null}
                            onChange={(event: TextControlChange) => setDebugWidth(event.currentTarget.value)}
                          />
                          <input
                            id="autotest-debug-height"
                            className="autotest-textInput"
                            type="number"
                            aria-label={t('auto.detail.browserHeight')}
                            placeholder={t('auto.detail.browserHeight')}
                            value={debugHeight}
                            disabled={debugBusy || debugSession !== null}
                            onChange={(event: TextControlChange) => setDebugHeight(event.currentTarget.value)}
                          />
                        </div>
                        <div className="autotest-inlineActions">
                          {debugSession === null ? (
                            <button
                              type="button"
                              className="autotest-btnSmall autotest-btnSmallPrimary"
                              data-testid="autotest-debug-open"
                              onClick={() => setDebugModalOpen(true)}
                              disabled={debugBusy || phase !== 'ready'}
                            >
                              {debugBusy ? t('auto.detail.browserOpening') : t('auto.detail.browserOpen')}
                            </button>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="autotest-btnSmall autotest-btnSmallPrimary"
                                data-testid="autotest-debug-mirror"
                                onClick={captureBrowserDebug}
                                disabled={debugBusy}
                              >
                                {t('auto.detail.browserMirror')}
                              </button>
                              <button
                                type="button"
                                className="autotest-btnSmall"
                                data-testid="autotest-debug-close"
                                onClick={closeBrowserDebug}
                              >
                                {t('auto.detail.browserClose')}
                              </button>
                            </>
                          )}
                        </div>
                        {debugSession === null ? (
                          <p className="autotest-hint">{t('auto.detail.browserNoSession')}</p>
                        ) : (
                          <>
                            <p className="autotest-mono">
                              {debugSession.device ?? 'desktop'} · {debugSession.viewport.width}×
                              {debugSession.viewport.height} · {debugSession.url}
                            </p>
                            {debugShot !== null && (
                              <img
                                className="autotest-mirrorImg"
                                src={debugShot}
                                alt={t('auto.detail.browserMirror')}
                              />
                            )}
                          </>
                        )}
                      </div>
                    ) : (
                      <p className="autotest-warnText">{t('auto.detail.terminalUnsupported')}</p>
                    )
                  ) : (
                    <>
                      <p className="autotest-hint">{t('auto.detail.terminalHint')}</p>
                      {!ownLease && <p className="autotest-warnText">{t('auto.detail.terminalNeedLease')}</p>}
                      <label className="autotest-fieldLabel" htmlFor="autotest-terminal-command">
                        {t('auto.detail.terminal')}
                      </label>
                      <textarea
                        id="autotest-terminal-command"
                        className="autotest-textInput autotest-terminalInput"
                        rows={2}
                        value={terminalCommand}
                        placeholder={t('auto.detail.terminalPlaceholder')}
                        onChange={(event: TextControlChange) => setTerminalCommand(event.currentTarget.value)}
                      />
                      <div className="autotest-inlineActions">
                        <button
                          type="button"
                          className="autotest-btnSmall autotest-btnSmallPrimary"
                          onClick={runTerminalCommand}
                          disabled={
                            terminalBusy ||
                            !ownLease ||
                            busy !== null ||
                            terminalCommand.trim().length === 0 ||
                            phase !== 'ready'
                          }
                        >
                          {terminalBusy ? t('auto.detail.terminalRunning') : t('auto.detail.terminalRun')}
                        </button>
                      </div>
                      <div className="autotest-terminalOutput" role="log" aria-live="polite">
                        {terminalEntries.length === 0 ? (
                          <p className="autotest-empty autotest-smallEmpty">
                            {t('auto.detail.terminalEmpty')}
                          </p>
                        ) : (
                          terminalEntries.map((entry) => (
                            <div key={entry.id} className="autotest-terminalEntry">
                              <div className="autotest-terminalCommand">
                                <span aria-hidden="true">$</span> {entry.command}
                              </div>
                              {entry.result !== undefined ? (
                                <>
                                  {entry.result.stdout.length > 0 && (
                                    <pre className="autotest-terminalPre">{entry.result.stdout}</pre>
                                  )}
                                  {entry.result.stderr.length > 0 && (
                                    <pre className="autotest-terminalPre isStderr">{entry.result.stderr}</pre>
                                  )}
                                  <div className="autotest-terminalMeta">
                                    <span>
                                      {entry.result.timed_out
                                        ? t('auto.detail.terminalTimeout')
                                        : t('auto.detail.terminalExit', {
                                            code: entry.result.exit_code ?? '—',
                                          })}
                                    </span>
                                    <span>{formatMs(entry.result.duration_ms)}</span>
                                    {entry.result.truncated && (
                                      <span>{t('auto.detail.terminalTruncated')}</span>
                                    )}
                                    {entry.result.redaction_masks > 0 && (
                                      <span>
                                        {t('elements.sensitive')} × {entry.result.redaction_masks}
                                      </span>
                                    )}
                                  </div>
                                </>
                              ) : entry.error !== undefined ? (
                                <p className="autotest-warnText">
                                  [{entry.error.code}] {errorSummary(t, entry.error)}
                                </p>
                              ) : (
                                <div className="autotest-empty autotest-smallEmpty">
                                  <span className="autotest-spinner" aria-hidden="true" />
                                  {t('auto.detail.terminalRunning')}
                                </div>
                              )}
                            </div>
                          ))
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}
              {detailTab === 'info' && (
                <div className="autotest-infoPanel">
                  <h4 className="autotest-h4 autotest-infoSectionTitle">{t('auto.info.basics')}</h4>
                  <dl className="autotest-infoList autotest-infoGrid">
                    <div>
                      <dt>{t('auto.detail.status')}</dt>
                      <dd>{badge.label}</dd>
                    </div>
                    <div>
                      <dt>{t('auto.detail.channel')}</dt>
                      <dd>{detailTarget.transport}</dd>
                    </div>
                    <div>
                      <dt>{t('auto.devices.metaOs')}</dt>
                      <dd>{kindLabel(detailTarget.kind)}</dd>
                    </div>
                    <div>
                      <dt>Target ID</dt>
                      <dd className="autotest-mono">{detailTarget.target_id}</dd>
                    </div>
                    <div>
                      <dt>{t('auto.devices.metaResolution')}</dt>
                      <dd>
                        {captureWidth !== undefined && captureHeight !== undefined
                          ? `${captureWidth} × ${captureHeight}`
                          : t('auto.devices.unknown')}
                      </dd>
                    </div>
                    <div>
                      <dt>{t('auto.devices.metaBattery')}</dt>
                      <dd>{batteryText}</dd>
                    </div>
                    <div>
                      <dt>{t('target.leases')}</dt>
                      <dd>{activeLeaseCount}</dd>
                    </div>
                    <div>
                      <dt>{t('auto.detail.alternateChannels')}</dt>
                      <dd>
                        {(detailTarget.alternate_transports ?? []).length > 0
                          ? (detailTarget.alternate_transports ?? []).join(' / ')
                          : '—'}
                      </dd>
                    </div>
                    <div>
                      <dt>{t('preview.health')}</dt>
                      <dd>{detailTarget.health ?? '—'}</dd>
                    </div>
                    <div>
                      <dt>{t('auto.detail.tier')}</dt>
                      <dd>{detailTier !== null ? t(`preview.tier.${detailTier}`) : '—'}</dd>
                    </div>
                  </dl>
                  <div className="autotest-batteryCard" data-testid="autotest-battery-card">
                    <div
                      className={`autotest-batteryGauge ${
                        batteryPercent !== null && batteryPercent <= 20 ? 'isLow' : ''
                      }`}
                      role="img"
                      aria-label={`${t('auto.info.battery')} ${batteryText}`}
                    >
                      <span className="autotest-batteryFill" style={{ width: `${batteryPercent ?? 0}%` }} />
                    </div>
                    <div className="autotest-batteryInfo">
                      <span className="autotest-batteryLabel">{t('auto.info.battery')}</span>
                      <strong className="autotest-batteryValue" data-testid="autotest-battery-value">
                        {batteryPercent === null
                          ? t('auto.info.batteryUnknown')
                          : `${Math.round(batteryPercent)}%`}
                      </strong>
                      <span className="autotest-hint">
                        {t('auto.info.batteryHint')}
                        {metricBattery !== undefined
                          ? ` · ${t('auto.info.batterySamples', { n: metricBattery.samples })}`
                          : ''}
                      </span>
                    </div>
                  </div>
                  <div className="autotest-perfHead">
                    <div>
                      <h4 className="autotest-h4">{t('auto.info.perf')}</h4>
                      <p className="autotest-hint">{t('auto.info.perfHint')}</p>
                    </div>
                    <div className="autotest-inlineActions">
                      <div
                        className="autotest-segmentControl autotest-perfWindowControl"
                        role="group"
                        aria-label={t('auto.info.window')}
                      >
                        {(
                          [
                            [60_000, 'auto.info.minute1'],
                            [300_000, 'auto.info.minute5'],
                            [900_000, 'auto.info.minute15'],
                            [1_800_000, 'auto.info.minute30'],
                            [3_600_000, 'auto.info.hour1'],
                            [43_200_000, 'auto.info.hour12'],
                            [86_400_000, 'auto.info.hour24'],
                          ] as const
                        ).map(([windowMs, labelKey]) => (
                          <button
                            key={windowMs}
                            type="button"
                            className={`autotest-segment ${performanceWindowMs === windowMs ? 'isActive' : ''}`}
                            aria-pressed={performanceWindowMs === windowMs}
                            data-perf-window={windowMs}
                            onClick={() => setPerformanceWindowMs(windowMs)}
                          >
                            {t(labelKey)}
                          </button>
                        ))}
                      </div>
                      <button
                        type="button"
                        className="autotest-btnSmall"
                        onClick={() => {
                          if (detailTargetId !== null) {
                            void loadPerformance(detailTargetId, performanceWindowMs, false);
                          }
                        }}
                        disabled={performanceLoading}
                      >
                        {performanceLoading ? t('auto.info.refreshing') : t('auto.info.refresh')}
                      </button>
                      <button
                        type="button"
                        className="autotest-btnSmall"
                        data-testid="autotest-export-csv"
                        disabled={perf === null}
                        onClick={() => exportPerformance('csv')}
                      >
                        ⇩ {t('auto.info.exportCsv')}
                      </button>
                      <button
                        type="button"
                        className="autotest-btnSmall"
                        data-testid="autotest-export-json"
                        disabled={perf === null}
                        onClick={() => exportPerformance('json')}
                      >
                        ⇩ {t('auto.info.exportJson')}
                      </button>
                    </div>
                  </div>
                  {performanceError !== null && (
                    <div className="autotest-banner autotest-bannerWarn" role="alert">
                      <span>
                        [{performanceError.code}] {errorSummary(t, performanceError)}
                      </span>
                    </div>
                  )}
                  {perf === null ? (
                    <p className="autotest-empty autotest-smallEmpty">
                      {performanceLoading && <span className="autotest-spinner" aria-hidden="true" />}
                      {performanceLoading ? t('auto.info.loading') : t('auto.info.noRuntime')}
                    </p>
                  ) : (
                    <>
                      <div className="autotest-perfGrid" data-testid="autotest-performance-grid">
                        <div className="autotest-perfStat" data-perf-metric="cpu">
                          <span className="autotest-perfLabel">{t('auto.info.cpu')}</span>
                          <strong className="autotest-perfValue">
                            {metricCpu !== undefined
                              ? formatAdapterMetricValue(metricCpu, metricCpu.last)
                              : '—'}
                          </strong>
                          <span className="autotest-perfSub">
                            {metricCpu !== undefined
                              ? `${t('auto.info.avg', { value: formatAdapterMetricValue(metricCpu, metricCpu.avg) })} · ${t('auto.info.max', { value: formatAdapterMetricValue(metricCpu, metricCpu.max) })}`
                              : t('auto.info.notSampled')}
                          </span>
                        </div>
                        <div className="autotest-perfStat" data-perf-metric="memory">
                          <span className="autotest-perfLabel">{t('auto.info.memory')}</span>
                          <strong className="autotest-perfValue">
                            {metricMem !== undefined
                              ? formatAdapterMetricValue(metricMem, metricMem.last)
                              : '—'}
                          </strong>
                          <span className="autotest-perfSub">
                            {metricMem !== undefined
                              ? `${t('auto.info.avg', { value: formatAdapterMetricValue(metricMem, metricMem.avg) })} · ${t('auto.info.max', { value: formatAdapterMetricValue(metricMem, metricMem.max) })}`
                              : t('auto.info.notSampled')}
                          </span>
                        </div>
                        <div className="autotest-perfStat" data-perf-metric="frame_rate">
                          <span className="autotest-perfLabel">{t('auto.info.frameRate')}</span>
                          <strong className="autotest-perfValue">
                            {recordNumber(frameStats, 'sample_rate_hz') !== null
                              ? `${formatMetricValue(recordNumber(frameStats, 'sample_rate_hz'), 2)} Hz`
                              : '—'}
                          </strong>
                          <span className="autotest-perfSub">
                            {t('auto.info.samples', {
                              n:
                                perf.frame !== null && perf.frame !== undefined
                                  ? (recordNumber(frameStats, 'capture_attempts') ?? 0)
                                  : 0,
                            })}
                          </span>
                        </div>
                        <div className="autotest-perfStat" data-perf-metric="frame_age">
                          <span className="autotest-perfLabel">{t('auto.info.frameAge')}</span>
                          <strong className="autotest-perfValue">
                            {formatDurationMetric(recordNumber(frameStats, 'frame_age_ms'))}
                          </strong>
                          <span className="autotest-perfSub">
                            {t('auto.info.captureOk')}:{' '}
                            {formatMetricValue(recordNumber(frameStats, 'capture_ok'), 0)}
                          </span>
                        </div>
                        <div className="autotest-perfStat" data-perf-metric="dropped">
                          <span className="autotest-perfLabel">{t('auto.info.dropped')}</span>
                          <strong className="autotest-perfValue">
                            {formatMetricValue(recordNumber(frameStats, 'dropped'), 0)}
                          </strong>
                          <span className="autotest-perfSub">
                            {t('auto.info.captureAttempts')}:{' '}
                            {formatMetricValue(recordNumber(frameStats, 'capture_attempts'), 0)}
                          </span>
                        </div>
                        <div className="autotest-perfStat" data-perf-metric="subscribers">
                          <span className="autotest-perfLabel">{t('auto.info.subscribers')}</span>
                          <strong className="autotest-perfValue">
                            {formatMetricValue(recordNumber(queueStats, 'subscriber_count'), 0)}
                          </strong>
                          <span className="autotest-perfSub">
                            {perf.window_clamped
                              ? `${t('auto.info.window')} ${formatMs(perf.effective_window_ms)}`
                              : `${formatMetricValue(perf.effective_window_ms / 1000, 0)} s`}
                          </span>
                        </div>
                      </div>
                      <section className="autotest-perfChartsSection" aria-label={t('auto.info.chartTitle')}>
                        <div className="autotest-perfChartsHead">
                          <h4 className="autotest-h4">{t('auto.info.chartTitle')}</h4>
                          <p className="autotest-hint">{t('auto.info.chartHint')}</p>
                        </div>
                        <div className="autotest-perfCharts" data-testid="autotest-performance-charts">
                          {PERFORMANCE_CHART_DEFS.map((definition) => {
                            const rawSeries = perf.series?.find(
                              (entry) => entry.name === definition.seriesName,
                            );
                            // 后端没有该指标的真实样本时传空序列让图表显示空态，不构造伪 0 点。
                            const series: PerformanceSeries = rawSeries ?? {
                              name: definition.seriesName,
                              unit: definition.unit,
                              points: [],
                            };
                            const title = t(definition.titleKey);
                            const sampleCount = rawSeries?.sample_count ?? rawSeries?.points.length ?? 0;
                            const expanded = expandedChart === definition.key;
                            return (
                              <div
                                key={definition.key}
                                className={`autotest-perfChartCard ${expanded ? 'isExpanded' : ''}`}
                                data-perf-chart={definition.key}
                              >
                                <PerformanceChart
                                  series={series}
                                  title={title}
                                  emptyLabel={t('auto.info.chartEmpty')}
                                  color={definition.color}
                                  width={expanded ? 900 : 680}
                                  height={expanded ? 360 : 240}
                                  testId={`autotest-chart-${definition.key}`}
                                  ariaLabel={t('auto.info.chartAria', { title })}
                                />
                                <div className="autotest-perfChartMeta">
                                  <span>{t('auto.info.chartSamples', { n: sampleCount })}</span>
                                  {rawSeries?.aggregated === true && (
                                    <span className="autotest-chip">{t('auto.info.chartAggregated')}</span>
                                  )}
                                  <button
                                    type="button"
                                    className="autotest-btnSmall autotest-perfChartToggle"
                                    aria-expanded={expanded}
                                    data-testid={`autotest-chart-expand-${definition.key}`}
                                    onClick={() => setExpandedChart(expanded ? null : definition.key)}
                                  >
                                    {t(expanded ? 'auto.info.chartCollapse' : 'auto.info.chartExpand')}
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </section>
                      <div className="autotest-perfGrid" data-testid="autotest-performance-actions">
                        <div className="autotest-perfStat" data-perf-metric="latency_p50">
                          <span className="autotest-perfLabel">{t('auto.info.latencyP50')}</span>
                          <strong className="autotest-perfValue">
                            {formatDurationMetric(recordNumber(latencyStats, 'p50'))}
                          </strong>
                        </div>
                        <div className="autotest-perfStat" data-perf-metric="latency_p95">
                          <span className="autotest-perfLabel">{t('auto.info.latencyP95')}</span>
                          <strong className="autotest-perfValue">
                            {formatDurationMetric(recordNumber(latencyStats, 'p95'))}
                          </strong>
                        </div>
                        <div className="autotest-perfStat" data-perf-metric="latency_p99">
                          <span className="autotest-perfLabel">{t('auto.info.latencyP99')}</span>
                          <strong className="autotest-perfValue">
                            {formatDurationMetric(recordNumber(latencyStats, 'p99'))}
                          </strong>
                        </div>
                        <div className="autotest-perfStat" data-perf-metric="actions">
                          <span className="autotest-perfLabel">{t('auto.info.actions')}</span>
                          <strong className="autotest-perfValue">
                            {formatMetricValue(recordNumber(actionStats, 'total'), 0)}
                          </strong>
                          <span className="autotest-perfSub">
                            {t('auto.info.actionsValue', {
                              applied: formatMetricValue(recordNumber(actionStats, 'applied'), 0),
                              failed: formatMetricValue(recordNumber(actionStats, 'failed'), 0),
                              uncertain: formatMetricValue(recordNumber(actionStats, 'uncertain'), 0),
                            })}
                          </span>
                        </div>
                      </div>
                      <div className="autotest-perfQueueRow">
                        <span className="autotest-perfLabel">{t('auto.info.queue')}</span>
                        <span className="autotest-perfSub">
                          {t('auto.info.queueValue', {
                            write: formatMetricValue(recordNumber(queueStats, 'write_depth'), 0),
                            inflight: formatMetricValue(recordNumber(queueStats, 'in_flight'), 0),
                            pending: formatMetricValue(recordNumber(queueStats, 'pending_commands'), 0),
                          })}
                        </span>
                      </div>
                      {extraMetrics.length > 0 && (
                        <div className="autotest-metricList">
                          <h4 className="autotest-h4">{t('auto.info.adapterMetrics')}</h4>
                          {extraMetrics.map((metric) => (
                            <div className="autotest-metricRow" key={metric.name}>
                              <span className="autotest-mono">{metric.name}</span>
                              <strong>{formatAdapterMetricValue(metric, metric.last)}</strong>
                              <span className="autotest-hint">
                                {t('auto.info.samples', { n: metric.samples })}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                      {(perf.unavailable_metrics ?? []).length > 0 && (
                        <p className="autotest-hint">
                          {t('auto.info.unavailableList', {
                            names: (perf.unavailable_metrics ?? []).join(', '),
                          })}
                        </p>
                      )}
                      {metricCpu === undefined && metricMem === undefined && (
                        <p className="autotest-hint">{t('auto.info.unavailable')}</p>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    );
  };

  const renderTasks = (): unknown => {
    const hasActive = tasks.some((run) => run.status === 'queued' || run.status === 'running');
    return (
      <div className="autotest-page">
        <div className="autotest-pageHead">
          <div>
            <h2 className="autotest-h2">{t('auto.tasks.title')}</h2>
            <p className="autotest-pageSub">{t('auto.tasks.sub')}</p>
          </div>
          <div className="autotest-inlineActions">
            {taskConfig !== null && (
              <span className="autotest-metaChip">
                {t('auto.tasks.queueSummary', {
                  running: taskConfig.running_items,
                  queued: taskConfig.queued_items,
                  limit: taskConfig.concurrency,
                })}
              </span>
            )}
            <button
              type="button"
              className="autotest-btnSmall"
              onClick={() => void refreshTasks(true)}
              disabled={tasksLoading}
            >
              {tasksLoading ? t('auto.tasks.refreshing') : t('common.refresh')}
            </button>
          </div>
        </div>
        {tasksError !== null && (
          <div className="autotest-banner autotest-bannerWarn" role="alert">
            <span>
              [{tasksError.code}] {errorSummary(t, tasksError)}
            </span>
            <button type="button" className="autotest-btnSmall" onClick={() => void refreshTasks(true)}>
              {t('auto.retry')}
            </button>
          </div>
        )}
        {tasksLoading && tasks.length === 0 ? (
          <div className="autotest-panel autotest-emptyPanel">
            <span className="autotest-spinner" aria-hidden="true" />
            <p className="autotest-emptyTitle">{t('auto.tasks.loading')}</p>
          </div>
        ) : visibleRuns.length === 0 ? (
          <div className="autotest-panel autotest-emptyPanel">
            <p className="autotest-emptyTitle">
              {tasks.length === 0 ? t('auto.tasks.empty') : t('auto.tasks.noMatch')}
            </p>
            <p className="autotest-muted">{tasks.length === 0 ? t('auto.tasks.emptyHint') : ''}</p>
          </div>
        ) : (
          <div className="autotest-runList">
            {visibleRuns.map((run) => {
              const average = Math.max(0, Math.min(100, Math.round(run.progress)));
              const badge = statusBadge(run.status);
              const active = run.status === 'queued' || run.status === 'running';
              const startedAt = run.started_at ?? run.created_at;
              return (
                <article
                  key={run.run_id}
                  className="autotest-panel autotest-runCard"
                  data-run-id={run.run_id}
                  data-run-status={run.status}
                >
                  <div className="autotest-runHead">
                    <div>
                      <h3 className="autotest-h3">{run.name}</h3>
                      <p className="autotest-pageSub">
                        {t('auto.tasks.runMeta', {
                          count: run.total_items,
                          time: formatDateTime(startedAt),
                        })}
                      </p>
                      <div className="autotest-runTagRow">
                        <span className="autotest-chip autotest-chipBlue">{run.source_name}</span>
                        <span className="autotest-chip">
                          {t(
                            run.trigger === 'schedule'
                              ? 'auto.tasks.triggerSchedule'
                              : 'auto.tasks.triggerManual',
                          )}
                        </span>
                        {run.duration_ms !== null && (
                          <span className="autotest-metaChip">{formatMs(run.duration_ms)}</span>
                        )}
                        {run.trigger === 'schedule' && run.schedule_id !== null && (
                          <span className="autotest-metaChip autotest-mono">{run.schedule_id}</span>
                        )}
                      </div>
                    </div>
                    <div className="autotest-inlineActions">
                      <span className={`autotest-badge ${badge.className}`}>{badge.label}</span>
                      {active && (
                        <button
                          type="button"
                          className="autotest-btn autotest-btnDanger autotest-btnSmall"
                          onClick={stopActiveRuns}
                          disabled={cancellingRunId !== null}
                        >
                          {cancellingRunId !== null ? t('auto.tasks.stopping') : `■ ${t('auto.right.stop')}`}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="autotest-runProgress">
                    <div className="autotest-progressTrack" aria-hidden="true">
                      <div
                        className={`autotest-progressFill ${run.status === 'queued' ? 'isQueued' : ''}`}
                        style={{ width: `${average}%` }}
                      />
                    </div>
                    <span className="autotest-progressLabel">
                      {t('auto.tasks.totalProgress', { pct: average })}
                    </span>
                    <span className="autotest-progressLabel">
                      {t('auto.tasks.resultCounts', {
                        passed: run.passed_items,
                        failed: run.failed_items,
                        cancelled: run.cancelled_items,
                      })}
                    </span>
                  </div>
                  <div className="autotest-runItems">
                    {run.items.map((item) => {
                      const canOpenEvidence =
                        item.case_id !== null &&
                        (item.status === 'passed' || item.status === 'failed' || item.status === 'cancelled');
                      return (
                        <div
                          key={`${run.run_id}-${item.item_index}`}
                          className={`autotest-runItem is-${item.status}`}
                          data-target-id={item.target_id}
                          data-item-status={item.status}
                        >
                          <div className="autotest-runItemHead">
                            <span className="autotest-runItemName">{item.target_name}</span>
                            <span className="autotest-runItemState">{t(`auto.status.${item.status}`)}</span>
                          </div>
                          <div className="autotest-progressTrack" aria-hidden="true">
                            <div
                              className={`autotest-progressFill ${item.status === 'queued' ? 'isQueued' : ''}`}
                              style={{ width: `${Math.max(0, Math.min(100, item.progress))}%` }}
                            />
                          </div>
                          <div className="autotest-runItemMeta">
                            {item.status === 'running' && item.step_total > 0 && (
                              <span>
                                {t('auto.tasks.stepProgress', {
                                  current: item.step_index,
                                  total: item.step_total,
                                })}
                              </span>
                            )}
                            {item.error_code !== null && (
                              <span className="autotest-warnText">
                                {item.error_code}
                                {item.error_message !== null ? ` · ${item.error_message}` : ''}
                              </span>
                            )}
                            {item.duration_ms !== null && item.status !== 'running' && (
                              <span>{formatMs(item.duration_ms)}</span>
                            )}
                            {canOpenEvidence && (
                              <button
                                type="button"
                                className="autotest-linkBtn"
                                onClick={() => openEvidence(item.case_id!)}
                              >
                                {t('auto.cases.openReport')} →
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </article>
              );
            })}
          </div>
        )}
        {hasActive && <p className="autotest-hint">{t('auto.tasks.liveHint')}</p>}
      </div>
    );
  };

  const memoryTable = (items: readonly MemoryItemView[]): ExportTable => ({
    title: t('auto.memory.title'),
    columns: [
      { key: 'memory_key', label: 'memory_key' },
      { key: 'role', label: 'role' },
      { key: 'label', label: 'label' },
      { key: 'kind', label: 'kind' },
      { key: 'transport', label: 'transport' },
      { key: 'terminal', label: 'terminal' },
      { key: 'context_hash', label: 'context_hash' },
      { key: 'app', label: 'app' },
      { key: 'page', label: 'page' },
      { key: 'frame_path', label: 'frame_path' },
      { key: 'hits', label: 'hits' },
      { key: 'misses', label: 'misses' },
      { key: 'quarantined', label: 'quarantined' },
      { key: 'created_at', label: 'created_at' },
      { key: 'last_usage_at', label: 'last_used_at' },
      { key: 'last_failure_reason', label: 'last_failure_reason' },
    ],
    rows: items.map((item) => ({
      memory_key: item.memory_key,
      role: item.role,
      label: item.label,
      kind: item.context.kind,
      transport: item.context.transport ?? null,
      terminal: item.context.terminal,
      context_hash: item.context_hash,
      app: item.context.app,
      page: item.context.page,
      frame_path: item.context.frame_path.join('/'),
      hits: item.hits,
      misses: item.misses ?? 0,
      quarantined: item.quarantined === true,
      created_at: item.created_at,
      last_used_at: item.last_used_at,
      last_failure_reason: item.last_failure_reason ?? null,
    })),
  });
  const finishDownload = (doc: ExportDocument, format: ExportFormat, filename: string): void => {
    const output = buildExport(doc, format);
    downloadTextFile(filename, output.text, output.mime);
    setNotice({ kind: 'success', text: t('auto.info.exported', { filename }) });
  };
  const shareHtml = async (doc: ExportDocument, filename: string): Promise<void> => {
    const html = buildExport(doc, 'html');
    try {
      const file = new File([html.text], filename, { type: html.mime });
      if (typeof navigator.share === 'function' && navigator.canShare?.({ files: [file] }) === true) {
        await navigator.share({ files: [file], title: doc.title });
        setNotice({ kind: 'success', text: t('auto.export.shared', { filename }) });
        return;
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      // 分享被宿主禁用时降级为下载同一份自包含 HTML，不丢失内容。
    }
    downloadTextFile(filename, html.text, html.mime);
    setNotice({ kind: 'success', text: t('auto.export.shareFallback') });
  };
  const compactEvidenceValue = (value: unknown, max = 160): string | null => {
    if (value === null || value === undefined || value === '') return null;
    const raw = typeof value === 'string' ? value : JSON.stringify(value);
    return raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
  };
  const isoTime = (value: number | null | undefined): string | null =>
    typeof value === 'number' && Number.isFinite(value) ? new Date(value).toISOString() : null;
  const evidenceTables = (view: EvidenceView, multi: boolean): ExportTable[] => {
    const prefix = multi ? `${view.case_id} · ` : '';
    // 报告导出面向人阅读：保留摘要、每步关键结果与证据索引，不铺开原始断言/指标/等待 JSON。
    const overview: ExportTable = {
      title: `${prefix}${t('auto.reports.overviewTab')}`,
      columns: [
        { key: 'report', label: 'report' },
        { key: 'status', label: 'status' },
        { key: 'finish_reason', label: 'finish_reason' },
        { key: 'started_at', label: 'started_at' },
        { key: 'duration_ms', label: 'duration_ms' },
        { key: 'target', label: 'target' },
        { key: 'steps', label: 'steps' },
        { key: 'failed_step', label: 'failed_step' },
        { key: 'integrity', label: 'integrity' },
        { key: 'summary', label: 'summary' },
      ],
      rows: [
        {
          report: view.name ?? view.case_id,
          status: view.status,
          finish_reason: view.finish_reason ?? (view.complete ? 'completed' : 'incomplete'),
          started_at: isoTime(view.started_at_ms),
          duration_ms: view.duration_ms ?? null,
          target: view.target
            ? `${view.target.target_id} · ${view.target.kind}/${view.target.transport}`
            : null,
          steps: `${view.summary?.passed_steps ?? 0}/${view.summary?.total_steps ?? view.steps?.length ?? 0}`,
          failed_step: view.failed_step ?? view.summary?.failed_step ?? null,
          integrity: view.integrity?.verified
            ? `verified (${view.integrity.checked ?? 0})`
            : 'unverified/incomplete',
          summary: compactEvidenceValue(view.summary?.text, 500),
        },
      ],
    };
    const steps: ExportTable = {
      title: `${prefix}${t('auto.reports.evidenceSteps')}`,
      columns: [
        { key: 'step', label: 'step' },
        { key: 'action', label: 'action' },
        { key: 'status', label: 'status' },
        { key: 'attempts', label: 'attempts' },
        { key: 'duration_ms', label: 'duration_ms' },
        { key: 'error', label: 'error' },
        { key: 'memory', label: 'memory' },
        { key: 'evidence_count', label: 'evidence_count' },
      ],
      rows: (view.steps ?? []).map((step) => ({
        step: `${step.index}. ${step.id ?? step.action}`,
        action: step.action,
        status: step.status,
        attempts: step.attempts,
        duration_ms: step.duration_ms,
        error: step.error_code
          ? `${step.error_code}: ${compactEvidenceValue(step.error?.message ?? step.error, 180) ?? ''}`
          : null,
        memory: compactEvidenceValue(step.memory, 120),
        evidence_count: step.artifacts?.length ?? 0,
      })),
    };
    const evidence: ExportTable = {
      title: `${prefix}${t('auto.reports.evidenceTitle')}`,
      columns: [
        { key: 'time', label: 'time' },
        { key: 'step', label: 'step' },
        { key: 'phase', label: 'phase' },
        { key: 'kind', label: 'kind' },
        { key: 'title', label: 'title' },
        { key: 'status', label: 'status' },
        { key: 'artifact', label: 'artifact' },
        { key: 'bytes', label: 'bytes' },
      ],
      rows: (view.timeline ?? []).map((item) => ({
        time: isoTime(item.at_ms),
        step: item.step,
        phase: item.phase,
        kind: item.kind,
        title: compactEvidenceValue(item.title, 140),
        status: item.status,
        artifact: item.artifact_path,
        bytes: item.bytes,
      })),
    };
    const artifacts: ExportTable = {
      title: `${prefix}${t('auto.reports.evidenceArtifacts')}`,
      columns: [
        { key: 'path', label: 'path' },
        { key: 'kind', label: 'kind' },
        { key: 'media_type', label: 'media_type' },
        { key: 'bytes', label: 'bytes' },
        { key: 'redacted', label: 'redacted' },
        { key: 'stale', label: 'stale' },
      ],
      rows: (view.artifacts?.items ?? []).map((item) => ({
        path: item.path,
        kind: item.kind,
        media_type: item.media_type,
        bytes: item.bytes,
        redacted: item.redacted ?? false,
        stale: item.stale ?? false,
      })),
    };
    return [overview, steps, evidence, artifacts];
  };
  const exportReportViews = async (
    views: readonly EvidenceView[],
    format: ExportFormat | 'share',
    simple = false,
  ): Promise<void> => {
    if (views.length === 0) return;
    const now = Date.now();
    const overviewTable = evidenceTables(views[0]!, false)[0]!;
    // 简版只保留每份报告一行概览；批量时合并为一张表，便于快速浏览与转发。
    const tables: ExportTable[] = simple
      ? [
          {
            title: t('auto.reports.title'),
            columns: overviewTable.columns,
            rows: views.flatMap((view) => evidenceTables(view, false)[0]!.rows),
          },
        ]
      : views.flatMap((view) => evidenceTables(view, views.length > 1));
    const doc: ExportDocument = {
      title:
        views.length === 1
          ? `${views[0]!.name ?? views[0]!.case_id}${simple ? ` · ${t('auto.export.simpleLabel')}` : ''}`
          : `${t('auto.reports.title')}${simple ? ` · ${t('auto.export.simpleLabel')}` : ''} · ${views.length}`,
      subtitle:
        views.length === 1
          ? t('auto.reports.evidenceVerified', { count: views[0]!.integrity?.checked ?? 0 })
          : t('auto.reports.sub'),
      generatedAt: now,
      tables,
    };
    try {
      const variant = simple ? 'simple' : '';
      if (format === 'share') {
        await shareHtml(doc, exportFilename('reports', 'share', views.length, now, variant));
      } else {
        finishDownload(doc, format, exportFilename('reports', format, views.length, now, variant));
      }
    } catch (error) {
      setNotice({
        kind: 'error',
        text: t('auto.info.exportFailed', { message: error instanceof Error ? error.message : 'error' }),
      });
    }
  };
  const exportReports = async (
    items: readonly CaseSummary[],
    format: ExportFormat | 'share',
    simple = false,
  ): Promise<void> => {
    if (items.length === 0) return;
    try {
      const views = new Array<EvidenceView>(items.length);
      let cursor = 0;
      // 详情导出需要读取脱敏证据；限制并发避免批量导出抢占 Host CPU/网络。
      const workers = Array.from({ length: Math.min(4, items.length) }, async () => {
        for (;;) {
          const index = cursor++;
          const item = items[index];
          if (item === undefined) return;
          views[index] =
            evidence !== null && selectedCaseId === item.case_id
              ? evidence
              : await api.evidence({ case_id: item.case_id });
        }
      });
      await Promise.all(workers);
      await exportReportViews(views, format, simple);
    } catch (error) {
      setNotice({
        kind: 'error',
        text: t('auto.info.exportFailed', { message: error instanceof Error ? error.message : 'error' }),
      });
    }
  };
  const exportMemories = (items: readonly MemoryItemView[], format: ExportFormat): void => {
    if (items.length === 0) return;
    const now = Date.now();
    const doc: ExportDocument = {
      title: t('auto.memory.title'),
      subtitle: t('auto.memory.sub'),
      generatedAt: now,
      tables: [memoryTable(items)],
    };
    try {
      finishDownload(doc, format, exportFilename('memories', format, items.length, now));
    } catch (error) {
      setNotice({
        kind: 'error',
        text: t('auto.info.exportFailed', { message: error instanceof Error ? error.message : 'error' }),
      });
    }
  };
  const exportCaseDefinitions = async (
    items: readonly CaseDefinitionSummary[],
    format: ExportFormat | 'share',
    includeBuiltin = false,
  ): Promise<void> => {
    if (items.length === 0 && !includeBuiltin) return;
    try {
      // 批量用例导出最多并发 4 个读取，避免大型用例库一次打满 Host/磁盘 I/O。
      const details = new Array<CaseDefinitionDetail>(items.length);
      let cursor = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, items.length) }, async () => {
          for (;;) {
            const index = cursor++;
            const item = items[index];
            if (item === undefined) return;
            details[index] = await api.getCaseDefinition(item.definition_id);
          }
        }),
      );
      const now = Date.now();
      const builtinTarget = readyTargets[0]?.target_id ?? targets[0]?.target_id ?? 'target-not-selected';
      const builtinWebTarget =
        readyTargets.find((target) => target.kind === 'web')?.target_id ?? builtinTarget;
      const builtinRows: Array<Record<string, unknown>> = includeBuiltin
        ? [
            {
              definition_id: 'builtin:smoke',
              name: t('auto.cases.templateName'),
              description: `${t('auto.cases.templateDesc')} · ${t('auto.cases.templateTag')}`,
              target: builtinTarget,
              step_count: 2,
              revision: 1,
              updated_at: now,
              // 与 TaskService.buildSmokeDsl 保持同一真实 DSL，导出后可直接保存并运行。
              dsl: {
                dsl_version: 1,
                name: t('auto.cases.templateName'),
                target: builtinTarget,
                timeout_ms: 20_000,
                evidence: { screenshots: 'each_step', structures: 'on_failure', metrics: true },
                steps: [
                  { action: 'wait_stable', quiet_ms: 300, timeout_ms: 8_000 },
                  { action: 'metrics', scope: 'target', duration_ms: 300, timeout_ms: 5_000 },
                ],
              },
            },
            ...BUILTIN_WEB_TEMPLATES.map((template) => {
              const name = t(`auto.cases.tpl.${template.id}.name`);
              const description = t(`auto.cases.tpl.${template.id}.desc`);
              const tag = t(`auto.cases.tpl.${template.id}.tag`);
              const dsl = buildBuiltinWebTemplateDsl(template.id, {
                target: builtinWebTarget,
                baseUrl: WEB_PLAYGROUND_DEFAULT_BASE_URL,
                name,
              });
              // 导出 DSL 与离线演练场默认端口保持一致，保存后可直接在 Web 目标上运行。
              dsl.description = `${description} · ${tag}`;
              return {
                definition_id: `builtin:${template.id}`,
                name,
                description: `${description} · ${tag}`,
                target: builtinWebTarget,
                step_count: template.step_count,
                revision: 1,
                updated_at: now,
                dsl,
              };
            }),
          ]
        : [];
      const table: ExportTable = {
        title: t('auto.cases.title'),
        columns: [
          { key: 'definition_id', label: 'definition_id' },
          { key: 'name', label: 'name' },
          { key: 'description', label: 'description' },
          { key: 'target', label: 'target' },
          { key: 'step_count', label: 'step_count' },
          { key: 'revision', label: 'revision' },
          { key: 'updated_at', label: 'updated_at' },
          { key: 'dsl', label: 'dsl', format: 'code' },
        ],
        rows: [
          ...builtinRows,
          ...details.map((detail) => ({
            definition_id: detail.definition_id,
            name: detail.name,
            description: detail.description,
            target: detail.target,
            step_count: detail.step_count,
            revision: detail.revision,
            updated_at: detail.updated_at,
            dsl: detail.dsl,
          })),
        ],
      };
      const doc: ExportDocument = {
        title: t('auto.cases.title'),
        subtitle: t('auto.envLocal'),
        generatedAt: now,
        tables: [table],
      };
      const total = table.rows.length;
      if (format === 'share') {
        await shareHtml(doc, exportFilename('cases', 'share', total, now));
      } else {
        finishDownload(doc, format, exportFilename('cases', format, total, now));
      }
    } catch (error) {
      setNotice({
        kind: 'error',
        text: t('auto.info.exportFailed', { message: error instanceof Error ? error.message : 'error' }),
      });
    }
  };
  const exportMenu = (
    kind: 'cases' | 'reports' | 'memories',
    onPick: (format: ExportFormat | 'share') => void,
    onSimple?: (format: ExportFormat | 'share') => void,
  ): unknown => (
    <select
      className="autotest-btnSmall"
      aria-label={t('auto.export.single')}
      data-testid={`autotest-export-${kind}`}
      value=""
      onChange={(event: { currentTarget: { value: string } }) => {
        const value = event.currentTarget.value;
        if (value.startsWith('simple:')) {
          onSimple?.(value.slice('simple:'.length) as ExportFormat | 'share');
        } else if (value !== '') {
          onPick(value as ExportFormat | 'share');
        }
      }}
    >
      <option value="">{t('auto.export.single')}</option>
      <option value="html">{t('auto.export.html')}</option>
      <option value="csv">{t('auto.export.csv')}</option>
      <option value="excel">{t('auto.export.excel')}</option>
      <option value="json">{t('auto.export.json')}</option>
      {kind !== 'memories' && <option value="share">{t('auto.export.share')}</option>}
      {kind === 'reports' && (
        <optgroup label={t('auto.export.simpleLabel')}>
          <option value="simple:html">
            {t('auto.export.simpleLabel')} · {t('auto.export.html')}
          </option>
          <option value="simple:csv">
            {t('auto.export.simpleLabel')} · {t('auto.export.csv')}
          </option>
          <option value="simple:excel">
            {t('auto.export.simpleLabel')} · {t('auto.export.excel')}
          </option>
          <option value="simple:json">
            {t('auto.export.simpleLabel')} · {t('auto.export.json')}
          </option>
          <option value="simple:share">
            {t('auto.export.simpleLabel')} · {t('auto.export.share')}
          </option>
        </optgroup>
      )}
    </select>
  );

  const renderCaseRow = (item: CaseSummary): unknown => {
    const started = toEpochMs(item.started_at);
    const duration = durationOfCase(item);
    return (
      <div key={item.case_id} className="autotest-inlineActions autotest-caseRowActions">
        <button
          type="button"
          className={`autotest-caseItem ${evidenceOpen && selectedCaseId === item.case_id ? 'isSelected' : ''}`}
          onClick={() => openEvidence(item.case_id)}
        >
          <span className={`autotest-caseDot autotest-caseDot-${item.status}`} aria-hidden="true" />
          <span className="autotest-caseMain">
            <span className="autotest-caseName">{item.case_name_safe || item.case_id}</span>
            <span className="autotest-caseMeta">
              {formatDateTime(started ?? item.started_at)}
              {duration !== null ? ` · ${formatMs(duration)}` : ''}
            </span>
          </span>
          <span className={`autotest-caseBadge autotest-caseBadge-${item.status}`}>
            {t(caseStatusKey(item.status))}
          </span>
          <span className="autotest-muted autotest-small">{t('auto.reports.openEvidence')} →</span>
        </button>
        {exportMenu(
          'reports',
          (format) => void exportReports([item], format),
          (format) => void exportReports([item], format, true),
        )}
      </div>
    );
  };

  const selectTimelineEntry = (item: EvidenceTimelineItem): void => {
    setActiveTimelineId(item.id);
    if (item.artifact_path !== null) {
      void openArtifactPath(item.artifact_path, item.media_type);
      return;
    }
    // 步骤执行日志直接来自已加载的脱敏报告，不再请求附件；取消在途附件请求，
    // 避免旧图片响应覆盖新的步骤详情。
    artifactReqRef.current += 1;
    setArtifactLoading(false);
    setArtifactView(null);
  };

  const openEvidenceArtifact = (path: string, mime: string | null): void => {
    const entry = (evidence?.timeline ?? []).find((item) => item.artifact_path === path);
    setEvidenceTab('timeline');
    if (entry !== undefined) setActiveTimelineId(entry.id);
    void openArtifactPath(path, mime);
  };

  /**
   * 在操作前截图上按图片像素空间绘制点击标记或滑动箭头。坐标已由服务端
   * 从 capture_px 映射到截图尺寸，前端只负责绘制，不重新解释设备坐标。
   */
  const renderActionOverlay = (overlay: ActionOverlay): unknown => {
    const width = overlay.image_width;
    const height = overlay.image_height;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return null;
    }
    const unit = Math.min(width, height);
    const stroke = Math.max(1.5, unit * 0.007);
    if (overlay.action === 'click' && overlay.click !== undefined) {
      const radius = Math.max(9, unit * 0.022);
      const count = overlay.click.count ?? 1;
      return (
        <svg
          className="autotest-actionOverlay"
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <circle
            cx={overlay.click.x}
            cy={overlay.click.y}
            r={radius * (count > 1 ? 2.05 : 1.65)}
            fill="#f97316"
            opacity="0.22"
          />
          <circle
            cx={overlay.click.x}
            cy={overlay.click.y}
            r={radius}
            fill="none"
            stroke="#ffffff"
            strokeWidth={stroke * 2.3}
            opacity="0.95"
          />
          <circle
            cx={overlay.click.x}
            cy={overlay.click.y}
            r={radius}
            fill="none"
            stroke="#f97316"
            strokeWidth={stroke}
          />
          <circle
            cx={overlay.click.x}
            cy={overlay.click.y}
            r={radius * 0.26}
            fill="#f97316"
            stroke="#ffffff"
            strokeWidth={stroke * 0.8}
          />
        </svg>
      );
    }
    if (overlay.action !== 'swipe' || overlay.swipe === undefined) return null;
    const actualPoints =
      Array.isArray(overlay.swipe.points) && overlay.swipe.points.length >= 2 ? overlay.swipe.points : null;
    if (actualPoints !== null) {
      // 有真实轨迹点时按服务端记录的实际派发路径绘制折线，并在每个采样点画
      // 小圆点，让曲线轨迹与用户/设备实际走过的点一一对应。
      const startPoint = actualPoints[0]!;
      const endPoint = actualPoints[actualPoints.length - 1]!;
      let previous = startPoint;
      for (let index = actualPoints.length - 2; index >= 0; index -= 1) {
        const candidate = actualPoints[index]!;
        if (Math.hypot(endPoint.x - candidate.x, endPoint.y - candidate.y) >= 0.001) {
          previous = candidate;
          break;
        }
      }
      const dx = endPoint.x - previous.x;
      const dy = endPoint.y - previous.y;
      const length = Math.hypot(dx, dy);
      const startRadius = Math.max(5, unit * 0.012);
      if (length < 0.001) {
        return (
          <svg
            className="autotest-actionOverlay"
            viewBox={`0 0 ${width} ${height}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <circle
              cx={startPoint.x}
              cy={startPoint.y}
              r={startRadius}
              fill="#f97316"
              stroke="#ffffff"
              strokeWidth={stroke * 0.8}
            />
          </svg>
        );
      }
      const ux = dx / length;
      const uy = dy / length;
      const arrow = Math.min(Math.max(14, unit * 0.04), length * 0.55);
      const baseX = endPoint.x - ux * arrow;
      const baseY = endPoint.y - uy * arrow;
      const halfWidth = arrow * 0.52;
      const arrowPoints = [
        `${endPoint.x},${endPoint.y}`,
        `${baseX - uy * halfWidth},${baseY + ux * halfWidth}`,
        `${baseX + uy * halfWidth},${baseY - ux * halfWidth}`,
      ].join(' ');
      const polylinePoints = actualPoints.map((point) => `${point.x},${point.y}`).join(' ');
      return (
        <svg
          className="autotest-actionOverlay"
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <polyline
            points={polylinePoints}
            fill="none"
            stroke="#ffffff"
            strokeWidth={stroke * 2.5}
            strokeLinecap="round"
            strokeLinejoin="round"
            opacity="0.88"
          />
          <polyline
            points={polylinePoints}
            fill="none"
            stroke="#f97316"
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {actualPoints.slice(1, -1).map((point, index) => (
            <circle
              key={`${index}-${point.x}-${point.y}`}
              cx={point.x}
              cy={point.y}
              r={Math.max(2, unit * 0.004)}
              fill="#f97316"
              stroke="#ffffff"
              strokeWidth={stroke * 0.5}
            />
          ))}
          <circle
            cx={startPoint.x}
            cy={startPoint.y}
            r={startRadius}
            fill="#f97316"
            stroke="#ffffff"
            strokeWidth={stroke * 0.8}
          />
          <polygon
            points={arrowPoints}
            fill="#f97316"
            stroke="#ffffff"
            strokeWidth={stroke * 0.75}
            strokeLinejoin="round"
          />
        </svg>
      );
    }
    const { from, to } = overlay.swipe;
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length = Math.hypot(dx, dy);
    const startRadius = Math.max(5, unit * 0.012);
    if (length < 0.001) {
      // 起点与终点重合时路径退化为一个点，仍绘制起止标记而不是除以零。
      return (
        <svg
          className="autotest-actionOverlay"
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <circle
            cx={from.x}
            cy={from.y}
            r={startRadius}
            fill="#f97316"
            stroke="#ffffff"
            strokeWidth={stroke * 0.8}
          />
        </svg>
      );
    }
    const ux = dx / length;
    const uy = dy / length;
    const arrow = Math.min(Math.max(14, unit * 0.04), length * 0.55);
    const shaftEndX = to.x - ux * arrow * 0.72;
    const shaftEndY = to.y - uy * arrow * 0.72;
    const baseX = to.x - ux * arrow;
    const baseY = to.y - uy * arrow;
    const halfWidth = arrow * 0.52;
    const arrowPoints = [
      `${to.x},${to.y}`,
      `${baseX - uy * halfWidth},${baseY + ux * halfWidth}`,
      `${baseX + uy * halfWidth},${baseY - ux * halfWidth}`,
    ].join(' ');
    return (
      <svg
        className="autotest-actionOverlay"
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        <line
          x1={from.x}
          y1={from.y}
          x2={shaftEndX}
          y2={shaftEndY}
          stroke="#ffffff"
          strokeWidth={stroke * 2.5}
          strokeLinecap="round"
          opacity="0.88"
        />
        <line
          x1={from.x}
          y1={from.y}
          x2={shaftEndX}
          y2={shaftEndY}
          stroke="#f97316"
          strokeWidth={stroke}
          strokeLinecap="round"
        />
        <circle
          cx={from.x}
          cy={from.y}
          r={startRadius}
          fill="#f97316"
          stroke="#ffffff"
          strokeWidth={stroke * 0.8}
        />
        <polygon
          points={arrowPoints}
          fill="#f97316"
          stroke="#ffffff"
          strokeWidth={stroke * 0.75}
          strokeLinejoin="round"
        />
      </svg>
    );
  };

  const actionOverlayCaption = (overlay: ActionOverlay): string => {
    if (overlay.action === 'click' && overlay.click !== undefined) {
      const count = overlay.click.count ?? 1;
      const base = t('auto.reports.overlayClick', {
        x: Math.round(overlay.click.x),
        y: Math.round(overlay.click.y),
      });
      return count > 1 ? base + t('auto.reports.overlayCount', { count }) : base;
    }
    if (overlay.action === 'swipe' && overlay.swipe !== undefined) {
      const base = t('auto.reports.overlaySwipe', {
        fromX: Math.round(overlay.swipe.from.x),
        fromY: Math.round(overlay.swipe.from.y),
        toX: Math.round(overlay.swipe.to.x),
        toY: Math.round(overlay.swipe.to.y),
      });
      return typeof overlay.swipe.duration_ms === 'number'
        ? base + t('auto.reports.overlayDuration', { duration: overlay.swipe.duration_ms })
        : base;
    }
    return '';
  };

  const renderEvidenceTimeline = (view: EvidenceView): unknown => {
    const timeline = view.timeline ?? [];
    const imageCount = timeline.filter((item) => item.kind === 'image').length;
    const logCount = timeline.length - imageCount;
    const visibleTimeline =
      timelineFilter === 'all' ? timeline : timeline.filter((item) => item.kind === timelineFilter);
    const selectedEntry = timeline.find((item) => item.id === activeTimelineId) ?? null;
    const selectedStep =
      selectedEntry?.step !== null && selectedEntry?.step !== undefined
        ? view.steps?.find((step) => step.index === selectedEntry.step)
        : undefined;
    // 只有当前时间线选中的正是已加载的操作前截图时才叠加，避免异步读取
    // 尚未完成时把上一张截图的点击/滑动坐标画到新截图上。
    const selectedOverlay =
      selectedEntry !== null &&
      selectedEntry.kind === 'image' &&
      selectedEntry.phase === 'before' &&
      selectedEntry.artifact_path !== null &&
      selectedEntry.artifact_path === artifactView?.path
        ? selectedEntry.action_overlay
        : undefined;
    const timelineTitle = (item: EvidenceTimelineItem): string => {
      if (item.kind === 'image') {
        if (item.phase === 'failure') return t('auto.reports.timelineShotFailure');
        if (item.step !== null) {
          return t(
            item.phase === 'after' ? 'auto.reports.timelineShotAfter' : 'auto.reports.timelineShotBefore',
            { step: item.step },
          );
        }
        return t('auto.reports.timelineScreenshot');
      }
      if (item.artifact_path !== null && item.step !== null) {
        return t('auto.reports.timelineStructureShot', { step: item.step });
      }
      if (item.artifact_path === null && item.step !== null) {
        const step = view.steps?.find((candidate) => candidate.index === item.step);
        if (step !== undefined) {
          return t('auto.reports.timelineStepTitle', { step: item.step, action: step.action });
        }
      }
      return item.title;
    };
    // 后端已按“每步 before → step → after”投影；界面再用明确分组标题把同一
    // 步骤的截图与执行事件圈在一起，筛选图片/日志后仍能从组标题识别所属步骤。
    let previousTimelineGroup: string | null = null;
    return (
      <div className="autotest-evidenceTimelineArea">
        <div className="autotest-timelineToolbar">
          <div className="autotest-inlineActions">
            <span className="autotest-h3">{t('auto.reports.timelineTitle')}</span>
            <span className="autotest-count">{timeline.length}</span>
          </div>
          <div className="autotest-chips" role="group" aria-label={t('auto.reports.timelineFilter')}>
            {(['all', 'image', 'log'] as const).map((key) => (
              <button
                key={key}
                type="button"
                className={`autotest-filterChip ${timelineFilter === key ? 'isActive' : ''}`}
                aria-pressed={timelineFilter === key}
                onClick={() => setTimelineFilter(key)}
              >
                {t(
                  key === 'all'
                    ? 'auto.reports.timelineAll'
                    : key === 'image'
                      ? 'auto.reports.timelineImages'
                      : 'auto.reports.timelineLogs',
                )}
                <span className="autotest-chipCount">
                  {key === 'all' ? timeline.length : key === 'image' ? imageCount : logCount}
                </span>
              </button>
            ))}
          </div>
        </div>
        {timeline.length === 0 ? (
          <div className="autotest-panel autotest-emptyPanel">
            <p className="autotest-emptyTitle">{t('auto.reports.timelineEmpty')}</p>
          </div>
        ) : (
          <div className="autotest-evidenceLayout">
            <section className="autotest-panel autotest-timelinePanel">
              <div className="autotest-panelHead">
                <h3 className="autotest-h3">{t('auto.reports.timelineTitle')}</h3>
                <span className="autotest-muted autotest-small">
                  {t('auto.reports.timelineShown', {
                    shown: visibleTimeline.length,
                    total: timeline.length,
                  })}
                </span>
              </div>
              {visibleTimeline.length === 0 ? (
                <p className="autotest-empty autotest-smallEmpty">{t('auto.reports.timelineNoMatch')}</p>
              ) : (
                <ol className="autotest-timelineList" data-testid="autotest-evidence-timeline">
                  {visibleTimeline.map((item) => {
                    const selected = item.id === activeTimelineId;
                    const groupKey = item.step !== null ? `step:${item.step}` : 'run';
                    const showGroupHeader = groupKey !== previousTimelineGroup;
                    previousTimelineGroup = groupKey;
                    const statusLabel =
                      item.status === null
                        ? null
                        : item.status === 'not_run'
                          ? t('auto.status.not_run')
                          : t(caseStatusKey(item.status));
                    return (
                      <Fragment key={item.id}>
                        {showGroupHeader && (
                          <li
                            className={`autotest-timelineGroup ${groupKey === 'run' ? 'isRun' : ''}`}
                            data-timeline-group={groupKey}
                          >
                            <span className="autotest-timelineGroupTitle">
                              {item.step !== null
                                ? t('auto.reports.timelineStepGroup', { step: item.step })
                                : t('auto.reports.timelineRunFiles')}
                            </span>
                            {item.step !== null && (
                              <span className="autotest-timelineGroupFlow">
                                {t('auto.reports.timelineStepFlow')}
                              </span>
                            )}
                          </li>
                        )}
                        <li className={`autotest-timelineEntry is-${item.kind}`}>
                          <button
                            type="button"
                            className={`autotest-timelineItem ${selected ? 'isSelected' : ''}`}
                            data-timeline-id={item.id}
                            data-timeline-kind={item.kind}
                            data-timeline-step={item.step ?? 'run'}
                            data-timeline-phase={
                              item.artifact_path === null && item.step !== null
                                ? 'step'
                                : (item.phase ?? 'attachment')
                            }
                            aria-pressed={selected}
                            onClick={() => selectTimelineEntry(item)}
                          >
                            <span className="autotest-timelineTime">{formatClockMs(item.at_ms)}</span>
                            <span className="autotest-timelineRail" aria-hidden="true">
                              <span className="autotest-timelineDot" />
                            </span>
                            <span className="autotest-timelineCard">
                              <span className="autotest-timelineTitleRow">
                                <span className="autotest-timelineGlyph" aria-hidden="true">
                                  {item.kind === 'image' ? '▣' : '≡'}
                                </span>
                                <span className="autotest-timelineKind">
                                  {t(
                                    item.kind === 'image'
                                      ? 'auto.reports.timelineImage'
                                      : item.artifact_path !== null
                                        ? 'auto.reports.timelineLogFile'
                                        : 'auto.reports.timelineStepEvent',
                                  )}
                                </span>
                                <span className="autotest-timelineTitle">{timelineTitle(item)}</span>
                                {statusLabel !== null && (
                                  <span
                                    className={`autotest-caseBadge autotest-caseBadge-${item.status === 'not_run' ? 'cancelled' : item.status}`}
                                  >
                                    {statusLabel}
                                  </span>
                                )}
                              </span>
                              {item.summary !== null && item.summary.length > 0 && (
                                <span className="autotest-timelineSummary">{item.summary}</span>
                              )}
                              {item.artifact_path !== null && (
                                <span className="autotest-timelinePath">{item.artifact_path}</span>
                              )}
                            </span>
                          </button>
                        </li>
                      </Fragment>
                    );
                  })}
                </ol>
              )}
            </section>
            <aside className="autotest-panel autotest-timelineViewer" data-testid="autotest-evidence-viewer">
              <div className="autotest-panelHead">
                <div>
                  <h3 className="autotest-h3">{t('auto.reports.timelineViewer')}</h3>
                  {selectedEntry !== null && (
                    <p className="autotest-pageSub">{timelineTitle(selectedEntry)}</p>
                  )}
                </div>
                {artifactView !== null && artifactView.kind !== 'loading' && (
                  <span className="autotest-metaChip">{artifactView.mime || 'application/octet-stream'}</span>
                )}
              </div>
              {artifactLoading ? (
                <div className="autotest-empty autotest-smallEmpty">
                  <span className="autotest-spinner" aria-hidden="true" /> {t('auto.reports.artifactLoading')}
                </div>
              ) : artifactView !== null && artifactView.kind !== 'loading' ? (
                <div className="autotest-artifactView autotest-evidenceArtifactView">
                  <div className="autotest-artifactHead">
                    <span className="autotest-mono">{artifactView.path}</span>
                    {artifactView.bytes !== undefined && (
                      <span className="autotest-artifactMeta">{artifactView.bytes} B</span>
                    )}
                  </div>
                  {artifactView.kind === 'image' && artifactView.data && (
                    <>
                      <div className="autotest-evidenceImageStage">
                        <img
                          className="autotest-artifactImage"
                          src={`data:${artifactView.mime};base64,${artifactView.data}`}
                          alt={artifactView.path}
                          decoding="async"
                          onClick={() =>
                            setZoomed({
                              src: `data:${artifactView.mime};base64,${artifactView.data ?? ''}`,
                              alt: artifactView.path,
                              ...(selectedOverlay !== undefined ? { overlay: selectedOverlay } : {}),
                            })
                          }
                        />
                        {selectedOverlay !== undefined && renderActionOverlay(selectedOverlay)}
                      </div>
                      {selectedOverlay !== undefined && (
                        <div className="autotest-actionOverlayLegend" data-testid="autotest-action-overlay">
                          {actionOverlayCaption(selectedOverlay)}
                        </div>
                      )}
                    </>
                  )}
                  {artifactView.kind === 'text' && (
                    <>
                      {artifactView.truncated && (
                        <p className="autotest-muted autotest-small">
                          {t('auto.reports.evidenceTruncated', {
                            chars: artifactView.data?.length ?? 0,
                          })}
                        </p>
                      )}
                      <pre className="autotest-pre">{artifactView.data}</pre>
                    </>
                  )}
                  {artifactView.kind === 'binary' && (
                    <p className="autotest-muted">
                      {t('auto.reports.evidenceBinary', { bytes: artifactView.bytes ?? 0 })}
                    </p>
                  )}
                </div>
              ) : selectedEntry === null ? (
                <div className="autotest-empty autotest-smallEmpty">
                  <p>{t('auto.reports.timelineSelectHint')}</p>
                </div>
              ) : selectedStep !== undefined ? (
                <div className="autotest-evidenceStepDetail" data-testid="autotest-step-detail">
                  <p className="autotest-summaryText">{selectedEntry.summary ?? ''}</p>
                  <dl className="autotest-infoList">
                    <div>
                      <dt>{t('auto.reports.colAction')}</dt>
                      <dd>{selectedStep.action}</dd>
                    </div>
                    <div>
                      <dt>{t('auto.reports.colStatus')}</dt>
                      <dd>{t(caseStatusKey(selectedStep.status))}</dd>
                    </div>
                    <div>
                      <dt>{t('auto.reports.colAttempts')}</dt>
                      <dd>{selectedStep.attempts}</dd>
                    </div>
                    <div>
                      <dt>{t('auto.reports.colDuration')}</dt>
                      <dd>{formatMs(selectedStep.duration_ms)}</dd>
                    </div>
                    <div>
                      <dt>{t('auto.reports.colError')}</dt>
                      <dd>{selectedStep.error_code ?? '—'}</dd>
                    </div>
                    {selectedStep.cmd_id !== null && (
                      <div>
                        <dt>cmd_id</dt>
                        <dd className="autotest-mono">{selectedStep.cmd_id}</dd>
                      </div>
                    )}
                  </dl>
                  {selectedStep.error?.message && (
                    <p className="autotest-warnText">{selectedStep.error.message}</p>
                  )}
                  {selectedStep.assertions !== undefined && selectedStep.assertions.length > 0 && (
                    <pre className="autotest-pre">{JSON.stringify(selectedStep.assertions, null, 2)}</pre>
                  )}
                </div>
              ) : (
                <p className="autotest-empty autotest-smallEmpty">{t('auto.reports.timelineSelectHint')}</p>
              )}
            </aside>
          </div>
        )}
      </div>
    );
  };

  const renderEvidenceOverview = (view: EvidenceView): unknown => {
    const artifacts = view.artifacts?.items ?? [];
    return (
      <div className="autotest-panel autotest-evidenceOverview" data-testid="autotest-evidence-overview">
        {view.summary?.text && <p className="autotest-summaryText">{view.summary.text}</p>}
        <div className="autotest-evidenceMetaGrid autotest-evidenceMetaGridWide">
          <div>
            <span className="autotest-metaLabel">{t('auto.reports.evidenceStatus')}</span>
            <span className="autotest-metaValue">{t(caseStatusKey(view.status))}</span>
          </div>
          <div>
            <span className="autotest-metaLabel">{t('auto.reports.detailFinish')}</span>
            <span className="autotest-metaValue">{view.finish_reason ?? '—'}</span>
          </div>
          <div>
            <span className="autotest-metaLabel">{t('auto.reports.detailDuration')}</span>
            <span className="autotest-metaValue">{formatMs(view.duration_ms)}</span>
          </div>
          <div>
            <span className="autotest-metaLabel">{t('auto.reports.detailTarget')}</span>
            <span className="autotest-metaValue">
              {view.target ? `${view.target.target_id} · ${view.target.transport}` : '—'}
            </span>
          </div>
          <div>
            <span className="autotest-metaLabel">{t('auto.reports.detailFailedStep')}</span>
            <span className="autotest-metaValue">{view.failed_step ?? '—'}</span>
          </div>
          <div>
            <span className="autotest-metaLabel">{t('auto.reports.startedAt')}</span>
            <span className="autotest-metaValue">{formatDateTime(view.started_at_ms)}</span>
          </div>
          <div>
            <span className="autotest-metaLabel">{t('auto.reports.finishedAt')}</span>
            <span className="autotest-metaValue">{formatDateTime(view.finished_at_ms)}</span>
          </div>
          <div>
            <span className="autotest-metaLabel">{t('auto.reports.colSteps')}</span>
            <span className="autotest-metaValue">
              {view.summary?.passed_steps ?? 0}/{view.summary?.total_steps ?? 0}
            </span>
          </div>
        </div>
        <h4 className="autotest-h4">{t('auto.reports.evidenceSteps')}</h4>
        {view.steps === undefined || view.steps.length === 0 ? (
          <p className="autotest-empty autotest-smallEmpty">{t('auto.reports.detailNoSteps')}</p>
        ) : (
          <div className="autotest-stepsTableWrap">
            <table className="autotest-stepsTable">
              <thead>
                <tr>
                  <th>{t('auto.reports.colStep')}</th>
                  <th>{t('auto.reports.colAction')}</th>
                  <th>{t('auto.reports.colStatus')}</th>
                  <th>{t('auto.reports.colAttempts')}</th>
                  <th>{t('auto.reports.colDuration')}</th>
                  <th>{t('auto.reports.colError')}</th>
                </tr>
              </thead>
              <tbody>
                {view.steps.map((step) => (
                  <tr
                    key={`${step.index}-${step.cmd_id ?? step.action}`}
                    data-step-status={step.status}
                    className={step.status === 'failed' ? 'isFailed' : ''}
                  >
                    <td>{step.index}</td>
                    <td>{step.action}</td>
                    <td>
                      <span
                        className={`autotest-caseBadge autotest-caseBadge-${step.status === 'not_run' ? 'cancelled' : step.status}`}
                      >
                        {step.status === 'not_run' ? t('auto.status.not_run') : t(caseStatusKey(step.status))}
                      </span>
                    </td>
                    <td>{step.attempts}</td>
                    <td>{formatMs(step.duration_ms)}</td>
                    <td title={step.error?.message ?? ''}>{step.error_code ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {view.action_chain !== undefined && view.action_chain.length > 0 && (
          <>
            <h4 className="autotest-h4">{t('auto.reports.detailActionChain')}</h4>
            <ol className="autotest-actionChain">
              {view.action_chain.map((entry, index) => (
                <li key={`${entry.step}-${entry.cmd_id ?? index}`}>
                  <span className="autotest-mono">#{entry.step}</span> {entry.action} · {entry.outcome}
                  {entry.error_code ? ` · ${entry.error_code}` : ''}
                  <span className="autotest-muted"> · {formatClockMs(entry.at)}</span>
                </li>
              ))}
            </ol>
          </>
        )}
        <div className="autotest-integrity">
          <span className="autotest-metaLabel">{t('auto.reports.evidenceIntegrity')}</span>
          <span>
            {view.integrity?.verified
              ? t('auto.reports.evidenceVerified', { count: view.integrity.checked ?? 0 })
              : t('auto.reports.evidenceIncomplete')}
          </span>
        </div>
        <h4 className="autotest-h4">{t('auto.reports.evidenceArtifacts')}</h4>
        {artifacts.length === 0 ? (
          <p className="autotest-empty autotest-smallEmpty">{t('auto.reports.evidenceNoArtifacts')}</p>
        ) : (
          <div className="autotest-artifactList">
            {artifacts.map((item) => (
              <button
                key={item.path}
                type="button"
                className={`autotest-artifactItem ${artifactView?.path === item.path ? 'isSelected' : ''}`}
                onClick={() => openEvidenceArtifact(item.path, item.media_type)}
              >
                <span className="autotest-artifactPath">{item.path}</span>
                <span className="autotest-artifactMeta">
                  {item.media_type} · {item.bytes} B
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    );
  };

  const renderEvidenceDetail = (): unknown => {
    return (
      <div className="autotest-page autotest-evidencePage" data-testid="autotest-evidence-page">
        <div className="autotest-evidenceTopbar">
          <button type="button" className="autotest-btnSmall autotest-backBtn" onClick={closeEvidence}>
            ← {t('auto.reports.backToReports')}
          </button>
          <span className="autotest-muted autotest-small">{t('auto.reports.standaloneHint')}</span>
        </div>
        {evidenceLoading && evidence === null ? (
          <div className="autotest-panel autotest-emptyPanel">
            <span className="autotest-spinner" aria-hidden="true" />
            <p className="autotest-emptyTitle">{t('auto.reports.evidenceLoading')}</p>
          </div>
        ) : evidenceError !== null ? (
          <div className="autotest-banner autotest-bannerWarn" role="alert">
            <span>
              [{evidenceError.code}] {errorSummary(t, evidenceError)}
            </span>
            <button
              type="button"
              className="autotest-btnSmall"
              onClick={() => {
                if (selectedCaseId !== null) void loadEvidence(selectedCaseId);
              }}
            >
              {t('auto.retry')}
            </button>
          </div>
        ) : evidence === null ? (
          <div className="autotest-panel autotest-emptyPanel">
            <p className="autotest-emptyTitle">{t('auto.reports.selectCase')}</p>
          </div>
        ) : (
          <>
            <section className="autotest-panel autotest-evidenceHero">
              <div className="autotest-evidenceHeroHead">
                <div className="autotest-evidenceHeroMain">
                  <h2 className="autotest-h2 autotest-evidenceTitle">{evidence.name ?? evidence.case_id}</h2>
                  <p className="autotest-pageSub autotest-mono">{evidence.case_id}</p>
                </div>
                <div className="autotest-inlineActions">
                  {exportMenu(
                    'reports',
                    (format) => void exportReportViews([evidence], format),
                    (format) => void exportReportViews([evidence], format, true),
                  )}
                  <span
                    className={`autotest-badge ${evidence.complete ? 'autotest-status-passed' : 'autotest-status-failed'}`}
                  >
                    {evidence.complete
                      ? t('auto.reports.evidenceComplete')
                      : t('auto.reports.evidenceIncomplete')}
                  </span>
                  <span className={`autotest-caseBadge autotest-caseBadge-${evidence.status}`}>
                    {t(caseStatusKey(evidence.status))}
                  </span>
                </div>
              </div>
              {evidence.summary?.text && <p className="autotest-summaryText">{evidence.summary.text}</p>}
              <div className="autotest-evidenceMetaGrid autotest-evidenceMetaGridWide">
                <div>
                  <span className="autotest-metaLabel">{t('auto.reports.evidenceSteps')}</span>
                  <span className="autotest-metaValue">
                    {evidence.summary?.passed_steps ?? 0}/{evidence.summary?.total_steps ?? 0}
                  </span>
                </div>
                <div>
                  <span className="autotest-metaLabel">{t('auto.reports.detailDuration')}</span>
                  <span className="autotest-metaValue">{formatMs(evidence.duration_ms)}</span>
                </div>
                <div>
                  <span className="autotest-metaLabel">{t('auto.reports.detailTarget')}</span>
                  <span className="autotest-metaValue">
                    {evidence.target ? `${evidence.target.target_id} · ${evidence.target.transport}` : '—'}
                  </span>
                </div>
                <div>
                  <span className="autotest-metaLabel">{t('auto.reports.evidenceIntegrity')}</span>
                  <span className="autotest-metaValue">
                    {evidence.integrity?.verified
                      ? t('auto.reports.evidenceVerified', { count: evidence.integrity.checked ?? 0 })
                      : t('auto.reports.evidenceIncomplete')}
                  </span>
                </div>
              </div>
            </section>
            <div className="autotest-evidenceTabs">
              <div
                className="autotest-segmentControl"
                role="tablist"
                aria-label={t('auto.reports.evidenceTitle')}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={evidenceTab === 'timeline'}
                  className={`autotest-segment ${evidenceTab === 'timeline' ? 'isActive' : ''}`}
                  onClick={() => setEvidenceTab('timeline')}
                >
                  {t('auto.reports.timelineTab')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={evidenceTab === 'overview'}
                  className={`autotest-segment ${evidenceTab === 'overview' ? 'isActive' : ''}`}
                  onClick={() => setEvidenceTab('overview')}
                >
                  {t('auto.reports.overviewTab')}
                </button>
              </div>
              <span className="autotest-metaChip">
                {t('auto.reports.timelineCount', { count: evidence.timeline?.length ?? 0 })}
              </span>
            </div>
            {evidenceTab === 'timeline' ? renderEvidenceTimeline(evidence) : renderEvidenceOverview(evidence)}
          </>
        )}
      </div>
    );
  };

  const renderReports = (): unknown => {
    const summaryText = buckets
      .map((bucket) => `${bucket.label} ${bucket.total}/${Math.round(bucket.rate * 100)}%`)
      .join('；');
    return (
      <div className="autotest-page">
        <div className="autotest-pageHead">
          <div>
            <h2 className="autotest-h2">{t('auto.reports.title')}</h2>
            <p className="autotest-pageSub">{t('auto.reports.sub')}</p>
          </div>
          <select
            className="autotest-btnSmall"
            aria-label={t('auto.export.batch')}
            data-testid="autotest-export-reports-batch"
            value=""
            disabled={visibleCases.length === 0}
            onChange={(event: { currentTarget: { value: string } }) => {
              const format = event.currentTarget.value;
              if (format.startsWith('simple:')) {
                void exportReports(
                  visibleCases,
                  format.slice('simple:'.length) as ExportFormat | 'share',
                  true,
                );
              } else if (format !== '') {
                void exportReports(visibleCases, format as ExportFormat | 'share');
              }
            }}
          >
            <option value="">{t('auto.export.batch')}</option>
            <option value="html">{t('auto.export.html')}</option>
            <option value="csv">{t('auto.export.csv')}</option>
            <option value="excel">{t('auto.export.excel')}</option>
            <option value="json">{t('auto.export.json')}</option>
            <option value="share">{t('auto.export.share')}</option>
            <optgroup label={t('auto.export.simpleLabel')}>
              <option value="simple:html">
                {t('auto.export.simpleLabel')} · {t('auto.export.html')}
              </option>
              <option value="simple:csv">
                {t('auto.export.simpleLabel')} · {t('auto.export.csv')}
              </option>
              <option value="simple:excel">
                {t('auto.export.simpleLabel')} · {t('auto.export.excel')}
              </option>
              <option value="simple:json">
                {t('auto.export.simpleLabel')} · {t('auto.export.json')}
              </option>
              <option value="simple:share">
                {t('auto.export.simpleLabel')} · {t('auto.export.share')}
              </option>
            </optgroup>
          </select>
        </div>
        <div className="autotest-reportStats">
          <div className="autotest-miniStat">
            <span className="autotest-miniStatValue">{aggregate.totals.total}</span>
            <span className="autotest-miniStatLabel">{t('auto.reports.total')}</span>
          </div>
          <div className="autotest-miniStat">
            <span className="autotest-miniStatValue">
              {aggregate.totals.rate === null ? '—' : `${Math.round(aggregate.totals.rate * 100)}%`}
            </span>
            <span className="autotest-miniStatLabel">{t('auto.reports.passRate')}</span>
          </div>
          <div className="autotest-miniStat">
            <span className="autotest-miniStatValue">
              {aggregate.totals.avgMs === null ? '—' : formatMs(aggregate.totals.avgMs)}
            </span>
            <span className="autotest-miniStatLabel">{t('auto.reports.avgDuration')}</span>
          </div>
          <div className="autotest-miniStat">
            <span className="autotest-miniStatValue">{aggregate.todayCount}</span>
            <span className="autotest-miniStatLabel">{t('auto.reports.todayRuns')}</span>
          </div>
        </div>
        <section className="autotest-panel autotest-chartPanel">
          <div className="autotest-panelHead">
            <div>
              <h3 className="autotest-h3">{t('auto.reports.chartTitle')}</h3>
              <p className="autotest-pageSub">{t('auto.reports.chartSub')}</p>
            </div>
            <div className="autotest-chartLegend">
              <span>
                <i className="autotest-legendDot isPassed" /> {t('auto.reports.passed')}
              </span>
              <span>
                <i className="autotest-legendDot isFailed" /> {t('auto.reports.failed')}
              </span>
            </div>
          </div>
          {aggregate.totals.total === 0 ? (
            <div className="autotest-chartEmpty">{t('auto.reports.chartEmpty')}</div>
          ) : (
            <div
              className="autotest-chart"
              role="img"
              aria-label={t('auto.reports.chartAria', { summary: summaryText })}
            >
              {buckets.map((bucket) => {
                const height = bucket.total > 0 ? Math.max(6, (bucket.total / maxBucket) * 100) : 0;
                const rate = Math.round(bucket.rate * 100);
                return (
                  <div
                    key={bucket.key}
                    className="autotest-chartCol"
                    aria-label={t('auto.reports.barAria', {
                      date: bucket.label,
                      total: bucket.total,
                      rate,
                    })}
                  >
                    <div className="autotest-chartValue">
                      {bucket.total > 0 ? `${bucket.total} · ${rate}%` : '—'}
                    </div>
                    <div className="autotest-chartTrack">
                      {bucket.total > 0 && (
                        <div className="autotest-chartBar" style={{ height: `${height}%` }}>
                          <div
                            className="autotest-chartBarPassed"
                            style={{ height: `${Math.max(0, rate)}%` }}
                          />
                        </div>
                      )}
                    </div>
                    <div className="autotest-chartLabel">{bucket.label}</div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
        <section className="autotest-panel autotest-casePanel autotest-casePanelWide">
          <div className="autotest-panelHead">
            <div>
              <h3 className="autotest-h3">{t('auto.reports.cases')}</h3>
              <p className="autotest-pageSub">{t('auto.reports.openHint')}</p>
            </div>
            <span className="autotest-count">{visibleCases.length}</span>
          </div>
          {casesError && cases.length === 0 ? (
            <div className="autotest-banner autotest-bannerWarn">
              [{casesError.code}] {errorSummary(t, casesError)}
            </div>
          ) : casesLoading && cases.length === 0 ? (
            <p className="autotest-empty autotest-smallEmpty">{t('auto.reports.casesLoading')}</p>
          ) : visibleCases.length === 0 ? (
            <p className="autotest-empty autotest-smallEmpty">
              {cases.length === 0 ? t('auto.reports.casesEmpty') : t('auto.reports.noMatch')}
            </p>
          ) : (
            <div className="autotest-caseList autotest-caseListWide">{visibleCases.map(renderCaseRow)}</div>
          )}
        </section>
      </div>
    );
  };

  const renderMemories = (): unknown => {
    const memoryItems = memoryData?.items ?? [];
    const hasQuery = memoryQuery.trim().length > 0;
    return (
      <div className="autotest-page">
        <div className="autotest-pageHead">
          <div>
            <h2 className="autotest-h2">{t('auto.memory.title')}</h2>
            <p className="autotest-pageSub">{t('auto.memory.sub')}</p>
          </div>
          <div className="autotest-inlineActions">
            <select
              className="autotest-btnSmall"
              aria-label={t('auto.export.batch')}
              data-testid="autotest-export-memories-batch"
              value=""
              disabled={memoryItems.length === 0}
              onChange={(event: { currentTarget: { value: string } }) => {
                const format = event.currentTarget.value;
                if (format !== '') exportMemories(memoryItems, format as ExportFormat);
              }}
            >
              <option value="">{t('auto.export.batch')}</option>
              <option value="html">{t('auto.export.html')}</option>
              <option value="csv">{t('auto.export.csv')}</option>
              <option value="excel">{t('auto.export.excel')}</option>
              <option value="json">{t('auto.export.json')}</option>
            </select>
            <button
              type="button"
              className="autotest-btn autotest-btnPrimary"
              onClick={() => openMemoryEditor()}
              disabled={
                memoryTargetId.length === 0 ||
                memoryTargetId === '__all__' ||
                memoryData === null ||
                memorySaving
              }
            >
              ＋ {t('auto.memory.add')}
            </button>
          </div>
        </div>
        <section className="autotest-panel autotest-memoryToolbar">
          <div className="autotest-formGrid">
            <div>
              <label className="autotest-fieldLabel" htmlFor="autotest-memory-target">
                {t('auto.memory.target')}
              </label>
              <select
                id="autotest-memory-target"
                className="autotest-select"
                value={memoryTargetId}
                onChange={(event: TextControlChange) => {
                  setMemoryTargetId(event.currentTarget.value);
                  setMemoryEditor(null);
                  setMemoryDeleteId(null);
                }}
              >
                <option value="__all__">{t('auto.memory.allTargets')}</option>
                {targets.map((target) => (
                  <option key={target.target_id} value={target.target_id}>
                    {deviceDisplayName(target)} · {target.target_id}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="autotest-fieldLabel" htmlFor="autotest-memory-channel">
                {t('auto.memory.channel')}
              </label>
              <select
                id="autotest-memory-channel"
                className="autotest-select"
                value={memoryChannel}
                onChange={(event: TextControlChange) => {
                  setMemoryChannel(event.currentTarget.value);
                  setMemoryEditor(null);
                  setMemoryDeleteId(null);
                }}
              >
                <option value="">{t('auto.memory.channelAll')}</option>
                <option value="android">{t('auto.memory.channelAndroid')}</option>
                <option value="android:adb">{t('auto.memory.channelAdb')}</option>
                <option value="android:uiautodev">{t('auto.memory.channelUiautodev')}</option>
                <option value="android:uiautomator2">{t('auto.memory.channelUiautomator2')}</option>
                <option value="ios">{t('auto.memory.channelIos')}</option>
                <option value="ios:appium">{t('auto.memory.channelAppium')}</option>
                <option value="ios:iphone-control">{t('auto.memory.channelIphoneControl')}</option>
                <option value="ios:uiautodev">{t('auto.memory.channelIosUiautodev')}</option>
                <option value="harmony">{t('auto.memory.channelHarmony')}</option>
                <option value="harmony:uiautodev">{t('auto.memory.channelHarmonyUiautodev')}</option>
                <option value="web">{t('auto.memory.channelWeb')}</option>
                <option value="web:playwright">{t('auto.memory.channelPlaywright')}</option>
                <option value="webview">{t('auto.memory.channelWebview')}</option>
                <option value="webview:cdp">{t('auto.memory.channelCdp')}</option>
              </select>
            </div>
            <div>
              <label className="autotest-fieldLabel" htmlFor="autotest-memory-search">
                {t('auto.memory.search')}
              </label>
              <input
                id="autotest-memory-search"
                type="search"
                className="autotest-input"
                value={memoryQuery}
                placeholder={t('auto.memory.searchAll')}
                onChange={(event: TextControlChange) => setMemoryQuery(event.currentTarget.value)}
              />
            </div>
            <div className="autotest-formActionCell">
              <button
                type="button"
                className="autotest-btnSmall"
                onClick={() => void loadMemories(memoryTargetId, memoryQuery, memoryChannel)}
                disabled={memoryLoading || memoryTargetId.length === 0}
              >
                {t('auto.memory.refresh')}
              </button>
            </div>
          </div>
          {memoryData !== null && (
            <p className="autotest-hint">
              {memoryData.scope === 'all'
                ? `${t('auto.memory.scopeAll')} · ${memoryData.total}`
                : memoryData.current_context !== null
                  ? `${t('auto.memory.contextCurrent')}: ${memoryData.current_context.app ?? '—'} · ${
                      memoryData.current_context.page ?? '—'
                    } · ${memoryData.current_context.frame_path.join('/')}`
                  : t('auto.memory.contextNone')}
              {memoryTargetId === '__all__' && ` · ${t('auto.memory.targetReadonlyHint')}`}
            </p>
          )}
        </section>
        {memoryError !== null && (
          <div className="autotest-banner autotest-bannerWarn" role="alert">
            <span>
              [{memoryError.code}] {errorSummary(t, memoryError)}
            </span>
            <button
              type="button"
              className="autotest-btnSmall"
              onClick={() => void loadMemories(memoryTargetId, memoryQuery, memoryChannel)}
            >
              {t('auto.memory.refresh')}
            </button>
          </div>
        )}
        {memoryEditor !== null && (
          <section className="autotest-panel autotest-memoryEditor">
            <div className="autotest-panelHead">
              <h3 className="autotest-h3">
                {t(
                  memoryEditor.originalKey === null
                    ? 'auto.memory.formTitleNew'
                    : 'auto.memory.formTitleEdit',
                )}
              </h3>
              <button
                type="button"
                className="autotest-btnSmall"
                onClick={() => {
                  setMemoryEditor(null);
                  setMemoryFormError(null);
                }}
                disabled={memorySaving}
              >
                {t('auto.memory.cancel')}
              </button>
            </div>
            {memoryFormError !== null && (
              <div className="autotest-banner autotest-bannerWarn" role="alert">
                <span>
                  [{memoryFormError.code}] {errorSummary(t, memoryFormError)}
                </span>
              </div>
            )}
            <div className="autotest-formGrid">
              <div>
                <label className="autotest-fieldLabel" htmlFor="autotest-memory-key">
                  {t('auto.memory.key')}
                </label>
                <input
                  id="autotest-memory-key"
                  className="autotest-input"
                  value={memoryEditor.memoryKey}
                  placeholder={t('auto.memory.keyHint')}
                  onChange={(event: TextControlChange) => {
                    const value = event.currentTarget.value;
                    setMemoryEditor((previous) =>
                      previous === null ? previous : { ...previous, memoryKey: value },
                    );
                  }}
                />
              </div>
              <div>
                <label className="autotest-fieldLabel" htmlFor="autotest-memory-role">
                  {t('auto.memory.role')}
                </label>
                <input
                  id="autotest-memory-role"
                  className="autotest-input"
                  value={memoryEditor.role}
                  onChange={(event: TextControlChange) => {
                    const value = event.currentTarget.value;
                    setMemoryEditor((previous) =>
                      previous === null ? previous : { ...previous, role: value },
                    );
                  }}
                />
              </div>
              <div>
                <label className="autotest-fieldLabel" htmlFor="autotest-memory-label">
                  {t('auto.memory.label')}
                </label>
                <input
                  id="autotest-memory-label"
                  className="autotest-input"
                  value={memoryEditor.label}
                  onChange={(event: TextControlChange) => {
                    const value = event.currentTarget.value;
                    setMemoryEditor((previous) =>
                      previous === null ? previous : { ...previous, label: value },
                    );
                  }}
                />
              </div>
            </div>
            {memoryEditor.contextLocked ? (
              <p className="autotest-hint">
                {t('auto.memory.contextLocked')} {memoryEditor.contextSummary}
              </p>
            ) : (
              <div className="autotest-formGrid">
                <div>
                  <label className="autotest-fieldLabel" htmlFor="autotest-memory-app">
                    {t('auto.memory.app')}
                  </label>
                  <input
                    id="autotest-memory-app"
                    className="autotest-input"
                    value={memoryEditor.app}
                    onChange={(event: TextControlChange) => {
                      const value = event.currentTarget.value;
                      setMemoryEditor((previous) =>
                        previous === null ? previous : { ...previous, app: value },
                      );
                    }}
                  />
                </div>
                <div>
                  <label className="autotest-fieldLabel" htmlFor="autotest-memory-page">
                    {t('auto.memory.page')}
                  </label>
                  <input
                    id="autotest-memory-page"
                    className="autotest-input"
                    value={memoryEditor.page}
                    onChange={(event: TextControlChange) => {
                      const value = event.currentTarget.value;
                      setMemoryEditor((previous) =>
                        previous === null ? previous : { ...previous, page: value },
                      );
                    }}
                  />
                </div>
                <div>
                  <label className="autotest-fieldLabel" htmlFor="autotest-memory-frame">
                    {t('auto.memory.framePath')}
                  </label>
                  <input
                    id="autotest-memory-frame"
                    className="autotest-input"
                    value={memoryEditor.framePath}
                    onChange={(event: TextControlChange) => {
                      const value = event.currentTarget.value;
                      setMemoryEditor((previous) =>
                        previous === null ? previous : { ...previous, framePath: value },
                      );
                    }}
                  />
                </div>
              </div>
            )}
            <div className="autotest-panelHead autotest-candidateHead">
              <h4 className="autotest-h4">{t('auto.memory.candidates')}</h4>
              <button
                type="button"
                className="autotest-btnSmall"
                onClick={() =>
                  setMemoryEditor((previous) =>
                    previous === null
                      ? previous
                      : {
                          ...previous,
                          candidates: [...previous.candidates, { type: 'id', value: '', name: '' }],
                        },
                  )
                }
                disabled={memorySaving || memoryEditor.candidates.length >= 6}
              >
                ＋ {t('auto.memory.addCandidate')}
              </button>
            </div>
            <div className="autotest-candidateList">
              {memoryEditor.candidates.map((candidate, index) => (
                <div className="autotest-candidateRow" key={index}>
                  <select
                    className="autotest-select autotest-candidateType"
                    aria-label={t('auto.memory.candidateType')}
                    value={candidate.type}
                    onChange={(event: TextControlChange) => {
                      const value = event.currentTarget.value;
                      setMemoryEditor((previous) =>
                        previous === null
                          ? previous
                          : {
                              ...previous,
                              candidates: previous.candidates.map((entry, entryIndex) =>
                                entryIndex === index ? { ...entry, type: value } : entry,
                              ),
                            },
                      );
                    }}
                  >
                    <option value="id">id</option>
                    <option value="text">text</option>
                    <option value="test_id">test_id</option>
                    <option value="accessibility_id">accessibility_id</option>
                    <option value="role">role</option>
                  </select>
                  <input
                    className="autotest-input"
                    aria-label={t('auto.memory.candidateValue')}
                    placeholder={t('auto.memory.candidateValue')}
                    value={candidate.value}
                    onChange={(event: TextControlChange) => {
                      const value = event.currentTarget.value;
                      setMemoryEditor((previous) =>
                        previous === null
                          ? previous
                          : {
                              ...previous,
                              candidates: previous.candidates.map((entry, entryIndex) =>
                                entryIndex === index ? { ...entry, value } : entry,
                              ),
                            },
                      );
                    }}
                  />
                  {candidate.type === 'role' && (
                    <input
                      className="autotest-input"
                      aria-label={t('auto.memory.candidateName')}
                      placeholder={t('auto.memory.candidateName')}
                      value={candidate.name}
                      onChange={(event: TextControlChange) => {
                        const value = event.currentTarget.value;
                        setMemoryEditor((previous) =>
                          previous === null
                            ? previous
                            : {
                                ...previous,
                                candidates: previous.candidates.map((entry, entryIndex) =>
                                  entryIndex === index ? { ...entry, name: value } : entry,
                                ),
                              },
                        );
                      }}
                    />
                  )}
                  <button
                    type="button"
                    className="autotest-btnSmall autotest-btnDanger"
                    onClick={() =>
                      setMemoryEditor((previous) =>
                        previous === null
                          ? previous
                          : {
                              ...previous,
                              candidates: previous.candidates.filter((_, entryIndex) => entryIndex !== index),
                            },
                      )
                    }
                    disabled={memorySaving || memoryEditor.candidates.length <= 1}
                    aria-label={t('auto.memory.removeCandidate')}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
            <div className="autotest-inlineActions autotest-formActions">
              <button
                type="button"
                className="autotest-btn autotest-btnPrimary"
                onClick={saveMemoryEditor}
                disabled={
                  memorySaving ||
                  memoryEditor.memoryKey.trim().length === 0 ||
                  memoryEditor.role.trim().length === 0
                }
              >
                {memorySaving ? t('auto.memory.saving') : t('auto.memory.save')}
              </button>
            </div>
          </section>
        )}
        <section className="autotest-panel autotest-memoryPanel">
          <div className="autotest-panelHead">
            <h3 className="autotest-h3">{t('auto.memory.title')}</h3>
            <span className="autotest-count">{memoryData?.total ?? 0}</span>
          </div>
          {memoryLoading && memoryItems.length === 0 ? (
            <p className="autotest-empty autotest-smallEmpty">
              <span className="autotest-spinner" aria-hidden="true" /> {t('auto.memory.loading')}
            </p>
          ) : memoryItems.length === 0 ? (
            <p className="autotest-empty autotest-smallEmpty">
              {hasQuery ? t('auto.memory.noMatch') : t('auto.memory.empty')}
            </p>
          ) : (
            <div className="autotest-memoryList">
              {memoryItems.map((item) => {
                const identity = memoryIdentity(item);
                const confirming = memoryDeleteId === identity;
                const deleting = memoryDeletingId === identity;
                return (
                  <article
                    key={identity}
                    className="autotest-memoryItem"
                    data-memory-key={item.memory_key}
                    data-context-hash={item.context_hash}
                  >
                    <div className="autotest-caseDefMain">
                      <div className="autotest-caseDefTitleRow">
                        <span className="autotest-caseName">{item.memory_key}</span>
                        <span className="autotest-chip autotest-chipBlue">{item.role}</span>
                        {item.label && <span className="autotest-chip">{item.label}</span>}
                        {item.quarantined && (
                          <span className="autotest-chip">{t('auto.memory.quarantined')}</span>
                        )}
                      </div>
                      <span className="autotest-caseMeta">
                        {kindLabel(item.context.kind)} · {item.context.transport ?? '—'} ·{' '}
                        {item.context.terminal}
                      </span>
                      <span className="autotest-caseMeta">
                        {item.context.app ?? '—'} · {item.context.page ?? '—'} ·{' '}
                        {item.context.frame_path.join('/')}
                      </span>
                      <span className="autotest-caseMeta">
                        {item.candidates
                          .map((candidate) =>
                            candidate.locator.type === 'role'
                              ? `role:${candidate.locator.value}[${candidate.locator.name ?? ''}]`
                              : `${candidate.locator.type}:${candidate.locator.value}`,
                          )
                          .join(' · ')}
                      </span>
                      <span className="autotest-caseMeta">
                        {t('auto.memory.colStats')}: {item.hits} · {t('auto.memory.colMisses')}:{' '}
                        {item.misses ?? 0}
                      </span>
                      <span className="autotest-caseMeta">
                        {t('auto.memory.colLastUsed')}: {formatDateTime(item.last_used_at)}
                      </span>
                      {(item.quarantined || (item.misses ?? 0) > 0) && (
                        <span className="autotest-caseMeta" role="status">
                          {t('auto.memory.quarantineHint')}
                          {item.last_failure_at
                            ? ` · ${formatDateTime(item.last_failure_at)}${item.last_failure_reason ? ` (${item.last_failure_reason})` : ''}`
                            : ''}
                        </span>
                      )}
                    </div>
                    <div className="autotest-inlineActions autotest-caseDefActions">
                      {exportMenu('memories', (format) => exportMemories([item], format as ExportFormat))}
                      <button
                        type="button"
                        className="autotest-btnSmall"
                        onClick={() => openMemoryEditor(item)}
                        disabled={memorySaving || memoryDeletingId !== null || memoryTargetId === '__all__'}
                        title={
                          memoryTargetId === '__all__'
                            ? t('auto.memory.targetReadonlyHint')
                            : item.quarantined
                              ? t('auto.memory.quarantineHint')
                              : undefined
                        }
                      >
                        {item.quarantined ? t('auto.memory.reconfirm') : t('auto.memory.edit')}
                      </button>
                      {confirming ? (
                        <>
                          <button
                            type="button"
                            className="autotest-btnSmall autotest-btnDanger"
                            onClick={() => deleteMemoryItem(item)}
                            disabled={deleting}
                          >
                            {t('auto.memory.confirmDelete')}
                          </button>
                          <button
                            type="button"
                            className="autotest-btnSmall"
                            onClick={() => setMemoryDeleteId(null)}
                            disabled={deleting}
                          >
                            {t('auto.memory.cancel')}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="autotest-btnSmall autotest-btnDanger"
                          onClick={() => setMemoryDeleteId(identity)}
                          disabled={memorySaving || memoryDeletingId !== null}
                        >
                          {t('auto.memory.delete')}
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>
    );
  };

  const renderSchedules = (): unknown => {
    return (
      <div className="autotest-page">
        <div className="autotest-pageHead">
          <div>
            <h2 className="autotest-h2">{t('auto.schedules.title')}</h2>
            <p className="autotest-pageSub">{t('auto.schedules.sub')}</p>
          </div>
          <div className="autotest-inlineActions">
            <button
              type="button"
              className="autotest-btn autotest-btnPrimary"
              data-testid="autotest-schedule-add"
              onClick={() => openScheduleEditor()}
              disabled={scheduleSaveId !== null || scheduleDeletingId !== null}
            >
              ＋ {t('auto.schedules.add')}
            </button>
            <button
              type="button"
              className="autotest-btnSmall"
              onClick={() => void refreshSchedules(true)}
              disabled={schedulesLoading}
            >
              {schedulesLoading ? t('auto.tasks.refreshing') : t('common.refresh')}
            </button>
          </div>
        </div>
        <div className="autotest-note">{t('auto.schedules.note')}</div>
        {schedulesError !== null && (
          <div className="autotest-banner autotest-bannerWarn" role="alert">
            <span>
              [{schedulesError.code}] {errorSummary(t, schedulesError)}
            </span>
            <button type="button" className="autotest-btnSmall" onClick={() => void refreshSchedules(true)}>
              {t('auto.retry')}
            </button>
          </div>
        )}
        {scheduleEditor !== null && (
          <section className="autotest-panel autotest-scheduleEditor" data-testid="autotest-schedule-editor">
            <div className="autotest-panelHead">
              <h3 className="autotest-h3">
                {t(
                  scheduleEditor.scheduleId === null
                    ? 'auto.schedules.formTitleNew'
                    : 'auto.schedules.formTitleEdit',
                )}
              </h3>
              <button
                type="button"
                className="autotest-btnSmall"
                onClick={() => {
                  setScheduleEditor(null);
                  setScheduleFormError(null);
                }}
                disabled={scheduleSaveId !== null}
              >
                {t('auto.schedules.cancel')}
              </button>
            </div>
            {scheduleFormError !== null && (
              <div className="autotest-banner autotest-bannerWarn" role="alert">
                <span>
                  [{scheduleFormError.code}] {errorSummary(t, scheduleFormError)}
                </span>
              </div>
            )}
            <div className="autotest-formGrid autotest-scheduleFormGrid">
              <div>
                <label className="autotest-fieldLabel" htmlFor="autotest-schedule-name">
                  {t('auto.schedules.name')}
                </label>
                <input
                  id="autotest-schedule-name"
                  className="autotest-input"
                  type="text"
                  maxLength={200}
                  value={scheduleEditor.name}
                  onChange={(event: TextControlChange) => {
                    const value = event.currentTarget.value;
                    setScheduleEditor((previous) =>
                      previous === null ? previous : { ...previous, name: value },
                    );
                  }}
                />
              </div>
              <div>
                <label className="autotest-fieldLabel" htmlFor="autotest-schedule-frequency">
                  {t('auto.schedules.frequency')}
                </label>
                <select
                  id="autotest-schedule-frequency"
                  className="autotest-select"
                  value={scheduleEditor.frequency}
                  onChange={(event: TextControlChange) => {
                    const value = event.currentTarget.value as ScheduleRuleView['frequency'];
                    setScheduleEditor((previous) =>
                      previous === null ? previous : { ...previous, frequency: value },
                    );
                  }}
                >
                  <option value="daily">{t('auto.schedules.frequency.daily')}</option>
                  <option value="weekdays">{t('auto.schedules.frequency.weekdays')}</option>
                </select>
              </div>
              <div>
                <label className="autotest-fieldLabel" htmlFor="autotest-schedule-hour">
                  {t('auto.schedules.hour')}
                </label>
                <input
                  id="autotest-schedule-hour"
                  className="autotest-input"
                  type="number"
                  min={0}
                  max={23}
                  step={1}
                  value={scheduleEditor.hour}
                  onChange={(event: TextControlChange) => {
                    const value = event.currentTarget.value;
                    setScheduleEditor((previous) =>
                      previous === null ? previous : { ...previous, hour: value },
                    );
                  }}
                />
              </div>
              <div>
                <label className="autotest-fieldLabel" htmlFor="autotest-schedule-minute">
                  {t('auto.schedules.minute')}
                </label>
                <input
                  id="autotest-schedule-minute"
                  className="autotest-input"
                  type="number"
                  min={0}
                  max={59}
                  step={1}
                  value={scheduleEditor.minute}
                  onChange={(event: TextControlChange) => {
                    const value = event.currentTarget.value;
                    setScheduleEditor((previous) =>
                      previous === null ? previous : { ...previous, minute: value },
                    );
                  }}
                />
              </div>
              <div>
                <label className="autotest-fieldLabel" htmlFor="autotest-schedule-source">
                  {t('auto.schedules.caseSource')}
                </label>
                <select
                  id="autotest-schedule-source"
                  className="autotest-select"
                  value={scheduleEditor.sourceValue}
                  onChange={(event: TextControlChange) => {
                    const value = event.currentTarget.value;
                    setScheduleEditor((previous) =>
                      previous === null ? previous : { ...previous, sourceValue: value },
                    );
                  }}
                >
                  <option value="preset:smoke">{t('auto.schedules.presetSmoke')}</option>
                  {caseDefs.map((definition) => (
                    <option key={definition.definition_id} value={`definition:${definition.definition_id}`}>
                      {definition.name}
                    </option>
                  ))}
                  {scheduleEditor.sourceValue.startsWith('definition:') &&
                    !caseDefs.some(
                      (item) => `definition:${item.definition_id}` === scheduleEditor.sourceValue,
                    ) && (
                      <option value={scheduleEditor.sourceValue}>
                        {scheduleEditor.sourceValue.slice('definition:'.length)} ·{' '}
                        {t('auto.schedules.missingSource')}
                      </option>
                    )}
                </select>
              </div>
              <div className="autotest-scheduleDescriptionField">
                <label className="autotest-fieldLabel" htmlFor="autotest-schedule-description">
                  {t('auto.schedules.description')}
                </label>
                <input
                  id="autotest-schedule-description"
                  className="autotest-input"
                  type="text"
                  maxLength={500}
                  value={scheduleEditor.description}
                  onChange={(event: TextControlChange) => {
                    const value = event.currentTarget.value;
                    setScheduleEditor((previous) =>
                      previous === null ? previous : { ...previous, description: value },
                    );
                  }}
                />
              </div>
            </div>
            <label className="autotest-checkRow">
              <input
                type="checkbox"
                checked={scheduleEditor.enabled}
                onChange={(event: CheckboxChange) => {
                  const checked = event.currentTarget.checked;
                  setScheduleEditor((previous) =>
                    previous === null ? previous : { ...previous, enabled: checked },
                  );
                }}
              />
              {t('auto.schedules.enabledLabel')}
            </label>
            <div className="autotest-inlineActions">
              <button
                type="button"
                className="autotest-btn autotest-btnPrimary"
                data-testid="autotest-schedule-save"
                onClick={saveScheduleEditor}
                disabled={
                  scheduleSaveId !== null ||
                  scheduleDeletingId !== null ||
                  scheduleEditor.name.trim().length === 0
                }
              >
                {scheduleSaveId === (scheduleEditor.scheduleId ?? '__new__')
                  ? t('auto.schedules.saving')
                  : t('auto.schedules.save')}
              </button>
              <button
                type="button"
                className="autotest-btnSmall"
                onClick={() => {
                  setScheduleEditor(null);
                  setScheduleFormError(null);
                }}
                disabled={scheduleSaveId !== null}
              >
                {t('auto.schedules.cancel')}
              </button>
            </div>
          </section>
        )}
        {schedules.length === 0 ? (
          <div className="autotest-panel autotest-emptyPanel">
            {schedulesLoading ? (
              <span className="autotest-spinner" aria-hidden="true" />
            ) : (
              <p className="autotest-emptyTitle">{t('auto.schedules.empty')}</p>
            )}
          </div>
        ) : (
          <div className="autotest-scheduleList">
            {schedules.map((schedule) => {
              const definitionId =
                schedule.source.type === 'definition' ? schedule.source.definition_id : null;
              const sourceValue =
                schedule.source.type === 'preset'
                  ? `preset:${schedule.source.preset}`
                  : `definition:${schedule.source.definition_id}`;
              const sourceExists =
                definitionId === null || caseDefs.some((item) => item.definition_id === definitionId);
              const saving = scheduleSaveId === schedule.schedule_id;
              const runningNow = scheduleBusyId === schedule.schedule_id;
              const confirmingDelete = scheduleDeleteId === schedule.schedule_id;
              const deleting = scheduleDeletingId === schedule.schedule_id;
              const time = `${pad2(schedule.rule.hour)}:${pad2(schedule.rule.minute)}`;
              const lastBadge = schedule.last_status !== null ? statusBadge(schedule.last_status) : null;
              return (
                <article
                  key={schedule.schedule_id}
                  className={`autotest-panel autotest-scheduleCard ${schedule.enabled ? 'isEnabled' : ''}`}
                  data-schedule-id={schedule.schedule_id}
                >
                  <div className="autotest-scheduleMain">
                    <div className="autotest-scheduleTitleRow">
                      <h3 className="autotest-h3">{schedule.name}</h3>
                      <span
                        className={`autotest-badge ${schedule.enabled ? 'autotest-status-passed' : 'autotest-status-offline'}`}
                      >
                        {t(schedule.enabled ? 'auto.schedules.enabled' : 'auto.schedules.disabled')}
                      </span>
                      <span className="autotest-metaChip">
                        {t('auto.schedules.ruleSummary', {
                          frequency: t(`auto.schedules.frequency.${schedule.rule.frequency}`),
                          time,
                        })}
                      </span>
                    </div>
                    <p className="autotest-pageSub">{schedule.description}</p>
                    <div className="autotest-scheduleMeta">
                      <span className="autotest-muted">
                        {t('auto.schedules.next')}:{' '}
                        {schedule.next_run_at !== null ? formatDateTime(schedule.next_run_at) : '—'}
                      </span>
                      <span className="autotest-muted">
                        {t('auto.schedules.last')}:{' '}
                        {schedule.last_run_at !== null
                          ? formatDateTime(schedule.last_run_at)
                          : t('auto.schedules.never')}
                      </span>
                      {lastBadge !== null && (
                        <span className={`autotest-badge ${lastBadge.className}`}>{lastBadge.label}</span>
                      )}
                    </div>
                    <label className="autotest-scheduleSourceRow">
                      <span className="autotest-fieldLabel">{t('auto.schedules.caseSource')}</span>
                      <select
                        className="autotest-select autotest-scheduleSource"
                        aria-label={`${schedule.name} · ${t('auto.schedules.caseSource')}`}
                        value={sourceValue}
                        disabled={saving || scheduleBusyId !== null}
                        onChange={(event: TextControlChange) => {
                          const value = event.currentTarget.value;
                          if (value === 'preset:smoke') {
                            saveScheduleSource(schedule, { type: 'preset', preset: 'smoke' });
                            return;
                          }
                          if (value.startsWith('definition:')) {
                            saveScheduleSource(schedule, {
                              type: 'definition',
                              definition_id: value.slice('definition:'.length),
                            });
                          }
                        }}
                      >
                        <option value="preset:smoke">{t('auto.schedules.presetSmoke')}</option>
                        {caseDefs.map((definition) => (
                          <option
                            key={definition.definition_id}
                            value={`definition:${definition.definition_id}`}
                          >
                            {definition.name}
                          </option>
                        ))}
                        {!sourceExists && schedule.source.type === 'definition' && (
                          <option value={sourceValue}>
                            {schedule.source_name ?? schedule.source.definition_id} ·{' '}
                            {t('auto.schedules.missingSource')}
                          </option>
                        )}
                      </select>
                    </label>
                  </div>
                  <div className="autotest-scheduleActions">
                    <button
                      type="button"
                      className="autotest-btnSmall"
                      data-testid="autotest-schedule-edit"
                      onClick={() => openScheduleEditor(schedule)}
                      disabled={
                        saving || runningNow || scheduleDeletingId !== null || scheduleSaveId !== null
                      }
                    >
                      {t('auto.schedules.edit')}
                    </button>
                    {confirmingDelete ? (
                      <>
                        <button
                          type="button"
                          className="autotest-btnSmall autotest-btnDanger"
                          data-testid="autotest-schedule-delete-confirm"
                          onClick={() => deleteScheduleItem(schedule)}
                          disabled={deleting || scheduleSaveId !== null}
                        >
                          {t('auto.schedules.confirmDelete')}
                        </button>
                        <button
                          type="button"
                          className="autotest-btnSmall"
                          onClick={() => setScheduleDeleteId(null)}
                          disabled={deleting}
                        >
                          {t('auto.schedules.cancel')}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="autotest-btnSmall autotest-btnDanger"
                        data-testid="autotest-schedule-delete"
                        onClick={() => setScheduleDeleteId(schedule.schedule_id)}
                        disabled={
                          saving || runningNow || scheduleDeletingId !== null || scheduleSaveId !== null
                        }
                      >
                        {t('auto.schedules.delete')}
                      </button>
                    )}
                    <button
                      type="button"
                      role="switch"
                      aria-checked={schedule.enabled}
                      aria-label={`${schedule.name} · ${t(schedule.enabled ? 'auto.schedules.enabled' : 'auto.schedules.disabled')}`}
                      className={`autotest-switch ${schedule.enabled ? 'isOn' : ''}`}
                      disabled={saving || scheduleBusyId !== null || !sourceExists}
                      onClick={() => toggleSchedule(schedule)}
                    >
                      <span className="autotest-switchKnob" />
                    </button>
                    <button
                      type="button"
                      className="autotest-btnSmall"
                      onClick={() => runSchedule(schedule)}
                      disabled={
                        !schedule.enabled ||
                        runningNow ||
                        saving ||
                        scheduleBusyId !== null ||
                        readyTargets.length === 0 ||
                        !sourceExists
                      }
                    >
                      {runningNow ? t('auto.schedules.running') : `▶ ${t('auto.schedules.runNow')}`}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
        <p className="autotest-hint">{t('auto.schedules.footHint')}</p>
      </div>
    );
  };

  const renderCases = (): unknown => {
    return (
      <div className="autotest-page">
        <div className="autotest-pageHead">
          <div>
            <h2 className="autotest-h2">{t('auto.cases.title')}</h2>
            <p className="autotest-pageSub">{t('auto.cases.sub')}</p>
          </div>
          <select
            className="autotest-btnSmall"
            aria-label={t('auto.export.batch')}
            data-testid="autotest-export-cases-batch"
            value=""
            onChange={(event: { currentTarget: { value: string } }) => {
              const format = event.currentTarget.value;
              if (format !== '') {
                void exportCaseDefinitions(caseDefs, format as ExportFormat | 'share', true);
              }
            }}
          >
            <option value="">{t('auto.export.batch')}</option>
            <option value="html">{t('auto.export.html')}</option>
            <option value="csv">{t('auto.export.csv')}</option>
            <option value="excel">{t('auto.export.excel')}</option>
            <option value="json">{t('auto.export.json')}</option>
            <option value="share">{t('auto.export.share')}</option>
          </select>
        </div>
        <section className="autotest-panel autotest-caseLibraryPanel">
          <div className="autotest-panelHead">
            <div>
              <h3 className="autotest-h3">{t('auto.cases.library')}</h3>
              <p className="autotest-pageSub">{t('auto.cases.librarySub')}</p>
            </div>
            <div className="autotest-inlineActions">
              <span className="autotest-count">{caseDefsTotal}</span>
              <button
                type="button"
                className="autotest-btnSmall autotest-btnSmallPrimary"
                onClick={openNewCaseEditor}
                disabled={caseEditorLoading || phase !== 'ready'}
              >
                ＋ {t('auto.cases.new')}
              </button>
            </div>
          </div>
          {caseDefsError !== null && (
            <div className="autotest-banner autotest-bannerWarn" role="alert">
              <span>
                [{caseDefsError.code}] {errorSummary(t, caseDefsError)}
              </span>
              <button type="button" className="autotest-btnSmall" onClick={() => void loadCaseDefinitions()}>
                {t('auto.memory.refresh')}
              </button>
            </div>
          )}
          {caseEditor !== null && (
            <div
              className="autotest-caseEditor"
              data-mode={caseEditor.definitionId === null ? 'create' : 'edit'}
            >
              <div className="autotest-panelHead">
                <h4 className="autotest-h4">
                  {t(
                    caseEditor.definitionId === null ? 'auto.cases.formTitleNew' : 'auto.cases.formTitleEdit',
                  )}
                  {caseEditor.expectedRevision !== null
                    ? ` · ${t('auto.cases.revision', { n: caseEditor.expectedRevision })}`
                    : ''}
                </h4>
                <button
                  type="button"
                  className="autotest-btnSmall"
                  onClick={() => {
                    setCaseEditor(null);
                    setCaseEditorError(null);
                  }}
                  disabled={caseSaving}
                >
                  {t('auto.cases.cancel')}
                </button>
              </div>
              {caseEditorError !== null && (
                <div className="autotest-banner autotest-bannerWarn" role="alert">
                  <span>
                    [{caseEditorError.code}] {errorSummary(t, caseEditorError)}
                  </span>
                </div>
              )}
              <label className="autotest-fieldLabel" htmlFor="autotest-case-dsl">
                {t('auto.cases.dslLabel')}
              </label>
              <textarea
                id="autotest-case-dsl"
                className="autotest-textInput autotest-caseDslInput"
                rows={14}
                spellCheck={false}
                value={caseEditor.jsonText}
                onChange={(event: TextControlChange) => {
                  const value = event.currentTarget.value;
                  setCaseEditor((previous) =>
                    previous === null ? previous : { ...previous, jsonText: value },
                  );
                }}
              />
              <div className="autotest-inlineActions autotest-formActions">
                <button
                  type="button"
                  className="autotest-btn autotest-btnPrimary"
                  onClick={saveCaseEditor}
                  disabled={caseSaving || caseEditor.jsonText.trim().length === 0}
                >
                  {caseSaving ? t('auto.cases.saving') : t('auto.cases.save')}
                </button>
              </div>
            </div>
          )}
          {caseDefsLoading && caseDefs.length === 0 ? (
            <p className="autotest-empty autotest-smallEmpty">
              <span className="autotest-spinner" aria-hidden="true" /> {t('auto.cases.libraryLoading')}
            </p>
          ) : caseDefs.length === 0 ? (
            <p className="autotest-empty autotest-smallEmpty">{t('auto.cases.emptyLibrary')}</p>
          ) : (
            <div className="autotest-caseDefList">
              {caseDefs.map((definition) => (
                <article
                  key={definition.definition_id}
                  className="autotest-caseDefItem"
                  data-definition-id={definition.definition_id}
                >
                  <div className="autotest-caseDefMain">
                    <div className="autotest-caseDefTitleRow">
                      <span className="autotest-caseName">{definition.name}</span>
                      <span className="autotest-chip">
                        {t('auto.cases.stepCount', { n: definition.step_count })}
                      </span>
                      <span className="autotest-chip">
                        {t('auto.cases.revision', { n: definition.revision })}
                      </span>
                    </div>
                    <span className="autotest-caseMeta">
                      {t('auto.cases.target')}: {definition.target} ·{' '}
                      {t('auto.cases.updatedAt', { time: formatDateTime(definition.updated_at) })}
                    </span>
                    {definition.description && (
                      <span className="autotest-caseMeta">{definition.description}</span>
                    )}
                  </div>
                  <div className="autotest-inlineActions autotest-caseDefActions">
                    {exportMenu('cases', (format) => void exportCaseDefinitions([definition], format))}
                    <button
                      type="button"
                      className="autotest-btnSmall autotest-btnSmallPrimary"
                      aria-label={`${t('auto.cases.run')} ${definition.name}`}
                      onClick={() => {
                        const ids =
                          selectedReadyTargets.length > 0
                            ? selectedReadyTargets.map((target) => target.target_id)
                            : readyTargets.map((target) => target.target_id);
                        startRun(ids, {
                          definitionId: definition.definition_id,
                          sourceName: definition.name,
                        });
                      }}
                      disabled={
                        runBusy ||
                        readyTargets.length === 0 ||
                        caseEditorLoading ||
                        caseSaving ||
                        caseDeletingId !== null
                      }
                    >
                      ▶ {t('auto.cases.run')}
                    </button>
                    <button
                      type="button"
                      className="autotest-btnSmall"
                      onClick={() => editCaseDefinition(definition)}
                      disabled={caseEditorLoading || caseSaving || caseDeletingId !== null}
                    >
                      {t('auto.cases.edit')}
                    </button>
                    {caseDeleteId === definition.definition_id ? (
                      <>
                        <button
                          type="button"
                          className="autotest-btnSmall autotest-btnDanger"
                          onClick={() => deleteCaseDefinitionItem(definition)}
                          disabled={caseDeletingId !== null}
                        >
                          {t('auto.cases.confirmDelete')}
                        </button>
                        <button
                          type="button"
                          className="autotest-btnSmall"
                          onClick={() => setCaseDeleteId(null)}
                          disabled={caseDeletingId !== null}
                        >
                          {t('auto.cases.cancel')}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="autotest-btnSmall autotest-btnDanger"
                        onClick={() => setCaseDeleteId(definition.definition_id)}
                        disabled={caseEditorLoading || caseSaving || caseDeletingId !== null}
                      >
                        {t('auto.cases.delete')}
                      </button>
                    )}
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
        <div className="autotest-templateGrid">
          {[
            {
              id: 'smoke' as const,
              name: t('auto.cases.templateName'),
              desc: t('auto.cases.templateDesc'),
              tag: t('auto.cases.templateTag'),
              web: false,
            },
            ...BUILTIN_WEB_TEMPLATES.map((template) => ({
              id: template.id,
              name: t(`auto.cases.tpl.${template.id}.name`),
              desc: t(`auto.cases.tpl.${template.id}.desc`),
              tag: t(`auto.cases.tpl.${template.id}.tag`),
              web: true,
            })),
          ].map((template) => {
            // Web 模板只对就绪的 Web 目标开放运行；先把模板保存/更新到用例库，再进入真实任务队列。
            const webReady = readyTargets.filter((target) => target.kind === 'web');
            const runningThisTemplate = webTemplateBusy === template.id;
            const disabled = template.web
              ? webReady.length === 0 || runBusy || webTemplateBusy !== null
              : readyTargets.length === 0 || runBusy;
            return (
              <div key={template.id} className="autotest-templateCard autotest-panel">
                <div>
                  <div className="autotest-templateTitleRow">
                    <h3 className="autotest-h3">{template.name}</h3>
                    <span className="autotest-chip autotest-chipBlue">{template.tag}</span>
                  </div>
                  <p className="autotest-pageSub">{template.desc}</p>
                  {template.web && (
                    <p className="autotest-pageSub autotest-templateHint">
                      {t('auto.cases.webTemplatePlayground')}
                    </p>
                  )}
                </div>
                <div className="autotest-inlineActions">
                  {!template.web &&
                    exportMenu('cases', (format) => void exportCaseDefinitions([], format, true))}
                  {template.web ? (
                    <button
                      type="button"
                      className="autotest-btn autotest-btnPrimary"
                      onClick={() => runBuiltinWebTemplate(template.id as BuiltinWebTemplateId)}
                      disabled={disabled}
                    >
                      {runningThisTemplate
                        ? t('auto.cases.webTemplateRunning')
                        : `▶ ${t('auto.cases.runWebTemplate')}`}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="autotest-btn autotest-btnPrimary"
                      onClick={() => {
                        const ids =
                          selectedReadyTargets.length > 0
                            ? selectedReadyTargets.map((target) => target.target_id)
                            : readyTargets.map((target) => target.target_id);
                        startRun(ids);
                      }}
                      disabled={disabled}
                    >
                      ▶ {t('auto.cases.runTemplate')}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <div className="autotest-panelHead">
          <div>
            <h3 className="autotest-h3">{t('auto.cases.recent')}</h3>
            <p className="autotest-pageSub">{t('auto.cases.recentSub')}</p>
          </div>
          <span className="autotest-count">{visibleCases.length}</span>
        </div>
        {visibleCases.length === 0 ? (
          <div className="autotest-panel autotest-emptyPanel">
            <p className="autotest-emptyTitle">{t('auto.cases.empty')}</p>
          </div>
        ) : (
          <div className="autotest-caseList autotest-caseListWide">
            {visibleCases.map((item) => (
              <button
                key={item.case_id}
                type="button"
                className="autotest-caseItem"
                onClick={() => openEvidence(item.case_id)}
              >
                <span className={`autotest-caseDot autotest-caseDot-${item.status}`} aria-hidden="true" />
                <span className="autotest-caseMain">
                  <span className="autotest-caseName">{item.case_name_safe || item.case_id}</span>
                  <span className="autotest-caseMeta">
                    {formatDateTime(toEpochMs(item.started_at) ?? item.started_at)}
                    {durationOfCase(item) !== null ? ` · ${formatMs(durationOfCase(item))}` : ''}
                  </span>
                </span>
                <span className={`autotest-caseBadge autotest-caseBadge-${item.status}`}>
                  {t(caseStatusKey(item.status))}
                </span>
                <span className="autotest-muted autotest-small">{t('auto.cases.openReport')} →</span>
              </button>
            ))}
          </div>
        )}
      </div>
    );
  };

  const renderSettings = (): unknown => {
    const enabledSchedules = schedules.filter((schedule) => schedule.enabled).length;
    const selectedProviderOption = modelSettings?.providers.find((item) => item.id === modelProvider);
    return (
      <div className="autotest-page">
        <div className="autotest-pageHead">
          <div>
            <h2 className="autotest-h2">{t('auto.env.title')}</h2>
            <p className="autotest-pageSub">{t('auto.env.sub')}</p>
          </div>
          <button
            type="button"
            className="autotest-btnSmall"
            onClick={() => void connectNow()}
            disabled={phase === 'connecting'}
          >
            {phase === 'connecting' ? t('auto.connectingState') : t('auto.reconnect')}
          </button>
        </div>
        <div className="autotest-settingsGrid">
          <div className="autotest-settingsGroup autotest-groupReadonly">
            <h3 className="autotest-h3">{t('auto.env.readonlyGroup')}</h3>
            <p className="autotest-pageSub">{t('auto.env.readonlyHint')}</p>
          </div>
          <section className="autotest-panel autotest-settingsCard autotest-envReadonly">
            <h3 className="autotest-h3">{t('auto.env.connection')}</h3>
            <div className="autotest-envStatusRow">
              <span
                className={`autotest-badge ${phase === 'ready' ? 'autotest-status-ready' : 'autotest-status-offline'}`}
              >
                <span className="autotest-statusDot" aria-hidden="true" />
                {phase === 'ready'
                  ? t('auto.ready')
                  : phase === 'connecting'
                    ? t('auto.connectingState')
                    : t('auto.connectionError')}
              </span>
              <span className="autotest-muted">
                {t('auto.env.runtime')}: {connConfig ? t('auto.env.local') : '—'}
              </span>
            </div>
            <dl className="autotest-infoList">
              <div>
                <dt>{t('auto.env.runtime')}</dt>
                <dd>{connConfig ? t('auto.env.local') : '—'}</dd>
              </div>
              <div>
                <dt>{t('auto.env.cluster')}</dt>
                <dd>{t('auto.env.clusterValue')}</dd>
              </div>
              <div>
                <dt>{t('auto.schedules.title')}</dt>
                <dd>{enabledSchedules}</dd>
              </div>
              <div>
                <dt>{t('auto.env.serverTime')}</dt>
                <dd>{connectInfo ? formatTime(connectInfo.server_time_ms) : '—'}</dd>
              </div>
            </dl>
          </section>
          <div className="autotest-settingsGroup autotest-groupEditable">
            <h3 className="autotest-h3">{t('auto.env.editableGroup')}</h3>
            <p className="autotest-pageSub">{t('auto.env.editableHint')}</p>
          </div>
          <section className="autotest-panel autotest-settingsCard autotest-envEditable">
            <h3 className="autotest-h3">{t('auto.env.concurrency')}</h3>
            <p className="autotest-pageSub">{t('auto.env.concurrencyHint')}</p>
            <div className="autotest-segmentControl" role="group" aria-label={t('auto.env.concurrency')}>
              {[1, 2, 4, 8].map((value) => (
                <button
                  key={value}
                  type="button"
                  className={`autotest-segment ${concurrency === value ? 'isActive' : ''}`}
                  aria-pressed={concurrency === value}
                  onClick={() => changeConcurrency(value)}
                  disabled={configBusy}
                >
                  {value}
                </button>
              ))}
            </div>
            {taskConfig !== null && (
              <p className="autotest-muted">
                {t('auto.env.queueState', {
                  running: taskConfig.running_items,
                  queued: taskConfig.queued_items,
                })}
              </p>
            )}
            <p className="autotest-muted">
              {t('auto.env.cluster')}: {t('auto.env.clusterValue')}
            </p>
          </section>
          <section className="autotest-panel autotest-settingsCard autotest-envEditable">
            <h3 className="autotest-h3">{t('auto.density.label')}</h3>
            <p className="autotest-pageSub">
              {t('auto.density.label')} · {t(`auto.density.${interfaceDensity}`)}
            </p>
            <div
              className="autotest-segmentControl"
              role="group"
              aria-label={t('auto.density.label')}
              data-testid="autotest-density-settings"
            >
              {(['compact', 'standard', 'relaxed'] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  className={`autotest-segment ${interfaceDensity === value ? 'isActive' : ''}`}
                  aria-pressed={interfaceDensity === value}
                  onClick={() => setInterfaceDensity(value)}
                >
                  {t(`auto.density.${value}`)}
                </button>
              ))}
            </div>
          </section>
          <section
            className="autotest-panel autotest-settingsCard autotest-envEditable"
            data-testid="autotest-humanize-settings"
          >
            <div className="autotest-panelHead">
              <div>
                <h3 className="autotest-h3">{t('auto.env.humanize')}</h3>
                <p className="autotest-pageSub">{t('auto.env.humanizeHint')}</p>
              </div>
              <span
                className={`autotest-chip ${humanizeSettings?.humanize ? 'autotest-chipBlue' : ''}`}
                data-testid="autotest-humanize-state"
              >
                {humanizeSettings === null
                  ? '—'
                  : t(humanizeSettings.humanize ? 'auto.env.on' : 'auto.env.off')}
              </span>
            </div>
            {humanizeError !== null && (
              <div className="autotest-banner autotest-bannerWarn" role="alert">
                <span>
                  [{humanizeError.code}] {errorSummary(t, humanizeError)}
                </span>
                <button
                  type="button"
                  className="autotest-btnSmall"
                  onClick={() => void loadHumanizeSettings()}
                  disabled={humanizeLoading}
                >
                  {t('auto.retry')}
                </button>
              </div>
            )}
            {humanizeLoading && humanizeSettings === null ? (
              <p className="autotest-empty autotest-smallEmpty">
                <span className="autotest-spinner" aria-hidden="true" /> {t('auto.env.humanizeLoading')}
              </p>
            ) : humanizeSettings === null ? (
              <p className="autotest-warnText">{t('auto.env.humanizeLoadFailed')}</p>
            ) : (
              <>
                <label className="autotest-checkRow">
                  <input
                    type="checkbox"
                    data-testid="autotest-humanize-toggle"
                    checked={humanizeForm}
                    disabled={humanizeSaving}
                    onChange={(event: CheckboxChange) => setHumanizeForm(event.currentTarget.checked)}
                  />
                  <span>{t('auto.env.humanizeEnable')}</span>
                </label>
                <p className="autotest-hint">{t('auto.env.humanizeDetail')}</p>
                <div className="autotest-inlineActions">
                  <button
                    type="button"
                    className="autotest-btn autotest-btnPrimary"
                    data-testid="autotest-humanize-save"
                    onClick={saveHumanizeSettings}
                    disabled={humanizeSaving}
                  >
                    {humanizeSaving ? t('auto.env.humanizeSaving') : t('auto.env.humanizeSave')}
                  </button>
                </div>
              </>
            )}
          </section>
          <section className="autotest-panel autotest-settingsCard autotest-envReadonly">
            <h3 className="autotest-h3">{t('auto.env.preview')}</h3>
            <dl className="autotest-infoList">
              <div>
                <dt>{t('auto.env.previewFps')}</dt>
                <dd>{connConfig ? `${connConfig.thumbnail_fps} fps` : '—'}</dd>
              </div>
              <div>
                <dt>{t('auto.env.previewFull')}</dt>
                <dd>
                  {connConfig ? t(connConfig.full_preview_on_demand ? 'auto.env.on' : 'auto.env.off') : '—'}
                </dd>
              </div>
              <div>
                <dt>{t('auto.env.previewTTL')}</dt>
                <dd>{connConfig ? formatMs(connConfig.preview_ttl_ms) : '—'}</dd>
              </div>
              <div>
                <dt>{t('auto.env.idleTimeout')}</dt>
                <dd>{connConfig ? formatMs(connConfig.idle_timeout_ms) : '—'}</dd>
              </div>
              <div>
                <dt>{t('auto.env.sharedWrites')}</dt>
                <dd>
                  {connConfig
                    ? t(connConfig.allow_shared_writes ? 'auto.env.allowed' : 'auto.env.denied')
                    : '—'}
                </dd>
              </div>
            </dl>
          </section>
          <section
            className="autotest-panel autotest-settingsCard autotest-safetyCard autotest-envEditable"
            data-testid="autotest-safety-policy"
          >
            <div className="autotest-panelHead">
              <div>
                <h3 className="autotest-h3">{t('auto.safety.title')}</h3>
                <p className="autotest-pageSub">{t('auto.safety.sub')}</p>
              </div>
              <span className={`autotest-chip ${safetyPolicy?.customized ? 'autotest-chipBlue' : ''}`}>
                {t(safetyPolicy?.customized ? 'auto.safety.customized' : 'auto.safety.default')}
              </span>
            </div>
            {safetyError !== null && (
              <div className="autotest-banner autotest-bannerWarn" role="alert">
                <span>
                  [{safetyError.code}] {errorSummary(t, safetyError)}
                </span>
                <button
                  type="button"
                  className="autotest-btnSmall"
                  onClick={() => void loadSafetyPolicy()}
                  disabled={safetyLoading}
                >
                  {t('auto.retry')}
                </button>
              </div>
            )}
            {safetyLoading && safetyPolicy === null ? (
              <p className="autotest-empty autotest-smallEmpty">
                <span className="autotest-spinner" aria-hidden="true" /> {t('auto.safety.loading')}
              </p>
            ) : safetyPolicy === null ? (
              <p className="autotest-warnText">{t('auto.safety.loadFailed')}</p>
            ) : (
              <>
                <label className="autotest-checkRow">
                  <input
                    type="checkbox"
                    data-testid="autotest-safety-system-keys"
                    checked={safetyAllowSystemKeys}
                    disabled={safetySaving}
                    onChange={(event: CheckboxChange) =>
                      setSafetyAllowSystemKeys(event.currentTarget.checked)
                    }
                  />
                  <span>{t('auto.safety.systemKeys')}</span>
                </label>
                <p className="autotest-hint">{t('auto.safety.systemKeysHint')}</p>
                <div className="autotest-policyTerminals">
                  {SAFETY_TERMINALS.map((terminal) => (
                    <section className="autotest-policyTerminal" data-terminal={terminal} key={terminal}>
                      <h4 className="autotest-h4">{t(`auto.safety.terminal.${terminal}`)}</h4>
                      <p className="autotest-hint">{t(`auto.safety.terminal.${terminal}Hint`)}</p>
                      <div className="autotest-policyLists">
                        {(['whitelist', 'blacklist'] as const).map((kind) => (
                          <div className={`autotest-policyList autotest-policyList-${kind}`} key={kind}>
                            <div className="autotest-policyListHead">
                              <span className="autotest-fieldLabel">{t(`auto.safety.${kind}`)}</span>
                              <span className="autotest-count">{safetyTerminals[terminal][kind].length}</span>
                            </div>
                            <div className="autotest-policyChips">
                              {safetyTerminals[terminal][kind].length === 0 ? (
                                <span className="autotest-muted autotest-small">
                                  {t('auto.safety.empty')}
                                </span>
                              ) : (
                                safetyTerminals[terminal][kind].map((value) => (
                                  <span
                                    className="autotest-policyChip"
                                    key={`${terminal}-${kind}-${value}`}
                                    data-policy-kind={kind}
                                    data-policy-value={value}
                                  >
                                    <span>{value}</span>
                                    <button
                                      type="button"
                                      aria-label={t('auto.safety.remove', { value })}
                                      onClick={() => removeSafetyEntry(terminal, kind, value)}
                                      disabled={safetySaving}
                                    >
                                      ×
                                    </button>
                                  </span>
                                ))
                              )}
                            </div>
                            <div className="autotest-policyAdd">
                              <input
                                id={`autotest-safety-${terminal}-${kind}`}
                                className="autotest-input"
                                type="text"
                                value={safetyInputs[terminal][kind]}
                                placeholder={t('auto.safety.addPlaceholder')}
                                disabled={safetySaving}
                                onChange={(event: TextControlChange) => {
                                  const value = event.currentTarget.value;
                                  setSafetyInputs((previous) => ({
                                    ...previous,
                                    [terminal]: { ...previous[terminal], [kind]: value },
                                  }));
                                }}
                                onKeyDown={(event: { key: string; preventDefault: () => void }) => {
                                  if (event.key === 'Enter') {
                                    event.preventDefault();
                                    addSafetyEntries(terminal, kind);
                                  }
                                }}
                              />
                              <button
                                type="button"
                                className="autotest-btnSmall"
                                data-testid={`autotest-safety-add-${terminal}-${kind}`}
                                disabled={safetySaving || safetyInputs[terminal][kind].trim().length === 0}
                                onClick={() => addSafetyEntries(terminal, kind)}
                              >
                                {t('auto.safety.add')}
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    </section>
                  ))}
                </div>
                <p className="autotest-hint">{t('auto.safety.blacklistWins')}</p>
                <div className="autotest-inlineActions">
                  <button
                    type="button"
                    className="autotest-btn autotest-btnPrimary"
                    data-testid="autotest-safety-save"
                    onClick={saveSafetyPolicy}
                    disabled={safetySaving || safetyPolicy === null}
                  >
                    {safetySaving ? t('auto.safety.saving') : t('auto.safety.save')}
                  </button>
                  <button
                    type="button"
                    className="autotest-btnSmall"
                    data-testid="autotest-safety-reset"
                    onClick={resetSafetyPolicy}
                    disabled={safetySaving || safetyPolicy === null || !safetyPolicy.customized}
                  >
                    {t('auto.safety.reset')}
                  </button>
                </div>
              </>
            )}
          </section>
          <section className="autotest-panel autotest-settingsCard autotest-modelCard autotest-envEditable">
            <h3 className="autotest-h3">{t('auto.env.localModel')}</h3>
            <p className="autotest-pageSub">{t('auto.env.localModelHint')}</p>
            {modelError !== null && (
              <div className="autotest-banner autotest-bannerWarn" role="alert">
                <span>
                  [{modelError.code}] {errorSummary(t, modelError)}
                </span>
                <button
                  type="button"
                  className="autotest-btnSmall"
                  onClick={() => void loadModelSettings()}
                  disabled={modelLoading}
                >
                  {t('auto.retry')}
                </button>
              </div>
            )}
            {modelLoading && modelSettings === null ? (
              <p className="autotest-empty autotest-smallEmpty">
                <span className="autotest-spinner" aria-hidden="true" /> {t('auto.env.modelLoading')}
              </p>
            ) : modelSettings === null ? (
              <p className="autotest-warnText">{t('auto.env.modelUnavailable')}</p>
            ) : !modelSettings.available ? (
              <p className="autotest-warnText">{t('auto.env.modelUnavailable')}</p>
            ) : (
              <div className="autotest-modelForm">
                <span className={`autotest-chip ${modelSettings.stored ? 'autotest-chipBlue' : ''}`}>
                  {modelSettings.stored ? t('auto.env.modelStored') : t('auto.env.modelAuto')}
                </span>
                <label className="autotest-fieldLabel" htmlFor="autotest-model-provider">
                  {t('auto.env.modelProvider')}
                </label>
                <select
                  id="autotest-model-provider"
                  className="autotest-select"
                  value={modelProvider}
                  disabled={modelSaving}
                  onChange={(event: TextControlChange) => {
                    const provider = event.currentTarget.value;
                    setModelProvider(provider);
                    const option = modelSettings.providers.find((item) => item.id === provider);
                    setModelId(option?.models[0]?.id ?? '');
                  }}
                >
                  {modelSettings.providers.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name} · {item.id}
                      {item.endpoint_label !== null ? ` · ${item.endpoint_label}` : ''}
                    </option>
                  ))}
                </select>
                <label className="autotest-fieldLabel" htmlFor="autotest-model-text">
                  {t('auto.env.textModel')}
                </label>
                <select
                  id="autotest-model-text"
                  className="autotest-select"
                  value={modelId}
                  disabled={modelSaving || selectedProviderOption === undefined}
                  onChange={(event: TextControlChange) => setModelId(event.currentTarget.value)}
                >
                  {(selectedProviderOption?.models ?? []).map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name} · {item.id}
                    </option>
                  ))}
                </select>
                <p className="autotest-hint">{t('auto.env.modelVisionNote')}</p>
                <div className="autotest-inlineActions">
                  <button
                    type="button"
                    className="autotest-btn autotest-btnPrimary"
                    onClick={saveLocalModelSettings}
                    disabled={modelSaving || modelProvider.length === 0 || modelId.length === 0}
                  >
                    {modelSaving ? t('auto.env.modelSaving') : t('auto.env.saveModel')}
                  </button>
                </div>
              </div>
            )}
          </section>
          <section
            className="autotest-panel autotest-settingsCard autotest-envEditable"
            data-testid="autotest-endpoint-settings"
          >
            <h3 className="autotest-h3">{t('auto.env.endpoints')}</h3>
            <p className="autotest-pageSub">{t('auto.env.endpointsHint')}</p>
            {endpointError !== null && (
              <div className="autotest-banner autotest-bannerWarn" role="alert">
                <span>
                  [{endpointError.code}] {errorSummary(t, endpointError)}
                </span>
                <button
                  type="button"
                  className="autotest-btnSmall"
                  onClick={() => void loadEndpointSettings()}
                  disabled={endpointLoading}
                >
                  {t('auto.retry')}
                </button>
              </div>
            )}
            {endpointLoading && endpointSettings === null ? (
              <p className="autotest-empty autotest-smallEmpty">
                <span className="autotest-spinner" aria-hidden="true" /> {t('auto.env.endpointLoading')}
              </p>
            ) : endpointSettings === null ? (
              <div className="autotest-inlineActions">
                <button
                  type="button"
                  className="autotest-btnSmall"
                  onClick={() => void loadEndpointSettings()}
                  disabled={endpointLoading}
                >
                  {t('auto.retry')}
                </button>
              </div>
            ) : (
              <div className="autotest-modelForm">
                <label className="autotest-fieldLabel" htmlFor="autotest-uiautodev-endpoint">
                  {t('auto.env.uiautodevEndpoint')}
                </label>
                <input
                  id="autotest-uiautodev-endpoint"
                  className="autotest-textInput"
                  type="url"
                  value={endpointForm.uiautodev_endpoint}
                  disabled={endpointSaving}
                  onChange={(event: TextControlChange) => {
                    const value = event.currentTarget.value;
                    setEndpointForm((current) => ({ ...current, uiautodev_endpoint: value }));
                  }}
                />
                <label className="autotest-fieldLabel" htmlFor="autotest-appium-url">
                  {t('auto.env.appiumUrl')}
                </label>
                <input
                  id="autotest-appium-url"
                  className="autotest-textInput"
                  type="url"
                  value={endpointForm.appium_url}
                  disabled={endpointSaving}
                  onChange={(event: TextControlChange) => {
                    const value = event.currentTarget.value;
                    setEndpointForm((current) => ({ ...current, appium_url: value }));
                  }}
                />
                <label className="autotest-fieldLabel" htmlFor="autotest-wda-url">
                  {t('auto.env.wdaUrl')}
                </label>
                <input
                  id="autotest-wda-url"
                  className="autotest-textInput"
                  type="url"
                  value={endpointForm.wda_url}
                  disabled={endpointSaving}
                  onChange={(event: TextControlChange) => {
                    const value = event.currentTarget.value;
                    setEndpointForm((current) => ({ ...current, wda_url: value }));
                  }}
                />
                <div className="autotest-inlineActions">
                  <button
                    type="button"
                    className="autotest-btn autotest-btnPrimary"
                    data-testid="autotest-endpoint-save"
                    onClick={saveEndpointSettings}
                    disabled={
                      endpointSaving ||
                      endpointForm.uiautodev_endpoint.trim() === '' ||
                      endpointForm.appium_url.trim() === '' ||
                      endpointForm.wda_url.trim() === ''
                    }
                  >
                    {endpointSaving ? t('auto.env.endpointSaving') : t('auto.env.endpointSave')}
                  </button>
                </div>
              </div>
            )}
          </section>
          <section className="autotest-panel autotest-settingsCard autotest-settingsAbout autotest-envReadonly">
            <h3 className="autotest-h3">{t('auto.env.about')}</h3>
            <p className="autotest-pageSub">{t('auto.env.aboutText')}</p>
            <div className="autotest-envChips">
              <span className="autotest-envChip">{t('auto.envLocal')}</span>
              <span className="autotest-envChip">{t('auto.envConcurrency', { n: concurrency })}</span>
              <span className="autotest-envChip">{t('auto.envCluster')}</span>
            </div>
          </section>
        </div>
      </div>
    );
  };

  const renderDocs = (): unknown => (
    <div className="autotest-page" data-testid="autotest-docs">
      <div className="autotest-pageHead">
        <div>
          <h2 className="autotest-h2">{t('auto.docs.title')}</h2>
          <p className="autotest-pageSub">{t('auto.docs.sub')}</p>
        </div>
      </div>
      <div className="autotest-settingsGrid">
        <section className="autotest-panel autotest-settingsCard">
          <h3 className="autotest-h3">{t('auto.docs.introTitle')}</h3>
          <p className="autotest-pageSub">{t('auto.docs.intro')}</p>
          <h4 className="autotest-h4">{t('auto.docs.capabilitiesTitle')}</h4>
          <ul className="autotest-hint">
            <li>{t('auto.docs.cap1')}</li>
            <li>{t('auto.docs.cap2')}</li>
            <li>{t('auto.docs.cap3')}</li>
            <li>{t('auto.docs.cap4')}</li>
          </ul>
          <h4 className="autotest-h4">{t('auto.docs.workflowTitle')}</h4>
          <p className="autotest-mono">{t('auto.docs.workflow')}</p>
        </section>
        <section className="autotest-panel autotest-settingsCard">
          <h3 className="autotest-h3">{t('auto.docs.apiTitle')}</h3>
          <p className="autotest-pageSub">{t('auto.docs.apiSub')}</p>
          <p className="autotest-hint">{t('auto.docs.apiAuth')}</p>
          <p className="autotest-hint">{t('auto.docs.apiDevice')}</p>
          <p className="autotest-hint">{t('auto.docs.apiData')}</p>
          <h4 className="autotest-h4">{t('auto.docs.mcpTitle')}</h4>
          <p className="autotest-pageSub">{t('auto.docs.mcpSub')}</p>
          <p className="autotest-hint">{t('auto.docs.mcpTools')}</p>
          <p className="autotest-hint">{t('auto.docs.mcpSkill')}</p>
        </section>
        <section className="autotest-panel autotest-settingsCard autotest-safetyCard">
          <h3 className="autotest-h3">{t('auto.docs.safetyTitle')}</h3>
          <p className="autotest-pageSub">{t('auto.docs.safety')}</p>
        </section>
      </div>
    </div>
  );

  const renderMirror = (): unknown => {
    if (mirrorTarget === null) return null;
    const name = deviceDisplayName(mirrorTarget);
    const view = mirrorView;
    const live = view?.live;
    const tier = live?.tier ?? (view?.valid ? 'static' : null);
    return (
      <div
        className="autotest-modalBackdrop"
        role="dialog"
        aria-modal="true"
        aria-label={t('auto.detail.mirrorTitle')}
      >
        <div className="autotest-mirrorBox">
          <div className="autotest-mirrorHead">
            <div>
              <h2 className="autotest-h2 autotest-mirrorTitle">
                {name} · {t('auto.detail.mirrorTitle')}
              </h2>
              <p className="autotest-pageSub">{t('auto.detail.mirrorHint')}</p>
            </div>
            <div className="autotest-inlineActions">
              {viewerControls}
              <button
                type="button"
                className="autotest-btnSmall"
                onClick={closeMirror}
                aria-label={t('auto.detail.closeMirror')}
              >
                ✕ {t('auto.detail.closeMirror')}
              </button>
            </div>
          </div>
          <div className="autotest-viewport autotest-mirrorViewport" aria-label={t('a11y.preview')}>
            {view ? (
              <div className="autotest-stage" style={{ transform: `scale(${zoom}) rotate(${rotation}deg)` }}>
                <img
                  key={view.subscription_id ?? view.image.uri ?? 'mirror'}
                  className="autotest-stageImg autotest-mirrorImg"
                  src={previewImageSrc(view)}
                  alt={`${t('a11y.preview')} ${name}`}
                  draggable={false}
                  decoding="async"
                  onError={(event: PreviewImageError) => retryLiveImage(event, view)}
                />
              </div>
            ) : (
              <div className="autotest-stageEmpty">
                <span className="autotest-spinner" aria-hidden="true" />
                <p>{t('auto.detail.waiting')}</p>
              </div>
            )}
          </div>
          <div className="autotest-mirrorFoot">
            <span className={`autotest-tier autotest-tier-${tier ?? 'pending'}`}>
              {t('auto.detail.tier')} · {tier !== null ? t(`preview.tier.${tier}`) : t('auto.detail.waiting')}
            </span>
            <span className="autotest-hint">{t('auto.detail.mirrorReadonly')}</span>
          </div>
        </div>
      </div>
    );
  };

  const renderRemoteConnect = (): unknown => {
    if (!remoteOpen) return null;
    return (
      <div
        className="autotest-modalBackdrop"
        role="dialog"
        aria-modal="true"
        aria-label={t('auto.devices.remoteConnectTitle')}
      >
        <div className="autotest-mirrorBox autotest-remoteBox">
          <div className="autotest-mirrorHead">
            <div>
              <h2 className="autotest-h2 autotest-mirrorTitle">{t('auto.devices.remoteConnectTitle')}</h2>
              <p className="autotest-pageSub">{t('auto.devices.remoteConnectHint')}</p>
            </div>
            <button
              type="button"
              className="autotest-btnSmall"
              onClick={() => setRemoteOpen(false)}
              disabled={remoteBusy}
            >
              ✕ {t('auto.devices.remoteClose')}
            </button>
          </div>
          {remoteError !== null && (
            <div className="autotest-banner autotest-bannerWarn" role="alert">
              <span>
                [{remoteError.code}] {errorSummary(t, remoteError)}
              </span>
            </div>
          )}
          {remoteResult !== null && (
            <div
              className={`autotest-banner ${remoteResult.connected ? 'autotest-remoteSuccess' : 'autotest-bannerWarn'}`}
              role={remoteResult.connected ? 'status' : 'alert'}
            >
              <span>
                {remoteResult.connected
                  ? t('auto.devices.remoteConnected', { endpoint: remoteResult.endpoint })
                  : t('auto.devices.remoteFailed', { message: remoteResult.message })}
              </span>
              {remoteResult.connected && remoteResult.message && (
                <span className="autotest-muted autotest-small">{remoteResult.message}</span>
              )}
            </div>
          )}
          <label className="autotest-fieldLabel" htmlFor="autotest-remote-endpoint">
            {t('auto.devices.remoteEndpoint')}
          </label>
          <input
            id="autotest-remote-endpoint"
            className="autotest-input"
            value={remoteEndpoint}
            placeholder="192.168.1.20:5555"
            disabled={remoteBusy}
            onChange={(event: TextControlChange) => setRemoteEndpoint(event.currentTarget.value)}
            onKeyDown={(event: { key: string; preventDefault: () => void }) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                submitRemoteConnect();
              }
            }}
          />
          <div className="autotest-inlineActions">
            <button
              type="button"
              className="autotest-btn autotest-btnPrimary"
              onClick={submitRemoteConnect}
              disabled={remoteBusy || remoteEndpoint.trim().length === 0}
            >
              {remoteBusy ? t('auto.devices.remoteConnecting') : t('auto.devices.remoteConnectAction')}
            </button>
            <button
              type="button"
              className="autotest-btnSmall"
              onClick={() => setRemoteOpen(false)}
              disabled={remoteBusy}
            >
              {t('auto.devices.remoteClose')}
            </button>
          </div>
        </div>
      </div>
    );
  };

  const navGroups: Array<{
    id: 'main' | 'resources';
    items: Array<{ key: NavKey; labelKey: string; count?: number | undefined }>;
  }> = [
    {
      id: 'main',
      items: [
        { key: 'devices', labelKey: 'auto.nav.devices', count: targets.length || undefined },
        { key: 'tasks', labelKey: 'auto.nav.tasks', count: activeEntries.length || undefined },
        { key: 'reports', labelKey: 'auto.nav.reports' },
        {
          key: 'schedules',
          labelKey: 'auto.nav.schedules',
          count: schedules.filter((schedule) => schedule.enabled).length || undefined,
        },
      ],
    },
    {
      id: 'resources',
      items: [
        { key: 'cases', labelKey: 'auto.nav.cases', count: caseDefsTotal || cases.length || undefined },
        { key: 'memories', labelKey: 'auto.nav.memories', count: memoryData?.total || undefined },
        { key: 'settings', labelKey: 'auto.nav.settings' },
      ],
    },
  ];

  const kpiCards = [
    {
      key: 'online',
      label: t('auto.kpi.online'),
      value: String(readyTargets.length),
      hint: t('auto.kpi.onlineHint', { total: targets.length }),
      tone: 'blue',
    },
    {
      key: 'running',
      label: t('auto.kpi.running'),
      value: String(runningTaskCount),
      hint: t('auto.kpi.runningHint', { queued: queuedTaskCount }),
      tone: 'violet',
    },
    {
      key: 'passRate',
      label: t('auto.kpi.passRate'),
      value:
        aggregate.todayRate === null ? t('auto.kpi.noData') : `${Math.round(aggregate.todayRate * 100)}%`,
      hint: t('auto.kpi.passRateHint', { total: aggregate.todayCount }),
      tone: 'green',
    },
    {
      key: 'avgDuration',
      label: t('auto.kpi.avgDuration'),
      value: aggregate.todayAvgMs === null ? t('auto.kpi.noData') : formatMs(aggregate.todayAvgMs),
      hint: t('auto.kpi.avgHint'),
      tone: 'amber',
    },
  ];

  const focusMode = (nav === 'devices' && detailTargetId !== null) || (nav === 'reports' && evidenceOpen);
  const pageContent =
    nav === 'about'
      ? renderDocs()
      : nav === 'settings'
        ? renderSettings()
        : nav === 'tasks'
          ? renderTasks()
          : nav === 'reports'
            ? evidenceOpen
              ? renderEvidenceDetail()
              : renderReports()
            : nav === 'schedules'
              ? renderSchedules()
              : nav === 'cases'
                ? renderCases()
                : nav === 'memories'
                  ? renderMemories()
                  : detailTargetId !== null
                    ? renderDetail()
                    : renderOverview();

  return (
    <div
      className={`autotest-root ${focusMode ? 'isFocus' : ''}`}
      data-density={interfaceDensity}
      data-testid="autotest-root"
    >
      <style>{AUTOTEST_CSS}</style>
      <header className="autotest-topbar">
        <button
          type="button"
          className="autotest-brand"
          onClick={() => setNav('about')}
          aria-label={t('auto.nav.about')}
          title={t('auto.nav.about')}
          data-testid="autotest-brand-docs"
        >
          <span className="autotest-brandMark" aria-hidden="true">
            <AutomationIcon size={22} />
          </span>
          <div>
            <h1 className="autotest-title">{t('panel.title')}</h1>
            <p className="autotest-subtitle">{t('panel.subtitle')}</p>
          </div>
        </button>
        <div className="autotest-envChips" aria-label={t('auto.env.title')}>
          <span className="autotest-envChip">
            <span className="autotest-envDot" aria-hidden="true" />
            {t('auto.envLocal')}
          </span>
          <span className="autotest-envChip">{t('auto.envConcurrency', { n: concurrency })}</span>
          <span className="autotest-envChip">{t('auto.envCluster')}</span>
        </div>
        <div className="autotest-topActions">
          <label className="autotest-search">
            <span className="autotest-searchIcon" aria-hidden="true">
              ⌕
            </span>
            <input
              type="search"
              value={search}
              onChange={(event: TextControlChange) => setSearch(event.currentTarget.value)}
              placeholder={t('auto.searchPlaceholder')}
              aria-label={t('auto.searchPlaceholder')}
            />
          </label>
          <button
            type="button"
            className="autotest-btn autotest-btnPrimary autotest-connectBtn"
            onClick={handleConnectDevices}
            disabled={phase !== 'ready' || refreshing}
          >
            <span aria-hidden="true">＋</span> {refreshing ? t('auto.connecting') : t('auto.connect')}
          </button>
          <button
            type="button"
            className="autotest-btnSmall autotest-densityBtn"
            onClick={() =>
              setInterfaceDensity((current) =>
                current === 'compact' ? 'standard' : current === 'standard' ? 'relaxed' : 'compact',
              )
            }
            aria-label={`${t('auto.density.label')}: ${t(`auto.density.${interfaceDensity}`)}`}
            title={`${t('auto.density.label')}: ${t(`auto.density.${interfaceDensity}`)}`}
            data-testid="autotest-density-cycle"
          >
            {t('auto.density.label')} · {t(`auto.density.${interfaceDensity}`)}
          </button>
          <select
            className="autotest-btnSmall autotest-densityBtn"
            aria-label={t('auto.language.label')}
            title={t('auto.language.label')}
            data-testid="autotest-language-select"
            value={languagePreference}
            onChange={(event: { currentTarget: { value: string } }) => {
              const value = event.currentTarget.value;
              if (value === 'dsh' || value === 'system' || value === 'zh' || value === 'en') {
                setLanguagePreference(value);
              }
            }}
          >
            <option value="dsh">{t('auto.language.dsh')}</option>
            <option value="system">{t('auto.language.system')}</option>
            <option value="zh">{t('auto.language.zh')}</option>
            <option value="en">{t('auto.language.en')}</option>
          </select>
          <button
            type="button"
            className="autotest-iconBtn autotest-settingsBtn"
            onClick={() => goNav('settings')}
            aria-label={t('auto.settings')}
            title={t('auto.settings')}
          >
            <NavGlyph name="settings" />
          </button>
        </div>
      </header>
      {connError !== null && (
        <div className="autotest-banner autotest-bannerError" role="alert">
          <span>
            <strong>{connError.code}</strong> · {errorSummary(t, connError)}
          </span>
          <button
            type="button"
            className="autotest-btnSmall"
            onClick={() => void connectNow()}
            disabled={phase === 'connecting'}
          >
            {t('auto.retry')}
          </button>
        </div>
      )}
      {!focusMode && (
        <section className="autotest-kpis" aria-label={t('auto.title')}>
          {kpiCards.map((card) => (
            <article key={card.key} className={`autotest-kpi autotest-kpi-${card.tone}`}>
              <div className="autotest-kpiTop">
                <span className="autotest-kpiLabel">{card.label}</span>
                <span className="autotest-kpiPulse" aria-hidden="true" />
              </div>
              <div className="autotest-kpiValue">{card.value}</div>
              <div className="autotest-kpiHint">{card.hint}</div>
            </article>
          ))}
        </section>
      )}
      <div className={`autotest-body ${focusMode ? 'isFocus' : ''}`}>
        <aside className="autotest-sideNav" aria-label={t('auto.nav.aria')}>
          {navGroups.map((group) => (
            <div key={group.id} className="autotest-navGroup">
              <div className="autotest-navGroupTitle">{t(`auto.nav.${group.id}`)}</div>
              {group.items.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className={`autotest-navItem ${nav === item.key ? 'isActive' : ''}`}
                  aria-current={nav === item.key ? 'page' : undefined}
                  title={t(item.labelKey)}
                  onClick={() => goNav(item.key)}
                >
                  <NavGlyph name={item.key} />
                  <span className="autotest-navLabel">{t(item.labelKey)}</span>
                  {item.count !== undefined && <span className="autotest-navCount">{item.count}</span>}
                </button>
              ))}
            </div>
          ))}
          <div className="autotest-navFoot">
            <span className={`autotest-liveDot ${phase === 'ready' ? 'isOn' : ''}`} aria-hidden="true" />
            {phase === 'ready'
              ? t('auto.ready')
              : phase === 'connecting'
                ? t('auto.connectingState')
                : t('auto.connectionError')}
          </div>
        </aside>
        <main className="autotest-main">{pageContent}</main>
        {(!focusMode || logsOpen) && (
          <aside className={`autotest-right ${focusMode ? 'isDrawer' : ''}`}>
            {!focusMode && (
              <section className="autotest-panel autotest-rightPanel">
                <div className="autotest-panelHead">
                  <h3 className="autotest-h3">{t('auto.right.selected')}</h3>
                  <span className="autotest-count">{selectedTargets.length}</span>
                </div>
                <p className="autotest-pageSub">
                  {t('auto.right.selectedSub', { n: selectedReadyTargets.length })}
                </p>
                {selectedTargets.length === 0 ? (
                  <p className="autotest-empty autotest-smallEmpty">{t('auto.right.empty')}</p>
                ) : (
                  <ul className="autotest-selectedList">
                    {selectedTargets.map((target) => {
                      const status = statusOfTarget(target);
                      const active = activeTaskByTarget.get(target.target_id);
                      return (
                        <li key={target.target_id} className="autotest-selectedItem">
                          <button
                            type="button"
                            className="autotest-selectedMain"
                            onClick={() => openDetail(target)}
                          >
                            <span
                              className={`autotest-statusDot autotest-statusDot-${status}`}
                              aria-hidden="true"
                            />
                            <span className="autotest-selectedName">{deviceDisplayName(target)}</span>
                            <span className="autotest-selectedMeta">
                              {active
                                ? active.item.status === 'queued'
                                  ? t('auto.right.queued')
                                  : `${active.item.progress}%`
                                : t(`auto.status.${status}`)}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="autotest-removeBtn"
                            aria-label={t('auto.right.remove', { name: deviceDisplayName(target) })}
                            onClick={() => toggleSelected(target.target_id, false)}
                          >
                            ×
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
                <div className="autotest-runActions">
                  <button
                    type="button"
                    className="autotest-btn autotest-btnPrimary autotest-runBtn"
                    onClick={() => startRun()}
                    disabled={selectedReadyTargets.length === 0 || runBusy}
                  >
                    ▶ {runBusy ? t('auto.tasks.starting') : t('auto.right.run')}
                  </button>
                  <button
                    type="button"
                    className="autotest-btn autotest-btnDanger autotest-runBtn"
                    onClick={stopActiveRuns}
                    disabled={!hasActiveTasks || cancellingRunId !== null}
                  >
                    ■ {cancellingRunId !== null ? t('auto.tasks.stopping') : t('auto.right.stop')}
                  </button>
                </div>
                {activeEntries.length > 0 && (
                  <div className="autotest-activeList">
                    <div className="autotest-activeTitle">{t('auto.right.inProgress')}</div>
                    {activeEntries.map(({ run, item }) => (
                      <div key={`${run.run_id}-${item.target_id}`} className="autotest-activeItem">
                        <div className="autotest-activeHead">
                          <span className="autotest-activeName">{item.target_name}</span>
                          <span className="autotest-metaChip">
                            {item.status === 'queued' ? t('auto.right.queued') : `${item.progress}%`}
                          </span>
                        </div>
                        <div className="autotest-progressTrack" aria-hidden="true">
                          <div
                            className={`autotest-progressFill ${item.status === 'queued' ? 'isQueued' : ''}`}
                            style={{ width: `${item.progress}%` }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}
            {focusMode && (
              <div className="autotest-drawerHead">
                <h3 className="autotest-h3">{t('auto.right.log')}</h3>
                <button type="button" className="autotest-btnSmall" onClick={() => setLogsOpen(false)}>
                  {t('common.close')}
                </button>
              </div>
            )}
            <section className="autotest-panel autotest-logPanel">
              <div className="autotest-panelHead">
                <h3 className="autotest-h3">{t('auto.right.log')}</h3>
                <button
                  type="button"
                  className="autotest-linkBtn"
                  onClick={() => setLogs([])}
                  disabled={logs.length === 0}
                >
                  {t('auto.right.clearLog')}
                </button>
              </div>
              <div className="autotest-logList" role="log" aria-live="polite">
                {logs.length === 0 ? (
                  <p className="autotest-empty autotest-smallEmpty">{t('auto.right.logEmpty')}</p>
                ) : (
                  logs.map((entry) => (
                    <div key={entry.id} className={`autotest-logLine autotest-log-${entry.level}`}>
                      <span className="autotest-logTime">{formatClock(entry.at)}</span>
                      <span className="autotest-logDot" aria-hidden="true" />
                      <span className="autotest-logText">{entry.text}</span>
                    </div>
                  ))
                )}
                <div ref={logEndRef} />
              </div>
            </section>
          </aside>
        )}
      </div>
      {renderMirror()}
      {renderRemoteConnect()}
      {zoomed !== null && (
        <div
          className="autotest-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={t('preview.enlarge')}
          onClick={() => setZoomed(null)}
        >
          <button
            type="button"
            className="autotest-lightboxClose"
            aria-label={t('common.close')}
            onClick={(event: { stopPropagation: () => void }) => {
              event.stopPropagation();
              setZoomed(null);
            }}
          >
            ×
          </button>
          <div
            className="autotest-lightboxScroll"
            onClick={(event: { stopPropagation: () => void }) => event.stopPropagation()}
          >
            <div className="autotest-lightboxStage">
              <img className="autotest-lightboxImg" src={zoomed.src} alt={zoomed.alt} decoding="async" />
              {zoomed.overlay !== undefined && renderActionOverlay(zoomed.overlay)}
            </div>
          </div>
        </div>
      )}
      {notice !== null && (
        <div
          className={`autotest-toast ${notice.kind === 'error' ? 'autotest-toastError' : ''}`}
          role={notice.kind === 'error' ? 'alert' : 'status'}
        >
          <span>
            {notice.error ? `[${notice.error.code}] ${errorSummary(t, notice.error)}` : notice.text}
          </span>
          <button
            type="button"
            className="autotest-toastClose"
            aria-label={t('common.close')}
            onClick={() => setNotice(null)}
          >
            ×
          </button>
        </div>
      )}
    </div>
  );
}

const AUTOTEST_CSS = `
.autotest-root { --autotest-visible-height:calc(var(--dsh-conversation-viewport-height, 100dvh) - var(--dsh-composer-height, 0px)); --autotest-blue:#2563eb; --autotest-blue-dark:#1d4ed8; --autotest-blue-soft:#eff6ff; --autotest-card-bg:var(--dsw-alias-bg-layer-1); --autotest-border:var(--dsw-alias-border-l1); --autotest-border-strong:var(--dsw-alias-border-l2); color:var(--dsw-alias-label-primary); display:flex; flex-direction:column; gap:14px; width:100%; height:100%; min-height:0; max-height:var(--autotest-visible-height); overflow-y:auto; overflow-x:hidden; overscroll-behavior:contain; -webkit-overflow-scrolling:touch; scrollbar-gutter:stable; padding:16px 18px 22px; box-sizing:border-box; font-family:inherit; container-type:inline-size; text-align:left; line-height:1.45; }
.autotest-root > * { flex-shrink:0; }
.autotest-root * { box-sizing:border-box; }
.autotest-root button { font:inherit; color:inherit; }
.autotest-root button:focus-visible, .autotest-root input:focus-visible, .autotest-root textarea:focus-visible { outline:2px solid var(--autotest-blue); outline-offset:2px; }
.autotest-title { margin:0; font-size:26px; line-height:1.15; letter-spacing:-0.02em; font-weight:750; }
.autotest-subtitle { margin:2px 0 0; font-size:13px; color:var(--dsw-alias-label-secondary); }
.autotest-topbar { display:flex; align-items:center; gap:16px; flex-wrap:wrap; }
.autotest-brand { display:flex; align-items:center; gap:11px; min-width:240px; border:0; padding:0; background:transparent; color:inherit; font:inherit; text-align:left; cursor:pointer; border-radius:10px; }
.autotest-brand:hover .autotest-title { color:var(--autotest-blue); }
.autotest-brand:focus-visible { outline:2px solid var(--autotest-blue); outline-offset:3px; }
.autotest-brandMark { width:42px; height:42px; border-radius:12px; display:flex; align-items:center; justify-content:center; color:#fff; background:linear-gradient(135deg,#2563eb,#4f46e5); box-shadow:0 6px 18px rgba(37,99,235,.25); }
.autotest-envChips { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.autotest-envChip { display:inline-flex; align-items:center; gap:5px; border:1px solid var(--autotest-border); background:var(--autotest-card-bg); color:var(--dsw-alias-label-secondary); border-radius:999px; padding:4px 9px; font-size:11px; white-space:nowrap; }
.autotest-envDot { width:7px; height:7px; border-radius:50%; background:#22c55e; display:inline-block; }
.autotest-topActions { display:flex; align-items:center; gap:8px; margin-left:auto; flex-wrap:wrap; }
.autotest-search { display:flex; align-items:center; gap:6px; min-width:230px; background:var(--autotest-card-bg); border:1px solid var(--autotest-border); border-radius:9px; padding:0 10px; height:36px; }
.autotest-search:focus-within { border-color:var(--autotest-blue); box-shadow:0 0 0 3px color-mix(in srgb, var(--autotest-blue) 16%, transparent); }
.autotest-searchIcon { font-size:19px; color:var(--dsw-alias-label-secondary); line-height:1; }
.autotest-search input { border:0; outline:0; background:transparent; color:inherit; font-size:13px; width:100%; padding:0; }
.autotest-search input::placeholder { color:var(--dsw-alias-label-secondary); opacity:.8; }
.autotest-btn { display:inline-flex; align-items:center; justify-content:center; gap:6px; border:1px solid var(--autotest-border-strong); background:var(--autotest-card-bg); color:inherit; border-radius:9px; padding:7px 12px; font-size:13px; font-weight:600; cursor:pointer; white-space:nowrap; transition:background .15s, border-color .15s, transform .15s; }
.autotest-btn:hover:not(:disabled) { border-color:var(--autotest-blue); color:var(--autotest-blue); }
.autotest-btn:disabled { opacity:.45; cursor:not-allowed; }
.autotest-btnPrimary { background:var(--autotest-blue); border-color:var(--autotest-blue); color:#fff !important; }
.autotest-btnPrimary:hover:not(:disabled) { background:var(--autotest-blue-dark); border-color:var(--autotest-blue-dark); color:#fff !important; }
.autotest-btnDanger { color:var(--dsw-alias-state-error-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 38%, var(--autotest-border)); }
.autotest-btnDanger:hover:not(:disabled) { background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, transparent); border-color:var(--dsw-alias-state-error-primary); color:var(--dsw-alias-state-error-primary); }
.autotest-btnSmall { display:inline-flex; align-items:center; justify-content:center; gap:4px; border:1px solid var(--autotest-border); background:var(--autotest-card-bg); color:inherit; border-radius:7px; padding:4px 9px; font-size:12px; cursor:pointer; white-space:nowrap; }
.autotest-btnSmall:hover:not(:disabled) { border-color:var(--autotest-blue); color:var(--autotest-blue); }
.autotest-btnSmall:disabled { opacity:.45; cursor:not-allowed; }
.autotest-btnSmall.autotest-btnQuickAllow { background:var(--autotest-blue); border-color:var(--autotest-blue); color:#fff; font-weight:650; box-shadow:0 3px 10px color-mix(in srgb,var(--autotest-blue) 24%,transparent); }
.autotest-btnSmall.autotest-btnQuickAllow:hover:not(:disabled) { background:color-mix(in srgb,var(--autotest-blue) 88%,#fff); border-color:var(--autotest-blue); color:#fff; transform:translateY(-1px); }
.autotest-btnSmallPrimary { background:var(--autotest-blue-soft); color:var(--autotest-blue); border-color:color-mix(in srgb, var(--autotest-blue) 30%, var(--autotest-border)); }
.autotest-iconBtn { display:inline-flex; align-items:center; justify-content:center; min-width:30px; height:30px; border:1px solid var(--autotest-border); background:var(--autotest-card-bg); border-radius:8px; font-size:17px; cursor:pointer; line-height:1; }
.autotest-iconBtn:hover:not(:disabled) { border-color:var(--autotest-blue); color:var(--autotest-blue); }
.autotest-iconBtn:disabled { opacity:.4; cursor:not-allowed; }
.autotest-settingsBtn { min-width:36px; height:36px; }
.autotest-linkBtn { border:0; background:transparent; color:var(--autotest-blue); font-size:12px; cursor:pointer; padding:2px 4px; }
.autotest-linkBtn:disabled { opacity:.45; cursor:not-allowed; }
.autotest-connectBtn { height:36px; }
.autotest-banner { display:flex; align-items:flex-start; justify-content:space-between; gap:10px 12px; flex-wrap:wrap; border-radius:10px; padding:10px 12px; font-size:12px; line-height:1.55; border:1px solid var(--autotest-border); background:var(--autotest-card-bg); }
.autotest-bannerContent { display:flex; flex-direction:column; gap:4px; flex:1 1 240px; min-width:0; overflow-wrap:anywhere; }
.autotest-bannerDetail { color:var(--dsw-alias-state-error-primary); font-size:11.5px; }
.autotest-bannerActions { flex:0 0 auto; margin-left:auto; }
.autotest-bannerError { border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 42%, var(--autotest-border)); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 7%, var(--autotest-card-bg)); }
.autotest-bannerWarn { border-color:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 42%, var(--autotest-border)); background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 7%, var(--autotest-card-bg)); }
.autotest-kpis { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:12px; }
.autotest-kpi { position:relative; overflow:hidden; background:var(--autotest-card-bg); border:1px solid var(--autotest-border); border-radius:14px; padding:12px 14px; min-height:92px; box-shadow:0 1px 2px rgba(15,23,42,.03); }
.autotest-kpi::after { content:''; position:absolute; right:-28px; top:-34px; width:90px; height:90px; border-radius:50%; background:var(--autotest-blue-soft); opacity:.55; }
.autotest-kpiTop { display:flex; align-items:center; justify-content:space-between; position:relative; z-index:1; }
.autotest-kpiLabel { font-size:12px; color:var(--dsw-alias-label-secondary); }
.autotest-kpiPulse { width:7px; height:7px; border-radius:50%; background:var(--autotest-blue); opacity:.75; }
.autotest-kpiValue { position:relative; z-index:1; font-size:28px; line-height:1.15; font-weight:750; margin-top:4px; letter-spacing:-.02em; }
.autotest-kpiHint { position:relative; z-index:1; margin-top:3px; font-size:11px; color:var(--dsw-alias-label-secondary); }
.autotest-kpi-green .autotest-kpiPulse { background:#16a34a; } .autotest-kpi-violet .autotest-kpiPulse { background:#7c3aed; } .autotest-kpi-amber .autotest-kpiPulse { background:#d97706; }
.autotest-body { display:grid; grid-template-columns:188px minmax(0,1fr) 310px; gap:14px; align-items:start; }
.autotest-sideNav { display:flex; flex-direction:column; gap:12px; background:var(--autotest-card-bg); border:1px solid var(--autotest-border); border-radius:14px; padding:10px; position:sticky; top:10px; }
.autotest-navGroup { display:flex; flex-direction:column; gap:2px; }
.autotest-navGroupTitle { padding:2px 9px 5px; font-size:10px; letter-spacing:.08em; text-transform:uppercase; color:var(--dsw-alias-label-secondary); font-weight:700; }
.autotest-navItem { display:flex; align-items:center; gap:9px; width:100%; text-align:left; border:1px solid transparent; border-radius:8px; background:transparent; color:var(--dsw-alias-label-secondary); padding:7px 9px; cursor:pointer; font-size:13px; }
.autotest-navItem:hover { background:var(--autotest-blue-soft); color:var(--autotest-blue); }
.autotest-navItem.isActive { background:var(--autotest-blue-soft); border-color:color-mix(in srgb, var(--autotest-blue) 16%, var(--autotest-border)); color:var(--autotest-blue); font-weight:650; }
.autotest-navItem svg { flex:0 0 auto; }
.autotest-navLabel { flex:1; min-width:0; }
.autotest-navCount { min-width:18px; text-align:center; border-radius:999px; padding:0 5px; font-size:10px; background:color-mix(in srgb, var(--autotest-blue) 12%, transparent); color:var(--autotest-blue); }
.autotest-navFoot { margin-top:4px; border-top:1px solid var(--autotest-border); padding:9px 8px 2px; display:flex; align-items:center; gap:6px; font-size:11px; color:var(--dsw-alias-label-secondary); }
.autotest-liveDot { width:7px; height:7px; border-radius:50%; background:var(--dsw-alias-label-secondary); opacity:.4; }
.autotest-liveDot.isOn { background:#22c55e; opacity:1; box-shadow:0 0 0 3px rgba(34,197,94,.15); }
.autotest-main { min-width:0; }
.autotest-page { display:flex; flex-direction:column; gap:12px; min-width:0; }
.autotest-pageHead { display:flex; align-items:flex-end; justify-content:space-between; gap:12px; flex-wrap:wrap; }
.autotest-pageHead > div:first-child { min-width:0; }
.autotest-h2 { margin:0 0 2px; font-size:20px; line-height:1.25; font-weight:720; letter-spacing:-.01em; }
.autotest-h3 { margin:0; font-size:13px; line-height:1.3; font-weight:700; }
.autotest-h4 { margin:10px 0 6px; font-size:12px; font-weight:700; }
.autotest-pageSub { margin:0; font-size:12px; color:var(--dsw-alias-label-secondary); line-height:1.5; }
.autotest-muted { color:var(--dsw-alias-label-secondary); }
.autotest-small { font-size:11px; }
.autotest-mono { font-family:ui-monospace,monospace; font-size:11px; overflow-wrap:anywhere; }
.autotest-headActions { display:flex; align-items:center; gap:7px; flex-wrap:wrap; }
.autotest-selectedCount { font-size:11px; }
.autotest-filterRow { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; }
.autotest-chips { display:flex; flex-wrap:wrap; gap:6px; }
.autotest-filterChip { display:inline-flex; align-items:center; gap:5px; border:1px solid var(--autotest-border); background:var(--autotest-card-bg); color:var(--dsw-alias-label-secondary); border-radius:999px; padding:4px 10px; font-size:12px; cursor:pointer; }
.autotest-filterChip:hover { border-color:var(--autotest-blue); color:var(--autotest-blue); }
.autotest-filterChip.isActive { background:var(--autotest-blue); border-color:var(--autotest-blue); color:#fff; }
.autotest-chipCount { font-size:10px; opacity:.72; }
.autotest-filterHint { font-size:11px; }
.autotest-cardGrid { display:grid; grid-template-columns:repeat(auto-fill,minmax(220px,1fr)); gap:12px; }
.autotest-deviceCard { position:relative; display:flex; flex-direction:column; gap:9px; padding:12px; border:1px solid var(--autotest-border); border-radius:14px; background:var(--autotest-card-bg); box-shadow:0 1px 2px rgba(15,23,42,.025); transition:transform .16s ease, box-shadow .16s ease, border-color .16s ease; }
.autotest-deviceCard:hover { transform:translateY(-2px); border-color:var(--autotest-border-strong); box-shadow:0 10px 24px rgba(15,23,42,.08); }
.autotest-deviceCard.isSelected { border-color:var(--autotest-blue); box-shadow:0 0 0 1px var(--autotest-blue), 0 8px 20px rgba(37,99,235,.10); }
.autotest-cardTop { display:flex; align-items:center; gap:8px; }
.autotest-checkbox { display:inline-flex; align-items:center; justify-content:center; width:20px; height:20px; cursor:pointer; }
.autotest-checkbox input { position:absolute; opacity:0; width:1px; height:1px; }
.autotest-checkboxUi { display:inline-flex; align-items:center; justify-content:center; width:18px; height:18px; border:1px solid var(--autotest-border-strong); border-radius:5px; background:var(--dsw-alias-bg-base); font-size:12px; line-height:1; color:#fff; }
.autotest-checkbox input:checked + .autotest-checkboxUi { background:var(--autotest-blue); border-color:var(--autotest-blue); }
.autotest-checkbox input:disabled + .autotest-checkboxUi { opacity:.35; cursor:not-allowed; }
.autotest-checkbox input:focus-visible + .autotest-checkboxUi { outline:2px solid var(--autotest-blue); outline-offset:2px; }
.autotest-kindIcon { display:inline-flex; align-items:center; justify-content:center; width:36px; height:36px; border-radius:10px; background:var(--autotest-blue-soft); color:var(--autotest-blue); flex:0 0 auto; }
.autotest-kindIcon[data-kind="web"] { background:color-mix(in srgb, #7c3aed 10%, transparent); color:#7c3aed; }
.autotest-kindIcon[data-kind="webview"] { background:color-mix(in srgb, #0891b2 10%, transparent); color:#0891b2; }
.autotest-kindIcon[data-kind="harmony"] { background:color-mix(in srgb, #e11d48 10%, transparent); color:#e11d48; }
.autotest-badge { display:inline-flex; align-items:center; gap:5px; border-radius:999px; padding:2px 8px; font-size:11px; line-height:1.5; border:1px solid transparent; white-space:nowrap; }
.autotest-statusDot { width:6px; height:6px; border-radius:50%; background:currentColor; display:inline-block; flex:0 0 auto; }
.autotest-status-idle, .autotest-status-ready, .autotest-status-passed, .autotest-status-completed { color:var(--dsw-alias-state-success-primary); background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); }
.autotest-status-running { color:var(--autotest-blue); background:var(--autotest-blue-soft); }
.autotest-status-leased { color:#7c3aed; background:color-mix(in srgb, #7c3aed 11%, transparent); }
.autotest-status-fault, .autotest-status-cancelled { color:var(--dsw-alias-state-warn-primary); background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent); }
.autotest-status-offline, .autotest-status-failed, .autotest-status-stopped { color:var(--dsw-alias-label-secondary); background:color-mix(in srgb, var(--dsw-alias-label-secondary) 9%, transparent); }
.autotest-status-failed { color:var(--dsw-alias-state-error-primary); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, transparent); }
.autotest-cardTop .autotest-badge { margin-left:auto; }
.autotest-cardBody { display:flex; flex-direction:column; gap:6px; width:100%; border:0; background:transparent; padding:0; text-align:left; cursor:pointer; min-width:0; }
.autotest-deviceName { font-size:14px; font-weight:700; line-height:1.35; overflow-wrap:anywhere; }
.autotest-deviceSub { font-size:11px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.autotest-cardMetaGrid { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:5px; margin-top:2px; }
.autotest-metaItem { display:flex; flex-direction:column; gap:1px; min-width:0; padding:5px 6px; border-radius:7px; background:color-mix(in srgb, var(--dsw-alias-bg-base) 72%, transparent); border:1px solid color-mix(in srgb, var(--autotest-border) 72%, transparent); }
.autotest-metaLabel { font-size:10px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.autotest-metaValue { font-size:11px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.autotest-channel { font-size:10px; color:var(--autotest-blue); background:var(--autotest-blue-soft); border-radius:6px; padding:2px 6px; align-self:flex-start; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.autotest-cardProgress { display:flex; flex-direction:column; gap:3px; }
.autotest-progressTrack { width:100%; height:6px; border-radius:999px; overflow:hidden; background:color-mix(in srgb, var(--dsw-alias-label-secondary) 14%, transparent); }
.autotest-progressFill { height:100%; border-radius:999px; background:linear-gradient(90deg,#2563eb,#60a5fa); transition:width .25s linear; }
.autotest-progressFill.isQueued { background:var(--autotest-border-strong); }
.autotest-progressLabel { font-size:10px; color:var(--dsw-alias-label-secondary); }
.autotest-cardActions { display:flex; gap:6px; justify-content:flex-end; opacity:0; max-height:0; overflow:hidden; transition:opacity .16s ease, max-height .16s ease; }
.autotest-deviceCard:hover .autotest-cardActions, .autotest-deviceCard:focus-within .autotest-cardActions { opacity:1; max-height:34px; }
.autotest-cardActions .autotest-btnSmall { flex:1; }
.autotest-panel { background:var(--autotest-card-bg); border:1px solid var(--autotest-border); border-radius:14px; padding:13px 14px; min-width:0; }
.autotest-panelHead { display:flex; align-items:center; justify-content:space-between; gap:10px; margin-bottom:9px; }
.autotest-panelHead > div:first-child { min-width:0; }
.autotest-count { display:inline-flex; align-items:center; justify-content:center; min-width:22px; height:20px; border-radius:999px; font-size:11px; font-weight:650; color:var(--autotest-blue); background:var(--autotest-blue-soft); padding:0 7px; }
.autotest-emptyPanel { display:flex; flex-direction:column; align-items:center; gap:5px; padding:34px 18px; text-align:center; }
.autotest-emptyTitle { margin:0; font-size:14px; font-weight:650; color:var(--dsw-alias-label-secondary); }
.autotest-empty { margin:0; }
.autotest-smallEmpty { display:flex; align-items:center; gap:7px; font-size:12px; color:var(--dsw-alias-label-secondary); padding:8px 0; }
.autotest-right { display:flex; flex-direction:column; gap:12px; min-width:0; }
.autotest-selectedList { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:5px; max-height:210px; overflow:auto; }
.autotest-selectedItem { display:flex; align-items:center; gap:4px; border:1px solid var(--autotest-border); border-radius:8px; background:color-mix(in srgb, var(--dsw-alias-bg-base) 55%, transparent); }
.autotest-selectedMain { flex:1; display:flex; align-items:center; gap:7px; min-width:0; border:0; background:transparent; padding:6px 7px; cursor:pointer; text-align:left; }
.autotest-selectedMain:hover .autotest-selectedName { color:var(--autotest-blue); }
.autotest-selectedName { flex:1; min-width:0; font-size:12px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.autotest-selectedMeta { font-size:11px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.autotest-removeBtn { border:0; background:transparent; cursor:pointer; color:var(--dsw-alias-label-secondary); font-size:17px; line-height:1; padding:4px 7px; border-radius:6px; }
.autotest-removeBtn:hover { color:var(--dsw-alias-state-error-primary); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent); }
.autotest-runActions { display:flex; gap:7px; margin-top:10px; }
.autotest-runBtn { flex:1; padding:8px 8px; }
.autotest-activeList { margin-top:10px; border-top:1px solid var(--autotest-border); padding-top:9px; display:flex; flex-direction:column; gap:8px; }
.autotest-activeTitle { font-size:11px; font-weight:700; color:var(--dsw-alias-label-secondary); }
.autotest-activeItem { display:flex; flex-direction:column; gap:4px; }
.autotest-activeHead { display:flex; align-items:center; justify-content:space-between; gap:8px; font-size:11px; }
.autotest-activeName { font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; }
.autotest-metaChip { display:inline-flex; align-items:center; border-radius:6px; padding:2px 6px; font-size:10px; color:var(--dsw-alias-label-secondary); background:color-mix(in srgb, var(--dsw-alias-label-secondary) 9%, transparent); white-space:nowrap; }
.autotest-logList { max-height:330px; overflow:auto; display:flex; flex-direction:column; gap:5px; padding-right:2px; }
.autotest-logLine { display:flex; align-items:flex-start; gap:5px; font-size:11px; line-height:1.45; }
.autotest-logTime { flex:0 0 auto; color:var(--dsw-alias-label-secondary); font-family:ui-monospace,monospace; font-size:10px; padding-top:1px; }
.autotest-logDot { flex:0 0 auto; width:6px; height:6px; border-radius:50%; margin-top:5px; background:var(--autotest-blue); }
.autotest-log-success .autotest-logDot { background:#16a34a; } .autotest-log-warn .autotest-logDot { background:#d97706; } .autotest-log-error .autotest-logDot { background:var(--dsw-alias-state-error-primary); } .autotest-log-error .autotest-logText { color:var(--dsw-alias-state-error-primary); }
.autotest-logText { min-width:0; overflow-wrap:anywhere; }
.autotest-detailTitle { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.autotest-backBtn { margin-bottom:4px; }
.autotest-viewerHead { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; margin-bottom:9px; }
.autotest-viewerSummary { display:flex; align-items:center; gap:6px; flex-wrap:wrap; min-width:0; }
.autotest-viewerControls { display:flex; align-items:center; gap:5px; flex-wrap:wrap; }
.autotest-zoomValue, .autotest-rotationValue { font-size:11px; color:var(--dsw-alias-label-secondary); white-space:nowrap; min-width:44px; text-align:center; }
.autotest-toolbarDivider { width:1px; height:18px; background:var(--autotest-border); margin:0 2px; }
.autotest-tier { display:inline-flex; align-items:center; border-radius:999px; padding:3px 9px; font-size:11px; font-weight:650; background:var(--autotest-blue-soft); color:var(--autotest-blue); white-space:nowrap; }
.autotest-tier-quasi_static { background:color-mix(in srgb, #0ea5e9 12%, transparent); color:#0369a1; }
.autotest-tier-changing { background:color-mix(in srgb, #f59e0b 13%, transparent); color:#b45309; }
.autotest-readonlyChip { background:color-mix(in srgb, #0ea5e9 9%, transparent); color:#0369a1; border-color:color-mix(in srgb, #0ea5e9 24%, transparent); white-space:normal; line-height:1.45; }
.autotest-executableChip { background:color-mix(in srgb, #10b981 11%, transparent); color:#047857; border-color:color-mix(in srgb, #10b981 28%, transparent); white-space:normal; line-height:1.45; }
.autotest-readonlyHint { margin:2px 0 0; color:var(--dsw-alias-label-secondary); line-height:1.5; }
.autotest-tier-pending { background:color-mix(in srgb, var(--dsw-alias-label-secondary) 10%, transparent); color:var(--dsw-alias-label-secondary); }
.autotest-viewport { position:relative; display:flex; align-items:flex-start; justify-content:center; overflow:auto; min-height:280px; max-height:clamp(280px, calc(var(--autotest-visible-height) - 300px), 68vh); padding:20px; border-radius:12px; background:radial-gradient(circle at 50% 35%, #1c2638 0%, #0b1220 75%); border:1px solid rgba(148,163,184,.18); }
.autotest-stage { position:relative; flex:0 0 auto; max-width:100%; line-height:0; transform-origin:center center; transition:transform .18s ease; }
.autotest-stageImg { display:block; width:auto; height:auto; max-width:100%; max-height:clamp(180px, calc(var(--autotest-visible-height) - 360px), 64vh); user-select:none; -webkit-user-drag:none; border-radius:5px; box-shadow:0 12px 40px rgba(0,0,0,.35); touch-action:none; }
.autotest-stageImg.isActionable { cursor:pointer; }
.autotest-stageImg.isInspecting { cursor:copy; }
.autotest-box { position:absolute; z-index:5; margin:0; padding:0; border:1px solid #60a5fa; background:rgba(37,99,235,.08); pointer-events:none; border-radius:2px; box-sizing:border-box; }
.autotest-box.isSelected { border:2px solid #fbbf24; background:rgba(251,191,36,.16); box-shadow:0 0 0 1px rgba(0,0,0,.25); }
.autotest-touchMark { position:absolute; z-index:6; width:20px; height:20px; margin:-10px 0 0 -10px; border-radius:50%; border:2px solid #f8fafc; background:rgba(37,99,235,.55); pointer-events:none; box-shadow:0 0 0 4px rgba(96,165,250,.35); animation:autotest-touchPulse .5s ease-out; }
.autotest-touchMark-swipe { border-radius:8px; background:rgba(124,58,237,.55); box-shadow:0 0 0 4px rgba(167,139,250,.3); }
@keyframes autotest-touchPulse { from { transform:scale(.55); opacity:.55; } to { transform:scale(1); opacity:1; } }
.autotest-stageEmpty { min-height:280px; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:8px; color:#cbd5e1; font-size:12px; line-height:1.5; text-align:center; }
.autotest-stageEmpty .autotest-errorText { color:#fca5a5; max-width:500px; overflow-wrap:anywhere; }
.autotest-stageImg.autotest-webDebugImg.isActionable { cursor:grab; }
.autotest-stageImg.autotest-webDebugImg.isActionable:active { cursor:grabbing; }
.autotest-webDebugNav { display:flex; flex-direction:column; gap:8px; margin:8px 0 4px; min-width:0; }
.autotest-webDebugAddress { display:flex; align-items:center; gap:6px; min-width:0; }
.autotest-webDebugAddress .autotest-textInput { flex:1 1 auto; min-width:0; font-size:12px; }
.autotest-webDebugTabs { display:flex; align-items:center; gap:6px; flex-wrap:wrap; min-width:0; }
.autotest-webDebugTab { display:inline-flex; align-items:center; gap:5px; max-width:100%; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; border:1px solid var(--autotest-border); background:transparent; color:var(--dsw-alias-label-secondary); border-radius:8px; padding:4px 8px; font-size:11px; cursor:pointer; }
.autotest-webDebugTab.isActive { background:var(--autotest-blue-soft); color:var(--autotest-blue); border-color:color-mix(in srgb,var(--autotest-blue) 40%,transparent); font-weight:650; }
.autotest-webDebugTab:disabled { opacity:.6; cursor:default; }
.autotest-webDebugTabIndex { font-weight:700; flex:0 0 auto; }
.autotest-spinner { display:inline-block; width:15px; height:15px; border-radius:50%; border:2px solid rgba(148,163,184,.35); border-top-color:currentColor; animation:autotest-spin .9s linear infinite; flex:0 0 auto; }
@keyframes autotest-spin { to { transform:rotate(360deg); } }
.autotest-previewFoot { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; margin-top:8px; }
.autotest-hint { font-size:11px; color:var(--dsw-alias-label-secondary); line-height:1.5; margin:0; }
.autotest-detailPage { gap:12px; }
.autotest-detailHero { align-items:flex-start; }
.autotest-detailIdentity { display:flex; align-items:flex-start; gap:10px; min-width:0; flex:1; }
.autotest-detailIdentityMain { min-width:0; }
.autotest-detailIdentity .autotest-backBtn { margin:1px 0 0; flex:0 0 auto; }
.autotest-detailMetaRow { display:flex; align-items:center; gap:5px; flex-wrap:wrap; margin-top:4px; min-width:0; }
.autotest-detailMetaRow .autotest-metaChip { max-width:100%; overflow:hidden; text-overflow:ellipsis; }
.autotest-detailGrid { display:grid; grid-template-columns:minmax(0,1fr) 330px; grid-template-areas:"preview control" "inspector control"; gap:12px; align-items:start; }
.autotest-detailWorkbench { display:contents; }
.autotest-previewPanel { grid-area:preview; min-width:0; }
.autotest-inspectorPanel { grid-area:inspector; min-width:0; }
.autotest-controlPanel { grid-area:control; min-width:0; }
.autotest-controlPanel { display:flex; flex-direction:column; gap:8px; min-width:0; }
.autotest-controlSection { display:flex; flex-direction:column; gap:6px; min-width:0; padding-top:7px; border-top:1px solid color-mix(in srgb,var(--autotest-border) 70%,transparent); }
.autotest-controlSection:first-of-type { padding-top:0; border-top:0; }
.autotest-controlSectionTitle { font-size:11px; font-weight:700; color:var(--dsw-alias-label-secondary); }
.autotest-gestureRow { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:5px; }
.autotest-inspectorPanel { display:flex; flex-direction:column; gap:10px; }
.autotest-inspectorHead { display:flex; justify-content:space-between; align-items:flex-end; gap:12px; flex-wrap:wrap; }
.autotest-inspectorTabs { display:inline-flex; align-items:center; gap:2px; padding:3px; border:1px solid var(--autotest-border); border-radius:9px; background:color-mix(in srgb,var(--dsw-alias-bg-base) 55%,transparent); flex-wrap:wrap; }
.autotest-inspectorTab { display:inline-flex; align-items:center; gap:5px; border:0; background:transparent; border-radius:7px; padding:5px 9px; font-size:12px; cursor:pointer; color:var(--dsw-alias-label-secondary); }
.autotest-inspectorTab:hover { color:var(--autotest-blue); }
.autotest-inspectorTab.isActive { background:var(--autotest-blue-soft); color:var(--autotest-blue); font-weight:650; }
.autotest-tabCount { display:inline-flex; align-items:center; min-width:18px; justify-content:center; font-size:10px; border-radius:999px; padding:0 5px; background:color-mix(in srgb,var(--autotest-blue) 11%,transparent); color:var(--autotest-blue); }
.autotest-inspectorBody { min-height:180px; }
.autotest-elementsPanel { display:flex; flex-direction:column; gap:6px; }
.autotest-elementsPanel .autotest-elementList { max-height:330px; overflow:auto; }
.autotest-infoGrid { grid-template-columns:repeat(2,minmax(0,1fr)); column-gap:20px; }
.autotest-element { display:grid; grid-template-columns:auto minmax(0,1fr) auto auto; align-items:center; gap:7px; border:1px solid transparent; background:transparent; border-radius:7px; padding:6px 7px; text-align:left; cursor:pointer; font-size:12px; width:100%; }
.autotest-element:hover { background:var(--autotest-blue-soft); }
.autotest-element.isSelected { border-color:color-mix(in srgb, var(--autotest-blue) 36%, var(--autotest-border)); background:var(--autotest-blue-soft); }
.autotest-elementRole { font-size:10px; font-weight:700; color:var(--autotest-blue); background:color-mix(in srgb, var(--autotest-blue) 10%, transparent); border-radius:5px; padding:1px 5px; max-width:95px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.autotest-elementText { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.autotest-elementFlags { display:flex; gap:4px; flex-wrap:wrap; justify-content:flex-end; }
.autotest-elementMeta { font-size:10px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.autotest-infoList { margin:0; display:grid; grid-template-columns:1fr; gap:0; }
.autotest-infoList > div { display:flex; align-items:center; justify-content:space-between; gap:10px; border-bottom:1px solid color-mix(in srgb, var(--autotest-border) 72%, transparent); padding:5px 0; font-size:12px; }
.autotest-infoList > div:last-child { border-bottom:0; }
.autotest-infoList dt { color:var(--dsw-alias-label-secondary); font-size:11px; }
.autotest-infoList dd { margin:0; font-weight:600; text-align:right; overflow-wrap:anywhere; }
.autotest-controlPanel { display:flex; flex-direction:column; gap:8px; }
.autotest-controlDivider { border-top:1px solid var(--autotest-border); margin:3px 0; }
.autotest-inlineActions { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.autotest-leaseBox { display:flex; flex-direction:column; gap:7px; }
.autotest-okText { margin:0; font-size:12px; color:var(--dsw-alias-state-success-primary); }
.autotest-warnText { margin:0; font-size:11px; color:var(--dsw-alias-state-warn-primary); line-height:1.5; }
.autotest-checkRow { display:flex; align-items:flex-start; gap:6px; font-size:11px; color:var(--dsw-alias-label-secondary); cursor:pointer; line-height:1.45; }
.autotest-leaseList { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:3px; font-size:11px; color:var(--dsw-alias-label-secondary); }
.autotest-leaseList li { display:flex; justify-content:space-between; gap:8px; }
.autotest-fieldLabel { display:block; font-size:11px; color:var(--dsw-alias-label-secondary); margin-top:2px; }
.autotest-textInput { display:block; width:100%; resize:vertical; min-height:48px; border:1px solid var(--autotest-border); border-radius:8px; background:var(--dsw-alias-bg-base); color:inherit; padding:7px 8px; font:inherit; font-size:12px; line-height:1.4; }
.autotest-keyGrid { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:5px; }
.autotest-keyBtn { border:1px solid var(--autotest-border); background:var(--autotest-card-bg); border-radius:7px; padding:5px 4px; font-size:11px; cursor:pointer; white-space:nowrap; }
.autotest-keyBtn:hover:not(:disabled) { border-color:var(--autotest-blue); color:var(--autotest-blue); }
.autotest-keyBtn:disabled { opacity:.42; cursor:not-allowed; }
.autotest-controlFoot { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; margin-top:2px; }
.autotest-selectedElement { font-size:10px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.autotest-runList { display:flex; flex-direction:column; gap:10px; }
.autotest-runCard { display:flex; flex-direction:column; gap:9px; }
.autotest-runHead { display:flex; justify-content:space-between; align-items:flex-start; gap:10px; flex-wrap:wrap; }
.autotest-runProgress { display:flex; align-items:center; gap:8px; }
.autotest-runProgress .autotest-progressTrack { flex:1; height:7px; }
.autotest-runItems { display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:8px; }
.autotest-runItem { border:1px solid var(--autotest-border); border-radius:8px; padding:7px 8px; display:flex; flex-direction:column; gap:4px; background:color-mix(in srgb, var(--dsw-alias-bg-base) 45%, transparent); }
.autotest-runItemHead { display:flex; justify-content:space-between; gap:8px; font-size:11px; }
.autotest-runItemName { font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.autotest-runItemState { color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.autotest-reportStats { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:10px; }
.autotest-miniStat { display:flex; flex-direction:column; gap:2px; border:1px solid var(--autotest-border); border-radius:10px; padding:9px 11px; background:var(--autotest-card-bg); }
.autotest-miniStatValue { font-size:19px; line-height:1.2; font-weight:700; }
.autotest-miniStatLabel { font-size:11px; color:var(--dsw-alias-label-secondary); }
.autotest-chartLegend { display:flex; gap:12px; align-items:center; font-size:11px; color:var(--dsw-alias-label-secondary); flex-wrap:wrap; }
.autotest-legendDot { display:inline-block; width:8px; height:8px; border-radius:2px; margin-right:3px; }
.autotest-legendDot.isPassed { background:#2563eb; } .autotest-legendDot.isFailed { background:#93c5fd; }
.autotest-chart { display:grid; grid-template-columns:repeat(7,minmax(0,1fr)); gap:8px; align-items:end; min-height:220px; padding:6px 4px 0; }
.autotest-chartCol { display:flex; flex-direction:column; align-items:center; gap:5px; min-width:0; }
.autotest-chartValue { min-height:15px; font-size:10px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.autotest-chartTrack { height:150px; width:100%; display:flex; align-items:flex-end; justify-content:center; border-bottom:1px solid var(--autotest-border); }
.autotest-chartBar { width:min(32px,54%); display:flex; flex-direction:column-reverse; border-radius:6px 6px 2px 2px; overflow:hidden; background:#93c5fd; min-height:4px; transition:height .25s ease; }
.autotest-chartBarPassed { width:100%; background:#2563eb; }
.autotest-chartLabel { font-size:10px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.autotest-chartEmpty { min-height:210px; display:flex; align-items:center; justify-content:center; color:var(--dsw-alias-label-secondary); font-size:12px; border:1px dashed var(--autotest-border); border-radius:10px; }
.autotest-casePanel, .autotest-evidencePanel { min-height:280px; }
.autotest-casePanelWide { min-height:0; }
.autotest-caseList { display:flex; flex-direction:column; gap:5px; max-height:520px; overflow:auto; }
.autotest-caseListWide { max-height:none; }
.autotest-caseItem { display:flex; align-items:center; gap:8px; width:100%; text-align:left; border:1px solid transparent; background:transparent; border-radius:8px; padding:7px 8px; cursor:pointer; }
.autotest-caseItem:hover { background:var(--autotest-blue-soft); }
.autotest-caseItem.isSelected { background:var(--autotest-blue-soft); border-color:color-mix(in srgb, var(--autotest-blue) 26%, var(--autotest-border)); }
.autotest-caseDot { width:8px; height:8px; border-radius:50%; background:var(--dsw-alias-label-secondary); flex:0 0 auto; }
.autotest-caseDot-passed { background:#16a34a; } .autotest-caseDot-failed { background:var(--dsw-alias-state-error-primary); } .autotest-caseDot-cancelled { background:#d97706; } .autotest-caseDot-running { background:var(--autotest-blue); }
.autotest-caseMain { flex:1; display:flex; flex-direction:column; gap:1px; min-width:0; }
.autotest-caseName { font-size:12px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.autotest-caseMeta { font-size:10px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.autotest-caseBadge { font-size:10px; border-radius:999px; padding:2px 7px; white-space:nowrap; background:color-mix(in srgb, var(--dsw-alias-label-secondary) 9%, transparent); color:var(--dsw-alias-label-secondary); }
.autotest-caseBadge-passed { color:var(--dsw-alias-state-success-primary); background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); }
.autotest-caseBadge-failed { color:var(--dsw-alias-state-error-primary); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); }
.autotest-caseBadge-running { color:var(--autotest-blue); background:var(--autotest-blue-soft); }
.autotest-evidenceName { font-size:14px; font-weight:700; margin-bottom:7px; overflow-wrap:anywhere; }
.autotest-evidenceMetaGrid { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:6px; margin-bottom:8px; }
.autotest-evidenceMetaGrid > div { display:flex; flex-direction:column; gap:2px; min-width:0; }
.autotest-summaryText { margin:0 0 8px; font-size:12px; line-height:1.5; color:var(--dsw-alias-label-secondary); white-space:pre-wrap; overflow-wrap:anywhere; }
.autotest-integrity { display:flex; gap:8px; align-items:center; font-size:11px; padding:6px 8px; border-radius:8px; background:color-mix(in srgb, var(--dsw-alias-bg-base) 60%, transparent); margin-bottom:2px; }
.autotest-artifactList { display:flex; flex-direction:column; gap:4px; max-height:170px; overflow:auto; }
.autotest-artifactItem { display:flex; align-items:center; justify-content:space-between; gap:8px; border:1px solid transparent; background:transparent; border-radius:7px; padding:5px 7px; text-align:left; cursor:pointer; font-size:11px; }
.autotest-artifactItem:hover { background:var(--autotest-blue-soft); }
.autotest-artifactItem.isSelected { border-color:color-mix(in srgb, var(--autotest-blue) 26%, var(--autotest-border)); background:var(--autotest-blue-soft); }
.autotest-artifactPath { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; }
.autotest-artifactMeta { flex:0 0 auto; color:var(--dsw-alias-label-secondary); font-size:10px; white-space:nowrap; }
.autotest-artifactView { margin-top:8px; border:1px solid var(--autotest-border); border-radius:10px; padding:8px; background:color-mix(in srgb, var(--dsw-alias-bg-base) 55%, transparent); max-height:420px; overflow:auto; }
.autotest-artifactView.autotest-artifactLoading { display:flex; align-items:center; gap:7px; color:var(--dsw-alias-label-secondary); font-size:12px; }
.autotest-artifactHead { display:flex; justify-content:space-between; gap:8px; align-items:center; margin-bottom:6px; }
.autotest-artifactImage { display:block; max-width:100%; height:auto; border-radius:6px; cursor:zoom-in; }
.autotest-evidenceImageStage { position:relative; display:block; width:fit-content; max-width:100%; margin:0 auto; line-height:0; }
.autotest-evidenceImageStage .autotest-artifactImage { display:block; max-width:100%; height:auto; margin:0; }
.autotest-actionOverlay { position:absolute; inset:0; width:100%; height:100%; pointer-events:none; overflow:visible; }
.autotest-actionOverlayLegend { display:flex; align-items:center; justify-content:center; gap:6px; margin-top:6px; font-size:11px; color:var(--dsw-alias-label-secondary); text-align:center; }
.autotest-pre { margin:6px 0 0; padding:8px; border-radius:7px; background:var(--dsw-alias-bg-base); border:1px solid var(--autotest-border); max-height:300px; overflow:auto; font-size:11px; white-space:pre-wrap; overflow-wrap:anywhere; }
.autotest-body.isFocus { grid-template-columns:188px minmax(0,1fr); }
.autotest-right.isDrawer { position:fixed; z-index:1500; top:84px; right:16px; bottom:16px; width:min(352px,92vw); overflow:auto; padding:10px; border:1px solid var(--autotest-border-strong); border-radius:14px; background:var(--dsw-alias-bg-base); box-shadow:0 24px 64px rgba(2,6,23,.32); }
.autotest-drawerHead { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:4px 4px 8px; }
.autotest-root.isFocus .autotest-detailTitle { overflow-wrap:anywhere; }
.autotest-runTagRow { display:flex; align-items:center; gap:5px; flex-wrap:wrap; margin-top:5px; }
.autotest-runItem.is-failed { border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 32%,var(--autotest-border)); }
.autotest-runItem.is-passed { border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 28%,var(--autotest-border)); }
.autotest-runItemMeta { display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-size:10px; color:var(--dsw-alias-label-secondary); }
.autotest-runItemMeta .autotest-linkBtn { padding:0; font-size:10px; }
.autotest-scheduleCard.isEnabled { border-color:color-mix(in srgb,var(--autotest-blue) 24%,var(--autotest-border)); }
.autotest-scheduleSourceRow { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-top:5px; max-width:560px; }
.autotest-scheduleSourceRow .autotest-fieldLabel { margin:0; white-space:nowrap; }
.autotest-scheduleSource { flex:1; min-width:190px; min-height:30px; }
.autotest-evidencePage { gap:12px; }
.autotest-evidenceTopbar { display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; }
.autotest-evidenceTopbar .autotest-backBtn { margin:0; }
.autotest-evidenceHero { display:flex; flex-direction:column; gap:8px; background:linear-gradient(115deg,color-mix(in srgb,var(--autotest-blue) 7%,var(--autotest-card-bg)),var(--autotest-card-bg) 58%); }
.autotest-evidenceHeroHead { display:flex; justify-content:space-between; align-items:flex-start; gap:10px; flex-wrap:wrap; }
.autotest-evidenceHeroMain { min-width:0; }
.autotest-evidenceTitle { margin:0 0 2px; overflow-wrap:anywhere; }
.autotest-evidenceTabs { display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; }
.autotest-evidenceTabs .autotest-segment { padding:5px 16px; font-size:12px; }
.autotest-evidenceTimelineArea { display:flex; flex-direction:column; gap:10px; }
.autotest-timelineToolbar { display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; }
.autotest-evidenceLayout { display:grid; grid-template-columns:minmax(0,1fr) minmax(320px,.95fr); gap:12px; align-items:start; }
.autotest-timelinePanel { min-width:0; }
.autotest-timelineList { list-style:none; margin:0; padding:0 3px 0 0; display:flex; flex-direction:column; gap:6px; max-height:min(72vh,760px); overflow:auto; }
.autotest-timelineGroup { list-style:none; display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap; margin:5px 2px 0; padding:5px 8px; border-radius:7px; border:1px solid color-mix(in srgb,var(--autotest-blue) 22%,var(--autotest-border)); background:color-mix(in srgb,var(--autotest-blue) 5%,var(--dsw-alias-bg-base)); font-size:11px; line-height:1.35; }
.autotest-timelineGroup:first-child { margin-top:0; }
.autotest-timelineGroup.isRun { border-color:var(--autotest-border); background:color-mix(in srgb,var(--dsw-alias-bg-base) 70%,transparent); }
.autotest-timelineGroupTitle { font-weight:700; color:var(--dsw-alias-label-primary); }
.autotest-timelineGroupFlow { color:var(--dsw-alias-label-secondary); font-size:10px; }
.autotest-timelineEntry { min-width:0; }
.autotest-timelineItem { display:grid; grid-template-columns:78px 20px minmax(0,1fr); gap:6px; align-items:stretch; width:100%; border:1px solid transparent; background:transparent; border-radius:9px; padding:2px 3px; text-align:left; cursor:pointer; }
.autotest-timelineItem:hover { background:var(--autotest-blue-soft); }
.autotest-timelineItem.isSelected { border-color:color-mix(in srgb,var(--autotest-blue) 30%,var(--autotest-border)); background:var(--autotest-blue-soft); }
.autotest-timelineTime { font-family:ui-monospace,monospace; font-size:10px; color:var(--dsw-alias-label-secondary); padding-top:9px; white-space:nowrap; }
.autotest-timelineRail { position:relative; display:flex; justify-content:center; }
.autotest-timelineRail::before { content:''; position:absolute; top:0; bottom:-8px; left:50%; width:1px; background:var(--autotest-border); }
.autotest-timelineEntry:last-child .autotest-timelineRail::before { bottom:50%; }
.autotest-timelineDot { position:relative; z-index:1; margin-top:11px; width:9px; height:9px; border-radius:50%; background:var(--autotest-blue); box-shadow:0 0 0 3px var(--autotest-blue-soft); }
.autotest-timelineEntry.is-image .autotest-timelineDot { background:#7c3aed; box-shadow:0 0 0 3px color-mix(in srgb,#7c3aed 15%,transparent); }
.autotest-timelineEntry.is-log .autotest-timelineDot { background:#0891b2; box-shadow:0 0 0 3px color-mix(in srgb,#0891b2 15%,transparent); }
.autotest-timelineCard { display:flex; flex-direction:column; gap:3px; min-width:0; padding:6px 8px; border:1px solid var(--autotest-border); border-radius:9px; background:color-mix(in srgb,var(--dsw-alias-bg-base) 52%,transparent); }
.autotest-timelineItem.isSelected .autotest-timelineCard { border-color:color-mix(in srgb,var(--autotest-blue) 36%,var(--autotest-border)); background:var(--autotest-blue-soft); }
.autotest-timelineTitleRow { display:flex; align-items:center; gap:6px; flex-wrap:wrap; min-width:0; }
.autotest-timelineGlyph { font-size:12px; color:var(--autotest-blue); flex:0 0 auto; }
.autotest-timelineEntry.is-image .autotest-timelineGlyph { color:#7c3aed; }
.autotest-timelineKind { font-size:10px; font-weight:650; color:var(--autotest-blue); white-space:nowrap; }
.autotest-timelineEntry.is-image .autotest-timelineKind { color:#7c3aed; }
.autotest-timelineTitle { flex:1; min-width:0; font-size:12px; font-weight:650; overflow-wrap:anywhere; }
.autotest-timelineSummary { font-size:11px; color:var(--dsw-alias-label-secondary); line-height:1.45; overflow-wrap:anywhere; }
.autotest-timelinePath { font-family:ui-monospace,monospace; font-size:10px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.autotest-timelineViewer { position:sticky; top:10px; display:flex; flex-direction:column; gap:8px; min-height:300px; min-width:0; }
.autotest-evidenceArtifactView { margin-top:0; max-height:72vh; overflow:auto; }
.autotest-evidenceArtifactView .autotest-evidenceImageStage { max-width:100%; }
.autotest-evidenceArtifactView .autotest-artifactImage { max-height:66vh; width:auto; max-width:100%; margin:0 auto; }
.autotest-evidenceStepDetail { display:flex; flex-direction:column; gap:8px; min-width:0; }
.autotest-evidenceOverview { display:flex; flex-direction:column; gap:4px; }
.autotest-evidenceOverview .autotest-pre { max-height:44vh; }
.autotest-scheduleList { display:flex; flex-direction:column; gap:10px; }
.autotest-scheduleCard { display:flex; align-items:center; justify-content:space-between; gap:16px; flex-wrap:wrap; }
.autotest-scheduleEditor { display:flex; flex-direction:column; gap:10px; }
.autotest-scheduleFormGrid { grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); align-items:end; }
.autotest-scheduleDescriptionField { grid-column:1 / -1; }
.autotest-scheduleMain { flex:1; min-width:220px; display:flex; flex-direction:column; gap:3px; }
.autotest-scheduleTitleRow { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.autotest-scheduleMeta { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-top:3px; }
.autotest-scheduleActions { display:flex; align-items:center; gap:10px; }
.autotest-note { border:1px dashed color-mix(in srgb, var(--autotest-blue) 35%, var(--autotest-border)); background:var(--autotest-blue-soft); color:var(--dsw-alias-label-secondary); border-radius:10px; padding:8px 11px; font-size:11px; line-height:1.5; }
.autotest-switch { position:relative; width:48px; height:27px; padding:0; border:0; border-radius:999px; background:color-mix(in srgb, var(--dsw-alias-label-secondary) 26%, transparent); cursor:pointer; transition:background .18s ease; flex:0 0 auto; }
.autotest-switch.isOn { background:var(--autotest-blue); }
.autotest-switchKnob { position:absolute; top:3px; left:3px; width:21px; height:21px; border-radius:50%; background:#fff; box-shadow:0 1px 4px rgba(0,0,0,.22); transition:transform .18s ease; }
.autotest-switch.isOn .autotest-switchKnob { transform:translateX(21px); }
.autotest-templateCard { display:flex; align-items:center; justify-content:space-between; gap:14px; flex-wrap:wrap; border-color:color-mix(in srgb, var(--autotest-blue) 20%, var(--autotest-border)); background:linear-gradient(115deg, var(--autotest-blue-soft), var(--autotest-card-bg)); }
.autotest-templateGrid { display:flex; flex-direction:column; gap:10px; }
.autotest-templateGrid .autotest-templateCard { margin-top:0; }
.autotest-templateHint { margin-top:4px; font-size:12px; }
.autotest-templateTitleRow { display:flex; align-items:center; gap:7px; margin-bottom:3px; }
.autotest-chip { display:inline-flex; align-items:center; border-radius:999px; padding:2px 8px; font-size:10px; white-space:nowrap; background:color-mix(in srgb, var(--dsw-alias-label-secondary) 9%, transparent); color:var(--dsw-alias-label-secondary); }
.autotest-chipBlue { color:var(--autotest-blue); background:color-mix(in srgb, var(--autotest-blue) 12%, transparent); }
.autotest-settingsGrid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:12px; }
.autotest-settingsGroup { grid-column:1/-1; padding:6px 2px 0; border-top:1px solid var(--autotest-border); }
.autotest-settingsGroup:first-child { border-top:0; padding-top:0; }
.autotest-groupReadonly { order:1; } .autotest-envReadonly { order:2; }
.autotest-groupEditable { order:3; } .autotest-envEditable { order:4; }
.autotest-settingsCard { display:flex; flex-direction:column; gap:8px; }
.autotest-settingsAbout, .autotest-safetyCard { grid-column:1 / -1; }
.autotest-policyTerminals { display:flex; flex-direction:column; gap:10px; }
.autotest-policyTerminal { display:flex; flex-direction:column; gap:5px; padding:10px 12px; border:1px solid var(--autotest-border); border-radius:10px; background:color-mix(in srgb,var(--dsw-alias-bg-base) 55%,transparent); }
.autotest-policyTerminal .autotest-h4 { margin:0; }
.autotest-policyLists { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; }
.autotest-policyList { display:flex; flex-direction:column; gap:6px; min-width:0; padding:8px; border:1px solid color-mix(in srgb,var(--autotest-border) 75%,transparent); border-radius:8px; }
.autotest-policyListHead { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.autotest-policyChips { display:flex; flex-wrap:wrap; align-items:center; gap:6px; min-height:26px; }
.autotest-policyChip { display:inline-flex; align-items:center; gap:4px; max-width:100%; padding:2px 4px 2px 9px; border:1px solid color-mix(in srgb,var(--autotest-blue) 28%,var(--autotest-border)); border-radius:999px; background:var(--autotest-blue-soft); font-size:11px; line-height:1.5; }
.autotest-policyChip > span { min-width:0; overflow-wrap:anywhere; }
.autotest-policyChip > button { flex:0 0 auto; width:18px; height:18px; padding:0; border:0; border-radius:50%; background:transparent; color:var(--dsw-alias-label-secondary); font-size:14px; line-height:1; cursor:pointer; }
.autotest-policyChip > button:hover { background:color-mix(in srgb,var(--dsw-alias-label-primary) 12%,transparent); color:var(--dsw-alias-label-primary); }
.autotest-policyList-blacklist .autotest-policyChip { border-color:color-mix(in srgb,#dc2626 35%,var(--autotest-border)); background:color-mix(in srgb,#dc2626 9%,transparent); }
.autotest-policyAdd { display:flex; align-items:center; gap:6px; }
.autotest-policyAdd .autotest-input { flex:1; min-width:0; }
.autotest-envStatusRow { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.autotest-segmentControl { display:inline-flex; border:1px solid var(--autotest-border); border-radius:8px; overflow:hidden; width:fit-content; }
.autotest-segment { border:0; border-right:1px solid var(--autotest-border); background:var(--autotest-card-bg); padding:6px 15px; cursor:pointer; font-size:12px; }
.autotest-segment:last-child { border-right:0; }
.autotest-segment.isActive { background:var(--autotest-blue); color:#fff; }
.autotest-perfWindowControl { flex-wrap:wrap; gap:4px; max-width:100%; border:0; border-radius:0; overflow:visible; background:transparent; }
.autotest-perfWindowControl .autotest-segment { flex:1 0 auto; border:1px solid var(--autotest-border); border-radius:8px; padding:5px 10px; background:color-mix(in srgb,var(--autotest-card-bg) 82%,transparent); transition:background .16s ease,border-color .16s ease,color .16s ease,box-shadow .16s ease; }
.autotest-perfWindowControl .autotest-segment:hover:not(.isActive) { border-color:color-mix(in srgb,var(--autotest-blue) 45%,var(--autotest-border)); background:var(--autotest-card-bg); }
.autotest-perfWindowControl .autotest-segment.isActive { border-color:var(--autotest-blue); background:var(--autotest-blue); color:#fff; font-weight:600; box-shadow:0 2px 8px color-mix(in srgb,var(--autotest-blue) 26%,transparent); }
.autotest-perfWindowControl .autotest-segment:focus-visible { outline:2px solid color-mix(in srgb,var(--autotest-blue) 58%,transparent); outline-offset:1px; }
.autotest-modalBackdrop { position:fixed; inset:0; z-index:2000; display:flex; align-items:center; justify-content:center; background:rgba(2,6,23,.62); backdrop-filter:blur(4px); padding:24px; }
.autotest-mirrorBox { display:flex; flex-direction:column; gap:10px; width:min(1120px,94vw); max-height:92vh; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); border:1px solid var(--autotest-border-strong); border-radius:16px; padding:14px; box-shadow:0 30px 80px rgba(0,0,0,.4); overflow:auto; }
.autotest-mirrorHead { display:flex; justify-content:space-between; align-items:flex-start; gap:12px; flex-wrap:wrap; }
.autotest-mirrorTitle { margin-bottom:3px; }
.autotest-mirrorViewport { min-height:420px; max-height:72vh; }
.autotest-mirrorImg { max-height:66vh; }
.autotest-mirrorFoot { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; }
.autotest-lightbox { position:fixed; inset:0; z-index:2100; background:rgba(2,6,23,.82); display:flex; align-items:center; justify-content:center; padding:28px; }
.autotest-lightboxClose { position:absolute; top:16px; right:18px; width:36px; height:36px; border-radius:50%; border:1px solid rgba(255,255,255,.4); background:rgba(0,0,0,.45); color:#fff; font-size:22px; cursor:pointer; z-index:1; }
.autotest-lightboxScroll { max-width:94vw; max-height:92vh; overflow:auto; border-radius:8px; background:#0b1220; }
.autotest-lightboxStage { position:relative; display:inline-block; line-height:0; max-width:none; }
.autotest-lightboxImg { display:block; max-width:none; max-height:none; }
.autotest-toast { position:fixed; right:20px; bottom:20px; z-index:2200; display:flex; align-items:center; gap:10px; max-width:min(480px,90vw); border:1px solid color-mix(in srgb, var(--autotest-blue) 30%, var(--autotest-border)); background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); border-radius:10px; padding:9px 12px; box-shadow:0 12px 30px rgba(15,23,42,.18); font-size:12px; line-height:1.45; }
.autotest-toastError { border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 42%, var(--autotest-border)); }
.autotest-toastClose { border:0; background:transparent; color:var(--dsw-alias-label-secondary); cursor:pointer; font-size:16px; line-height:1; }
@container (max-width: 1080px) {
  .autotest-root { padding:12px 14px 18px; gap:12px; }
  /* 保留三栏结构：窄屏把左侧导航收成图标栏，右侧确认区仍贴近主区。 */
  .autotest-body { grid-template-columns:54px minmax(0,1fr) 264px; gap:10px; }
  .autotest-body.isFocus { grid-template-columns:54px minmax(0,1fr); }
  .autotest-sideNav { align-items:center; padding:8px 6px; }
  .autotest-navGroup { align-items:center; width:100%; }
  .autotest-navGroupTitle { display:none; }
  .autotest-navItem { justify-content:center; padding:8px 6px; }
  .autotest-navLabel, .autotest-navCount { display:none; }
  .autotest-navFoot { display:none; }
  .autotest-detailGrid { grid-template-columns:minmax(0,1fr) 300px; grid-template-areas:"preview control" "inspector control"; }
  .autotest-evidenceLayout { grid-template-columns:1fr; }
  .autotest-timelineViewer { position:static; }
  .autotest-settingsGrid { grid-template-columns:1fr; }
  .autotest-cardGrid { grid-template-columns:repeat(auto-fill,minmax(190px,1fr)); gap:10px; }
  .autotest-kpiValue { font-size:24px; }
}
@container (max-width: 720px) {
  .autotest-root { padding:12px; }
  .autotest-kpis { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .autotest-reportStats { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .autotest-body { grid-template-columns:1fr; }
  .autotest-body.isFocus { grid-template-columns:1fr; }
  .autotest-sideNav { flex-direction:row; flex-wrap:wrap; align-items:center; justify-content:flex-start; padding:8px; position:static; }
  .autotest-navGroup { flex-direction:row; flex-wrap:wrap; align-items:center; width:auto; }
  .autotest-navItem { width:auto; justify-content:flex-start; padding:7px 9px; }
  .autotest-navLabel, .autotest-navCount { display:inline; }
  .autotest-right { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); align-items:start; }
  .autotest-topActions { margin-left:0; }
  .autotest-search { min-width:180px; flex:1; }
  .autotest-chart { gap:4px; }
  .autotest-chartValue { font-size:9px; }
  .autotest-scheduleActions { width:100%; justify-content:flex-end; }
  .autotest-detailIdentity { flex-wrap:wrap; }
  .autotest-detailGrid { grid-template-columns:1fr; grid-template-areas:"preview" "inspector" "control"; }
  .autotest-inspectorHead { align-items:flex-start; }
  .autotest-infoGrid { grid-template-columns:1fr; }
  .autotest-timelineItem { grid-template-columns:66px 16px minmax(0,1fr); }
}
@container (max-width: 560px) {
  .autotest-right { grid-template-columns:1fr; }
  .autotest-cardGrid { grid-template-columns:1fr; }
  .autotest-settingsGrid { grid-template-columns:1fr; }
}
@media (hover: none) {
  .autotest-cardActions { opacity:1; max-height:34px; }
}
.autotest-input, .autotest-select { display:block; width:100%; min-height:32px; border:1px solid var(--autotest-border); border-radius:8px; background:var(--dsw-alias-bg-base); color:inherit; padding:5px 8px; font:inherit; font-size:12px; line-height:1.4; }
.autotest-input:focus-visible, .autotest-select:focus-visible { outline:2px solid var(--autotest-blue); outline-offset:1px; }
.autotest-formGrid { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:9px; align-items:end; }
.autotest-formGrid > div { min-width:0; }
.autotest-formActionCell { display:flex; align-items:flex-end; }
.autotest-formActions { margin-top:9px; justify-content:flex-end; }
.autotest-candidateHead { margin-top:10px; }
.autotest-candidateList { display:flex; flex-direction:column; gap:6px; }
.autotest-candidateRow { display:grid; grid-template-columns:130px minmax(0,1fr) minmax(0,1fr) auto; gap:6px; align-items:center; }
.autotest-candidateRow:has(.autotest-candidateType + .autotest-input:last-of-type) { grid-template-columns:130px minmax(0,1fr) auto; }
.autotest-candidateType { min-width:0; }
.autotest-caseLibraryPanel { display:flex; flex-direction:column; gap:9px; }
.autotest-caseEditor { border:1px dashed color-mix(in srgb,var(--autotest-blue) 35%,var(--autotest-border)); border-radius:10px; padding:10px; background:var(--autotest-blue-soft); display:flex; flex-direction:column; gap:4px; }
.autotest-caseDslInput { font-family:ui-monospace,monospace; font-size:11px; min-height:230px; line-height:1.5; }
.autotest-caseDefList, .autotest-memoryList { display:flex; flex-direction:column; gap:6px; }
.autotest-caseDefItem, .autotest-memoryItem { display:flex; align-items:flex-start; gap:10px; justify-content:space-between; border:1px solid var(--autotest-border); border-radius:10px; padding:8px 10px; background:color-mix(in srgb,var(--dsw-alias-bg-base) 52%,transparent); flex-wrap:wrap; }
.autotest-caseDefMain { display:flex; flex-direction:column; gap:3px; min-width:min(280px,100%); flex:1; }
.autotest-caseDefTitleRow { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.autotest-caseDefActions { margin-left:auto; }
.autotest-memoryToolbar, .autotest-memoryEditor { display:flex; flex-direction:column; gap:8px; }
.autotest-memoryPanel { display:flex; flex-direction:column; gap:6px; }
.autotest-evidenceMetaGridWide { grid-template-columns:repeat(4,minmax(0,1fr)); margin-top:4px; }
.autotest-stepsTableWrap { overflow:auto; max-height:280px; border:1px solid var(--autotest-border); border-radius:8px; }
.autotest-stepsTable { width:100%; border-collapse:collapse; font-size:11px; }
.autotest-stepsTable th { text-align:left; color:var(--dsw-alias-label-secondary); font-weight:600; padding:6px 7px; border-bottom:1px solid var(--autotest-border); background:color-mix(in srgb,var(--dsw-alias-bg-base) 55%,transparent); white-space:nowrap; }
.autotest-stepsTable td { padding:6px 7px; border-bottom:1px solid color-mix(in srgb,var(--autotest-border) 65%,transparent); vertical-align:top; overflow-wrap:anywhere; }
.autotest-stepsTable tr:last-child td { border-bottom:0; }
.autotest-stepsTable tr.isFailed { background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 5%,transparent); }
.autotest-actionChain { margin:0; padding-left:20px; font-size:11px; color:var(--dsw-alias-label-secondary); display:flex; flex-direction:column; gap:3px; }
.autotest-modeSwitch { display:inline-flex; align-items:center; border:1px solid var(--autotest-border); border-radius:8px; padding:2px; background:var(--dsw-alias-bg-base); gap:2px; }
.autotest-modeSwitch .autotest-segment { padding:3px 8px; font-size:11px; }
.autotest-stage.isInspecting .autotest-box { pointer-events:none; }
.autotest-stageImg.isInspecting { cursor:copy; }
.autotest-inspectPanel { margin-top:10px; border:1px solid var(--autotest-border); border-radius:10px; padding:10px; background:color-mix(in srgb,var(--dsw-alias-bg-base) 55%,transparent); display:flex; flex-direction:column; gap:7px; }
.autotest-inspectSummary { display:flex; align-items:center; gap:7px; flex-wrap:wrap; font-size:12px; }
.autotest-colorSwatch { width:22px; height:22px; border-radius:6px; border:1px solid var(--autotest-border-strong); display:inline-block; flex:0 0 auto; box-shadow:inset 0 0 0 1px rgba(255,255,255,.25); }
.autotest-inspectGrid { display:grid; grid-template-columns:minmax(0,1.2fr) minmax(0,1fr); gap:12px; align-items:start; }
.autotest-hierarchyList { margin:0; padding:0; list-style:none; display:flex; flex-direction:column; gap:3px; }
.autotest-hierarchyList li { display:flex; align-items:center; gap:7px; padding:4px 6px; border:1px solid transparent; border-left:2px solid var(--autotest-border); border-radius:4px; font-size:11px; }
.autotest-hierarchyList li.isDeepest { background:var(--autotest-blue-soft); border-left-color:var(--autotest-blue); font-weight:600; }
.autotest-nodeSummary { display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-size:11px; margin-bottom:3px; }
.autotest-nodeFlags { display:flex; gap:5px; flex-wrap:wrap; margin-top:5px; }
.autotest-treePanel { display:flex; flex-direction:column; gap:8px; }
.autotest-treeFilters { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
.autotest-treeFilters .autotest-checkRow { white-space:nowrap; }
.autotest-treePx { display:inline-flex; align-items:center; gap:5px; font-size:11px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.autotest-pxInput { width:76px; min-height:28px; padding:3px 6px; }
.autotest-treeSearch { flex:1; min-width:180px; min-height:28px; }
.autotest-treeList { display:flex; flex-direction:column; gap:2px; max-height:380px; overflow:auto; border:1px solid var(--autotest-border); border-radius:9px; padding:5px; -webkit-overflow-scrolling:touch; overscroll-behavior:contain; }
.autotest-treeRow { display:grid; grid-template-columns:auto auto minmax(120px,1fr) auto auto; align-items:center; gap:7px; padding:4px 6px; border-radius:6px; font-size:11px; cursor:pointer; border:1px solid transparent; outline:none; }
.autotest-treeRow:hover { background:var(--autotest-blue-soft); }
.autotest-treeRow:focus-visible { box-shadow:inset 0 0 0 2px var(--autotest-blue); }
.autotest-treeRow.isSelected { background:color-mix(in srgb,var(--autotest-blue) 13%,transparent); border-color:color-mix(in srgb,var(--autotest-blue) 42%,var(--autotest-border)); }
.autotest-treeRow.isContext { opacity:.68; }
.autotest-treeToggle { display:inline-flex; align-items:center; justify-content:center; width:18px; height:18px; padding:0; border:0; border-radius:5px; background:transparent; color:var(--dsw-alias-label-secondary); cursor:pointer; font-size:12px; line-height:1; }
.autotest-treeToggle:hover { background:color-mix(in srgb,var(--autotest-blue) 12%,transparent); color:var(--autotest-blue); }
.autotest-treeToggleSpacer { display:inline-block; width:18px; height:18px; }
.autotest-treeRow.isHidden { opacity:.65; border-left:2px solid var(--dsw-alias-state-warn-primary); }
.autotest-treeRow.isSensitive { background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 6%,transparent); }
.autotest-treeLabel { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; }
.autotest-treeNodeId { color:var(--dsw-alias-label-secondary); }
.autotest-treeFlags { display:flex; gap:4px; flex-wrap:wrap; justify-content:flex-end; }
.autotest-terminalPanel { display:flex; flex-direction:column; gap:7px; }
.autotest-terminalInput { min-height:56px; font-family:ui-monospace,monospace; font-size:11px; }
.autotest-terminalOutput { display:flex; flex-direction:column; gap:7px; max-height:320px; overflow:auto; }
.autotest-terminalEntry { border:1px solid var(--autotest-border); border-radius:8px; overflow:hidden; background:#0b1220; color:#e2e8f0; }
.autotest-terminalCommand { font-family:ui-monospace,monospace; font-size:11px; padding:5px 7px; color:#93c5fd; background:rgba(148,163,184,.08); overflow-wrap:anywhere; }
.autotest-terminalPre { margin:0; padding:7px; font-family:ui-monospace,monospace; font-size:11px; line-height:1.45; white-space:pre-wrap; overflow-wrap:anywhere; color:#e2e8f0; }
.autotest-terminalPre.isStderr { color:#fca5a5; border-top:1px solid rgba(148,163,184,.12); }
.autotest-terminalMeta { display:flex; gap:8px; flex-wrap:wrap; font-size:10px; color:#94a3b8; padding:4px 7px 6px; border-top:1px solid rgba(148,163,184,.12); }
.autotest-terminalEntry .autotest-warnText { color:#fca5a5; padding:6px 7px; }
.autotest-terminalEntry .autotest-empty { padding:6px 7px; }
.autotest-remoteBox { width:min(560px,94vw); }
.autotest-remoteSuccess { border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 42%,var(--autotest-border)); background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 7%,var(--autotest-card-bg)); }
@container (max-width: 720px) {
  .autotest-formGrid { grid-template-columns:1fr; }
  .autotest-inspectGrid { grid-template-columns:1fr; }
  .autotest-evidenceMetaGridWide { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .autotest-treeRow { grid-template-columns:auto auto minmax(0,1fr) auto; }
  .autotest-treeRow .autotest-treeFlags { grid-column:3 / -1; justify-content:flex-start; }
  .autotest-candidateRow { grid-template-columns:1fr; }
}
/* 可调界面密度：标准已收紧常用按钮，紧凑/宽松再按桌面或移动端偏好调整。 */
.autotest-root .autotest-btn { padding:6px 11px; font-size:12px; border-radius:8px; }
.autotest-root .autotest-btnSmall { padding:3px 8px; font-size:11px; }
.autotest-root .autotest-iconBtn { min-width:28px; height:28px; font-size:15px; border-radius:7px; }
.autotest-root .autotest-settingsBtn { min-width:32px; height:32px; }
.autotest-root .autotest-connectBtn, .autotest-root .autotest-densityBtn { height:32px; }
.autotest-root .autotest-search { height:32px; min-width:210px; }
.autotest-root .autotest-navItem { padding:6px 9px; font-size:12.5px; }
.autotest-root .autotest-filterChip { padding:3px 9px; font-size:11.5px; }
.autotest-root .autotest-runBtn { padding:6px 8px; }
.autotest-root .autotest-segment { padding:5px 12px; font-size:11.5px; }
.autotest-root .autotest-inspectorTab { padding:4px 8px; font-size:11.5px; }
.autotest-root .autotest-keyBtn { padding:4px 4px; font-size:10.5px; }
.autotest-root[data-density="compact"] { gap:10px; padding:10px 12px 14px; }
.autotest-root[data-density="compact"] .autotest-btn { padding:4px 8px; font-size:11px; gap:4px; border-radius:7px; }
.autotest-root[data-density="compact"] .autotest-btnSmall { padding:2px 6px; font-size:10.5px; gap:3px; }
.autotest-root[data-density="compact"] .autotest-iconBtn { min-width:24px; height:24px; font-size:13px; }
.autotest-root[data-density="compact"] .autotest-settingsBtn { min-width:28px; height:28px; }
.autotest-root[data-density="compact"] .autotest-connectBtn,
.autotest-root[data-density="compact"] .autotest-densityBtn,
.autotest-root[data-density="compact"] .autotest-search { height:28px; }
.autotest-root[data-density="compact"] .autotest-search { min-width:180px; }
.autotest-root[data-density="compact"] .autotest-title { font-size:22px; }
.autotest-root[data-density="compact"] .autotest-subtitle { font-size:12px; }
.autotest-root[data-density="compact"] .autotest-brandMark { width:36px; height:36px; border-radius:10px; }
.autotest-root[data-density="compact"] .autotest-panel { padding:10px 11px; border-radius:12px; }
.autotest-root[data-density="compact"] .autotest-kpi { min-height:76px; padding:9px 11px; }
.autotest-root[data-density="compact"] .autotest-kpiValue { font-size:22px; }
.autotest-root[data-density="compact"] .autotest-navItem { padding:5px 8px; font-size:11.5px; gap:7px; }
.autotest-root[data-density="compact"] .autotest-filterChip { padding:2px 8px; font-size:10.5px; }
.autotest-root[data-density="compact"] .autotest-runBtn { padding:5px 6px; }
.autotest-root[data-density="compact"] .autotest-segment { padding:4px 9px; font-size:11px; }
.autotest-root[data-density="compact"] .autotest-inspectorTab { padding:3px 6px; font-size:11px; }
.autotest-root[data-density="compact"] .autotest-keyBtn { padding:3px 3px; font-size:10px; }
.autotest-root[data-density="relaxed"] { gap:16px; padding:20px 22px 26px; }
.autotest-root[data-density="relaxed"] .autotest-btn { padding:9px 15px; font-size:13px; border-radius:10px; }
.autotest-root[data-density="relaxed"] .autotest-btnSmall { padding:5px 10px; font-size:12px; }
.autotest-root[data-density="relaxed"] .autotest-iconBtn { min-width:34px; height:34px; font-size:18px; }
.autotest-root[data-density="relaxed"] .autotest-settingsBtn { min-width:38px; height:38px; }
.autotest-root[data-density="relaxed"] .autotest-connectBtn,
.autotest-root[data-density="relaxed"] .autotest-densityBtn,
.autotest-root[data-density="relaxed"] .autotest-search { height:38px; }
.autotest-root[data-density="relaxed"] .autotest-title { font-size:28px; }
.autotest-root[data-density="relaxed"] .autotest-panel { padding:16px; }
.autotest-root[data-density="relaxed"] .autotest-navItem { padding:8px 10px; font-size:13px; }
.autotest-root[data-density="relaxed"] .autotest-filterChip { padding:5px 12px; font-size:12.5px; }
.autotest-root[data-density="relaxed"] .autotest-runBtn { padding:9px 9px; }
.autotest-root[data-density="relaxed"] .autotest-segment { padding:7px 16px; font-size:12.5px; }
.autotest-root[data-density="relaxed"] .autotest-inspectorTab { padding:6px 10px; font-size:12px; }
.autotest-root[data-density="relaxed"] .autotest-keyBtn { padding:7px 5px; font-size:12px; }
.autotest-box.isTreeSelected { border:2px solid #fbbf24; background:rgba(251,191,36,.2); box-shadow:0 0 0 2px rgba(251,191,36,.32), inset 0 0 0 1px rgba(0,0,0,.22); }
.autotest-copyPanel { display:flex; flex-direction:column; gap:6px; border:1px solid var(--autotest-border); border-radius:9px; padding:8px; background:color-mix(in srgb,var(--dsw-alias-bg-base) 55%,transparent); }
.autotest-copyTitle { font-size:11px; font-weight:700; color:var(--dsw-alias-label-secondary); }
.autotest-copyGrid { display:grid; grid-template-columns:repeat(auto-fit,minmax(230px,1fr)); gap:5px; }
.autotest-copyField { display:grid; grid-template-columns:auto minmax(0,1fr) auto; align-items:center; gap:6px; min-width:0; border:1px solid color-mix(in srgb,var(--autotest-border) 78%,transparent); border-radius:7px; padding:4px 6px; background:color-mix(in srgb,var(--dsw-alias-bg-base) 68%,transparent); }
.autotest-copyLabel { font-size:10px; font-weight:700; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.autotest-copyValue { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; text-align:left; font-family:ui-monospace,monospace; font-size:10.5px; }
.autotest-copyBtn { padding:2px 7px; font-size:10.5px; }
.autotest-copyBtn.isCopied { color:var(--dsw-alias-state-success-primary); border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 38%,var(--autotest-border)); }
.autotest-infoPanel { display:flex; flex-direction:column; gap:10px; }
.autotest-infoSectionTitle { margin:0; }
.autotest-batteryCard { display:flex; align-items:center; gap:12px; flex-wrap:wrap; border:1px solid var(--autotest-border); border-radius:10px; padding:10px 12px; background:color-mix(in srgb,var(--dsw-alias-bg-base) 55%,transparent); }
.autotest-batteryGauge { position:relative; flex:1 1 180px; min-width:120px; height:14px; border-radius:999px; overflow:hidden; border:1px solid var(--autotest-border); background:color-mix(in srgb,var(--dsw-alias-label-secondary) 12%,transparent); }
.autotest-batteryFill { display:block; height:100%; border-radius:999px; background:linear-gradient(90deg,#16a34a,#4ade80); transition:width .25s ease; }
.autotest-batteryGauge.isLow .autotest-batteryFill { background:linear-gradient(90deg,#dc2626,#f97316); }
.autotest-batteryInfo { display:flex; flex-direction:column; gap:1px; min-width:0; flex:1 1 240px; }
.autotest-batteryLabel { font-size:11px; font-weight:600; color:var(--dsw-alias-label-secondary); }
.autotest-batteryValue { font-size:22px; line-height:1.2; font-weight:750; font-variant-numeric:tabular-nums; }
.autotest-perfHead { display:flex; align-items:flex-end; justify-content:space-between; gap:10px; flex-wrap:wrap; }
.autotest-perfHead .autotest-h4 { margin:0; }
.autotest-perfChartsSection { display:flex; flex-direction:column; gap:6px; }
.autotest-perfChartsHead .autotest-h4 { margin:0; }
.autotest-perfChartsHead .autotest-hint { margin:2px 0 0; }
.autotest-perfCharts { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr)); gap:12px; }
.autotest-perfChartCard { display:flex; flex-direction:column; gap:6px; min-width:0; padding:10px 12px 8px; border:1px solid var(--autotest-border); border-radius:12px; background:color-mix(in srgb,var(--dsw-alias-bg-base) 55%,transparent); }
.autotest-perfChartCard.isExpanded { grid-column:1 / -1; border-color:color-mix(in srgb,var(--autotest-blue) 35%,var(--autotest-border)); box-shadow:0 4px 18px color-mix(in srgb,#0f172a 10%,transparent); }
.autotest-perfChartMeta { display:flex; align-items:center; justify-content:flex-end; gap:8px; flex-wrap:wrap; min-height:24px; font-size:11px; color:var(--dsw-alias-label-secondary); }
.autotest-perfChartToggle { margin-left:auto; }
.autotest-perfGrid { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:7px; }
.autotest-perfStat { display:flex; flex-direction:column; gap:2px; min-width:0; padding:8px 10px; border:1px solid var(--autotest-border); border-radius:9px; background:color-mix(in srgb,var(--dsw-alias-bg-base) 55%,transparent); }
.autotest-perfLabel { font-size:10.5px; font-weight:600; color:var(--dsw-alias-label-secondary); }
.autotest-perfValue { font-size:18px; line-height:1.25; font-weight:700; font-variant-numeric:tabular-nums; }
.autotest-perfSub { font-size:10.5px; line-height:1.4; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.autotest-perfQueueRow { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; border:1px solid var(--autotest-border); border-radius:9px; padding:7px 10px; }
.autotest-metricList { display:flex; flex-direction:column; gap:4px; border-top:1px solid var(--autotest-border); padding-top:6px; }
.autotest-metricList .autotest-h4 { margin:0 0 2px; }
.autotest-metricRow { display:grid; grid-template-columns:minmax(0,1fr) auto auto; align-items:center; gap:8px; font-size:11px; padding:3px 0; border-bottom:1px solid color-mix(in srgb,var(--autotest-border) 55%,transparent); }
.autotest-metricRow:last-child { border-bottom:0; }
@container (max-width: 560px) {
  .autotest-brand { min-width:0; }
  .autotest-topbar { gap:10px; }
  .autotest-topActions { width:100%; margin-left:0; }
  .autotest-search { flex:1 1 150px; min-width:0; }
  .autotest-densityBtn { max-width:100%; overflow:hidden; text-overflow:ellipsis; }
  .autotest-detailHero .autotest-headActions { width:100%; }
  .autotest-infoGrid { grid-template-columns:1fr; }
  .autotest-copyGrid { grid-template-columns:1fr; }
  .autotest-perfHead .autotest-inlineActions { width:100%; }
  .autotest-perfGrid { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .autotest-policyLists { grid-template-columns:1fr; }
  .autotest-modalBackdrop { padding:8px; }
}
`;

interface ClientSlotContext {
  effect(setup: () => unknown, label?: string): void;
  locale: {
    register(ns: string, dictionaries: Record<string, LocaleDict>): () => void;
    bind(ns: string): TFunc;
  };
  slots: {
    inject(key: string, callback: () => unknown): () => void;
    register(options: Record<string, unknown>, component: (props: never) => unknown): () => void;
  };
}

export const inject = ['slots', 'locale'];

export function apply(ctx: ClientSlotContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-autotest: explorer dictionaries');
  const t = ctx.locale.bind(NS);
  // AutoTest 作为工作区全局面板入口，与主页面共用同一个 id；DSH 会把
  // sidebar.panellist 的入口路由到 main 的 key，便于从工作区直接进入。
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 30,
        locale: NS,
        label: () => t('panel.title'),
      },
      AutomationIcon,
    ),
  );
  ctx.slots.inject('main', () =>
    ctx.slots.register(
      {
        name: 'main',
        key: PANEL_ID,
        locale: NS,
      },
      AutoTestPanel,
    ),
  );
  // DSH 会话标题下方的“更多会话视图”标签来自 conversation.view；新增独立
  // AutoTest View，使用户可在对话会话内直接切到工作台控制设备/生成执行用例，
  // 不改写始终保留的 chat，也不影响左侧全局面板入口。
  ctx.slots.inject('conversation.view', () =>
    ctx.slots.register(
      {
        name: 'conversation.view',
        id: 'autotest',
        order: 15,
        locale: NS,
        label: () => t('panel.title'),
      },
      AutoTestPanel,
    ),
  );
}
