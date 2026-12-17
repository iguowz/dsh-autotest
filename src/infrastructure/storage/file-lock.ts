import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { storeAutomationError } from './store-errors.js';

// 单写者锁：<state_dir>/state.lock。
// Node 没有跨平台的 flock API，因此采用“完整内容写入临时文件 → 原子 link 到锁路径”
// 获取锁；内容包含 pid/实例/启动标识。发现陈旧锁时在独立的 reclaim 守卫下回收，
// 避免两个进程同时判定陈旧后互相覆盖。同进程持有表用于识别“自己的 pid 但并非当前实例”。

interface LockPayload {
  version: number;
  pid: number;
  instanceId: string | null;
  bootId: string | null;
  hostname: string | null;
  startedAt: number | null;
}

export interface StateLockOptions {
  readonly bootId: string;
  readonly startedAt: number;
}

export interface StateLockHandle {
  readonly lockPath: string;
  readonly instanceId: string;
  release(): void;
}

const heldLocks = new Map<string, string>();

function normalizePath(filePath: string): string {
  const resolved = path.resolve(filePath);
  // Windows 路径大小写不敏感，统一小写避免同一路径被当作两个锁。
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM 表示进程存在但无权发信号，仍应视为存活；ESRCH 才是已退出。
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function sleepSync(ms: number): void {
  // 锁获取路径是同步的；仅在跨进程争用/读取竞态时做有界等待。
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function parsePayload(raw: string): LockPayload | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return null;
    const obj = value as Record<string, unknown>;
    const pid = obj['pid'];
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
    const instance = obj['instance_id'] ?? obj['instanceId'];
    const boot = obj['boot_id'] ?? obj['bootId'];
    const host = obj['hostname'];
    const started = obj['started_at'] ?? obj['startedAt'];
    return {
      version: typeof obj['version'] === 'number' ? obj['version'] : 1,
      pid,
      instanceId: typeof instance === 'string' ? instance : null,
      bootId: typeof boot === 'string' ? boot : null,
      hostname: typeof host === 'string' ? host : null,
      startedAt: typeof started === 'number' ? started : null,
    };
  } catch {
    // 内容损坏/空文件按不可解析处理，交由调用方等待后判定陈旧。
    return null;
  }
}

