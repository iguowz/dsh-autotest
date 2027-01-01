# dsh-autotest

**简体中文** | [English](README.en.md)

DSH 宿主侧直驱的多通道 UI 自动化插件、CLI 与 MCP 工具集。覆盖 Android、iOS、HarmonyOS、Web 与 WebView 目标，把**受控操作、确定性断言、可重放用例、脱敏证据与 AI 低 token 工具**放在同一套运行时内。

> 设计原则：**人负责目标和边界，AI 负责查找与执行，系统负责租约、证据和退出。** 高风险操作必须获得明确授权；任何不确定的写入都不会自动重放。

## 项目展示

界面支持简体中文 / English，并可跟随 DSH 或系统语言。

| 设备总览与任务分发 | 远程调试与受控操作 |
|:---:|:---:|
| ![设备总览](assets/readme/workbench-overview.png) | ![设备详情与受控操作](assets/readme/workbench-detail.png) |
| **测试任务队列与实时进度** | **环境配置（English，只读状态与可编辑设置分区）** |
| ![测试任务](assets/readme/workbench-tasks.png) | ![英文环境配置](assets/readme/workbench-settings-en.png) |

## 核心能力

- **多通道真机与浏览器**：Android ADB、uiautodev（默认 `backend:auto`，优先快速 yadb，不可用时回退 a11y；同一服务也承载 iOS 与 HarmonyOS 平台）、uiautomator2、Playwright Web、Android WebView CDP、可选 Appium/WDA，以及 iOS `iphone-control` CoreDevice MCP 通道（`targets.iphone_control`，通过 stdio 调起 `iphone-control mcp`；提供元素树、点击/滑动、文本输入、`enter`/音量/Home 键与 `launch`，不支持 `back`、安装/卸载、`navigate`/`switch_context`，不提供 `foreground_app` 与 metrics）。uiautodev 1.26+ 的匿名会话握手自动处理：控制占用前设置昵称（`dsh-autotest`）、读取前建立 presence 会话并按 `session_id` 寻址、idle/detach 时释放占用；iOS Appium/iphone-control 目标在发现阶段无 bundle scope 时，会按 iOS 白名单自动绑定唯一允许项，或在 attach/用例中使用 selector `{"kind":"ios","app":"<bundleId>"}` 显式绑定（多白名单或配置黑名单时必须显式）。iphone-control 配对采集采用元素前读→截图→元素后读的 verified 证明，坐标按真实截图与 point 几何换算，输入文本以 `secret` 交给服务端且不回显。
- **Android ADB 低延迟采集**：ADB 通道会话建立时自动探测设备上的 uiautomator2 常驻服务（`/data/local/tmp/u2.apk` 或已安装的 `com.github.uiautomator2`，端口取 `targets.uiautomator2.device_port`，默认 9008），通过 JSON-RPC `dumpWindowHierarchy` 复用常驻 UiAutomation 取 UI 树、`takeScreenshot` 取设备侧压缩 JPEG 截图，避免每次采集重新拉起 `uiautomator dump` 与 `screencap` PNG；真机实测取树约 1.7s → 0.2~0.4s、截图约 2.1s → 0.2s。设备缺少 u2.apk、服务启动失败、RPC 异常或配置 `targets.android.uiautomator2_resident=false` 时自动无感回退原 `uiautomator dump` + `exec-out screencap -p` 路径，配对证明与脱敏口径不变；空闲挂起/会话关闭/适配器释放时终止本适配器启动的服务并移除端口转发（外部已在运行的服务只借用不终止）。动画页面（视频/游戏）可能让 `uiautomator dump` 等待 idle：主 accessibility 取树单次预算为 6s（真机完整 dump 约 2.5s，留出滚动/动画余量），只有主通道确实失败或超时后才从 `dumpsys activity top` 的 View Hierarchy 生成兜底结构树（仅类名/bounds/resource-id/可点击可见标志）并在同一前台短时（8s）缓存，同时用最近一次完整无障碍层级的标签按资源 id/bounds 补齐展示文案——不会因为是动画页就主动改用原始 dumpsys 层级，界面元素列表始终以主 accessibility 树为准；缺结构的纯截图样本不会再让 FrameGate 抛异常或关闭会话，预览订阅刷新会续期 TTL 并在会话关闭/进入 Idle 后提示客户端自动重订阅恢复。
- **人工化输入**：顶层配置 `humanize` 默认 `true`。元素点击在控件范围内按动作种子确定性随机落点（保留内边距，极小控件退化中心，点目标保持精确）；滑动生成带弧度与轻微抖动的多点轨迹（默认按距离 10–24 段、11–25 个实际派发点）：Android ADB（常驻 u2 `swipePoints`）、uiautomator2、Appium/WDA（W3C 多段 `pointerMove`）、Playwright（鼠标/触摸多段移动）与 WebView CDP 支持多点曲线，uiautodev 与 iphone-control 仅支持端点手势时保留原直线滑动；旧版常驻服务不支持 `swipePoints` 时自动回退原 `input swipe`，不会丢失动作。滑动总时长按目标 `duration_ms` 校准：ADB/u2 按设备实测每步开销模型选择点数与每段步数（避免旧 5ms/步公式把 300ms 手势拉长到 1s 以上），Playwright/WebView 按绝对目标时刻节拍等待（扣除协议耗时），Appium 以 W3C 分段 duration 之和覆盖目标时长。设置 `humanize:false` 可恢复原始精确坐标/直线行为；也可在「环境配置 → 可编辑设置 → 模拟人工」中切换并保存，保存后持久化并立即热更新到全部适配器，无需重启插件。
- **AI 友好元素查找**：`auto_find_element` 在完整脱敏安全树中确定性模糊匹配，只返回少量紧凑候选、短 selector 与匹配原因；`auto_state` / `auto_query` 默认 `compact=true`，不把整棵树或冗长 XPath 塞给模型。
- **元素记忆可纠错、可跨渠道查询**：只保存安全稳定定位器，记录写入时的真实平台与 transport（旧记录缺省、context_hash 不变）；成功命中刷新候选并计数，连续失败软隔离；重新确认或显式回退成功即可恢复。敏感元素、坐标、ref、XPath/CSS 永不入库。工作台元素记忆支持“全部设备/终端”与 Android（ADB/uiautodev/uiautomator2）、iOS（Appium/WDA/uiautodev/iphone-control）、HarmonyOS、Web（Playwright）、WebView（CDP）渠道筛选、离线搜索、分页与带渠道列的 HTML/CSV/Excel/JSON 导出；MCP `auto_memory(action:"search")` 可无需在线目标查询全部渠道。
- **安全写入与退出**：本人有效租约、唯一 `cmd_id`、幂等命令账本、`ACTION_UNCERTAIN` 永不自动重放；结束时释放租约与控制附件。白名单为空时视为无限制（黑名单仍优先）；配置白名单后仅清单内条目允许，白名单内软件（或白名单为空）可直接安装/卸载，但仍受 `allow_install`/`allow_uninstall`、`allowed_apk_dirs` 与 APK 包名校验约束。高风险包/来源/共享写受策略约束，系统按键/导航键默认启用（可显式关闭）；白名单与系统键授权经 `auto_authorize` 用户显式确认后持久化并热生效，黑名单/脱敏不可放宽。
- **线性 DSL 用例与证据**：支持等待、断言、click/input/swipe/key 等动作、指标采集、步骤重试与脱敏证据包；报告记录每步耗时、错误码、元素记忆结果与可追溯时间线。动作步骤内置**智能等待**：派发后立即触发非配对快速采样，检测到界面变化并静默 `quiet_ms` 即在同一步骤内结束，无变化动作也不空等整个超时；快速采样在 ADB、uiautodev、uiautomator2 与 iOS Appium/WDA 上并行获取图像与 UI 树/窗口信息，并在剩余静默窗口不足以完成下一帧时避免重复触发采集，进一步缩短动作后等待并减少设备争抢。断言与查询复用实时可执行帧，不再重复等待数秒的配对静止帧。用例中显式设置的 `wait_stable` 等等待动作完整保留并照常执行。证据时间线的操作前截图会按图片像素坐标叠加已确认的点击落点或滑动路径（含滑动起止点、时长与双击次数）；人工化滑动的实际派发轨迹点会写入 `swipe.points`（映射到 `image_px`），详情页按这些实际点绘制折线与采样点，旧证据缺省 `points` 时保持原直线箭头；该叠加对 Android、Web（Playwright）与 WebView 等通道一致生效，并支持灯箱查看，操作后/失败截图与旧证据保持原样。操作后截图只接受动作派发完成之后启动采集的样本；滑动动作返回后会暂停后台配对采集并补采新样本，直到连续两帧基本稳定（允许不超过 2% 的像素变化（如时钟/光标/小动画）与不超过 5% 的安全树节点结构差异（如文本/计数/少量节点增删），不要求画面或安全树哈希完全一致），确保 `steps/NNN_after.jpg` 是滑动及跨页/惯性动画结束后的画面，而不是滑动进行中或动作前的旧画面；时间预算耗尽时取已采到的最新一帧。
- **工作台与任务**：设备总览、实时预览、结构树/元素检查、用例库、报告中心、元素记忆、定时计划、并发上限与安全策略；中英文切换，环境配置区分只读状态与可编辑项。详情页布局随会话实际可视区域自适应（高度读取宿主可视区/输入区变量，窗口、分屏、输入区变化时自动缩放预览图并保持独立滚动），「界面检查」模块位于预览可视区域下方；界面元素列表优先展示有文案的元素：可交互容器自身没有标签时会用其子节点文字合成展示标签并参与排序；位置大小完全相同的嵌套/重复节点会合并（同组有文案者优先，都有文案时优先可交互控件，其次更具体/更深者）；预览最多展示 2000 个去重元素与 2000 个结构节点，超出时显示截断计数提示。动画页元素结构连续稳定时即使没有静止帧也会逐元素签发 ref 并显示元素方框；当前台应用层级暂时取不到时不会回退展示其它应用/桌面的层级。
- **MCP 与依赖自检**：stdio / Host 挂载 MCP（DSH 内优先原生 `auto_*`，外部客户端用 MCP 前缀/按需加载，服务端可按 `tool_prefix` 改写工具名称与共用指引）；提供紧凑工具元数据、项目 Skill 与 `auto_doctor` / `dsh-autotest doctor`。`auto_setup_dependency(status)` 列出 ADB、uiautodev、uiautomator2、Appium、WDA、Playwright 与 iphone-control 的探测/许可状态与官方指引；`auto_doctor` / `dsh-autotest doctor` 只读检查运行时、Node SQLite、MCP SDK、ADB/iphone-control 命令、Playwright 模块、功能开关、生效安全策略与数据目录，不探测所有第三方服务。依赖安装、其他软件安装建议与启用/启动必须经 `auto_setup_dependency` 显式用户授权（DSH 原生审批对话框或 MCP pending+question→confirm(user_confirmed=true)），安装许可与启用许可分开记录，插件不自动下载/安装/启动软件。只有目标通道需要的依赖会阻断该通道：ADB 缺失仍可发现并操作 Web（Playwright）等其它通道目标。

