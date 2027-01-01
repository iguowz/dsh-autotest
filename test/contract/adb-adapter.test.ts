import { runAdapterContractSuite } from '../../src/adapters/contract-suite.js';
import type { HttpResponse, ProcessHandle, ProcessPort } from '../../src/ports/core.js';
import type { CapabilityName, TargetDescriptor } from '../../src/contracts/types.js';
import { AdbAdapter } from '../../src/adapters/adb/index.js';
import { defaultConfig } from '../../src/config/validate-config.js';
import { encodePng } from '../../src/core/image-codec.js';
import { SystemClock } from '../../src/infrastructure/host/runtime-ports.js';

/**
 * ADB 契约测试使用脚本化的进程端口驱动真实 AdbAdapter（不依赖本机 adb / 设备）。
 * 该 fake 只实现契约套件所需的命令子集；更细的行为由 test/unit/adb-adapter.test.ts 覆盖。
 */

const SERIAL = 'CONTRACT-DEVICE';
const APP = 'com.example.app';
const ACTIVITY = 'com.example.app/.MainActivity';
const SCREEN_WIDTH = 108;
const SCREEN_HEIGHT = 240;

function pngBytes(width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 20;
    rgba[i + 1] = 40;
    rgba[i + 2] = 60;
    rgba[i + 3] = 255;
  }
  return encodePng(rgba, width, height);
}

const PNG = pngBytes(SCREEN_WIDTH, SCREEN_HEIGHT);

const UI_XML = [
  '<?xml version="1.0" encoding="UTF-8" standalone="yes" ?><hierarchy rotation="0">',
  `<node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="${APP}" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" visible-to-user="true" bounds="[0,0][${SCREEN_WIDTH},${SCREEN_HEIGHT}]">`,
  `<node index="0" text="登录" resource-id="com.example.app:id/login" class="android.widget.Button" package="${APP}" content-desc="登录按钮" clickable="true" enabled="true" focusable="true" focused="false" long-clickable="false" password="false" selected="false" visible-to-user="true" bounds="[10,20][90,60]" />`,
  `<node index="1" text="old" resource-id="com.example.app:id/username" class="android.widget.EditText" package="${APP}" content-desc="" clickable="true" enabled="true" focusable="true" focused="false" long-clickable="false" password="false" selected="false" visible-to-user="true" bounds="[10,80][90,110]" />`,
  '</node></hierarchy>',
].join('');

type Reply = { stdout?: string | Uint8Array; stderr?: string; code?: number };

class ContractHandle implements ProcessHandle {
  readonly pid: number;
  readonly owned = true as const;
  readonly stdout: AsyncIterable<Uint8Array>;
  readonly stderr: AsyncIterable<Uint8Array>;
  private readonly reply: Reply;

  constructor(pid: number, reply: Reply) {
    this.pid = pid;
    this.reply = reply;
    this.stdout = iter(reply.stdout);
    this.stderr = iter(reply.stderr ?? '');
  }

  async killTree(): Promise<void> {
    // 契约命令全部瞬时完成；无进程需终止。
  }

  async waitExit(): Promise<{ exited: boolean; code: number | null; signal: string | null }> {
    return { exited: true, code: this.reply.code ?? 0, signal: null };
  }
}

async function* iter(source: string | Uint8Array | undefined): AsyncGenerator<Uint8Array> {
  if (source === undefined) return;
  if (source instanceof Uint8Array) yield source.slice();
  else yield new TextEncoder().encode(source);
}

class ContractProcessPort implements ProcessPort {
  private nextPid = 7000;
  calls: string[][] = [];

