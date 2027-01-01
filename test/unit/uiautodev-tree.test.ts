import { describe, expect, it } from 'vitest';
import { uiautodevTreeToXml } from '../../src/adapters/uiautodev/tree.js';
import { parseUiAutomatorXml, roleForUiClass } from '../../src/adapters/adb/ui-xml.js';

/** HarmonyOS uitest dumpLayout 经 uiautodev 返回的 Node 树（type/id/description/visible 等属性）。 */
const HARMONY_TREE = {
  id: 'root',
  tagName: 'hierarchy',
  rect: { x: 0, y: 0, width: 300, height: 600 },
  props: {},
  children: [
    {
      id: 'n1',
      tagName: 'WindowScene',
      rect: { x: 0, y: 0, width: 300, height: 600 },
      props: {},
      children: [
        {
          id: 'n2',
          tagName: 'Stack',
          rect: { x: 0, y: 0, width: 300, height: 600 },
          props: {},
          children: [
            {
              id: 'n3',
              tagName: 'Button',
              rect: { x: 10, y: 20, width: 100, height: 40 },
              props: {
                id: 'loginBtn',
                text: '登录',
                description: '登录按钮',
                clickable: 'true',
                enabled: 'true',
                visible: 'true',
              },
              children: [],
            },
            {
              id: 'n4',
              tagName: 'TextInput',
              rect: { x: 10, y: 80, width: 200, height: 40 },
              props: {
                id: 'usernameInput',
                text: '',
                description: '用户名',
                hint: '请输入用户名',
                clickable: 'true',
                enabled: 'true',
                visible: 'true',
              },
              children: [],
            },
            {
              id: 'n5',
              tagName: 'Text',
              rect: { x: 10, y: 140, width: 100, height: 24 },
              props: { id: 'hiddenText', text: '隐藏', description: '隐藏文本', visible: 'false' },
              children: [],
            },
            {
              id: 'n6',
              tagName: 'Toggle',
              rect: { x: 10, y: 170, width: 60, height: 30 },
              props: {
                id: 'autoToggle',
                text: '自动播放',
                clickable: 'true',
                enabled: 'true',
                visible: 'true',
                checked: 'true',
              },
              children: [],
            },
            {
              id: 'n7',
              tagName: 'TextArea',
              rect: { x: 10, y: 220, width: 200, height: 60 },
              props: {
                id: 'noteArea',
                hint: '备注',
                clickable: 'true',
                enabled: 'true',
                visible: 'true',
              },
              children: [],
            },
            {
              id: 'n8',
              tagName: 'TextInput',
              rect: { x: 10, y: 300, width: 200, height: 40 },
              props: {
                id: 'passwordInput',
                hint: '密码',
                clickable: 'true',
                enabled: 'true',
                visible: 'true',
              },
              children: [],
            },
          ],
        },
      ],
    },
  ],
};

describe('uiautodev HarmonyOS tree normalization', () => {
  it('maps ArkUI layout attributes into shared UI Automation semantics', () => {
    const xml = uiautodevTreeToXml(HARMONY_TREE, 'harmony');
    expect(xml).toContain('content-desc="登录按钮"');
    expect(xml).toContain('content-desc="用户名"');
    expect(xml).toContain('resource-id="loginBtn"');
    expect(xml).toContain('visible-to-user="false"');

    const parsed = parseUiAutomatorXml(xml);
    const byId = new Map(parsed.nodes.map((node) => [node.resource_id, node]));

    expect(byId.get('loginBtn')).toMatchObject({
      role: 'button',
      name: '登录按钮',
      text: '登录',
      clickable: true,
      visible: true,
      locator: { type: 'accessibility_id', value: '登录按钮' },
    });
    expect(byId.get('usernameInput')).toMatchObject({
      role: 'textbox',
      name: '用户名',
      inputable: true,
      clickable: true,
      visible: true,
      locator: { type: 'accessibility_id', value: '用户名' },
    });
    expect(byId.get('hiddenText')).toMatchObject({ role: 'text', visible: false });
    expect(byId.get('autoToggle')).toMatchObject({ role: 'switch', checked: true, clickable: true });
    expect(byId.get('noteArea')).toMatchObject({ role: 'textbox', inputable: true });
    expect(byId.get('passwordInput')).toMatchObject({
      role: 'textbox',
      sensitive: true,
      inputable: true,
    });
  });

  it('keeps Android/iOS attribute semantics untouched by default', () => {
    const androidXml = uiautodevTreeToXml(HARMONY_TREE);
    expect(androidXml).not.toContain('content-desc="登录按钮"');
    expect(androidXml).not.toContain('resource-id="loginBtn"');
    // 原始映射照常保留，不会因为新增 harmony 归一化而丢失属性。
    expect(androidXml).toContain('description="登录按钮"');
    expect(androidXml).toContain('id="loginBtn"');
  });

  it('exposes HarmonyOS component roles and input classes', () => {
    expect(roleForUiClass('Button')).toBe('button');
    expect(roleForUiClass('Text')).toBe('text');
    expect(roleForUiClass('TextInput')).toBe('textbox');
    expect(roleForUiClass('TextArea')).toBe('textbox');
    expect(roleForUiClass('Search')).toBe('searchbox');
    expect(roleForUiClass('Toggle')).toBe('switch');
    expect(roleForUiClass('Progress')).toBe('progressbar');
    // 应用自定义控件按基类后缀归一化，避免把类名当成 role 展示。
    expect(roleForUiClass('com.phoenix.read.widget.ShortSeriesScaleTextView')).toBe('text');
    expect(roleForUiClass('com.example.HwButton')).toBe('button');
    expect(roleForUiClass('com.example.CustomImageView')).toBe('image');
    expect(roleForUiClass('com.example.EditText')).toBe('textbox');
    expect(roleForUiClass('com.example.a')).toBe('generic');
  });
});