## 环境要求与相关依赖地址

- Node.js `>=26.13.1`（内置 `node:sqlite`）
- pnpm `10.28.0`（开发与锁文件）
- DSH `^0.4.0-rc.1`（Host 插件、原生 `auto_*` 工具与客户端面板）
- 可选 peer：`@deepseek-ai/dsh-tools`、`playwright`
- Android 通道需要 ADB/uiautodev/uiautomator2 与可用设备/模拟器；Web 通道按需安装 Playwright 浏览器；iOS 通道需外部 Appium/WDA 服务，或配置 `targets.iphone_control` 并提供 `iphone-control` CLI 及其 CoreDevice daemon（见 iphone-control 项目平台要求）；HarmonyOS 通道经启用 harmony 驱动的 uiautodev 服务接入（hdc/uitest 由 uiautodev 管理）。

运行时关键依赖：`@modelcontextprotocol/server`（MIT）。

## 安装与部署

### 1. 安装 npm 包

```bash
npm install dsh-autotest
# 或使用 pnpm
pnpm add dsh-autotest
```

### 2. 在 DSH profile 中启用插件

```yaml
- insert:
    - id: dsh-autotest
      name: dsh-autotest
      config: {}
```

常用配置示例（按最小权限原则只开放需要的包与能力）：

