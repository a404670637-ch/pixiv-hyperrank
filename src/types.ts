// 全局共享类型与消息协议。
// 这个文件被 background / offscreen / gallery / content / worker 同时引用，
// 只允许放类型与纯函数，不能有 DOM/Chrome 依赖。

export type EngineKind = 'web' | 'app';
/** 引擎 B 的两种策略：full=全量历史，essence=users入り 桶 + 近 90 天 */
export type EngineBMode = 'full' | 'essence';
/** 引擎 B 的同步动作：smart=顶部追新+底部深挖，top=仅追新，backfill=仅深挖，full=从头重扫 */
export type SyncAction = 'smart' | 'top' | 'backfill' | 'full';
export type CollectionKind = 'tag' | 'artist' | 'bookmarks' | 'follow_feed';

/** 建库搜索的匹配范围（对齐 Pixiv 搜索框的三档） */
export type SearchTarget = 'partial' | 'exact' | 'title_caption';

/** 规范化用户输入：全角空格→半角、折叠空白、去首尾空格。保留 OR / - / 括号等语法。 */
export function normalizeSearchQuery(raw: string): string {
  return raw.replace(/　/g, ' ').trim().replace(/\s+/g, ' ');
}

export interface CollectionRef {
  kind: CollectionKind;
  /** tag 文本（已规范化），或画师 userId 的字符串形式 */
  id: string;
  label: string;
  /** 仅 tag 使用；缺省=partial（兼容旧集合） */
  searchTarget?: SearchTarget;
}

export function collectionKeyOf(c: CollectionRef): string {
  const base = `${c.kind}:${c.id}`;
  if (c.kind === 'tag' && c.searchTarget && c.searchTarget !== 'partial') return `${base}::${c.searchTarget}`;
  return base;
}

/** 收藏夹镜像集合 key：bookmarks:<userId> */
export function bookmarkCollectionKey(userId: string | number): string {
  return `bookmarks:${String(userId)}`;
}

/** 关注新作归档集合 key：follow_feed:<userId> */
export function followFeedCollectionKey(userId: string | number): string {
  return `follow_feed:${String(userId)}`;
}

export function parseCollectionKey(key: string): CollectionRef | null {
  const i = key.indexOf(':');
  if (i <= 0) return null;
  const kind = key.slice(0, i);
  if (kind !== 'tag' && kind !== 'artist' && kind !== 'bookmarks' && kind !== 'follow_feed') return null;
  let id = key.slice(i + 1);
  if (kind === 'bookmarks') return { kind, id, label: '我的收藏夹' };
  if (kind === 'follow_feed') return { kind, id, label: '关注新作' };
  let searchTarget: SearchTarget | undefined;
  if (kind === 'tag') {
    for (const t of ['exact', 'title_caption'] as const) {
      const suffix = `::${t}`;
      if (id.endsWith(suffix)) {
        id = id.slice(0, -suffix.length);
        searchTarget = t;
        break;
      }
    }
  }
  return { kind, id, label: id, searchTarget };
}

/** 收藏夹镜像：单个流的翻页游标 */
export interface BookmarkStreamState {
  /** 下一页的 max_bookmark_id；null 表示从头或已无下一页 */
  cursor: string | null;
  /** 是否已完整触底 */
  exhausted: boolean;
  /** 上次顶部前 20 个可见 PID（用于追新判定/展示） */
  headAnchorPids: number[];
}

/** 收藏夹镜像元数据（存 meta.bookmarkMirrors，按账号 userId 索引） */
export interface BookmarkMirrorState {
  userId: number;
  userName?: string;
  includePrivate: boolean;
  publicStream: BookmarkStreamState;
  privateStream: BookmarkStreamState;
  /** 当前确认为私密收藏的 PID */
  privatePids: number[];
  /** 已在 Pixiv 取消收藏、等待完整对账物理清理的 PID（Worker 实时屏蔽） */
  removedPids: number[];
  lastTopSyncedAt: number;
  lastFullReconciledAt: number;
}

export interface BookmarkMirrorsStore {
  version: 1;
  byUser: Record<string, BookmarkMirrorState>;
}

