import type { ResolvedConfig } from '../../contracts/config.js';
import { runtimeSafetyFor } from '../../core/runtime-safety.js';

/**
 * URL/origin policy helpers for the Playwright adapter.
 * The core performs the same checks in SafetyPolicy; the adapter repeats them at the
 * browser boundary so redirects, iframe documents and stale targets cannot bypass policy.
 */

export type UrlPolicyReason =
  'scheme_not_allowed' | 'url_credentials_not_allowed' | 'origin_not_allowed' | 'url_invalid';

export interface TargetUrlClassification {
  allowed: boolean;
  is_blank: boolean;
  origin?: string;
  reason?: UrlPolicyReason;
  /** Safe label (origin + path only; never query, fragment or userinfo). */
  safe_label: string;
  url_pattern?: string;
}

export interface DocumentUrlDecision {
  allowed: boolean;
  reason?: UrlPolicyReason;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function parseUrl(raw: string): URL | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function isHttp(url: URL): boolean {
  return url.protocol === 'http:' || url.protocol === 'https:';
}

function hasCredentials(url: URL): boolean {
  return url.username !== '' || url.password !== '';
}

function safeHttpLabel(url: URL): string {
  // URL.origin omits userinfo; pathname omits query/fragment. Bound the label for display.
  return `${url.origin}${url.pathname}`.slice(0, 200);
}

/** Safe display label for a page URL; non-http documents hide their opaque payload/path. */
export function safeDisplayLabel(rawUrl: string): string {
  if (rawUrl === 'about:blank') return 'Web: about:blank';
  const url = parseUrl(rawUrl);
  if (!url) return 'Web: invalid-url';
  if (!isHttp(url)) return `Web: ${url.protocol} document`;
  return `Web: ${safeHttpLabel(url)}`;
}

/** Coarse scheme for safe logging (never returns URL contents). */
export function safeSchemeOf(rawUrl: string): string {
  const url = parseUrl(rawUrl);
  if (!url) return 'invalid';
  return url.protocol.replace(/:$/, '').slice(0, 32);
}

/**
 * Classify the current top-level page URL for target listing/attach.
 * about:blank is attachable; every other non-http(s) URL and every non-allowed origin is
 * unauthorized. A page URL carrying credentials is never authorized.
 */
export function classifyTargetUrl(config: ResolvedConfig, rawUrl: string): TargetUrlClassification {
  if (rawUrl === 'about:blank') {
    return { allowed: true, is_blank: true, safe_label: 'Web: about:blank' };
  }
  const url = parseUrl(rawUrl);
  if (!url) {
    return { allowed: false, is_blank: false, reason: 'url_invalid', safe_label: 'Web: invalid-url' };
  }
  if (!isHttp(url)) {
    return {
      allowed: false,
      is_blank: false,
      reason: 'scheme_not_allowed',
      safe_label: safeDisplayLabel(rawUrl),
    };
  }
  const label = `Web: ${safeHttpLabel(url)}`;
  const urlPattern = safeHttpLabel(url);
  if (hasCredentials(url)) {
    // originAllowed would also reject credentials; keep the more specific reason internally.
    return {
      allowed: false,
      is_blank: false,
      origin: url.origin,
      reason: 'url_credentials_not_allowed',
      safe_label: label,
      url_pattern: urlPattern,
    };
  }
  if (!runtimeSafetyFor(config).isOriginAllowed(rawUrl)) {
    return {
      allowed: false,
      is_blank: false,
      origin: url.origin,
      reason: 'origin_not_allowed',
      safe_label: label,
      url_pattern: urlPattern,
    };
  }
  return {
    allowed: true,
    is_blank: false,
    origin: url.origin,
    safe_label: label,
    url_pattern: urlPattern,
  };
}

/**
 * Decide whether a document/subframe request may proceed.
 * about:blank and about:srcdoc are allowed (they cannot carry attacker-chosen origin content
 * beyond a parent document that was itself already authorized); every other URL must be
 * credential-free http(s) on an allowed origin.
 */
export function classifyDocumentRequest(config: ResolvedConfig, rawUrl: string): DocumentUrlDecision {
  if (rawUrl === 'about:blank' || rawUrl === 'about:srcdoc' || rawUrl === 'srcdoc') {
    return { allowed: true };
  }
  const url = parseUrl(rawUrl);
  if (!url) return { allowed: false, reason: 'url_invalid' };
  if (!isHttp(url)) return { allowed: false, reason: 'scheme_not_allowed' };
  if (hasCredentials(url)) return { allowed: false, reason: 'url_credentials_not_allowed' };
  if (!runtimeSafetyFor(config).isOriginAllowed(rawUrl))
    return { allowed: false, reason: 'origin_not_allowed' };
  return { allowed: true };
}

/** `navigate` accepts credential-free http(s) URLs on allowed origins only (no about/docs). */
export function classifyNavigateUrl(
  config: ResolvedConfig,
  rawUrl: string,
): DocumentUrlDecision & { origin?: string } {
  const url = parseUrl(rawUrl);
  if (!url) return { allowed: false, reason: 'url_invalid' };
  if (!isHttp(url)) return { allowed: false, reason: 'scheme_not_allowed' };
  if (hasCredentials(url)) return { allowed: false, reason: 'url_credentials_not_allowed' };
  if (!runtimeSafetyFor(config).isOriginAllowed(rawUrl))
    return { allowed: false, reason: 'origin_not_allowed' };
  return { allowed: true, origin: url.origin };
}

/**
 * Endpoint safety from §5.8: no userinfo, https anywhere, http only for loopback hosts.
 * Config validation already enforces this; repeating it here guards adapters constructed
 * directly in tests or by alternative composition roots.
 */
export function isCdpEndpointAllowed(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 2048) return false;
  const url = parseUrl(endpoint);
  if (!url) return false;
  if (hasCredentials(url)) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  return LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
}

/** Safe endpoint label, e.g. `cdp@127.0.0.1:9222` (validated credential-free endpoints only). */
export function safeCdpEndpointHint(endpoint: string | null): string {
  if (!endpoint) return 'playwright@chromium';
  const url = parseUrl(endpoint);
  if (!url) return 'cdp@[invalid]';
  const host = url.hostname.includes(':') ? `[${url.hostname.replace(/^\[|\]$/g, '')}]` : url.hostname;
  return `cdp@${host}${url.port ? `:${url.port}` : ''}`;
}