function readPayloadOnce(filePath: string): LockPayload | null {
  try {
    return parsePayload(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readPayloadWithRetry(filePath: string, attempts = 4): LockPayload | null {
  for (let i = 0; i < attempts; i += 1) {
    const payload = readPayloadOnce(filePath);
    if (payload !== null) return payload;
    // 文件可能刚被其他进程 unlink 或正由旧实现写入，短暂重试避免误判。
    let exists = true;
    try {
      fs.accessSync(filePath);
    } catch {
      exists = false;
    }
    if (!exists) return null;
    if (i < attempts - 1) sleepSync(5);
  }
  return null;
}

function isOwnerAlive(lockPath: string, payload: LockPayload): boolean {
  if (payload.pid === process.pid) {
    // 同进程内只有登记在 heldLocks 中的实例才算真实持有；否则模拟的陈旧锁应被回收。
    return heldLocks.has(normalizePath(lockPath));
  }
  if (payload.hostname !== null && payload.hostname !== os.hostname()) {
    // 共享目录上的另一台主机 pid 无本地意义，不能凭本地 pid 存活误判占用。
    return false;
  }
  return isPidAlive(payload.pid);
}

function serializePayload(payload: LockPayload): string {
  return JSON.stringify({
    version: 1,
    pid: payload.pid,
    instance_id: payload.instanceId,
    boot_id: payload.bootId,
    hostname: payload.hostname,
    started_at: payload.startedAt,
  });
}

function bestEffortChmod(filePath: string, mode: number): void {
  try {
    fs.chmodSync(filePath, mode);
  } catch {
    // Windows 不支持完整 POSIX 权限位；尽力而为，不阻断打开。
  }
}

function tryCreateLock(lockPath: string, payload: LockPayload): boolean {
  const tmpPath = `${lockPath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  let fd: number | null = null;
  let tmpCreated = false;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    tmpCreated = true;
    fs.writeSync(fd, Buffer.from(serializePayload(payload), 'utf8'));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    try {
      // 硬链接是原子的“仅当目标不存在时创建”，且出现时内容已完整写入。
      fs.linkSync(tmpPath, lockPath);
      bestEffortChmod(lockPath, 0o600);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return false;
      // 某些文件系统不支持硬链接（FAT/部分网络盘）：回退到 wx 独占创建。
      if (
        code !== 'ENOSYS' &&
        code !== 'EPERM' &&
        code !== 'EINVAL' &&
        code !== 'EXDEV' &&
        code !== 'EOPNOTSUPP'
      ) {
        throw error;
      }
    }
    let lockFd: number;
    try {
      lockFd = fs.openSync(lockPath, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
    try {
      fs.writeSync(lockFd, Buffer.from(serializePayload(payload), 'utf8'));
      fs.fsyncSync(lockFd);
    } catch (error) {
      try {
        fs.closeSync(lockFd);
      } catch {
        // 关闭失败不影响清理占位文件。
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // 清理失败保持原错误向上传播。
      }
      throw error;
    }
    fs.closeSync(lockFd);
    bestEffortChmod(lockPath, 0o600);
    return true;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // fd 已失效时忽略。
      }
    }
    if (tmpCreated) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // 临时文件清理失败不应掩盖真实结果。
      }
    }
  }
}

function tryReclaimStale(lockPath: string, payload: LockPayload): boolean {
  const guardPath = `${lockPath}.reclaim`;
  const guardPayload: LockPayload = {
    version: 1,
    pid: process.pid,
    instanceId: crypto.randomUUID(),
    bootId: payload.bootId,
    hostname: os.hostname(),
    startedAt: payload.startedAt,
  };
  let guardFd: number | null = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      guardFd = fs.openSync(guardPath, 'wx', 0o600);
      fs.writeSync(guardFd, Buffer.from(serializePayload(guardPayload), 'utf8'));
      fs.fsyncSync(guardFd);
      break;
    } catch (error) {
      if (guardFd !== null) {
        try {
          fs.closeSync(guardFd);
        } catch {
          // 重新尝试打开守卫。
        }
        guardFd = null;
      }
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const existing = readPayloadOnce(guardPath);
      // 同进程同步执行不存在并发回收；其他存活的回收者短暂等待，不抢占。
      if (existing !== null && existing.pid !== process.pid && isPidAlive(existing.pid)) {
        sleepSync(10);
        continue;
      }
      try {
        fs.unlinkSync(guardPath);
      } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError;
      }
    }
  }
  if (guardFd === null) {
    throw storeAutomationError('state_store_busy', '状态库正被其他实例回收或占用');
  }
  try {
    // 持守卫后再次读取真实锁：若已被其他实例重新获取，必须放弃回收。
    const current = readPayloadWithRetry(lockPath);
    if (current !== null && isOwnerAlive(lockPath, current)) return false;
    try {
      fs.unlinkSync(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return tryCreateLock(lockPath, payload);
  } finally {
    try {
      fs.closeSync(guardFd);
    } catch {
      // 已关闭时忽略。
    }
    try {
      fs.unlinkSync(guardPath);
    } catch {
      // 守卫清理失败不覆盖回收结果。
    }
  }
}

export function acquireStateLock(lockPath: string, options: StateLockOptions): StateLockHandle {
  const resolved = path.resolve(lockPath);
  const key = normalizePath(resolved);
  try {
    fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  } catch (error) {
    throw storeAutomationError('state_store_unavailable', '无法创建状态库目录');
  }
  const instanceId = crypto.randomUUID();
  const payload: LockPayload = {
    version: 1,
    pid: process.pid,
    instanceId,
    bootId: options.bootId,
    hostname: os.hostname(),
    startedAt: options.startedAt,
  };
  for (let attempt = 0; attempt < 16; attempt += 1) {
    let created: boolean;
    try {
      created = tryCreateLock(resolved, payload);
    } catch {
      throw storeAutomationError('state_store_unavailable', '无法写入状态库锁文件');
    }
    if (created) {
      heldLocks.set(key, instanceId);
      let released = false;
      return {
        lockPath: resolved,
        instanceId,
        release: (): void => {
          // release 幂等；只删除仍属于本实例的锁，避免误删新持有者。
          if (released) return;
          released = true;
          heldLocks.delete(key);
          const current = readPayloadOnce(resolved);
          if (current === null || current.instanceId !== instanceId) return;
          try {
            fs.unlinkSync(resolved);
          } catch {
            // 已被外部移除时无需报错。
          }
        },
      };
    }
    const existing = readPayloadWithRetry(resolved);
    if (existing !== null && isOwnerAlive(resolved, existing)) {
      throw storeAutomationError('state_store_busy', '状态库已被另一个实例持有');
    }
    // 陈旧锁（pid 已退出/同进程模拟残留/内容不可解析）在守卫下回收重试。
    let reclaimed: boolean;
    try {
      reclaimed = tryReclaimStale(resolved, payload);
    } catch (error) {
      if (error instanceof Error && 'safe' in error) throw error;
      throw storeAutomationError('state_store_unavailable', '无法回收陈旧状态库锁');
    }
    if (reclaimed) {
      heldLocks.set(key, instanceId);
      let released = false;
      return {
        lockPath: resolved,
        instanceId,
        release: (): void => {
          if (released) return;
          released = true;
          heldLocks.delete(key);
          const current = readPayloadOnce(resolved);
          if (current === null || current.instanceId !== instanceId) return;
          try {
            fs.unlinkSync(resolved);
          } catch {
            // 已被外部移除时无需报错。
          }
        },
      };
    }
    // 回收失败说明有其他实例抢先获取；短暂让出后重新读取判定。
    sleepSync(10);
  }
  throw storeAutomationError('state_store_busy', '状态库锁竞争失败');
}
