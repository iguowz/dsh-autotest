import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseArgs } from 'node:util';
import { WEB_PLAYGROUND_DEFAULT_PORT } from '../../core/builtin-case-templates.js';

export interface WebPlaygroundOptions {
  /** 默认 43179；测试传 0 使用临时端口。 */
  port?: number;
  /** 仅允许回环地址，演练场不暴露到局域网。 */
  host?: string;
}

export interface WebPlaygroundHandle {
  url: string;
  port: number;
  close(): Promise<void>;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

const SHARED_STYLE = `
:root{color-scheme:light;--bg:#f5f7fb;--card:#ffffff;--ink:#172033;--muted:#5c6b82;--line:#d8e0ec;--blue:#2563eb;--blue-soft:#e8efff;--green:#0f766e;--red:#b42318;--red-soft:#fff1f0}
*{box-sizing:border-box}
body{margin:0;font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;background:linear-gradient(180deg,#eef3fb,#f8fafc 320px);color:var(--ink);min-height:100vh}
a{color:var(--blue)}
.hero,.nav,main{max-width:860px;margin:0 auto;padding:0 20px}
.hero{padding-top:30px}
.eyebrow{margin:0 0 6px;color:var(--blue);font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase}
h1{margin:0 0 8px;font-size:28px;line-height:1.25}
h2{margin:0 0 12px;font-size:18px}
.lead{margin:0;color:var(--muted);line-height:1.6}
.back{display:inline-block;margin-bottom:14px;font-size:13px;text-decoration:none;font-weight:600}
.nav{display:flex;gap:10px;flex-wrap:wrap;margin-top:20px}
.nav a{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:9px 14px;text-decoration:none;font-weight:600;box-shadow:0 1px 2px rgba(15,23,42,.04)}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px;margin-top:16px;box-shadow:0 6px 18px rgba(15,23,42,.05)}
main{padding-bottom:40px}
main.card{margin-top:20px}
.stack{display:flex;flex-direction:column;gap:16px}
.feature-list{margin:0;padding-left:20px;color:var(--muted);line-height:1.8}
.field{display:flex;flex-direction:column;gap:6px;margin-bottom:14px}
label{font-size:13px;font-weight:650;color:var(--ink)}
input[type="text"],textarea{width:100%;font:inherit;border:1px solid var(--line);border-radius:8px;padding:9px 11px;background:#fff;color:var(--ink)}
input[type="text"]:focus,textarea:focus{outline:2px solid #93c5fd;outline-offset:1px;border-color:var(--blue)}
.check{display:inline-flex;align-items:center;gap:8px;margin:0 0 14px;font-weight:550;cursor:pointer}
.btn{font:inherit;font-weight:650;border:1px solid var(--line);border-radius:8px;padding:8px 14px;background:#fff;color:var(--ink);cursor:pointer}
.btn:hover{border-color:var(--blue)}
.btn.primary{background:var(--blue);border-color:var(--blue);color:#fff}
.btn.primary:hover{filter:brightness(1.06)}
.toolbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px}
.toolbar label{margin-right:2px}
.toolbar input{flex:1 1 200px;min-width:0}
.muted{color:var(--muted);font-size:13px;margin:0 0 10px}
.counter{display:inline-block;min-width:120px;border-radius:8px;padding:7px 10px;background:var(--blue-soft);color:#1d4ed8;font-weight:650}
.error{margin:12px 0 0;border-radius:8px;padding:10px 12px;background:var(--red-soft);color:var(--red);font-weight:600}
.result{margin-top:16px;border-radius:10px;padding:14px 16px;background:#ecfdf5;border:1px solid #a7f3d0}
.result h2{color:var(--green);margin-bottom:6px}
#result-summary{margin:0;font-weight:600;color:#065f46}
.catalog{list-style:none;margin:0 0 12px;padding:0;display:flex;flex-direction:column;gap:8px}
.catalog-item{display:flex;align-items:center;justify-content:space-between;gap:12px;border:1px solid var(--line);border-radius:10px;padding:10px 12px}
.item-title{font-weight:650}
iframe{width:100%;height:260px;border:1px solid var(--line);border-radius:10px;background:#fff}
.stack .card{margin-top:0}
`.trim();

const HOME_BODY = `<header class="hero"><p class="eyebrow">DSH AutoTest · Web Playground</p><h1>浏览器自动化演练场</h1><p class="lead">离线、确定性、可重复的 Web 自动化场景，用真实浏览器验证受控操作与断言。</p></header>
<nav class="nav" aria-label="场景导航">
<a id="nav-form" href="/form">表单校验</a>
<a id="nav-search" href="/catalog">搜索与收藏</a>
<a id="nav-frame" href="/frame">iframe 嵌套</a>
</nav>
<main>
<section class="card" aria-labelledby="scenes-title">
<h2 id="scenes-title">可选场景</h2>
<ul class="feature-list">
<li>表单必填校验与提交回显</li>
<li>搜索过滤、动态计数与收藏状态</li>
<li>iframe 上下文切换与外层/内层独立交互</li>
</ul>
</section>
<section class="card">
<h2>首页计数</h2>
<button id="home-counter" type="button" class="btn">首页计数</button>
<output id="home-count" class="counter">首页点击 0</output>
</section>
</main>
<script>
(function () {
  var count = 0;
  document.getElementById('home-counter').addEventListener('click', function () {
    count += 1;
    document.getElementById('home-count').textContent = '首页点击 ' + count;
  });
})();
</script>`;

const FORM_BODY = `<header class="hero"><a class="back" href="/">← 返回演练场</a><h1>用户资料表单</h1><p class="lead">校验必填项与勾选状态，提交后在页面内即时回显结果。</p></header>
<main class="card">
<form id="profile-form" novalidate>
<div class="field"><label for="full-name">姓名</label><input id="full-name" name="fullName" type="text" placeholder="请输入姓名" autocomplete="off" /></div>
<div class="field"><label for="note">备注</label><textarea id="note" name="note" rows="3" placeholder="可选备注"></textarea></div>
<label class="check"><input id="agree" type="checkbox" /> 同意演示条款</label>
<div class="actions"><button id="submit-profile" type="button" class="btn primary">提交资料</button></div>
</form>
<div id="form-feedback"></div>
</main>
<script>
(function () {
  var feedback = document.getElementById('form-feedback');
  function clearFeedback() {
    feedback.replaceChildren();
  }
  function showError(message) {
    clearFeedback();
    var error = document.createElement('p');
    error.id = 'form-error';
    error.className = 'error';
    error.setAttribute('role', 'alert');
    error.textContent = message;
    feedback.appendChild(error);
  }
  document.getElementById('submit-profile').addEventListener('click', function () {
    var name = document.getElementById('full-name').value.trim();
    var note = document.getElementById('note').value.trim();
    if (!name) {
      showError('请填写姓名');
      return;
    }
    if (!document.getElementById('agree').checked) {
      showError('请先同意演示条款');
      return;
    }
    clearFeedback();
    var result = document.createElement('section');
    result.id = 'result-panel';
    result.className = 'result';
    result.setAttribute('aria-live', 'polite');
    var heading = document.createElement('h2');
    heading.textContent = '提交成功';
    var summary = document.createElement('p');
    summary.id = 'result-summary';
    summary.textContent = '你好 ' + name + '，备注：' + (note || '无');
    result.appendChild(heading);
    result.appendChild(summary);
    feedback.appendChild(result);
  });
})();
</script>`;

const CATALOG_BODY = `<header class="hero"><a class="back" href="/">← 返回演练场</a><h1>组件目录</h1><p class="lead">输入关键词过滤组件，并收藏感兴趣的项目。</p></header>
<main class="card">
<div class="toolbar">
<label for="catalog-search">搜索组件</label>
<input id="catalog-search" type="text" placeholder="搜索组件" autocomplete="off" />
<button id="reset-search" type="button" class="btn">清空搜索</button>
</div>
<p id="visible-count" class="muted" aria-live="polite">显示 4 项</p>
<ul id="catalog-list" class="catalog">
<li class="catalog-item"><span class="item-title">Alpha 按钮</span><button type="button" class="btn fav" data-testid="fav-alpha" data-fav="alpha">收藏</button></li>
<li class="catalog-item"><span class="item-title">Beta 输入框</span><button type="button" class="btn fav" data-testid="fav-beta" data-fav="beta">收藏</button></li>
<li class="catalog-item"><span class="item-title">Gamma 弹窗</span><button type="button" class="btn fav" data-testid="fav-gamma" data-fav="gamma">收藏</button></li>
<li class="catalog-item"><span class="item-title">Delta 标签页</span><button type="button" class="btn fav" data-testid="fav-delta" data-fav="delta">收藏</button></li>
</ul>
<p id="empty-state" class="error" hidden>没有匹配的组件</p>
<div class="toolbar">
<span> </span>
<button id="fav-count-btn" type="button" class="btn">收藏总数</button>
<output id="fav-count" class="counter">已收藏 0 项</output>
</div>
</main>
<script>
(function () {
  var input = document.getElementById('catalog-search');
  var catalogList = document.getElementById('catalog-list');
  var items = Array.prototype.slice.call(catalogList.querySelectorAll('.catalog-item'));
  var empty = document.getElementById('empty-state');
  var count = document.getElementById('visible-count');
  var favCount = document.getElementById('fav-count');
  var favorites = new Set();
  function update() {
    var query = input.value.trim().toLowerCase();
    var shown = items.filter(function (li) {
      var title = li.querySelector('.item-title').textContent.toLowerCase();
      return title.indexOf(query) !== -1;
    });
    catalogList.replaceChildren.apply(catalogList, shown);
    count.textContent = '显示 ' + shown.length + ' 项';
    empty.hidden = shown.length !== 0;
  }
  input.addEventListener('input', update);
  document.getElementById('reset-search').addEventListener('click', function () {
    input.value = '';
    update();
  });
  catalogList.addEventListener('click', function (event) {
    var target = event.target instanceof Element ? event.target.closest('button[data-fav]') : null;
    if (!target) return;
    var key = target.getAttribute('data-fav');
    if (favorites.has(key)) {
      favorites.delete(key);
      target.textContent = '收藏';
    } else {
      favorites.add(key);
      target.textContent = '已收藏';
    }
    favCount.textContent = '已收藏 ' + favorites.size + ' 项';
  });
})();
</script>`;

const FRAME_BODY = `<header class="hero"><a class="back" href="/">← 返回演练场</a><h1>iframe 嵌套页面</h1><p class="lead">外层页面与内嵌表单各自计数，用于验证 frame_path 上下文切换。</p></header>
<main class="stack">
<section class="card">
<h2>外层页面</h2>
<button id="outer-btn" type="button" class="btn">外层按钮</button>
<output id="outer-count" class="counter">外层点击 0</output>
</section>
<section class="card">
<h2>内嵌 iframe</h2>
<iframe id="demo-frame" title="内嵌表单" src="/frame-inner"></iframe>
</section>
</main>
<script>
(function () {
  var count = 0;
  document.getElementById('outer-btn').addEventListener('click', function () {
    count += 1;
    document.getElementById('outer-count').textContent = '外层点击 ' + count;
  });
})();
</script>`;

const FRAME_INNER_BODY = `<main class="card">
<h1>内嵌表单</h1>
<div class="field"><label for="frame-name">iframe 姓名</label><input id="frame-name" type="text" placeholder="iframe 姓名" autocomplete="off" /></div>
<div class="actions"><button id="frame-submit" type="button" class="btn primary">确认内嵌输入</button></div>
<output id="frame-result" class="counter">等待输入</output>
</main>
<script>
(function () {
  document.getElementById('frame-submit').addEventListener('click', function () {
    var name = document.getElementById('frame-name').value.trim();
    document.getElementById('frame-result').textContent = '内嵌已确认：' + (name || '空');
  });
})();
</script>`;

function renderPage(title: string, body: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>${SHARED_STYLE}</style>
</head>
<body>
${body}
</body>
</html>`;
}

const PAGES: Readonly<Record<string, string>> = {
  '/': renderPage('浏览器自动化演练场', HOME_BODY),
  '/form': renderPage('用户资料表单 · 演练场', FORM_BODY),
  '/catalog': renderPage('组件目录 · 演练场', CATALOG_BODY),
  '/frame': renderPage('iframe 嵌套页面 · 演练场', FRAME_BODY),
  '/frame-inner': renderPage('内嵌表单 · 演练场', FRAME_INNER_BODY),
};

function validatePort(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 65_535) {
    throw new Error('web-playground port 必须是 0..65535 的整数');
  }
  return value;
}

/**
 * 启动仅绑定回环地址的演练场 HTTP 服务。页面全部内联、无外部资源、无持久化写入，
 * 浏览器用例可在完全离线环境重复执行。
 */
export async function createWebPlaygroundServer(
  options: WebPlaygroundOptions = {},
): Promise<WebPlaygroundHandle> {
  const host = options.host ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(host)) throw new Error('web-playground 仅允许绑定回环地址');
  const port = validatePort(options.port ?? WEB_PLAYGROUND_DEFAULT_PORT);
  const server = http.createServer((req, res) => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' });
      res.end('method not allowed');
      return;
    }
    const commonHeaders = {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-src 'self'; connect-src 'none'; img-src 'none'; base-uri 'none'; form-action 'none'",
    };
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204, commonHeaders);
      res.end();
      return;
    }
    const body = PAGES[url.pathname];
    if (body === undefined) {
      res.writeHead(404, { ...commonHeaders, 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    res.writeHead(200, {
      ...commonHeaders,
      'content-type': 'text/html; charset=utf-8',
      'content-length': Buffer.byteLength(body),
    });
    res.end(method === 'HEAD' ? undefined : body);
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
  const address = server.address() as AddressInfo | null;
  if (address === null) throw new Error('web-playground 未能获取监听端口');
  const displayHost = host === '::1' ? '[::1]' : host;
  let closed: Promise<void> | null = null;
  return {
    url: `http://${displayHost}:${address.port}/`,
    port: address.port,
    close: () => {
      closed ??= new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections?.();
      });
      return closed;
    },
  };
}

