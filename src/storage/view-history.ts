// 本地观看历史：只记录在 HyperRank 画廊内“停留观看”的作品，不调用 Pixiv 服务端历史。
// - 同一 PID 覆盖写入，viewedAt 为最近一次观看时间（UTC 毫秒）
// - 1 秒防抖批量落盘，避免 ←/→ 快速翻页时每条都开事务
// - 保留 365 天；读时过滤 + 启动后惰性物理清理

import { db } from './db';
import { getMeta, setMeta } from './repo';
import type { ViewHistoryRecord } from '../types';

export const VIEW_HISTORY_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
const PRUNE_META_KEY = 'viewHistoryLastPrunedAt';
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const FLUSH_DELAY_MS = 1_000;

interface PendingView {
  pid: number;
  viewedAt: number;
  delta: number;
  sourceCollectionKey?: string;
}

const pending = new Map<number, PendingView>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushing: Promise<number> | null = null;

export function recordView(input: {
  pid: number;
  viewedAt?: number;
  sourceCollectionKey?: string;
}): void {
  if (!Number.isFinite(input.pid) || input.pid <= 0) return;
  const viewedAt = input.viewedAt ?? Date.now();
  const existing = pending.get(input.pid);
  if (existing) {
    existing.viewedAt = Math.max(existing.viewedAt, viewedAt);
    existing.delta += 1;
    existing.sourceCollectionKey = input.sourceCollectionKey ?? existing.sourceCollectionKey;
  } else {
    pending.set(input.pid, {
      pid: input.pid,
      viewedAt,
      delta: 1,
      sourceCollectionKey: input.sourceCollectionKey,
    });
  }
  if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flushViewHistory();
    }, FLUSH_DELAY_MS);
  }
}

/** 立即把内存缓冲批量写盘；pagehide / 单测用。 */
export function flushViewHistory(): Promise<number> {
  if (flushing) return flushing.then(() => flushViewHistory());
  if (pending.size === 0) return Promise.resolve(0);
  const batch = [...pending.values()];
  pending.clear();
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  flushing = (async () => {
    const d = await db();
    const tx = d.transaction('view_history', 'readwrite');
    for (const item of batch) {
      const old = await tx.store.get(item.pid);
      const record: ViewHistoryRecord = {
        pid: item.pid,
        viewedAt: Math.max(item.viewedAt, old?.viewedAt ?? 0),
        viewCount: (old?.viewCount ?? 0) + item.delta,
        sourceCollectionKey: item.sourceCollectionKey ?? old?.sourceCollectionKey,
      };
      await tx.store.put(record);
    }
    await tx.done;
    return batch.length;
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

export async function removeViewHistoryItem(pid: number): Promise<void> {
  pending.delete(pid);
  const d = await db();
  await d.delete('view_history', pid);
}

export async function clearViewHistory(): Promise<void> {
  pending.clear();
  const d = await db();
  await d.clear('view_history');
}

/** 按时间倒序加载轻量索引（pids + 时间），自动过滤 365 天以前。 */
export async function loadViewHistoryIndex(opts: {
  sinceMs?: number;
  sourceCollectionKey?: string;
  nowMs?: number;
} = {}): Promise<{ pids: Uint32Array; viewedAts: Float64Array; total: number }> {
  const d = await db();
  const now = opts.nowMs ?? Date.now();
  const since = opts.sinceMs ?? now - VIEW_HISTORY_RETENTION_MS;
  const tx = d.transaction('view_history', 'readonly');
  const index = tx.store.index('by_viewedAt');
  const pids: number[] = [];
  const viewedAts: number[] = [];
  let cursor = await index.openCursor(IDBKeyRange.lowerBound(since), 'prev');
  while (cursor) {
    const value = cursor.value;
    if (!opts.sourceCollectionKey || value.sourceCollectionKey === opts.sourceCollectionKey) {
      pids.push(value.pid);
      viewedAts.push(value.viewedAt);
    }
    cursor = await cursor.continue();
  }
  await tx.done;
  return { pids: Uint32Array.from(pids), viewedAts: Float64Array.from(viewedAts), total: pids.length };
}

/** 物理删除超过保留期的记录，分批事务避免长时间阻塞。 */
export async function pruneExpiredViewHistory(opts: {
  nowMs?: number;
  retentionMs?: number;
  batchSize?: number;
} = {}): Promise<number> {
  const now = opts.nowMs ?? Date.now();
  const retention = opts.retentionMs ?? VIEW_HISTORY_RETENTION_MS;
  const batchSize = Math.max(1, opts.batchSize ?? 1000);
  const cutoff = now - retention;
  const d = await db();
  let removed = 0;
  for (;;) {
    const keys = await d.getAllKeysFromIndex(
      'view_history',
      'by_viewedAt',
      IDBKeyRange.upperBound(cutoff, true),
      batchSize,
    );
    if (keys.length === 0) break;
    const tx = d.transaction('view_history', 'readwrite');
    for (const key of keys) tx.store.delete(key);
    await tx.done;
    removed += keys.length;
    if (keys.length < batchSize) break;
  }
  return removed;
}

/** 启动后惰性清理：每天最多一次；系统时间被调回过去时跳过。 */
export async function pruneViewHistoryIfNeeded(nowMs = Date.now()): Promise<number> {
  const last = await getMeta<number>(PRUNE_META_KEY, 0);
  if (last && nowMs < last) return 0;
  if (last && nowMs - last < PRUNE_INTERVAL_MS) return 0;
  const removed = await pruneExpiredViewHistory({ nowMs });
  await setMeta(PRUNE_META_KEY, nowMs);
  return removed;
}