```yaml
- insert:
    - id: dsh-autotest
      name: dsh-autotest
      config:
        features:
          target_explorer_ui: true
          mcp_bridge: true
        safety:
          allowed_packages:
            - com.example.android.notepad
        targets:
          uiautodev:
            enabled: true
            endpoint: http://127.0.0.1:33299
            backend: auto
          # iOS CoreDevice MCP 渠道（默认关闭，按需启用；命令需在 PATH 中或写绝对路径）
          iphone_control:
            enabled: false
            command: iphone-control
            args: ["mcp"]
            default_timeout_ms: 30000
```

启用后重载插件，确认 `auto_doctor` 或 `dsh-autotest doctor` 检查通过。

### 3. 部署 MCP

- **DSH 宿主**：配置 `features.mcp_bridge: true`，由宿主挂载 Streamable HTTP。
- **独立 stdio**：准备启用 `mcp_bridge` 的配置后运行：

  ```bash
  dsh-autotest mcp-serve --config ./dsh-autotest.config.json
  ```

  stdio 只输出 JSON-RPC；诊断写入 stderr。principal 按连接生成，不能从工具参数伪造。
- 把随包发布的 [项目 Skill](skills/dsh-autotest/SKILL.md) 加入 AI 可用技能目录，可显著减少试错和 token 消耗。

