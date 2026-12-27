/**
 * 浏览器内置用例模板：纯数据构建器，不依赖 Node API，可被服务端测试、CLI 示例生成
 * 与浏览器工作台客户端共同复用，保证“内置模板”和 examples/cases 下的真实 DSL 一致。
 */
export const WEB_PLAYGROUND_DEFAULT_PORT = 43179;
export const WEB_PLAYGROUND_DEFAULT_BASE_URL = `http://127.0.0.1:${WEB_PLAYGROUND_DEFAULT_PORT}`;

export type BuiltinWebTemplateId = 'web-form' | 'web-search' | 'web-navigation';

export interface BuiltinWebTemplateInfo {
  id: BuiltinWebTemplateId;
  /** 默认中文名；服务端/示例使用此名称，客户端按 i18n 覆盖展示。 */
  name: string;
  /** 场景说明（中文默认值；客户端展示时本地化）。 */
  description: string;
  tag: string;
  step_count: number;
}

export const BUILTIN_WEB_TEMPLATES: readonly BuiltinWebTemplateInfo[] = Object.freeze([
  {
    id: 'web-form',
    name: '浏览器表单校验与提交',
    description: '必填校验、错误提示、输入/替换文本、复选框与提交结果回显的完整 Web 链路。',
    tag: 'Web 表单',
    step_count: 10,
  },
  {
    id: 'web-search',
    name: '浏览器搜索筛选与收藏',
    description: '搜索框过滤列表、可见数量校验、隐藏项不可见、收藏计数与清空搜索恢复。',
    tag: 'Web 交互',
    step_count: 11,
  },
  {
    id: 'web-navigation',
    name: '浏览器导航、链接跳转与 iframe',
    description: '链接跳转与 URL 断言、iframe 上下文切换与切回、内层与外层控件独立交互。',
    tag: 'Web 导航',
    step_count: 19,
  },
]);

export function normalizePlaygroundBaseUrl(baseUrl?: string): string {
  const raw =
    baseUrl === undefined || baseUrl.trim() === '' ? WEB_PLAYGROUND_DEFAULT_BASE_URL : baseUrl.trim();
  return raw.replace(/\/+$/, '');
}

/**
 * 生成目标可执行的 Web DSL。每一步只使用真实受控能力（navigate/click/input/
 * set_text/switch_context/assert/wait_stable），动作步骤自带智能等待，用例中
 * 显式设置的 wait_stable 仍按原样保留并执行；不包含脚本、变量或外部网络依赖；
 * 目标页面由 `dsh-autotest web-playground` 在本机回环端口提供。
 */
