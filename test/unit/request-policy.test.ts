import { describe, expect, it } from 'vitest';
import {
  RECONNECT_BACKOFF_MS,
  TARGETS_REQUEST_TIMEOUT_MS,
  isConnectionLostError,
  reconnectDelayMs,
} from '../../src/client/request-policy.js';

describe('client request policy', () => {
  it('treats only an explicit host connection_unknown as a lost connection', () => {
    expect(
      isConnectionLostError({ code: 'PERMISSION_DENIED', details: { reason: 'connection_unknown' } }),
    ).toBe(true);
    // 单次请求超时与网络抖动不代表连接失效，不能再触发整面板“等待重连”状态。
    expect(isConnectionLostError({ code: 'REQUEST_TIMEOUT' })).toBe(false);
    expect(isConnectionLostError({ code: 'NETWORK_ERROR' })).toBe(false);
    expect(isConnectionLostError({ code: 'PERMISSION_DENIED' })).toBe(false);
    expect(
      isConnectionLostError({ code: 'PERMISSION_DENIED', details: { reason: 'connection_required' } }),
    ).toBe(false);
    expect(
      isConnectionLostError({ code: 'REQUEST_TIMEOUT', details: { reason: 'connection_unknown' } }),
    ).toBe(false);
  });

  it('keeps the targets request budget above the host discovery budget', () => {
    // Host 的完整发现预算为 10s，低于它的客户端超时会中止仍在正常执行的发现。
    expect(TARGETS_REQUEST_TIMEOUT_MS).toBeGreaterThan(10_000);
    expect(TARGETS_REQUEST_TIMEOUT_MS).toBe(15_000);
  });

  it('retries lost connections with a bounded, monotonic backoff', () => {
    expect(reconnectDelayMs(0)).toBe(1_000);
    expect(reconnectDelayMs(1)).toBe(2_000);
    expect(reconnectDelayMs(2)).toBe(4_000);
    expect(reconnectDelayMs(3)).toBe(8_000);
    expect(reconnectDelayMs(4)).toBe(15_000);
    expect(reconnectDelayMs(5)).toBe(15_000);
    expect(reconnectDelayMs(1_000)).toBe(RECONNECT_BACKOFF_MS[RECONNECT_BACKOFF_MS.length - 1]);
    expect(reconnectDelayMs(-3)).toBe(1_000);
    expect(reconnectDelayMs(Number.NaN)).toBe(1_000);
    expect(reconnectDelayMs(2.9)).toBe(4_000);
  });
});
