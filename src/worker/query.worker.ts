// Query Web Worker：列式引擎与标签倒排索引全部住在 Worker 里，
// 主线程只拿 Transferable 的 Uint32Array（ids / indices），不参与过滤排序。

import { ColumnarEngine } from './columnar-engine';
import { TagIndex } from './tag-index';
import { computeFlags, emptyMuteRules, type BookmarkScope, type FollowFeedScope, type GalleryFilter, type MuteRules, type WorkRecord } from '../types';
import { tagMatchesMuteRule, workMutedByTagRules } from './mute-match';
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
  | { id: number; op: 'setMuteRules'; rules: MuteRules }
  | { id: number; op: 'fuzzyTags'; query: string; limit?: number }
  | { id: number; op: 'setBookmarkScope'; scope: BookmarkScope | null }
  | { id: number; op: 'hasPids'; ids: number[] }
  | { id: number; op: 'allPids' }
  | { id: number; op: 'setFollowScope'; scope: FollowFeedScope | null };

export interface WorkerStats {
  count: number;
  capacity: number;
  tagCount: number;
  hotBytes: number;
  tagIndexBytes: number;
}

const engine = new ColumnarEngine();
const tagIndex = new TagIndex();

// 全局本地屏蔽规则（Worker 侧缓存成行位图，查询期零扫描）
let muteRules: MuteRules = emptyMuteRules();
let mutedTagBits = new Uint32Array(0);
let mutedUserIds = new Set<number>();
let mutedTagCount = 0;
/** 收藏夹视图 scope（只在查询期从 PID 列表转成行位图，不改快照格式） */
let bookmarkScope: BookmarkScope | null = null;
/** 关注新作视图 scope（查询期按热列 userIds 过滤；空 allowed 必须得到 0 条） */
let followScope: FollowFeedScope | null = null;

function bookmarkScopeBits(): { allowed?: Uint32Array; excluded?: Uint32Array } {
  const s = bookmarkScope;
  if (!s) return {};
  const words = (engine.capacity + 31) >>> 5;
  const allowed = s.visibility === 'private' || s.groupMode === 'group' ? new Uint32Array(words) : undefined;
  const excluded = new Uint32Array(words);
  const setBit = (bits: Uint32Array, r: number) => {
    bits[r >>> 5] |= 1 << (r & 31);
  };
  const eachRow = (pids: number[] | undefined, fn: (r: number) => void) => {
    if (!pids) return;
    for (const p of pids) {
      const r = engine.rowOf(p);
      if (r !== undefined) fn(r);
    }
  };
  eachRow(s.removedPids, (r) => setBit(excluded, r));
  if (s.visibility === 'public') eachRow(s.privatePids, (r) => setBit(excluded, r));
  if (s.groupMode === 'ungrouped') eachRow(s.allGroupedPids, (r) => setBit(excluded, r));
  if (allowed) {
    if (s.visibility === 'private' && s.groupMode === 'group') {
      const groupRows = new Set<number>();
      eachRow(s.groupPids, (r) => groupRows.add(r));
      eachRow(s.privatePids, (r) => {
        if (groupRows.has(r)) setBit(allowed, r);
      });
    } else if (s.visibility === 'private') {
      eachRow(s.privatePids, (r) => setBit(allowed, r));
    } else if (s.groupMode === 'group') {
      eachRow(s.groupPids, (r) => setBit(allowed, r));
    }
  }
  return { allowed, excluded };
}

function ensureMuteBits(): void {
  const words = (engine.capacity + 31) >>> 5;
  if (mutedTagBits.length < words) {
    const next = new Uint32Array(words);
    next.set(mutedTagBits);
    mutedTagBits = next;
  }
}

