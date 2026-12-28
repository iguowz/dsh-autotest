import { Buffer } from 'node:buffer';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import readline from 'node:readline';
import { deflateSync } from 'node:zlib';

// 真实 iphone-control MCP 协议的本地子进程替身：stdout 只输出 JSON-RPC，
// 参数/结构化输出形状对照其 schema.rs 与 result.rs，不依赖网络或真实 iPhone。
function argValue(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const found = process.argv.find((arg) => arg.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

const opts = {
  width: Number(argValue('width', '402')),
  height: Number(argValue('height', '874')),
  pointWidth: Number(argValue('point-width', argValue('width', '402'))),
  pointHeight: Number(argValue('point-height', argValue('height', '874'))),
  devices: Number(argValue('devices', '1')),
  churnCall: Number(argValue('churn-call', '0')),
  truncated: flag('truncated'),
  failTool: argValue('fail-tool', ''),
  failMutation: argValue('fail-mutation', ''),
  failMutationTool: argValue('fail-mutation-tool', ''),
  crashTool: argValue('crash-tool', ''),
  crashMarker: argValue('crash-marker', ''),
  log: argValue('log', ''),
  deviceName: argValue('device-name', 'iPhone 测试机'),
  udid: argValue('udid', '00008110-0001'),
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const body = Buffer.concat([typeBytes, Buffer.from(data)]);
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), 8 + data.length);
  return out;
}

function solidPng(width: number, height: number): Buffer {
  const stride = width * 4;
  // PNG 每行必须带 1 字节滤波器标识；缺省会生成无法被真实解码器接受的伪 PNG。
  const scanlines = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    scanlines[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = rowStart + 1 + x * 4;
      scanlines[offset] = 24;
      scanlines[offset + 1] = 32;
      scanlines[offset + 2] = 48;
      scanlines[offset + 3] = 255;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(scanlines)),
    chunk('IEND', new Uint8Array()),
  ]);
  return png;
}

let elementsCalls = 0;
const pngBase64 = solidPng(opts.width, opts.height).toString('base64');
const deviceList = Array.from({ length: Math.max(1, opts.devices) }, (_, index) => ({
  udid: index === 0 ? opts.udid : '00008110-0002',
  name: index === 0 ? opts.deviceName : 'iPhone 备用机',
}));
const WRITE_TOOLS = new Set([
  'iphone_tap',
  'iphone_tap_element',
  'iphone_long_press',
  'iphone_swipe',
  'iphone_type_text',
  'iphone_press_button',
  'iphone_launch_app',
  'iphone_terminate_app',
  'iphone_open_url',
  'iphone_select_device',
]);

function elements(): Array<Record<string, unknown>> {
  const churn = opts.churnCall > 0 && elementsCalls === opts.churnCall;
  return [
    {
      type: 'Button',
      label: churn ? '登录中' : '登录',
      value: '登录',
      id: 'login-btn',
      x: 120,
      y: 200,
      width: 100,
      height: 44,
    },
    {
      type: 'TextField',
      label: '用户名',
      value: '',
      id: 'username',
      x: 200,
      y: 300,
      width: 220,
      height: 40,
    },
    {
      type: 'StaticText',
      label: '欢迎使用',
      x: 200,
      y: 400,
      width: 160,
      height: 24,
    },
    {
      type: 'SecureTextField',
      label: '密码',
      value: 'super-secret-password',
      id: 'password',
      x: 200,
      y: 360,
      width: 220,
      height: 40,
    },
    {
      type: 'Button',
      label: '屏幕外按钮',
      value: '屏幕外按钮',
      id: 'offscreen',
      x: 9999,
      y: 9999,
      width: 100,
      height: 44,
    },
  ];
}

function textResult(text: string, structuredContent?: Record<string, unknown>) {
  return {
    content: [{ type: 'text', text }],
    ...(structuredContent !== undefined ? { structuredContent } : {}),
  };
}

