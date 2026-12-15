// 极致性能列式检索引擎：12 万条作品热索引约 4.5MB，筛选 + 排序 < 5ms。
// 原始设计由 Gemini 提供，这里补齐了类型、批量写入、flag 更新与边界处理。

import { WorkFlags, type SortMode } from '../types';

export interface QueryFilter {
  hideAI?: boolean;
  hideSuspectedAI?: boolean;
  hideBookmarked?: boolean;
  r18Mode?: 'all' | 'safe' | 'r18';
  minBookmarks?: number;
  minWidth?: number;
  minHeight?: number;
  orientation?: 'all' | 'landscape' | 'portrait' | 'square';
  dateStart?: number;
  dateEnd?: number;
  singlePageOnly?: boolean;
  includeTagIds?: number[];
  excludeTagIds?: number[];
  /** 组内 OR、组间 AND */
  includeTagGroups?: number[][];
  excludeTagGroups?: number[][];
  blockedUserIds?: Set<number>;
  /** 全局标签屏蔽的行位图（由 Worker 缓存，查询期只做按位检查） */
  globalExcludeBits?: Uint32Array;
  /** 收藏夹视图 scope：只放行置 1 的行（null/undefined 表示不限） */
  scopeAllowedBits?: Uint32Array;
  /** 收藏夹视图 scope：跳过置 1 的行（removed/private/已分组等） */
  scopeExcludedBits?: Uint32Array;
  /** 关注新作视图：只放行这些画师（userId）；Set 存在但为空 → 0 条 */
  followAllowedUserIds?: Set<number> | null;
  /** 关注新作视图：排除这些画师（已取关/已分组等） */
  followExcludedUserIds?: Set<number> | null;
  sortMode: SortMode;
  maxPerArtist?: number;
  bayesianPriorC?: number;
  bayesianGlobalRate?: number;
}

export interface QueryResult {
  indices: Uint32Array;
  ids: Uint32Array;
  totalMatched: number;
  /** 整个集合里收藏数未补全的行数（引擎 A 列表数据） */
  unenrichedTotal: number;
  /** 本次结果中收藏数未补全的 PID（已按折叠后的顺序） */
  unenrichedIds: Uint32Array;
  collapsedArtistCounts?: Map<number, number>;
  elapsedMs: number;
}

export interface UpsertRow {
  id: number;
  userId: number;
  bookmarks: number;
  views: number;
  createdAt: number;
  width: number;
  height: number;
  pageCount: number;
  flags: number;
}

const SNAPSHOT_MAGIC = 0x50585343; // 'PXSC'
const SNAPSHOT_VERSION = 1;
const HEADER_BYTES = 12;

function permuteU32(src: Uint32Array, order: Uint32Array, n: number, capacity: number): Uint32Array {
  const out = new Uint32Array(capacity);
  for (let r = 0; r < n; r++) out[r] = src[order[r]];
  return out;
}
function permuteU16(src: Uint16Array, order: Uint32Array, n: number, capacity: number): Uint16Array {
  const out = new Uint16Array(capacity);
  for (let r = 0; r < n; r++) out[r] = src[order[r]];
  return out;
}
function permuteU8(src: Uint8Array, order: Uint32Array, n: number, capacity: number): Uint8Array {
  const out = new Uint8Array(capacity);
  for (let r = 0; r < n; r++) out[r] = src[order[r]];
  return out;
}

export class ColumnarEngine {
  public capacity: number;
  public count = 0;
  /** 收藏数未补全的行数（O(1) 维护，避免每次查询全表扫描） */
  public unenrichedCount = 0;

  // 核心列式内存（每行 28 Bytes 数据 + 4 Bytes 对齐，12 万行 ≈ 3.4 MB）
  public ids: Uint32Array;
  public userIds: Uint32Array;
  public bookmarks: Uint32Array;
  public views: Uint32Array;
  public createdAt: Uint32Array;
  public width: Uint16Array;
  public height: Uint16Array;
  public pageCount: Uint16Array;
  public flags: Uint8Array;

