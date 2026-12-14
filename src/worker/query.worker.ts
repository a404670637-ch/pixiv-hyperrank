// Query Web Worker：列式引擎与标签倒排索引全部住在 Worker 里，
// 主线程只拿 Transferable 的 Uint32Array（ids / indices），不参与过滤排序。

import { ColumnarEngine } from './columnar-engine';
import { TagIndex } from './tag-index';
import { computeFlags, type GalleryFilter, type WorkRecord } from '../types';
import { decodeWalChunk } from './wal';

export type WorkerOp =
  | { id: number; op: 'load'; snapshot?: ArrayBuffer; dict?: ArrayBuffer; index?: ArrayBuffer; wal?: ArrayBuffer[] }
  | { id: number; op: 'ingest'; works: WorkRecord[] }
  | { id: number; op: 'query'; filter: GalleryFilter }
  | { id: number; op: 'export'; includeIndex: boolean }
  | { id: number; op: 'stats' }
  | { id: number; op: 'resolveTags'; names: string[] }
  | { id: number; op: 'suggestTags'; prefix: string; limit?: number }
  | { id: number; op: 'setBookmarked'; ids: number[]; bookmarked: boolean }
  | { id: number; op: 'clear' }
  | { id: number; op: 'boundary' }
  | { id: number; op: 'fuzzyTags'; query: string; limit?: number };

export interface WorkerStats {
  count: number;
  capacity: number;
  tagCount: number;
  hotBytes: number;
  tagIndexBytes: number;
}

const engine = new ColumnarEngine();
const tagIndex = new TagIndex();

const ctx = self as unknown as {
  onmessage: ((e: MessageEvent) => void) | null;
  postMessage: (msg: unknown, transfer?: Transferable[]) => void;
};

function stats(): WorkerStats {
  let tagIndexBytes = 0;
  // 粗略估算：每行 4 字节 + 每条记录 8 字节
  tagIndex.finalize();
  for (let i = 0; i < tagIndex.size; i++) {
    const list = tagIndex.listOf(i);
    if (list) tagIndexBytes += list.byteLength + 8;
  }
  return {
    count: engine.count,
    capacity: engine.capacity,
    tagCount: tagIndex.size,
    hotBytes: engine.capacity * 28,
    tagIndexBytes,
  };
}

