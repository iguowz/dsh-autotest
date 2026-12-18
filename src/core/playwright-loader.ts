import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AutomationError } from '../contracts/errors.js';

/**
 * Playwright 是可选 peer：DSH 可能从 profile 的安装副本加载插件，而 playwright
 * 实际安装在开发者链接的工作区、DSH profile 或全局目录中。仅用裸 import('playwright')
 * 会按安装副本的真实路径解析，导致已安装的 Playwright 被误判为不可用。
 * 这里按固定顺序探测多个解析锚点，并把结果缓存为一次会话级加载。
 */
export interface PlaywrightLoaderOptions {
  env?: Record<string, string | undefined>;
  cwd?: string;
  /** 插件包根目录：默认从当前模块位置向上两级推导（src/core 或 dist/core）。 */
  packageRoot?: string;
  /** 用于推导 Node 安装目录的锚点，默认 process.execPath。 */
  execPath?: string;
  importer?: (specifier: string) => Promise<unknown>;
  resolver?: (anchor: string, request: string) => string | null;
  /** 是否扫描与插件安装副本同级的符号链接包（开发时 link 的本地工作区）。 */
  scanLinkedSiblings?: boolean;
}

interface PlaywrightCandidate {
  /** 仅用于安全诊断，不包含真实磁盘路径。 */
  source: string;
  specifier: string;
}

const DEFAULT_PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function defaultResolver(anchor: string, request: string): string | null {
  try {
    return createRequire(resolve(anchor)).resolve(request);
  } catch {
    // 该锚点下没有可解析的模块，交给下一个候选；不把底层异常文本泄露给调用方。
    return null;
  }
}

function normalizePlaywrightModule(loaded: unknown): Record<string, any> | null {
  const mod = loaded as Record<string, any> | null | undefined;
  if (mod === null || mod === undefined || typeof mod !== 'object') return null;
  const candidate =
    mod.chromium !== undefined || mod.firefox !== undefined || mod.webkit !== undefined
      ? mod
      : mod.default !== null && typeof mod.default === 'object'
        ? (mod.default as Record<string, any>)
        : mod;
  // 只有真正导出浏览器类型的对象才算加载成功，避免把同名空模块当成可用 Playwright。
  if (candidate.chromium === undefined && candidate.firefox === undefined && candidate.webkit === undefined) {
    return null;
  }
  return candidate;
}

/**
 * 解析显式环境变量：支持绝对/相对入口文件、包目录，以及裸包名（如 playwright-core）。
 * 无法解析时返回 null，由后续候选继续尝试。
 */
function environmentSpecifier(
  raw: string,
  cwd: string,
  resolver: (anchor: string, request: string) => string | null,
): string | null {
  const absolute = resolve(cwd, raw);
  try {
    const stat = statSync(absolute);
    if (stat.isFile()) return pathToFileURL(absolute).href;
    if (stat.isDirectory()) {
      // 直接 import 目录在 ESM 下不可用；优先按 package.json 的 main 解析入口文件。
      try {
        const pkg = JSON.parse(readFileSync(join(absolute, 'package.json'), 'utf8')) as {
          main?: unknown;
        };
        const main = typeof pkg.main === 'string' && pkg.main.trim() !== '' ? pkg.main : 'index.js';
        const entry = resolve(absolute, main);
        if (statSync(entry).isFile()) return pathToFileURL(entry).href;
      } catch {
        // 包目录缺少可读 package.json/main 时，再尝试 require.resolve 的目录解析。
      }
      const resolved = resolver(join(absolute, 'package.json'), absolute);
      return resolved === null ? null : pathToFileURL(resolved).href;
    }
  } catch {
    // 不是已存在的路径：若不像路径，则按裸包名交给 importer。
  }
  const pathLike =
    isAbsolute(raw) ||
    raw.startsWith('./') ||
    raw.startsWith('../') ||
    raw.startsWith('.\\') ||
    raw.startsWith('..\\') ||
    raw.includes('\\');
  return pathLike ? null : raw;
}