  private reply(args: string[]): Reply {
    const joined = args.join(' ');
    const rest = args[0] === '-s' ? args.slice(2).join(' ') : joined;
    if (rest === 'version') return { stdout: 'Android Debug Bridge version 1.0.41\n' };
    if (rest === 'devices -l')
      return {
        stdout: `List of devices attached\n${SERIAL} device product:test model:Contract device:test transport_id:1\n`,
      };
    if (rest === 'get-state') return { stdout: 'device\n' };
    if (rest === 'shell wm size') return { stdout: `Physical size: ${SCREEN_WIDTH}x${SCREEN_HEIGHT}\n` };
    if (rest === 'shell dumpsys input') return { stdout: 'SurfaceOrientation: 0\n' };
    if (rest === 'shell dumpsys activity activities')
      return { stdout: `  mResumedActivity: ActivityRecord{1 u0 ${ACTIVITY} t1}\n` };
    if (rest === 'shell dumpsys window') return { stdout: `  mCurrentFocus=Window{1 u0 ${ACTIVITY}}\n` };
    if (rest === 'exec-out screencap -p') return { stdout: PNG };
    if (rest.startsWith('shell uiautomator dump /sdcard/'))
      return { stdout: 'UI hierchary dumped to: /sdcard/x.xml\n' };
    if (rest.startsWith('exec-out cat /sdcard/')) return { stdout: UI_XML };
    if (rest.startsWith('shell rm -f /sdcard/')) return { stdout: '' };
    if (rest.startsWith('shell input tap ')) return { stdout: '' };
    if (rest === 'shell dumpsys battery') return { stdout: '  level: 80\n' };
    if (rest.startsWith('shell dumpsys meminfo ')) return { stdout: '  TOTAL PSS:  1024  TOTAL RSS: 2048\n' };
    if (rest === 'shell dumpsys cpuinfo') return { stdout: `  1.5% 123/${APP}: 1% user + 0.5% kernel\n` };
    // 契约测试未覆盖的命令不应出现：抛出会让适配器映射为安全错误并暴露缺口。
    throw new Error(`contract fake: unexpected command ${joined}`);
  }

  async spawnOwned(spec: { command: string; args: string[] }): Promise<ProcessHandle> {
    this.calls.push([...spec.args]);
    const reply = this.reply(spec.args);
    this.nextPid += 1;
    return new ContractHandle(this.nextPid, reply);
  }

  async httpFetch(): Promise<HttpResponse> {
    throw new Error('contract fake: unexpected httpFetch');
  }
}

const EXPECTED_CAPABILITIES: CapabilityName[] = [
  'screenshot',
  'ui_tree',
  'input',
  'gesture',
  'text_input',
  'key_events',
  'launch',
  'install',
  'uninstall',
  'foreground_app',
  'coordinate_transform',
  'metrics',
  'system_resources',
];

runAdapterContractSuite({
  name: 'AdbAdapter contract',
  adapterFactory: () => {
    const config = structuredClone(defaultConfig());
    // 契约 fake 只模拟纯 ADB 命令子集；常驻 uiautomator2 快路径由 ADB 专项用例覆盖。
    config.targets.android.uiautomator2_resident = false;
    config.humanize = false;
    const clock = new SystemClock();
    const process = new ContractProcessPort();
    return new AdbAdapter({ config, process, clock });
  },
  forbidAtomic: true,
  capabilities: EXPECTED_CAPABILITIES,
  fixtures: {
    timeout_ms: 2_000,
    actCommand: ({ target, session, capture }) => {
      // 对固定夹具里的“登录”按钮做元素点击：内部会把 fixture 的默认 target 覆盖为本命令 target。
      const descriptor = target as TargetDescriptor;
      return {
        cmd_id: 'contract-adb-click-1',
        target_id: descriptor.target_id,
        session_id: session.session_id,
        epoch: capture.epoch,
        lease_id: 'contract-lease',
        fence: 1,
        action: 'click',
        target: {
          kind: 'element',
          locator: { type: 'id', value: 'com.example.app:id/login' },
          frame_path: ['main'],
          bounds_capture: { x: 10, y: 20, w: 80, h: 40 },
          coordinate_model_id: capture.coordinate_model.model_id,
          geometry_digest: capture.coordinate_model.geometry_digest,
        },
        params: { button: 'left', count: 1 },
        wait: { stable: false, quiet_ms: 0, timeout_ms: 100 },
        dispatch: { attempt: 1, dispatched_at_mono_ms: 0 },
        expected_geometry_digest: capture.coordinate_model.geometry_digest,
      };
    },
  },
});
