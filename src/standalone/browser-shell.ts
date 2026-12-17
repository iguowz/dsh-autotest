// 独立页面的运行时壳与 DSH 宿主适配层：仅实现面板使用的 effect/locale/slots 契约。
export const STANDALONE_RENDER_JS = `
(function () {
  var vendor = window.HarnessVendor;
  function requireFn(id) {
    if (id === 'react') return vendor.React;
    if (id === 'react/jsx-runtime') return vendor.jsxRuntime;
    if (id === 'react-dom') return vendor.ReactDOM;
    if (id === 'react-dom/client') return vendor.ReactDOMClient;
    throw new Error('dsh-autotest: unknown module ' + id);
  }
  var mod = window.__pluginDefinition.factory(requireFn);
  var dictionaries = {};
  var registrations = [];
  window.__lang = 'zh';
  var ctx = {
    effect: function (fn) { return fn(); },
    locale: {
      register: function (ns, dicts) { dictionaries[ns] = dicts; return function () {}; },
      bind: function (ns) {
        return function (key, vars) {
          var d = dictionaries[ns] || {};
          var dict = d[window.__lang] || d.zh || {};
          var text = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key;
          if (vars) Object.keys(vars).forEach(function (k) {
            text = text.split('{' + k + '}').join(String(vars[k]));
          });
          return text;
        };
      },
    },
    slots: {
      inject: function (name, callback) { return callback(); },
      register: function (options, component) {
        registrations.push({ options: options, component: component });
        return function () {};
      },
    },
  };
  mod.apply(ctx);
  window.__harness = { registered: registrations, module: mod };
  var main = null;
  registrations.forEach(function (r) {
    if (r.options.name === 'main') main = r;
  });
  if (!main) throw new Error('dsh-autotest: main slot was not registered');
  function makeT() { return ctx.locale.bind('dsh-autotest.explorer'); }
  var rootEl = document.getElementById('root');
  var root = vendor.ReactDOMClient.createRoot(rootEl);
  root.render(vendor.React.createElement(main.component, { t: makeT() }));
  window.__setLang = function (lang) {
    window.__lang = lang;
    root.render(vendor.React.createElement(main.component, { t: makeT() }));
  };
  window.__unmount = function () { root.unmount(); };
})();
`;
export const STANDALONE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>dsh-autotest · AutoTest Workbench</title>
<style>
:root{--dsw-alias-bg-base:#ffffff;--dsw-alias-bg-layer-1:#f6f7f9;--dsw-alias-bg-layer-2:#eef0f3;--dsw-alias-border-l1:#e2e4e8;--dsw-alias-border-l2:#c7cbd2;--dsw-alias-label-primary:#1f2328;--dsw-alias-label-secondary:#5c636d;--dsw-alias-brand-primary:#2f6feb;--dsw-alias-state-success-primary:#1a7f37;--dsw-alias-state-error-primary:#cf222e;--dsw-alias-state-warn-primary:#9a6700;}
html,body,#root{margin:0;min-height:100%;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;}
</style>
</head>
<body><div id="root"></div>
<script src="/vendor.js"></script>
<script>window.__pluginDefinition=null;window.__ModuleLoader__={load:function(def){window.__pluginDefinition=def;}};</script>
<script src="/client.js"></script>
<script src="/render.js"></script>
</body></html>
`;
