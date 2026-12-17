# 上游依赖许可证审计

审计日期：2026-12-18。范围：`pnpm-lock.yaml` 锁定并在 `node_modules/.pnpm` 安装的完整依赖图（含开发、构建与可选 peer），依据各 npm 包 `package.json` 的 `license` 字段与上游项目公开许可证复核。可用 `pnpm license:check`（或 `--json`）重复执行。

## 结论

- 未发现 GPL、AGPL、SSPL、BUSL 等强 copyleft 或许可证不明组件。
- 运行/分发代码使用 MIT、Apache-2.0 等宽松许可；没有将弱 copyleft 代码打进 `dist` 或 npm tarball。
- 安装图唯一弱 copyleft 为 `lightningcss@1.33.0` / `lightningcss-win32-x64-msvc`（MPL-2.0），来源为 devDependency `vite`/`vitest` 的 CSS 构建工具，仅在开发期使用，不随包发布，不与项目 MIT 许可证冲突。
- 本项目自身代码与界面素材仍为 MIT；第三方保留其许可证，不改变其授权条件。
- 外部通道工具 ADB、uiautodev、uiautomator2、Playwright Web、Android WebView CDP、Appium/WDA 的逐项审查见 [EXTERNAL_TOOL_LICENSES.md](EXTERNAL_TOOL_LICENSES.md)。

## 直接依赖

| 依赖 | 版本 | 许可证 | 用途与结论 |
|---|---|---|---|
| `@modelcontextprotocol/server` | 2.2.0 | MIT | 运行时 MCP 服务器；兼容 |
| `@modelcontextprotocol/client` | 2.2.0 | MIT | 开发/契约测试；兼容 |
| `playwright` / `playwright-core` | 1.66.0 | Apache-2.0 | 可选 peer，Web/WebView 自动化；Apache-2.0 与 MIT 项目兼容，保留声明即可 |
| `@deepseek-ai/dsh-tools` 及其 DSH 传递依赖 | 0.3.0-rc.2 | MIT | 可选 peer / 开发，DSH Host 工具；兼容 |
| `react` / `react-dom` | 19.3.1 | MIT | DSH 宿主提供运行时；独立浏览器 vendor 内嵌运行时并随包保留 MIT 许可文本；兼容 |
| `vite` | 8.4.4 | MIT | 构建工具；其传递依赖见下 |
| `vitest`、`@vitest/coverage-v8` | 5.1.2 | MIT | 测试/覆盖率；兼容 |
| `typescript` | 6.0.3 | Apache-2.0 | 编译器；开发期，兼容 |
| `eslint` 及 `@eslint/js`、`typescript-eslint` | 10.x / 8.76.0 | MIT/Apache-2.0/BSD-2/BSD-3/ISC | lint，开发期；兼容 |
| `prettier` | 3.10.3 | MIT | 格式化；兼容 |
| `fast-check` | 4.11.0 | MIT | 属性测试；兼容 |

## 传递依赖与许可证分布

`pnpm license:check` 实测安装图覆盖许可证：MIT、Apache-2.0、BSD-2-Clause、BSD-3-Clause、ISC、BlueOak-1.0.0、MPL-2.0。上述宽松许可均允许闭源/开源再分发、修改与商业使用（需保留版权与许可声明）；Apache-2.0 还包含专利授权。

需关注项：

1. **MPL-2.0：`lightningcss`、`lightningcss-win32-x64-msvc`**。仅由 Vite/Vitest 作为开发期 CSS 依赖引入；未进入 `dist/` 或 npm 发布清单，不触发文件级 copyleft 的分发义务。若未来改为运行时依赖或打包其代码，需单独审查并保留 MPL 源码/许可证。
2. **BlueOak-1.0.0：`minimatch`、`@isaacs/nonrecursive-glob-match`**。宽松许可，仅开发期依赖；允许使用、修改、再分发，保留版权与许可声明。
3. **BSD/ISC 类**：宽松许可，需保留版权声明与免责声明；保留上游包内许可证即可。

## 义务与处置

- npm tarball 仅包含本项目编译后的 `dist`（其中 `dist/standalone/vendor.js` 内嵌 React/ReactDOM/scheduler 运行时）、配置、locale、图标、Skill、双语 README、许可证与说明、展示图片与 `THIRD_PARTY_NOTICES.md`；不包含 `node_modules` 或一般上游源码。`assets/licenses/` 保留内嵌 React 运行时的 MIT 许可文本。
- 项目 `THIRD_PARTY_NOTICES.md` 记录主要组件；若再分发包含第三方的二进制或源码，应随附对应许可证文本与版权声明。
- CI 发布门禁可调用 `pnpm license:check`；未知/缺失许可证或未经批准的弱 copyleft 将退出码 1，需更新本审计后再发布。
- 本审计为工程依赖元数据与许可证条款核对，不替代正式法律意见。
