---
name: dsh-autotest
description: 使用 dsh-autotest MCP 驱动 Android、iOS、HarmonyOS、Web 或 WebView 目标时加载。涵盖各渠道能力边界与操控、精简元素查找、租约与安全退出、元素记忆纠错、线性 DSL 用例、证据核验与低 token 操作规范。
---

# dsh-autotest 安全操作技能

## 何时使用

需要发现设备或浏览器、观察实时界面、查找/点击/输入元素、运行 UI 用例或读取自动化证据时使用本技能。单步查询也遵循“先只读、后写入；先定位、后授权”的顺序。

## 不可越过的责任边界

0. **依赖必须先询问用户**：ADB 是全局必需依赖。`auto_targets`/`auto_case` 等返回 `ADAPTER_UNAVAILABLE`（`dependency_consent_required` / `dependency_install_required` / `dependency_declined`）时，先调用 `auto_doctor` 与 `auto_setup_dependency(action="status")` 查看缺失项、许可状态和指导。
   - 用简洁表格告知用户：缺什么、为什么需要、属于必需还是平台推荐（Android 推荐 uiautodev/uiautomator2/Appium；iOS 推荐 uiautodev/Appium/WDA；HarmonyOS 推荐 uiautodev；浏览器推荐 Playwright），并给出三个明确选项：**允许 AI 协助安装 / 我自己安装 / 拒绝**。
   - **安装建议/许可与启用许可都必须由用户显式授权**：`status`/`auto_doctor` 返回的指引只是只读建议，不等于授权；在获得明确同意前，绝不运行任何下载、包管理器或安装命令，不启动任何服务，不修改适配器开关或 DSH 配置。插件本身从不下载、安装、启动或启用外部软件，`auto_setup_dependency` 只记录用户许可。
   - **授权流程**：在 DSH 中直接调用原生 `auto_setup_dependency(action="consent", dependency="adb", mode="ai|self")`（安装许可）或 `auto_setup_dependency(action="enable", dependency="uiautodev")`（启用/启动许可），会弹出真正的用户审批对话框，只有用户点击“允许”才记录对应许可；MCP/无 UI 客户端则得到 `pending_user_confirmation` 的 `request_id` 与 `question`，必须先把问题展示给用户并取得明确允许，再 `auto_setup_dependency(action="confirm", request_id="...", decision="approve", user_confirmed=true)`；agent 不得自行假设同意或自行确认。也可先 `action="request"`（配 `intent="install|enable"`）仅创建 pending，`action="cancel"` 取消。
   - 用户同意 AI 协助（`mode="ai"`，已获安装许可后）：AI 才可在插件外按官方安全指引安装并验证，不修改无关系统配置；完成后调用 `auto_doctor`/`auto_setup_dependency(action="status")` 复核，仍不可用就如实报告，不伪造 ready。用户选择自行安装用 `mode="self"`，只给出手动步骤，等待用户完成后验证。
   - **启用/启动独立授权**：即使已同意安装，启用或启动外部服务/适配器前还必须获得启用许可（`auto_setup_dependency(action="enable", dependency="...")` 原生审批，或 MCP pending + confirm）。许可后由用户或 AI 在插件外启动/启用并重新检测；`status` 的 `actions` 在没有启用许可时只会给出 `authorize_enable`，不会把启动当作已授权。
   - 用户拒绝：在用户明确拒绝后记录 `auto_setup_dependency(action="decline", dependency="...", user_confirmed=true)`，并说明哪些功能不可用；之后不要反复询问或绕过，仅当用户主动改口才 `clear`/重新确认。ADB 被拒绝时所有自动化功能不可用。