function handle(req: WorkerOp): { result: unknown; transfer?: Transferable[] } {
  switch (req.op) {
    case 'load': {
      engine.clear();
      tagIndex.clear();
      if (req.snapshot && req.snapshot.byteLength > 0) engine.importSnapshot(req.snapshot);
      if (req.dict && req.dict.byteLength > 0) tagIndex.importDict(req.dict);
      if (req.index && req.index.byteLength > 0) tagIndex.importIndex(req.index);
      // 回放上次压缩之后的增量：快照可能落后最多 1 万条，靠 WAL 补齐。
      if (req.wal && req.wal.length > 0) {
        for (const chunk of req.wal) {
          for (const w of decodeWalChunk(chunk)) {
            const upsert = engine.upsertEx({
              id: w.id,
              userId: w.userId,
              bookmarks: w.bookmarks,
              views: w.views,
              createdAt: w.createdAt,
              width: w.width,
              height: w.height,
              pageCount: w.pageCount,
              flags: w.flags,
            });
            const ids = w.tags.map((t) => {
              const id = tagIndex.idOf(t.name);
              if (t.aliases.length > 0) tagIndex.addAliases(id, t.aliases);
              return id;
            });
            if (upsert.isNew) tagIndex.addRow(upsert.row, ids);
          }
        }
        tagIndex.finalize();
      }
      return { result: stats() };
    }
    case 'ingest': {
      let added = 0;
      const tagIdsPerWork: number[][] = [];
      const newIds: number[] = [];
      const changedIds: number[] = [];
      for (const w of req.works) {
        const upsert = engine.upsertEx({
          id: w.id,
          userId: w.userId,
          bookmarks: w.bookmarks,
          views: w.views,
          createdAt: w.createdAt,
          width: w.width,
          height: w.height,
          pageCount: w.pageCount,
          flags: computeFlags(w),
        });
        const { row, isNew } = upsert;
        const ids = w.tags.map((t) => tagIndex.idOf(t));
        tagIdsPerWork.push(ids);
        if (w.aliases) {
          for (let k = 0; k < ids.length; k++) {
            const al = w.aliases[k];
            if (al && al.length > 0) tagIndex.addAliases(ids[k], al);
          }
        }
        if (isNew) {
          added++;
          newIds.push(w.id);
          tagIndex.addRow(row, ids);
        } else if (upsert.changed) {
          changedIds.push(w.id);
        }
      }
      tagIndex.finalize();
      return { result: { added, newIds, changedIds, total: engine.count, tagCount: tagIndex.size, tagIds: tagIdsPerWork } };
    }
    case 'query': {
      const f = req.filter;
      const result = engine.query(
        {
          hideAI: f.hideAI,
          hideSuspectedAI: f.hideSuspectedAI,
          hideBookmarked: f.hideBookmarked,
          r18Mode: f.r18Mode,
          minBookmarks: f.minBookmarks,
          minWidth: f.minWidth,
          minHeight: f.minHeight,
          orientation: f.orientation,
          dateStart: f.dateStart,
          dateEnd: f.dateEnd,
          singlePageOnly: f.singlePageOnly,
          includeTagIds: f.includeTagIds,
          excludeTagIds: f.excludeTagIds,
          includeTagGroups: f.includeTagGroups,
          excludeTagGroups: f.excludeTagGroups,
          blockedUserIds: new Set(f.blockedUserIds ?? []),
          sortMode: f.sortMode,
          maxPerArtist: f.maxPerArtist,
        },
        tagIndex,
      );
      const collapsed = result.collapsedArtistCounts
        ? [...result.collapsedArtistCounts.entries()]
        : [];
      return {
        result: {
          ids: result.ids,
          indices: result.indices,
          totalMatched: result.totalMatched,
          unenrichedTotal: result.unenrichedTotal,
          unenrichedIds: result.unenrichedIds,
          elapsedMs: result.elapsedMs,
          collapsed,
        },
        transfer: [result.ids.buffer, result.indices.buffer, result.unenrichedIds.buffer],
      };
    }
    case 'export': {
      // 压缩时按投稿时间降序物理重排热列与倒排，并列热度自动按时间新→旧。
      if (req.includeIndex && engine.count > 0) {
        const oldToNew = engine.reorderByCreatedAtDesc();
        tagIndex.remapRows(oldToNew);
      }
      const snapshot = engine.exportSnapshot();
      const dict = tagIndex.exportDict();
      const index = req.includeIndex ? tagIndex.exportIndex() : undefined;
      const transfer: Transferable[] = [snapshot, dict];
      if (index) transfer.push(index);
      return { result: { snapshot, dict, index, stats: stats() }, transfer };
    }
    case 'stats':
      return { result: stats() };
    case 'resolveTags': {
      const ids = tagIndex.findIds(req.names);
      const missing = req.names.filter((_, i) => tagIndex.idOfNoCreate(req.names[i]) === undefined);
      return { result: { ids, missing } };
    }
    case 'suggestTags':
      return { result: tagIndex.suggest(req.prefix, req.limit ?? 20) };
    case 'setBookmarked': {
      const idSet = new Set(req.ids);
      for (const id of idSet) {
        const row = engine.rowOf(id);
        if (row !== undefined) engine.setFlag(row, 4, req.bookmarked); // WorkFlags.IS_BOOKMARKED
      }
      return { result: { updated: idSet.size } };
    }
    case 'clear': {
      engine.clear();
      tagIndex.clear();
      return { result: { ok: true } };
    }
    case 'fuzzyTags': {
      const tags = tagIndex.fuzzy(req.query, req.limit ?? 200);
      return { result: { tags, ids: tags.map((t) => t.id) } };
    }
    case 'boundary': {
      // 供 Smart Sync 计算连续覆盖带：最早/最新投稿时间 + 顶部 20 个 PID
      let min = 0xffffffff;
      let max = 0;
      const top: Array<{ id: number; ts: number }> = [];
      const n = engine.count;
      for (let i = 0; i < n; i++) {
        const ts = engine.createdAt[i];
        if (!ts) continue;
        if (ts < min) min = ts;
        if (ts > max) max = ts;
        if (top.length < 20) {
          top.push({ id: engine.ids[i], ts });
          top.sort((a, b) => b.ts - a.ts);
        } else if (ts > top[top.length - 1].ts) {
          top[top.length - 1] = { id: engine.ids[i], ts };
          top.sort((a, b) => b.ts - a.ts);
        }
      }
      return {
        result: {
          minCreatedAt: min === 0xffffffff ? 0 : min,
          maxCreatedAt: max,
          topPids: top.map((t) => t.id),
        },
      };
    }
    default:
      throw new Error(`unknown op ${(req as { op: string }).op}`);
  }
}

ctx.onmessage = (e: MessageEvent) => {
  const req = e.data as WorkerOp;
  const { id } = req;
  try {
    const { result, transfer } = handle(req);
    ctx.postMessage({ id, ok: true, result }, transfer);
  } catch (err) {
    ctx.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