/** 根据当前规则重建行号位图（load / 规则变化 / 压缩重排后调用）。 */
function rebuildMute(): void {
  mutedUserIds = new Set();
  mutedTagCount = 0;
  ensureMuteBits();
  mutedTagBits.fill(0);
  if (!muteRules.enabled) return;
  for (const u of muteRules.users) mutedUserIds.add(u.userId);
  const rules = muteRules.tags;
  if (rules.length === 0) return;
  const matched = new Set<number>();
  for (let id = 0; id < tagIndex.size; id++) {
    const name = tagIndex.names[id];
    const aliases = tagIndex.aliasList[id];
    for (const rule of rules) {
      if (tagMatchesMuteRule(name, aliases, rule)) {
        matched.add(id);
        break;
      }
    }
  }
  mutedTagCount = matched.size;
  for (const id of matched) {
    const list = tagIndex.listOf(id);
    if (!list) continue;
    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      if (r < engine.capacity) mutedTagBits[r >>> 5] |= 1 << (r & 31);
    }
  }
}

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
      rebuildMute();
      return { result: stats() };
    }
    case 'ingest': {
      let added = 0;
      const tagIdsPerWork: number[][] = [];
      const newIds: number[] = [];
      const changedIds: number[] = [];
      const newTaggedRows: Array<{ row: number; tags: string[]; aliases?: string[][] }> = [];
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
          if (muteRules.enabled && muteRules.tags.length > 0) {
            newTaggedRows.push({ row, tags: w.tags, aliases: w.aliases });
          }
        } else if (upsert.changed) {
          changedIds.push(w.id);
        }
      }
      tagIndex.finalize();
      // 增量行：按作品标签名/别名直接匹配规则，避免每次入库全量重建位图
      if (newTaggedRows.length > 0) {
        ensureMuteBits();
        for (const n of newTaggedRows) {
          if (workMutedByTagRules(n.tags, n.aliases, muteRules.tags)) {
            const r = n.row;
            if (r < engine.capacity) mutedTagBits[r >>> 5] |= 1 << (r & 31);
          }
        }
      }
      return { result: { added, newIds, changedIds, total: engine.count, tagCount: tagIndex.size, tagIds: tagIdsPerWork } };
    }
    case 'query': {
      const f = req.filter;
      ensureMuteBits();
      const blockedUserIds = new Set(f.blockedUserIds ?? []);
      if (muteRules.enabled) {
        for (const u of mutedUserIds) blockedUserIds.add(u);
      }
      const scopeBits = bookmarkScopeBits();
      const followAllowed =
        followScope && followScope.allowedUserIds !== null ? new Set(followScope.allowedUserIds) : null;
      const followExcluded =
        followScope && followScope.excludedUserIds !== null ? new Set(followScope.excludedUserIds) : null;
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
          blockedUserIds,
          globalExcludeBits: muteRules.enabled && muteRules.tags.length > 0 ? mutedTagBits : undefined,
          scopeAllowedBits: scopeBits.allowed,
          scopeExcludedBits: scopeBits.excluded,
          followAllowedUserIds: followAllowed,
          followExcludedUserIds: followExcluded,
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
        // 物理重排后行号全变，全局屏蔽位图必须重建
        rebuildMute();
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
      rebuildMute();
      return { result: { ok: true } };
    }
    case 'setMuteRules': {
      muteRules = req.rules && req.rules.version === 1 ? req.rules : emptyMuteRules();
      rebuildMute();
      return { result: { mutedTags: mutedTagCount, mutedUsers: mutedUserIds.size } };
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
    case 'setBookmarkScope': {
      bookmarkScope = req.scope;
      return { result: { set: !!bookmarkScope } };
    }
    case 'setFollowScope': {
      followScope = req.scope;
      return { result: { set: !!followScope } };
    }
    case 'hasPids': {
      return { result: req.ids.map((id) => engine.rowOf(id) !== undefined) };
    }
    case 'allPids': {
      const copy = new Uint32Array(engine.count);
      copy.set(engine.ids.subarray(0, engine.count));
      return { result: copy, transfer: [copy.buffer] };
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