1. **先确认目标**：只操作 `auto_targets` 返回且用户指定/授权的设备、应用或 origin；范围内操作优先。
2. **写操作必须持租约**：`auto_act` 的 click/input/set_text/swipe 等写入先 `auto_lease(acquire)`，命令使用稳定且唯一的 `cmd_id`。租约属于当前 MCP 调用方，不借用、不伪造 `principal`。
3. **只读不必租约**：`auto_state`、`auto_find_element`、`auto_query`、`auto_wait_stable`、`auto_evidence` 可直接执行，但仍需 `auto_attach`。
4. **高风险必须由用户明确授权**：账号登录、支付、发送消息/评论/弹幕、删除数据、越出白名单、共享租约。APK 安装/卸载遵循环境白名单策略：白名单为空时视为无限制（黑名单仍优先）；配置白名单后仅清单内软件（未被黑名单覆盖）可安装/卸载，白名单内软件无需额外授权。不要用测试名义绕过；不确定时停下来向用户说明影响和回退办法。
   - **安全策略授权走 `auto_authorize`**：遇到 `package_not_allowed`、`origin_not_allowed`、`system_keys_disabled` 时不要更换参数试探。调用 `auto_authorize(scope="allow_package", package="...", platform="android|ios|harmony")`、`auto_authorize(scope="allow_origin", origin="http(s)://...")` 或 `auto_authorize(scope="enable_system_keys")`；在 DSH 中原生工具会弹出真正的审批对话框，用户点击“允许”后才持久化并立即热生效。MCP/无 UI 客户端会得到 `pending_user_confirmation` 的 `request_id` 与 `question`，必须先把问题展示给用户并取得明确同意；随后 `auto_authorize(action="confirm", request_id="...", decision="approve", user_confirmed=true)`（或 `ask_user_question` 取得同意后确认），agent 不得自行假设同意。黑名单、通配来源、脱敏与通道能力约束不可通过授权放宽；`action="status"` 只读当前策略，`action="request"` 只创建 pending，`action="cancel"` 可取消。**白名单为空时视为无限制，黑名单仍优先**；配置了白名单则只允许清单内且未被黑名单覆盖的条目，此时对已允许的包/来源申请会返回 `already_allowed`，不会收紧为仅该项白名单。
   - **工作台浏览器远程调试**：直接打开本机可视 Playwright 浏览器（不需要写租约），其初始 URL、`goto` 与页面内 document 导航同样受 `allowed_origins` 策略约束（白名单为空=无限制，黑名单优先；`about:blank` 始终允许）；被拒绝时按 `origin_not_allowed` 说明原因并让用户授权来源。
5. **保留人的退出与纠错能力**：
   - 用户说停、页面出现意外账号/支付/权限弹窗、租约丢失或被其他调用方占用时立即停止写入，返回明确状态和已完成动作，不自动重放 `ACTION_UNCERTAIN`。
   - 任务失败后先读步骤错误与证据，不盲目重试有副作用的动作；可回退的只读场景优先。
   - 操作结束或用户要求退出时，`auto_lease(release)` 释放租约并按需 `auto_attach(detach)` 释放控制附件；不要在后台偷偷继续。
   - 共享租约仅在用户明确同意时使用，并提示并发写入冲突风险。
   - 工具未注册、ADB/Playwright 不可用或可选能力未启用时，先调用只读 `auto_doctor(probe?)` 或让用户运行 `dsh-autotest doctor`，按检查表解释缺什么；不要猜测依赖、绕过白名单或自行安装第三方包。

## 渠道能力矩阵与操控差异

不要假设所有渠道都支持同一动作。先看 `auto_targets` 返回的 `kind`、`transport`、`capabilities` 与 `alternate_transports`；未声明的能力会返回 `CAPABILITY_UNSUPPORTED` / `INPUT_UNSUPPORTED`，应如实汇报或选择同一设备已授权的其它通道，不能绕过安全策略。