/** 自定义分组（显式 PID 列表，多对多；存 meta.bookmarkGroups，按账号隔离） */
export interface BookmarkGroup {
  id: string;
  name: string;
  pids: number[];
  createdAt: number;
  updatedAt: number;
}

export interface BookmarkGroupsStore {
  version: 1;
  byUser: Record<string, BookmarkGroup[]>;
}

export type BookmarkVisibility = 'all' | 'public' | 'private';
export type BookmarkGroupMode = 'all' | 'ungrouped' | 'group';

/** 收藏夹视图的本地 scope（Worker 只在查询期转成行位图，不改快照格式） */
export interface BookmarkScope {
  visibility: BookmarkVisibility;
  groupMode: BookmarkGroupMode;
  removedPids: number[];
  privatePids: number[];
  groupPids?: number[];
  allGroupedPids?: number[];
}

/** 关注画师镜像：单个画师的本地记录（API 不返回 followedAt，orderIndex 为最近一次同步的次序） */
export interface FollowingArtistRecord {
  userId: number;
  userName: string;
  account?: string;
  avatarUrl?: string;
  restrict: 'public' | 'private';
  orderIndex: number;
  firstSeenAt: number;
  /** 软标记取关时间；存在表示已取关，重新关注时清除（分组归属保留） */
  unfollowedAt?: number;
}

/** 关注新作归档的增量水位线（存在 FollowingMirrorState.feedState） */
export interface FollowFeedState {
  verifiedHeadTs: number | null;
  headAnchorPids: number[];
  lastSyncedAt: number;
  lastFullRefreshAt: number;
  /** 中断断点：下一批要拉的 offset；null 表示无进行中的拉取 */
  pendingOffset: number | null;
  pendingHeadTs: number | null;
  pendingHeadPids: number[];
  /** 上次成功提交时的 includePrivate 值：false→true 时自动做一次完整窗口刷新，避免漏拉私密新作 */
  lastIncludePrivate?: boolean;
  /** 断点开始时间（ms）：offset 续跑超过 12 小时则丢弃断点从 0 重跑，避免漏掉暂停期间的新作 */
  pendingStartedAt?: number;
}

export interface FollowingMirrorState {
  userId: number;
  userName?: string;
  includePrivate: boolean;
  artists: FollowingArtistRecord[];
  lastSyncedAt: number;
  publicTruncated?: boolean;
  privateTruncated?: boolean;
  feedState?: FollowFeedState;
}

export interface FollowingMirrorsStore {
  version: 1;
  byUser: Record<string, FollowingMirrorState>;
}

/** 画师自定义分组（显式 userId 列表，天然多对多；按账号隔离） */
export interface ArtistGroup {
  id: string;
  name: string;
  userIds: number[];
  createdAt: number;
  updatedAt: number;
}

export interface ArtistGroupsStore {
  version: 1;
  byUser: Record<string, ArtistGroup[]>;
}

/** 关注新作视图的本地 scope（Worker 只在查询期按热列 userIds 过滤） */
export interface FollowFeedScope {
  allowedUserIds: number[] | null;
  excludedUserIds: number[] | null;
}

/** 本地观看历史：同一 PID 覆盖写入，viewedAt 取最近一次观看时间（UTC 毫秒）。 */
export interface ViewHistoryRecord {
  pid: number;
  viewedAt: number;
  viewCount: number;
  sourceCollectionKey?: string;
}

/** 全局本地屏蔽规则（跨所有集合生效；不删除已入库数据）。 */
export type MuteTagMatchMode = 'exact' | 'contains';

export interface MutedTagRule {
  /** 原始标签名/别名（比较时做 NFKC + 小写） */
  pattern: string;
  mode: MuteTagMatchMode;
  addedAt: number;
}

/** 预留：标题关键词屏蔽需要额外索引，本轮 UI 不提供。 */
export interface MutedKeywordRule {
  keyword: string;
  addedAt: number;
}

export interface MutedUserRule {
  userId: number;
  userName?: string;
  addedAt: number;
}

export interface MuteRules {
  version: 1;
  enabled: boolean;
  tags: MutedTagRule[];
  keywords: MutedKeywordRule[];
  users: MutedUserRule[];
}

