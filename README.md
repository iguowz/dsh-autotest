# dsh-autotest

**简体中文** | [English](README.en.md)

DSH 宿主侧直驱的多通道 UI 自动化插件与工具集，覆盖 Android、Web、WebView 与可选 iOS 目标。提供受控写入、租约、断言、线性 DSL 用例、脱敏证据、元素记忆、任务队列/定时计划，以及桌面工作台。

## 项目展示

界面支持简体中文 / English，并可跟随 DSH 或系统语言。

| 设备总览与任务分发 | 远程调试与受控操作 |
|:---:|:---:|
| ![设备总览](assets/readme/workbench-overview.png) | ![设备详情与受控操作](assets/readme/workbench-detail.png) |
| **测试任务队列与实时进度** | **环境配置（English，只读状态与可编辑设置分区）** |
| ![测试任务](assets/readme/workbench-tasks.png) | ![英文环境配置](assets/readme/workbench-settings-en.png) |

## 安装与启用

```bash
npm install dsh-autotest
```

在 DSH profile 中启用插件：

```yaml
- insert:
    - id: dsh-autotest
      name: dsh-autotest
      config: {}
```

必需环境：Node.js `>=26.13.1`、pnpm `10.28.0`。`@deepseek-ai/dsh-tools` 与 `playwright` 为可选 peer 依赖，按需安装。

## 入口

- **DSH 插件**：`dsh-autotest`，加载 `cordis.patch.yml` 与客户端 bundle。
- **MCP**：`dsh-autotest mcp-serve`（stdio；`features.mcp_bridge=true`），或在 DSH 插件配置 `mcp_bridge:true` 使用宿主挂载的 Streamable HTTP。
- **CLI 用例**：`dsh-autotest run-case <case.json>`。
- **AI 操作规范**：随包发布 `skills/dsh-autotest/SKILL.md`。
- **依赖自检**：`dsh-autotest doctor` 检查 Node、SQLite、MCP SDK、可选 peer、ADB 与配置能力；MCP 暴露只读 `auto_doctor(probe?)`。

## AI 快速流程

```text
auto_targets → auto_attach → auto_find_element(紧凑候选)
→ auto_lease → auto_act(稳定 cmd_id) → auto_case/auto_evidence
→ auto_lease(release) / auto_attach(detach)
```

重点：

- `auto_find_element` 在完整脱敏安全树中过滤、模糊匹配并仅返回紧凑候选与短 selector；`auto_state`/`auto_query` 默认 `compact=true`。
- 元素记忆：`auto_memory(action="remember", memory_key, by=selector)` 显式教学；成功命中刷新候选并计数，连续失败软隔离，显式定位成功可恢复。敏感元素、坐标、ref、XPath/CSS 不入库。
- 写操作必须本人有效租约与唯一 `cmd_id`；`ACTION_UNCERTAIN` 永不自动重放；高风险操作需用户明确授权。
- 定时计划：`auto_schedule(action="list|save|enable|disable|run_now|delete")`，受任务服务开关、参数校验、审批/安全策略约束。
- MCP 元数据保持紧凑，工具清单与安全标注由统一 schema 生成。

## 本地开发

```bash
pnpm install --frozen-lockfile
pnpm verify                 # typecheck + lint + format + coverage + build
DSH_AUTO_PERF=1 pnpm test:performance
DSH_AUTO_E2E=1 pnpm test:e2e
```

`pnpm verify` 是发布前门禁。其他门控命令见 `package.json` scripts。

部署到新机器或排障时先运行：

```bash
dsh-autotest doctor              # 人类可读检查表；必需依赖失败退出码 1
dsh-autotest doctor --json       # 结构化报告，适合 CI/采集
dsh-autotest doctor --offline    # 不执行 adb 等外部命令，仅静态检查
```

真实 Android 设备建议在配置中启用 `targets.uiautodev.enabled=true`（默认 `backend:auto`，优先快速 yadb）；内置 `examples/cases/notepad-complex-readonly.dsl.json` 需在 `safety.allowed_packages` 中允许 `com.example.android.notepad`。

## 打包与发布

```bash
pnpm clean:dist             # 清除 dist 与 .client-build
pnpm build                  # tsc + 客户端 bundle
npm pack                    # prepack 自动清理并构建，生成 dsh-autotest-<version>.tgz
node scripts/npm-pack-contract.mjs pack-list.txt   # 校验 tarball 清单
```

发布包仅包含运行时 `dist`、`cordis.patch.yml`、`locale`、`icon.svg`、项目 Skill、README 与 README.en、LICENSE、界面截图、THIRD_PARTY_NOTICES 与 package.json；不包含源码、测试、coverage、test-results、source map 等开发产物。

### GitHub Actions

- `.github/workflows/ci.yml`：push/PR 执行 `pnpm verify`、打包 npm tarball、校验清单并上传 artifact；打包日志会写出包名、版本、描述、许可证与仓库地址。
- `main` 分支的 push 或手动 `workflow_dispatch` 在验证通过后进入 release 任务：根据 `package.json` 描述与 git log 生成发布说明，创建注解标签 `v<version>` 与 GitHub Release，并把 tarball 作为 Release 资产上传。
- release 任务会查询 npm 上是否已存在同一版本：不存在且配置了仓库 Secret `NPM_TOKEN` 时执行 `npm publish --access public --provenance`；已存在则跳过，避免重复发布。`package.json` 的 version 必须与即将创建的标签一致。

## 工作台

AutoTest 工作台提供设备总览、实时预览与受控操作、结构树/元素检查、用例库、报告中心、元素记忆、任务/计划与安全策略。支持：

- 中英文切换：跟随 DSH、跟随系统、简体中文、English；
- 环境配置分区：只读运行状态与可编辑设置分离；
- 记忆失败/隔离纠错提示、租约释放与控制附件退出。

## 许可证

[MIT](LICENSE)

界面字体、图标、截图与第三方依赖的来源及许可说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。项目不分发字体文件或第三方图标库；界面使用系统字体与项目原始图形。
