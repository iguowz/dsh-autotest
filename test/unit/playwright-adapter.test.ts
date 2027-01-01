import { describe, expect, it } from 'vitest';
import { validateConfig, defaultConfig } from '../../src/config/validate-config.js';
import { encodePng } from '../../src/core/image-codec.js';
import { sha256 } from '../../src/core/canonical.js';
import { Redactor } from '../../src/core/redactor.js';
import { PLUGIN_VERSION } from '../../src/contracts/constants.js';
import type { ResolvedConfig } from '../../src/contracts/config.js';
import type {
  AdapterActOutcome,
  AdapterSession,
  ActionCommandDispatch,
  OperationContext,
  RawCapture,
  RawStructure,
} from '../../src/contracts/raw.js';
import type { ActionName } from '../../src/contracts/types.js';
import type { Clock, HostPorts, TimerHandle } from '../../src/ports/core.js';
import {
  applyAffine,
  boundsTolerance,
  boundsWithinTolerance,
  buildCoordinateModelForFrame,
  buildFrameNodes,
  classifyDocumentRequest,
  classifyNavigateUrl,
  classifyTargetUrl,
  composeAffine,
  computeGeometryDigest,
  createPlaywrightAdapter,
  deriveCaptureMetrics,
  evaluatePairProof,
  FRAME_STATE_SCRIPT,
  identityAffine,
  invertAffine,
  isCdpEndpointAllowed,
  isClickableRecord,
  isInputableRecord,
  isSensitiveRecord,
  PW_CAPTURE_SPACE_ID,
  resolveAccessibleName,
  resolveRole,
  safeDisplayLabel,
  scaleAffine,
  STATIC_SERIALIZER_SOURCE,
  transformRect,
  translationAffine,
  unverifiedProof,
  type SerializedElement,
} from '../../src/adapters/playwright/index.js';

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const ALLOWED_ORIGIN = 'http://127.0.0.1:3000';

function makeConfig(extra: Record<string, unknown> = {}): ResolvedConfig {
  return validateConfig({
    safety: { allowed_origins: [ALLOWED_ORIGIN, 'https://app.example.com', 'https://*.example.org'] },
    humanize: false,
    ...extra,
  });
}

class TestClock implements Clock {
  private mono = 0;
  private timers: Array<{ id: number; due: number; callback: () => void; cancelled: boolean }> = [];
  private nextTimer = 1;
  wall_now_ms(): number {
    return 1_700_000_000_000 + this.mono;
  }
  mono_now_ms(): number {
    return this.mono;
  }
  setTimeout(callback: () => void, delay_ms: number): TimerHandle {
    const entry = {
      id: this.nextTimer++,
      due: this.mono + Math.max(0, delay_ms),
      callback,
      cancelled: false,
    };
    this.timers.push(entry);
    return {
      cancel: () => {
        entry.cancelled = true;
      },
    };
  }
  advance(ms: number): void {
    const target = this.mono + ms;
    for (;;) {
      this.timers = this.timers.filter((timer) => !timer.cancelled);
      this.timers.sort((a, b) => a.due - b.due || a.id - b.id);
      const next = this.timers[0];
      if (!next || next.due > target) break;
      this.timers.shift();
      this.mono = next.due;
      next.callback();
    }
    this.mono = target;
  }
  pendingTimers(): number {
    return this.timers.filter((timer) => !timer.cancelled).length;
  }
}

interface TestHost {
  host: HostPorts;
  clock: TestClock;
  logs: Array<{ level: string; event: string; fields: Record<string, unknown> }>;
}

function makeHost(clock = new TestClock()): TestHost {
  const logs: TestHost['logs'] = [];
  let seq = 0;
  const host: HostPorts = {
    clock,
    ids: { next: (prefix) => `${prefix}-${String(++seq).padStart(4, '0')}` },
    logger: { log: (level, event, fields) => logs.push({ level, event, fields: { ...fields } }) },
    secrets: { get: async () => null, has: async () => false },
    workspace: {
      getWorkspaceRoot: async () => null,
      getDataDir: async () => '.',
      resolveEvidenceRoot: async () => '.',
    },
    process: {
      spawnOwned: async () => {
        throw new Error('spawn not expected in playwright unit tests');
      },
      httpFetch: async () => {
        throw new Error('httpFetch not expected in playwright unit tests');
      },
    },
  };
  return { host, clock, logs };
}

function makeCtx(
  clock: TestClock,
  opts: { aborted?: boolean; signal?: AbortSignal; timeoutMs?: number; epoch?: string } = {},
): OperationContext {
  const controller = new AbortController();
  if (opts.aborted) controller.abort();
  const ctx: OperationContext = {
    signal: opts.signal ?? controller.signal,
    deadline: { mono_deadline_ms: clock.mono_now_ms() + (opts.timeoutMs ?? 10_000) },
    trace: {
      principal_id: 'principal-test',
      request_id: 'req-test',
      ...(opts.epoch !== undefined ? { epoch: opts.epoch } : {}),
    },
  };
  return ctx;
}

