/**
 * Static DOM serialization scripts evaluated through Runtime.evaluate in each
 * frame's isolated world. They never interpolate page content or request data;
 * page text is only returned as data. The adapter normalizes/validates the
 * returned JSON afterwards (see structure.ts).
 */

export interface SerializedViewport {
  innerWidth: number;
  innerHeight: number;
  clientWidth?: number;
  clientHeight?: number;
  scrollX: number;
  scrollY: number;
  dpr: number;
}

export interface SerializedIframe {
  x: number;
  y: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
}

export interface SerializedNode {
  tag: string;
  role: string;
  name?: string;
  text?: string;
  id?: string;
  testId?: string;
  ariaLabel?: string;
  cssPath?: string;
  xpath?: string;
  rect: { x: number; y: number; w: number; h: number };
  styleVisible: boolean;
  enabled: boolean;
  clickable: boolean;
  inputable: boolean;
  sensitive: boolean;
  checked?: boolean;
  selected?: boolean;
  focused?: boolean;
  attributes?: Record<string, string>;
  parentIndex?: number;
  iframeOrdinal?: number;
}

export interface SerializedFrame {
  href: string;
  title?: string;
  viewport: SerializedViewport;
  nodes: SerializedNode[];
  iframes: SerializedIframe[];
  truncated?: boolean;
}

export interface LightweightProbe {
  href: string;
  title?: string;
  viewport: SerializedViewport;
  iframes: SerializedIframe[];
}

