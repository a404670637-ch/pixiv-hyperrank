// 主线程侧的 Worker RPC 封装。所有 op 都有类型约束，失败会抛错。

import type { WorkerOp, WorkerStats } from './query.worker';
import type { BookmarkScope, FollowFeedScope, GalleryFilter, MuteRules, QueryResultLite, WorkRecord } from '../types';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type Op = DistributiveOmit<WorkerOp, 'id'>;

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

export interface ExportPayload {
  snapshot: ArrayBuffer;
  dict: ArrayBuffer;
  index?: ArrayBuffer;
  stats: WorkerStats;
}

export class QueryWorkerClient {
  private readonly worker: Worker;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();

  constructor() {
    this.worker = new Worker(new URL('./query.worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e: MessageEvent) => {
      const msg = e.data as { id: number; ok: boolean; result?: unknown; error?: string };
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(msg.error ?? 'worker error'));
    };
    this.worker.onerror = (e) => {
      for (const [, p] of this.pending) p.reject(new Error(e.message || 'worker crashed'));
      this.pending.clear();
    };
  }

  private call<T>(op: Op, transfer: Transferable[] = []): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.worker.postMessage({ id, ...op }, transfer);
    });
  }

  load(payload: {
    snapshot?: ArrayBuffer;
    dict?: ArrayBuffer;
    index?: ArrayBuffer;
    wal?: ArrayBuffer[];
  }): Promise<WorkerStats> {
    const transfer = payload.wal?.length ? [...payload.wal] : [];
    return this.call<WorkerStats>({ op: 'load', ...payload }, transfer);
  }

  ingest(
    works: WorkRecord[],
  ): Promise<{
    added: number;
    newIds: number[];
    changedIds: number[];
    total: number;
    tagCount: number;
    tagIds: number[][];
  }> {
    return this.call({ op: 'ingest', works });
  }

  query(filter: GalleryFilter): Promise<QueryResultLite> {
    return this.call<QueryResultLite>({ op: 'query', filter });
  }

  setMuteRules(rules: MuteRules): Promise<{ mutedTags: number; mutedUsers: number }> {
    return this.call({ op: 'setMuteRules', rules });
  }

  setBookmarkScope(scope: BookmarkScope | null): Promise<{ set: boolean }> {
    return this.call({ op: 'setBookmarkScope', scope });
  }

  setFollowScope(scope: FollowFeedScope | null): Promise<{ set: boolean }> {
    return this.call({ op: 'setFollowScope', scope });
  }

  hasPids(ids: number[]): Promise<boolean[]> {
    return this.call({ op: 'hasPids', ids });
  }

  allPids(): Promise<Uint32Array> {
    return this.call({ op: 'allPids' });
  }

  export(includeIndex = true): Promise<ExportPayload> {
    return this.call<ExportPayload>({ op: 'export', includeIndex });
  }

  stats(): Promise<WorkerStats> {
    return this.call<WorkerStats>({ op: 'stats' });
  }

  resolveTags(names: string[]): Promise<{ ids: number[]; missing: string[] }> {
    return this.call({ op: 'resolveTags', names });
  }

  suggestTags(prefix: string, limit = 20): Promise<string[]> {
    return this.call<string[]>({ op: 'suggestTags', prefix, limit });
  }

  /** 子串/别名模糊匹配：返回命中的 tagId 与展示信息 */
  fuzzyTags(query: string, limit = 200): Promise<{
    tags: Array<{ id: number; name: string; aliases: string[]; count: number }>;
    ids: number[];
  }> {
    return this.call({ op: 'fuzzyTags', query, limit });
  }

  /** 连续覆盖带：最早/最新投稿时间 + 顶部 20 个 PID */
  boundary(): Promise<{ minCreatedAt: number; maxCreatedAt: number; topPids: number[] }> {
    return this.call({ op: 'boundary' });
  }

  setBookmarked(ids: number[], bookmarked: boolean): Promise<{ updated: number }> {
    return this.call({ op: 'setBookmarked', ids, bookmarked });
  }

  dispose(): void {
    this.worker.terminate();
  }
}
