// AIMD 自适应限流器（v2）：
// - 单一惩罚入口 penalize()：限流器内部不再隐式扣分，避免一次错误被乘两次
// - 冷却与稳态间隔解耦：长冷却后半重置（≤ postCooldownCapMs），不再 15s 龟速爬
// - 高阻态按比例快速回弹（每 3 次成功 ×0.85），巡航态温和微调（每 15 次 -40ms）
// - 长跑主动呼吸：每 N 次请求静休一小段，主动错峰
// - 所有等待/队列支持 AbortSignal

import { NEVER_ABORT, cancellableSleep, createAbortError, isAbortError } from './abort';

export interface RateLimiterOptions {
  minMs?: number;
  baseMs?: number;
  maxMs?: number;
  postCooldownCapMs?: number;
  breatherEvery?: number;
  breatherMs?: number;
}

export interface ScheduleOptions {
  priority?: 'high' | 'low';
  signal?: AbortSignal;
}

export interface PenalizeOptions {
  multiplier?: number;
  cooldownMs?: number;
  resetAfterCooldown?: boolean;
}

export interface RateLimiterStatus {
  currentIntervalMs: number;
  cooldownRemainingMs: number;
  pendingHigh: number;
  pendingLow: number;
  totalRequests: number;
  lastError: string | null;
}

interface QueueItem {
  task: (signal: AbortSignal) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  signal?: AbortSignal;
  priority: 'high' | 'low';
  done: boolean;
  onAbort?: () => void;
}

export class AdaptiveRateLimiter {
  private readonly minIntervalMs: number;
  private readonly baseIntervalMs: number;
  private readonly maxIntervalMs: number;
  private readonly postCooldownCapMs: number;
  private readonly breatherEvery: number;
  private readonly breatherMs: number;

  private currentIntervalMs: number;
  private lastRequestAt = 0;
  private cooldownUntil = 0;
  private pendingPostCooldownReset = false;
  private consecutiveSuccess = 0;
  private requestsSinceBreather = 0;
  private totalRequests = 0;
  private lastError: string | null = null;

  private readonly highQueue: QueueItem[] = [];
  private readonly lowQueue: QueueItem[] = [];
  private running = false;

  constructor(opts?: RateLimiterOptions) {
    this.minIntervalMs = opts?.minMs ?? 900;
    this.baseIntervalMs = opts?.baseMs ?? 1200;
    this.maxIntervalMs = opts?.maxMs ?? 4000;
    this.postCooldownCapMs = opts?.postCooldownCapMs ?? 2200;
    this.breatherEvery = opts?.breatherEvery ?? 250;
    this.breatherMs = opts?.breatherMs ?? 20_000;
    this.currentIntervalMs = this.baseIntervalMs;
  }

  public schedule<T>(task: (signal: AbortSignal) => Promise<T>, opts: ScheduleOptions = {}): Promise<T> {
    const { signal, priority = 'low' } = opts;
    if (signal?.aborted) return Promise.reject(createAbortError());

    return new Promise<T>((resolve, reject) => {
      const item: QueueItem = {
        task: task as (signal: AbortSignal) => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
        signal,
        priority,
        done: false,
      };

      const onAbort = () => {
        this.remove(item);
        this.settleReject(item, createAbortError());
      };
      item.onAbort = onAbort;
      signal?.addEventListener('abort', onAbort, { once: true });

      this.queueOf(item).push(item);
      void this.drain();
    });
  }