/** Full per-frame DOM snapshot. Returns a JSON string; node text is capped at 512 characters. */
export const STATIC_SERIALIZER_SOURCE = `(function () {
  try {
    var MAX_NODES = 2000;
    var MAX_TEXT = 512;
    var SKIP = { script: 1, style: 1, noscript: 1, template: 1, meta: 1, link: 1, title: 1, base: 1, source: 1, track: 1, param: 1, col: 1, colgroup: 1, br: 1, wbr: 1, head: 1 };
    var TAG_ROLE = {
      textarea: 'textbox', button: 'button', option: 'option', optgroup: 'group', img: 'img',
      h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading',
      article: 'article', aside: 'complementary', main: 'main', nav: 'navigation', header: 'banner',
      footer: 'contentinfo', form: 'form', table: 'table', thead: 'rowgroup', tbody: 'rowgroup',
      tfoot: 'rowgroup', tr: 'row', td: 'cell', th: 'columnheader', ul: 'list', ol: 'list',
      menu: 'list', li: 'listitem', dd: 'definition', dt: 'term', p: 'paragraph', dialog: 'dialog',
      details: 'group', summary: 'button', blockquote: 'blockquote', code: 'code', figure: 'figure',
      figcaption: 'caption', iframe: 'iframe', frame: 'iframe', body: 'document', html: 'document',
      hr: 'separator', progress: 'progressbar', meter: 'meter', output: 'status', video: 'video',
      audio: 'audio', canvas: 'canvas', svg: 'img', search: 'search', fieldset: 'group',
      legend: 'legend', label: 'label', time: 'time', mark: 'mark', strong: 'strong', em: 'emphasis',
      del: 'deletion', ins: 'insertion'
    };
    var TEXT_NAMED_ROLES = { button: 1, link: 1, heading: 1, option: 1, tab: 1, menuitem: 1, menuitemcheckbox: 1, menuitemradio: 1, treeitem: 1, tooltip: 1, label: 1, legend: 1 };
    var CLICKABLE_ROLES = { button: 1, link: 1, checkbox: 1, radio: 1, switch: 1, tab: 1, menuitem: 1, menuitemcheckbox: 1, menuitemradio: 1, option: 1, combobox: 1, slider: 1, spinbutton: 1, textbox: 1, searchbox: 1, listbox: 1 };

    function clean(value, limit, collapse) {
      if (typeof value !== 'string') return '';
      var text = value;
      try { text = text.normalize('NFC'); } catch (e) {}
      if (collapse) text = text.replace(/\\s+/g, ' ');
      text = text.replace(/^[\\s\\u00a0]+|[\\s\\u00a0]+$/g, '');
      if (text.length > limit) text = text.slice(0, limit);
      return text;
    }
    function txt(el) { return el && typeof el.textContent === 'string' ? el.textContent : ''; }
    function isRootEditable(el) { return el.isContentEditable === true && !(el.parentElement && el.parentElement.isContentEditable === true); }
    function hasEditableAttr(el) {
      var ce = el.getAttribute('contenteditable');
      return ce === '' || ce === 'true' || ce === 'plaintext-only';
    }

    function roleFor(el, tag, type) {
      var explicit = (el.getAttribute('role') || '').trim().toLowerCase().split(/\\s+/)[0];
      if (explicit) return explicit;
      if (tag === 'input') {
        if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'range') return 'slider';
        if (type === 'number') return 'spinbutton';
        if (type === 'search') return 'searchbox';
        if (type === 'hidden') return 'generic';
        return 'textbox';
      }
      if (tag === 'select') return (el.multiple === true || (typeof el.size === 'number' && el.size > 1)) ? 'listbox' : 'combobox';
      if (tag === 'a') return el.hasAttribute('href') ? 'link' : 'generic';
      if (TAG_ROLE[tag]) return TAG_ROLE[tag];
      if (isRootEditable(el)) return 'textbox';
      return 'generic';
    }

    function nativeLabel(el) {
      var texts = [];
      try {
        if (el.labels && el.labels.length) {
          for (var i = 0; i < el.labels.length; i++) { var t = txt(el.labels[i]); if (t) texts.push(t); }
        } else {
          var labels = document.getElementsByTagName('label');
          for (var j = 0; j < labels.length; j++) { if (labels[j].control === el) { var t2 = txt(labels[j]); if (t2) texts.push(t2); } }
        }
      } catch (e) {}
      return clean(texts.join(' '), MAX_TEXT, true);
    }

    function nameFor(el, tag, role, type) {
      var labelledby = clean(el.getAttribute('aria-labelledby') || '', 256, false);
      if (labelledby) {
        var ids = labelledby.split(/\\s+/);
        var parts = [];
        for (var k = 0; k < ids.length; k++) {
          var ref = document.getElementById(ids[k]);
          if (ref) { var part = clean(txt(ref), MAX_TEXT, true); if (part) parts.push(part); }
        }
        if (parts.length) return clean(parts.join(' '), MAX_TEXT, true);
      }
      var aria = clean(el.getAttribute('aria-label') || '', MAX_TEXT, true);
      if (aria) return aria;
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'meter' || tag === 'progress' || tag === 'output') {
        var labels = nativeLabel(el);
        if (labels) return labels;
      }
      if (tag === 'img' || tag === 'area' || (tag === 'input' && type === 'image')) {
        var alt = clean(el.getAttribute('alt') || '', MAX_TEXT, true);
        if (alt) return alt;
      }
      var placeholder = clean(el.getAttribute('placeholder') || '', MAX_TEXT, true);
      if (placeholder) return placeholder;
      if (tag === 'input' || tag === 'textarea') return clean(el.getAttribute('title') || '', MAX_TEXT, true);
      if (TEXT_NAMED_ROLES[role]) {
        var t = clean(txt(el), MAX_TEXT, true);
        if (t) return t;
      }
      return clean(el.getAttribute('title') || '', MAX_TEXT, true);
    }

    function textFor(el, tag) {
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'option' || tag === 'optgroup' || tag === 'svg' || tag === 'canvas') return '';
      if (el.isContentEditable === true) return '';
      var kids = el.children;
      if (kids && kids.length > 0) return '';
      return clean(txt(el), MAX_TEXT, false);
    }

    function inputableFor(el, tag, type) {
      if (el.disabled === true) return false;
      if (tag === 'textarea') return el.readOnly !== true;
      if (tag === 'input') {
        if (el.readOnly === true) return false;
        return type === 'text' || type === 'search' || type === 'email' || type === 'password' || type === 'url' || type === 'tel' || type === 'number';
      }
      return isRootEditable(el) && hasEditableAttr(el);
    }

    function interactiveFor(el, tag, role, type) {
      if (tag === 'button' || tag === 'summary' || tag === 'select' || tag === 'textarea' || tag === 'option') return true;
      if (tag === 'input' && type !== 'hidden') return true;
      if (tag === 'a' && el.hasAttribute('href')) return true;
      if (el.hasAttribute('onclick')) return true;
      if (CLICKABLE_ROLES[role]) return true;
      if (isRootEditable(el) && hasEditableAttr(el)) return true;
      var ti = el.getAttribute('tabindex');
      if (ti !== null && ti !== '' && !isNaN(Number(ti)) && Number(ti) >= 0) return true;
      return false;
    }

    function sensitiveFor(el, tag, type, aria) {
      if (tag === 'input' && type === 'password') return true;
      var entry = tag === 'input' || tag === 'textarea' || (isRootEditable(el) && hasEditableAttr(el));
      if (!entry) return false;
      var ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      if (/(^|\\s)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year)(\\s|$)/.test(ac)) return true;
      var hay = ((el.getAttribute('name') || '') + ' ' + (el.id || '') + ' ' + (el.getAttribute('data-testid') || '') + ' ' + (aria || '')).toLowerCase();
      return /(password|passwd|pwd|secret|token|otp|one[-_ ]?time|cvv|cvc|credit[-_ ]?card|密码|口令|验证码)/.test(hay);
    }

    function pathInfo(el) {
      var segs = [];
      var cur = el;
      var guard = 0;
      while (cur && cur.nodeType === 1 && guard < 256) {
        guard += 1;
        var tag = cur.tagName.toLowerCase();
        var nth = 1;
        var sib = cur.previousElementSibling;
        while (sib) { if (sib.tagName === cur.tagName) nth += 1; sib = sib.previousElementSibling; }
        segs.unshift({ tag: tag, nth: nth });
        if (cur === document.documentElement) break;
        cur = cur.parentElement;
      }
      var css = [];
      var xpath = [];
      for (var i = 0; i < segs.length; i++) {
        css.push(segs[i].tag + ':nth-of-type(' + segs[i].nth + ')');
        xpath.push('/' + segs[i].tag + '[' + segs[i].nth + ']');
      }
      return { css: css.join(' > '), xpath: xpath.join('') };
    }

    function rectOf(el) {
      var r = el.getBoundingClientRect();
      return { x: Number.isFinite(r.left) ? r.left : 0, y: Number.isFinite(r.top) ? r.top : 0, w: Number.isFinite(r.width) && r.width > 0 ? r.width : 0, h: Number.isFinite(r.height) && r.height > 0 ? r.height : 0 };
    }

    var nodes = [];
    var iframes = [];
    var truncated = false;

    function buildNode(el, tag, parentIndex) {
      var type = tag === 'input' ? (el.type || 'text').toLowerCase() : '';
      var role = roleFor(el, tag, type);
      var name = nameFor(el, tag, role, type);
      var ariaLabel = clean(el.getAttribute('aria-label') || '', MAX_TEXT, true);
      var enabled = !(el.disabled === true || el.getAttribute('aria-disabled') === 'true');
      var rect = rectOf(el);
      var styleVisible = false;
      try {
        var cs = getComputedStyle(el);
        styleVisible = rect.w > 0 && rect.h > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' && cs.visibility !== 'collapse' && cs.opacity !== '0';
      } catch (e) { styleVisible = false; }
      var inputable = inputableFor(el, tag, type);
      var interactive = interactiveFor(el, tag, role, type);
      var node = {
        tag: tag,
        role: role,
        name: name,
        text: textFor(el, tag),
        id: typeof el.id === 'string' && el.id.length > 0 ? el.id : '',
        testId: (el.getAttribute('data-testid') || '').slice(0, 256),
        ariaLabel: ariaLabel,
        rect: rect,
        styleVisible: styleVisible,
        enabled: enabled,
        clickable: interactive && enabled,
        inputable: inputable && enabled,
        sensitive: sensitiveFor(el, tag, type, ariaLabel),
        focused: document.activeElement === el
      };
      if (tag === 'input' || tag === 'textarea') {
        var attrs = {};
        if (tag === 'input') attrs.type = type || 'text';
        if (el.readOnly === true) attrs.readonly = 'true';
        if (Object.keys(attrs).length > 0) node.attributes = attrs;
      } else if (hasEditableAttr(el) && isRootEditable(el)) {
        node.attributes = { contenteditable: 'true' };
      }
      try {
        if (el.getAttribute('aria-checked') === 'true') node.checked = true;
        else if (el.getAttribute('aria-checked') === 'false') node.checked = false;
        else if ((tag === 'input' && (type === 'checkbox' || type === 'radio'))) node.checked = el.checked === true;
      } catch (e) {}
      try {
        if (tag === 'option') node.selected = el.selected === true;
        else if (el.getAttribute('aria-selected') === 'true') node.selected = true;
        else if (el.getAttribute('aria-selected') === 'false') node.selected = false;
      } catch (e) {}
      var paths = pathInfo(el);
      node.cssPath = paths.css;
      node.xpath = paths.xpath;
      if (parentIndex !== undefined) node.parentIndex = parentIndex;
      return node;
    }

    function visit(el, parentIndex) {
      if (nodes.length >= MAX_NODES) { truncated = true; return; }
      if (!el || el.nodeType !== 1) return;
      var tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : '';
      if (!tag || SKIP[tag]) return;
      var idx = nodes.length;
      var node = buildNode(el, tag, parentIndex);
      if (tag === 'iframe' || tag === 'frame') {
        var r = node.rect;
        var padL = 0, padT = 0;
        try { var ics = getComputedStyle(el); padL = parseFloat(ics.paddingLeft) || 0; padT = parseFloat(ics.paddingTop) || 0; } catch (e) {}
        node.iframeOrdinal = iframes.length;
        iframes.push({ x: r.x, y: r.y, w: r.w, h: r.h, cx: r.x + (el.clientLeft || 0) + padL, cy: r.y + (el.clientTop || 0) + padT });
      }
      nodes.push(node);
      if (tag === 'svg' || tag === 'canvas') return;
      var kids = el.children || [];
      for (var i = 0; i < kids.length; i++) visit(kids[i], idx);
    }

    var root = document.body || document.documentElement;
    if (root) visit(root, undefined);
    var de = document.documentElement;
    var vp = {
      innerWidth: window.innerWidth || 0,
      innerHeight: window.innerHeight || 0,
      clientWidth: de ? de.clientWidth : 0,
      clientHeight: de ? de.clientHeight : 0,
      scrollX: window.scrollX || 0,
      scrollY: window.scrollY || 0,
      dpr: window.devicePixelRatio || 1
    };
    return JSON.stringify({ href: String(location.href), title: String(document.title || '').slice(0, 256), viewport: vp, nodes: nodes, iframes: iframes, truncated: truncated });
  } catch (e) {
    return JSON.stringify({ error: true });
  }
})()`;