function element(overrides: Partial<SerializedElement> = {}): SerializedElement {
  return {
    idx: 0,
    parentIdx: -1,
    tag: 'div',
    nthOfType: 1,
    xpathIndex: 1,
    id: '',
    testId: '',
    roleAttr: '',
    ariaLabel: '',
    ariaLabelledbyText: '',
    labelText: '',
    alt: '',
    altPresent: false,
    placeholder: '',
    nameAttr: '',
    title: '',
    typeAttr: '',
    autocomplete: '',
    hrefPresent: false,
    disabled: false,
    checked: null,
    selected: null,
    focused: false,
    hasOnclick: false,
    tabindexAttr: null,
    contentEditable: false,
    multiple: false,
    selectSize: 0,
    rect: { x: 0, y: 0, w: 10, h: 10 },
    styleHidden: false,
    directText: '',
    leafText: '',
    contentText: '',
    cssPath: '',
    xpath: '',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Pure geometry
// ---------------------------------------------------------------------------

describe('playwright affine and coordinate model', () => {
  it("composes, applies and inverts affines in x' = a*x + c*y + e form", () => {
    const translate = translationAffine(10, -4);
    const scale = scaleAffine(2, 3);
    // First translate then scale: p' = (2*(x+10), 3*(y-4)).
    const combined = composeAffine(scale, translate);
    expect(applyAffine(combined, { x: 1, y: 2 })).toEqual({ x: 22, y: -6 });
    const inverse = invertAffine(combined);
    expect(inverse).not.toBeNull();
    const roundTrip = applyAffine(inverse!, applyAffine(combined, { x: 7.5, y: -2.25 }));
    expect(roundTrip.x).toBeCloseTo(7.5, 9);
    expect(roundTrip.y).toBeCloseTo(-2.25, 9);
    expect(invertAffine({ a: 0, b: 0, c: 0, d: 0, e: 1, f: 1 })).toBeNull();
  });

  it('transforms rect corners and builds an axis-aligned bounding box', () => {
    const rect = transformRect({ x: 1, y: 2, w: 10, h: 4 }, scaleAffine(2, 3));
    expect(rect).toEqual({ x: 2, y: 6, w: 20, h: 12 });
  });

  it('derives capture scale from the actual screenshot including fractional/rounded DPR', () => {
    const withShot = deriveCaptureMetrics({ width: 1280, height: 720 }, 1.25, { width: 1601, height: 900 });
    expect(withShot.ok).toBe(true);
    expect(withShot.width).toBe(1601);
    expect(withShot.height).toBe(900);
    expect(withShot.scaleX).toBeCloseTo(1601 / 1280, 12);
    expect(withShot.scaleY).toBeCloseTo(1.25, 12);
    expect(withShot.source).toBe('screenshot');
    const nominal = deriveCaptureMetrics({ width: 800, height: 600 }, 2);
    expect(nominal).toMatchObject({
      ok: true,
      width: 1600,
      height: 1200,
      scaleX: 2,
      scaleY: 2,
      source: 'viewport',
    });
    expect(deriveCaptureMetrics({ width: 0, height: 600 }, 2, { width: 10, height: 10 }).ok).toBe(false);
    expect(deriveCaptureMetrics({ width: 800, height: 600 }, 2, { width: 0, height: 0 }).ok).toBe(false);
  });

  it('maps frame-local CSS through iframe offset into capture pixels and inverts it', () => {
    const capture = deriveCaptureMetrics({ width: 20, height: 10 }, 2, { width: 40, height: 20 });
    const state = {
      epoch: 'ep-1',
      capture,
      frames: [
        {
          frame_path: ['main'],
          url: 'http://127.0.0.1:3000/app',
          offset: { x: 0, y: 0 },
          scroll: { x: 0, y: 0 },
          viewport: { width: 20, height: 10 },
          dpr: 2,
        },
        {
          frame_path: ['main', 'iframe-0'],
          url: 'http://127.0.0.1:3000/frame',
          offset: { x: 5, y: 2 },
          scroll: { x: 1, y: 1 },
          viewport: { width: 10, height: 6 },
          dpr: 2,
        },
      ],
    };
    const main = buildCoordinateModelForFrame(state, ['main'])!;
    expect(main.capture_space.space_id).toBe(PW_CAPTURE_SPACE_ID);
    expect(main.capture_space).toMatchObject({
      width: 40,
      height: 20,
      device_pixel_ratio: 2,
      rotation: 0,
      epoch: 'ep-1',
    });
    expect(main.local_to_capture).toEqual({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 });
    expect(main.capture_to_local).toEqual({ a: 0.5, b: 0, c: 0, d: 0.5, e: 0, f: 0 });
    expect(main.action_spaces.map((space) => space.name)).toEqual(['pw.mouse', 'pw.keyboard']);
    const mouse = main.action_spaces[0]!;
    expect(mouse.space_id).toBe('pw.viewport_css');
    expect(mouse.bounds).toEqual({ width: 20, height: 10 });
    expect(applyAffine(mouse.capture_to_action, { x: 30, y: 12 })).toEqual({ x: 15, y: 6 });
    expect(main.action_spaces[1]!.capture_to_action).toEqual(identityAffine());

    const child = buildCoordinateModelForFrame(state, ['main', 'iframe-0'])!;
    // local (1,1) -> top CSS (6,3) -> capture (12,6)
    expect(applyAffine(child.local_to_capture, { x: 1, y: 1 })).toEqual({ x: 12, y: 6 });
    const back = applyAffine(child.capture_to_local, { x: 12, y: 6 });
    expect(back.x).toBeCloseTo(1, 12);
    expect(back.y).toBeCloseTo(1, 12);
    expect(child.geometry_digest).not.toBe(main.geometry_digest);
    expect(child.capture_space.geometry_digest).toBe(child.geometry_digest);
    expect(buildCoordinateModelForFrame(state, ['main', 'iframe-9'])).toBeNull();
  });

  it('changes geometry_digest on every mapping-relevant field', () => {
    const base = {
      epoch: 'ep-1',
      capture_space: {
        space_id: PW_CAPTURE_SPACE_ID,
        unit: 'px' as const,
        origin: 'top_left' as const,
        width: 40,
        height: 20,
        device_pixel_ratio: 2,
        rotation: 0 as const,
      },
      viewport: { width: 20, height: 10 },
      scrolls: [{ frame_path: ['main'], x: 0, y: 0 }],
      dpr: 2,
      rotation: 0 as const,
      window_size: { width: 20, height: 10 },
      frame_path: ['main'],
      frame_offsets: [{ frame_path: ['main'], x: 0, y: 0 }],
      transform_matrix: scaleAffine(2),
    };
    const digest = computeGeometryDigest(base);
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(computeGeometryDigest({ ...base })).toBe(digest);
    expect(computeGeometryDigest({ ...base, epoch: 'ep-2' })).not.toBe(digest);
    expect(computeGeometryDigest({ ...base, scrolls: [{ frame_path: ['main'], x: 0, y: 3 }] })).not.toBe(
      digest,
    );
    expect(computeGeometryDigest({ ...base, dpr: 1.5 })).not.toBe(digest);
    expect(
      computeGeometryDigest({ ...base, frame_offsets: [{ frame_path: ['main'], x: 2, y: 0 }] }),
    ).not.toBe(digest);
    expect(computeGeometryDigest({ ...base, frame_path: ['main', 'iframe-0'] })).not.toBe(digest);
    expect(computeGeometryDigest({ ...base, transform_matrix: scaleAffine(2.5) })).not.toBe(digest);
    expect(computeGeometryDigest({ ...base, capture_space: { ...base.capture_space, width: 41 } })).not.toBe(
      digest,
    );
  });

  it('enforces bounds tolerance from the expected box short side', () => {
    const expected = { x: 10, y: 10, w: 10, h: 6 };
    expect(boundsTolerance(expected)).toBe(1);
    expect(boundsTolerance({ x: 0, y: 0, w: 200, h: 80 })).toBe(8);
    expect(boundsWithinTolerance(expected, { ...expected, x: 10.5 }).ok).toBe(true);
    expect(boundsWithinTolerance(expected, { ...expected, x: 12 }).ok).toBe(false);
    expect(boundsWithinTolerance(expected, { x: 10, y: 10, w: 15, h: 6 }).ok).toBe(false);
    expect(boundsWithinTolerance(expected, { x: Number.NaN, y: 0, w: 1, h: 1 }).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Pure URL guard
// ---------------------------------------------------------------------------

describe('playwright URL/origin guard', () => {
  const config = makeConfig();

  it('allows about:blank and allowed http(s) targets, and classifies everything else unauthorized', () => {
    expect(classifyTargetUrl(config, 'about:blank')).toMatchObject({
      allowed: true,
      is_blank: true,
      safe_label: 'Web: about:blank',
    });
    const ok = classifyTargetUrl(config, 'http://127.0.0.1:3000/orders/42?token=secret#frag');
    expect(ok.allowed).toBe(true);
    expect(ok.origin).toBe('http://127.0.0.1:3000');
    expect(ok.safe_label).toBe('Web: http://127.0.0.1:3000/orders/42');
    expect(ok.safe_label).not.toContain('secret');
    expect(ok.safe_label).not.toContain('?');
    expect(classifyTargetUrl(config, 'https://sub.example.org/x').allowed).toBe(true);
    expect(classifyTargetUrl(config, 'https://example.org/x').allowed).toBe(false);
    expect(classifyTargetUrl(config, 'https://evil.example.com/x')).toMatchObject({
      allowed: false,
      reason: 'origin_not_allowed',
    });
    expect(classifyTargetUrl(config, 'file:///etc/passwd')).toMatchObject({
      allowed: false,
      reason: 'scheme_not_allowed',
    });
    expect(classifyTargetUrl(config, 'javascript:alert(1)')).toMatchObject({
      allowed: false,
      reason: 'scheme_not_allowed',
    });
    expect(classifyTargetUrl(config, 'chrome://settings')).toMatchObject({
      allowed: false,
      reason: 'scheme_not_allowed',
    });
    expect(classifyTargetUrl(config, 'not a url')).toMatchObject({ allowed: false, reason: 'url_invalid' });
    expect(classifyTargetUrl(config, 'http://user:pw@127.0.0.1:3000/x')).toMatchObject({
      allowed: false,
      reason: 'url_credentials_not_allowed',
    });
  });

  it('guards document and iframe requests with scheme/origin/credential checks', () => {
    expect(classifyDocumentRequest(config, 'about:blank').allowed).toBe(true);
    expect(classifyDocumentRequest(config, 'about:srcdoc').allowed).toBe(true);
    expect(classifyDocumentRequest(config, 'http://127.0.0.1:3000/frame').allowed).toBe(true);
    expect(classifyDocumentRequest(config, 'https://evil.test/frame')).toMatchObject({
      allowed: false,
      reason: 'origin_not_allowed',
    });
    expect(classifyDocumentRequest(config, 'data:text/html,<h1>x</h1>')).toMatchObject({
      allowed: false,
      reason: 'scheme_not_allowed',
    });
    expect(classifyDocumentRequest(config, 'file:///tmp/x.html')).toMatchObject({
      allowed: false,
      reason: 'scheme_not_allowed',
    });
    expect(classifyDocumentRequest(config, 'http://u:p@127.0.0.1:3000/')).toMatchObject({
      allowed: false,
      reason: 'url_credentials_not_allowed',
    });
    expect(classifyDocumentRequest(config, '')).toMatchObject({ allowed: false, reason: 'url_invalid' });
  });

  it('validates navigate URLs as credential-free http(s) on allowed origins', () => {
    expect(classifyNavigateUrl(config, 'https://app.example.com/a?b=1').allowed).toBe(true);
    expect(classifyNavigateUrl(config, 'about:blank').allowed).toBe(false);
    expect(classifyNavigateUrl(config, 'javascript:alert(1)')).toMatchObject({
      allowed: false,
      reason: 'scheme_not_allowed',
    });
    expect(classifyNavigateUrl(config, 'http://127.0.0.1:3000/x')).toMatchObject({
      allowed: true,
      origin: ALLOWED_ORIGIN,
    });
    expect(classifyNavigateUrl(config, 'http://127.0.0.1:3999/x').allowed).toBe(false);
    expect(classifyNavigateUrl(config, 'https://u:p@app.example.com/').allowed).toBe(false);
  });

  it('rejects unsafe CDP endpoints and sanitizes display labels', () => {
    expect(isCdpEndpointAllowed('http://127.0.0.1:9222')).toBe(true);
    expect(isCdpEndpointAllowed('http://localhost:9222')).toBe(true);
    expect(isCdpEndpointAllowed('http://[::1]:9222')).toBe(true);
    expect(isCdpEndpointAllowed('https://cdp.example.com:9222')).toBe(true);
    expect(isCdpEndpointAllowed('http://example.com:9222')).toBe(false);
    expect(isCdpEndpointAllowed('http://user:pw@127.0.0.1:9222')).toBe(false);
    expect(isCdpEndpointAllowed('ws://127.0.0.1:9222')).toBe(false);
    expect(safeDisplayLabel('https://u:p@example.com/a?token=x#y')).toBe('Web: https://example.com/a');
    expect(safeDisplayLabel('data:text/html;base64,secret')).not.toContain('secret');
    expect(defaultConfig().targets.web.cdp.endpoint).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Pure pair proof
// ---------------------------------------------------------------------------

describe('playwright dom-recheck pair proof', () => {
  const base = {
    pre_token: 'sha256:token-a',
    post_token: 'sha256:token-a',
    pre_raw_fingerprint: 'sha256:fp-a',
    post_raw_fingerprint: 'sha256:fp-a',
    delivered_raw_fingerprint: 'sha256:fp-a',
    span_ms: 25,
  };

  it('accepts only equal tokens/fingerprints within the configured span and never emits atomic', () => {
    const proof = evaluatePairProof(base, { max_span_ms: 1500, captured_at_mono_ms: 1234 });
    expect(proof).toMatchObject({
      kind: 'verified',
      verifier: 'dom-recheck',
      pre_token: 'sha256:token-a',
      post_token: 'sha256:token-a',
      pre_raw_fingerprint: 'sha256:fp-a',
      post_raw_fingerprint: 'sha256:fp-a',
      delivered_raw_fingerprint: 'sha256:fp-a',
      span_ms: 25,
      captured_at_mono_ms: 1234,
    });
    expect(proof.kind).not.toBe('atomic');
  });

  it('rejects token change, hash change, empty proofs, span overrun and incomplete structure', () => {
    const opts = { max_span_ms: 1000, captured_at_mono_ms: 1 };
    expect(evaluatePairProof({ ...base, post_token: 'sha256:token-b' }, opts)).toEqual({
      kind: 'unverified',
      reason: 'token_changed',
    });
    expect(evaluatePairProof({ ...base, pre_token: '' }, opts)).toMatchObject({
      kind: 'unverified',
      reason: 'token_changed',
    });
    expect(evaluatePairProof({ ...base, delivered_raw_fingerprint: 'sha256:fp-b' }, opts)).toEqual({
      kind: 'unverified',
      reason: 'hash_changed',
    });
    expect(evaluatePairProof({ ...base, span_ms: 1001 }, opts)).toEqual({
      kind: 'unverified',
      reason: 'span_exceeded',
    });
    expect(evaluatePairProof({ ...base, span_ms: Number.NaN }, opts)).toMatchObject({
      reason: 'span_exceeded',
    });
    expect(evaluatePairProof(base, { ...opts, incomplete: true })).toEqual({
      kind: 'unverified',
      reason: 'unsupported',
    });
    expect(unverifiedProof('unsupported')).toEqual({ kind: 'unverified', reason: 'unsupported' });
  });
});

// ---------------------------------------------------------------------------
// Pure DOM normalization
// ---------------------------------------------------------------------------

describe('playwright DOM/ARIA normalization', () => {
  it('maps implicit and explicit roles', () => {
    expect(resolveRole(element({ tag: 'button' }))).toBe('button');
    expect(resolveRole(element({ tag: 'a', hrefPresent: true }))).toBe('link');
    expect(resolveRole(element({ tag: 'a', hrefPresent: false }))).toBe('generic');
    expect(resolveRole(element({ tag: 'input', typeAttr: 'password' }))).toBe('textbox');
    expect(resolveRole(element({ tag: 'input', typeAttr: 'checkbox' }))).toBe('checkbox');
    expect(resolveRole(element({ tag: 'input', typeAttr: 'radio' }))).toBe('radio');
    expect(resolveRole(element({ tag: 'input', typeAttr: 'submit' }))).toBe('button');
    expect(resolveRole(element({ tag: 'input', typeAttr: 'range' }))).toBe('slider');
    expect(resolveRole(element({ tag: 'select' }))).toBe('combobox');
    expect(resolveRole(element({ tag: 'select', multiple: true }))).toBe('listbox');
    expect(resolveRole(element({ tag: 'textarea' }))).toBe('textbox');
    expect(resolveRole(element({ tag: 'h2' }))).toBe('heading');
    expect(resolveRole(element({ tag: 'img', alt: 'Logo', altPresent: true }))).toBe('img');
    expect(resolveRole(element({ tag: 'img', altPresent: false }))).toBe('generic');
    expect(resolveRole(element({ tag: 'nav' }))).toBe('navigation');
    expect(resolveRole(element({ tag: 'main' }))).toBe('main');
    expect(resolveRole(element({ tag: 'header' }))).toBe('banner');
    expect(resolveRole(element({ tag: 'table' }))).toBe('table');
    expect(resolveRole(element({ tag: 'div', roleAttr: '  BUTTON  extra' }))).toBe('button');
  });

  it('applies the accessible-name priority order', () => {
    const full = element({
      ariaLabel: 'aria-name',
      ariaLabelledbyText: 'labelled-by',
      labelText: 'label-text',
      alt: 'alt-text',
      placeholder: 'placeholder-text',
      nameAttr: 'name-attr',
      contentText: 'content-text',
      leafText: 'leaf-text',
      directText: 'direct-text',
    });
    expect(resolveAccessibleName(full)).toBe('aria-name');
    expect(resolveAccessibleName({ ...full, ariaLabel: '' })).toBe('labelled-by');
    expect(resolveAccessibleName({ ...full, ariaLabel: '', ariaLabelledbyText: '' })).toBe('label-text');
    expect(
      resolveAccessibleName({ ...full, ariaLabel: '', ariaLabelledbyText: '', labelText: '', alt: '' }),
    ).toBe('placeholder-text');
    expect(
      resolveAccessibleName({
        ...full,
        ariaLabel: '',
        ariaLabelledbyText: '',
        labelText: '',
        alt: '',
        placeholder: '',
      }),
    ).toBe('name-attr');
    const noAttrs = element({ contentText: '', leafText: '', directText: '  Hello\n  world ' });
    expect(resolveAccessibleName(noAttrs)).toBe('Hello world');
  });

  it('classifies sensitive fields conservatively without reading values', () => {
    expect(isSensitiveRecord(element({ tag: 'input', typeAttr: 'password' }))).toBe(true);
    expect(isSensitiveRecord(element({ tag: 'input', autocomplete: 'section-blue new-password' }))).toBe(
      true,
    );
    expect(isSensitiveRecord(element({ tag: 'input', autocomplete: 'cc-number' }))).toBe(true);
    expect(isSensitiveRecord(element({ tag: 'input', autocomplete: 'one-time-code' }))).toBe(true);
    expect(isSensitiveRecord(element({ id: 'user_password' }))).toBe(true);
    expect(isSensitiveRecord(element({ testId: 'otp-input' }))).toBe(true);
    expect(isSensitiveRecord(element({ ariaLabel: '请输入验证码' }))).toBe(true);
    expect(isSensitiveRecord(element({ tag: 'input', typeAttr: 'text', autocomplete: 'email' }))).toBe(false);
    expect(isSensitiveRecord(element({ tag: 'button', id: 'submit', leafText: 'Submit' }))).toBe(false);
  });

  it('marks clickable/inputable flags including custom widgets and non-text inputs', () => {
    expect(isClickableRecord(element({ tag: 'button' }), 'button')).toBe(true);
    expect(isClickableRecord(element({ tag: 'input', typeAttr: 'text' }), 'textbox')).toBe(true);
    expect(isClickableRecord(element({ tag: 'div', hasOnclick: true }), 'generic')).toBe(true);
    expect(isClickableRecord(element({ tag: 'div', tabindexAttr: '0' }), 'generic')).toBe(true);
    expect(isClickableRecord(element({ tag: 'div', roleAttr: 'button' }), 'button')).toBe(true);
    expect(isClickableRecord(element({ tag: 'div' }), 'generic')).toBe(false);
    expect(isClickableRecord(element({ tag: 'input', typeAttr: 'hidden' }), 'generic')).toBe(false);
    expect(isInputableRecord(element({ tag: 'input', typeAttr: 'text' }))).toBe(true);
    expect(isInputableRecord(element({ tag: 'input', typeAttr: '' }))).toBe(true);
    expect(isInputableRecord(element({ tag: 'input', typeAttr: 'checkbox' }))).toBe(false);
    expect(isInputableRecord(element({ tag: 'textarea' }))).toBe(true);
    expect(isInputableRecord(element({ tag: 'div', contentEditable: true }))).toBe(true);
    expect(isInputableRecord(element({ tag: 'div' }))).toBe(false);
    expect(isInputableRecord(element({ tag: 'select' }))).toBe(false);
  });

  it('builds frame-local nodes with clipped capture bounds, offsets and stable node ids', () => {
    const records = [
      element({ idx: 0, parentIdx: -1, tag: 'body', rect: { x: 0, y: 0, w: 20, h: 10 } }),
      element({
        idx: 1,
        parentIdx: 0,
        tag: 'button',
        testId: 'go',
        id: 'go-btn',
        nthOfType: 1,
        xpathIndex: 1,
        rect: { x: 15, y: 2, w: 10, h: 4 },
        contentText: 'Go',
        leafText: 'Go',
      }),
      element({
        idx: 2,
        parentIdx: 0,
        tag: 'input',
        typeAttr: 'password',
        id: 'pw',
        nameAttr: 'password',
        nthOfType: 2,
        xpathIndex: 2,
        rect: { x: 0, y: 0, w: 8, h: 3 },
      }),
      element({
        idx: 3,
        parentIdx: 0,
        tag: 'div',
        id: 'offscreen',
        nthOfType: 3,
        xpathIndex: 3,
        rect: { x: 100, y: 100, w: 5, h: 5 },
        leafText: 'Let us click here now! https://example.test?token=abc',
      }),
    ];
    const capture = deriveCaptureMetrics({ width: 20, height: 10 }, 2, { width: 40, height: 20 });
    const nodes = buildFrameNodes({
      frameIndex: 0,
      framePath: ['main'],
      records,
      offset: { x: 0, y: 0 },
      capture,
      frameViewport: { width: 20, height: 10 },
    });
    expect(nodes.map((node) => node.node_id)).toEqual(['f0-n0', 'f0-n1', 'f0-n2', 'f0-n3']);
    expect(nodes[1]!.parent_id).toBe('f0-n0');
    expect(nodes[1]!.role).toBe('button');
    expect(nodes[1]!.name).toBe('Go');
    expect(nodes[1]!.text).toBe('Go');
    expect(nodes[1]!.test_id).toBe('go');
    expect(nodes[1]!.dom_id).toBe('go-btn');
    // x=15, w=10 in a 20 CSS viewport -> clip to [15,20] -> capture [30,40].
    expect(nodes[1]!.bounds).toEqual({ x: 30, y: 4, w: 10, h: 8 });
    expect(nodes[1]!.bounds_local).toEqual({ x: 15, y: 2, w: 10, h: 4 });
    expect(nodes[1]!.visible).toBe(true);
    expect(nodes[1]!.clickable).toBe(true);
    expect(nodes[1]!.locator).toEqual({ type: 'test_id', value: 'go' });
    expect(nodes[2]!.sensitive).toBe(true);
    expect(nodes[2]!.inputable).toBe(true);
    expect(nodes[2]!.role).toBe('textbox');
    expect(nodes[2]!.locator).toEqual({ type: 'id', value: 'pw' });
    expect(nodes[3]!.visible).toBe(false);
    expect(nodes[3]!.bounds).toEqual({ x: 200, y: 200, w: 10, h: 10 });
    expect(nodes[3]!.locator).toEqual({ type: 'id', value: 'offscreen' });
    expect(nodes[3]!.css_path).toBe('body > div:nth-of-type(3)');
    expect(nodes[3]!.xpath).toBe('/html/body/div[3]');
    // Text longer than 512 is truncated at the adapter boundary.
    const long = buildFrameNodes({
      frameIndex: 0,
      framePath: ['main'],
      records: [element({ tag: 'p', leafText: 'x'.repeat(1000), rect: { x: 0, y: 0, w: 5, h: 5 } })],
      offset: { x: 0, y: 0 },
      capture,
      frameViewport: { width: 20, height: 10 },
    });
    expect(long[0]!.text!.length).toBe(512);
  });

  it('applies iframe offsets and clips to the frame viewport before capture clipping', () => {
    const capture = deriveCaptureMetrics({ width: 20, height: 10 }, 2);
    const nodes = buildFrameNodes({
      frameIndex: 1,
      framePath: ['main', 'iframe-0'],
      records: [element({ idx: 0, tag: 'button', rect: { x: 8, y: 5, w: 6, h: 4 }, leafText: 'X' })],
      offset: { x: 5, y: 2 },
      capture,
      frameViewport: { width: 10, height: 6 },
    });
    // local clip in child viewport: x 8..10, y 5..6; capture: ((8+5)*2, (5+2)*2, 2*2, 1*2).
    expect(nodes[0]!.bounds).toEqual({ x: 26, y: 14, w: 4, h: 2 });
    expect(nodes[0]!.node_id).toBe('f1-n0');
    expect(nodes[0]!.frame_path).toEqual(['main', 'iframe-0']);
  });

  it('falls back from duplicate test_id/dom_id/role+name to a unique xpath locator', () => {
    const capture = deriveCaptureMetrics({ width: 20, height: 10 }, 2);
    const nodes = buildFrameNodes({
      frameIndex: 0,
      framePath: ['main'],
      records: [
        element({ idx: 0, parentIdx: -1, tag: 'body', rect: { x: 0, y: 0, w: 20, h: 10 } }),
        element({
          idx: 1,
          parentIdx: 0,
          tag: 'button',
          testId: 'dup',
          id: 'same',
          contentText: 'Same',
          rect: { x: 0, y: 0, w: 5, h: 2 },
        }),
        element({
          idx: 2,
          parentIdx: 0,
          tag: 'button',
          testId: 'dup',
          id: 'same',
          contentText: 'Same',
          nthOfType: 2,
          xpathIndex: 2,
          rect: { x: 0, y: 3, w: 5, h: 2 },
        }),
        element({
          idx: 3,
          parentIdx: 0,
          tag: 'input',
          id: 'unique',
          typeAttr: 'text',
          nthOfType: 1,
          xpathIndex: 1,
          rect: { x: 0, y: 6, w: 5, h: 2 },
        }),
      ],
      offset: { x: 0, y: 0 },
      capture,
      frameViewport: { width: 20, height: 10 },
    });
    expect(nodes[1]!.locator).toEqual({ type: 'xpath', value: '/html/body/button[1]' });
    expect(nodes[2]!.locator).toEqual({ type: 'xpath', value: '/html/body/button[2]' });
    expect(nodes[3]!.locator).toEqual({ type: 'id', value: 'unique' });
    expect(nodes[1]!.locator).not.toEqual(nodes[2]!.locator);
  });

  it('keeps page scripts as static strings with no interpolation syntax', () => {
    expect(STATIC_SERIALIZER_SOURCE).toContain('getBoundingClientRect');
    expect(STATIC_SERIALIZER_SOURCE).not.toContain('.value');
    expect(STATIC_SERIALIZER_SOURCE).not.toContain('input.value');
    expect(FRAME_STATE_SCRIPT).toContain('devicePixelRatio');
    expect(STATIC_SERIALIZER_SOURCE).not.toContain('${');
    expect(FRAME_STATE_SCRIPT).not.toContain('${');
  });
});

// ---------------------------------------------------------------------------
// Minimal Playwright fake used to exercise the real adapter lifecycle/act paths
// ---------------------------------------------------------------------------

interface FakeFramePayload {
  url: string;
  title: string;
  viewport: { width: number; height: number };
  dpr: number;
  scroll: { x: number; y: number };
  elements: SerializedElement[];
  truncated: boolean;
}

interface FakeBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface FakeElementState {
  count: number;
  visible: boolean;
  box: FakeBox | null;
  tag?: string;
  type?: string;
  contentEditable?: boolean;
  disabled?: boolean;
}

function makePayload(partial: Partial<FakeFramePayload> = {}): FakeFramePayload {
  return {
    url: partial.url ?? 'about:blank',
    title: partial.title ?? '',
    viewport: partial.viewport ? { ...partial.viewport } : { width: 20, height: 10 },
    dpr: partial.dpr ?? 2,
    scroll: partial.scroll ? { ...partial.scroll } : { x: 0, y: 0 },
    elements: partial.elements ? partial.elements.map((item) => ({ ...item, rect: { ...item.rect } })) : [],
    truncated: partial.truncated ?? false,
  };
}

class FakeLocator {
  constructor(
    public page: FakePage,
    public frame: FakeFrame,
    public key: string,
    public state: FakeElementState,
  ) {}
  async count(): Promise<number> {
    return this.state.count;
  }
  async isVisible(): Promise<boolean> {
    return this.state.visible;
  }
  async boundingBox(): Promise<FakeBox | null> {
    if (!this.state.visible || !this.state.box) return null;
    return { ...this.state.box };
  }
  async evaluate(fn: (el: any) => any): Promise<any> {
    const attrs: Record<string, string> = {};
    if (this.state.type) attrs.type = this.state.type;
    if (this.state.disabled) attrs.disabled = '';
    const el = {
      tagName: (this.state.tag ?? 'input').toUpperCase(),
      isContentEditable: this.state.contentEditable === true,
      getAttribute: (name: string) => attrs[name] ?? null,
      hasAttribute: (name: string) => Object.prototype.hasOwnProperty.call(attrs, name),
    };
    return fn(el);
  }
  async focus(_opts?: any): Promise<void> {
    this.page.actions.push({ kind: 'focus', key: this.key });
    if (this.page.focusError) throw new Error('focus failed');
  }
  async fill(text: string, _opts?: any): Promise<void> {
    this.page.actions.push({ kind: 'fill', key: this.key, text });
    if (this.page.fillError) throw new Error('fill failed');
  }
}

class FakeFrame {
  children: FakeFrame[] = [];
  parent: FakeFrame | null = null;
  payload: FakeFramePayload;
  elementInfo: { x: number; y: number; name?: string; title?: string } = { x: 0, y: 0 };
  locators = new Map<string, FakeElementState>();

  constructor(
    public page: FakePage,
    payload: FakeFramePayload,
  ) {
    this.payload = payload;
  }
  url(): string {
    return this.payload.url;
  }
  childFrames(): FakeFrame[] {
    return this.children;
  }
  parentFrame(): FakeFrame | null {
    return this.parent;
  }
  async frameElement(): Promise<any> {
    if (!this.parent) throw new Error('main frame has no frameElement');
    const info = this.elementInfo;
    return {
      evaluate: async (_fn: any) => ({
        x: info.x,
        y: info.y,
        name: info.name ?? '',
        title: info.title ?? '',
      }),
    };
  }
  async evaluate(_expr: string): Promise<FakeFramePayload> {
    this.page.evaluateCalls.push({ frame: this, expr: _expr });
    if (this.page.onEvaluate) await this.page.onEvaluate(this, _expr);
    return makePayload(this.payload);
  }
  setLocator(key: string, state: Partial<FakeElementState>): FakeFrame {
    this.locators.set(key, { count: 1, visible: true, box: null, ...state });
    return this;
  }
  private make(key: string): FakeLocator {
    const state = this.locators.get(key) ?? { count: 0, visible: false, box: null };
    return new FakeLocator(this.page, this, key, state);
  }
  getByTestId(value: string): FakeLocator {
    return this.make(`test_id:${value}`);
  }
  getByRole(role: string, opts?: { name?: string }): FakeLocator {
    return this.make(`role:${role}:${opts?.name ?? ''}`);
  }
  getByText(value: string, opts?: { exact?: boolean }): FakeLocator {
    return this.make(`text:${value}:${opts?.exact !== false}`);
  }
  locator(selector: string): FakeLocator {
    return this.make(`locator:${selector}`);
  }
  addChildFrame(
    payload: Partial<FakeFramePayload>,
    info: { x: number; y: number; name?: string },
  ): FakeFrame {
    const child = new FakeFrame(this.page, makePayload(payload));
    child.parent = this;
    child.elementInfo = info;
    this.children.push(child);
    this.page.framesList.push(child);
    return child;
  }
}

class FakePage {
  closed = false;
  urlValue = 'about:blank';
  main: FakeFrame;
  framesList: FakeFrame[] = [];
  events = new Map<string, Set<(...args: any[]) => void>>();
  routes: Array<{ pattern: string; handler: (...args: any[]) => Promise<void> }> = [];
  actions: Array<Record<string, unknown>> = [];
  mouseActions: Array<Record<string, unknown>> = [];
  keyboardActions: Array<Record<string, unknown>> = [];
  screenshotCalls: Array<Record<string, unknown>> = [];
  gotoOptions: Array<Record<string, unknown>> = [];
  waitCalls: number[] = [];
  evaluateCalls: Array<{ frame: FakeFrame; expr: string }> = [];
  pageEvaluateCalls: string[] = [];
  touchActions: Array<Record<string, unknown>> = [];
  touchProbeValue = false;
  touchProbeError: Error | null = null;
  routeResults: Array<Record<string, unknown>> = [];
  onEvaluate?: (frame: FakeFrame, expr: string) => Promise<void> | void;
  onScreenshot?: (page: FakePage) => Promise<void> | void;
  onGoto?: (page: FakePage, url: string) => Promise<any>;
  shotSize: { width: number; height: number } | null = null;
  focusError = false;
  fillError = false;

  mouse = {
    click: async (x: number, y: number, opts?: Record<string, unknown>) => {
      this.mouseActions.push({ kind: 'click', x, y, ...opts });
    },
    move: async (x: number, y: number, opts?: Record<string, unknown>) => {
      this.mouseActions.push({ kind: 'move', x, y, ...opts });
    },
    down: async () => {
      this.mouseActions.push({ kind: 'down' });
    },
    up: async () => {
      this.mouseActions.push({ kind: 'up' });
    },
  };
  keyboard = {
    press: async (key: string) => {
      this.keyboardActions.push({ kind: 'press', key });
    },
    insertText: async (text: string) => {
      this.keyboardActions.push({ kind: 'insertText', text });
    },
  };
  touchscreen = {
    tap: async (x: number, y: number) => {
      this.touchActions.push({ kind: 'tap', x, y });
    },
  };

  constructor(
    public world: FakeWorld,
    payload?: Partial<FakeFramePayload>,
  ) {
    this.main = new FakeFrame(this, makePayload(payload));
    this.framesList.push(this.main);
    this.urlValue = this.main.payload.url;
    this.touchProbeValue = this.world.options.touch === true;
    this.touchProbeError = this.world.options.touchProbeError ?? null;
  }
  async evaluate(fn: any): Promise<any> {
    // Adapter 的触摸能力探测通过 page.evaluate 询问 navigator.maxTouchPoints/ontouchstart。
    const source = typeof fn === 'function' ? String(fn) : '';
    if (!source.includes('maxTouchPoints') && !source.includes('ontouchstart')) {
      throw new Error('unexpected page.evaluate');
    }
    this.pageEvaluateCalls.push(source);
    if (this.touchProbeError) throw this.touchProbeError;
    return this.touchProbeValue;
  }
  configure(partial: Partial<FakeFramePayload>): void {
    this.main.payload = makePayload(partial);
    this.urlValue = this.main.payload.url;
  }
  setUrl(url: string): void {
    this.urlValue = url;
    this.main.payload.url = url;
  }
  url(): string {
    return this.urlValue;
  }
  isClosed(): boolean {
    return this.closed;
  }
  frames(): FakeFrame[] {
    return this.framesList;
  }
  mainFrame(): FakeFrame {
    return this.main;
  }
  on(event: string, handler: (...args: any[]) => void): void {
    let set = this.events.get(event);
    if (!set) {
      set = new Set();
      this.events.set(event, set);
    }
    set.add(handler);
  }
  off(event: string, handler: (...args: any[]) => void): void {
    this.events.get(event)?.delete(handler);
  }
  emit(event: string, ...args: any[]): void {
    for (const handler of [...(this.events.get(event) ?? [])]) handler(...args);
  }
  async route(pattern: string, handler: (...args: any[]) => Promise<void>): Promise<void> {
    this.routes.push({ pattern, handler });
  }
  async unroute(pattern: string, handler: (...args: any[]) => Promise<void>): Promise<void> {
    this.routes = this.routes.filter((entry) => !(entry.pattern === pattern && entry.handler === handler));
  }
  async fireRequest(url: string, resourceType = 'document'): Promise<Array<Record<string, unknown>>> {
    const results: Array<Record<string, unknown>> = [];
    for (const entry of [...this.routes]) {
      let outcome: Record<string, unknown> | null = null;
      const route = {
        request: () => ({ url: () => url, resourceType: () => resourceType }),
        continue: async () => {
          outcome = { action: 'continue', url, resourceType };
        },
        abort: async (reason: string) => {
          outcome = { action: 'abort', reason, url, resourceType };
        },
      };
      await entry.handler(route);
      if (outcome) {
        results.push(outcome);
        this.routeResults.push(outcome);
      }
    }
    return results;
  }
  async screenshot(opts: Record<string, unknown>): Promise<Uint8Array> {
    this.screenshotCalls.push(opts);
    if (this.onScreenshot) await this.onScreenshot(this);
    const width = this.shotSize
      ? this.shotSize.width
      : Math.round(this.main.payload.viewport.width * this.main.payload.dpr);
    const height = this.shotSize
      ? this.shotSize.height
      : Math.round(this.main.payload.viewport.height * this.main.payload.dpr);
    return this.world.pngForSize(width, height);
  }
  async goto(url: string, opts: Record<string, unknown>): Promise<any> {
    this.gotoOptions.push({ url, ...opts });
    if (this.onGoto) return await this.onGoto(this, url);
    this.urlValue = url;
    this.main.payload.url = url;
    this.emit('framenavigated', this.main);
    return { status: () => 200 };
  }
  async waitForTimeout(ms: number): Promise<void> {
    this.waitCalls.push(ms);
  }
}

class FakeCDPSession {
  sent: Array<{ method: string; params?: unknown }> = [];
  detached = false;
  constructor(public world: FakeWorld) {}
  async send(method: string, params?: unknown): Promise<any> {
    this.sent.push({ method, params });
    if (this.world.cdpSend) return await this.world.cdpSend(method, params);
    if (method === 'Performance.enable') return {};
    if (method === 'Performance.getMetrics') return { metrics: this.world.perfMetrics };
    // 真实 CDP 的触摸事件默认成功；测试可通过 world.cdpSend 覆盖以注入失败或取消。
    if (method === 'Input.dispatchTouchEvent') return {};
    throw new Error(`unknown CDP method ${method}`);
  }
  async detach(): Promise<void> {
    this.detached = true;
  }
}

class FakeContext {
  pagesArr: FakePage[] = [];
  constructor(public world: FakeWorld) {}
  pages(): FakePage[] {
    return this.pagesArr;
  }
  async newPage(): Promise<FakePage> {
    const page = new FakePage(this.world);
    this.pagesArr.push(page);
    this.world.allPages.push(page);
    return page;
  }
  async newCDPSession(_page: FakePage): Promise<FakeCDPSession> {
    if (!this.world.cdpAvailable) throw new Error('CDP not available');
    const cdp = new FakeCDPSession(this.world);
    this.world.cdpSessions.push(cdp);
    return cdp;
  }
}

class FakeBrowser {
  contextsArr: FakeContext[] = [];
  connected = true;
  closeCount = 0;
  constructor(
    public world: FakeWorld,
    public owned: boolean,
  ) {}
  contexts(): FakeContext[] {
    return this.contextsArr;
  }
  async newContext(opts?: unknown): Promise<FakeContext> {
    this.world.newContextOptions.push(opts);
    const ctx = new FakeContext(this.world);
    this.contextsArr.push(ctx);
    this.world.createdContexts.push(ctx);
    return ctx;
  }
  isConnected(): boolean {
    return this.connected;
  }
  async close(): Promise<void> {
    this.closeCount += 1;
    this.connected = false;
    this.world.closedBrowsers.push(this);
  }
}

interface FakeWorldOptions {
  mode?: 'owned' | 'external';
  cdpAvailable?: boolean;
  perfMetrics?: Array<{ name: string; value: number }>;
  externalPages?: Array<Partial<FakeFramePayload>>;
  /** 模拟 Playwright 已加载模块的 devices 表。 */
  devices?: Record<string, unknown>;
  /** 模拟旧版/精简 Playwright 模块根本没有导出 devices。 */
  omitDevices?: boolean;
  /** 外部 CDP 页面的触摸能力探测结果（true 表示 navigator.maxTouchPoints>0 等）。 */
  touch?: boolean;
  /** 外部页面触摸探测抛错，用于验证读取失败回退鼠标且不阻塞。 */
  touchProbeError?: Error;
}

class FakeWorld {
  launchCalls: any[] = [];
  connectCalls: string[] = [];
  newContextOptions: unknown[] = [];
  deviceLookupCalls: string[] = [];
  browsers: FakeBrowser[] = [];
  closedBrowsers: FakeBrowser[] = [];
  createdContexts: FakeContext[] = [];
  allPages: FakePage[] = [];
  cdpSessions: FakeCDPSession[] = [];
  lastBrowser: FakeBrowser | null = null;
  cdpAvailable: boolean;
  perfMetrics: Array<{ name: string; value: number }>;
  cdpSend?: (method: string, params?: unknown) => Promise<any>;
  launchError: Error | null = null;
  connectError: Error | null = null;
  loader: () => Promise<any>;
  private pngCache = new Map<string, Uint8Array>();

  constructor(public options: FakeWorldOptions = {}) {
    this.cdpAvailable = options.cdpAvailable !== false;
    this.perfMetrics = options.perfMetrics ?? [
      { name: 'TaskDuration', value: 0.25 },
      { name: 'ScriptDuration', value: 0.1 },
      { name: 'LayoutDuration', value: 0.02 },
      { name: 'RecalcStyleDuration', value: 0.01 },
      { name: 'LayoutCount', value: 7 },
      { name: 'RecalcStyleCount', value: 9 },
      { name: 'JSHeapUsedSize', value: 1_048_576 },
      { name: 'JSHeapTotalSize', value: 2_097_152 },
      { name: 'Nodes', value: 42 },
      { name: 'Documents', value: 1 },
      { name: 'JSEventListeners', value: 5 },
    ];
    const rawDevices = this.options.devices ?? {};
    // 用 Proxy 记录设备名读取，验证桌面/外部 CDP 不会误查设备表。
    const devices = new Proxy(rawDevices, {
      get: (target, prop, receiver) => {
        if (typeof prop === 'string') this.deviceLookupCalls.push(prop);
        return Reflect.get(target, prop, receiver);
      },
    });
    this.loader = async () => ({
      ...(this.options.omitDevices ? {} : { devices }),
      chromium: {
        launch: async (opts: any) => {
          this.launchCalls.push(opts);
          if (this.launchError) throw this.launchError;
          const browser = new FakeBrowser(this, true);
          this.browsers.push(browser);
          this.lastBrowser = browser;
          return browser;
        },
        connectOverCDP: async (endpoint: string) => {
          this.connectCalls.push(endpoint);
          if (this.connectError) throw this.connectError;
          const browser = new FakeBrowser(this, false);
          const ctx = new FakeContext(this);
          this.createdContexts.push(ctx);
          const pageConfigs = this.options.externalPages ?? [{}];
          for (const config of pageConfigs) {
            const page = new FakePage(this, config);
            ctx.pagesArr.push(page);
            this.allPages.push(page);
          }
          browser.contextsArr.push(ctx);
          this.browsers.push(browser);
          this.lastBrowser = browser;
          return browser;
        },
      },
    });
  }
  get lastContext(): FakeContext | null {
    const browser = this.lastBrowser;
    if (!browser) return null;
    return browser.contextsArr[browser.contextsArr.length - 1] ?? null;
  }
  addPage(partial: Partial<FakeFramePayload> = {}): FakePage {
    const ctx = this.lastContext;
    if (!ctx) throw new Error('no context');
    const page = new FakePage(this, partial);
    ctx.pagesArr.push(page);
    this.allPages.push(page);
    return page;
  }
  pngForSize(width: number, height: number): Uint8Array {
    const key = `${width}x${height}`;
    let bytes = this.pngCache.get(key);
    if (!bytes) {
      const rgba = new Uint8Array(width * height * 4);
      for (let i = 0; i < rgba.length; i += 4) {
        rgba[i] = 245;
        rgba[i + 1] = 245;
        rgba[i + 2] = 245;
        rgba[i + 3] = 255;
      }
      bytes = encodePng(rgba, width, height);
      this.pngCache.set(key, bytes);
    }
    return bytes;
  }
}

function locatorKeyFor(node: RawStructure['nodes'][number]): string | null {
  const loc = node.locator;
  if (!loc) return null;
  if (loc.type === 'test_id') return `test_id:${loc.value}`;
  if (loc.type === 'role') return `role:${loc.value}:${loc.name ?? ''}`;
  if (loc.type === 'xpath') return `locator:xpath=${loc.value}`;
  if (loc.type === 'css') return `locator:css=${loc.value}`;
  if (loc.type === 'id') return `locator:[id="${loc.value}"]`;
  if (loc.type === 'text') return `text:${loc.value}:${loc.exact !== false}`;
  return null;
}

async function setupAdapter(
  options: {
    config?: ResolvedConfig;
    world?: FakeWorldOptions;
    url?: string;
    elements?: SerializedElement[];
    viewport?: { width: number; height: number };
    dpr?: number;
    scroll?: { x: number; y: number };
    open?: boolean;
    beforeProbe?: (world: FakeWorld) => void;
  } = {},
): Promise<{
  clock: TestClock;
  host: TestHost;
  config: ResolvedConfig;
  world: FakeWorld;
  adapter: ReturnType<typeof createPlaywrightAdapter>;
  ctx: OperationContext;
  page: FakePage;
  probe: Awaited<ReturnType<ReturnType<typeof createPlaywrightAdapter>['probe']>>;
  probeCtx: OperationContext;
  session: AdapterSession | null;
  target: Awaited<ReturnType<ReturnType<typeof createPlaywrightAdapter>['listTargets']>>[number] | null;
}> {
  const clock = new TestClock();
  const testHost = makeHost(clock);
  const config = options.config ?? makeConfig();
  const world = new FakeWorld(options.world);
  const adapter = createPlaywrightAdapter({ config, host: testHost.host, playwrightLoader: world.loader });
  const probeCtx = makeCtx(clock, { epoch: 'ep-1' });
  if (options.beforeProbe) options.beforeProbe(world);
  const probe = await adapter.probe(probeCtx);
  let page: FakePage | null = null;
  if (probe.available && world.lastContext) {
    page = world.lastContext.pages()[0] ?? null;
    page?.configure({
      url: options.url ?? `${ALLOWED_ORIGIN}/app`,
      viewport: options.viewport ?? { width: 20, height: 10 },
      dpr: options.dpr ?? 2,
      scroll: options.scroll ?? { x: 0, y: 0 },
      elements: options.elements ?? [],
    });
  }
  let target: any = null;
  let session: AdapterSession | null = null;
  if (options.open !== false && page) {
    const ctx = makeCtx(clock, { epoch: 'ep-1' });
    const targets = await adapter.listTargets(ctx);
    target = targets[0] ?? null;
    if (!target) throw new Error('no target produced');
    session = await adapter.openSession({ target, session_id: 'sess-1', expected_scope: target.scope }, ctx);
  }
  const ctx = makeCtx(clock, { epoch: 'ep-1' });
  return {
    clock,
    host: testHost,
    config,
    world,
    adapter,
    ctx,
    page: page as FakePage,
    probe,
    probeCtx,
    session,
    target,
  };
}

function captureRequest(session: AdapterSession, seq = 1, pair = true) {
  return {
    session_id: session.session_id,
    epoch: 'ep-1',
    seq,
    need: { image: true, structure: true, pair },
    quiet_ms: 0,
  };
}

function makeCommand(
  session: AdapterSession,
  raw: RawCapture,
  action: ActionName,
  target: any,
  params: Record<string, unknown> = {},
): ActionCommandDispatch {
  return {
    cmd_id: 'cmd-1',
    target_id: session.target_id,
    session_id: session.session_id,
    epoch: 'ep-1',
    lease_id: 'lease-1',
    fence: 1,
    action,
    target,
    params,
    wait: { stable: false, quiet_ms: 0, timeout_ms: 100 },
    dispatch: { attempt: 1, dispatched_at_mono_ms: 0 },
    expected_geometry_digest: raw.coordinate_model.geometry_digest,
  };
}

function captureFixtureElements(): SerializedElement[] {
  return [
    element({ idx: 0, parentIdx: -1, tag: 'body', rect: { x: 0, y: 0, w: 20, h: 10 } }),
    element({
      idx: 1,
      parentIdx: 0,
      tag: 'button',
      id: 'go',
      testId: 'go',
      nthOfType: 1,
      xpathIndex: 1,
      rect: { x: 2, y: 2, w: 8, h: 4 },
      contentText: 'Go',
      leafText: 'Go',
    }),
    element({
      idx: 2,
      parentIdx: 0,
      tag: 'input',
      id: 'name',
      testId: 'name',
      nameAttr: 'name',
      typeAttr: 'text',
      placeholder: 'Name',
      nthOfType: 1,
      xpathIndex: 1,
      rect: { x: 2, y: 1, w: 10, h: 2 },
    }),
    element({
      idx: 3,
      parentIdx: 0,
      tag: 'input',
      id: 'pw',
      testId: 'pw',
      nameAttr: 'password',
      typeAttr: 'password',
      nthOfType: 2,
      xpathIndex: 2,
      rect: { x: 2, y: 5, w: 10, h: 2 },
    }),
    element({
      idx: 4,
      parentIdx: 0,
      tag: 'div',
      id: 'offscreen',
      testId: 'offscreen',
      nthOfType: 1,
      xpathIndex: 1,
      rect: { x: 50, y: 50, w: 5, h: 5 },
      leafText: 'Offscreen',
    }),
  ];
}

async function setupWithCapture(
  options: {
    config?: ResolvedConfig;
    world?: FakeWorldOptions;
    elements?: SerializedElement[];
    url?: string;
  } = {},
) {
  const setup = await setupAdapter({
    ...(options.config ? { config: options.config } : {}),
    ...(options.world ? { world: options.world } : {}),
    ...(options.url !== undefined
      ? { url: options.url }
      : { url: `${ALLOWED_ORIGIN}/app?token=rawsecret#frag` }),
    elements: options.elements ?? captureFixtureElements(),
  });
  const raw = await setup.adapter.capture(captureRequest(setup.session!, 1), setup.ctx);
  return { ...setup, raw };
}

describe('playwright adapter probe, targets and lifecycle (fake Playwright)', () => {
  it('reports ADAPTER_UNAVAILABLE when the optional playwright peer cannot be loaded', async () => {
    const clock = new TestClock();
    const { host, logs } = makeHost(clock);
    const adapter = createPlaywrightAdapter({
      config: makeConfig(),
      host,
      playwrightLoader: async () => {
        throw new Error("Cannot find module 'playwright' from some/secret/path");
      },
    });
    const ctx = makeCtx(clock);
    const probe = await adapter.probe(ctx);
    expect(probe.available).toBe(false);
    expect(probe.adapter_id).toBe('playwright-web');
    expect(probe.unavailable_reason?.code).toBe('ADAPTER_UNAVAILABLE');
    expect(probe.capabilities).toEqual([]);
    expect(JSON.stringify(probe)).not.toContain('secret/path');
    await expect(adapter.listTargets(ctx)).rejects.toMatchObject({ safe: { code: 'ADAPTER_UNAVAILABLE' } });
    expect(logs.some((entry) => entry.event === 'adapter.playwright.unavailable')).toBe(true);
    await adapter.dispose();
  });

  it('launches Chromium owned, creates an about:blank page, keeps target IDs stable and closes on dispose', async () => {
    const s = await setupAdapter();
    expect(s.probe.available).toBe(true);
    // 探测版本随插件版本常量变化，避免发布新版本后断言过期。
    expect(s.probe.adapter_version).toBe(PLUGIN_VERSION);
    expect(s.probe.capabilities).toEqual(
      expect.arrayContaining([
        'screenshot',
        'ui_tree',
        'input',
        'gesture',
        'text_input',
        'set_text',
        'key_events',
        'frame_tree',
        'navigate',
        'url',
        'with_origin',
        'coordinate_transform',
        'metrics',
        'perf_metrics',
        'aria',
      ]),
    );
    for (const absent of [
      'home',
      'back',
      'launch',
      'install',
      'uninstall',
      'foreground_app',
      'webview_cdp',
      'system_resources',
    ]) {
      expect(s.probe.capabilities).not.toContain(absent);
    }
    expect(s.world.launchCalls).toHaveLength(1);
    expect(s.world.launchCalls[0]).toMatchObject({ headless: true, browser: 'chromium' });
    expect(s.world.connectCalls).toHaveLength(0);
    // Owned launch gets one fresh about:blank page so the adapter exposes a usable target.
    expect(s.world.lastContext!.pages()).toHaveLength(1);
    const targets = await s.adapter.listTargets(makeCtx(s.clock, { epoch: 'ep-1' }));
    expect(targets).toHaveLength(1);
    const target = targets[0]!;
    expect(target.kind).toBe('web');
    expect(target.transport).toBe('playwright');
    expect(target.target_id).toMatch(/^web-.+-\d+$/);
    expect(target.status).toBe('ready');
    expect(target.scope.origin).toBe(ALLOWED_ORIGIN);
    expect(target.display_name).toBe('Web: http://127.0.0.1:3000/app');
    expect(target.metadata).toEqual({ browser: 'chromium', url_origin: ALLOWED_ORIGIN });
    expect(target.endpoint_hint).toBe('playwright@chromium');
    expect(JSON.stringify(target)).not.toContain('rawsecret');
    expect(JSON.stringify(target)).not.toContain('?');

    // probe and listTargets are idempotent: no second launch and no new ID for the same page.
    const again = await s.adapter.probe(makeCtx(s.clock));
    expect(again.available).toBe(true);
    expect(s.world.launchCalls).toHaveLength(1);
    const targetsAgain = await s.adapter.listTargets(makeCtx(s.clock));
    expect(targetsAgain[0]!.target_id).toBe(target.target_id);

    // Unauthorized origin + query must not leak; a closed page disappears from listing.
    const badPage = s.world.addPage({ url: 'https://evil.test/private?token=topsecret#fragment' });
    const withBad = await s.adapter.listTargets(makeCtx(s.clock));
    expect(withBad).toHaveLength(2);
    const badTarget = withBad.find((item) => item.status === 'unauthorized')!;
    expect(badTarget.unavailable_reason?.code).toBe('PERMISSION_DENIED');
    expect(badTarget.unavailable_reason?.details).toMatchObject({ reason: 'origin_not_allowed' });
    expect(badTarget.scope.origin).toBe('https://evil.test');
    expect(badTarget.display_name).toBe('Web: https://evil.test/private');
    expect(JSON.stringify(badTarget)).not.toContain('topsecret');
    expect(JSON.stringify(badTarget)).not.toContain('fragment');
    await expect(
      s.adapter.openSession(
        { target: badTarget, session_id: 'bad-session', expected_scope: badTarget.scope },
        makeCtx(s.clock),
      ),
    ).rejects.toMatchObject({
      safe: { code: 'PERMISSION_DENIED', details: { reason: 'origin_not_allowed' } },
    });
    badPage.closed = true;
    const afterClose = await s.adapter.listTargets(makeCtx(s.clock));
    expect(afterClose.map((item) => item.target_id)).toEqual([target.target_id]);
    await expect(
      s.adapter.openSession(
        { target: badTarget, session_id: 'closed-session', expected_scope: badTarget.scope },
        makeCtx(s.clock),
      ),
    ).rejects.toMatchObject({ safe: { code: 'TARGET_NOT_FOUND' } });

    const browser = s.world.lastBrowser!;
    expect(browser.owned).toBe(true);
    const firstDispose = s.adapter.dispose();
    expect(s.adapter.dispose()).toBe(firstDispose);
    await firstDispose;
    expect(browser.closeCount).toBe(1);
    expect(s.page.closed).toBe(false); // session cleanup unbinds, never closes the page
    const afterDispose = await s.adapter.probe(makeCtx(s.clock));
    expect(afterDispose.available).toBe(false);
    expect(afterDispose.unavailable_reason?.code).toBe('ADAPTER_UNAVAILABLE');
    expect(afterDispose.unavailable_reason?.details).toMatchObject({ reason: 'disposed' });
    await s.adapter.dispose();
    expect(browser.closeCount).toBe(1);
  });

  it('connects to an external CDP browser, never launches one, and disconnects without owning it on dispose', async () => {
    const config = makeConfig({ targets: { web: { cdp: { endpoint: 'http://127.0.0.1:9222' } } } });
    const s = await setupAdapter({
      config,
      world: { mode: 'external', externalPages: [{ url: `${ALLOWED_ORIGIN}/ext?token=rawsecret` }] },
      url: `${ALLOWED_ORIGIN}/ext?token=rawsecret`,
      open: true,
    });
    expect(s.world.connectCalls).toEqual(['http://127.0.0.1:9222']);
    expect(s.world.launchCalls).toHaveLength(0);
    const targets = await s.adapter.listTargets(makeCtx(s.clock));
    expect(targets[0]!.endpoint_hint).toBe('cdp@127.0.0.1:9222');
    expect(s.probe.available).toBe(true);
    const browser = s.world.lastBrowser!;
    expect(browser.owned).toBe(false);
    await s.adapter.dispose();
    // browser.close() on a connectOverCDP browser is Playwright's disconnect operation.
    expect(browser.closeCount).toBe(1);
    expect(s.world.closedBrowsers).toEqual([browser]);
  });

  it('reports probe unavailable when launch or CDP connection fails, without throwing', async () => {
    const launched = await setupAdapter({
      open: false,
      beforeProbe: (world) => {
        world.launchError = new Error('browser executable is missing at secret/path');
      },
    });
    expect(launched.probe.available).toBe(false);
    expect(launched.probe.unavailable_reason?.code).toBe('ADAPTER_UNAVAILABLE');
    expect(JSON.stringify(launched.probe)).not.toContain('secret/path');
    await launched.adapter.dispose();

    const config = makeConfig({ targets: { web: { cdp: { endpoint: 'http://127.0.0.1:9333' } } } });
    const connected = await setupAdapter({
      config,
      open: false,
      world: { mode: 'external' },
      beforeProbe: (world) => {
        world.connectError = new Error('connect failed');
      },
    });
    expect(connected.probe.available).toBe(false);
    expect(connected.probe.unavailable_reason?.code).toBe('ADAPTER_UNAVAILABLE');
    expect(connected.world.connectCalls).toEqual(['http://127.0.0.1:9333']);
    expect(connected.world.launchCalls).toHaveLength(0);
    await connected.adapter.dispose();
  });

  it('rejects an aborted probe with CANCELLED', async () => {
    const clock = new TestClock();
    const { host } = makeHost(clock);
    const adapter = createPlaywrightAdapter({
      config: makeConfig(),
      host,
      playwrightLoader: async () => ({ chromium: {} }),
    });
    await expect(adapter.probe(makeCtx(clock, { aborted: true }))).rejects.toMatchObject({
      safe: { code: 'CANCELLED' },
    });
  });
});

describe('playwright adapter sessions, route guard and cleanup (fake Playwright)', () => {
  it('opens an about:blank session without an origin and rejects non-http documents', async () => {
    const blank = await setupAdapter({ open: false, url: 'about:blank' });
    const targets = await blank.adapter.listTargets(makeCtx(blank.clock));
    expect(targets[0]!.status).toBe('ready');
    expect(targets[0]!.scope.origin).toBeUndefined();
    const session = await blank.adapter.openSession(
      { target: targets[0]!, session_id: 'blank-session', expected_scope: targets[0]!.scope },
      makeCtx(blank.clock),
    );
    expect(session.adapter_id).toBe('playwright-web');
    expect(session.kind).toBe('web');
    expect(session.target_id).toBe(targets[0]!.target_id);
    expect(session.session_id).toBe('blank-session');
    await blank.adapter.dispose();

    const file = await setupAdapter({ open: false, url: 'file:///tmp/secret.html' });
    const fileTargets = await file.adapter.listTargets(makeCtx(file.clock));
    expect(fileTargets[0]!.status).toBe('unauthorized');
    expect(fileTargets[0]!.unavailable_reason?.code).toBe('PERMISSION_DENIED');
    expect(JSON.stringify(fileTargets)).not.toContain('/tmp/secret.html');
    await expect(
      file.adapter.openSession(
        { target: fileTargets[0]!, session_id: 'file-session', expected_scope: fileTargets[0]!.scope },
        makeCtx(file.clock),
      ),
    ).rejects.toMatchObject({
      safe: { code: 'PERMISSION_DENIED', details: { reason: 'origin_not_allowed' } },
    });
    await file.adapter.dispose();
  });

  it('is idempotent per session_id, isolates route handlers across sessions and cleans up idempotently', async () => {
    const s = await setupAdapter({ open: false });
    const ctx = makeCtx(s.clock, { epoch: 'ep-1' });
    const targets = await s.adapter.listTargets(ctx);
    const target = targets[0]!;
    const first = await s.adapter.openSession(
      { target, session_id: 'sess-a', expected_scope: target.scope },
      ctx,
    );
    const firstAgain = await s.adapter.openSession(
      { target, session_id: 'sess-a', expected_scope: target.scope },
      ctx,
    );
    expect(firstAgain).toBe(first);
    await expect(
      s.adapter.openSession(
        {
          target: { ...target, target_id: 'web-other-1' },
          session_id: 'sess-a',
          expected_scope: target.scope,
        },
        ctx,
      ),
    ).rejects.toMatchObject({ safe: { code: 'INVALID_ARGUMENT' } });
    const second = await s.adapter.openSession(
      { target, session_id: 'sess-b', expected_scope: target.scope },
      ctx,
    );
    expect(second).not.toBe(first);
    // Two opened sessions each install their own route handler on the shared page.
    expect(s.page.routes).toHaveLength(2);
    const cdpSessions = s.world.cdpSessions;
    expect(cdpSessions).toHaveLength(2);
    await s.adapter.closeSession(first, 'idle_timeout', ctx);
    expect(s.page.routes).toHaveLength(1);
    expect(s.page.routes.every((entry) => entry.handler !== undefined)).toBe(true);
    expect(cdpSessions[0]!.detached).toBe(true);
    await s.adapter.closeSession(first, 'idle_timeout', ctx);
    expect(s.page.routes).toHaveLength(1);
    await expect(s.adapter.getCapabilities(first, ctx)).rejects.toMatchObject({
      safe: { code: 'SESSION_NOT_FOUND' },
    });
    // The remaining sessions still guard the page.
    const afterClose = await s.page.fireRequest('https://evil.test/after-close', 'document');
    expect(
      afterClose.some((result) => result.action === 'abort' && result.reason === 'blockedbyclient'),
    ).toBe(true);
    // dispose removes remaining handlers, detaches CDP, and closes the owned browser.
    await s.adapter.dispose();
    expect(s.page.routes).toHaveLength(0);
    expect(s.page.closed).toBe(false);
    expect(cdpSessions.every((cdp) => cdp.detached)).toBe(true);
    expect(s.world.lastBrowser!.closeCount).toBe(1);
  });

  it('guards document and iframe navigations while leaving non-document requests untouched', async () => {
    const s = await setupAdapter();
    const blocked = await s.page.fireRequest('https://evil.test/frame?token=rawsecret', 'document');
    expect(blocked).toEqual([
      {
        action: 'abort',
        reason: 'blockedbyclient',
        url: 'https://evil.test/frame?token=rawsecret',
        resourceType: 'document',
      },
    ]);
    const blockedLog = s.host.logs.find((entry) => entry.event === 'adapter.playwright.document_blocked');
    expect(blockedLog).toBeDefined();
    expect(blockedLog!.fields).toMatchObject({
      scheme: 'https',
      reason: 'origin_not_allowed',
      target_id: s.target!.target_id,
    });
    expect(JSON.stringify(blockedLog)).not.toContain('evil.test');
    expect(JSON.stringify(blockedLog)).not.toContain('rawsecret');
    const allowed = await s.page.fireRequest(`${ALLOWED_ORIGIN}/iframe`, 'document');
    expect(allowed[0]).toMatchObject({ action: 'continue' });
    const xhr = await s.page.fireRequest('https://evil.test/api', 'xhr');
    expect(xhr[0]).toMatchObject({ action: 'continue' });
    const fileDoc = await s.page.fireRequest('file:///etc/passwd', 'document');
    expect(fileDoc[0]).toMatchObject({ action: 'abort', reason: 'blockedbyclient' });
    const srcdoc = await s.page.fireRequest('about:srcdoc', 'document');
    expect(srcdoc[0]).toMatchObject({ action: 'continue' });
    const dataDoc = await s.page.fireRequest('data:text/html,<h1>x</h1>', 'document');
    expect(dataDoc[0]).toMatchObject({ action: 'abort' });
    await s.adapter.dispose();
  });

  it('degrades metrics/perf_metrics when a CDP session cannot be created, without failing the session', async () => {
    const s = await setupAdapter({ world: { cdpAvailable: false } });
    expect(s.probe.capabilities).toEqual(expect.arrayContaining(['metrics', 'perf_metrics']));
    const caps = await s.adapter.getCapabilities(s.session!, makeCtx(s.clock));
    expect(caps).not.toContain('metrics');
    expect(caps).not.toContain('perf_metrics');
    expect(caps).toContain('screenshot');
    const health = await s.adapter.health(s.session!, makeCtx(s.clock));
    expect(health.available).toBe(true);
    expect(health.connected).toBe(true);
    expect(health.degraded_capabilities).toEqual(expect.arrayContaining(['metrics', 'perf_metrics']));
    const batch = await s.adapter.metrics(
      { session_id: s.session!.session_id, epoch: 'ep-1', scope: 'target', window_ms: 1000 },
      makeCtx(s.clock),
    );
    expect(batch.items).toEqual([
      { name: 'page.frame_count', value: 1, unit: 'count', source: 'playwright' },
    ]);
    expect(batch.unavailable).toEqual(
      expect.arrayContaining(['page.js_heap_used_bytes', 'page.task_duration_ms']),
    );
    await s.adapter.dispose();
  });
});

describe('playwright adapter capture and coordinate model (fake Playwright)', () => {
  it('captures a verified dom-recheck pair with viewport PNG, structure, geometry and capture_seq', async () => {
    const s = await setupWithCapture();
    const raw = s.raw;
    expect(raw.session_id).toBe(s.session!.session_id);
    expect(raw.epoch).toBe('ep-1');
    expect(raw.seq).toBe(1);
    expect(raw.image).not.toBeNull();
    expect(raw.structure).not.toBeNull();
    const image = raw.image!;
    const structure = raw.structure!;
    expect(image.mime).toBe('image/png');
    expect(image.width).toBe(40);
    expect(image.height).toBe(20);
    expect(image.capture_seq).toBe(1);
    expect(image.sha256).toBe(sha256(image.bytes));
    expect(image.captured_at_mono_ms).toBe(raw.captured_at_mono_ms);
    expect(image.space).toEqual(raw.coordinate_model.capture_space);
    expect(image.space.space_id).toBe('pw.viewport_device_px');
    expect(image.space.width).toBe(40);
    expect(image.space.height).toBe(20);
    expect(image.space.device_pixel_ratio).toBe(2);
    expect(image.space.rotation).toBe(0);
    expect(image.space.epoch).toBe('ep-1');
    expect(s.page.screenshotCalls).toHaveLength(1);
    expect(s.page.screenshotCalls[0]).toMatchObject({ type: 'png', fullPage: false });

    expect(structure.backend).toBe('dom-aria');
    expect(structure.structure_schema_version).toBe('1');
    expect(structure.capture_seq).toBe(1);
    const fingerprint = new Redactor({ policyVersion: 'test' }).rawFingerprint(structure);
    expect(structure.raw_sha256).toBe(fingerprint);
    expect(structure.truncated).toBeUndefined();
    expect(structure.facts).toMatchObject({
      url: `${ALLOWED_ORIGIN}/app?token=rawsecret#frag`,
      orientation: 0,
      device_pixel_ratio: 2,
      viewport_css: { width: 20, height: 10 },
      scroll: { x: 0, y: 0 },
    });
    expect(structure.frames).toHaveLength(1);
    expect(structure.frames[0]).toMatchObject({
      frame_path: ['main'],
      url: `${ALLOWED_ORIGIN}/app?token=rawsecret#frag`,
      bounds: { x: 0, y: 0, w: 40, h: 20 },
    });

    expect(raw.pair.kind).toBe('verified');
    if (raw.pair.kind === 'verified') {
      expect(raw.pair.verifier).toBe('dom-recheck');
      expect(raw.pair.pre_token).toBe(raw.pair.post_token);
      expect(raw.pair.pre_token.length).toBeGreaterThan(0);
      expect(raw.pair.pre_raw_fingerprint).toBe(fingerprint);
      expect(raw.pair.post_raw_fingerprint).toBe(fingerprint);
      expect(raw.pair.delivered_raw_fingerprint).toBe(fingerprint);
      expect(raw.pair.span_ms).toBe(0);
      expect(raw.pair.captured_at_mono_ms).toBe(raw.captured_at_mono_ms);
    }
    expect(raw.diagnostics).toEqual({ adapter_ms: 0, attempts: 1, pair_retries: 0 });

    const nodes = structure.nodes;
    expect(nodes.map((node) => node.node_id)).toEqual(['f0-n0', 'f0-n1', 'f0-n2', 'f0-n3', 'f0-n4']);
    const button = nodes.find((node) => node.test_id === 'go')!;
    const nameInput = nodes.find((node) => node.test_id === 'name')!;
    const password = nodes.find((node) => node.test_id === 'pw')!;
    const offscreen = nodes.find((node) => node.test_id === 'offscreen')!;
    expect(button.role).toBe('button');
    expect(button.name).toBe('Go');
    expect(button.visible).toBe(true);
    expect(button.clickable).toBe(true);
    expect(button.bounds).toEqual({ x: 4, y: 4, w: 16, h: 8 });
    expect(button.bounds_local).toEqual({ x: 2, y: 2, w: 8, h: 4 });
    expect(button.locator).toEqual({ type: 'test_id', value: 'go' });
    expect(button.dom_id).toBe('go');
    expect(button.node_id).toContain('f0-n');
    expect(nameInput.role).toBe('textbox');
    expect(nameInput.name).toBe('Name');
    expect(nameInput.inputable).toBe(true);
    expect(nameInput.sensitive).toBe(false);
    expect(password.sensitive).toBe(true);
    expect(password.role).toBe('textbox');
    expect(offscreen.visible).toBe(false);
    // Raw structure text is untruncated beyond the per-node limit and contains no query URL in node fields.
    expect(JSON.stringify(nodes)).not.toContain('rawsecret');

    const model = raw.coordinate_model;
    expect(model.frame_path).toEqual(['main']);
    expect(model.epoch).toBe('ep-1');
    expect(model.geometry_digest).toBe(image.space.geometry_digest);
    expect(model.capture_space.geometry_digest).toBe(model.geometry_digest);
    expect(model.local_to_capture).toEqual({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 });
    expect(model.capture_to_local).toEqual({ a: 0.5, b: 0, c: 0, d: 0.5, e: 0, f: 0 });
    expect(model.action_spaces.map((space) => space.name)).toEqual(['pw.mouse', 'pw.keyboard']);
    expect(applyAffine(model.action_spaces[0]!.capture_to_action, { x: 12, y: 8 })).toEqual({ x: 6, y: 4 });
    expect(model.capture_space).toMatchObject({
      space_id: 'pw.viewport_device_px',
      unit: 'px',
      origin: 'top_left',
      width: 40,
      height: 20,
      device_pixel_ratio: 2,
      rotation: 0,
    });
    await s.adapter.dispose();
  });

  it('derives capture scale from a screenshot whose pixel dimensions differ from viewport*DPR', async () => {
    const s = await setupAdapter({ elements: captureFixtureElements() });
    s.page.shotSize = { width: 41, height: 21 };
    const raw = await s.adapter.capture(captureRequest(s.session!, 1), s.ctx);
    expect(raw.image!.width).toBe(41);
    expect(raw.image!.height).toBe(21);
    expect(raw.coordinate_model.local_to_capture.a).toBeCloseTo(41 / 20, 12);
    expect(raw.coordinate_model.local_to_capture.d).toBeCloseTo(21 / 10, 12);
    expect(raw.coordinate_model.capture_space.width).toBe(41);
    expect(raw.coordinate_model.capture_space.height).toBe(21);
    expect(raw.coordinate_model.capture_space.device_pixel_ratio).toBe(2);
    expect(raw.pair.kind).toBe('verified');
    const mouse = raw.coordinate_model.action_spaces.find((space) => space.name === 'pw.mouse')!;
    const mapped = applyAffine(mouse.capture_to_action, { x: 41, y: 21 });
    expect(mapped.x).toBeCloseTo(20, 10);
    expect(mapped.y).toBeCloseTo(10, 10);
    await s.adapter.dispose();
  });

  it('includes iframe DOM nodes with accumulated offsets and exposes per-frame coordinate models', async () => {
    const s = await setupAdapter({ elements: captureFixtureElements() });
    s.page.main.addChildFrame(
      {
        url: `${ALLOWED_ORIGIN}/frame`,
        title: 'Child frame',
        viewport: { width: 10, height: 6 },
        dpr: 2,
        elements: [
          element({
            idx: 0,
            parentIdx: -1,
            tag: 'button',
            testId: 'child-btn',
            rect: { x: 1, y: 1, w: 4, h: 2 },
            contentText: 'Child',
            leafText: 'Child',
          }),
        ],
      },
      { x: 5, y: 2, name: 'frame-a' },
    );
    const raw = await s.adapter.capture(captureRequest(s.session!, 1), s.ctx);
    const structure = raw.structure!;
    expect(structure.frames.map((frame) => frame.frame_path)).toEqual([['main'], ['main', 'iframe-0']]);
    const childFrame = structure.frames[1]!;
    expect(childFrame).toMatchObject({
      url: `${ALLOWED_ORIGIN}/frame`,
      title: 'Child frame',
      name: 'frame-a',
      bounds: { x: 10, y: 4, w: 20, h: 12 },
    });
    const childNode = structure.nodes.find((node) => node.frame_path.join('/') === 'main/iframe-0')!;
    expect(childNode.node_id).toBe('f1-n0');
    expect(childNode.parent_id).toBeUndefined();
    expect(childNode.test_id).toBe('child-btn');
    expect(childNode.bounds_local).toEqual({ x: 1, y: 1, w: 4, h: 2 });
    // local (1,1) + offset (5,2) -> top CSS (6,3) -> capture px (12,6), size (4,2) -> (8,4).
    expect(childNode.bounds).toEqual({ x: 12, y: 6, w: 8, h: 4 });
    expect(structure.nodes.find((node) => node.test_id === 'go')!.node_id).toBe('f0-n1');
    expect(raw.pair.kind).toBe('verified');

    const ctx = makeCtx(s.clock, { epoch: 'ep-1' });
    const mainModel = await s.adapter.getCoordinateModel(s.session!, ['main'], ctx);
    const childModel = await s.adapter.getCoordinateModel(s.session!, ['main', 'iframe-0'], ctx);
    expect(mainModel.geometry_digest).toBe(raw.coordinate_model.geometry_digest);
    expect(childModel.frame_path).toEqual(['main', 'iframe-0']);
    expect(childModel.local_to_capture).toEqual({ a: 2, b: 0, c: 0, d: 2, e: 10, f: 4 });
    expect(childModel.geometry_digest).not.toBe(mainModel.geometry_digest);
    expect(applyAffine(childModel.local_to_capture, { x: 1, y: 1 })).toEqual({ x: 12, y: 6 });
    const back = applyAffine(childModel.capture_to_local, { x: 12, y: 6 });
    expect(back.x).toBeCloseTo(1, 12);
    expect(back.y).toBeCloseTo(1, 12);
    await expect(s.adapter.getCoordinateModel(s.session!, ['main', 'iframe-9'], ctx)).rejects.toMatchObject({
      safe: { code: 'ELEMENT_NOT_FOUND', details: { reason: 'frame_not_found' } },
    });
    await expect(s.adapter.getCoordinateModel(s.session!, [], ctx)).rejects.toMatchObject({
      safe: { code: 'ELEMENT_NOT_FOUND', details: { reason: 'frame_not_found' } },
    });
    await s.adapter.dispose();
  });

  it('serializes main and child frames concurrently while preserving tree order', async () => {
    const s = await setupAdapter({ elements: captureFixtureElements() });
    s.page.main.addChildFrame(
      {
        url: `${ALLOWED_ORIGIN}/frame`,
        title: 'Child frame',
        viewport: { width: 10, height: 6 },
        dpr: 2,
        elements: [
          element({
            idx: 0,
            parentIdx: -1,
            tag: 'button',
            testId: 'child-btn',
            rect: { x: 1, y: 1, w: 4, h: 2 },
            contentText: 'Child',
            leafText: 'Child',
          }),
        ],
      },
      { x: 5, y: 2, name: 'frame-a' },
    );
    const child = s.page.main.children[0]!;
    let started = 0;
    let release!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      release = resolve;
    });
    // 若退回逐 frame 串行 await，主 frame 会停在屏障处拿不到子 frame 的启动信号。
    const wrapEvaluate = (frame: FakeFrame): void => {
      const original = frame.evaluate.bind(frame);
      let first = true;
      frame.evaluate = async (expr: string): Promise<FakeFramePayload> => {
        // 几何探针 evaluate 较短；只拦截超长的 STATIC_SERIALIZER_SOURCE 调用，
        // 否则会在 readLiveGeometry 阶段误等尚未开始的快照。
        if (first && expr.length > 500) {
          first = false;
          started += 1;
          if (started === 2) release();
          await bothStarted;
        }
        return original(expr);
      };
    };
    wrapEvaluate(s.page.main);
    wrapEvaluate(child);
    const raw = await s.adapter.capture(captureRequest(s.session!, 1), s.ctx);
    expect(started).toBe(2);
    expect(raw.pair.kind).toBe('verified');
    expect(raw.structure!.frames.map((frame) => frame.frame_path)).toEqual([['main'], ['main', 'iframe-0']]);
    expect(raw.structure!.nodes.find((node) => node.frame_path.length === 2)!.test_id).toBe('child-btn');
    await s.adapter.dispose();
  });

  it('retries a token-changed attempt once and returns a verified pair from the second attempt', async () => {
    const s = await setupAdapter({ elements: captureFixtureElements() });
    let mutated = false;
    s.page.onScreenshot = () => {
      // Scrolling after the pre-token invalidates the first attempt; the retry starts from the new state.
      if (!mutated) {
        mutated = true;
        s.page.main.payload.scroll = { x: 0, y: 5 };
      }
    };
    const raw = await s.adapter.capture(captureRequest(s.session!, 1), s.ctx);
    expect(raw.pair.kind).toBe('verified');
    expect(raw.diagnostics).toEqual({ adapter_ms: 0, attempts: 2, pair_retries: 1 });
    expect(s.page.screenshotCalls).toHaveLength(2);
    expect(raw.structure!.facts.scroll).toEqual({ x: 0, y: 5 });
    await s.adapter.dispose();
  });

  it('returns an unverified sample after two token-changed attempts without throwing', async () => {
    const s = await setupAdapter({ elements: captureFixtureElements() });
    s.page.onScreenshot = () => {
      s.page.main.payload.scroll = { x: s.page.main.payload.scroll.x + 1, y: 0 };
    };
    const raw = await s.adapter.capture(captureRequest(s.session!, 1), s.ctx);
    expect(raw.pair).toEqual({ kind: 'unverified', reason: 'token_changed' });
    expect(raw.image).not.toBeNull();
    expect(raw.structure).not.toBeNull();
    expect(raw.structure!.raw_sha256).toMatch(/^sha256:/);
    expect(raw.diagnostics).toEqual({ adapter_ms: 0, attempts: 2, pair_retries: 1 });
    expect(s.page.screenshotCalls).toHaveLength(2);
    await s.adapter.dispose();
  });

  it('returns unverified span_exceeded when the pair window is overrun and never claims atomic', async () => {
    const config = makeConfig({ frame: { pair_max_span_ms: 100 } });
    const s = await setupAdapter({ config, elements: captureFixtureElements() });
    s.page.onScreenshot = () => {
      s.clock.advance(150);
    };
    const raw = await s.adapter.capture(captureRequest(s.session!, 1), s.ctx);
    expect(raw.pair).toEqual({ kind: 'unverified', reason: 'span_exceeded' });
    expect(raw.pair.kind).not.toBe('atomic');
    expect(raw.diagnostics?.attempts).toBe(2);
    expect(raw.diagnostics?.pair_retries).toBe(1);
    await s.adapter.dispose();
  });

  it('supports image-only capture (structure=null, pair unverified unsupported) with a coordinate model', async () => {
    const s = await setupAdapter({ elements: captureFixtureElements() });
    const raw = await s.adapter.capture(
      {
        session_id: s.session!.session_id,
        epoch: 'ep-1',
        seq: 7,
        need: { image: true, structure: false, pair: false },
        quiet_ms: 0,
      },
      s.ctx,
    );
    expect(raw.seq).toBe(7);
    expect(raw.image).not.toBeNull();
    expect(raw.image!.capture_seq).toBe(7);
    expect(raw.structure).toBeNull();
    expect(raw.pair).toEqual({ kind: 'unverified', reason: 'unsupported' });
    expect(raw.captured_at_mono_ms).toBe(raw.image!.captured_at_mono_ms);
    expect(raw.coordinate_model.capture_space.width).toBe(40);
    expect(raw.coordinate_model.action_spaces.map((space) => space.name)).toEqual([
      'pw.mouse',
      'pw.keyboard',
    ]);
    expect(raw.diagnostics).toEqual({ adapter_ms: 0, attempts: 1, pair_retries: 0 });
    await s.adapter.dispose();
  });

  it('throws ADAPTER_UNAVAILABLE when the page is closed and reports capture errors safely', async () => {
    const s = await setupAdapter({ elements: captureFixtureElements() });
    s.page.onScreenshot = () => {
      throw new Error('Target page, context or browser has been closed');
    };
    await expect(s.adapter.capture(captureRequest(s.session!, 1), s.ctx)).rejects.toMatchObject({
      safe: { code: 'ADAPTER_UNAVAILABLE', details: { reason: 'screenshot_failed' } },
    });
    await s.adapter.dispose();
  });
});

function targetForNode(node: RawStructure['nodes'][number], raw: RawCapture): any {
  return {
    kind: 'element',
    node_id: node.node_id,
    locator: node.locator,
    frame_path: [...node.frame_path],
    bounds_capture: { ...node.bounds },
    local_bounds: node.bounds_local ? { ...node.bounds_local } : undefined,
    coordinate_model_id: raw.coordinate_model.model_id,
    geometry_digest: raw.coordinate_model.geometry_digest,
  };
}

describe('playwright adapter act: live validation, dispatch and policy (fake Playwright)', () => {
  it('clicks a live-validated element at its live center and returns applied', async () => {
    const s = await setupWithCapture();
    const node = s.raw.structure!.nodes.find((item) => item.test_id === 'go')!;
    s.page.main.setLocator('test_id:go', {
      count: 1,
      visible: true,
      box: { x: 2, y: 2, width: 8, height: 4 },
      tag: 'button',
    });
    const cmd = makeCommand(s.session!, s.raw, 'click', targetForNode(node, s.raw), {
      button: 'left',
      count: 1,
    });
    const outcome = await s.adapter.act(cmd, makeCtx(s.clock, { epoch: 'ep-1' }));
    expect(outcome).toEqual({ outcome: 'applied', detail: { button: 'left', count: 1 } });
    expect(s.page.mouseActions).toEqual([{ kind: 'click', x: 6, y: 4, button: 'left', clickCount: 1 }]);
    await s.adapter.dispose();
  });

  it('humanizes element click points within live bounds and mouse swipe into a curved path', async () => {
    const s = await setupWithCapture({ config: makeConfig({ humanize: true }) });
    const node = s.raw.structure!.nodes.find((item) => item.test_id === 'go')!;
    s.page.main.setLocator('test_id:go', {
      count: 1,
      visible: true,
      box: { x: 2, y: 2, width: 8, height: 4 },
      tag: 'button',
    });
    const click = await s.adapter.act(
      makeCommand(s.session!, s.raw, 'click', targetForNode(node, s.raw), {
        button: 'left',
        count: 1,
      }),
      makeCtx(s.clock, { epoch: 'ep-1' }),
    );
    expect(click).toEqual({ outcome: 'applied', detail: { button: 'left', count: 1 } });
    const clickAction = s.page.mouseActions[0] as { x: number; y: number };
    // 落点在元素实时范围内（留边距），不是固定中心 6,4。
    expect(clickAction.x).toBeGreaterThan(2);
    expect(clickAction.x).toBeLessThan(10);
    expect(clickAction.y).toBeGreaterThan(2);
    expect(clickAction.y).toBeLessThan(6);
    expect(clickAction.x === 6 && clickAction.y === 4).toBe(false);

    s.page.mouseActions.length = 0;
    const swipe = await s.adapter.act(
      makeCommand(
        s.session!,
        s.raw,
        'swipe',
        { kind: 'none', frame_path: ['main'] },
        { from: { x: 4, y: 4 }, to: { x: 24, y: 12 }, duration_ms: 64 },
      ),
      makeCtx(s.clock, { epoch: 'ep-1' }),
    );
    expect(swipe).toMatchObject({ outcome: 'applied', detail: { duration_ms: 64, steps: 4 } });
    const moves = s.page.mouseActions.filter((action) => action.kind === 'move') as Array<{
      x: number;
      y: number;
    }>;
    // 起点 + 中间曲线点；中间点需偏离直线路径。
    expect(moves.length).toBeGreaterThanOrEqual(5);
    const start = moves[0]!;
    const end = moves[moves.length - 1]!;
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const distance = Math.hypot(dx, dy);
    const maxDeviation = Math.max(
      ...moves
        .slice(1, -1)
        .map((move) => Math.abs((move.x - start.x) * dy - (move.y - start.y) * dx) / distance),
    );
    expect(maxDeviation).toBeGreaterThan(0.2);
    await s.adapter.dispose();
  });

  it('rejects stale bounds, ambiguous/missing/not-visible matches and geometry changes before any input', async () => {
    const s = await setupWithCapture();
    const node = s.raw.structure!.nodes.find((item) => item.test_id === 'go')!;
    const act = async () =>
      await s.adapter.act(
        makeCommand(s.session!, s.raw, 'click', targetForNode(node, s.raw), { button: 'left', count: 1 }),
        makeCtx(s.clock, { epoch: 'ep-1' }),
      );

    s.page.main.setLocator('test_id:go', {
      count: 1,
      visible: true,
      box: { x: 9, y: 2, width: 8, height: 4 },
      tag: 'button',
    });
    const stale = await act();
    expect(stale).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'STALE_REF', details: { reason: 'bounds_changed' } },
    });

    s.page.main.setLocator('test_id:go', {
      count: 2,
      visible: true,
      box: { x: 2, y: 2, width: 8, height: 4 },
      tag: 'button',
    });
    expect(await act()).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'ELEMENT_NOT_FOUND', details: { reason: 'ambiguous_match', match_count: 2 } },
    });

    s.page.main.setLocator('test_id:go', { count: 0, visible: true, box: null });
    expect(await act()).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'ELEMENT_NOT_FOUND', details: { reason: 'not_found' } },
    });

    s.page.main.setLocator('test_id:go', {
      count: 1,
      visible: false,
      box: { x: 2, y: 2, width: 8, height: 4 },
      tag: 'button',
    });
    expect(await act()).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'ELEMENT_NOT_FOUND', details: { reason: 'not_visible' } },
    });
    expect(s.page.mouseActions).toHaveLength(0);

    s.page.main.setLocator('test_id:go', {
      count: 1,
      visible: true,
      box: { x: 2, y: 2, width: 8, height: 4 },
      tag: 'button',
    });
    // Scroll changes geometry: the old digest must stop the action before dispatch.
    s.page.main.payload.scroll = { x: 1, y: 0 };
    expect(await act()).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'STALE_REF', details: { reason: 'geometry_changed' } },
    });
    expect(s.page.mouseActions).toHaveLength(0);
    await s.adapter.dispose();
  });

  it('returns not_applied CANCELLED when the operation signal is already aborted', async () => {
    const s = await setupWithCapture();
    const node = s.raw.structure!.nodes.find((item) => item.test_id === 'go')!;
    s.page.main.setLocator('test_id:go', {
      count: 1,
      visible: true,
      box: { x: 2, y: 2, width: 8, height: 4 },
      tag: 'button',
    });
    const outcome = await s.adapter.act(
      makeCommand(s.session!, s.raw, 'click', targetForNode(node, s.raw), { button: 'left', count: 1 }),
      makeCtx(s.clock, { aborted: true, epoch: 'ep-1' }),
    );
    expect(outcome).toMatchObject({ outcome: 'not_applied', error: { code: 'CANCELLED' } });
    expect(s.page.mouseActions).toHaveLength(0);
    await s.adapter.dispose();
  });

  it('clicks a capture-space point through the mouse action-space transform', async () => {
    const s = await setupWithCapture();
    const cmd = makeCommand(
      s.session!,
      s.raw,
      'click',
      { kind: 'point', locator: { type: 'point', x: 20, y: 10, space: 'capture_px' } },
      { button: 'right', count: 2 },
    );
    const outcome = await s.adapter.act(cmd, makeCtx(s.clock, { epoch: 'ep-1' }));
    expect(outcome).toEqual({ outcome: 'applied', detail: { button: 'right', count: 2 } });
    expect(s.page.mouseActions).toEqual([{ kind: 'click', x: 10, y: 5, button: 'right', clickCount: 2 }]);

    const outOfBounds = makeCommand(
      s.session!,
      s.raw,
      'click',
      { kind: 'point', locator: { type: 'point', x: 40, y: 10, space: 'capture_px' } },
      { button: 'left', count: 1 },
    );
    expect(await s.adapter.act(outOfBounds, makeCtx(s.clock, { epoch: 'ep-1' }))).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'COORDINATE_UNAVAILABLE', details: { reason: 'point_out_of_bounds' } },
    });
    expect(s.page.mouseActions).toHaveLength(1);
    await s.adapter.dispose();
  });

  it('swipes with mouse move/down/stepped moves/up and respects duration-derived steps', async () => {
    const s = await setupWithCapture();
    const cmd = makeCommand(
      s.session!,
      s.raw,
      'swipe',
      { kind: 'none', frame_path: ['main'] },
      { from: { x: 4, y: 4 }, to: { x: 24, y: 12 }, duration_ms: 64 },
    );
    const outcome = await s.adapter.act(cmd, makeCtx(s.clock, { epoch: 'ep-1' }));
    expect(outcome).toMatchObject({ outcome: 'applied', detail: { duration_ms: 64, steps: 4 } });
    expect(s.page.mouseActions.map((action) => action.kind)).toEqual([
      'move',
      'down',
      'move',
      'move',
      'move',
      'move',
      'up',
    ]);
    expect(s.page.mouseActions[0]).toMatchObject({ x: 2, y: 2 });
    expect(s.page.mouseActions[s.page.mouseActions.length - 2]).toMatchObject({ x: 12, y: 6 });
    expect(s.page.waitCalls).toEqual([16, 16, 16]);

    const bad = makeCommand(
      s.session!,
      s.raw,
      'swipe',
      { kind: 'none', frame_path: ['main'] },
      { from: { x: -1, y: 4 }, to: { x: 24, y: 12 }, duration_ms: 64 },
    );
    expect(await s.adapter.act(bad, makeCtx(s.clock, { epoch: 'ep-1' }))).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'COORDINATE_UNAVAILABLE', details: { reason: 'point_out_of_bounds' } },
    });
    await s.adapter.dispose();
  });

  it('maps key names to Playwright presses and declines unsupported keys/actions', async () => {
    const s = await setupWithCapture();
    const keyCmd = (key: string, action: ActionName = 'key') =>
      makeCommand(s.session!, s.raw, action, { kind: 'none', frame_path: ['main'] }, { key });
    expect(await s.adapter.act(keyCmd('enter'), makeCtx(s.clock, { epoch: 'ep-1' }))).toEqual({
      outcome: 'applied',
      detail: { key: 'enter' },
    });
    expect(s.page.keyboardActions).toEqual([{ kind: 'press', key: 'Enter' }]);
    expect(await s.adapter.act(keyCmd('volume_up'), makeCtx(s.clock, { epoch: 'ep-1' }))).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'CAPABILITY_UNSUPPORTED', details: { reason: 'key_not_supported' } },
    });
    expect(await s.adapter.act(keyCmd('home', 'home'), makeCtx(s.clock, { epoch: 'ep-1' }))).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'CAPABILITY_UNSUPPORTED', details: { reason: 'action_not_supported' } },
    });
    expect(await s.adapter.act(keyCmd('back', 'back'), makeCtx(s.clock, { epoch: 'ep-1' }))).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'CAPABILITY_UNSUPPORTED', details: { reason: 'action_not_supported' } },
    });
    expect(s.page.keyboardActions).toHaveLength(1);
    await s.adapter.dispose();
  });

  it('inputs Unicode via focus + insertText, supports focus-only input, and replaces text via fill', async () => {
    const s = await setupWithCapture();
    const node = s.raw.structure!.nodes.find((item) => item.test_id === 'name')!;
    s.page.main.setLocator('test_id:name', {
      count: 1,
      visible: true,
      box: { x: 2, y: 1, width: 10, height: 2 },
      tag: 'input',
      type: 'text',
    });
    const inputTarget = targetForNode(node, s.raw);
    const inputOutcome = await s.adapter.act(
      makeCommand(s.session!, s.raw, 'input', inputTarget, { text: '你好 world' }),
      makeCtx(s.clock, { epoch: 'ep-1' }),
    );
    expect(inputOutcome).toEqual({ outcome: 'applied', detail: { text_length: 8 } });
    expect(JSON.stringify(inputOutcome)).not.toContain('你好');
    expect(s.page.actions).toEqual([{ kind: 'focus', key: 'test_id:name' }]);
    expect(s.page.keyboardActions).toEqual([{ kind: 'insertText', text: '你好 world' }]);

    const focusOutcome = await s.adapter.act(
      makeCommand(s.session!, s.raw, 'input', { kind: 'focus', frame_path: ['main'] }, { text: 'π' }),
      makeCtx(s.clock, { epoch: 'ep-1' }),
    );
    expect(focusOutcome).toEqual({ outcome: 'applied', detail: { text_length: 1 } });
    expect(s.page.keyboardActions[1]).toEqual({ kind: 'insertText', text: 'π' });

    const fillOutcome = await s.adapter.act(
      makeCommand(s.session!, s.raw, 'set_text', inputTarget, { text: '' }),
      makeCtx(s.clock, { epoch: 'ep-1' }),
    );
    expect(fillOutcome).toEqual({ outcome: 'applied', detail: { text_length: 0 } });
    expect(s.page.actions).toEqual([
      { kind: 'focus', key: 'test_id:name' },
      { kind: 'fill', key: 'test_id:name', text: '' },
    ]);
    expect(s.page.mouseActions).toHaveLength(0);
    await s.adapter.dispose();
  });

  it('rejects input/set_text on a non-inputable live element before injecting anything', async () => {
    const s = await setupWithCapture();
    const node = s.raw.structure!.nodes.find((item) => item.test_id === 'go')!;
    s.page.main.setLocator('test_id:go', {
      count: 1,
      visible: true,
      box: { x: 2, y: 2, width: 8, height: 4 },
      tag: 'div',
    });
    const target = targetForNode(node, s.raw);
    for (const action of ['input', 'set_text'] as const) {
      const outcome = await s.adapter.act(
        makeCommand(s.session!, s.raw, action, target, { text: 'x' }),
        makeCtx(s.clock, { epoch: 'ep-1' }),
      );
      expect(outcome).toMatchObject({
        outcome: 'not_applied',
        error: { code: 'INPUT_UNSUPPORTED', details: { reason: 'not_inputable' } },
      });
    }
    expect(s.page.actions).toHaveLength(0);
    expect(s.page.keyboardActions).toHaveLength(0);
    await s.adapter.dispose();
  });

  it('resolves role+name and id snapshot locators through live Playwright locators', async () => {
    const elements = [
      element({ idx: 0, parentIdx: -1, tag: 'body', rect: { x: 0, y: 0, w: 20, h: 10 } }),
      element({
        idx: 1,
        parentIdx: 0,
        tag: 'button',
        nthOfType: 1,
        xpathIndex: 1,
        rect: { x: 2, y: 2, w: 8, h: 4 },
        contentText: 'Continue',
        leafText: 'Continue',
      }),
      element({
        idx: 2,
        parentIdx: 0,
        tag: 'input',
        id: 'email',
        nameAttr: 'email',
        typeAttr: 'email',
        placeholder: 'Email',
        nthOfType: 1,
        xpathIndex: 1,
        rect: { x: 2, y: 7, w: 10, h: 2 },
      }),
    ];
    const s = await setupWithCapture({ elements });
    const button = s.raw.structure!.nodes.find((node) => node.name === 'Continue')!;
    const input = s.raw.structure!.nodes.find((node) => node.dom_id === 'email')!;
    expect(button.locator).toEqual({ type: 'role', value: 'button', name: 'Continue' });
    expect(input.locator).toEqual({ type: 'id', value: 'email' });
    s.page.main.setLocator('role:button:Continue', {
      count: 1,
      visible: true,
      box: { x: 2, y: 2, width: 8, height: 4 },
      tag: 'button',
    });
    s.page.main.setLocator('locator:[id="email"]', {
      count: 1,
      visible: true,
      box: { x: 2, y: 7, width: 10, height: 2 },
      tag: 'input',
      type: 'email',
    });
    const buttonOutcome = await s.adapter.act(
      makeCommand(s.session!, s.raw, 'click', targetForNode(button, s.raw), { button: 'left', count: 1 }),
      makeCtx(s.clock, { epoch: 'ep-1' }),
    );
    expect(buttonOutcome).toMatchObject({ outcome: 'applied' });
    const inputOutcome = await s.adapter.act(
      makeCommand(s.session!, s.raw, 'click', targetForNode(input, s.raw), { button: 'left', count: 1 }),
      makeCtx(s.clock, { epoch: 'ep-1' }),
    );
    expect(inputOutcome).toMatchObject({ outcome: 'applied' });
    expect(s.page.mouseActions).toEqual([
      { kind: 'click', x: 6, y: 4, button: 'left', clickCount: 1 },
      { kind: 'click', x: 7, y: 8, button: 'left', clickCount: 1 },
    ]);
    await s.adapter.dispose();
  });

  it('navigates to an allowed URL with waitUntil=commit and returns only safe origin/path detail', async () => {
    const s = await setupWithCapture();
    const cmd = makeCommand(
      s.session!,
      s.raw,
      'navigate',
      { kind: 'none', frame_path: ['main'] },
      { url: `${ALLOWED_ORIGIN}/next?secret=1#frag` },
    );
    const outcome = await s.adapter.act(cmd, makeCtx(s.clock, { epoch: 'ep-1' }));
    expect(outcome).toEqual({ outcome: 'applied', detail: { origin: ALLOWED_ORIGIN, path: '/next' } });
    expect(JSON.stringify(outcome)).not.toContain('secret');
    expect(s.page.gotoOptions).toHaveLength(1);
    expect(s.page.gotoOptions[0]).toMatchObject({
      url: `${ALLOWED_ORIGIN}/next?secret=1#frag`,
      waitUntil: 'commit',
    });
    expect(s.page.url()).toBe(`${ALLOWED_ORIGIN}/next?secret=1#frag`);
    await s.adapter.dispose();
  });

  it('returns not_applied navigation_blocked when a redirect document is aborted by the route guard', async () => {
    const s = await setupWithCapture();
    s.page.onGoto = async (page) => {
      await page.fireRequest('https://evil.test/redirect?token=rawsecret', 'document');
      throw Object.assign(new Error('net::ERR_BLOCKED_BY_CLIENT'), { name: 'Error' });
    };
    const before = s.page.url();
    const outcome = await s.adapter.act(
      makeCommand(
        s.session!,
        s.raw,
        'navigate',
        { kind: 'none', frame_path: ['main'] },
        { url: `${ALLOWED_ORIGIN}/next` },
      ),
      makeCtx(s.clock, { epoch: 'ep-1' }),
    );
    expect(outcome).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'PERMISSION_DENIED', details: { reason: 'navigation_blocked' } },
    });
    expect(s.page.url()).toBe(before);
    expect(s.page.routeResults).toEqual([
      expect.objectContaining({ action: 'abort', reason: 'blockedbyclient', resourceType: 'document' }),
    ]);
    const log = s.host.logs.find((entry) => entry.event === 'adapter.playwright.navigation_blocked');
    expect(log).toBeDefined();
    expect(JSON.stringify(log)).not.toContain('rawsecret');
    expect(JSON.stringify(outcome)).not.toContain('evil.test');
    await s.adapter.dispose();
  });

  it('rejects disallowed navigate targets before goto (scheme, origin, credentials)', async () => {
    const s = await setupWithCapture();
    const navigate = (url: string) =>
      s.adapter.act(
        makeCommand(s.session!, s.raw, 'navigate', { kind: 'none', frame_path: ['main'] }, { url }),
        makeCtx(s.clock, { epoch: 'ep-1' }),
      );
    expect(await navigate('javascript:alert(1)')).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'PERMISSION_DENIED', details: { reason: 'scheme_not_allowed' } },
    });
    expect(await navigate('file:///etc/passwd')).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'PERMISSION_DENIED', details: { reason: 'scheme_not_allowed' } },
    });
    expect(await navigate('https://evil.test/x')).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'PERMISSION_DENIED', details: { reason: 'origin_not_allowed' } },
    });
    expect(await navigate('http://user:pw@127.0.0.1:3000/x')).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'PERMISSION_DENIED', details: { reason: 'url_credentials_not_allowed' } },
    });
    expect(s.page.gotoOptions).toHaveLength(0);
    await s.adapter.dispose();
  });

  it('returns not_applied SESSION_NOT_FOUND after closeSession', async () => {
    const s = await setupWithCapture();
    const node = s.raw.structure!.nodes.find((item) => item.test_id === 'go')!;
    s.page.main.setLocator('test_id:go', {
      count: 1,
      visible: true,
      box: { x: 2, y: 2, width: 8, height: 4 },
      tag: 'button',
    });
    const cmd = makeCommand(s.session!, s.raw, 'click', targetForNode(node, s.raw), {
      button: 'left',
      count: 1,
    });
    await s.adapter.closeSession(s.session!, 'idle_timeout', makeCtx(s.clock));
    const outcome = await s.adapter.act(cmd, makeCtx(s.clock, { epoch: 'ep-1' }));
    expect(outcome).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'SESSION_NOT_FOUND', details: { reason: 'session_not_found' } },
    });
    expect(s.page.mouseActions).toHaveLength(0);
    await s.adapter.dispose();
  });
});