const HELP = [
  'dsh-autotest web-playground — 启动离线浏览器自动化演练场',
  '',
  'Usage: dsh-autotest web-playground [--port 43179] [--host 127.0.0.1]',
  '',
  '页面：/  表单 /form  搜索与收藏 /catalog  iframe /frame',
  '仅可绑定回环地址；配合 examples/cases/web-*.dsl.json 或工作台内置 Web 模板使用。',
].join('\n');

export async function runWebPlayground(
  argv: readonly string[],
  options: {
    signal?: AbortSignal;
    stdout?: (text: string) => void;
    stderr?: (text: string) => void;
  } = {},
): Promise<number> {
  const stdout = options.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = options.stderr ?? ((text: string) => process.stderr.write(text));
  let parsed: { values: { port?: string; host?: string; help?: boolean } };
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: false,
      strict: true,
      options: {
        port: { type: 'string' },
        host: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    stderr(`dsh-autotest web-playground: ${error instanceof Error ? error.message : '参数非法'}\n`);
    return 2;
  }
  if (parsed.values.help) {
    stdout(`${HELP}\n`);
    return 0;
  }
  let port = WEB_PLAYGROUND_DEFAULT_PORT;
  if (parsed.values.port !== undefined) {
    const raw = parsed.values.port;
    if (!/^\d+$/.test(raw)) {
      stderr('dsh-autotest web-playground: --port 必须是整数\n');
      return 2;
    }
    port = Number(raw);
  }
  let handle: WebPlaygroundHandle;
  try {
    handle = await createWebPlaygroundServer({
      port,
      ...(parsed.values.host !== undefined ? { host: parsed.values.host } : {}),
    });
  } catch (error) {
    stderr(`dsh-autotest web-playground: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  stdout(`web-playground listening on ${handle.url}\n`);
  stdout('按 Ctrl+C 停止。用例目标 origin：' + new URL(handle.url).origin + '\n');
  const signal = options.signal;
  if (signal?.aborted) {
    await handle.close();
    return 0;
  }
  await new Promise<void>((resolve) => {
    if (signal === undefined) return;
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
  await handle.close();
  return 0;
}