| 渠道 | kind / transport | 接入要点 | 常用操控 | 明确限制 |
|---|---|---|---|---|
| Android ADB | `android` / `adb` | `adb devices` 已授权；`targets.android.adb_path`；前台包在 `safety.allowed_packages`（白名单为空=无限制，黑名单优先；配置白名单后仅清单内条目允许） | `click`/`swipe`/`input`/`set_text`/`key`/`home`/`back`/`launch`/`install`/`uninstall` | `install` 需 `allow_install`、`allowed_apk_dirs` 且仅 `.apk`，白名单内/无限制时可直接安装；`uninstall` 需 `allow_uninstall`，按相同白名单策略；纯 ADB 输入仅 ASCII，`set_text` 需配置增强输入通道 |
| Android uiautodev | `android` / `uiautodev` | `targets.uiautodev.enabled=true`；`backend:auto` 优先 yadb、失败回退 a11y；同一设备可能与 ADB 合并，仍需某通道时显式 `transport` | `click`/`swipe`/`input`/`set_text`/`key`/`home`/`back`/`launch` | 不支持 `install`/`uninstall`/`navigate`/`switch_context`；慢树优先 `backend:auto`，找元素先用 `auto_find_element` 避免拉全树 |
| Android uiautomator2 | `android` / `uiautomator2` | `targets.uiautomator2.enabled=true`，设备上的 uiautomator2 服务可达 | `click`/`swipe`/`input`/`set_text`/`key`/`home`/`back`/`launch` | 不支持 `install`/`uninstall`/`navigate`/`switch_context` |
| iOS Appium/WDA（或 uiautodev iOS 平台） | `ios` / `appium`（或 `uiautodev`） | `targets.ios.enabled=true`；外部 Appium/WDA 服务；`allowed_packages` 填 bundle id；`/status` 实测能力决定 `key_events`/`launch` 是否可用 | `click`/`swipe`/`input`/`set_text`；`key`（`enter`/`delete`/`tab`/`escape`）与 `launch` 仅在 probe 声明后可用 | 不支持 `home`/`back`/`install`/`uninstall`/`navigate`/`switch_context`；能力未声明时不要重试或伪造成功，报告实际能力 |
| HarmonyOS（uiautodev harmony） | `harmony` / `uiautodev` | `targets.uiautodev.enabled=true`，uiautodev 服务启用 harmony 驱动（hdc/uitest）；`auto_targets(platform="harmony")` 只列鸿蒙；`allowed_packages` 填 HarmonyOS 包名 | `click`/`swipe`/`input`/`set_text`/`key`（`enter`/`delete`/`tab`/`escape`/`volume_up`/`volume_down`）/`home`/`back`/`launch` | 不支持 `install`/`uninstall`/`navigate`/`switch_context`；`xpath`/`css` 定位器不支持；控制占用（presence）与 Android 一样需独占；启动可只传 `package`，由 uiautodev 解析 ability |
| Web（Playwright） | `web` / `playwright` | 安装 Playwright 与浏览器；`allowed_origins` 需匹配当前页面与导航目标 origin（`about:blank` 除外；白名单为空=无限制，黑名单优先） | `click`/`swipe`/`input`/`set_text`/`key`（`enter`/`delete`/`tab`/`escape`）/`navigate`/`switch_context` | 不支持 `home`/`back`/`launch`/`install`/`uninstall`；`navigate` 仅 http/https 且无 userinfo；CSS/XPath 定位器可用，优先 `auto_find_element` |
| Android WebView | `webview` / `cdp` | 应用开启 WebView 调试、`targets.android.webview_cdp=true`；需满足宿主包与页面 origin 策略（白名单为空=无限制，黑名单优先）；白名单为空时按运行中 WebView 调试 socket 发现 | `click`/`swipe`/`input`/`set_text`/`key`（仅 `enter`/`delete`/`tab`/`escape`）/`navigate`/`switch_context` | 不支持 `home`/`back`/`launch`/`install`/`uninstall`；页面来源未知或不满足允许策略时会被拒绝 |

- 应用包/bundle/包名必须满足 `safety.allowed_packages`（及其终端黑白名单）：**白名单为空时视为无限制，黑名单仍优先**；配置了白名单则只放行清单内且未被黑名单覆盖的条目。Web 同理：`allowed_origins` 白名单为空=无限制，黑名单优先。系统键与导航键 `key`/`home`/`back` 默认启用（`safety.allow_system_keys=true`，可显式设为 false 关闭）；被拒绝时用 `auto_authorize` 向用户申请授权，不要改参数绕过。
- `install`/`uninstall` 只属于 Android ADB 通道；在同一设备同时有 ADB 与 uiautodev 时，可用 `auto_targets(transport="adb")` 或 `alternate_transports` 选择正确通道，不要把 uiautodev 目标当成可安装。
- HarmonyOS 与 iOS 真机能力差异大：先以 `auto_targets` 的 `capabilities`、`auto_state` 结果与实际返回码为准；不要向模型或用户声称未声明/未实测的能力已可用。
- 性能建议：慢通道（uiautodev 大页面、iOS）优先 `auto_find_element`/`compact=true` 限定范围，避免重复拉全树；等待页面变化用合理 `timeout_ms`，视频/动画页不要强制等待整页静止。各通道默认超时按 transport 读取配置（`targets.uiautodev.default_timeout_ms`、`targets.uiautomator2.default_timeout_ms`、`targets.android/web/ios.default_timeout_ms`）。