### 4. 部署自检

```bash
dsh-autotest doctor              # 人类可读检查表；必需依赖失败退出码 1
dsh-autotest doctor --json       # 结构化报告，适合 CI / 采集
dsh-autotest doctor --offline    # 跳过 adb 等外部命令
```

### 5. 无需 DSH 宿主：独立浏览器工作台

其他平台只需要 MCP 时不必启动 UI；需要图形工作台时可在任意本机终端运行：

```bash
dsh-autotest ui --config ./dsh-autotest.config.json --port 43110
# 打开 http://127.0.0.1:43110/
```

- 配置需启用 `features.target_explorer_ui=true`；不带 `--config` 时使用仅启用该功能的默认配置。
- 独立服务仅绑定 `127.0.0.1` / `localhost` / `::1`，拒绝非回环地址、跨源请求与 DNS rebinding，不向网络暴露。
- 页面使用随包发布的 React vendor 与真实客户端 bundle，不依赖 DSH 模块加载器、DSH 页面或 DSH 登录。
- API 复用同一 `ExplorerHttpHost`：连接鉴权、预览订阅、租约、受控动作、用例、报告、记忆、任务、计划与安全策略均为真实实现。
- `--data-dir <dir>` 隔离独立工作台数据；默认与 CLI 使用一致的插件数据目录；Ctrl+C 关闭服务并释放资源。
- `--json` 输出实际 URL/端口；`--port 0` 使用系统分配的空闲端口；`--host` 仅接受回环地址。

## 使用指南

### AI / MCP 推荐流程

```text
auto_targets → auto_attach → auto_state / auto_find_element(紧凑候选)
→ auto_lease → auto_act(稳定 cmd_id) → auto_case / auto_evidence
→ auto_lease(release) / auto_attach(detach)
```

