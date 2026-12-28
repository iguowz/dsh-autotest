import type { TargetKind, Transport } from '../contracts/types.js';
export type DependencyId =
  'adb' | 'uiautodev' | 'uiautomator2' | 'appium' | 'wda' | 'playwright' | 'iphone-control';
export type DependencyDecision = 'pending' | 'granted' | 'declined';
export type InstallMode = 'ai' | 'self';
export interface DependencyConsent {
  dependency: DependencyId;
  decision: DependencyDecision;
  mode: InstallMode | null;
  at: number;
  actor: string;
}
export const DEPENDENCY_CONSENT_KEY = 'dependency_consent_v1';
/** 用户对启用/启动某个可选依赖（uiautodev/Appium/WDA 等）的显式授权。 */
export const DEPENDENCY_ENABLE_CONSENT_KEY = 'dependency_enable_consent_v1';
export interface DependencyEnableConsent {
  dependency: DependencyId;
  decision: DependencyDecision;
  at: number;
  actor: string;
}
export const DEPENDENCY_LABELS: Record<DependencyId, string> = {
  adb: 'Android Debug Bridge (ADB)',
  uiautodev: 'uiautodev',
  uiautomator2: 'uiautomator2',
  appium: 'Appium',
  wda: 'WebDriverAgent (WDA)',
  playwright: 'Playwright',
  'iphone-control': 'iphone-control (iOS CoreDevice)',
};
/** 仅输出官方文档与检测步骤；插件不执行安装命令。 */
export const DEPENDENCY_GUIDES: Record<DependencyId, string> = {
  adb: '从 Android 开发者官网安装 SDK Platform-Tools，并确认 `adb version` 可执行；或允许 AI 协助安装后由 AI 验证。',
  uiautodev:
    '按 uiautodev 官方文档安装并启动服务（默认 http://127.0.0.1:33299），启用 targets.uiautodev.enabled；安装后运行 doctor/auto_targets 验证。',
  uiautomator2:
    '在已授权 Android 设备安装并启动兼容的 uiautomator2 HTTP 服务；ADB forward 后验证目标可用。安装 APK/agent 属于外部步骤。',
  appium:
    '按 Appium 官方文档安装 Appium 及所需 driver（uiautomator2 / xcuitest），启动本地服务并配置 endpoint；工具由用户/AI 在插件外安装。',
  wda: '在 macOS + Xcode 环境按 Appium XCUITest/WDA 官方文档构建并启动 WebDriverAgent；需要签名/开发者配置，插件不自动安装或签名。',
  playwright:
    '安装 `playwright` 可选 peer 与 Chromium 浏览器（`playwright install chromium`）；安装后重新 doctor/auto_targets 验证。',
  'iphone-control':
    '在支持 CoreDevice 的 macOS 环境安装 iphone-control 并启动其设备 daemon，勾选 targets.iphone_control.enabled；确认 `iphone-control --version` 可执行后运行 doctor/auto_targets 验证。',
};
export function recommendedFor(kind: TargetKind | 'browser', transport?: Transport): DependencyId[] {
  if (kind === 'android') {
    const recommended: DependencyId[] = ['uiautodev', 'uiautomator2', 'appium'];
    return transport === undefined
      ? recommended
      : recommended.includes(transport as DependencyId)
        ? [transport as DependencyId]
        : [];
  }
  if (kind === 'ios') {
    const recommended: DependencyId[] = ['uiautodev', 'appium', 'wda', 'iphone-control'];
    return transport === undefined
      ? recommended
      : recommended.includes(transport as DependencyId)
        ? [transport as DependencyId]
        : [];
  }
  if (kind === 'harmony') {
    // 鸿蒙设备经 uiautodev 的 harmony 驱动接入（hdc 由 uiautodev 管理），
    // 不额外要求 Appium/WDA；transport 非 uiautodev 时没有可推荐的依赖。
    return transport === undefined || transport === 'uiautodev' ? ['uiautodev'] : [];
  }
  if (kind === 'web' || kind === 'browser') return ['playwright'];
  if (kind === 'webview') return transport === 'playwright' ? ['playwright'] : [];
  return [];
}