## 低 token 工作流

**工具发现**：在 DSH 会话中优先直接调用原生 `auto_*` 工具（如 `auto_targets`、`auto_state`、`auto_authorize`），无需 `mcp__` 前缀；`mcp__dsh_autotest__*` 是外部 MCP 客户端/按需加载目录使用的名称。仅当系统提示明确列出且当前工具列表包含 `mcp__dsh_autotest__load_tools` 时才按需加载；若它或未加载的 `mcp__dsh_autotest__auto_state` 返回 `unknown tool`，不要重试该 MCP 名称，直接使用对应原生 `auto_*` 工具。插件运行时版本应为工作区最新版（`auto_doctor` 查看 version），不要被同名旧包遮蔽。

### 1. 发现与连接

`auto_targets` → `auto_attach(target_id)` → 必要时 `auto_wait_stable`。

不要把整棵 UI 树作为第一步；先用摘要/关键词定位。`auto_health` 只在异常时检查，不要每步轮询。

### 2. 找元素

优先 `auto_find_element`：

```json
{"target_id":"<id>","query":"顶部的搜索按钮","actionable_only":true,"limit":5,"timeout_ms":15000}
```

- 它只在脱敏安全树中做确定性过滤/中文模糊匹配，默认排除隐藏、零面积节点；结果至多 10 个紧凑候选，无 xpath/css。
- 用 `ref` 执行当前帧动作；需要持久化时使用候选 `selector`，并先用 `auto_query` 验证唯一/可见，绝不把 frame-scoped `ref` 写进 DSL。
- 候选太多时缩小 query、指定 `role` 或 `actionable_only:true`；结果为空先查 `auto_state(mode="auto")` 是否无有效静止帧。
- 纯语义/抽象描述才用 `auto_summarize` 作为本地小模型或规则兜底，得到建议后必须用 `auto_find_element`/`auto_query` 确认，不能直接授权写操作。
- `auto_state` / `auto_query` 默认 `compact=true`；只有调试定位元数据才 `compact:false`。树默认 `tree_filter:"actionable"`，不要为找单个按钮拉取全树。

### 3. 元素记忆（成功与失败反馈）

- 查找结果上的 `memory_keys` 是当前帧可复用提示，只读，不增加计数。
- 需要教学时：

```json
{"action":"remember","target_id":"<id>","memory_key":"bili.home.search_entry","by":{"type":"id","value":"tv.danmaku.bili:id/expand_search"}}
```

  `memory_key` 使用稳定 ASCII 语义键；只保存唯一、可见、可点击/可输入、非敏感元素。只有安全树中的稳定定位器会持久化，`ref`、坐标、XPath/CSS、敏感文本永不入库。
- 动作可同时给 `memory_key` 与 `by`：只有命令终态 applied 成功后才保存/刷新或命中计数；适配器失败、结果不确定、策略拒绝不计命中也不计 miss。
- 纯记忆定位失败 `element_memory_miss` 会增加 `misses`；连续 3 次后软隔离，返回 `element_memory_stale` 且不派发。不要反复盲试。
- 纠错：重新 `auto_find_element`，用显式 `by` + 同一 `memory_key` 成功一次，或再次 `auto_memory(action="remember")`，会更新候选并清零失败；也可 `auto_memory(list/forget)` 查看或删除。列表默认不返回候选值/原始敏感文本。
- 跨渠道查询：`auto_memory(action="search", kind?, transport?, terminal?, query?, limit?, offset?)` 不需要 `target_id` 或在线附件，可只读查询所有已持久化记忆（Android ADB/uiautodev/uiautomator2、iOS Appium/WDA/uiautodev、HarmonyOS、Web Playwright、WebView CDP），返回带 `context.kind/transport/terminal` 的条目与 `facets` 渠道计数，不改变 hits/misses；`list/remember/forget` 仍要求已 attach 的目标。工作台“元素记忆”页选择“全部设备/终端”或对应渠道/通道后，可跨终端搜索并导出 HTML/CSV/Excel/JSON（导出包含 kind、transport、terminal、context_hash、created_at 列）；跨渠道删除可仅给 `memory_key` + `context_hash`，新增/编辑仍需选择具体目标以校验终端归属。
- 原生页面没有 URL/title 页面身份时，不要依赖纯 role/text 自动隐式复用；优先稳定 id。