| 需求 | 推荐工具 |
|---|---|
| 找控件 | `auto_find_element` 紧凑候选；不首选全树 |
| 看当前界面 | `auto_state(mode="auto")`，默认 compact |
| 无附件只读预览 | `auto_preview`；live 预览可带当前帧 `ref`，`stale=true`/`read_only` 元素不可执行 |
| 精确定位 / 断言 | `auto_query`、`auto_assert` |
| 保存或复用元素 | `auto_memory(remember/list/forget/search)`、`auto_act(memory_key + by)` |
| 受控写入 | `auto_lease` → `auto_act`；高风险需用户授权 |
| 安全策略授权 | `auto_authorize(scope=allow_package/allow_origin/enable_system_keys)`；需用户确认后热生效，黑名单/脱敏不可放宽 |
| 依赖安装/启用授权 | `auto_setup_dependency(status/consent/enable/request/confirm/cancel)`；安装许可与启用许可分开，必须用户显式确认；不自动安装/启动 |
| 回归用例 | 线性 DSL v1 → `auto_case` → `auto_evidence` |
| 定时计划 | `auto_schedule(list/save/enable/disable/run_now/delete)` |
| 性能与故障诊断 | `auto_metrics` / `auto_health` / `auto_local_ai_status`（启用时） |
| 依赖排障 | `auto_doctor(probe?)` / `dsh-autotest doctor` |

AI 使用注意：

1. 只操作已授权目标；写操作必须持本人租约；用户叫停、权限弹窗或租约丢失时立即停止。
   遇到 `package_not_allowed`、`origin_not_allowed`、`system_keys_disabled` 等策略拒绝时，不要换参数试探：调用 `auto_authorize` 向用户显式申请。在 DSH 中直接调用原生工具会弹出审批对话框；外部 MCP 客户端走 `pending request_id + question → 用户明确同意 → confirm(user_confirmed=true)`，未确认前策略不变；黑名单、通配来源与脱敏不能授权绕过。白名单为空时视为无限制（黑名单仍优先）；配置了白名单则只允许清单内且未被黑名单覆盖的条目。系统按键/导航键 `allow_system_keys` 默认启用，可显式关闭。
   对 ADB 依赖或其他软件/依赖的安装建议、启用/启动：先 `auto_setup_dependency(status)` 只读查看；真正要记录安装许可调用 `action="consent", dependency, mode="ai|self"`，要启用/启动调用 `action="enable", dependency`。原生 DSH 会弹审批对话框；MCP 无 UI 时返回 pending `request_id` 与 `question`，必须先向用户展示并取得明确同意，再 `action="confirm", request_id, decision="approve", user_confirmed=true`。安装许可不等于启用许可；插件不自动下载、安装或启动服务，也不修改 DSH 配置。
   DSH 内优先使用原生 `auto_*` 工具；`mcp__dsh_autotest__*` 属于 MCP 前缀/按需加载。若 `mcp__dsh_autotest__load_tools` 或未加载的 MCP 工具报 `unknown tool`，改用原生 `auto_*`，不要反复重试；并用 `auto_doctor` 确认加载的是最新版本而不是同名的旧安装包。
2. 输入文本不回显、不入证据；凭据、支付、发送内容等高风险写入必须由用户明确同意并使用专用测试账号。
3. `auto_find_element` 命中已有记忆时返回 `memory_keys`；持久化选择器优先 `test_id`/资源 `id`，不要把 frame-scoped ref 写入 DSL。
4. 失败时读取 `failed_step`、`error`、`memory`、健康与证据后修正，不盲重放不确定动作。

### CLI 运行用例

准备最小权限配置（例如仅允许备忘录测试包并启用 uiautodev）：

```json
{
  "safety": { "allowed_packages": ["com.example.android.notepad"] },
  "targets": {
    "uiautodev": { "enabled": true, "endpoint": "http://127.0.0.1:33299", "backend": "auto" }
  }
}
```

```bash
dsh-autotest run-case examples/cases/notepad-complex-readonly.dsl.json \
  --config ./dsh-autotest.config.json \
  --data-dir ./data \
  --evidence-root /absolute/path/outside/data
```