describe('playwright adapter metrics and health (fake Playwright)', () => {
  it('maps CDP Performance metrics to page.*, includes frame count, and reuses the enabled Performance domain', async () => {
    const s = await setupWithCapture();
    const ctx = makeCtx(s.clock, { epoch: 'ep-1' });
    const req = {
      session_id: s.session!.session_id,
      epoch: 'ep-1',
      scope: 'target' as const,
      window_ms: 1000,
    };
    const batch = await s.adapter.metrics(req, ctx);
    const byName = new Map(batch.items.map((item) => [item.name, item]));
    expect(byName.get('page.frame_count')).toEqual({
      name: 'page.frame_count',
      value: 1,
      unit: 'count',
      source: 'playwright',
    });
    expect(byName.get('page.task_duration_ms')).toEqual({
      name: 'page.task_duration_ms',
      value: 250,
      unit: 'ms',
      source: 'cdp',
    });
    expect(byName.get('page.script_duration_ms')).toMatchObject({ value: 100, unit: 'ms', source: 'cdp' });
    expect(byName.get('page.layout_count')).toMatchObject({ value: 7, unit: 'count', source: 'cdp' });
    expect(byName.get('page.recalc_style_count')).toMatchObject({ value: 9, unit: 'count', source: 'cdp' });
    expect(byName.get('page.js_heap_used_bytes')).toMatchObject({
      value: 1_048_576,
      unit: 'bytes',
      source: 'cdp',
    });
    expect(byName.get('page.dom_nodes')).toMatchObject({ value: 42, unit: 'count', source: 'cdp' });
    expect(byName.get('page.documents')).toMatchObject({ value: 1, unit: 'count', source: 'cdp' });
    expect(byName.get('page.js_event_listeners')).toMatchObject({ value: 5, unit: 'count', source: 'cdp' });
    expect(batch.unavailable).toBeUndefined();
    const cdp = s.world.cdpSessions[0]!;
    expect(cdp.sent.map((call) => call.method)).toEqual(['Performance.enable', 'Performance.getMetrics']);
    await s.adapter.metrics({ ...req, scope: 'app' }, ctx);
    expect(cdp.sent.map((call) => call.method)).toEqual([
      'Performance.enable',
      'Performance.getMetrics',
      'Performance.getMetrics',
    ]);
    expect(s.page.mouseActions).toHaveLength(0);
    await s.adapter.dispose();
  });

  it('degrades and lists unavailable metrics when Performance.getMetrics fails, without throwing', async () => {
    const s = await setupAdapter({ world: { cdpAvailable: true } });
    s.world.cdpSend = async (method: string) => {
      if (method === 'Performance.enable')
        throw Object.assign(new Error('no Performance domain'), { name: 'Error' });
      return {};
    };
    const batch = await s.adapter.metrics(
      { session_id: s.session!.session_id, epoch: 'ep-1', scope: 'target', window_ms: 1000 },
      makeCtx(s.clock),
    );
    expect(batch.items).toEqual([
      { name: 'page.frame_count', value: 1, unit: 'count', source: 'playwright' },
    ]);
    expect(batch.unavailable).toEqual(
      expect.arrayContaining(['page.task_duration_ms', 'page.js_heap_used_bytes']),
    );
    expect(batch.unavailable).toHaveLength(11);
    const caps = await s.adapter.getCapabilities(s.session!, makeCtx(s.clock));
    expect(caps).not.toContain('metrics');
    expect(caps).not.toContain('perf_metrics');
    const health = await s.adapter.health(s.session!, makeCtx(s.clock));
    expect(health.degraded_capabilities).toEqual(expect.arrayContaining(['metrics', 'perf_metrics']));
    await s.adapter.dispose();
  });

  it('reports healthy connected state, page-close/disconnect degradation and safe detail', async () => {
    const s = await setupWithCapture();
    const ctx = makeCtx(s.clock);
    const healthy = await s.adapter.health(s.session!, ctx);
    expect(healthy.available).toBe(true);
    expect(healthy.connected).toBe(true);
    expect(healthy.degraded_capabilities).toBeUndefined();
    expect(healthy.consecutive_errors).toBe(0);
    expect(healthy.sampled_at_ms).toBe(s.clock.wall_now_ms());

    s.page.closed = true;
    const pageClosed = await s.adapter.health(s.session!, ctx);
    expect(pageClosed.available).toBe(true);
    expect(pageClosed.connected).toBe(false);
    expect(pageClosed.detail).toBe('page_closed');
    s.page.closed = false;

    s.world.lastBrowser!.connected = false;
    const disconnected = await s.adapter.health(s.session!, ctx);
    expect(disconnected.available).toBe(false);
    expect(disconnected.connected).toBe(false);
    expect(disconnected.detail).toBe('browser_disconnected');
    await expect(s.adapter.capture(captureRequest(s.session!, 2, false), ctx)).rejects.toMatchObject({
      safe: { code: 'ADAPTER_UNAVAILABLE' },
    });
    await expect(
      s.adapter.metrics(
        { session_id: s.session!.session_id, epoch: 'ep-1', scope: 'target', window_ms: 1000 },
        ctx,
      ),
    ).rejects.toMatchObject({ safe: { code: 'ADAPTER_UNAVAILABLE' } });
    await s.adapter.dispose();
    const closed = await s.adapter.health(s.session!, ctx);
    expect(closed.available).toBe(false);
    expect(closed.connected).toBe(false);
    expect(closed.detail).toBe('session_closed');
  });

  it('rejects metrics/health when the operation signal is aborted', async () => {
    const s = await setupWithCapture();
    const aborted = makeCtx(s.clock, { aborted: true });
    await expect(
      s.adapter.metrics(
        { session_id: s.session!.session_id, epoch: 'ep-1', scope: 'target', window_ms: 1000 },
        aborted,
      ),
    ).rejects.toMatchObject({ safe: { code: 'CANCELLED' } });
    await expect(s.adapter.health(s.session!, aborted)).rejects.toMatchObject({
      safe: { code: 'CANCELLED' },
    });
    await s.adapter.dispose();
  });
});

