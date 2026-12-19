import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/validate-config.js';
import {
  normalizeSafetyPolicy,
  parsePersistedSafetyPolicy,
  runtimeSafetyFor,
} from '../../src/core/runtime-safety.js';

function baselineConfig(extra: Record<string, unknown> = {}) {
  return validateConfig({
    safety: {
      allowed_packages: ['com.example.z', 'com.example.a'],
      allowed_origins: ['https://Example.com', 'https://*.example.org'],
      allow_system_keys: false,
      ...extra,
    },
  });
}

function customPolicy() {
  return {
    allow_system_keys: true,
    terminals: {
      android: {
        whitelist: ['com.example.app', 'com.blocked.app', 'com.example.app'],
        blacklist: ['com.blocked.app'],
      },
      web: {
        whitelist: ['https://allowed.test', 'https://*.blocked.test'],
        blacklist: ['https://*.blocked.test'],
      },
      ios: {
        whitelist: ['com.example.ios'],
        blacklist: ['com.blocked.ios'],
      },
    },
  };
}

describe('RuntimeSafety terminal policy', () => {
  it('derives baseline whitelists from the immutable startup config and no blacklist', () => {
    const config = baselineConfig();
    const safety = runtimeSafetyFor(config);
    const snapshot = safety.snapshot();
    expect(snapshot.customized).toBe(false);
    expect(snapshot.allow_system_keys).toBe(false);
    expect(snapshot.terminals.android).toEqual({
      whitelist: ['com.example.a', 'com.example.z'],
      blacklist: [],
    });
    expect(snapshot.terminals.ios).toEqual({
      whitelist: ['com.example.a', 'com.example.z'],
      blacklist: [],
    });
    expect(snapshot.terminals.web).toEqual({
      whitelist: ['https://*.example.org', 'https://example.com'],
      blacklist: [],
    });
    expect(safety.isPackageAllowed('android', 'com.example.a')).toBe(true);
    expect(safety.isPackageAllowed('android', 'com.other.app')).toBe(false);
    expect(safety.isOriginAllowed('https://example.com/path')).toBe(true);
    expect(safety.isOriginAllowed('https://a.example.org')).toBe(true);
    expect(safety.isOriginAllowed('https://other.test')).toBe(false);
    expect(safety.isOriginAllowed('about:blank')).toBe(true);
    expect(safety.allowSystemKeys()).toBe(false);
  });

  it('normalizes and deduplicates multiple entries while keeping blacklist wins', () => {
    const config = baselineConfig();
    const safety = runtimeSafetyFor(config);
    const view = safety.replace(customPolicy());
    expect(view.customized).toBe(true);
    expect(view.allow_system_keys).toBe(true);
    expect(view.terminals.android.whitelist).toEqual(['com.blocked.app', 'com.example.app']);
    expect(view.terminals.android.blacklist).toEqual(['com.blocked.app']);
    expect(view.terminals.web.blacklist).toEqual(['https://*.blocked.test']);
    // 同时出现在白名单的黑名单项仍被拒绝（黑名单优先）。
    expect(safety.isPackageAllowed('android', 'com.blocked.app')).toBe(false);
    expect(safety.isPackageBlacklisted('android', 'com.blocked.app')).toBe(true);
    expect(safety.isPackageBlacklisted('android', 'com.example.app')).toBe(false);
    expect(safety.isPackageAllowed('android', 'com.example.app')).toBe(true);
    expect(safety.isPackageAllowed('ios', 'com.example.ios')).toBe(true);
    expect(safety.isPackageAllowed('ios', 'com.blocked.ios')).toBe(false);
    expect(safety.isOriginAllowed('https://allowed.test/x')).toBe(true);
    expect(safety.isOriginAllowed('https://sub.blocked.test/x')).toBe(false);
    expect(safety.allowSystemKeys()).toBe(true);

    const reset = safety.reset();
    expect(reset.customized).toBe(false);
    expect(safety.allowSystemKeys()).toBe(false);
    expect(safety.isPackageAllowed('android', 'com.example.a')).toBe(true);
    expect(safety.isOriginAllowed('https://sub.blocked.test')).toBe(false);
  });

  it('treats empty white and black lists as unrestricted and applies lists when configured', () => {
    const config = validateConfig({ safety: { allowed_packages: [], allowed_origins: [] } });
    const safety = runtimeSafetyFor(config);
    expect(safety.isTerminalUnrestricted('android')).toBe(true);
    expect(safety.isTerminalUnrestricted('ios')).toBe(true);
    expect(safety.isTerminalUnrestricted('web')).toBe(true);
    expect(safety.isPackageAllowed('android', 'com.anything.app')).toBe(true);
    expect(safety.isPackageAllowed('ios', 'com.anything.ios')).toBe(true);
    expect(safety.isPackageAllowed('android', null)).toBe(false);
    expect(safety.isOriginAllowed('https://anything.test/path')).toBe(true);
    expect(safety.isOriginAllowed('about:blank')).toBe(true);
    expect(safety.isOriginAllowed('https://user:pass@anything.test/path')).toBe(false);
    expect(safety.isOriginAllowed('file:///etc/passwd')).toBe(false);
    expect(safety.isOriginAllowed('javascript:alert(1)')).toBe(false);

    // 只配置黑名单时仍视为无限制，但黑名单命中的条目始终被拒绝。
    safety.replace({
      allow_system_keys: true,
      terminals: {
        android: { whitelist: [], blacklist: ['com.bad.app'] },
        web: { whitelist: [], blacklist: ['https://bad.test'] },
        ios: { whitelist: [], blacklist: [] },
      },
    });
    expect(safety.isPackageAllowed('android', 'com.bad.app')).toBe(false);
    expect(safety.isPackageAllowed('android', 'com.other.app')).toBe(true);
    expect(safety.isOriginAllowed('https://bad.test/x')).toBe(false);
    expect(safety.isOriginAllowed('https://good.test/x')).toBe(true);
    expect(safety.isTerminalUnrestricted('android')).toBe(false);

    // 配置白名单后只允许清单内且未被黑名单覆盖的条目。
    safety.replace({
      allow_system_keys: true,
      terminals: {
        android: { whitelist: ['com.ok.app', 'com.blocked.app'], blacklist: ['com.blocked.app'] },
        web: { whitelist: ['https://ok.test'], blacklist: [] },
        ios: { whitelist: ['com.ok.ios'], blacklist: [] },
      },
    });
    expect(safety.isPackageAllowed('android', 'com.ok.app')).toBe(true);
    expect(safety.isPackageAllowed('android', 'com.blocked.app')).toBe(false);
    expect(safety.isPackageAllowed('android', 'com.other.app')).toBe(false);
    expect(safety.isOriginAllowed('https://ok.test/x')).toBe(true);
    expect(safety.isOriginAllowed('https://other.test/x')).toBe(false);
    expect(safety.isTerminalUnrestricted('web')).toBe(false);
  });

  it('rejects malformed updates and unknown fields', () => {
    expect(() => normalizeSafetyPolicy(null)).toThrow(/安全策略必须是对象/);
    expect(() => normalizeSafetyPolicy({ ...customPolicy(), unexpected: true })).toThrow(/未知字段/);
    expect(() =>
      normalizeSafetyPolicy({
        ...customPolicy(),
        terminals: {
          ...customPolicy().terminals,
          android: { whitelist: ['bad package!'], blacklist: [] },
        },
      }),
    ).toThrow(/包名格式非法/);
    expect(() =>
      normalizeSafetyPolicy({
        ...customPolicy(),
        terminals: {
          ...customPolicy().terminals,
          web: { whitelist: ['ftp://example.com'], blacklist: [] },
        },
      }),
    ).toThrow();
    expect(() =>
      normalizeSafetyPolicy({
        allow_system_keys: 'yes',
        terminals: customPolicy().terminals,
      }),
    ).toThrow(/allow_system_keys/);
    expect(() =>
      normalizeSafetyPolicy({
        allow_system_keys: false,
        terminals: {
          android: customPolicy().terminals.android,
          web: customPolicy().terminals.web,
        },
      }),
    ).toThrow(/缺少 ios/);
    expect(() =>
      normalizeSafetyPolicy({
        allow_system_keys: false,
        terminals: {
          ...customPolicy().terminals,
          android: {
            whitelist: Array.from({ length: 257 }, (_, i) => `com.example.a${i}`),
            blacklist: [],
          },
        },
      }),
    ).toThrow(/最多 256/);
  });

  it('parses persisted policies defensively and shares one instance per config', () => {
    const config = baselineConfig();
    const normalized = normalizeSafetyPolicy(customPolicy());
    const json = JSON.stringify(normalized);
    expect(parsePersistedSafetyPolicy(json)).toEqual(normalized);
    expect(parsePersistedSafetyPolicy('null')).toBeNull();
    expect(parsePersistedSafetyPolicy('{broken')).toBeNull();
    expect(parsePersistedSafetyPolicy(JSON.stringify({ ...normalized, version: 2 }))).toBeNull();
    expect(parsePersistedSafetyPolicy(undefined)).toBeNull();
    expect(runtimeSafetyFor(config)).toBe(runtimeSafetyFor(config));
    expect(runtimeSafetyFor(baselineConfig())).not.toBe(runtimeSafetyFor(config));
  });
});