  // 派生分数缓冲区（Float32 与 Uint32 共享同一 ArrayBuffer，用于 O(N) 基数排序）
  private scoreBuf: ArrayBuffer;
  private scoresF32: Float32Array;
  private scoresU32: Uint32Array;

  // 零 GC 预分配排序暂存区
  private matchBuf: Uint32Array;
  private scratchBuf: Uint32Array;
  private readonly radixCounts = new Uint32Array(256);
  // 标签组位图（组内 OR / 组间 AND），容量随引擎扩容
  private includeBits: Uint32Array;
  private includeTmp: Uint32Array;
  private excludeBits: Uint32Array;
  /** 时间衰减分母按“天”预计算，避免对 12 万条逐条 Math.pow */
  private decayTable: Float32Array | null = null;

  // PID -> 行号映射（O(1) 增量更新/合并）
  public readonly pidToRow = new Map<number, number>();

  constructor(initialCapacity = 16384) {
    this.capacity = Math.max(16, initialCapacity);
    this.ids = new Uint32Array(this.capacity);
    this.userIds = new Uint32Array(this.capacity);
    this.bookmarks = new Uint32Array(this.capacity);
    this.views = new Uint32Array(this.capacity);
    this.createdAt = new Uint32Array(this.capacity);
    this.width = new Uint16Array(this.capacity);
    this.height = new Uint16Array(this.capacity);
    this.pageCount = new Uint16Array(this.capacity);
    this.flags = new Uint8Array(this.capacity);

    this.scoreBuf = new ArrayBuffer(this.capacity * 4);
    this.scoresF32 = new Float32Array(this.scoreBuf);
    this.scoresU32 = new Uint32Array(this.scoreBuf);

    this.matchBuf = new Uint32Array(this.capacity);
    this.scratchBuf = new Uint32Array(this.capacity);

    const words = (this.capacity + 31) >>> 5;
    this.includeBits = new Uint32Array(words);
    this.includeTmp = new Uint32Array(words);
    this.excludeBits = new Uint32Array(words);
  }

  public ensureCapacity(needed: number): void {
    if (needed <= this.capacity) return;
    let nextCap = this.capacity;
    while (nextCap < needed) nextCap *= 2;

    const growU32 = (old: Uint32Array) => {
      const n = new Uint32Array(nextCap);
      n.set(old);
      return n;
    };
    const growU16 = (old: Uint16Array) => {
      const n = new Uint16Array(nextCap);
      n.set(old);
      return n;
    };
    const growU8 = (old: Uint8Array) => {
      const n = new Uint8Array(nextCap);
      n.set(old);
      return n;
    };

    this.ids = growU32(this.ids);
    this.userIds = growU32(this.userIds);
    this.bookmarks = growU32(this.bookmarks);
    this.views = growU32(this.views);
    this.createdAt = growU32(this.createdAt);
    this.width = growU16(this.width);
    this.height = growU16(this.height);
    this.pageCount = growU16(this.pageCount);
    this.flags = growU8(this.flags);

    this.scoreBuf = new ArrayBuffer(nextCap * 4);
    this.scoresF32 = new Float32Array(this.scoreBuf);
    this.scoresU32 = new Uint32Array(this.scoreBuf);

    this.matchBuf = new Uint32Array(nextCap);
    this.scratchBuf = new Uint32Array(nextCap);
    const words = (nextCap + 31) >>> 5;
    this.includeBits = new Uint32Array(words);
    this.includeTmp = new Uint32Array(words);
    this.excludeBits = new Uint32Array(words);
    this.capacity = nextCap;
  }

  /** 插入或覆盖更新单条作品热数据，返回行号（兼容旧签名）。 */
  public upsert(
    id: number,
    userId: number,
    bookmarks: number,
    views: number,
    createdAt: number,
    width: number,
    height: number,
    pageCount: number,
    flags: number,
  ): number {
    return this.upsertEx({ id, userId, bookmarks, views, createdAt, width, height, pageCount, flags }).row;
  }