### 4. 执行动作

- 先申请独占租约 `auto_lease`：

```json
{"action":"acquire","target_id":"<id>","mode":"exclusive","ttl_ms":120000}
```

- 执行：

```json
{"target_id":"<id>","lease_id":"<lease>","cmd_id":"task-001-tap-search","action":"click","by":{"type":"ref","value":"e7-16"},"wait":{"stable":true,"quiet_ms":800,"timeout_ms":30000}}
```

- 坐标点击使用 `by: {"type":"point","x":540,"y":750}`（`x`/`y` 为 `capture_px` 数值）；point 定位器不接受 `value: "540,750"` 形式。

- `cmd_id` 在重试同一命令时保持不变以获得幂等回放；参数变化必须用新 cmd_id。**不确定结果永不自动重放**，先观察页面/命令账本再人工决定。
- 输入文本不会回显或进入证据；不要把密码或验证码写进 `memory_key`、用例名称或日志。
- 元素暂未出现可交给工具等待；若超时，先读健康/状态再缩小范围，不无限延长超时。

### 5. 生成与运行用例

用例为线性 DSL v1：只允许 `steps`，无变量、条件、循环、脚本。

1. 先以只读断言开始；写操作必须已有用户授权，并在用例内使用稳定定位器或 `memory_key`。
2. 每个 click/input/set_text 的等待按页面实际设置 `wait.stable=true`、`quiet_ms≈800`、足够 `timeout_ms`（慢 Android 设备约 30000–35000ms）。视频/动画页不要等待整页静止，改用具体断言或只读预览。
3. 持久化选择器优先顺序：`test_id`/资源 `id` > `accessibility_id` > 稳定 role+name > 短文本；坐标、ref、xpath/css 不作为记忆或长期定位器。
4. 证据建议 `screenshots:"each_step"`（关键流程）、`structures:"on_failure"`、`metrics:true`；只读/短流程可关闭截图以减 token 与磁盘。
5. 运行前先校验 DSL；失败时读 `failed_step`、步骤 `error`、断言 `reason`、`memory` 与证据修正，不盲目重跑写步骤。
6. 读取步骤 `memory` 与顶层 `memory_summary`：`hits/saved/refreshed` 只表示定位器复用成功；后续断言失败不会回滚此前成功，只有记忆定位失败才计入 `misses`。
7. 浏览器（Web/WebView）场景：
- 页面跳转用 `navigate`（目标 origin 需满足 `safety.allowed_origins` 策略：白名单为空=无限制，黑名单优先；配置白名单后需在清单中，不要依赖弹窗/新标签页）；iframe 使用规范 `frame_path`（顶层 `["main"]`，首个子 frame `["main","iframe-0"]`），可用 `switch_context` 切换当前上下文；**切换后动作与断言默认沿用该上下文**，显式 `frame_path` 仍优先覆盖。切回 `["main"]` 后再操作外层控件。
   - 输入的文本会进入会话秘密集合并在安全树/证据中替换为 `[REDACTED]`；断言回显时只匹配稳定标签、固定前缀或计数（例如“备注：”“内嵌已确认：”），不要用刚输入的姓名/关键词做期望文本。需要验证隐藏/移除状态时，优先选择动态移除节点（`element_not_exists` 只匹配不存在，隐藏但仍在 DOM 的节点仍存在）；正向可见性用 `element_visible`。
   - 内置离线演练场与真实用例：`dsh-autotest web-playground` 提供 `/form`、`/catalog`、`/frame`；对应 `examples/cases/web-form-validation.dsl.json`、`web-search-catalog.dsl.json`、`web-navigation-iframe.dsl.json`，以及工作台“用例库 → 内置任务模板”的三个 Web 模板（仅对就绪 Web 目标运行，首次运行会保存/更新到用例库并走任务队列与证据链）。先启动演练场（默认 `http://127.0.0.1:43179`）并配置允许的 origin；不需要外部网络。
   - 浏览器交互写操作优先 `wait.stable=true`、较小的 `quiet_ms`（静态表单约 150–300ms）与足够 `timeout_ms`；视频/动画页面不强制整页静止。`test_id`/唯一 `id` 优先于 role+name 和文本。

