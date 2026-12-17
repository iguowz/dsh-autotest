# 界面素材与第三方组件声明

本项目的界面素材审计日期：2026-12-17。

## 字体

- 工作台没有打包、下载或内嵌任何字体文件，也没有 `@font-face`、Google Fonts、CDN 字体链接或外部字体请求。
- 普通界面文字继承 DSH 宿主设置的系统字体栈。
- 日志、代码和保存后的定位值等宽文本统一使用浏览器通用字体族 `ui-monospace, monospace`；不再指定 SF Mono、Consolas 等厂商字体名称，由操作系统提供可用等宽字体。字体文件本身不会被项目复制或再分发。

## 界面图标与图形

- `icon.svg` 为项目原始几何图形（圆角矩形、圆、圆角路径），不含第三方标志或抄录图标路径。
- 工作台内联 SVG 图标（`AutomationIcon`、`DeviceGlyph`、`NavGlyph`）由基础矩形、圆与手写简单路径组成，用于本项目界面；未引入 Font Awesome、Material Icons、Lucide、Heroicons 等图标包或其素材。
- 性能图表由项目代码实时计算并绘制 SVG，不加载第三方图表库或截图。
- 设备预览中的示例画面来自测试 `FakeAdapter`，是程序绘制的几何图形，不包含真实应用截图、第三方品牌 Logo 或用户数据。
- 色彩值、字号、间距和状态语义由项目样式自行定义；未复制第三方界面模板或图标字体。

## README 截图与测试夹具

- `assets/readme/workbench-*.png` 由本项目 E2E 测试驱动真实客户端 bundle + 测试 `FakeAdapter` 生成，只展示本项目界面与合成设备画面，不含真实账号、真实设备内容或第三方素材。
- `test/fixtures/vision/ui-sample.png` 为合成登录表单示意（虚构的 `alice@example.com` 与掩码密码），用于 OCR 回归，不含真实凭据、第三方标识或受版权保护的界面截图。
- `assets/readme/donation.jpg` 为项目维护者提供的赞赏码图片（画面含微信赞赏码样式与“pd 的赞赏码”文字），按维护者指示用于 README 自愿打赏展示；不属于项目 MIT 代码/界面原创素材，不表示腾讯或微信对本项目的背书。该图片随 README 原样分发，若不需要打赏模块可在打包前移除对应文件与 README 引用。

## 运行依赖许可证

项目自身代码与界面素材采用根目录 `LICENSE` 中的 MIT 许可证。引用的第三方依赖保留各自许可证，不在仓库中改写或重新许可：

| 组件 | 版本 | 许可证 | 使用方式 |
|---|---|---|---|
| `@modelcontextprotocol/server` | 2.2.0 | MIT | 运行时依赖，用于 MCP 协议服务 |
| `@deepseek-ai/dsh-tools` | 0.3.0-rc.2 | MIT | 可选 peer，用于 DSH Host 工具注册 |
| `playwright` | 1.66.0（开发环境） | Apache-2.0 | 可选 peer，用于 Web/WebView 自动化 |
| React / React DOM | 19.3.1 | MIT | DSH 宿主提供运行时；独立浏览器工作台 vendor 内嵌并通过 `assets/licenses/React-LICENSE.txt` 保留许可声明 |
| scheduler | 内嵌于 React DOM | MIT | 独立浏览器 vendor 的 React 调度器；许可文本见 `assets/licenses/scheduler-LICENSE.txt` |

上述依赖的完整许可证文本随对应 npm 包分发；独立浏览器 vendor 仅内嵌 React/ReactDOM 与 scheduler 的压缩运行时代码，其 MIT 版权与许可文本随包保留在 `assets/licenses/`。项目未复制第三方字体文件、图标库或品牌素材进 `src/`、`assets/` 或 `icon.svg`。

外部通道（ADB / uiautodev / uiautomator2 / Playwright 浏览器 / Android WebView CDP / Appium / WDA）不由本项目打包或再分发；逐项上游许可证、使用边界与再分发义务见 [EXTERNAL_TOOL_LICENSES.md](EXTERNAL_TOOL_LICENSES.md)。

## 使用与再分发注意

- 项目不授予任何第三方商标、应用界面截图或真实设备数据的使用权；内置示意图不构成对任何第三方的背书。
- 如未来引入第三方字体、图标包、图表库、截图或设计模板，应在此文件记录来源、许可证与是否修改，并保留对应许可证文本后再发布。