- `--evidence-root` 必须为独立绝对目录，不能与 `--data-dir` 重叠；
- 退出码：`0` 通过且证据完整；`2` 配置/参数错误；`3` 步骤或断言失败；`4` 基础设施/证据错误；`5` 取消；`1` 未预期内部错误。
- 内置示例覆盖首页冒烟、搜索链路、未登录边界、FakeAdapter 复杂回归与真机备忘录只读巡检。

#### 浏览器用例场景与离线演练场

仓库附带三个可离线复现的真实浏览器（Playwright）用例；工作台“用例库 → 内置任务模板”也提供同名模板，只对就绪的 Web 目标开放运行：

| 用例文件 | 覆盖能力 |
|---|---|
| `examples/cases/web-form-validation.dsl.json` | 表单必填校验与错误提示、`input` 与 `set_text` 替换文本、复选框、提交回显、动态节点移除/出现断言 |
| `examples/cases/web-search-catalog.dsl.json` | 搜索过滤、动态可见数量、`test_id` 定位收藏按钮、隐藏项不在安全树、收藏计数、清空搜索恢复 |
| `examples/cases/web-navigation-iframe.dsl.json` | 首页链接跳转、URL 断言、iframe `frame_path` 与 `switch_context` 切换/切回、内层与外层控件独立交互、再次导航 |

用内置离线演练场提供确定性页面（仅绑定回环地址，无外部资源/网络依赖）：

```bash
# 终端 A：启动演练场；默认 http://127.0.0.1:43179，可用 --port 覆盖
dsh-autotest web-playground
```

```json
{
  "safety": { "allowed_origins": ["http://127.0.0.1:43179"] },
  "targets": { "web": { "playwright": { "headless": true } } }
}
```

```bash
# 终端 B：运行任一浏览器用例（默认配置里的端口为 43179；如换端口请同步修改用例中的 URL）
dsh-autotest run-case examples/cases/web-form-validation.dsl.json \
  --config ./browser-case.json --data-dir ./data-web --evidence-root /absolute/path/evidence-web
dsh-autotest run-case examples/cases/web-search-catalog.dsl.json --config ./browser-case.json --data-dir ./data-web --evidence-root /absolute/path/evidence-web
dsh-autotest run-case examples/cases/web-navigation-iframe.dsl.json --config ./browser-case.json --data-dir ./data-web --evidence-root /absolute/path/evidence-web
```

- 演练场页面：`/`（首页与链接）、`/form`（必填/勾选校验与提交回显）、`/catalog`（搜索过滤与收藏计数）、`/frame`（含 `/frame-inner` 子 frame）。页面全部内联并带 CSP，不持久化数据。
- 受控输入文本属于会话秘密集合，安全树与证据中显示为 `[REDACTED]`；用例断言稳定标签、固定前缀与计数（例如“备注：”“内嵌已确认：”），不要断言刚输入的姓名或关键词。`element_not_exists` 只匹配已从树中移除的节点，正向可见性用 `element_visible`。
- `switch_context` 切换后，`auto_find_element`、`auto_query`、动作与断言默认沿用当前 frame 上下文（未切换时为 `["main"]`，显式 `frame_path` 仍优先覆盖），iframe 路径规范为 `["main","iframe-0"]`。
- 用例库中点击“运行浏览器模板”会按名称保存/更新内置模板到本地用例库，再对全部就绪 Web 目标创建真实任务并产出脱敏证据报告；运行前请先在终端启动演练场。

#### 自动留痕与报告位置

