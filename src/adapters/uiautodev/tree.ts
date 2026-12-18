/**
 * uiautodev `/uitree` returns a JSON Node tree (tagName/rect/props/children).
 * Our shared UiAutomator normalizer consumes Android dump XML, so convert the
 * JSON tree to the equivalent `<hierarchy><node class=...>` XML. Wrapper
 * `hierarchy`/`node` rows (window containers with child windows) are flattened;
 * actual rows keep their original class name in the `class` attribute.
 */
export interface UiautodevNode {
  id?: string;
  tagName?: string;
  rect?: { x?: number; y?: number; width?: number; height?: number };
  props?: Record<string, unknown>;
  children?: UiautodevNode[];
}

export type UiautodevTreePlatform = 'android' | 'ios' | 'harmony';

const XML_ESCAPE: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};

function escapeXml(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/[&<>"']/g, (char) => XML_ESCAPE[char] ?? char);
}

const VALID_ATTR_NAME = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
const SKIPPED_PROPS = new Set(['class', 'bounds', '_id', '_rect', '_size']);

function rectBounds(node: UiautodevNode, props: Record<string, unknown>): string | null {
  const r = node.rect;
  if (
    r &&
    [r.x, r.y, r.width, r.height].every((value) => typeof value === 'number' && Number.isFinite(value))
  ) {
    const x = Math.round(r.x as number);
    const y = Math.round(r.y as number);
    // a11y helpers can report a negative height/width for a node scrolled
    // outside the viewport. UIAutomator bounds must stay non-negative so the
    // core normalizer accepts the whole frame; clamping to zero keeps the node
    // present but marks it empty/not visible instead of failing redaction.
    const width = Math.max(0, Math.round(r.width as number));
    const height = Math.max(0, Math.round(r.height as number));
    return `[${x},${y}][${x + width},${y + height}]`;
  }
  const raw = props.bounds;
  if (typeof raw === 'string' && /^\[-?\d+,-?\d+\]\[-?\d+,-?\d+\]$/.test(raw.trim())) return raw.trim();
  return null;
}

function asNode(value: unknown): UiautodevNode | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as UiautodevNode;
}

/**
 * HarmonyOS 的 uitest dumpLayout 使用 description/visible/longClickable 等属性名，
 * 与 Android 的 content-desc/visible-to-user/long-clickable 不同。这里只在 Harmony
 * 平台补齐共享 normalizer 识别所需的等价键，保留原有属性，不改动 Android/iOS 行为。
 */
function normalizeHarmonyProps(props: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...props };
  const alias = (target: string, ...sources: string[]): void => {
    if (out[target] !== undefined) return;
    for (const source of sources) {
      const value = out[source];
      if (typeof value === 'string' && value !== '') {
        out[target] = value;
        return;
      }
    }
  };
  alias('content-desc', 'description', 'accessibilityDescription');
  alias('visible-to-user', 'visible', 'visibleToUser');
  alias('resource-id', 'id');
  alias('long-clickable', 'longClickable');
  alias('enabled', 'isEnabled');
  alias('checked', 'isChecked', 'isOn');
  alias('selected', 'isSelected');
  alias('password', 'isPassword', 'password');
  alias('hint', 'hint', 'placeholder');
  return out;
}

export function uiautodevTreeToXml(rootValue: unknown, platform: UiautodevTreePlatform = 'android'): string {
  const root = asNode(rootValue);
  if (!root) return '<hierarchy></hierarchy>';
  const parts: string[] = ['<hierarchy>'];

  const emit = (raw: unknown): void => {
    const node = asNode(raw);
    if (!node) return;
    const tag = typeof node.tagName === 'string' ? node.tagName.trim() : '';
    // uiautodev wraps application windows in generic node/hierarchy rows.
    // Flatten those wrappers so the shared normalizer sees real UI widgets.
    if (tag === '' || tag === 'node' || tag === 'hierarchy') {
      const children = Array.isArray(node.children) ? node.children : [];
      for (const child of children) emit(child);
      return;
    }
    const props =
      node.props !== null && typeof node.props === 'object' && !Array.isArray(node.props)
        ? (node.props as Record<string, unknown>)
        : {};
    const attrs: string[] = [];
    const effectiveProps = platform === 'harmony' ? normalizeHarmonyProps(props) : props;
    const classFromProps = typeof props.class === 'string' ? props.class.trim() : '';
    const className = classFromProps !== '' && classFromProps !== 'node' ? classFromProps : tag;
    attrs.push(`class="${escapeXml(className)}"`);
    const bounds = rectBounds(node, props);
    if (bounds !== null) attrs.push(`bounds="${bounds}"`);
    for (const [key, value] of Object.entries(effectiveProps)) {
      if (SKIPPED_PROPS.has(key) || !VALID_ATTR_NAME.test(key)) continue;
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue;
      // A single node's text is metadata, never executable; cap runaway values
      // so a broken/injected accessibility payload cannot balloon the capture.
      const text = String(value).slice(0, 8192);
      attrs.push(`${key}="${escapeXml(text)}"`);
    }
    parts.push(`<node ${attrs.join(' ')}>`);
    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children) emit(child);
    parts.push('</node>');
  };

  const topTag = typeof root.tagName === 'string' ? root.tagName.trim() : '';
  if (topTag === 'hierarchy' || topTag === 'node' || topTag === '') {
    for (const child of Array.isArray(root.children) ? root.children : []) emit(child);
  } else {
    emit(root);
  }
  parts.push('</hierarchy>');
  return parts.join('');
}
