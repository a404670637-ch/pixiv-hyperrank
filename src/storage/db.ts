// IndexedDB schema v2：
// - snapshot_parts：把热列 / 标签字典 / 倒排索引 / 元信息拆成独立记录（避免单条 128MB 上限）
// - wal：入库过程中的增量日志（小记录、顺序追加），暂停/完成/攒够 1 万条时压缩成完整快照
// 旧 v1 的 snapshots 记录继续保留读取（迁移用），写入时不再产生。

import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { CollectionMeta, EngineKind, TaskCheckpoint, WorkColdRow } from '../types';

export type SnapshotPartKind = 'hot' | 'dict' | 'index' | 'meta';

export interface SnapshotPart {
  key: string;
  collectionKey: string;
  part: SnapshotPartKind;
  data?: ArrayBuffer;
  count?: number;
  engines?: EngineKind[];
  updatedAt: number;
}

export interface WalRecord {
  id?: number;
  collectionKey: string;
  data: ArrayBuffer;
  count: number;
  createdAt: number;
}

/** 兼容旧 v1 的整包记录 */
export interface SnapshotBundle {
  key: string;
  snapshot: ArrayBuffer;
  dict: ArrayBuffer;
  index: ArrayBuffer;
  count: number;
  engines: EngineKind[];
  updatedAt: number;
}

export interface MetaEntry {
  key: string;
  value: unknown;
  updatedAt: number;
}

interface HrDB extends DBSchema {
  snapshots: {
    key: string;
    value: SnapshotBundle;
  };
  snapshot_parts: {
    key: string;
    value: SnapshotPart;
  };
  wal: {
    key: number;
    value: WalRecord;
    indexes: { byCollection: string };
  };
  works_cold: {
    key: number;
    value: WorkColdRow;
  };
  tasks: {
    key: string;
    value: TaskCheckpoint;
  };
  collections: {
    key: string;
    value: CollectionMeta;
  };
  meta: {
    key: string;
    value: MetaEntry;
  };
  keys: {
    key: string;
    value: CryptoKey;
  };
}

let dbPromise: Promise<IDBPDatabase<HrDB>> | null = null;

export function db(): Promise<IDBPDatabase<HrDB>> {
  if (!dbPromise) {
    dbPromise = openDB<HrDB>('pixiv-hyperrank', 2, {
      upgrade(database, oldVersion) {
        if (oldVersion < 1) {
          database.createObjectStore('snapshots', { keyPath: 'key' });
          database.createObjectStore('works_cold', { keyPath: 'id' });
          database.createObjectStore('tasks', { keyPath: 'key' });
          database.createObjectStore('collections', { keyPath: 'key' });
          database.createObjectStore('meta', { keyPath: 'key' });
          database.createObjectStore('keys');
        }
        if (oldVersion < 2) {
          database.createObjectStore('snapshot_parts', { keyPath: 'key' });
          const wal = database.createObjectStore('wal', { keyPath: 'id', autoIncrement: true });
          wal.createIndex('byCollection', 'collectionKey');
        }
      },
    });
  }
  return dbPromise;
}
