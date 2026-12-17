import { AutomationError } from '../../contracts/errors.js';

// StateStore 的所有基础设施失败统一落在 INTERNAL_ERROR，并通过 details.reason
// 暴露稳定、安全的子原因（不含路径、SQL 原文或堆栈）。调用方据此决定是否熔断写路径。
export function storeAutomationError(
  reason: string,
  message: string,
  extra: Record<string, string | number | boolean | null> = {},
): AutomationError {
  // details 必须先合并 reason，再展开 extra；extra 只允许调用方传入安全标量。
  return new AutomationError('INTERNAL_ERROR', message, {
    retryable: false,
    details: { reason, ...extra },
  });
}

export function storeClosedError(state: string): AutomationError {
  // 已关闭/未打开时拒绝新操作，避免在释放锁后继续写库。
  if (state === 'new' || state === 'opening') {
    return storeAutomationError('state_store_not_initialized', '状态库尚未初始化');
  }
  return storeAutomationError('state_store_closed', '状态库已关闭');
}