/** Lightweight viewport/scroll/iframe-rect probe used for tokens and live geometry checks. */
export const LIGHTWEIGHT_PROBE_SOURCE = `(function () {
  try {
    var iframes = [];
    var list = document.querySelectorAll('iframe,frame');
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      var r = el.getBoundingClientRect();
      var padL = 0, padT = 0;
      try { var cs = getComputedStyle(el); padL = parseFloat(cs.paddingLeft) || 0; padT = parseFloat(cs.paddingTop) || 0; } catch (e) {}
      iframes.push({ x: r.left, y: r.top, w: r.width > 0 ? r.width : 0, h: r.height > 0 ? r.height : 0, cx: r.left + (el.clientLeft || 0) + padL, cy: r.top + (el.clientTop || 0) + padT });
    }
    var de = document.documentElement;
    return JSON.stringify({
      href: String(location.href),
      title: String(document.title || '').slice(0, 256),
      viewport: {
        innerWidth: window.innerWidth || 0, innerHeight: window.innerHeight || 0,
        clientWidth: de ? de.clientWidth : 0, clientHeight: de ? de.clientHeight : 0,
        scrollX: window.scrollX || 0, scrollY: window.scrollY || 0, dpr: window.devicePixelRatio || 1
      },
      iframes: iframes
    });
  } catch (e) {
    return JSON.stringify({ error: true });
  }
})()`;

