# 外部通道与工具许可证审查

审计日期：2026-12-18。范围：Android ADB、uiautodev、uiautomator2、Playwright Web、Android WebView CDP、Appium/WDA。结论基于各上游项目公开许可证/安装包元数据及本项目实际调用方式；本项目**不复制、不修改、不重新许可、不随 npm 包分发**这些上游程序，仅通过本地 CLI、HTTP 或 CDP 协议与用户自行安装/授权的服务交互。

## 结论

未发现所审查的六类外部通道与项目 MIT 许可证之间存在强制 copyleft 冲突。它们均由独立进程/外部服务提供，不是链接进本项目的派生作品。需要注意：ADB platform-tools 二进制受 Android SDK 许可约束（不宜随意再分发）；Chromium/Android System WebView/Chrome/Edge 与 WDA/Appium 驱动的实际版本可能带有额外第三方声明；若未来把这些工具或代码打包进本项目，必须重新审查并保留许可证/NOTICE。

| 通道/工具 | 上游与许可证（核对来源） | 本项目实际使用方式 | 是否随包分发 | 风险/义务与结论 |
|---|---|---|---|---|
| Android ADB | AOSP `platform/packages/modules/adb` 源码 Apache-2.0；官方 **SDK Platform-Tools** 二进制下载受 Android SDK 软件许可协议约束（§3.5 指出开源组件仍按其开源许可，但 SDK 整体限制复制/修改/再分发）。来源：<https://developer.android.com/tools/releases/platform-tools>、<https://android.googlesource.com/platform/packages/modules/adb/> | 仅通过 `targets.android.adb_path` 调起用户环境中的 `adb` 子进程（`devices`/`screencap`/`uiautomator dump`/输入等）；自带 XML/APK 处理为独立实现，不依赖 adbkit | 否 | 与 MIT 服务端/独立工具聚合使用，无 copyleft 冲突。不得把 Google 的 platform-tools 二进制纳入本仓库/npm 包；用户自行安装并遵守 Android SDK 条款。仅在再分发 AOSP adb 源码或其衍生二进制时履行 Apache-2.0/NOTICE 义务。 |
| uiautodev | `codeskyblue/uiautodev`（现 `uiautodev/uiautodev`）MIT；来源：<https://github.com/codeskyblue/uiautodev>、<https://github.com/uiautodev/uiautodev/blob/master/LICENSE> | 可选本地 HTTP 服务 `targets.uiautodev.endpoint`；调用 `/api/v1` 设备/截图/树/动作与 yadb/a11y 后端；仅网络协议交互 | 否（自有 `src/adapters/uiautodev/`，未复制其源码/二进制） | MIT 宽松兼容。若将来打包启动其二进制/源码，应保留 MIT 版权许可；当前无额外源代码分发义务。 |
| uiautomator2 | `openatx/uiautomator2` Python 包装项目 MIT（来源：<https://github.com/openatx/uiautomator2/blob/master/LICENSE>）；设备侧 agent/兼容实现的许可证需以其实际分发版本为准；Appium 的 **uiautomator2 driver** 另为 Apache-2.0（见 Appium 行） | `src/adapters/uiautomator2/` 通过 ADB forward 后向设备本地 `127.0.0.1:<port>/jsonrpc/0` 发 JSON-RPC；需用户自行安装/启动协议兼容的 uiautomator2 HTTP agent，本项目不安装、不捆绑 Python 包或设备 APK | 否 | 直接上游 openatx 项目 MIT 兼容；自有 JSON-RPC 客户端未复制其代码。用户/设备自带 agent 若为其他许可证（含附加条款）由其自行提供，应与本包分开保留许可；若未来内置其 APK/源码须重新审计。 |
| Playwright Web | `microsoft/playwright` 与 `@playwright/test` Apache-2.0；安装图 `playwright@1.66.0`、`playwright-core@1.66.0` 元数据均为 Apache-2.0；上游 LICENSE：<https://github.com/microsoft/playwright/blob/main/LICENSE> | 可选 peer 动态 `import('playwright')`，用于 Chromium 导航/截图/ARIA/DOM/输入；不把 Playwright 源码打进 `dist` | 否（optional peer，由使用者安装） | Apache-2.0 与 MIT 兼容，包含专利授权；若再分发 Playwright 或其修改版需附 Apache-2.0 许可证/NOTICE 并标明修改。`playwright install chromium` 下载的浏览器二进制不在 npm 包内，另受 Chromium BSD-3-Clause 及其第三方声明约束；Chrome/Edge 为各自专有渠道，不随项目分发。 |
| Android WebView CDP | Chromium 与 DevTools Protocol 定义 BSD-3-Clause（Chromium `LICENSE` / `browser_protocol.pdl`：<https://chromium.googlesource.com/chromium/src/+/refs/heads/main/LICENSE>、<https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/public/devtools_protocol/browser_protocol.pdl>）；设备上 WebView 提供方可能包含 Chromium 与厂商组件 | 自有 `src/adapters/webview-cdp/` 通过本机 ADB forward 后的 WebSocket 发送 CDP JSON；只实现协议客户端，无第三方 CDP/Chrome 库依赖，不启动/修改 WebView | 否 | BSD-3-Clause 宽松兼容；不复制 Chromium 源码或二进制。若再分发 Chromium 需保留版权/许可/免责声明且不得用作者名义背书；厂商 WebView/Android 系统组件为设备侧外部依赖。 |
| Appium | `appium/appium` Apache-2.0（Appium 文档：<https://appium.io/docs/en/2.2/>）；`appium-uiautomator2-driver` Apache-2.0（上游 LICENSE 已核对）；第三方 driver/plugin 按其各自许可证 | `src/adapters/appium/` 通过 HTTP W3C WebDriver 连接外部 Appium/WDA 服务；Android Unicode 增强可经 Appium UiAutomator2 会话；不启动/不捆绑 Appium server、driver 或 npm 包 | 否 | Apache-2.0 与 MIT 兼容；仅网络调用。若自行分发 Appium 或其 driver 需遵守 Apache-2.0（许可证/NOTICE、修改说明）；具体 driver 的附加条款需由安装者确认。 |
| WebDriverAgent（WDA） | `appium/WebDriverAgent` BSD-3-Clause，版权 Facebook, Inc.；上游 LICENSE：<https://github.com/appium/WebDriverAgent/blob/master/LICENSE>（原文 `Redistribution and use in source and binary forms...` 三条条款） | `src/adapters/appium/` 通过外部 WDA/Appium HTTP 端点创建/操作会话；不复制/不编译/不签名 WDA，不打包 `.xcodeproj`/IPA | 否 | BSD-3-Clause 宽松兼容；不得用 Facebook/贡献者名义为产品背书。若再分发 WDA 源码或二进制，需保留版权/条款/免责声明并在二进制文档中重现；当前仅外部依赖，无本包再分发义务。 |