export function emptyMuteRules(): MuteRules {
  return { version: 1, enabled: true, tags: [], keywords: [], users: [] };
}

/** 单条作品（冷热两用）：热字段进列式引擎，冷字段进 works_cold。 */
export interface WorkRecord {
  id: number;
  userId: number;
  userName: string;
  title: string;
  /** 缩略图 URL（i.pximg.net），由 DNR 规则补 Referer */
  thumbUrl: string;
  width: number;
  height: number;
  pageCount: number;
  bookmarks: number;
  views: number;
  /** Unix 秒 */
  createdAt: number;
  /** 0=插画 1=漫画 2=动图 */
  illustType: number;
  /** 0=全年龄 1=R18 2=R18G */
  xRestrict: number;
  isAI: boolean;
  suspectedAI: boolean;
  bookmarked: boolean;
  /** 引擎 A 列表数据：收藏/浏览数未补全（不是真实 0） */
  statsUnenriched?: boolean;
  tags: string[];
  /** 与 tags 平行的别名列表（官方 translated_name / Web tagTranslation） */
  aliases?: string[][];
}

export interface WorkColdRow {
  id: number;
  userId: number;
  userName: string;
  title: string;
  thumbUrl: string;
  width: number;
  height: number;
  pageCount: number;
  illustType: number;
  xRestrict: number;
  isAI: boolean;
  suspectedAI: boolean;
  bookmarked: boolean;
  createdAt: number;
  bookmarks: number;
  views: number;
  tagIds: number[];
}

export type TaskStatus = 'queued' | 'running' | 'paused' | 'done' | 'error' | 'cancelled';
export type TaskStage = 'listing' | 'details' | 'merging' | 'done';

export interface TaskCheckpoint {
  key: string;
  kind: CollectionKind;
  id: string;
  label: string;
  engine: EngineKind;
  /** 建库搜索匹配范围；旧任务缺省=partial */
  searchTarget?: SearchTarget;
  status: TaskStatus;
  stage: TaskStage;
  /** 引擎 B 的日期滑窗游标（YYYY-MM-DD），null 表示从最新开始 */
  cursorDate: string | null;
  offset: number;
  scanned: number;
  stored: number;
  /** 增量更新时撞到这个 PID 即停 */
  lastTopPid: number;
  message?: string;
  /** 引擎 B 策略（默认 full） */
  mode?: EngineBMode;
  /** 本次任务的同步动作 */
  syncAction?: SyncAction;
  /** 当前阶段：top=顶部追新，backfill=历史深挖，full=从头扫 */
  phase?: 'top' | 'backfill' | 'full';
  /** 已连续覆盖的顶部投稿时间（Unix 秒） */
  verifiedHeadTs?: number;
  /** 已连续覆盖的底部 JST 日期（YYYY-MM-DD） */
  verifiedFloorDate?: string;
  /** 上次顶部的前 20 个 PID 锚点 */
  headAnchorPids?: number[];
  /** 是否已确认挖到历史最早作品 */
  historyExhausted?: boolean;
  /** 上次完成近 7 天热度刷新的时间（Unix 秒） */
  lastHotRefreshAt?: number;
  /** 已入库作品中最老的 JST 日期（YYYY-MM-DD），用于终局验证 */
  lastSeenDate?: string;
  /** true=新一轮增量更新（撞到 lastTopPid 即停）；false=从断点续跑 */
  incremental?: boolean;
  /** essence 模式的阶段游标 */
  phaseIndex?: number;
  startedAt: number;
  updatedAt: number;
  /** AIMD 当前请求间隔（ms），供 UI 指示 */
  rateLimitMs?: number;
  /** 冷却剩余（ms） */
  cooldownMs?: number;
  /** 暂停原因：limit_reached=触达集合数量上限（可提高上限后继续） */
  pauseReason?: 'limit_reached' | 'budget_reached';
  /** 本轮已发出的请求数（含重试/探针），用于预算展示 */
  requests?: number;
  /** 引擎 A 第一页返回的总数，供 UI 估算详情补全耗时 */
  totalHint?: number;
  /** 收藏夹镜像：当前正在扫描的流 */
  activeStream?: 'public' | 'private';
  /** 收藏夹镜像：当前页的 max_bookmark_id 游标（仅展示/断点参考） */
  streamCursor?: string | null;
}