  /** 同 upsert，但额外告知是否新行 / 已有行热字段是否变化（供 WAL 只记脏行）。 */
  public upsertEx(r: UpsertRow): { row: number; isNew: boolean; changed: boolean } {
    let row = this.pidToRow.get(r.id);
    let isNew = false;
    if (row === undefined) {
      row = this.count++;
      this.ensureCapacity(this.count);
      this.pidToRow.set(r.id, row);
      this.ids[row] = r.id;
      isNew = true;
    }
    const prevUserId = this.userIds[row];
    const prevBookmarks = this.bookmarks[row];
    const prevViews = this.views[row];
    const prevCreatedAt = this.createdAt[row];
    const prevWidth = this.width[row];
    const prevHeight = this.height[row];
    const prevPageCount = this.pageCount[row];
    const prevFlags = this.flags[row];

    // 引擎 A 的列表记录带 STATS_UNENRICHED 位、收藏数为 0；不要让它们覆盖已经补全过的行。
    const incomingUnenriched = (r.flags & WorkFlags.STATS_UNENRICHED) !== 0;
    const keepStats = !isNew && (prevFlags & WorkFlags.STATS_UNENRICHED) === 0 && incomingUnenriched;

    this.userIds[row] = r.userId;
    if (!keepStats) {
      // 保护已有精确收藏数不被列表接口的 0 覆盖
      if (r.bookmarks > 0 || this.bookmarks[row] === 0) this.bookmarks[row] = r.bookmarks;
      if (r.views > 0 || this.views[row] === 0) this.views[row] = r.views;
    }
    this.createdAt[row] = r.createdAt;
    this.width[row] = Math.min(65535, Math.max(0, r.width)) >>> 0;
    this.height[row] = Math.min(65535, Math.max(0, r.height)) >>> 0;
    this.pageCount[row] = Math.min(65535, Math.max(0, r.pageCount)) >>> 0;
    // 详情刷新时并不知道“当前用户是否已收藏”，保留已有的 IS_BOOKMARKED 位。
    // keepStats 时也不要把已补全的 STATS_UNENRICHED 位重新打开。
    const keepBookmarked = this.flags[row] & WorkFlags.IS_BOOKMARKED;
    const incomingFlags = keepStats ? r.flags & ~WorkFlags.STATS_UNENRICHED : r.flags;
    const nextFlags = (incomingFlags & ~WorkFlags.IS_BOOKMARKED) | keepBookmarked;
    this.flags[row] = nextFlags;
    const wasUnenriched = (prevFlags & WorkFlags.STATS_UNENRICHED) !== 0;
    const isUnenriched = (nextFlags & WorkFlags.STATS_UNENRICHED) !== 0;
    if (isUnenriched && !wasUnenriched) this.unenrichedCount++;
    else if (!isUnenriched && wasUnenriched) this.unenrichedCount--;

    const changed =
      !isNew &&
      (prevUserId !== this.userIds[row] ||
        prevBookmarks !== this.bookmarks[row] ||
        prevViews !== this.views[row] ||
        prevCreatedAt !== this.createdAt[row] ||
        prevWidth !== this.width[row] ||
        prevHeight !== this.height[row] ||
        prevPageCount !== this.pageCount[row] ||
        prevFlags !== this.flags[row]);
    return { row, isNew, changed };
  }

  /** 已存在则只更新热度等字段（增量刷新用）。 */
  public has(id: number): boolean {
    return this.pidToRow.has(id);
  }

  public rowOf(id: number): number | undefined {
    return this.pidToRow.get(id);
  }

  public setFlag(row: number, flag: number, on: boolean): void {
    if (row < 0 || row >= this.count) return;
    this.flags[row] = on ? this.flags[row] | flag : this.flags[row] & ~flag;
  }

