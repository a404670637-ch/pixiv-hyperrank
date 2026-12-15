// 双引擎共享的抓取上下文。

import type { SearchTarget, TaskCheckpoint, WorkRecord } from '../../types';
import type { AdaptiveRateLimiter } from '../rate-limiter';

export type AbortKind = 'pause' | 'cancel';

export class TaskAbortError extends Error {
  public readonly kind: AbortKind;
  constructor(kind: AbortKind) {
    super(`task ${kind}ped`);
    this.name = 'TaskAbortError';
    this.kind = kind;
  }
}

/** 单轮请求预算用完：不是错误，按“暂停”收尾。 */
export class BudgetExhaustedError extends Error {
  public readonly limit: number;
  constructor(limit: number) {
    super(`本轮请求预算 ${limit} 次已用完`);
    this.name = 'BudgetExhaustedError';
    this.limit = limit;
  }
}

export interface EngineContext {
  task: TaskCheckpoint;
  /** 当前集合的搜索匹配范围（tags 部分/完全/标题+说明） */
  searchTarget: SearchTarget;
  limiter: AdaptiveRateLimiter;
  /** 暂停/取消时 abort，贯穿限流等待与 fetch */
  signal: AbortSignal;
  /** 持久化 + 广播进度 */
  report(patch: Partial<Pick<TaskCheckpoint,
    'stage' | 'cursorDate' | 'offset' | 'scanned' | 'stored' | 'lastTopPid' | 'phaseIndex' | 'phase' | 'message' | 'activeStream' | 'streamCursor'>>): Promise<void>;
  /** 规范化后的记录入库（worker + IndexedDB） */
  ingest(works: WorkRecord[]): Promise<number>;
  /** 暂停/取消检查：命中即抛 TaskAbortError */
  checkAbort(): void;
  /** 本集合最多收录多少作品 */
  maxWorks: number;
  /** 引擎 A 最多补全多少条详情 */
  maxDetails: number;
  /** 本轮请求预算（0 = 不限）；计数含重试与探针 */
  maxRequests: number;
  /** 本轮已发出的请求数 */
  requestsUsed(): number;
  /** 收藏夹镜像：批量查询 PID 是否已在本地引擎（追新停止条件） */
  hasPids(ids: number[]): Promise<boolean[]>;
  /** 收藏夹镜像：完整对账时取本地全部 PID */
  allPids(): Promise<Uint32Array>;
}

export interface EngineResult {
  scanned: number;
  stored: number;
  truncated: boolean;
  /** 触达集合数量上限：任务应置为 paused（保留断点），而不是完成 */
  limitReached?: boolean;
}