### 6. 证据与汇报

- 用 `auto_evidence(case_id, limit)` 读取完整性校验后的脱敏证据；不要整包重复转述日志/截图或输出原始安全树。
- 通过本插件/MCP 的受控动作与用例会自动留痕：`auto_act`/Explorer 动作写入命令账本并追加 `command.accepted`、`command.applied`/`failed`/`uncertain`/`cancelled_before_dispatch` 审计；`auto_case`/工作台任务写入 `case_runs`、证据文件，并追加 `case.started`、`case.finished`、`evidence.completed`/`incomplete` 审计。Android 设备终端与内嵌浏览器调试动作也分别以 `action:"terminal"`、`browser_debug.*` 记录。通道（Android ADB/uiautodev/uiautomator2、iOS Appium/uiautodev、HarmonyOS uiautodev、Web/WebView）都经过同一核心，不因 transport 不同而漏记。
- 留痕落在插件 StateStore（DSH 下通常为 `~/.dsh/data/dsh-autotest/automation/state.sqlite3` 的 `commands`/`case_runs`/`audit_records`）与用例证据根目录（DSH 工作台默认 workspace 的 `automation-evidence/<case_id>/`）。只用于隔离测试的临时 `--data-dir`/`--evidence-root` 在执行后删除时，工作台自然不会出现这些报告；真实运行请使用默认数据目录并保留证据根。审计写入失败会把健康标记为 `AUDIT_DEGRADED` 而不回滚已发生的动作/报告。
- 向用户汇报：目标与范围、关键步骤结果、失败码/原因、可恢复建议、租约是否已释放、是否还有未运行步骤。避免只贴大段 JSON。
- 对不确定/失败保留证据与状态，不把失败改写成通过；部分完成要明确说明。

### 7. 定时计划与 AI 协作

- 仅当宿主启用 `features.target_explorer_ui=true` 时定时任务服务可用；未启用时 `auto_schedule` 返回 `CAPABILITY_UNSUPPORTED`，不得假装已创建计划。
- `auto_schedule(action="list")` 查看紧凑计划摘要、下次执行/上次状态；创建或修改用 `save`，新建需 `name/rule/source`，更新用 `schedule_id` 可局部修改。
- `enable/disable` 暂停或恢复（禁用会清空下次执行时间）；`run_now` 只是立即入队一次，不改变计划启用状态；`delete` 建议带 `expected_revision` 防并发覆盖。
- 规则为 `daily` 或 `weekdays` + `hour/minute`；来源只允许 `preset:"smoke"` 或仍存在的用例定义 `definition_id`。不要创建过期、补跑或未经用户确认的高风险计划。
- AI 能管理计划不等于获准操作设备；实际执行仍由任务内用例遵循租约、安全策略与证据边界。删除/禁用前向用户说明影响范围，失败时保留返回的稳定原因码。

## 速查表

| 需求 | 首选工具 | 避免 |
|---|---|---|
| 找控件 | `auto_find_element`（紧凑候选） | 直接拉全树、频繁 `auto_query` |
| 看当前页面 | `auto_state(mode="auto")` 默认 compact | 无脑 `include_tree` |
| 语义兜底 | `auto_summarize` 后复核 | 把模型建议直接当授权 |
| 保存元素 | `auto_memory(remember)` / 首次 `auto_act(memory_key+by)` | 保存坐标/ref/xpath/敏感值 |
| 写动作 | `auto_lease` → `auto_act` 稳定 cmd_id | 无租约写入、重放不确定命令 |
| 可重放回归 | `auto_case` 线性 DSL | 脚本/循环、把当前 ref 写进 DSL |
| 核验结果 | `auto_evidence` + 步骤 memory/error | 伪造成功、隐藏冲突/失败 |
| 定时计划 | `auto_schedule(list/save/enable/disable/run_now/delete)` | 绕过任务校验、伪造已创建 |
| 退出 | `auto_lease(release)`、`auto_attach(detach)` | 后台继续控制用户设备 |
