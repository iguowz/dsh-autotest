import type { RawCapture, RawImage, RawNode, RawStructure } from '../../src/contracts/raw.js';
import type { Rect } from '../../src/contracts/types.js';
import { sha256 } from '../../src/core/canonical.js';
import { encodePng } from '../../src/core/image-codec.js';

/** Shared deterministic capture fixtures for core unit/security tests. */
export const TEST_SPACE: RawImage['space'] = {
  space_id: 'test.capture_px',
  unit: 'px',
  origin: 'top_left',
  width: 64,
  height: 96,
  device_pixel_ratio: 1,
  rotation: 0,
  epoch: 'ep-1',
  geometry_digest: 'geo-test-1',
};

export function rect(x: number, y: number, w: number, h: number): Rect {
  return { x, y, w, h };
}

export function rawNode(overrides: Partial<RawNode> = {}): RawNode {
  return {
    node_id: 'node-1',
    frame_path: ['main'],
    role: 'text',
    name: '节点',
    text: '文本',
    bounds: { x: 0, y: 0, w: 10, h: 10 },
    enabled: true,
    visible: true,
    clickable: false,
    inputable: false,
    sensitive: false,
    locator: { type: 'id', value: 'node_1' },
    ...overrides,
  };
}

export interface CaptureOptions {
  nodes?: RawNode[];
  frames?: RawStructure['frames'];
  facts?: RawStructure['facts'];
  image?: RawImage | null;
  session_id?: string;
  seq?: number;
  withStructure?: boolean;
}

/** Build a RawCapture with one deterministic structure and optional image. */
export function makeCapture(opts: CaptureOptions = {}): RawCapture {
  const seq = opts.seq ?? 1;
  const structure: RawStructure | null =
    opts.withStructure === false
      ? null
      : {
          backend: 'uiautomator',
          structure_schema_version: '1',
          nodes: (opts.nodes ?? [rawNode()]).map((node) => ({
            ...node,
            frame_path: [...node.frame_path],
            bounds: { ...node.bounds },
            ...(node.locator !== undefined ? { locator: { ...node.locator } } : {}),
          })),
          frames: opts.frames ?? [{ frame_path: ['main'], bounds: { x: 0, y: 0, w: 64, h: 96 } }],
          facts: opts.facts ?? { foreground_app: 'com.example.app' },
          capture_seq: seq,
          raw_sha256: '',
        };
  return {
    session_id: opts.session_id ?? 's-1',
    epoch: 'ep-1',
    seq,
    image: opts.image ?? null,
    structure,
    pair: { kind: 'atomic', snapshot_token: 'token-1', captured_at_mono_ms: 0, span_ms: 0 },
    coordinate_model: {} as unknown as RawCapture['coordinate_model'],
    captured_at_mono_ms: 0,
  };
}

export function makeRawImage(
  rgba: Uint8Array,
  width: number,
  height: number,
  space: Partial<RawImage['space']> = {},
): RawImage {
  const bytes = encodePng(rgba, width, height);
  return {
    bytes,
    mime: 'image/png',
    width,
    height,
    capture_seq: 1,
    captured_at_mono_ms: 0,
    space: { ...TEST_SPACE, width, height, ...space },
    sha256: sha256(bytes),
  };
}

export function solidRgba(width: number, height: number, rgb: [number, number, number]): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = rgb[0];
    rgba[i + 1] = rgb[1];
    rgba[i + 2] = rgb[2];
    rgba[i + 3] = 255;
  }
  return rgba;
}