  public clear(): void {
    this.count = 0;
    this.unenrichedCount = 0;
    this.pidToRow.clear();
    this.ids.fill(0);
    this.userIds.fill(0);
    this.bookmarks.fill(0);
    this.views.fill(0);
    this.createdAt.fill(0);
    this.width.fill(0);
    this.height.fill(0);
    this.pageCount.fill(0);
    this.flags.fill(0);
  }

  /**
   * 压缩前按投稿时间降序物理重排所有热列，返回 oldRow -> newRow 映射。
   * 好处：并列收藏数时天然按“时间新→旧”排；倒排/热列共享同一行号，查询无需额外比较。
   */
  public reorderByCreatedAtDesc(): Uint32Array {
    const n = this.count;
    const oldToNew = new Uint32Array(n);
    if (n === 0) return oldToNew;
    const order = new Uint32Array(n);
    for (let i = 0; i < n; i++) order[i] = i;
    // 稳定排序：createdAt 相同保持原行号顺序
    order.sort((a, b) => this.createdAt[b] - this.createdAt[a]);
    for (let newRow = 0; newRow < n; newRow++) oldToNew[order[newRow]] = newRow;
    const cap = this.capacity;
    this.ids = permuteU32(this.ids, order, n, cap);
    this.userIds = permuteU32(this.userIds, order, n, cap);
    this.bookmarks = permuteU32(this.bookmarks, order, n, cap);
    this.views = permuteU32(this.views, order, n, cap);
    this.createdAt = permuteU32(this.createdAt, order, n, cap);
    this.width = permuteU16(this.width, order, n, cap);
    this.height = permuteU16(this.height, order, n, cap);
    this.pageCount = permuteU16(this.pageCount, order, n, cap);
    this.flags = permuteU8(this.flags, order, n, cap);
    this.pidToRow.clear();
    for (let r = 0; r < n; r++) this.pidToRow.set(this.ids[r], r);
    return oldToNew;
  }

  /** 导出二进制快照，直接存入 IndexedDB（零 JSON 序列化开销）。 */
  public exportSnapshot(): ArrayBuffer {
    const n = this.count;
    const totalBytes = HEADER_BYTES + n * 28;
    const buf = new ArrayBuffer(totalBytes);
    const header = new Uint32Array(buf, 0, 3);
    header[0] = SNAPSHOT_MAGIC;
    header[1] = SNAPSHOT_VERSION;
    header[2] = n;

    let offset = HEADER_BYTES;
    const writeU32 = (src: Uint32Array) => {
      new Uint32Array(buf, offset, n).set(src.subarray(0, n));
      offset += n * 4;
    };
    const writeU16 = (src: Uint16Array) => {
      new Uint16Array(buf, offset, n).set(src.subarray(0, n));
      offset += n * 2;
    };

    writeU32(this.ids);
    writeU32(this.userIds);
    writeU32(this.bookmarks);
    writeU32(this.views);
    writeU32(this.createdAt);
    writeU16(this.width);
    writeU16(this.height);
    writeU16(this.pageCount);
    new Uint8Array(buf, offset, n).set(this.flags.subarray(0, n));
    return buf;
  }

  /** 从二进制快照毫秒级恢复整个列式索引。 */
  public importSnapshot(buf: ArrayBuffer): void {
    if (buf.byteLength < HEADER_BYTES) throw new Error('snapshot too small');
    const header = new Uint32Array(buf, 0, 3);
    if (header[0] !== SNAPSHOT_MAGIC) throw new Error('Invalid snapshot magic');
    if (header[1] !== SNAPSHOT_VERSION) throw new Error(`Unsupported snapshot version ${header[1]}`);
    const n = header[2];
    const expected = HEADER_BYTES + n * 28;
    if (buf.byteLength < expected) throw new Error('snapshot truncated');

    this.ensureCapacity(n);
    this.count = n;
    this.pidToRow.clear();

    let offset = HEADER_BYTES;
    const readU32 = (dst: Uint32Array) => {
      dst.set(new Uint32Array(buf, offset, n));
      offset += n * 4;
    };
    const readU16 = (dst: Uint16Array) => {
      dst.set(new Uint16Array(buf, offset, n));
      offset += n * 2;
    };

    readU32(this.ids);
    readU32(this.userIds);
    readU32(this.bookmarks);
    readU32(this.views);
    readU32(this.createdAt);
    readU16(this.width);
    readU16(this.height);
    readU16(this.pageCount);
    this.flags.set(new Uint8Array(buf, offset, n));
    this.unenrichedCount = 0;
    for (let i = 0; i < n; i++) {
      this.pidToRow.set(this.ids[i], i);
      if ((this.flags[i] & WorkFlags.STATS_UNENRICHED) !== 0) this.unenrichedCount++;
    }
  }

