/**
 * 客户端请求策略：把“连接失效”和“单次请求超时/网络抖动”分开处理，
 * 并为连接失效后的自动重连提供有上限的退避序列。纯函数独立于 React，
 * 便于单元测试锁定行为。
 */

export interface ClientRequestErrorLike {
  code: string;
  details?: Record<string, unknown> | undefined;
}

/** Host 侧一次完整发现的最长预算为 10s；客户端必须留出传输与序列化余量。 */
export const TARGETS_REQUEST_TIMEOUT_MS = 15_000;

/** 连接失效后的自动重连退避序列（毫秒），末项封顶并循环使用。 */
export const RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;

/**
 * 只有 Host 明确回答“连接不存在或已过期”才代表连接丢失，需要重建连接。
 * 单次请求超时（REQUEST_TIMEOUT）或网络抖动的 NETWORK_ERROR 不代表连接失效：
 * 期间其他请求可能仍然成功，若直接清空整个面板会放大成“持续等待重连”。
 */
export function isConnectionLostError(error: ClientRequestErrorLike): boolean {
  return error.code === 'PERMISSION_DENIED' && error.details?.reason === 'connection_unknown';
}

/** 第 attempt 次（从 0 开始）重连尝试前的等待时间；非法输入回退到首项。 */
export function reconnectDelayMs(attempt: number): number {
  const index =
    Number.isFinite(attempt) && attempt > 0
      ? Math.min(Math.floor(attempt), RECONNECT_BACKOFF_MS.length - 1)
      : 0;
  return RECONNECT_BACKOFF_MS[index]!;
}