export interface CollectionMeta {
  key: string;
  kind: CollectionKind;
  id: string;
  label: string;
  /** 建库搜索匹配范围；旧集合缺省=partial */
  searchTarget?: SearchTarget;
  count: number;
  engines: EngineKind[];
  updatedAt: number;
  lastCompletedAt?: number;
  /** 单集合上限覆盖；null/undefined=跟随全局，0=本集合无上限 */
  maxWorksOverride?: number | null;
}

export interface Settings {
  defaultEngine: EngineKind;
  maxWorksPerCollection: number;
  /** 引擎 A 需要精确收藏数时最多补全多少条详情 */
  detailLimit: number;
  /** 利用同画师 AI 作品占比做疑似 AI 启发式 */
  aiHeuristic: boolean;
  /** 没有 pixiv 标签页时自动开一个后台标签页做同源代理 */
  autoRelayTab: boolean;
  /** 单轮最多发多少个请求（含重试与探针）；0 = 不限。触达后暂停并保留断点 */
  maxRequestsPerRun: number;
}

export const DEFAULT_SETTINGS: Settings = {
  defaultEngine: 'web',
  maxWorksPerCollection: 300_000,
  detailLimit: 300,
  aiHeuristic: true,
  autoRelayTab: true,
  maxRequestsPerRun: 2_500,
};

export type SortMode = 'bookmarks' | 'views' | 'date' | 'bayesian_rate' | 'hot_decay';

export interface GalleryFilter {
  hideAI: boolean;
  hideSuspectedAI: boolean;
  hideBookmarked: boolean;
  r18Mode: 'all' | 'safe' | 'r18';
  minBookmarks: number;
  minWidth: number;
  minHeight: number;
  orientation: 'all' | 'landscape' | 'portrait' | 'square';
  dateStart: number;
  dateEnd: number;
  singlePageOnly: boolean;
  includeTagIds: number[];
  excludeTagIds: number[];
  /** 包含标签组：组内 OR，组间 AND（支持“足”这种子串匹配展开的多个 tagId） */
  includeTagGroups?: number[][];
  excludeTagGroups?: number[][];
  /** 标签匹配模式：contains=子串包含（默认，贴近 Pixiv 搜索），exact=精确同名 */
  tagMatchMode?: 'contains' | 'exact';
  blockedUserIds: number[];
  sortMode: SortMode;
  maxPerArtist: number;
}

export const DEFAULT_FILTER: GalleryFilter = {
  hideAI: false,
  hideSuspectedAI: false,
  hideBookmarked: false,
  r18Mode: 'all',
  minBookmarks: 0,
  minWidth: 0,
  minHeight: 0,
  orientation: 'all',
  dateStart: 0,
  dateEnd: 0,
  singlePageOnly: false,
  includeTagIds: [],
  excludeTagIds: [],
  includeTagGroups: [],
  excludeTagGroups: [],
  tagMatchMode: 'contains',
  blockedUserIds: [],
  sortMode: 'bookmarks',
  maxPerArtist: 0,
};

export interface QueryResultLite {
  ids: Uint32Array;
  indices: Uint32Array;
  totalMatched: number;
  elapsedMs: number;
  /** 整个集合中收藏数未补全的行数 */
  unenrichedTotal?: number;
  /** 本次结果中收藏数未补全的 PID（UI 显示 ♥ —） */
  unenrichedIds?: Uint32Array;
  collapsed: Array<[number, number]>;
}

export interface AuthState {
  authorized: boolean;
  /** 遮罩后的 token 尾巴，仅用于 UI 展示 */
  tokenHint: string;
  expiresAt: number;
  source: 'oauth' | 'manual' | null;
  /** 当前授权账号（旧 token 首次读取时会刷新回填） */
  userId?: string;
  userName?: string;
}

export interface OAuthStatus {
  phase: 'idle' | 'waiting' | 'exchanging' | 'error';
  message?: string;
  userCodeUrl?: string;
}

// ---------------------------------------------------------------------------
// 消息协议：所有跨上下文消息都带 `hr` 前缀，避免和页面脚本冲突。
// ---------------------------------------------------------------------------