- **用例报告**：通过 `auto_case`、工作台用例/任务、计划或 CLI `run-case` 执行的每个真实用例都会写入插件 StateStore 的 `case_runs`，并在证据根目录生成 `report.json`/`manifest.json`/`summary.md` 与步骤附件；工作台“报告中心/用例库最近执行”读取同一份数据。数据目录优先级为 `DSH_AUTOTEST_DATA_DIR` > `$DSH_PROFILE_DIR/data/dsh-autotest`（DSH profile 缺省）> `$DSH_HOME/data/dsh-autotest` > `~/.dsh/data/dsh-autotest`；证据根为 `evidence.root_dir` 或 DSH 工作区下的 `automation-evidence/<case_id>/`。
- **动作留痕**：`auto_act`、Explorer 设备操作、用例步骤等所有受控写动作都会进入命令账本并自动追加 `audit_records` 审计：`command.accepted` 与 `command.applied`/`failed`/`uncertain`/`cancelled_before_dispatch`（只记录动作、结果、耗时、目标/租约/命令 ID、输入长度、来源 origin、包名等安全投影，不写输入原文、选择器值、URL path/query 或输出）；用例追加 `case.started`、`case.finished`、`evidence.completed`/`incomplete`。Android 设备终端（`action:"terminal"`）与内嵌浏览器调试输入（`action:"browser_debug.*"`）同样自动留痕。
- **通道一致性**：Android ADB / uiautodev / uiautomator2、iOS Appium/WDA / uiautodev / iphone-control、HarmonyOS uiautodev、Web Playwright、WebView CDP 共用 `ActionService`/`CaseService`/`StateStore`，审计按 `target_id` 关联真实通道，不存在按 transport 分叉的旁路。审计写入失败只降级健康（`AUDIT_DEGRADED`），不回滚已发生的动作或已生成的报告；`audit_records` 为追加写、独立保留（30 天/30000 行上限）。
- **隔离测试与真实运行**：自动化测试/E2E 使用临时 `data_dir`/`evidence_root` 并在结束时清理，属于隔离环境，不会出现在你的工作台；请不要把真实运行的 `--data-dir` 指向临时目录后删除。真实插件运行、MCP 工具与未显式覆盖数据目录的 CLI 都会落在上述默认位置。

### 工作台

AutoTest 面板提供设备总览、实时镜像、受控操作、结构树/元素检查、用例库、报告与时间线、元素记忆、任务队列、定时计划、环境配置与安全策略。界面支持跟随 DSH / 跟随系统 / 简体中文 / English；环境配置将只读运行状态与可编辑设置分区展示，并可在“模拟人工”卡片中开关人工化输入（保存后立即生效并持久化）；隔离记忆会显示原因并支持“重新确认定位器”。

点击左上角 **AutoTest 品牌区**可打开项目文档（项目介绍、API、MCP 说明），不占用侧边导航项。用例库、报告中心、元素记忆支持单条/当前列表批量导出；报告导出与 HTML 分享包含报告摘要、具体步骤、证据时间线与附件清单。

## 其他 AI 客户端接入（MCP + Skill）

除 DSH 插件外，可用 `integrate` 为项目生成对应客户端的 MCP 配置与 `dsh-autotest` Skill，自动启用 `features.mcp_bridge=true`、生成 `.dsh-autotest/config.json`，不会修改用户全局配置：

```bash
dsh-autotest integrate --list
dsh-autotest integrate claude codex opencode workbuddy qoder hermes reasonix pi
dsh-autotest integrate claude --launcher bin   # 已全局安装 dsh-autotest 时优先直接调用
```

| 客户端 | 项目级 MCP 配置 | Skill 位置 |
|---|---|---|
| Claude Code | `.mcp.json` | `.claude/skills/dsh-autotest/SKILL.md` |
| Codex | `.codex/config.toml` | `.agents/skills/dsh-autotest/SKILL.md` |
| WorkBuddy | `.workbuddy/mcp.json` | `.workbuddy/skills/dsh-autotest/SKILL.md` |
| OpenCode | `opencode.json`（`mcp` local server） | `.opencode/skills/dsh-autotest/SKILL.md` |
| Qoder | `.mcp.json` | `.qoder/skills/dsh-autotest/SKILL.md` |
| Hermes | `.hermes/config.yaml`（`mcp_servers`） | `.hermes/skills/dsh-autotest/SKILL.md` |
| Reasonix | `.mcp.json` | `.reasonix/skills/dsh-autotest/SKILL.md` |
| Pi Coding Agent | `.mcp.json`（配合 pi-mcp-adapter） | `.pi/skills/dsh-autotest/SKILL.md` |