  /**
   * 唯一惩罚入口：由外层按真实错误类型分类后调用。
   * 429 / 软限流 / Cloudflare 403 可以罚；5xx、超时、普通网络错误不要罚。
   */
  public penalize(opts: PenalizeOptions = {}): void {
    const multiplier = opts.multiplier ?? 1.5;
    this.consecutiveSuccess = 0;
    this.currentIntervalMs = Math.min(this.maxIntervalMs, Math.round(this.currentIntervalMs * multiplier));

    if (opts.cooldownMs && opts.cooldownMs > 0) {
      this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + opts.cooldownMs);
      if (opts.resetAfterCooldown !== false && opts.cooldownMs >= 60_000) {
        this.pendingPostCooldownReset = true;
      }
    }
  }

  /** 兼容旧调用：等价于一次 1.5 倍惩罚 */
  public onRateLimited(retryAfterMs?: number): void {
    this.penalize({ multiplier: 1.5, cooldownMs: retryAfterMs });
  }

  /** 新任务启动时调用：避免上一轮残留的高间隔污染新任务（不打断正在生效的冷却） */
  public softResetForNewTask(): void {
    this.consecutiveSuccess = 0;
    this.requestsSinceBreather = 0;
    if (Date.now() >= this.cooldownUntil) {
      this.currentIntervalMs = Math.min(this.currentIntervalMs, this.baseIntervalMs);
    }
  }

  public getStatus(): RateLimiterStatus {
    return {
      currentIntervalMs: this.currentIntervalMs,
      cooldownRemainingMs: Math.max(0, this.cooldownUntil - Date.now()),
      pendingHigh: this.highQueue.length,
      pendingLow: this.lowQueue.length,
      totalRequests: this.totalRequests,
      lastError: this.lastError,
    };
  }

  public clearQueues(): void {
    for (const item of [...this.highQueue, ...this.lowQueue]) {
      this.remove(item);
      this.settleReject(item, createAbortError());
    }
  }

  private queueOf(item: QueueItem): QueueItem[] {
    return item.priority === 'high' ? this.highQueue : this.lowQueue;
  }

  private remove(item: QueueItem): void {
    const q = this.queueOf(item);
    const idx = q.indexOf(item);
    if (idx >= 0) q.splice(idx, 1);
  }

  private settleResolve(item: QueueItem, value: unknown): void {
    if (item.done) return;
    item.done = true;
    item.signal?.removeEventListener('abort', item.onAbort!);
    item.resolve(value);
  }

  private settleReject(item: QueueItem, err: unknown): void {
    if (item.done) return;
    item.done = true;
    item.signal?.removeEventListener('abort', item.onAbort!);
    item.reject(err);
  }

  private recordSuccess(): void {
    this.consecutiveSuccess++;
    if (this.currentIntervalMs > this.baseIntervalMs) {
      if (this.consecutiveSuccess >= 3) {
        this.consecutiveSuccess = 0;
        this.currentIntervalMs = Math.max(
          this.baseIntervalMs,
          Math.round(this.currentIntervalMs * 0.85),
        );
      }
    } else if (this.consecutiveSuccess >= 15) {
      this.consecutiveSuccess = 0;
      this.currentIntervalMs = Math.max(this.minIntervalMs, this.currentIntervalMs - 40);
    }
  }

  /** 计算下一次请求前的等待；冷却结束后执行“半重置”。 */
  private nextWaitMs(): number {
    const now = Date.now();
    if (now < this.cooldownUntil) return this.cooldownUntil - now;

    if (this.pendingPostCooldownReset) {
      this.pendingPostCooldownReset = false;
      this.currentIntervalMs = Math.min(this.currentIntervalMs, this.postCooldownCapMs);
      this.requestsSinceBreather = 0;
    }

    if (this.requestsSinceBreather >= this.breatherEvery) {
      this.requestsSinceBreather = 0;
      return this.breatherMs;
    }

    const jitter = this.currentIntervalMs * (0.85 + Math.random() * 0.3);
    return Math.max(0, this.lastRequestAt + jitter - now);
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.highQueue.length > 0 || this.lowQueue.length > 0) {
        const item = this.highQueue[0] ?? this.lowQueue[0];
        if (!item) break;

        const wait = this.nextWaitMs();
        if (wait > 0) {
          try {
            await cancellableSleep(wait, item.signal);
          } catch {
            this.remove(item);
            this.settleReject(item, createAbortError());
            continue;
          }
        }

        if (item.done) {
          this.remove(item);
          continue;
        }

        this.remove(item);
        this.lastRequestAt = Date.now();
        this.totalRequests++;
        this.requestsSinceBreather++;

        try {
          const res = await item.task(item.signal ?? NEVER_ABORT);
          this.recordSuccess();
          this.settleResolve(item, res);
        } catch (err) {
          this.lastError = (err as Error)?.message ?? String(err);
          if (isAbortError(err)) {
            this.settleReject(item, err);
            continue;
          }
          // 注意：这里绝不调用 penalize()。限流惩罚统一由外层 withRetry 分类后调用。
          this.settleReject(item, err);
        }
      }
    } finally {
      this.running = false;
    }
  }
}

/** 简单 sleep（无取消），保留给测试/非任务场景 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
