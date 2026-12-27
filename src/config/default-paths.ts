import os from 'node:os';
import path from 'node:path';

/**
 * Resolve the persistent plugin data directory shared by the Host plugin,
 * CLI and doctor. Keeping this pure helper outside the runtime composition
 * root lets read-only diagnostics report exactly the directory the runtime
 * opens, without importing the engine.
 */
export function resolveDefaultDataDir(
  env: Record<string, string | undefined> = process.env,
  homeDir: string = os.homedir(),
): string {
  if (typeof env.DSH_AUTOTEST_DATA_DIR === 'string' && env.DSH_AUTOTEST_DATA_DIR.length > 0) {
    return path.resolve(env.DSH_AUTOTEST_DATA_DIR);
  }
  if (typeof env.DSH_PROFILE_DIR === 'string' && env.DSH_PROFILE_DIR.length > 0) {
    return path.join(path.resolve(env.DSH_PROFILE_DIR), 'data', 'dsh-autotest');
  }
  const home =
    typeof env.DSH_HOME === 'string' && env.DSH_HOME.length > 0
      ? path.resolve(env.DSH_HOME)
      : path.join(homeDir, '.dsh');
  return path.join(home, 'data', 'dsh-autotest');
}

/** Human-readable source label for diagnostics; never exposes secret values. */
export function defaultDataDirSource(env: Record<string, string | undefined> = process.env): string {
  if (typeof env.DSH_AUTOTEST_DATA_DIR === 'string' && env.DSH_AUTOTEST_DATA_DIR.length > 0) {
    return 'DSH_AUTOTEST_DATA_DIR';
  }
  if (typeof env.DSH_PROFILE_DIR === 'string' && env.DSH_PROFILE_DIR.length > 0) {
    return 'DSH_PROFILE_DIR';
  }
  return typeof env.DSH_HOME === 'string' && env.DSH_HOME.length > 0 ? 'DSH_HOME' : '默认用户目录';
}