  /** 主查询入口：过滤 + O(N) 基数排序 + 可选单画师折叠。 */
  public query(filter: QueryFilter, tagIndex?: { listOf(id: number): Uint32Array | undefined }): QueryResult {
    const t0 = now();
    const n = this.count;

    if (n === 0) {
      return {
        indices: new Uint32Array(0),
        ids: new Uint32Array(0),
        totalMatched: 0,
        unenrichedTotal: 0,
        unenrichedIds: new Uint32Array(0),
        elapsedMs: 0,
      };
    }
    const unenrichedTotal = this.unenrichedCount;

    // 1. 位掩码禁止项
    let forbiddenMask = 0;
    if (filter.hideAI) forbiddenMask |= WorkFlags.IS_AI;
    if (filter.hideSuspectedAI) forbiddenMask |= WorkFlags.IS_SUSPECTED_AI;
    if (filter.hideBookmarked) forbiddenMask |= WorkFlags.IS_BOOKMARKED;
    if (filter.r18Mode === 'safe') forbiddenMask |= WorkFlags.IS_R18;
    const requireMask = filter.r18Mode === 'r18' ? WorkFlags.IS_R18 : 0;

    // 2. 标签组：组内 OR（位图并集），组间 AND（位与）
    const includeGroups = filter.includeTagGroups?.length
      ? filter.includeTagGroups
      : filter.includeTagIds && filter.includeTagIds.length > 0
        ? [filter.includeTagIds]
        : [];
    const excludeGroups = filter.excludeTagGroups?.length
      ? filter.excludeTagGroups
      : filter.excludeTagIds && filter.excludeTagIds.length > 0
        ? [filter.excludeTagIds]
        : [];

    const words = (n + 31) >>> 5;
    const empty = () => ({
      indices: new Uint32Array(0),
      ids: new Uint32Array(0),
      totalMatched: 0,
      unenrichedTotal,
      unenrichedIds: new Uint32Array(0),
      elapsedMs: now() - t0,
    });

    let hasInclude = false;
    if (includeGroups.length > 0) {
      if (!tagIndex) return empty();
      hasInclude = true;
      let first = true;
      for (const group of includeGroups) {
        const target = first ? this.includeBits : this.includeTmp;
        target.fill(0, 0, words);
        let any = 0;
        for (const tid of group) {
          const list = tagIndex.listOf(tid);
          if (!list) continue;
          for (let i = 0; i < list.length; i++) {
            const r = list[i];
            if (r >= n) continue;
            target[r >>> 5] |= 1 << (r & 31);
            any = 1;
          }
        }
        if (!any) return empty();
        if (!first) {
          let anySet = 0;
          for (let w = 0; w < words; w++) {
            const v = this.includeBits[w] & this.includeTmp[w];
            this.includeBits[w] = v;
            anySet |= v;
          }
          if (!anySet) return empty();
        }
        first = false;
      }
    }

    let hasExclude = false;
    if (excludeGroups.length > 0 && tagIndex) {
      hasExclude = true;
      this.excludeBits.fill(0, 0, words);
      for (const group of excludeGroups) {
        for (const tid of group) {
          const list = tagIndex.listOf(tid);
          if (!list) continue;
          for (let i = 0; i < list.length; i++) {
            const r = list[i];
            if (r >= n) continue;
            this.excludeBits[r >>> 5] |= 1 << (r & 31);
          }
        }
      }
    }

    const minBm = filter.minBookmarks ?? 0;
    const minW = filter.minWidth ?? 0;
    const minH = filter.minHeight ?? 0;
    const dStart = filter.dateStart ?? 0;
    const dEnd = filter.dateEnd && filter.dateEnd > 0 ? filter.dateEnd : 0xffffffff;
    const orient = filter.orientation ?? 'all';
    const singleOnly = !!filter.singlePageOnly;
    const blockedUsers = filter.blockedUserIds && filter.blockedUserIds.size > 0 ? filter.blockedUserIds : null;
    const globalExclude = filter.globalExcludeBits && filter.globalExcludeBits.length > 0 ? filter.globalExcludeBits : null;
    const scopeAllowed = filter.scopeAllowedBits && filter.scopeAllowedBits.length > 0 ? filter.scopeAllowedBits : null;
    const scopeExcluded = filter.scopeExcludedBits && filter.scopeExcludedBits.length > 0 ? filter.scopeExcludedBits : null;
    const followAllowed = filter.followAllowedUserIds ?? null;
    const followExcluded = filter.followExcludedUserIds ?? null;

    // 4. 紧凑循环过滤（无对象分配）；无 scope 时走无额外分支的快路径
    let matchCount = 0;
    let matchedUnenriched = 0;
    if (!scopeAllowed && !scopeExcluded && !followAllowed && !followExcluded) {
      for (let r = 0; r < n; r++) {
        if (hasInclude && (this.includeBits[r >>> 5] & (1 << (r & 31))) === 0) continue;
        if (hasExclude && (this.excludeBits[r >>> 5] & (1 << (r & 31))) !== 0) continue;
        if (globalExclude) {
          const word = r >>> 5;
          if (word < globalExclude.length && (globalExclude[word] & (1 << (r & 31))) !== 0) continue;
        }

        const f = this.flags[r];
        if ((f & forbiddenMask) !== 0) continue;
        if ((f & requireMask) !== requireMask) continue;
        if (minBm > 0 && (f & WorkFlags.STATS_UNENRICHED) !== 0) continue;
        if (this.bookmarks[r] < minBm) continue;

        const ts = this.createdAt[r];
        if (ts < dStart || ts > dEnd) continue;

        const w = this.width[r];
        const h = this.height[r];
        if (w < minW || h < minH) continue;
        if (orient === 'landscape' && w <= h) continue;
        if (orient === 'portrait' && h <= w) continue;
        if (orient === 'square' && Math.abs(w - h) > Math.max(w, h) * 0.08) continue;

        if (singleOnly && this.pageCount[r] > 1) continue;
        if (blockedUsers && blockedUsers.has(this.userIds[r])) continue;

        this.matchBuf[matchCount++] = r;
        if ((f & WorkFlags.STATS_UNENRICHED) !== 0) matchedUnenriched++;
      }
    } else {
      for (let r = 0; r < n; r++) {
        const word = r >>> 5;
        const bit = 1 << (r & 31);
        if (scopeAllowed && (word >= scopeAllowed.length || (scopeAllowed[word] & bit) === 0)) continue;
        if (scopeExcluded && word < scopeExcluded.length && (scopeExcluded[word] & bit) !== 0) continue;
        if (followAllowed && !followAllowed.has(this.userIds[r])) continue;
        if (followExcluded && followExcluded.has(this.userIds[r])) continue;
        if (hasInclude && (this.includeBits[word] & bit) === 0) continue;
        if (hasExclude && (this.excludeBits[word] & bit) !== 0) continue;
        if (globalExclude && word < globalExclude.length && (globalExclude[word] & bit) !== 0) continue;

        const f = this.flags[r];
        if ((f & forbiddenMask) !== 0) continue;
        if ((f & requireMask) !== requireMask) continue;
        if (minBm > 0 && (f & WorkFlags.STATS_UNENRICHED) !== 0) continue;
        if (this.bookmarks[r] < minBm) continue;

        const ts = this.createdAt[r];
        if (ts < dStart || ts > dEnd) continue;

        const w = this.width[r];
        const h = this.height[r];
        if (w < minW || h < minH) continue;
        if (orient === 'landscape' && w <= h) continue;
        if (orient === 'portrait' && h <= w) continue;
        if (orient === 'square' && Math.abs(w - h) > Math.max(w, h) * 0.08) continue;

        if (singleOnly && this.pageCount[r] > 1) continue;
        if (blockedUsers && blockedUsers.has(this.userIds[r])) continue;

        this.matchBuf[matchCount++] = r;
        if ((f & WorkFlags.STATS_UNENRICHED) !== 0) matchedUnenriched++;
      }
    }

    // 5. 决定排序键（非负 Float32 按位直接复用 Uint32 基数排序）
    let sortKeys: Uint32Array;
    if (filter.sortMode === 'bookmarks') {
      sortKeys = this.bookmarks;
    } else if (filter.sortMode === 'views') {
      sortKeys = this.views;
    } else if (filter.sortMode === 'date') {
      sortKeys = this.createdAt;
    } else if (filter.sortMode === 'bayesian_rate') {
      const C = filter.bayesianPriorC ?? 500;
      const prior = C * (filter.bayesianGlobalRate ?? 0.08);
      for (let i = 0; i < matchCount; i++) {
        const r = this.matchBuf[i];
        const v = this.views[r];
        const b = this.bookmarks[r];
        this.scoresF32[r] = v > 0 ? (b + prior) / (v + C) : 0;
      }
      sortKeys = this.scoresU32;
    } else {
      // hot_decay：收藏数随时间衰减（半衰期约 180 天）
      const nowSec = Math.floor(Date.now() / 1000);
      const table = this.getDecayTable();
      for (let i = 0; i < matchCount; i++) {
        const r = this.matchBuf[i];
        const age = Math.max(0, nowSec - this.createdAt[r]);
        let day = (age / 86400) | 0;
        if (day >= table.length) day = table.length - 1;
        this.scoresF32[r] = (this.bookmarks[r] + 1) / table[day];
      }
      sortKeys = this.scoresU32;
    }

    // 6. 零 GC 间接基数排序（严格降序）。
    // 引擎 A 未补全收藏数的行不能按 0 参与人气排序，先分区：已补全在前，未补全按时间倒序垫后。
    let sorted: Uint32Array;
    if (filter.sortMode !== 'date' && matchedUnenriched > 0) {
      const un = new Uint32Array(matchCount);
      let enrichedCount = 0;
      let unCount = 0;
      for (let i = 0; i < matchCount; i++) {
        const r = this.matchBuf[i];
        if ((this.flags[r] & WorkFlags.STATS_UNENRICHED) !== 0) un[unCount++] = r;
        else this.matchBuf[enrichedCount++] = r;
      }
      if (unCount === 0) {
        sorted = this.radixSortDesc(this.matchBuf, matchCount, sortKeys);
      } else if (enrichedCount === 0) {
        const slice = un.subarray(0, unCount);
        slice.sort((a, b) => this.createdAt[b] - this.createdAt[a]);
        sorted = slice;
      } else {
        const enrichedSorted = this.radixSortDesc(this.matchBuf, enrichedCount, sortKeys);
        const slice = un.subarray(0, unCount);
        slice.sort((a, b) => this.createdAt[b] - this.createdAt[a]);
        const combined = new Uint32Array(matchCount);
        combined.set(enrichedSorted.subarray(0, enrichedCount));
        combined.set(slice, enrichedCount);
        sorted = combined;
      }
    } else {
      sorted = this.radixSortDesc(this.matchBuf, matchCount, sortKeys);
    }

    // 7. 可选 O(N) 单画师折叠
    let finalCount = matchCount;
    let finalRows = sorted;
    let collapsedArtistCounts: Map<number, number> | undefined;

    if (filter.maxPerArtist && filter.maxPerArtist > 0) {
      const limit = filter.maxPerArtist;
      const artistSeen = new Map<number, number>();
      collapsedArtistCounts = new Map<number, number>();
      const out = new Uint32Array(matchCount);
      let kept = 0;
      for (let i = 0; i < matchCount; i++) {
        const r = sorted[i];
        const uid = this.userIds[r];
        const seen = artistSeen.get(uid) ?? 0;
        if (seen < limit) {
          artistSeen.set(uid, seen + 1);
          out[kept++] = r;
        } else {
          collapsedArtistCounts.set(uid, (collapsedArtistCounts.get(uid) ?? 0) + 1);
        }
      }
      finalRows = out.subarray(0, kept);
      finalCount = kept;
    }

    // 8. 复制结果供 postMessage Transferable 零拷贝发回主线程
    const outIndices = new Uint32Array(finalCount);
    const outIds = new Uint32Array(finalCount);
    let unenrichedIds = new Uint32Array(0);
    if (matchedUnenriched > 0) {
      const buf = new Uint32Array(finalCount);
      let unenrichedKept = 0;
      for (let i = 0; i < finalCount; i++) {
        const r = finalRows[i];
        outIndices[i] = r;
        outIds[i] = this.ids[r];
        if ((this.flags[r] & WorkFlags.STATS_UNENRICHED) !== 0) buf[unenrichedKept++] = this.ids[r];
      }
      unenrichedIds = buf.subarray(0, unenrichedKept);
    } else {
      for (let i = 0; i < finalCount; i++) {
        const r = finalRows[i];
        outIndices[i] = r;
        outIds[i] = this.ids[r];
      }
    }

    return {
      indices: outIndices,
      ids: outIds,
      totalMatched: matchCount,
      unenrichedTotal,
      unenrichedIds,
      collapsedArtistCounts,
      elapsedMs: now() - t0,
    };
  }