export function buildBuiltinWebTemplateDsl(
  id: BuiltinWebTemplateId,
  options: { target: string | Record<string, unknown>; name?: string; baseUrl?: string },
): Record<string, unknown> {
  const base = normalizePlaygroundBaseUrl(options.baseUrl);
  const common = {
    dsl_version: 1,
    target: options.target,
    timeout_ms: 90_000,
    evidence: { screenshots: 'each_step', structures: 'on_failure', metrics: true },
  } as const;
  const navigateTo = (path: string) => ({
    action: 'navigate',
    url: `${base}${path}`,
    timeout_ms: 15_000,
    wait: { stable: true, quiet_ms: 200, timeout_ms: 10_000 },
  });
  const waitStable = (quiet = 200, timeout = 8_000) => ({
    action: 'wait_stable',
    quiet_ms: quiet,
    timeout_ms: timeout,
  });
  const factAssert = (id: string, that: 'url_matches', expected: string) => ({
    id,
    that,
    expected,
  });
  const locatorAssert = (
    id: string,
    that: 'element_exists' | 'element_not_exists' | 'element_visible' | 'text_contains',
    by: Record<string, unknown>,
    expected?: string,
  ) => ({
    id,
    that,
    by,
    ...(expected !== undefined ? { expected } : {}),
  });
  if (id === 'web-form') {
    const name = options.name ?? BUILTIN_WEB_TEMPLATES.find((item) => item.id === id)!.name;
    return {
      ...common,
      name,
      description: BUILTIN_WEB_TEMPLATES.find((item) => item.id === id)!.description,
      steps: [
        navigateTo('/form'),
        waitStable(),
        {
          action: 'assert',
          continue_on_failure: false,
          assertions: [
            factAssert('form-url', 'url_matches', `${base}/form`),
            locatorAssert('form-heading', 'element_visible', {
              type: 'role',
              value: 'heading',
              name: '用户资料表单',
            }),
            locatorAssert('name-ready', 'element_visible', { type: 'id', value: 'full-name' }),
            locatorAssert('submit-ready', 'element_visible', { type: 'id', value: 'submit-profile' }),
            locatorAssert('error-initially-hidden', 'element_not_exists', {
              type: 'id',
              value: 'form-error',
            }),
          ],
        },
        {
          action: 'click',
          by: { type: 'id', value: 'submit-profile' },
          wait: { stable: true, quiet_ms: 150, timeout_ms: 8_000 },
        },
        {
          action: 'assert',
          continue_on_failure: false,
          assertions: [
            locatorAssert(
              'required-error',
              'text_contains',
              { type: 'id', value: 'form-error' },
              '请填写姓名',
            ),
            locatorAssert('result-stays-hidden', 'element_not_exists', { type: 'id', value: 'result-panel' }),
          ],
        },
        {
          action: 'input',
          by: { type: 'id', value: 'full-name' },
          text: 'Ada',
          wait: { stable: false },
        },
        {
          action: 'set_text',
          by: { type: 'id', value: 'note' },
          text: 'final note',
          wait: { stable: false },
        },
        {
          action: 'click',
          by: { type: 'id', value: 'agree' },
          wait: { stable: true, quiet_ms: 150, timeout_ms: 8_000 },
        },
        {
          action: 'click',
          by: { type: 'id', value: 'submit-profile' },
          wait: { stable: true, quiet_ms: 150, timeout_ms: 8_000 },
        },
        {
          action: 'assert',
          continue_on_failure: false,
          assertions: [
            locatorAssert('result-visible', 'element_visible', { type: 'id', value: 'result-panel' }),
            locatorAssert(
              'result-summary',
              'text_contains',
              { type: 'id', value: 'result-summary' },
              // 输入值属于会话秘密集合，安全树会将其脱敏为 [REDACTED]；
              // 断言稳定的回显文案而不断言原始输入，既验证提交也不泄露输入。
              '备注：',
            ),
            locatorAssert('error-cleared', 'element_not_exists', { type: 'id', value: 'form-error' }),
          ],
        },
      ],
    };
  }
  if (id === 'web-search') {
    const name = options.name ?? BUILTIN_WEB_TEMPLATES.find((item) => item.id === id)!.name;
    return {
      ...common,
      name,
      description: BUILTIN_WEB_TEMPLATES.find((item) => item.id === id)!.description,
      steps: [
        navigateTo('/catalog'),
        waitStable(),
        {
          action: 'assert',
          continue_on_failure: false,
          assertions: [
            factAssert('catalog-url', 'url_matches', `${base}/catalog`),
            locatorAssert('search-ready', 'element_visible', { type: 'id', value: 'catalog-search' }),
            locatorAssert(
              'initial-count',
              'text_contains',
              { type: 'id', value: 'visible-count' },
              '显示 4 项',
            ),
            locatorAssert('alpha-fav-visible', 'element_visible', { type: 'test_id', value: 'fav-alpha' }),
          ],
        },
        {
          action: 'set_text',
          by: { type: 'id', value: 'catalog-search' },
          text: 'Beta',
          wait: { stable: true, quiet_ms: 150, timeout_ms: 8_000 },
        },
        {
          action: 'assert',
          continue_on_failure: false,
          assertions: [
            locatorAssert(
              'filtered-count',
              'text_contains',
              { type: 'id', value: 'visible-count' },
              '显示 1 项',
            ),
            locatorAssert('beta-fav-visible', 'element_visible', { type: 'test_id', value: 'fav-beta' }),
            locatorAssert('alpha-hidden-by-filter', 'element_not_exists', {
              type: 'test_id',
              value: 'fav-alpha',
            }),
          ],
        },
        {
          action: 'click',
          by: { type: 'test_id', value: 'fav-beta' },
          wait: { stable: true, quiet_ms: 150, timeout_ms: 8_000 },
        },
        {
          action: 'assert',
          continue_on_failure: false,
          assertions: [
            locatorAssert('favorite-one', 'text_contains', { type: 'id', value: 'fav-count' }, '已收藏 1 项'),
          ],
        },
        {
          action: 'click',
          by: { type: 'id', value: 'reset-search' },
          wait: { stable: true, quiet_ms: 150, timeout_ms: 8_000 },
        },
        {
          action: 'assert',
          continue_on_failure: false,
          assertions: [
            locatorAssert(
              'restored-count',
              'text_contains',
              { type: 'id', value: 'visible-count' },
              '显示 4 项',
            ),
            locatorAssert('alpha-fav-visible-again', 'element_visible', {
              type: 'test_id',
              value: 'fav-alpha',
            }),
          ],
        },
        {
          action: 'click',
          by: { type: 'test_id', value: 'fav-alpha' },
          wait: { stable: true, quiet_ms: 150, timeout_ms: 8_000 },
        },
        {
          action: 'assert',
          continue_on_failure: false,
          assertions: [
            locatorAssert('favorite-two', 'text_contains', { type: 'id', value: 'fav-count' }, '已收藏 2 项'),
          ],
        },
      ],
    };
  }
  const name = options.name ?? BUILTIN_WEB_TEMPLATES.find((item) => item.id === id)!.name;
  return {
    ...common,
    name,
    description: BUILTIN_WEB_TEMPLATES.find((item) => item.id === id)!.description,
    steps: [
      navigateTo('/'),
      waitStable(),
      {
        action: 'assert',
        continue_on_failure: false,
        assertions: [
          factAssert('home-url', 'url_matches', `${base}/`),
          locatorAssert('home-heading', 'element_visible', {
            type: 'role',
            value: 'heading',
            name: '浏览器自动化演练场',
          }),
          locatorAssert('nav-frame-visible', 'element_visible', { type: 'id', value: 'nav-frame' }),
        ],
      },
      {
        action: 'click',
        by: { type: 'id', value: 'nav-frame' },
        wait: { stable: true, quiet_ms: 200, timeout_ms: 10_000 },
      },
      waitStable(),
      {
        action: 'assert',
        continue_on_failure: false,
        assertions: [
          factAssert('frame-page-url', 'url_matches', `${base}/frame`),
          locatorAssert('frame-heading', 'element_visible', {
            type: 'role',
            value: 'heading',
            name: 'iframe 嵌套页面',
          }),
          locatorAssert('outer-button-visible', 'element_visible', { type: 'id', value: 'outer-btn' }),
        ],
      },
      { action: 'switch_context', frame_path: ['main', 'iframe-0'] },
      waitStable(),
      {
        action: 'assert',
        continue_on_failure: false,
        assertions: [
          locatorAssert('inner-name-visible', 'element_visible', { type: 'id', value: 'frame-name' }),
          locatorAssert('inner-submit-visible', 'element_visible', { type: 'id', value: 'frame-submit' }),
        ],
      },
      {
        action: 'set_text',
        by: { type: 'id', value: 'frame-name' },
        text: 'Ada',
        wait: { stable: false },
      },
      {
        action: 'click',
        by: { type: 'id', value: 'frame-submit' },
        wait: { stable: true, quiet_ms: 150, timeout_ms: 8_000 },
      },
      {
        action: 'assert',
        continue_on_failure: false,
        assertions: [
          locatorAssert(
            'inner-result',
            'text_contains',
            { type: 'id', value: 'frame-result' },
            '内嵌已确认：',
          ),
        ],
      },
      { action: 'switch_context', frame_path: ['main'] },
      waitStable(),
      {
        action: 'click',
        by: { type: 'id', value: 'outer-btn' },
        wait: { stable: true, quiet_ms: 150, timeout_ms: 8_000 },
      },
      {
        action: 'assert',
        continue_on_failure: false,
        assertions: [
          locatorAssert('outer-count', 'text_contains', { type: 'id', value: 'outer-count' }, '外层点击 1'),
          locatorAssert('back-to-main-frame', 'element_exists', { type: 'id', value: 'outer-btn' }),
        ],
      },
      navigateTo('/catalog'),
      waitStable(),
      {
        action: 'assert',
        continue_on_failure: false,
        assertions: [
          factAssert('catalog-after-navigate', 'url_matches', `${base}/catalog`),
          locatorAssert('catalog-search-visible', 'element_visible', { type: 'id', value: 'catalog-search' }),
        ],
      },
    ],
  };
}