// ---------------------------------------------------------------------------
// Mobile device emulation and real touch dispatch
// ---------------------------------------------------------------------------

const PIXEL7_DESCRIPTOR = {
  userAgent:
    'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  viewport: { width: 412, height: 915 },
  screen: { width: 412, height: 915 },
  deviceScaleFactor: 2.625,
  isMobile: true,
  hasTouch: true,
  defaultBrowserType: 'chromium',
};

function devicePlaywrightConfig(device: string): ResolvedConfig {
  return makeConfig({ targets: { web: { playwright: { device } } } });
}

async function setupTouchWithCapture(
  options: { world?: FakeWorldOptions; descriptor?: Record<string, unknown> } = {},
) {
  return await setupWithCapture({
    config: devicePlaywrightConfig('Pixel 7'),
    world: { ...(options.world ?? {}), devices: { 'Pixel 7': options.descriptor ?? PIXEL7_DESCRIPTOR } },
  });
}

function touchDispatchEvents(s: { world: FakeWorld }): Array<{ type?: string; touchPoints?: unknown }> {
  return s.world.cdpSessions
    .flatMap((cdp) => cdp.sent)
    .filter((entry) => entry.method === 'Input.dispatchTouchEvent')
    .map((entry) => entry.params as { type?: string; touchPoints?: unknown });
}