  /** 预热/懒构建：d 天的衰减分母 = (1 + d/180)^1.35 */
  private getDecayTable(): Float32Array {
    if (this.decayTable) return this.decayTable;
    const size = 4096; // ~11 年
    const table = new Float32Array(size);
    for (let d = 0; d < size; d++) table[d] = Math.pow(1 + d / 180, 1.35);
    this.decayTable = table;
    return table;
  }

  /** 4-Pass 8-bit 间接基数排序（自动跳过全相同字节位，支持非负 Float32 位模式）。 */
  private radixSortDesc(indices: Uint32Array, count: number, values: Uint32Array): Uint32Array {
    if (count <= 1) return indices.subarray(0, count);
    let src = indices;
    let dst = this.scratchBuf;
    const counts = this.radixCounts;

    for (let shift = 0; shift < 32; shift += 8) {
      counts.fill(0);
      let singleBucket = false;

      for (let i = 0; i < count; i++) {
        const invKey = ~values[src[i]] >>> 0;
        const b = (invKey >>> shift) & 0xff;
        if (++counts[b] === count) singleBucket = true;
      }
      if (singleBucket) continue; // 该 8-bit 全相等，跳过本趟

      let sum = 0;
      for (let b = 0; b < 256; b++) {
        const c = counts[b];
        counts[b] = sum;
        sum += c;
      }
      for (let i = 0; i < count; i++) {
        const r = src[i];
        const invKey = ~values[r] >>> 0;
        dst[counts[(invKey >>> shift) & 0xff]++] = r;
      }
      const tmp = src;
      src = dst;
      dst = tmp;
    }
    return src.subarray(0, count);
  }
}

function intersectSortedU32(a: Uint32Array, b: Uint32Array): Uint32Array {
  const out = new Uint32Array(Math.min(a.length, b.length));
  let i = 0;
  let j = 0;
  let k = 0;
  while (i < a.length && j < b.length) {
    const va = a[i];
    const vb = b[j];
    if (va === vb) {
      out[k++] = va;
      i++;
      j++;
    } else if (va < vb) i++;
    else j++;
  }
  return out.subarray(0, k);
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
