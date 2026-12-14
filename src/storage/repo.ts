// 存储仓库：对 db.ts 的薄封装，供 offscreen（写）与 gallery（读）共用。

import { db, type MetaEntry, type SnapshotBundle } from './db';
import type { CollectionMeta, TaskCheckpoint, WorkColdRow } from '../types';

export async function getCollections(): Promise<CollectionMeta[]> {
  const rows = await (await db()).getAll('collections');
  return rows.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getCollection(key: string): Promise<CollectionMeta | undefined> {
  return (await db()).get('collections', key);
}

export async function putCollection(c: CollectionMeta): Promise<void> {
  await (await db()).put('collections', c);
}

export async function deleteCollection(key: string): Promise<void> {
  const d = await db();
  const tx = d.transaction(['collections', 'snapshots', 'tasks', 'snapshot_parts'], 'readwrite');
  const parts = tx.objectStore('snapshot_parts');
  for (const part of ['hot', 'dict', 'index', 'meta'] as const) parts.delete(`${key}|${part}`);
  await Promise.all([
    tx.objectStore('collections').delete(key),
    tx.objectStore('snapshots').delete(key),
    tx.objectStore('tasks').delete(key),
    tx.done,
  ]);
  await clearWal(key);
}

export async function getSnapshot(key: string): Promise<SnapshotBundle | undefined> {
  return (await db()).get('snapshots', key);
}

export async function putSnapshot(bundle: SnapshotBundle): Promise<void> {
  await (await db()).put('snapshots', bundle);
}

// ---------------------------------------------------------------------------
// v2 快照分片 + WAL
// ---------------------------------------------------------------------------

export interface SnapshotData {
  hot: ArrayBuffer;
  dict: ArrayBuffer;
  index: ArrayBuffer;
  wal: ArrayBuffer[];
  count: number;
  engines: import('../types').EngineKind[];
}

function partKey(key: string, part: 'hot' | 'dict' | 'index' | 'meta'): string {
  return `${key}|${part}`;
}

/** 读取集合快照：优先读 v2 分片 + WAL；没有则回退旧 v1 整包。
 *  必须在一个 readonly 事务里读全部分片和 WAL：压缩是「写新分片 + 删旧 WAL」，
 *  分多次读可能在中间看到旧分片 + 已清空的 WAL，丢掉最后 1 万条。 */
export async function getSnapshotData(key: string): Promise<SnapshotData | null> {
  const d = await db();
  const tx = d.transaction(['snapshot_parts', 'wal', 'snapshots'], 'readonly');
  const parts = tx.objectStore('snapshot_parts');
  const metaP = parts.get(partKey(key, 'meta'));
  const hotP = parts.get(partKey(key, 'hot'));
  const dictP = parts.get(partKey(key, 'dict'));
  const indexP = parts.get(partKey(key, 'index'));
  const legacyP = tx.objectStore('snapshots').get(key);
  const walP = tx.objectStore('wal').index('byCollection').getAll(key);
  const [meta, hot, dict, index, legacy, walRows] = await Promise.all([
    metaP,
    hotP,
    dictP,
    indexP,
    legacyP,
    walP,
  ]);
  await tx.done;
  const wal = walRows.sort((a, b) => (a.id ?? 0) - (b.id ?? 0)).map((r) => r.data);
  if (meta) {
    return {
      hot: hot?.data ?? new ArrayBuffer(0),
      dict: dict?.data ?? new ArrayBuffer(0),
      index: index?.data ?? new ArrayBuffer(0),
      wal,
      count: meta.count ?? 0,
      engines: meta.engines ?? [],
    };
  }
  if (!legacy) return null;
  // v1 整包 + 尚未压缩的 WAL（升级后的第一次任务可能来不及写 v2 分片）
  return {
    hot: legacy.snapshot,
    dict: legacy.dict,
    index: legacy.index,
    wal,
    count: legacy.count,
    engines: legacy.engines,
  };
}

/** 当前集合最大 WAL 主键；压缩开始前记录，结束时只删除 <= watermark 的块。 */
export async function maxWalId(key: string): Promise<number> {
  const keys = await (await db()).getAllKeysFromIndex('wal', 'byCollection', key);
  let max = 0;
  for (const k of keys) if (typeof k === 'number' && k > max) max = k;
  return max;
}

/** 压缩写入：热列 / 字典 / 倒排 / 元信息 四条记录 + 删旧整包 + 删已覆盖的 WAL，
 *  全部放进同一个 readwrite 事务；watermark 须在导出快照之前记录，之后追加的 WAL 会保留。 */
export async function putSnapshotParts(
  key: string,
  data: { hot: ArrayBuffer; dict: ArrayBuffer; index: ArrayBuffer; count: number; engines: import('../types').EngineKind[] },
  watermarkWalId?: number,
): Promise<void> {
  const d = await db();
  const tx = d.transaction(['snapshot_parts', 'wal', 'snapshots'], 'readwrite');
  const now = Date.now();
  const parts = tx.objectStore('snapshot_parts');
  parts.put({ key: partKey(key, 'hot'), collectionKey: key, part: 'hot', data: data.hot, updatedAt: now });
  parts.put({ key: partKey(key, 'dict'), collectionKey: key, part: 'dict', data: data.dict, updatedAt: now });
  parts.put({ key: partKey(key, 'index'), collectionKey: key, part: 'index', data: data.index, updatedAt: now });
  parts.put({
    key: partKey(key, 'meta'),
    collectionKey: key,
    part: 'meta',
    count: data.count,
    engines: data.engines,
    updatedAt: now,
  });
  tx.objectStore('snapshots').delete(key);
  const keys = await tx.objectStore('wal').index('byCollection').getAllKeys(key);
  const watermark = watermarkWalId ?? (keys.length ? Math.max(...keys) : 0);
  for (const k of keys) {
    if (typeof k === 'number' && k <= watermark) tx.objectStore('wal').delete(k);
  }
  await tx.done;
}

export async function appendWal(key: string, data: ArrayBuffer, count: number): Promise<void> {
  await (await db()).add('wal', { collectionKey: key, data, count, createdAt: Date.now() });
}

export async function readWal(key: string): Promise<ArrayBuffer[]> {
  const rows = await (await db()).getAllFromIndex('wal', 'byCollection', key);
  rows.sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  return rows.map((r) => r.data);
}

export async function clearWal(key: string): Promise<void> {
  const d = await db();
  const keys = await d.getAllKeysFromIndex('wal', 'byCollection', key);
  if (keys.length === 0) return;
  const tx = d.transaction('wal', 'readwrite');
  for (const k of keys) tx.store.delete(k);
  await tx.done;
}

export async function walStats(key: string): Promise<{ chunks: number; rows: number }> {
  const rows = await (await db()).getAllFromIndex('wal', 'byCollection', key);
  return { chunks: rows.length, rows: rows.reduce((n, r) => n + (r.count || 0), 0) };
}

export async function getColdRow(id: number): Promise<WorkColdRow | undefined> {
  return (await db()).get('works_cold', id);
}

/** 批量取冷数据（只用于当前视口 40~60 条，避免全量读出）。 */
export async function getColdRows(ids: readonly number[]): Promise<Map<number, WorkColdRow>> {
  const map = new Map<number, WorkColdRow>();
  if (ids.length === 0) return map;
  const d = await db();
  const tx = d.transaction('works_cold', 'readonly');
  const store = tx.store;
  const results = await Promise.all(ids.map((id) => store.get(id)));
  results.forEach((row, i) => {
    if (row) map.set(ids[i], row);
  });
  await tx.done;
  return map;
}

/** 写入冷数据。每批 300~800 条，单事务。 */
export async function putColdRows(rows: readonly WorkColdRow[]): Promise<void> {
  if (rows.length === 0) return;
  const d = await db();
  const tx = d.transaction('works_cold', 'readwrite');
  const store = tx.store;
  for (const row of rows) store.put(row);
  await tx.done;
}

export async function listTasks(): Promise<TaskCheckpoint[]> {
  return (await db()).getAll('tasks');
}

export async function getTask(key: string): Promise<TaskCheckpoint | undefined> {
  return (await db()).get('tasks', key);
}

export async function putTask(task: TaskCheckpoint): Promise<void> {
  await (await db()).put('tasks', task);
}

export async function deleteTask(key: string): Promise<void> {
  await (await db()).delete('tasks', key);
}

export async function getMeta<T>(key: string, fallback: T): Promise<T> {
  const entry = (await db()).get('meta', key);
  const row: MetaEntry | undefined = await entry;
  return row ? (row.value as T) : fallback;
}

export async function setMeta(key: string, value: unknown): Promise<void> {
  await (await db()).put('meta', { key, value, updatedAt: Date.now() });
}

export async function getBlockedUsers(): Promise<number[]> {
  return getMeta<number[]>('blockedUsers', []);
}

export async function setBlockedUsers(ids: number[]): Promise<void> {
  await setMeta('blockedUsers', [...new Set(ids)].sort((a, b) => a - b));
}