- 默认用 `npx -y dsh-autotest@<version> mcp-serve --config .dsh-autotest/config.json` 启动 stdio MCP；`--launcher bin` 使用全局 `dsh-autotest`。
- 多个客户端共享 `.mcp.json` 时只写入一份且保留已有其他 MCP server；已存在的 TOML/YAML/非本项目 Skill 默认拒绝覆盖，确认后用 `--force`。
- 重复执行幂等，相同文件报告 `unchanged`；`--json` 可供脚本消费，`--root <dir>` 可预生成到指定项目目录。
- 配置生成后请在对应客户端中信任项目、按需启用 MCP/Skill，并先调用只读的 `auto_doctor` 或 `auto_find_element` 验证连接。各平台版本路径可能变化，以对应客户端当前文档为准。

## 本地开发

```bash
pnpm install --frozen-lockfile
pnpm verify                 # typecheck + lint + format + coverage + build
DSH_AUTO_PERF=1 pnpm test:performance
DSH_AUTO_E2E=1 pnpm test:e2e
```

`pnpm verify` 是发布前门禁；其他门控套件见 `package.json` scripts。

## 打包与发布

```bash
pnpm clean:dist
pnpm build
npm pack                    # prepack 自动清理、构建并生成 dsh-autotest-<version>.tgz
node scripts/npm-pack-contract.mjs pack-list.txt
```

- `.github/workflows/ci.yml`：push/PR 执行验证、打包、契约校验并上传 tarball 与覆盖率 artifact。
- `.github/workflows/ci.yml` 的 `release` job：`main` 分支 push 或手动 `workflow_dispatch` 且 `verify-and-pack` 成功后，生成发布说明、创建/复用 annotated `v<version>` 标签、创建或更新 GitHub Release，并在该版本尚未上 npm 时发布；已存在同版本则跳过 npm 发布。
- 发布前在仓库 Secrets 配置 `NPM_TOKEN`；标签与发布均使用 `package.json` 的 version。
- 发布包仅包含运行时 `dist`、配置补丁、locale、图标、项目 Skill、双语 README、LICENSE、展示图片、声明与 `package.json`；不包含源码、测试、覆盖率、test-results、source map。

## 问题反馈与贡献

- **提交 Issue**：<https://github.com/iguowz/dsh-autotest/issues>
- **安全漏洞**：请通过仓库私密安全报告渠道反馈，不要在公开 Issue 中粘贴 Token、Cookie、账号、真实设备截图或未脱敏证据。
- 提交前请先运行 `dsh-autotest doctor --json`，并附上：最小复现步骤、期望/实际行为、Node 与包版本、操作系统/设备型号/传输通道、脱敏后的错误码与 `safe.details`。
- 真实设备问题请注明是否启用 uiautodev/yadb、ADB 版本、是否已授权包名；不要粘贴原始 UI 树或真实凭据。
- 欢迎 PR：保持现有架构与最小权限边界，新增/修改代码须有测试与文档；运行 `pnpm verify`，涉及采集/查找性能时补充性能门禁结果。

## 感谢

感谢 [DeepSeek Harness](https://github.com/deepseek-ai) 提供插件宿主与工具协议，感谢 Model Context Protocol、Playwright、uiautodev、uiautomator2、Appium/WDA 等开源社区，以及所有提交测试反馈、真机验证与改进建议的使用者。项目中的受控写入、可追溯证据与 AI 精简交互离不开这些开源生态与真实场景反馈。

## 打赏支持

如果这个项目对你有帮助，可以自愿打赏支持维护。打赏完全自愿，不影响功能、许可证、问题处理或支持优先级。

<p align="center">
  <img src="assets/readme/donation.jpg" alt="iguowz 的赞赏码" width="360">
</p>

## 许可证声明

[MIT](LICENSE)。
