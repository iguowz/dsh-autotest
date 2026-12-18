import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/validate-config.js';
import { adapterOperationTimeoutMs } from '../../src/core/runtime-core.js';

describe('adapterOperationTimeoutMs', () => {
  const config = validateConfig({
    targets: {
      android: { default_timeout_ms: 11_000 },
      web: { default_timeout_ms: 12_000 },
      ios: { enabled: true, default_timeout_ms: 21_000 },
      uiautodev: { enabled: true, default_timeout_ms: 15_000 },
      uiautomator2: { enabled: true, default_timeout_ms: 16_000 },
    },
  });

  it('honors transport-specific configured timeouts instead of ignoring them', () => {
    expect(adapterOperationTimeoutMs(config, 'android', 'adb')).toBe(11_000);
    expect(adapterOperationTimeoutMs(config, 'android', 'uiautodev')).toBe(15_000);
    expect(adapterOperationTimeoutMs(config, 'android', 'uiautomator2')).toBe(16_000);
    expect(adapterOperationTimeoutMs(config, 'ios', 'appium')).toBe(21_000);
    expect(adapterOperationTimeoutMs(config, 'web', 'playwright')).toBe(12_000);
  });

  it('uses the channel timeout for HarmonyOS and iOS targets served by uiautodev', () => {
    expect(adapterOperationTimeoutMs(config, 'harmony', 'uiautodev')).toBe(15_000);
    expect(adapterOperationTimeoutMs(config, 'ios', 'uiautodev')).toBe(15_000);
  });

  it('keeps kind-based defaults when transport is absent', () => {
    expect(adapterOperationTimeoutMs(config, 'android')).toBe(11_000);
    expect(adapterOperationTimeoutMs(config, 'harmony')).toBe(11_000);
    expect(adapterOperationTimeoutMs(config, 'ios')).toBe(21_000);
    expect(adapterOperationTimeoutMs(config, 'web')).toBe(12_000);
  });
});
