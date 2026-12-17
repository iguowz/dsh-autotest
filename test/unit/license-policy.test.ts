import { describe, expect, it } from 'vitest';
import {
  evaluateLicense,
  validatePackages,
  validateTrackedPaths,
  WEAK_BUILD_ONLY,
} from '../../scripts/license-policy.mjs';

describe('license policy', () => {
  it('accepts permissive licenses and resolves SPDX OR/AND without weakening copyleft', () => {
    expect(evaluateLicense('MIT', 'a', '1.0.0', 'prod').ok).toBe(true);
    expect(evaluateLicense('Apache-2.0', 'a', '1.0.0', 'prod').ok).toBe(true);
    expect(evaluateLicense('BSD-3-Clause', 'a', '1.0.0', 'prod').ok).toBe(true);
    expect(evaluateLicense('(MIT OR Apache-2.0)', 'a', '1.0.0', 'prod').ok).toBe(true);
    expect(evaluateLicense('MIT OR GPL-3.0-only', 'a', '1.0.0', 'prod').ok).toBe(true);
    expect(evaluateLicense('MIT AND GPL-3.0-only', 'a', '1.0.0', 'prod').ok).toBe(false);
    expect(evaluateLicense('GPL-3.0-only', 'a', '1.0.0', 'prod').ok).toBe(false);
    expect(evaluateLicense('LGPL-2.1-only', 'a', '1.0.0', 'dev').ok).toBe(false);
    expect(evaluateLicense('AGPL-3.0-only', 'a', '1.0.0', 'prod').ok).toBe(false);
    expect(evaluateLicense('SSPL-1.0', 'a', '1.0.0', 'dev').ok).toBe(false);
    expect(evaluateLicense('UNLICENSED', 'a', '1.0.0', 'dev').ok).toBe(false);
    expect(evaluateLicense('MISSING', 'a', '1.0.0', 'dev').ok).toBe(false);
    expect(evaluateLicense('MIT OR', 'a', '1.0.0', 'dev').ok).toBe(false);
  });
  it('allows MPL only for exact reviewed build-only packages and never in production', () => {
    const mpl = { name: 'lightningcss', version: '1.33.0', license: 'MPL-2.0' };
    expect(validatePackages([mpl], new Set())).toEqual([]);
    expect(validatePackages([mpl], new Set(['lightningcss']))[0]?.reason).toBe('weak-copyleft-in-production');
    expect(validatePackages([{ ...mpl, version: '1.34.0' }], new Set())[0]?.reason).toBe(
      'weak-copyleft-not-reviewed',
    );
    expect(validatePackages([{ ...mpl, name: 'other-mpl' }], new Set())[0]?.reason).toBe(
      'weak-copyleft-not-reviewed',
    );
    // Linux CI 会安装对应平台的可选二进制包，必须与主包使用同一精确版本审计策略。
    const linux = { name: 'lightningcss-linux-x64-gnu', version: '1.33.0', license: 'MPL-2.0' };
    expect(validatePackages([linux], new Set())).toEqual([]);
    expect(validatePackages([linux], new Set([linux.name]))[0]?.reason).toBe('weak-copyleft-in-production');
    expect(validatePackages([{ ...linux, version: '1.34.0' }], new Set())[0]?.reason).toBe(
      'weak-copyleft-not-reviewed',
    );
    expect([...WEAK_BUILD_ONLY.keys()]).toEqual([
      'lightningcss',
      'lightningcss-android-arm64',
      'lightningcss-darwin-arm64',
      'lightningcss-darwin-x64',
      'lightningcss-freebsd-x64',
      'lightningcss-linux-arm-gnueabihf',
      'lightningcss-linux-arm64-gnu',
      'lightningcss-linux-arm64-musl',
      'lightningcss-linux-x64-gnu',
      'lightningcss-linux-x64-musl',
      'lightningcss-win32-arm64-msvc',
      'lightningcss-win32-x64-msvc',
    ]);
  });
  it('fails closed for unknown licenses and computes production scope from actual package names', () => {
    expect(
      validatePackages([{ name: 'x', version: '1.0.0', license: 'Custom-Restricted' }], new Set()),
    ).toHaveLength(1);
    expect(
      validatePackages([{ name: 'x', version: '1.0.0', license: 'GPL-2.0-only' }], new Set()),
    ).toHaveLength(1);
    expect(validatePackages([{ name: 'x', version: '1.0.0', license: 'MIT' }], new Set(['x']))).toEqual([]);
  });
  it('rejects tracked third-party binaries/copyleft directories but keeps license documents', () => {
    const bad = [
      'node_modules/x/index.js',
      'dist/standalone/vendor.js',
      'vendor/app.js',
      'third_party/x.ts',
      'copyleft/x.ts',
      '.playwright/chromium',
      'platform-tools/adb.exe',
      'WebDriverAgent.xcodeproj/project.pbxproj',
      'ios/WebDriverAgent/AppDelegate.m',
      'app.apk',
      'driver.jar',
      'app.ipa',
      'signing.p12',
      'release.keystore',
    ];
    expect(validateTrackedPaths(bad)).toEqual(bad);
    expect(
      validateTrackedPaths([
        'assets/licenses/React-LICENSE.txt',
        'src/adapters/webview-cdp/adapter.ts',
        'src/standalone/vendor-entry.ts',
      ]),
    ).toEqual([]);
  });
});
