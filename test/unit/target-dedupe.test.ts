import { describe, expect, it } from 'vitest';
import type { TargetDescriptor } from '../../src/contracts/types.js';
import { dedupeDeviceTargets } from '../../src/core/runtime-core.js';

function target(
  overrides: Partial<TargetDescriptor> & Pick<TargetDescriptor, 'target_id'>,
): TargetDescriptor {
  const { target_id, ...rest } = overrides;
  return {
    target_id,
    kind: 'android',
    transport: 'adb',
    status: 'ready',
    capabilities: ['screenshot', 'ui_tree', 'input'],
    scope: { serial: 'SERIAL-1' },
    ...rest,
  };
}

describe('dedupeDeviceTargets', () => {
  it('keeps one preferred channel per physical serial and prefers dedicated adapters', () => {
    const adb = target({ target_id: 'android-1', transport: 'adb', metadata: { model: 'COL-AL10' } });
    const uiautodev = target({ target_id: 'uiautodev-1', transport: 'uiautodev' });
    const webview = target({
      target_id: 'webview-1',
      kind: 'webview',
      transport: 'cdp',
      scope: { serial: 'SERIAL-1', package: 'com.example.app' },
    });
    const picked = dedupeDeviceTargets([adb, uiautodev, webview]);
    expect(picked.map((item) => item.target_id)).toEqual(['uiautodev-1']);

    // 已经建立运行的通道优先，避免用户操作中的目标突然换 id。
    expect(
      dedupeDeviceTargets([adb, uiautodev], { activeTargetIds: new Set(['android-1']) }).map(
        (item) => item.target_id,
      ),
    ).toEqual(['android-1']);
  });

  it('preserves explicit transport/platform channel selection and distinct devices', () => {
    const adb = target({ target_id: 'android-1', transport: 'adb' });
    const uiautodev = target({ target_id: 'uiautodev-1', transport: 'uiautodev' });
    const second = target({
      target_id: 'android-2',
      scope: { serial: 'SERIAL-2' },
    });
    expect(dedupeDeviceTargets([adb, uiautodev]).length).toBe(1);
    expect(dedupeDeviceTargets([adb, uiautodev], { transport: 'adb' }).map((item) => item.target_id)).toEqual(
      ['android-1'],
    );
    expect(
      dedupeDeviceTargets([adb, uiautodev, second], { platform: 'android' })
        .map((item) => item.target_id)
        .sort(),
    ).toEqual(['android-2', 'uiautodev-1']);
    // WebView 页选择视图不与其他类型合并，便于显式查看 WebView 调试面。
    const webview = target({
      target_id: 'webview-1',
      kind: 'webview',
      transport: 'cdp',
      scope: { serial: 'SERIAL-1' },
    });
    expect(
      dedupeDeviceTargets([adb, webview], { platform: 'webview' }).map((item) => item.target_id),
    ).toEqual(['webview-1']);
  });
});