describe('playwright device emulation and touch input (fake Playwright)', () => {
  it('keeps owned desktop newContext options unchanged and never consults the devices table', async () => {
    const s = await setupAdapter({ open: false });
    expect(s.probe.available).toBe(true);
    expect(s.world.newContextOptions).toEqual([{ serviceWorkers: 'block' }]);
    expect(s.world.deviceLookupCalls).toEqual([]);
    await s.adapter.dispose();
  });

  it('passes the device descriptor to owned newContext while forcing serviceWorkers block', async () => {
    // 描述符里故意带 serviceWorkers: 'allow'，必须被适配器的 'block' 覆盖，保持导航守卫。
    const descriptor = { ...PIXEL7_DESCRIPTOR, serviceWorkers: 'allow' };
    const s = await setupTouchWithCapture({ descriptor });
    expect(s.probe.available).toBe(true);
    expect(s.world.launchCalls).toHaveLength(1);
    expect(s.world.newContextOptions).toHaveLength(1);
    expect(s.world.newContextOptions[0]).toEqual({ ...descriptor, serviceWorkers: 'block' });
    expect(s.world.deviceLookupCalls).toEqual(['Pixel 7']);

    const targets = await s.adapter.listTargets(makeCtx(s.clock, { epoch: 'ep-1' }));
    expect(targets).toHaveLength(1);
    expect(targets[0]!.metadata).toEqual({
      browser: 'chromium',
      url_origin: ALLOWED_ORIGIN,
      device: 'Pixel 7',
      has_touch: true,
    });
    // 设备仿真不改变 target_id 的生成/稳定逻辑。
    expect(targets[0]!.target_id).toBe(s.target!.target_id);
    const targetsAgain = await s.adapter.listTargets(makeCtx(s.clock, { epoch: 'ep-1' }));
    expect(targetsAgain[0]!.target_id).toBe(s.target!.target_id);

    const ready = s.host.logs.find((entry) => entry.event === 'adapter.playwright.ready');
    expect(ready?.fields).toMatchObject({ mode: 'launch', browser: 'chromium', device: 'Pixel 7' });
    const opened = s.host.logs.find((entry) => entry.event === 'adapter.playwright.session_opened');
    expect(opened?.fields).toMatchObject({ device: 'Pixel 7', has_touch: true });
    await s.adapter.dispose();
  });

  it('reports probe unavailable with device_unavailable for missing/non-object descriptors without launching', async () => {
    const config = devicePlaywrightConfig('No Such Device');
    const cases: Array<{ label: string; world: FakeWorldOptions }> = [
      { label: 'missing name', world: { devices: {} } },
      { label: 'string descriptor', world: { devices: { 'No Such Device': 'Pixel 7' } } },
      { label: 'null descriptor', world: { devices: { 'No Such Device': null } } },
      { label: 'array descriptor', world: { devices: { 'No Such Device': [] } } },
      { label: 'loader without devices', world: { omitDevices: true } },
      { label: 'inherited property name', world: { devices: {} } },
    ];
    for (const item of cases) {
      const device = item.label === 'inherited property name' ? 'constructor' : 'No Such Device';
      const s = await setupAdapter({
        config: devicePlaywrightConfig(device),
        world: item.world,
        open: false,
      });
      expect(s.probe.available, item.label).toBe(false);
      expect(s.probe.unavailable_reason, item.label).toMatchObject({
        code: 'ADAPTER_UNAVAILABLE',
        details: { reason: 'device_unavailable', device },
      });
      expect(s.probe.capabilities, item.label).toEqual([]);
      expect(s.world.launchCalls, item.label).toHaveLength(0);
      expect(s.world.lastBrowser, item.label).toBeNull();
      const warn = s.host.logs.find((entry) => entry.event === 'adapter.playwright.unavailable');
      expect(warn?.fields, item.label).toMatchObject({ reason: 'device_unavailable', device });
      // 后续调用保留同一不可用原因，而不是退化成泛化的 playwright_unavailable。
      await expect(s.adapter.listTargets(makeCtx(s.clock)), item.label).rejects.toMatchObject({
        safe: { code: 'ADAPTER_UNAVAILABLE', details: { reason: 'device_unavailable', device } },
      });
      await s.adapter.dispose();
    }
    // 配置层不会接受未知设备名之外的危险值；'__proto__' 是合法字符集，但绝不能命中原型属性。
    const proto = await setupAdapter({
      config: devicePlaywrightConfig('__proto__'),
      world: { devices: {} },
      open: false,
    });
    expect(proto.probe.available).toBe(false);
    expect(proto.probe.unavailable_reason?.details).toMatchObject({ reason: 'device_unavailable' });
    await proto.adapter.dispose();
  });

  it('uses mouse semantics when the chosen device descriptor hasTouch is false and omits has_touch metadata', async () => {
    const desktopDevice = { ...PIXEL7_DESCRIPTOR, isMobile: false, hasTouch: false };
    const s = await setupWithCapture({
      config: devicePlaywrightConfig('Desktop Chrome'),
      world: { devices: { 'Desktop Chrome': desktopDevice } },
    });
    expect(s.world.newContextOptions[0]).toEqual({ ...desktopDevice, serviceWorkers: 'block' });
    const targets = await s.adapter.listTargets(makeCtx(s.clock, { epoch: 'ep-1' }));
    expect(targets[0]!.metadata).toEqual({
      browser: 'chromium',
      url_origin: ALLOWED_ORIGIN,
      device: 'Desktop Chrome',
    });
    const node = s.raw.structure!.nodes.find((item) => item.test_id === 'go')!;
    s.page.main.setLocator('test_id:go', {
      count: 1,
      visible: true,
      box: { x: 2, y: 2, width: 8, height: 4 },
      tag: 'button',
    });
    const click = await s.adapter.act(
      makeCommand(s.session!, s.raw, 'click', targetForNode(node, s.raw), { button: 'left', count: 1 }),
      makeCtx(s.clock, { epoch: 'ep-1' }),
    );
    expect(click).toEqual({ outcome: 'applied', detail: { button: 'left', count: 1 } });
    expect(s.page.mouseActions).toEqual([{ kind: 'click', x: 6, y: 4, button: 'left', clickCount: 1 }]);
    expect(s.page.touchActions).toHaveLength(0);
    const swipe = await s.adapter.act(
      makeCommand(
        s.session!,
        s.raw,
        'swipe',
        { kind: 'none', frame_path: ['main'] },
        { from: { x: 4, y: 4 }, to: { x: 24, y: 12 }, duration_ms: 64 },
      ),
      makeCtx(s.clock, { epoch: 'ep-1' }),
    );
    expect(swipe).toMatchObject({ outcome: 'applied', detail: { duration_ms: 64, steps: 4 } });
    expect(s.page.mouseActions.map((action) => action.kind)).toEqual([
      'click',
      'move',
      'down',
      'move',
      'move',
      'move',
      'move',
      'up',
    ]);
    expect(touchDispatchEvents(s as any)).toHaveLength(0);
    await s.adapter.dispose();
  });

  it('taps elements and points with touchscreen.tap at live-validated viewport CSS coordinates', async () => {
    const s = await setupTouchWithCapture();
    const node = s.raw.structure!.nodes.find((item) => item.test_id === 'go')!;
    s.page.main.setLocator('test_id:go', {
      count: 1,
      visible: true,
      box: { x: 2, y: 2, width: 8, height: 4 },
      tag: 'button',
    });
    const elementOutcome = await s.adapter.act(
      makeCommand(s.session!, s.raw, 'click', targetForNode(node, s.raw), { button: 'left', count: 1 }),
      makeCtx(s.clock, { epoch: 'ep-1' }),
    );
    expect(elementOutcome).toEqual({ outcome: 'applied', detail: { button: 'left', count: 1 } });
    expect(s.page.touchActions).toEqual([{ kind: 'tap', x: 6, y: 4 }]);
    expect(s.page.mouseActions).toHaveLength(0);

    const pointOutcome = await s.adapter.act(
      makeCommand(
        s.session!,
        s.raw,
        'click',
        { kind: 'point', locator: { type: 'point', x: 20, y: 10, space: 'capture_px' } },
        { button: 'left', count: 1 },
      ),
      makeCtx(s.clock, { epoch: 'ep-1' }),
    );
    expect(pointOutcome).toEqual({ outcome: 'applied', detail: { button: 'left', count: 1 } });
    // capture_px (20,10) @ DPR 2 -> CSS (10,5)，与桌面动作空间换算一致。
    expect(s.page.touchActions[1]).toEqual({ kind: 'tap', x: 10, y: 5 });
    expect(s.page.mouseActions).toHaveLength(0);

    // 触摸点击仍经过 live 元素几何复核：旧边界被拒绝且不产生任何 tap。
    s.page.main.setLocator('test_id:go', {
      count: 1,
      visible: true,
      box: { x: 10, y: 2, width: 8, height: 4 },
      tag: 'button',
    });
    const stale = await s.adapter.act(
      makeCommand(s.session!, s.raw, 'click', targetForNode(node, s.raw), { button: 'left', count: 1 }),
      makeCtx(s.clock, { epoch: 'ep-1' }),
    );
    expect(stale).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'STALE_REF', details: { reason: 'bounds_changed' } },
    });
    expect(s.page.touchActions).toHaveLength(2);
    await s.adapter.dispose();
  });

  it('keeps mouse behavior for right/middle clicks and double clicks on touch contexts (never a fake single tap)', async () => {
    const s = await setupTouchWithCapture();
    const node = s.raw.structure!.nodes.find((item) => item.test_id === 'go')!;
    s.page.main.setLocator('test_id:go', {
      count: 1,
      visible: true,
      box: { x: 2, y: 2, width: 8, height: 4 },
      tag: 'button',
    });
    const cases = [
      { button: 'right', count: 1 },
      { button: 'middle', count: 1 },
      { button: 'left', count: 2 },
    ];
    for (const item of cases) {
      const outcome = await s.adapter.act(
        makeCommand(s.session!, s.raw, 'click', targetForNode(node, s.raw), item),
        makeCtx(s.clock, { epoch: 'ep-1' }),
      );
      expect(outcome).toEqual({ outcome: 'applied', detail: item });
    }
    expect(s.page.mouseActions).toEqual([
      { kind: 'click', x: 6, y: 4, button: 'right', clickCount: 1 },
      { kind: 'click', x: 6, y: 4, button: 'middle', clickCount: 1 },
      { kind: 'click', x: 6, y: 4, button: 'left', clickCount: 2 },
    ]);
    expect(s.page.touchActions).toHaveLength(0);
    await s.adapter.dispose();
  });

  it('fails closed (not_applied) if a touch context has no touchscreen.tap implementation', async () => {
    const s = await setupTouchWithCapture();
    const node = s.raw.structure!.nodes.find((item) => item.test_id === 'go')!;
    s.page.main.setLocator('test_id:go', {
      count: 1,
      visible: true,
      box: { x: 2, y: 2, width: 8, height: 4 },
      tag: 'button',
    });
    (s.page as any).touchscreen = undefined;
    const outcome = await s.adapter.act(
      makeCommand(s.session!, s.raw, 'click', targetForNode(node, s.raw), { button: 'left', count: 1 }),
      makeCtx(s.clock, { epoch: 'ep-1' }),
    );
    expect(outcome).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'CAPABILITY_UNSUPPORTED', details: { reason: 'touchscreen_unavailable' } },
    });
    expect(s.page.mouseActions).toHaveLength(0);
    expect(s.page.touchActions).toHaveLength(0);
    await s.adapter.dispose();
  });

  it('reports uncertain when touchscreen.tap throws after dispatch begins', async () => {
    const s = await setupTouchWithCapture();
    const node = s.raw.structure!.nodes.find((item) => item.test_id === 'go')!;
    s.page.main.setLocator('test_id:go', {
      count: 1,
      visible: true,
      box: { x: 2, y: 2, width: 8, height: 4 },
      tag: 'button',
    });
    s.page.touchscreen.tap = async () => {
      throw new Error('tap failed after pointerdown');
    };
    const outcome = await s.adapter.act(
      makeCommand(s.session!, s.raw, 'click', targetForNode(node, s.raw), { button: 'left', count: 1 }),
      makeCtx(s.clock, { epoch: 'ep-1' }),
    );
    expect(outcome).toMatchObject({
      outcome: 'unknown',
      error: { code: 'ACTION_UNCERTAIN', details: { reason: 'dispatch_exception' } },
    });
    expect(JSON.stringify(outcome)).not.toContain('tap failed after pointerdown');
    expect(s.page.mouseActions).toHaveLength(0);
    await s.adapter.dispose();
  });

  it('swipes on touch contexts through CDP Input.dispatchTouchEvent at viewport CSS coordinates', async () => {
    const s = await setupTouchWithCapture();
    const ctx = makeCtx(s.clock, { epoch: 'ep-1' });
    expect(await s.adapter.getCapabilities(s.session!, ctx)).toContain('gesture');
    const outcome = await s.adapter.act(
      makeCommand(
        s.session!,
        s.raw,
        'swipe',
        { kind: 'none', frame_path: ['main'] },
        { from: { x: 4, y: 4 }, to: { x: 24, y: 12 }, duration_ms: 64 },
      ),
      ctx,
    );
    expect(outcome).toEqual({ outcome: 'applied', detail: { duration_ms: 64, steps: 4 } });
    // capture (4,4)->(24,12) @ DPR 2 即 CSS (2,2)->(12,6)，4 步线性插值，最后一步精确落在终点。
    expect(touchDispatchEvents(s as any)).toEqual([
      { type: 'touchStart', touchPoints: [{ x: 2, y: 2, id: 1 }] },
      { type: 'touchMove', touchPoints: [{ x: 4.5, y: 3, id: 1 }] },
      { type: 'touchMove', touchPoints: [{ x: 7, y: 4, id: 1 }] },
      { type: 'touchMove', touchPoints: [{ x: 9.5, y: 5, id: 1 }] },
      { type: 'touchMove', touchPoints: [{ x: 12, y: 6, id: 1 }] },
      { type: 'touchEnd', touchPoints: [] },
    ]);
    expect(s.page.waitCalls).toEqual([16, 16, 16]);
    expect(s.page.mouseActions).toHaveLength(0);
    expect(s.page.touchActions).toHaveLength(0);
    expect(s.page.keyboardActions).toHaveLength(0);
    await s.adapter.dispose();
  });

  it('fails closed for touch swipe when no CDP session exists and drops gesture from capabilities', async () => {
    const s = await setupTouchWithCapture({ world: { cdpAvailable: false } });
    const ctx = makeCtx(s.clock, { epoch: 'ep-1' });
    const caps = await s.adapter.getCapabilities(s.session!, ctx);
    expect(caps).not.toContain('gesture');
    expect(caps).toContain('input');
    const health = await s.adapter.health(s.session!, ctx);
    expect(health.degraded_capabilities).toEqual(expect.arrayContaining(['gesture']));
    const outcome = await s.adapter.act(
      makeCommand(
        s.session!,
        s.raw,
        'swipe',
        { kind: 'none', frame_path: ['main'] },
        { from: { x: 4, y: 4 }, to: { x: 24, y: 12 }, duration_ms: 64 },
      ),
      ctx,
    );
    expect(outcome).toMatchObject({
      outcome: 'not_applied',
      error: { code: 'CAPABILITY_UNSUPPORTED', details: { reason: 'touch_swipe_unavailable' } },
    });
    expect(s.world.cdpSessions).toHaveLength(0);
    expect(s.page.mouseActions).toHaveLength(0);
    expect(touchDispatchEvents(s as any)).toHaveLength(0);
    // 触摸点击不依赖 CDP，同一无 CDP 会话仍可派发真实 tap。
    const node = s.raw.structure!.nodes.find((item) => item.test_id === 'go')!;
    s.page.main.setLocator('test_id:go', {
      count: 1,
      visible: true,
      box: { x: 2, y: 2, width: 8, height: 4 },
      tag: 'button',
    });
    const click = await s.adapter.act(
      makeCommand(s.session!, s.raw, 'click', targetForNode(node, s.raw), { button: 'left', count: 1 }),
      ctx,
    );
    expect(click).toEqual({ outcome: 'applied', detail: { button: 'left', count: 1 } });
    expect(s.page.touchActions).toEqual([{ kind: 'tap', x: 6, y: 4 }]);
    await s.adapter.dispose();
  });

  it('stops touch swipe at the next step when cancelled mid-gesture, releases touchEnd and reports uncertain', async () => {
    const s = await setupTouchWithCapture();
    const controller = new AbortController();
    let moves = 0;
    s.world.cdpSend = async (method: string, params?: unknown) => {
      if (method === 'Input.dispatchTouchEvent' && (params as { type?: string }).type === 'touchMove') {
        moves += 1;
        if (moves === 2) controller.abort();
      }
      return {};
    };
    const outcome = await s.adapter.act(
      makeCommand(
        s.session!,
        s.raw,
        'swipe',
        { kind: 'none', frame_path: ['main'] },
        { from: { x: 4, y: 4 }, to: { x: 24, y: 12 }, duration_ms: 64 },
      ),
      makeCtx(s.clock, { epoch: 'ep-1', signal: controller.signal }),
    );
    expect(outcome).toMatchObject({
      outcome: 'unknown',
      error: { code: 'ACTION_UNCERTAIN', details: { reason: 'touch_swipe_aborted' } },
    });
    const events = touchDispatchEvents(s as any);
    expect(events.map((event) => event.type)).toEqual(['touchStart', 'touchMove', 'touchMove', 'touchEnd']);
    expect(events[events.length - 1]!.touchPoints).toEqual([]);
    expect(events.filter((event) => event.type === 'touchMove')).toHaveLength(2);
    expect(s.page.mouseActions).toHaveLength(0);
    await s.adapter.dispose();
  });

  it('releases touchEnd and reports uncertain when a touchMove fails after touchStart was dispatched', async () => {
    const s = await setupTouchWithCapture();
    s.world.cdpSend = async (method: string, params?: unknown) => {
      if (method === 'Input.dispatchTouchEvent' && (params as { type?: string }).type === 'touchMove') {
        throw new Error('cdp transport lost');
      }
      return {};
    };
    const outcome = await s.adapter.act(
      makeCommand(
        s.session!,
        s.raw,
        'swipe',
        { kind: 'none', frame_path: ['main'] },
        { from: { x: 4, y: 4 }, to: { x: 24, y: 12 }, duration_ms: 64 },
      ),
      makeCtx(s.clock, { epoch: 'ep-1' }),
    );
    expect(outcome).toMatchObject({
      outcome: 'unknown',
      error: { code: 'ACTION_UNCERTAIN', details: { reason: 'dispatch_exception' } },
    });
    const events = touchDispatchEvents(s as any);
    expect(events.map((event) => event.type)).toEqual(['touchStart', 'touchMove', 'touchEnd']);
    expect(s.page.mouseActions).toHaveLength(0);
    const warn = s.host.logs.find((entry) => entry.event === 'adapter.playwright.action_dispatch_error');
    expect(warn).toBeDefined();
    expect(JSON.stringify(warn)).not.toContain('cdp transport lost');
    await s.adapter.dispose();
  });

  it('detects touch on external CDP pages at runtime and uses tap/touch swipe without applying device config', async () => {
    const config = makeConfig({ targets: { web: { cdp: { endpoint: 'http://127.0.0.1:9222' } } } });
    const s = await setupWithCapture({
      config,
      world: { mode: 'external', externalPages: [{}], touch: true },
    });
    expect(s.world.connectCalls).toEqual(['http://127.0.0.1:9222']);
    expect(s.world.launchCalls).toHaveLength(0);
    expect(s.world.newContextOptions).toEqual([]);
    expect(s.world.deviceLookupCalls).toEqual([]);
    expect(s.target!.metadata).toEqual({
      browser: 'chromium',
      url_origin: ALLOWED_ORIGIN,
      has_touch: true,
    });
    expect(await s.adapter.getCapabilities(s.session!, makeCtx(s.clock))).toContain('gesture');

    const node = s.raw.structure!.nodes.find((item) => item.test_id === 'go')!;
    s.page.main.setLocator('test_id:go', {
      count: 1,
      visible: true,
      box: { x: 2, y: 2, width: 8, height: 4 },
      tag: 'button',
    });
    const click = await s.adapter.act(
      makeCommand(s.session!, s.raw, 'click', targetForNode(node, s.raw), { button: 'left', count: 1 }),
      makeCtx(s.clock, { epoch: 'ep-1' }),
    );
    expect(click).toEqual({ outcome: 'applied', detail: { button: 'left', count: 1 } });
    expect(s.page.touchActions).toEqual([{ kind: 'tap', x: 6, y: 4 }]);
    expect(s.page.mouseActions).toHaveLength(0);
    const swipe = await s.adapter.act(
      makeCommand(
        s.session!,
        s.raw,
        'swipe',
        { kind: 'none', frame_path: ['main'] },
        { from: { x: 4, y: 4 }, to: { x: 24, y: 12 }, duration_ms: 32 },
      ),
      makeCtx(s.clock, { epoch: 'ep-1' }),
    );
    expect(swipe).toMatchObject({ outcome: 'applied', detail: { duration_ms: 32, steps: 2 } });
    expect(touchDispatchEvents(s as any).map((event) => event.type)).toEqual([
      'touchStart',
      'touchMove',
      'touchMove',
      'touchEnd',
    ]);
    await s.adapter.dispose();
  });

  it('falls back to mouse semantics when external-page touch detection fails, without blocking the session', async () => {
    const config = makeConfig({ targets: { web: { cdp: { endpoint: 'http://127.0.0.1:9222' } } } });
    const s = await setupWithCapture({
      config,
      world: {
        mode: 'external',
        externalPages: [{}],
        touch: true,
        touchProbeError: new Error('touch probe failed at secret/path'),
      },
    });
    expect(s.probe.available).toBe(true);
    expect(s.target!.metadata).toEqual({ browser: 'chromium', url_origin: ALLOWED_ORIGIN });
    const node = s.raw.structure!.nodes.find((item) => item.test_id === 'go')!;
    s.page.main.setLocator('test_id:go', {
      count: 1,
      visible: true,
      box: { x: 2, y: 2, width: 8, height: 4 },
      tag: 'button',
    });
    const click = await s.adapter.act(
      makeCommand(s.session!, s.raw, 'click', targetForNode(node, s.raw), { button: 'left', count: 1 }),
      makeCtx(s.clock, { epoch: 'ep-1' }),
    );
    expect(click).toEqual({ outcome: 'applied', detail: { button: 'left', count: 1 } });
    expect(s.page.mouseActions).toEqual([{ kind: 'click', x: 6, y: 4, button: 'left', clickCount: 1 }]);
    expect(s.page.touchActions).toHaveLength(0);
    expect(JSON.stringify(s.host.logs)).not.toContain('secret/path');
    await s.adapter.dispose();
  });

  it('ignores a (normally config-rejected) device on the external CDP path as defense in depth', async () => {
    // 配置校验会拒绝 device + cdp.endpoint；这里手工构造已解析配置，验证适配器即使收到也
    // 不会尝试 devices 查找或在外部上下文上应用设备参数（不会因缺少 devices 而不可用）。
    const config = structuredClone(
      makeConfig({ targets: { web: { cdp: { endpoint: 'http://127.0.0.1:9222' } } } }) as ResolvedConfig,
    );
    config.targets.web.playwright.device = 'Pixel 7';
    const s = await setupAdapter({
      config,
      world: { mode: 'external', externalPages: [{}], devices: {} },
    });
    expect(s.probe.available).toBe(true);
    expect(s.world.connectCalls).toEqual(['http://127.0.0.1:9222']);
    expect(s.world.launchCalls).toHaveLength(0);
    expect(s.world.newContextOptions).toEqual([]);
    expect(s.world.deviceLookupCalls).toEqual([]);
    expect(s.target!.metadata).toEqual({ browser: 'chromium', url_origin: ALLOWED_ORIGIN });
    await s.adapter.dispose();
  });
});
