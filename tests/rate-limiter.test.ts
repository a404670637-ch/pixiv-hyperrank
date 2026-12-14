import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { AdaptiveRateLimiter, sleep } from '../src/net/rate-limiter';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('AdaptiveRateLimiter', () => {
  it('单一惩罚入口按倍率减速并进入冷却', () => {
    const limiter = new AdaptiveRateLimiter({ minMs: 100, baseMs: 1000, maxMs: 20000 });
    expect(limiter.getStatus().currentIntervalMs).toBe(1000);

    limiter.penalize({ multiplier: 1.5, cooldownMs: 5000 });
    const st = limiter.getStatus();
    expect(st.currentIntervalMs).toBe(1500);
    expect(st.cooldownRemainingMs).toBeGreaterThanOrEqual(5000);

    limiter.penalize({ multiplier: 1.5 });
    expect(limiter.getStatus().currentIntervalMs).toBe(2250);
  });

  it('高阻态每 3 次成功快速回弹（×0.85）', async () => {
    const limiter = new AdaptiveRateLimiter({ minMs: 100, baseMs: 1000, maxMs: 4000 });
    limiter.penalize({ multiplier: 2 });
    expect(limiter.getStatus().currentIntervalMs).toBe(2000);

    for (let i = 0; i < 3; i++) {
      const p = limiter.schedule(async () => i, { priority: 'high' });
      await vi.advanceTimersByTimeAsync(4000);
      await p;
    }
    expect(limiter.getStatus().currentIntervalMs).toBe(1700);
  });

  it('高优先级任务插队在低优先级之前', async () => {
    const limiter = new AdaptiveRateLimiter({ minMs: 10, baseMs: 10, maxMs: 1000 });
    const order: string[] = [];

    void limiter.schedule(async () => {
      order.push('first');
      await sleep(5);
    }, { priority: 'low' });
    void limiter.schedule(async () => {
      order.push('low2');
    }, { priority: 'low' });
    void limiter.schedule(async () => {
      order.push('high');
    }, { priority: 'high' });

    await vi.advanceTimersByTimeAsync(2000);
    expect(order[0]).toBe('first');
    expect(order[1]).toBe('high');
    expect(order[2]).toBe('low2');
  });

  it('暂停信号能立刻取消排队中的请求', async () => {
    const limiter = new AdaptiveRateLimiter({ minMs: 1000, baseMs: 5000, maxMs: 10000 });
    const ctrl = new AbortController();
    const p = limiter.schedule(async () => 'never', { priority: 'low', signal: ctrl.signal });
    const assertion = expect(p).rejects.toMatchObject({ name: 'AbortError' });
    ctrl.abort();
    await assertion;
  });

  it('任务异常不会卡死队列，且异常本身不触发惩罚', async () => {
    const limiter = new AdaptiveRateLimiter({ minMs: 1, baseMs: 1, maxMs: 100 });
    const done: number[] = [];
    void limiter.schedule(async () => {
      throw Object.assign(new Error('network'), { status: 500 });
    }).catch(() => undefined);
    void limiter.schedule(async () => {
      done.push(1);
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(done).toEqual([1]);
    expect(limiter.getStatus().totalRequests).toBe(2);
    // 5xx 不应该改变间隔
    expect(limiter.getStatus().currentIntervalMs).toBe(1);
  });
});