## 软件/平台的补充说明

- **Android 系统组件（含 System WebView/uiautomator）**：属于设备/系统或用户安装应用的组成部分，本项目只发出调试/自动化命令，不随包分发；系统镜像中的第三方声明由设备厂商/系统镜像提供。
- **浏览器二进制**：Playwright 默认 Chromium 为 BSD-3-Clause 等开源许可组合；项目配置只接受 `chromium`，不隐式下载/分发 Chrome/Edge。浏览器安装目录（`.playwright/`、`ms-playwright/`、`.browsers/`、`.cache/ms-playwright/`）已加入 `.gitignore`。
- **未使用的替代实现**：项目未引入 `adbkit`、`puppeteer`、`selenium`、`webdriverio`、`uiautomator2` npm/Python 运行时依赖；通道协议客户端与 XML/CDP 解析为项目自有代码。不能将“提及工具名/兼容协议”误认为复制了其代码。
- **AGPL/SSPL/GPL**：上述六类上游未发现强 copyleft；若用户额外接入带有 AGPL/SSPL 的第三方 driver/agent，需单独评估并与本项目独立分发。

## Git 忽略策略

`.gitignore` 明确排除 `node_modules/`、`dist/`、`.client-build/`、`coverage/`、`test-results/`、`artifacts/`、`/copyleft/`、`/third_party/`、`/vendor/`、Playwright 浏览器缓存与报告目录，以及 `.apk/.aab/.ipa/.jar/.aar/.class/.exe/.dll/.so/.dylib` 等外部工具/驱动二进制。仓库只保留：

- 项目自有适配器/协议客户端源码；
- 许可证与审计声明（`LICENSE_AUDIT.md`、`EXTERNAL_TOOL_LICENSES.md`、`THIRD_PARTY_NOTICES.md`、内嵌 React/scheduler 的 MIT 文本）；
- 可再生成的构建产物不提交，运行时构建仅从自有源码与已列明依赖生成。

## 复现与维护

```bash
pnpm license:check          # 扫描安装图 178 个包的 license 元数据
git check-ignore -v node_modules .playwright platform-tools vendor copyleft
```

升级 Playwright/Appium/WDA/uiautodev/uiautomator2 或引入新 driver 时，请重新核对对应 tag/版本的上游 LICENSE；本审查不是法律意见。
