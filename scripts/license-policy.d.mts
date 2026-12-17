export const PERMISSIVE: Set<string>;
export const WEAK_BUILD_ONLY: Map<string, { version: string; license: string }>;
export const FORBIDDEN_TRACKED_PATH: RegExp;
export const FORBIDDEN_TRACKED_EXT: RegExp;
export const ALLOWED_TRACKED_EXTRA: RegExp;
export function evaluateLicense(
  expression: unknown,
  name: string,
  version: string,
  scope?: 'prod' | 'dev',
): { ok: boolean; reason?: string };
export function validatePackages(
  packages: Array<{ name: string; version: string; license: string }>,
  runtimeNames?: Set<string>,
): Array<{ name: string; version: string; license: string; reason: string }>;
export function validateTrackedPaths(paths: string[]): string[];