export type HrRequest =
  | { type: 'hr:open-gallery'; collection?: CollectionRef; engine?: EngineKind }
  | {
      type: 'hr:start-task';
      collection: CollectionRef;
      engine: EngineKind;
      mode?: EngineBMode;
      rescan?: boolean;
      action?: SyncAction;
      seed?: { headTs: number; floorDate: string; topPids: number[] };
    }
  | { type: 'hr:pause-task'; key: string }
  | { type: 'hr:resume-task'; key: string }
  | { type: 'hr:cancel-task'; key: string }
  | { type: 'hr:delete-collection'; key: string }
  | { type: 'hr:get-tasks' }
  | { type: 'hr:get-collections' }
  | { type: 'hr:get-settings' }
  | { type: 'hr:save-settings'; settings: Partial<Settings> }
  | { type: 'hr:get-auth' }
  | { type: 'hr:start-oauth' }
  | { type: 'hr:submit-callback'; url: string }
  | { type: 'hr:save-refresh-token'; token: string }
  | { type: 'hr:logout' }
  | { type: 'hr:bookmark'; illustId: number; bookmarked: boolean }
  | { type: 'hr:notify'; title: string; message: string }
  | { type: 'hr:relay-fetch'; path: string; init?: { method?: string; body?: string } }
  | { type: 'hr:ensure-offscreen' }
  | { type: 'hr:run-task'; task: TaskCheckpoint }
  | { type: 'hr:task-control'; action: 'pause' | 'resume' | 'cancel'; key: string }
  | { type: 'hr:task-list' };

export interface HrResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}

/** background/offscreen 主动广播的事件 */
export type HrEvent =
  | { type: 'hr:task-update'; task: TaskCheckpoint }
  | { type: 'hr:collection-update'; collection: CollectionMeta }
  | { type: 'hr:auth-update'; auth: AuthState }
  | { type: 'hr:bookmark-mirror-update'; userId: number }
  | { type: 'hr:oauth-status'; status: OAuthStatus }
  | { type: 'hr:toast'; level: 'info' | 'warn' | 'error'; message: string };

export function isHrRequest(msg: unknown): msg is HrRequest {
  return typeof msg === 'object' && msg !== null && typeof (msg as { type?: unknown }).type === 'string'
    && (msg as { type: string }).type.startsWith('hr:');
}

// 列式引擎的 flags 位
export enum WorkFlags {
  IS_AI = 1 << 0,
  IS_SUSPECTED_AI = 1 << 1,
  IS_R18 = 1 << 2,
  IS_BOOKMARKED = 1 << 3,
  IS_UGOIRA = 1 << 4,
  IS_MANGA = 1 << 5,
  /** 引擎 A 只拿到列表、收藏/浏览数尚未补全（不是 0） */
  STATS_UNENRICHED = 1 << 6,
}

export function computeFlags(
  w: Pick<WorkRecord, 'isAI' | 'suspectedAI' | 'xRestrict' | 'bookmarked' | 'illustType' | 'pageCount' | 'statsUnenriched'>,
): number {
  let f = 0;
  if (w.isAI) f |= WorkFlags.IS_AI;
  if (w.suspectedAI) f |= WorkFlags.IS_SUSPECTED_AI;
  if (w.xRestrict > 0) f |= WorkFlags.IS_R18;
  if (w.bookmarked) f |= WorkFlags.IS_BOOKMARKED;
  if (w.illustType === 2) f |= WorkFlags.IS_UGOIRA;
  if (w.illustType === 1 || w.pageCount > 1) f |= WorkFlags.IS_MANGA;
  if (w.statsUnenriched) f |= WorkFlags.STATS_UNENRICHED;
  return f;
}

export const AI_TAG_PATTERNS: RegExp[] = [
  /^ai$/i,
  /^aiイラスト$/i,
  /^ai生成$/i,
  /^aiart$/i,
  /novelai/i,
  /stable\s*diffusion/i,
  /midjourney/i,
  /^niji(?:journey)?$/i,
  /^ai作品$/i,
  /生成ai/i,
];

export function looksLikeAITag(tag: string): boolean {
  return AI_TAG_PATTERNS.some((re) => re.test(tag.trim()));
}