/**
 * Moves the caret of the currently focused editable element to the end without
 * changing its value. Used by `input` on an explicitly targeted element so the
 * following Input.insertText appends instead of inserting at a click position.
 */
export const CARET_TO_END_SOURCE = `(function () {
  try {
    var el = document.activeElement;
    if (!el) return JSON.stringify({ ok: false, reason: 'no_focus' });
    var tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea') {
      if (el.readOnly === true || el.disabled === true) return JSON.stringify({ ok: false, reason: 'not_editable' });
      try { el.focus(); var len = typeof el.value === 'string' ? el.value.length : 0; el.setSelectionRange(len, len); } catch (e) { return JSON.stringify({ ok: false, reason: 'selection_failed' }); }
      return JSON.stringify({ ok: true, tag: tag });
    }
    if (el.isContentEditable === true) {
      try {
        var sel = window.getSelection();
        if (!sel) return JSON.stringify({ ok: false, reason: 'selection_unavailable' });
        var range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      } catch (e2) { return JSON.stringify({ ok: false, reason: 'selection_failed' }); }
      return JSON.stringify({ ok: true, tag: tag });
    }
    return JSON.stringify({ ok: false, reason: 'not_editable' });
  } catch (e3) {
    return JSON.stringify({ ok: false, reason: 'caret_failed' });
  }
})()`;

/** Safe JSON parsing helper for script results (returns null for malformed/non-object payloads). */
export function parseScriptJson(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}