function buildCandidates(options: PlaywrightLoaderOptions): PlaywrightCandidate[] {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const packageRoot = options.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const execPath = options.execPath ?? process.execPath;
  const scanSiblings = options.scanLinkedSiblings ?? true;
  const resolver = options.resolver ?? defaultResolver;
  const candidates: PlaywrightCandidate[] = [];
  const seen = new Set<string>();
  const push = (source: string, specifier: string): void => {
    if (seen.has(specifier)) return;
    seen.add(specifier);
    candidates.push({ source, specifier });
  };

  // 1) 显式覆盖优先：部署环境可指向 profile 之外的已安装 Playwright。
  const envRaw = env.DSH_AUTOTEST_PLAYWRIGHT_MODULE?.trim();
  if (envRaw !== undefined && envRaw !== '') {
    const fromEnv = environmentSpecifier(envRaw, cwd, resolver);
    if (fromEnv !== null) push('env', fromEnv);
  }
  // 2) 常规 ESM 解析：插件从工作区 link 加载时可直接命中工作区 node_modules。
  push('bare', 'playwright');

  // 3) 逐锚点解析。每个锚点只贡献诊断标签，不向错误文本暴露真实路径。
  const anchors: Array<{ source: string; anchor: string }> = [];
  const addAnchor = (source: string, anchor: string): void => {
    anchors.push({ source, anchor: resolve(anchor) });
  };
  addAnchor('plugin', join(packageRoot, 'package.json'));
  addAnchor('cwd', join(cwd, 'package.json'));
  if (env.DSH_PROFILE_DIR !== undefined && env.DSH_PROFILE_DIR.trim() !== '') {
    addAnchor('dsh_profile', join(env.DSH_PROFILE_DIR, 'package.json'));
  }
  if (env.DSH_HOME !== undefined && env.DSH_HOME.trim() !== '') {
    const profile = env.DSH_PROFILE !== undefined && env.DSH_PROFILE.trim() !== '' ? env.DSH_PROFILE : 'web';
    addAnchor('dsh_home', join(env.DSH_HOME, 'profiles', profile, 'package.json'));
  }
  if (env.DSH_INSTALL_DIR !== undefined && env.DSH_INSTALL_DIR.trim() !== '') {
    addAnchor('dsh_install', join(env.DSH_INSTALL_DIR, 'package.json'));
  }
  addAnchor('node_dir', join(dirname(execPath), 'package.json'));
  if (env.APPDATA !== undefined && env.APPDATA.trim() !== '') {
    addAnchor('global_npm', join(env.APPDATA, 'npm', 'package.json'));
  }

  // DSH 从 profile/node_modules/dsh-autotest 安装副本加载时，同级 link 的
  // dsh-automation 指向实际工作区；沿符号链接的包锚点可找到工作区的 playwright。
  if (scanSiblings) {
    const parent = dirname(packageRoot);
    if (basename(parent) === 'node_modules') {
      try {
        const entries = readdirSync(parent, { withFileTypes: true });
        const ownName = basename(packageRoot);
        for (const entry of entries) {
          if (!entry.isSymbolicLink() || ownName === entry.name) continue;
          addAnchor('linked_sibling', join(parent, entry.name, 'package.json'));
        }
      } catch {
        // profile 的 node_modules 不存在或不可读时忽略该来源，不影响其余锚点。
      }
    }
  }

  for (const { source, anchor } of anchors) {
    const resolved = resolver(anchor, 'playwright');
    if (resolved === null) continue;
    push(source, pathToFileURL(resolved).href);
  }
  return candidates;
}

/** 同步解析首个可用的 Playwright 入口；供依赖体检等只读场景使用。 */
export function resolvePlaywrightEntry(options: PlaywrightLoaderOptions = {}): string | null {
  const candidates = buildCandidates(options);
  for (const candidate of candidates) {
    // 裸包名无法同步验证；package/cwd/profile 等锚点已覆盖正常同步解析需求。
    if (candidate.source === 'bare') continue;
    return candidate.specifier;
  }
  return null;
}

/**
 * 创建一个带缓存与失败重置的加载器。失败后清空缓存，用户安装 Playwright 或修复
 * 环境变量后无需重启进程即可重试。
 */
export function createPlaywrightLoader(
  options: PlaywrightLoaderOptions = {},
): () => Promise<Record<string, any>> {
  const importer = options.importer ?? ((specifier: string) => import(specifier));
  let cached: Promise<Record<string, any>> | null = null;
  return () => {
    if (cached !== null) return cached;
    const attempt = (async (): Promise<Record<string, any>> => {
      const candidates = buildCandidates(options);
      const tried: string[] = [];
      for (const candidate of candidates) {
        tried.push(candidate.source);
        try {
          const loaded = await importer(candidate.specifier);
          const normalized = normalizePlaywrightModule(loaded);
          if (normalized !== null) return normalized;
        } catch {
          // 该来源无法加载（模块缺失、语法不兼容等），继续尝试下一个来源；
          // 底层错误可能含路径或凭据，不直接暴露，只记录来源标签。
        }
      }
      throw new AutomationError(
        'ADAPTER_UNAVAILABLE',
        '未能加载 Playwright 模块，浏览器自动化与远程调试暂不可用',
        {
          retryable: false,
          details: { reason: 'playwright_unavailable', tried },
          hint: '请安装 playwright（如 pnpm add playwright 或 npm i -g playwright）并重载插件；也可用环境变量 DSH_AUTOTEST_PLAYWRIGHT_MODULE 指定已安装的 Playwright 包目录或入口文件',
        },
      );
    })();
    cached = attempt;
    // 失败不永久缓存，环境修复后下一次调用应重新探测。
    void attempt.catch(() => {
      if (cached === attempt) cached = null;
    });
    return attempt;
  };
}

let sharedLoader: (() => Promise<Record<string, any>>) | null = null;

/** 进程内共享的 Playwright 加载入口；PlaywrightAdapter 与远程调试共用同一结果。 */
export function loadPlaywrightModule(): Promise<Record<string, any>> {
  sharedLoader ??= createPlaywrightLoader();
  return sharedLoader();
}

/** 测试隔离：丢弃共享加载器缓存。 */
export function resetPlaywrightModuleCache(): void {
  sharedLoader = null;
}
