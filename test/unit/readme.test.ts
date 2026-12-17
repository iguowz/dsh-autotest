import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('bilingual README and project presentation', () => {
  const zh = readFileSync(path.resolve('README.md'), 'utf8');
  const en = readFileSync(path.resolve('README.en.md'), 'utf8');
  const pkg = JSON.parse(readFileSync(path.resolve('package.json'), 'utf8')) as { license: string };

  it('defaults to Chinese and offers a reciprocal English switch', () => {
    expect(zh.startsWith('# dsh-autotest\n\n**简体中文** | [English](README.en.md)')).toBe(true);
    expect(en.startsWith('# dsh-autotest\n\n[简体中文](README.md) | **English**')).toBe(true);
  });

  it('shows existing project images in both languages', () => {
    const images = [
      ...new Set(
        [...(zh + en).matchAll(/\]\((assets\/readme\/[^)]+)\)|<img[^>]+src="(assets\/readme\/[^"]+)"/g)].map(
          (match) => (match[1] ?? match[2])!,
        ),
      ),
    ];
    expect(images).toEqual(
      expect.arrayContaining([
        'assets/readme/workbench-overview.png',
        'assets/readme/workbench-detail.png',
        'assets/readme/workbench-tasks.png',
        'assets/readme/workbench-settings-en.png',
        'assets/readme/donation.jpg',
      ]),
    );
    for (const image of images) expect(existsSync(path.resolve(image)), image).toBe(true);
    expect(zh).toContain('## 项目展示');
    expect(en).toContain('## Showcase');
  });

  it('documents project usage, deployment, feedback, dependencies, acknowledgements and donation', () => {
    for (const content of [zh, en]) {
      expect(content).toContain('https://github.com/iguowz/dsh-autotest/issues');
      expect(content).toContain('assets/readme/donation.jpg');
      expect(content).toContain('dsh-autotest doctor');
      expect(content).toContain('dsh-autotest mcp-serve');
      expect(content).toContain('auto_find_element');
    }
    expect(zh).toMatch(/## 安装与部署|## 安装部署/);
    expect(zh).toContain('## 感谢');
    expect(zh).toContain('## 打赏支持');
    expect(zh).toContain('## 问题反馈与贡献');
    expect(en).toContain('## Installation and deployment');
    expect(en).toContain('## Acknowledgements');
    expect(en).toContain('## Donation');
    expect(en).toContain('## Feedback and contributing');
  });

  it('ships a complete MIT license matching package metadata', () => {
    const license = readFileSync(path.resolve('LICENSE'), 'utf8');
    expect(pkg.license).toBe('MIT');
    expect(license).toContain('MIT License');
    expect(license).toContain('Permission is hereby granted, free of charge');
    expect(license).toContain('THE SOFTWARE IS PROVIDED "AS IS"');
    expect(zh).toContain('[MIT](LICENSE)');
    expect(en).toContain('[MIT](LICENSE)');
  });

  it('documents UI asset provenance and uses only system/generic fonts with original SVG geometry', () => {
    const client = readFileSync(path.resolve('src/client/index.tsx'), 'utf8');
    const icon = readFileSync(path.resolve('icon.svg'), 'utf8');
    expect(client).not.toMatch(/SFMono-Regular|Consolas/);
    expect(client).not.toMatch(
      /@font-face|fonts\.googleapis|fonts\.gstatic|fontawesome|simple-icons|lucide-react/,
    );
    expect(icon).not.toMatch(/<image|<use|href=|url\(/i);
    expect(icon).toContain('aria-label="DSH AutoTest"');
  });
  it('ignores local license audit documents and third-party binaries/copyleft material', () => {
    const ignore = readFileSync(path.resolve('.gitignore'), 'utf8');
    for (const pattern of [
      '/LICENSE_AUDIT.md',
      '/EXTERNAL_TOOL_LICENSES.md',
      '/THIRD_PARTY_NOTICES.md',
      '/copyleft/',
      '/third_party/',
      '/vendor/',
      '/.playwright/',
      '/platform-tools/',
      '*.apk',
      '*.jar',
      '*.exe',
    ]) {
      expect(ignore).toContain(pattern);
    }
    for (const content of [zh, en]) {
      expect(content).not.toContain('THIRD_PARTY_NOTICES.md');
      expect(content).not.toContain('LICENSE_AUDIT.md');
      expect(content).not.toContain('EXTERNAL_TOOL_LICENSES.md');
    }
  });
});
