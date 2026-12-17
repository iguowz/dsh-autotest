// 许可证策略的纯逻辑：供发布门禁与单测共用，避免依赖本机安装状态做判断。
export const PERMISSIVE = new Set([
  'MIT',
  'ISC',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'Apache-2.0',
  'BlueOak-1.0.0',
]);
export const WEAK_BUILD_ONLY = new Map([
  ['lightningcss', { version: '1.33.0', license: 'MPL-2.0' }],
  ['lightningcss-android-arm64', { version: '1.33.0', license: 'MPL-2.0' }],
  ['lightningcss-darwin-arm64', { version: '1.33.0', license: 'MPL-2.0' }],
  ['lightningcss-darwin-x64', { version: '1.33.0', license: 'MPL-2.0' }],
  ['lightningcss-freebsd-x64', { version: '1.33.0', license: 'MPL-2.0' }],
  ['lightningcss-linux-arm-gnueabihf', { version: '1.33.0', license: 'MPL-2.0' }],
  ['lightningcss-linux-arm64-gnu', { version: '1.33.0', license: 'MPL-2.0' }],
  ['lightningcss-linux-arm64-musl', { version: '1.33.0', license: 'MPL-2.0' }],
  // 覆盖率门禁在 Linux CI 安装该平台可选二进制，按相同精确版本纳入已审计的开发期构建范围。
  ['lightningcss-linux-x64-gnu', { version: '1.33.0', license: 'MPL-2.0' }],
  ['lightningcss-linux-x64-musl', { version: '1.33.0', license: 'MPL-2.0' }],
  ['lightningcss-win32-arm64-msvc', { version: '1.33.0', license: 'MPL-2.0' }],
  ['lightningcss-win32-x64-msvc', { version: '1.33.0', license: 'MPL-2.0' }],
]);
export const FORBIDDEN_TRACKED_PATH =
  /^(node_modules|dist|coverage|test-results|artifacts|\.client-build|copyleft|third_party|vendor|\.playwright|ms-playwright|\.browsers|platform-tools|adb|wda)(?:\/|$)|(?:^|\/)WebDriverAgent(?:\/|$)/i;
export const FORBIDDEN_TRACKED_EXT =
  /\.(?:apk|aab|ipa|class|jar|aar|exe|dll|so|dylib|mobileprovision|p12|jks|keystore)(?:\/|$)|\.(?:xcodeproj|xcworkspace)(?:\/|$)/i;
export const ALLOWED_TRACKED_EXTRA = /^assets\/licenses\/[^/]+\.txt$/;

/** 解析 SPDX 的 AND/OR 与括号；未知许可证、单引号 license 表达式均 fail-closed。 */
export function evaluateLicense(expression, name, version, scope = 'dev') {
  if (typeof expression !== 'string' || expression.trim() === '')
    return { ok: false, reason: 'missing-license' };
  const raw = expression.trim().replace(/^\((.*)\)$/, '$1');
  if (raw === 'UNLICENSED' || raw === 'SEE LICENSE IN LICENSE' || raw === 'MISSING') {
    return { ok: false, reason: `unapproved:${raw}` };
  }
  const tokens = raw.match(/\(|\)|[A-Za-z0-9.+-]+/g);
  if (tokens === null || tokens.join('') !== raw.replace(/\s+/g, ''))
    return { ok: false, reason: 'unsupported-expression' };
  let cursor = 0;
  const atom = (id) => {
    if (PERMISSIVE.has(id)) return true;
    const weak = WEAK_BUILD_ONLY.get(name);
    if (weak !== undefined && id === weak.license) {
      if (weak.version !== version) return false;
      return scope === 'dev';
    }
    return false;
  };
  const parseOr = () => {
    let value = parseAnd();
    while (tokens[cursor] === 'OR') {
      cursor += 1;
      const right = parseAnd();
      value = value || right;
    }
    return value;
  };
  const parseAnd = () => {
    let value = parseAtom();
    while (tokens[cursor] === 'AND') {
      cursor += 1;
      const right = parseAtom();
      value = value && right;
    }
    return value;
  };
  const parseAtom = () => {
    const token = tokens[cursor++];
    if (token === '(') {
      const value = parseOr();
      if (tokens[cursor++] !== ')') throw new Error('paren');
      return value;
    }
    if (token === undefined || token === ')' || token === 'AND' || token === 'OR') throw new Error('syntax');
    return atom(token);
  };
  try {
    const ok = parseOr();
    if (cursor !== tokens.length || !ok) return { ok: false, reason: `unapproved:${raw}` };
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason:
        error instanceof Error && error.message === 'syntax' ? 'unsupported-expression' : `unapproved:${raw}`,
    };
  }
}

/** scope 由生产闭包名单决定；MPL 仅精确版本且仅开发期可放行，其他不识别许可失败。 */
export function validatePackages(packages, runtimeNames = new Set()) {
  const problems = [];
  for (const item of packages) {
    const scope = runtimeNames.has(item.name) ? 'prod' : 'dev';
    if (item.license === 'MPL-2.0' && scope === 'prod') {
      problems.push({ ...item, reason: 'weak-copyleft-in-production' });
      continue;
    }
    if (item.license === 'MPL-2.0' && scope === 'dev') {
      const allowed = WEAK_BUILD_ONLY.get(item.name);
      if (allowed !== undefined && allowed.version === item.version) continue;
      problems.push({ ...item, reason: 'weak-copyleft-not-reviewed' });
      continue;
    }
    const verdict = evaluateLicense(item.license, item.name, item.version, scope);
    if (!verdict.ok) problems.push({ ...item, reason: verdict.reason });
  }
  return problems;
}

export function validateTrackedPaths(paths) {
  return paths.filter((file) => {
    if (ALLOWED_TRACKED_EXTRA.test(file)) return false;
    return FORBIDDEN_TRACKED_PATH.test(file) || FORBIDDEN_TRACKED_EXT.test(file);
  });
}