function errorResult(text: string, structuredContent?: Record<string, unknown>) {
  return {
    content: [{ type: 'text', text }],
    isError: true,
    ...(structuredContent !== undefined ? { structuredContent } : {}),
  };
}

function handleTool(name: string, args: Record<string, unknown>): unknown {
  if (opts.log !== '') {
    appendFileSync(opts.log, `${JSON.stringify({ name, args })}\n`);
  }
  if (name === opts.crashTool && opts.crashMarker !== '') {
    if (!existsSync(opts.crashMarker)) {
      writeFileSync(opts.crashMarker, 'crashed');
      process.exit(1);
    }
  }
  if (name === opts.failTool) {
    return errorResult('mock tool failure');
  }
  if (name === 'iphone_list_devices') {
    return textResult(`Devices: ${deviceList.length}`, {
      type: 'devices',
      devices: deviceList,
    });
  }
  if (name === 'iphone_select_device') {
    return textResult(`Selected ${String(args.device ?? '')}`);
  }
  if (name === 'iphone_screenshot') {
    return {
      content: [
        { type: 'image', data: pngBase64, mimeType: 'image/png' },
        { type: 'text', text: 'Screenshot captured' },
      ],
      structuredContent: {
        type: 'screenshot',
        width: opts.width,
        height: opts.height,
        point_width: opts.pointWidth,
        point_height: opts.pointHeight,
        coordinate_scale: 1,
      },
    };
  }
  if (name === 'iphone_list_elements') {
    elementsCalls += 1;
    return textResult(`Found ${elements().length} elements`, {
      type: 'elements',
      elements: elements(),
      truncated: opts.truncated,
    });
  }
  if (name === 'iphone_status') {
    return textResult('ready\nlocked: false\nforeground: com.apple.Preferences');
  }
  if (name === 'iphone_list_apps') {
    return textResult('Apps: 1', { type: 'apps', apps: [] });
  }
  if (WRITE_TOOLS.has(name)) {
    if (opts.failMutation !== '' && (opts.failMutationTool === '' || opts.failMutationTool === name)) {
      return errorResult('mock uncertain delivery', {
        delivery: opts.failMutation,
        readback: { screen: 'uncertain', settle: 'pending' },
      });
    }
    return textResult(`${name} ok`, {
      delivery: 'sent',
      readback: { screen: 'stable', settle: 'settled' },
    });
  }
  return errorResult(`unknown tool ${name}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (line.trim() === '') return;
  let message: Record<string, unknown>;
  try {
    message = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return;
  }
  const id = message.id;
  if (id === undefined || id === null) return;
  const method = typeof message.method === 'string' ? message.method : '';
  const params = (message.params ?? {}) as Record<string, unknown>;
  let response: Record<string, unknown>;
  if (method === 'initialize') {
    response = {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-iphone-control', version: '1.0.0' },
      },
    };
  } else if (method === 'ping') {
    response = { jsonrpc: '2.0', id, result: {} };
  } else if (method === 'tools/list') {
    response = {
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          'iphone_list_devices',
          'iphone_select_device',
          'iphone_status',
          'iphone_screenshot',
          'iphone_list_elements',
          'iphone_tap',
          'iphone_swipe',
          'iphone_type_text',
          'iphone_press_button',
          'iphone_launch_app',
        ].map((name) => ({ name, inputSchema: { type: 'object', properties: {} } })),
      },
    };
  } else if (method === 'tools/call') {
    const name = typeof params.name === 'string' ? params.name : '';
    const args =
      typeof params.arguments === 'object' && params.arguments !== null
        ? (params.arguments as Record<string, unknown>)
        : {};
    response = { jsonrpc: '2.0', id, result: handleTool(name, args) };
  } else {
    response = {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `method not found: ${method}` },
    };
  }
  process.stdout.write(`${JSON.stringify(response)}\n`);
});
