// 个人配置/资产 JSON 备份：只导出规则、清单、分组与观看记录；
// 严禁导出 OAuth token、Cookie、密码、任务断点、快照/WAL/作品冷数据。
// 导入不升 IDB 版本、不触发任何网络请求。

import { db } from './db';
import { getCollections, getMeta } from './repo';
import { getSettings } from './settings';
import { loadMuteRules } from './mute-rules';
import { loadSearchHistory, SEARCH_HISTORY_LIMIT, type SearchHistoryItem } from './search-history';
import { loadFilterPresets, FILTER_PRESET_LIMIT, type FilterPreset, type PortableFilterSnapshot } from './filter-presets';
import { emptyBookmarkMirror } from './bookmark-mirror';
import { emptyFollowingMirror } from './following';
import { flushViewHistory, VIEW_HISTORY_RETENTION_MS } from './view-history';
import {
  DEFAULT_SETTINGS,
  parseCollectionKey,
  type ArtistGroup,
  type BookmarkGroup,
  type BookmarkGroupsStore,
  type BookmarkMirrorsStore,
  type CollectionMeta,
  type FollowingMirrorsStore,
  type ArtistGroupsStore,
  type MuteRules,
  type SearchTarget,
  type Settings,
  type ViewHistoryRecord,
} from '../types';

export const BACKUP_MAGIC = 'pixiv-hyperrank-backup';
export const BACKUP_SCHEMA_VERSION = 1;
export const BACKUP_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const BACKUP_VIEW_HISTORY_MAX = 200_000;

export type BackupSectionKey =
  | 'settings'
  | 'collections'
  | 'searchHistory'
  | 'filterPresets'
  | 'muteRules'
  | 'bookmarks'
  | 'following'
  | 'viewHistory';

export const ALL_BACKUP_SECTIONS: BackupSectionKey[] = [
  'settings',
  'collections',
  'searchHistory',
  'filterPresets',
  'muteRules',
  'bookmarks',
  'following',
  'viewHistory',
];

export interface BackupCollectionEntry {
  key: string;
  kind: 'tag' | 'artist';
  label: string;
  searchTarget?: SearchTarget;
  maxWorksOverride?: number | null;
}

export interface CompactViewHistoryBackup {
  sources: string[];
  /** [pid, viewedAtMs, viewCount, sourceIdx(-1 表示无)] */
  rows: Array<[number, number, number, number]>;
}

export interface BackupBookmarksSection {
  prefsByUser: Record<string, { userName?: string; includePrivate: boolean }>;
  groupsByUser: Record<string, BookmarkGroup[]>;
}

export interface BackupFollowingSection {
  prefsByUser: Record<string, { userName?: string; includePrivate: boolean }>;
  groupsByUser: Record<string, ArtistGroup[]>;
  artistNameHints?: Record<string, string>;
}

export interface HyperRankBackupV1 {
  magic: typeof BACKUP_MAGIC;
  schemaVersion: 1;
  appVersion: string;
  exportedAt: number;
  includedSections: BackupSectionKey[];
  accounts: Array<{ userId: number; userName?: string }>;
  data: {
    settings?: Partial<Settings>;
    collections?: BackupCollectionEntry[];
    searchHistory?: SearchHistoryItem[];
    filterPresets?: FilterPreset[];
    muteRules?: MuteRules;
    bookmarks?: BackupBookmarksSection;
    following?: BackupFollowingSection;
    viewHistory?: CompactViewHistoryBackup;
  };
}

// ---------------------------------------------------------------------------
// 敏感字段防泄漏守卫
// ---------------------------------------------------------------------------

const SECRET_KEY_RE = /token|cookie|password|secret|verifier|authorization/i;

export function assertNoSecrets(value: unknown, path = ''): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assertNoSecrets(value[i], `${path}[${i}]`);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(k)) {
      throw new Error(`备份包含敏感字段：${path ? `${path}.` : ''}${k}`);
    }
    assertNoSecrets(v, `${path ? `${path}.` : ''}${k}`);
  }
}

// ---------------------------------------------------------------------------
// 浏览历史紧凑编解码
// ---------------------------------------------------------------------------

export function encodeViewHistoryRecords(records: ViewHistoryRecord[], nowMs = Date.now()): CompactViewHistoryBackup {
  const since = nowMs - VIEW_HISTORY_RETENTION_MS;
  const valid = records
    .filter((r) => r && Number.isFinite(r.pid) && r.pid > 0 && r.viewedAt >= since)
    .sort((a, b) => b.viewedAt - a.viewedAt)
    .slice(0, BACKUP_VIEW_HISTORY_MAX);
  const sources: string[] = [];
  const sourceIdx = new Map<string, number>();
  const rows: Array<[number, number, number, number]> = [];
  for (const r of valid) {
    let idx = -1;
    if (r.sourceCollectionKey) {
      const found = sourceIdx.get(r.sourceCollectionKey);
      if (found === undefined) {
        idx = sources.length;
        sources.push(r.sourceCollectionKey);
        sourceIdx.set(r.sourceCollectionKey, idx);
      } else idx = found;
    }
    rows.push([r.pid, r.viewedAt, Math.max(1, r.viewCount || 1), idx]);
  }
  return { sources, rows };
}

export function decodeViewHistoryBackup(vh: CompactViewHistoryBackup | undefined, nowMs = Date.now()): ViewHistoryRecord[] {
  if (!vh || !Array.isArray(vh.rows)) return [];
  const since = nowMs - VIEW_HISTORY_RETENTION_MS;
  const sources = Array.isArray(vh.sources) ? vh.sources : [];
  const out: ViewHistoryRecord[] = [];
  const seen = new Set<number>();
  for (const row of vh.rows) {
    if (!Array.isArray(row) || row.length < 4) continue;
    const [pid, viewedAt, viewCount, srcIdx] = row;
    if (!Number.isFinite(pid) || pid <= 0 || !Number.isFinite(viewedAt) || viewedAt < since) continue;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const sourceCollectionKey =
      Number.isInteger(srcIdx) && srcIdx >= 0 && srcIdx < sources.length ? sources[srcIdx] : undefined;
    out.push({ pid, viewedAt, viewCount: Math.max(1, Math.floor(viewCount) || 1), sourceCollectionKey });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 导出
// ---------------------------------------------------------------------------

function pickSettings(s: Settings): Partial<Settings> {
  return {
    defaultEngine: s.defaultEngine === 'app' ? 'app' : 'web',
    maxWorksPerCollection: Math.max(0, Number(s.maxWorksPerCollection) || 0),
    detailLimit: Math.max(0, Number(s.detailLimit) || 0),
    aiHeuristic: !!s.aiHeuristic,
    autoRelayTab: !!s.autoRelayTab,
    maxRequestsPerRun: Math.max(0, Number(s.maxRequestsPerRun) || 0),
  };
}

function sanitizeBookmarkGroups(x: unknown): BookmarkGroup[] {
  if (!Array.isArray(x)) return [];
  const out: BookmarkGroup[] = [];
  for (const raw of x) {
    if (!raw || typeof raw !== 'object') continue;
    const g = raw as Partial<BookmarkGroup>;
    if (typeof g.id !== 'string' || typeof g.name !== 'string') continue;
    out.push({
      id: g.id,
      name: g.name,
      pids: Array.isArray(g.pids)
        ? [...new Set(g.pids.filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0))]
        : [],
      createdAt: typeof g.createdAt === 'number' ? g.createdAt : 0,
      updatedAt: typeof g.updatedAt === 'number' ? g.updatedAt : 0,
    });
  }
  return out;
}

function sanitizeArtistGroups(x: unknown): ArtistGroup[] {
  if (!Array.isArray(x)) return [];
  const out: ArtistGroup[] = [];
  for (const raw of x) {
    if (!raw || typeof raw !== 'object') continue;
    const g = raw as Partial<ArtistGroup>;
    if (typeof g.id !== 'string' || typeof g.name !== 'string') continue;
    out.push({
      id: g.id,
      name: g.name,
      userIds: Array.isArray(g.userIds)
        ? [...new Set(g.userIds.filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0))]
        : [],
      createdAt: typeof g.createdAt === 'number' ? g.createdAt : 0,
      updatedAt: typeof g.updatedAt === 'number' ? g.updatedAt : 0,
    });
  }
  return out;
}

export async function exportBackupSnapshot(opts: {
  sections?: BackupSectionKey[];
  appVersion?: string;
  nowMs?: number;
} = {}): Promise<HyperRankBackupV1> {
  const now = opts.nowMs ?? Date.now();
  const requested = new Set(opts.sections ?? ALL_BACKUP_SECTIONS);
  const sections = ALL_BACKUP_SECTIONS.filter((s) => requested.has(s));
  const data: HyperRankBackupV1['data'] = {};
  const accountsMap = new Map<number, string | undefined>();

  if (requested.has('settings')) {
    data.settings = pickSettings(await getSettings());
  }
  if (requested.has('collections')) {
    const cols = await getCollections();
    data.collections = cols
      .filter((c) => c.kind === 'tag' || c.kind === 'artist')
      .map((c) => {
        const entry: BackupCollectionEntry = { key: c.key, kind: c.kind as 'tag' | 'artist', label: c.label };
        if (c.searchTarget) entry.searchTarget = c.searchTarget;
        if (c.maxWorksOverride !== undefined) entry.maxWorksOverride = c.maxWorksOverride;
        return entry;
      });
  }
  if (requested.has('searchHistory')) {
    data.searchHistory = await loadSearchHistory();
  }
  if (requested.has('filterPresets')) {
    data.filterPresets = await loadFilterPresets();
  }
  if (requested.has('muteRules')) {
    data.muteRules = await loadMuteRules();
  }
  if (requested.has('bookmarks')) {
    const mirrors = await getMeta<BookmarkMirrorsStore | null>('bookmarkMirrors', null);
    const prefsByUser: BackupBookmarksSection['prefsByUser'] = {};
    for (const [uid, m] of Object.entries(mirrors?.byUser ?? {})) {
      prefsByUser[uid] = { userName: m.userName, includePrivate: m.includePrivate };
      if (m.userName) accountsMap.set(Number(uid), m.userName);
      else if (!accountsMap.has(Number(uid))) accountsMap.set(Number(uid), undefined);
    }
    const groupStore = await getMeta<BookmarkGroupsStore | null>('bookmarkGroups', null);
    const groupsByUser: Record<string, BookmarkGroup[]> = {};
    for (const [uid, groups] of Object.entries(groupStore?.byUser ?? {})) {
      const clean = sanitizeBookmarkGroups(groups);
      if (clean.length > 0) groupsByUser[uid] = clean;
    }
    data.bookmarks = { prefsByUser, groupsByUser };
  }
  if (requested.has('following')) {
    const mirrors = await getMeta<FollowingMirrorsStore | null>('followingMirrors', null);
    const prefsByUser: BackupFollowingSection['prefsByUser'] = {};
    const hints: Record<string, string> = {};
    for (const [uid, m] of Object.entries(mirrors?.byUser ?? {})) {
      prefsByUser[uid] = { userName: m.userName, includePrivate: m.includePrivate };
      if (m.userName) accountsMap.set(Number(uid), m.userName);
      else if (!accountsMap.has(Number(uid))) accountsMap.set(Number(uid), undefined);
      for (const a of m.artists ?? []) if (a.userName) hints[String(a.userId)] = a.userName;
    }
    const groupStore = await getMeta<ArtistGroupsStore | null>('artistGroups', null);
    const groupsByUser: Record<string, ArtistGroup[]> = {};
    for (const [uid, groups] of Object.entries(groupStore?.byUser ?? {})) {
      const clean = sanitizeArtistGroups(groups);
      if (clean.length > 0) groupsByUser[uid] = clean;
    }
    const usedHints: Record<string, string> = {};
    for (const groups of Object.values(groupsByUser)) {
      for (const g of groups) {
        for (const id of g.userIds) {
          if (hints[String(id)]) usedHints[String(id)] = hints[String(id)];
        }
      }
    }
    data.following = { prefsByUser, groupsByUser, artistNameHints: usedHints };
  }
  if (requested.has('viewHistory')) {
    await flushViewHistory(); // 防抖缓冲里刚点开的记录必须先落盘再导出
    const d = await db();
    const all = await d.getAll('view_history');
    data.viewHistory = encodeViewHistoryRecords(all as ViewHistoryRecord[], now);
  }

  const accounts = [...accountsMap.entries()].map(([userId, userName]) => ({ userId, userName }));
  const backup: HyperRankBackupV1 = {
    magic: BACKUP_MAGIC,
    schemaVersion: 1,
    appVersion: opts.appVersion ?? '0.0.0',
    exportedAt: now,
    includedSections: sections,
    accounts,
    data,
  };
  assertNoSecrets(backup);
  return backup;
}

// ---------------------------------------------------------------------------
// 校验与清洗
// ---------------------------------------------------------------------------

export interface BackupValidationResult {
  ok: boolean;
  error?: string;
  backup?: HyperRankBackupV1;
  warnings: string[];
}

function isObj(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === 'object' && !Array.isArray(x);
}

function sanitizeSettings(x: unknown): Partial<Settings> {
  if (!isObj(x)) return {};
  const out: Partial<Settings> = {};
  if (x.defaultEngine === 'web' || x.defaultEngine === 'app') out.defaultEngine = x.defaultEngine;
  for (const k of ['maxWorksPerCollection', 'detailLimit', 'maxRequestsPerRun'] as const) {
    if (typeof x[k] === 'number' && Number.isFinite(x[k])) out[k] = Math.max(0, Math.floor(x[k] as number));
  }
  if (typeof x.aiHeuristic === 'boolean') out.aiHeuristic = x.aiHeuristic;
  if (typeof x.autoRelayTab === 'boolean') out.autoRelayTab = x.autoRelayTab;
  return out;
}

function sanitizeSearchItem(x: unknown): SearchHistoryItem | null {
  if (!isObj(x)) return null;
  if (x.kind !== 'tag' && x.kind !== 'artist') return null;
  if (typeof x.rawQuery !== 'string' || !x.rawQuery.trim() || typeof x.key !== 'string') return null;
  if (!x.key.startsWith(`${x.kind}:`)) return null;
  const target =
    x.searchTarget === 'exact' || x.searchTarget === 'title_caption' || x.searchTarget === 'partial'
      ? x.searchTarget
      : undefined;
  return {
    key: x.key,
    kind: x.kind,
    rawQuery: x.rawQuery,
    normalizedQuery: typeof x.normalizedQuery === 'string' ? x.normalizedQuery : x.rawQuery,
    searchTarget: x.kind === 'tag' ? target ?? 'partial' : undefined,
    label: typeof x.label === 'string' ? x.label : undefined,
    lastUsedAt: typeof x.lastUsedAt === 'number' && Number.isFinite(x.lastUsedAt) ? x.lastUsedAt : 0,
    useCount: typeof x.useCount === 'number' && Number.isFinite(x.useCount) ? Math.max(1, Math.floor(x.useCount)) : 1,
  };
}

function sanitizePresetFilter(x: unknown): PortableFilterSnapshot | null {
  if (!isObj(x)) return null;
  const mode = x.tagMatchMode === 'exact' ? 'exact' : 'contains';
  const terms = (v: unknown): Array<{ pattern: string; mode: 'exact' | 'contains' }> =>
    Array.isArray(v)
      ? v
          .filter((t): t is { pattern: string; mode?: unknown } => isObj(t) && typeof (t as { pattern?: unknown }).pattern === 'string')
          .map((t) => ({
            pattern: t.pattern,
            mode: t.mode === 'exact' ? 'exact' : 'contains',
          }))
      : [];
  const dateSpecRaw = isObj(x.dateSpec) ? x.dateSpec : { kind: 'none' };
  let dateSpec: PortableFilterSnapshot['dateSpec'] = { kind: 'none' };
  if (dateSpecRaw.kind === 'relative' && typeof dateSpecRaw.days === 'number') {
    dateSpec = { kind: 'relative', days: Math.max(0, Math.floor(dateSpecRaw.days)) };
  } else if (dateSpecRaw.kind === 'absolute') {
    dateSpec = {
      kind: 'absolute',
      startSec: typeof dateSpecRaw.startSec === 'number' ? dateSpecRaw.startSec : undefined,
      endSec: typeof dateSpecRaw.endSec === 'number' ? dateSpecRaw.endSec : undefined,
    };
  }
  const sortModes = ['bookmarks', 'views', 'date', 'bayesian_rate', 'hot_decay'];
  const sortMode = typeof x.sortMode === 'string' && sortModes.includes(x.sortMode) ? (x.sortMode as PortableFilterSnapshot['sortMode']) : 'bookmarks';
  return {
    sortMode,
    hideAI: !!x.hideAI,
    hideSuspectedAI: !!x.hideSuspectedAI,
    hideBookmarked: !!x.hideBookmarked,
    r18Mode: x.r18Mode === 'safe' || x.r18Mode === 'r18' ? x.r18Mode : 'all',
    minBookmarks: typeof x.minBookmarks === 'number' ? Math.max(0, x.minBookmarks) : 0,
    minWidth: typeof x.minWidth === 'number' ? Math.max(0, x.minWidth) : 0,
    minHeight: typeof x.minHeight === 'number' ? Math.max(0, x.minHeight) : 0,
    orientation:
      x.orientation === 'landscape' || x.orientation === 'portrait' || x.orientation === 'square' ? x.orientation : 'all',
    singlePageOnly: !!x.singlePageOnly,
    maxPerArtist: typeof x.maxPerArtist === 'number' ? Math.max(0, x.maxPerArtist) : 0,
    tagMatchMode: mode,
    dateSpec,
    includeTags: terms(x.includeTags),
    excludeTags: terms(x.excludeTags),
  };
}

function sanitizePreset(x: unknown): FilterPreset | null {
  if (!isObj(x)) return null;
  if (typeof x.id !== 'string' || typeof x.name !== 'string') return null;
  const filter = sanitizePresetFilter(x.filter);
  if (!filter) return null;
  return {
    id: x.id,
    name: x.name,
    filter,
    createdAt: typeof x.createdAt === 'number' ? x.createdAt : 0,
    updatedAt: typeof x.updatedAt === 'number' ? x.updatedAt : 0,
  };
}

function sanitizeMute(x: unknown): MuteRules | null {
  if (!isObj(x)) return null;
  const tags = Array.isArray(x.tags)
    ? x.tags
        .filter((t): t is { pattern: string; mode?: unknown; addedAt?: unknown } => isObj(t) && typeof (t as { pattern?: unknown }).pattern === 'string' && (t as { pattern: string }).pattern.trim().length > 0)
        .map((t) => ({
          pattern: t.pattern,
          mode: t.mode === 'contains' ? ('contains' as const) : ('exact' as const),
          addedAt: typeof t.addedAt === 'number' ? t.addedAt : 0,
        }))
    : [];
  const users = Array.isArray(x.users)
    ? x.users
        .filter((u): u is { userId: number; userName?: unknown; addedAt?: unknown } => isObj(u) && typeof (u as { userId?: unknown }).userId === 'number' && Number.isFinite((u as { userId: number }).userId) && (u as { userId: number }).userId > 0)
        .map((u) => ({
          userId: u.userId,
          userName: typeof u.userName === 'string' ? u.userName : undefined,
          addedAt: typeof u.addedAt === 'number' ? u.addedAt : 0,
        }))
    : [];
  const keywords = Array.isArray(x.keywords)
    ? x.keywords
        .filter((k): k is { keyword: string; addedAt?: unknown } => isObj(k) && typeof (k as { keyword?: unknown }).keyword === 'string' && (k as { keyword: string }).keyword.trim().length > 0)
        .map((k) => ({ keyword: k.keyword, addedAt: typeof k.addedAt === 'number' ? k.addedAt : 0 }))
    : [];
  return { version: 1, enabled: x.enabled !== false, tags, users, keywords };
}

function sanitizePrefs(x: unknown): Record<string, { userName?: string; includePrivate: boolean }> {
  if (!isObj(x)) return {};
  const out: Record<string, { userName?: string; includePrivate: boolean }> = {};
  for (const [uid, p] of Object.entries(x)) {
    if (!/^\d+$/.test(uid) || !isObj(p)) continue;
    out[uid] = {
      userName: typeof p.userName === 'string' ? p.userName : undefined,
      includePrivate: p.includePrivate !== false,
    };
  }
  return out;
}

export function validateBackupPayload(
  raw: unknown,
  opts: { nowMs?: number } = {},
): BackupValidationResult {
  const warnings: string[] = [];
  if (!isObj(raw)) return { ok: false, error: '备份文件内容不是有效的 JSON 对象', warnings };
  if (raw.magic !== BACKUP_MAGIC) return { ok: false, error: '不是 Pixiv HyperRank 备份文件（magic 不匹配）', warnings };
  const ver = raw.schemaVersion;
  if (typeof ver !== 'number' || !Number.isFinite(ver)) return { ok: false, error: '备份缺少有效的 schemaVersion', warnings };
  if (ver > BACKUP_SCHEMA_VERSION) {
    return { ok: false, error: `该备份由更新版本的扩展导出（格式 v${ver}），请先更新扩展后再导入`, warnings };
  }
  if (ver !== BACKUP_SCHEMA_VERSION) return { ok: false, error: `不支持的备份格式版本 v${ver}`, warnings };
  if (!isObj(raw.data)) return { ok: false, error: '备份缺少 data 对象', warnings };

  const d = raw.data;
  const data: HyperRankBackupV1['data'] = {};

  if (d.settings !== undefined) data.settings = sanitizeSettings(d.settings);

  if (d.collections !== undefined) {
    const out: BackupCollectionEntry[] = [];
    const seen = new Set<string>();
    let bad = 0;
    if (Array.isArray(d.collections)) {
      for (const item of d.collections) {
        if (!isObj(item) || typeof item.key !== 'string' || (item.kind !== 'tag' && item.kind !== 'artist') || typeof item.label !== 'string') {
          bad++;
          continue;
        }
        const parsed = parseCollectionKey(item.key);
        if (!parsed || parsed.kind !== item.kind) {
          bad++;
          continue;
        }
        if (seen.has(item.key)) continue;
        seen.add(item.key);
        const entry: BackupCollectionEntry = { key: item.key, kind: item.kind, label: item.label };
        if (item.searchTarget === 'partial' || item.searchTarget === 'exact' || item.searchTarget === 'title_caption') {
          entry.searchTarget = item.searchTarget;
        }
        if (item.maxWorksOverride === null || (typeof item.maxWorksOverride === 'number' && Number.isFinite(item.maxWorksOverride))) {
          entry.maxWorksOverride = item.maxWorksOverride as number | null;
        }
        out.push(entry);
      }
    } else bad++;
    if (bad) warnings.push(`集合清单：忽略了 ${bad} 条无效记录`);
    data.collections = out;
  }

  if (d.searchHistory !== undefined) {
    const out: SearchHistoryItem[] = [];
    const byKey = new Map<string, SearchHistoryItem>();
    let bad = 0;
    if (Array.isArray(d.searchHistory)) {
      for (const item of d.searchHistory) {
        const s = sanitizeSearchItem(item);
        if (!s) {
          bad++;
          continue;
        }
        const old = byKey.get(s.key);
        if (!old || s.lastUsedAt > old.lastUsedAt) byKey.set(s.key, s);
      }
    } else bad++;
    for (const s of byKey.values()) out.push(s);
    out.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
    if (out.length > SEARCH_HISTORY_LIMIT) {
      warnings.push(`搜索历史超过 ${SEARCH_HISTORY_LIMIT} 条，已截断`);
      out.length = SEARCH_HISTORY_LIMIT;
    }
    if (bad) warnings.push(`搜索历史：忽略了 ${bad} 条无效记录`);
    data.searchHistory = out;
  }

  if (d.filterPresets !== undefined) {
    const out: FilterPreset[] = [];
    const seen = new Set<string>();
    let bad = 0;
    if (Array.isArray(d.filterPresets)) {
      for (const item of d.filterPresets) {
        const p = sanitizePreset(item);
        if (!p) {
          bad++;
          continue;
        }
        if (seen.has(p.id)) continue;
        seen.add(p.id);
        out.push(p);
      }
    } else bad++;
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    if (out.length > FILTER_PRESET_LIMIT) {
      warnings.push(`筛选预设超过 ${FILTER_PRESET_LIMIT} 个，已截断`);
      out.length = FILTER_PRESET_LIMIT;
    }
    if (bad) warnings.push(`筛选预设：忽略了 ${bad} 条无效记录`);
    data.filterPresets = out;
  }

  if (d.muteRules !== undefined) {
    const m = sanitizeMute(d.muteRules);
    if (!m) warnings.push('全局屏蔽规则无效，已忽略');
    else data.muteRules = m;
  }

  if (d.bookmarks !== undefined) {
    if (isObj(d.bookmarks)) {
      const prefsByUser = sanitizePrefs(d.bookmarks.prefsByUser);
      const groupsByUser: Record<string, BookmarkGroup[]> = {};
      if (isObj(d.bookmarks.groupsByUser)) {
        for (const [uid, g] of Object.entries(d.bookmarks.groupsByUser)) {
          if (!/^\d+$/.test(uid)) continue;
          const clean = sanitizeBookmarkGroups(g);
          if (clean.length > 0) groupsByUser[uid] = clean;
        }
      }
      data.bookmarks = { prefsByUser, groupsByUser };
    } else warnings.push('收藏分组数据无效，已忽略');
  }

  if (d.following !== undefined) {
    if (isObj(d.following)) {
      const prefsByUser = sanitizePrefs(d.following.prefsByUser);
      const groupsByUser: Record<string, ArtistGroup[]> = {};
      if (isObj(d.following.groupsByUser)) {
        for (const [uid, g] of Object.entries(d.following.groupsByUser)) {
          if (!/^\d+$/.test(uid)) continue;
          const clean = sanitizeArtistGroups(g);
          if (clean.length > 0) groupsByUser[uid] = clean;
        }
      }
      const hints: Record<string, string> = {};
      if (isObj(d.following.artistNameHints)) {
        for (const [id, name] of Object.entries(d.following.artistNameHints)) {
          if (/^\d+$/.test(id) && typeof name === 'string' && name) hints[id] = name;
        }
      }
      data.following = { prefsByUser, groupsByUser, artistNameHints: hints };
    } else warnings.push('关注画师数据无效，已忽略');
  }

  if (d.viewHistory !== undefined) {
    if (isObj(d.viewHistory) && Array.isArray(d.viewHistory.rows)) {
      const sources = Array.isArray(d.viewHistory.sources)
        ? d.viewHistory.sources.filter((s): s is string => typeof s === 'string')
        : [];
      const rows: Array<[number, number, number, number]> = [];
      let bad = 0;
      for (const row of d.viewHistory.rows) {
        if (
          !Array.isArray(row) ||
          row.length < 4 ||
          typeof row[0] !== 'number' ||
          row[0] <= 0 ||
          typeof row[1] !== 'number' ||
          !Number.isFinite(row[1]) ||
          typeof row[2] !== 'number' ||
          typeof row[3] !== 'number'
        ) {
          bad++;
          continue;
        }
        rows.push([row[0], row[1], row[2], row[3]]);
        if (rows.length >= BACKUP_VIEW_HISTORY_MAX) break;
      }
      if (bad) warnings.push(`浏览历史：忽略了 ${bad} 条无效记录`);
      data.viewHistory = { sources, rows };
    } else warnings.push('浏览历史数据无效，已忽略');
  }

  const includedSections = ALL_BACKUP_SECTIONS.filter(
    (s) => (Array.isArray(raw.includedSections) && (raw.includedSections as unknown[]).includes(s)) || data[s] !== undefined,
  );
  const accounts = Array.isArray(raw.accounts)
    ? raw.accounts
        .filter((a): a is { userId: number; userName?: string } => isObj(a) && typeof (a as { userId?: unknown }).userId === 'number')
        .map((a) => ({ userId: a.userId, userName: typeof a.userName === 'string' ? a.userName : undefined }))
    : [];
  const backup: HyperRankBackupV1 = {
    magic: BACKUP_MAGIC,
    schemaVersion: 1,
    appVersion: typeof raw.appVersion === 'string' ? raw.appVersion : 'unknown',
    exportedAt: typeof raw.exportedAt === 'number' ? raw.exportedAt : 0,
    includedSections,
    accounts,
    data,
  };
  try {
    assertNoSecrets(backup);
  } catch (err) {
    return { ok: false, error: (err as Error).message, warnings };
  }
  return { ok: true, backup, warnings };
}

// ---------------------------------------------------------------------------
// 纯合并函数（幂等）
// ---------------------------------------------------------------------------

function canonicalJson(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(canonicalJson).join(',')}]`;
  if (x && typeof x === 'object') {
    const obj = x as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(x);
}

export function mergeSettings(local: Settings, incoming: Partial<Settings> | undefined): Settings {
  if (!incoming) return local;
  return { ...local, ...pickSettings({ ...DEFAULT_SETTINGS, ...local, ...incoming }) };
}

export function mergeSearchHistoryItems(
  local: SearchHistoryItem[],
  incoming: SearchHistoryItem[],
  mode: 'merge' | 'overwrite',
): { items: SearchHistoryItem[]; added: number; updated: number } {
  if (mode === 'overwrite') {
    const items = [...incoming].sort((a, b) => b.lastUsedAt - a.lastUsedAt).slice(0, SEARCH_HISTORY_LIMIT);
    return { items, added: items.length, updated: 0 };
  }
  const map = new Map(local.map((x) => [x.key, x]));
  let added = 0;
  let updated = 0;
  for (const inc of incoming) {
    const cur = map.get(inc.key);
    if (!cur) {
      map.set(inc.key, inc);
      added++;
      continue;
    }
    const newer = inc.lastUsedAt > cur.lastUsedAt ? inc : cur;
    const next: SearchHistoryItem = {
      ...cur,
      rawQuery: newer.rawQuery,
      normalizedQuery: newer.normalizedQuery,
      label: newer.label,
      searchTarget: cur.searchTarget ?? inc.searchTarget,
      lastUsedAt: Math.max(cur.lastUsedAt, inc.lastUsedAt),
      useCount: Math.max(cur.useCount, inc.useCount),
    };
    if (canonicalJson(next) !== canonicalJson(cur)) updated++;
    map.set(inc.key, next);
  }
  const items = [...map.values()].sort((a, b) => b.lastUsedAt - a.lastUsedAt).slice(0, SEARCH_HISTORY_LIMIT);
  return { items, added, updated };
}

export function mergeFilterPresets(
  local: FilterPreset[],
  incoming: FilterPreset[],
  mode: 'merge' | 'overwrite',
): { items: FilterPreset[]; added: number; updated: number; skipped: number } {
  if (mode === 'overwrite') {
    const items = [...incoming].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, FILTER_PRESET_LIMIT);
    return { items, added: items.length, updated: 0, skipped: 0 };
  }
  const byId = new Map(local.map((p) => [p.id, p]));
  const items = [...local];
  let added = 0;
  let updated = 0;
  let skipped = 0;
  for (const inc of incoming) {
    const sameId = byId.get(inc.id);
    if (sameId) {
      if (inc.updatedAt > sameId.updatedAt) {
        const idx = items.findIndex((p) => p.id === sameId.id);
        items[idx] = inc;
        byId.set(inc.id, inc);
        updated++;
      } else skipped++;
      continue;
    }
    const sameName = items.find((p) => p.name === inc.name);
    if (sameName) {
      if (canonicalJson(sameName.filter) === canonicalJson(inc.filter)) {
        skipped++;
        continue;
      }
      const renamed: FilterPreset = {
        ...inc,
        id: `preset_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        name: `${inc.name} (导入)`,
      };
      items.push(renamed);
      added++;
    } else {
      items.push(inc);
      added++;
    }
  }
  items.sort((a, b) => b.updatedAt - a.updatedAt);
  const final = items.slice(0, FILTER_PRESET_LIMIT);
  return { items: final, added, updated, skipped };
}

function muteKey(pattern: string, mode: string): string {
  return `${pattern.normalize('NFKC').trim().toLowerCase()}::${mode}`;
}

export function mergeMuteRules(
  local: MuteRules,
  incoming: MuteRules | undefined,
  mode: 'merge' | 'overwrite',
): { rules: MuteRules; addedTags: number; addedUsers: number; skippedTags: number; skippedUsers: number } {
  if (!incoming) return { rules: local, addedTags: 0, addedUsers: 0, skippedTags: 0, skippedUsers: 0 };
  if (mode === 'overwrite') {
    return {
      rules: {
        version: 1,
        enabled: incoming.enabled !== false,
        tags: incoming.tags,
        users: incoming.users,
        keywords: incoming.keywords,
      },
      addedTags: incoming.tags.length,
      addedUsers: incoming.users.length,
      skippedTags: 0,
      skippedUsers: 0,
    };
  }
  const tagMap = new Map(local.tags.map((t) => [muteKey(t.pattern, t.mode), t]));
  let addedTags = 0;
  let skippedTags = 0;
  for (const t of incoming.tags) {
    const k = muteKey(t.pattern, t.mode);
    const cur = tagMap.get(k);
    if (cur) {
      tagMap.set(k, { ...cur, addedAt: Math.min(cur.addedAt || t.addedAt, t.addedAt || cur.addedAt) });
      skippedTags++;
    } else {
      tagMap.set(k, t);
      addedTags++;
    }
  }
  const userMap = new Map(local.users.map((u) => [u.userId, u]));
  let addedUsers = 0;
  let skippedUsers = 0;
  for (const u of incoming.users) {
    const cur = userMap.get(u.userId);
    if (cur) {
      userMap.set(u.userId, {
        ...cur,
        userName: cur.userName || u.userName,
        addedAt: Math.min(cur.addedAt || u.addedAt, u.addedAt || cur.addedAt),
      });
      skippedUsers++;
    } else {
      userMap.set(u.userId, u);
      addedUsers++;
    }
  }
  const kwMap = new Map(local.keywords.map((k) => [k.keyword.normalize('NFKC').toLowerCase(), k]));
  for (const k of incoming.keywords) {
    const key = k.keyword.normalize('NFKC').toLowerCase();
    if (!kwMap.has(key)) kwMap.set(key, k);
  }
  return {
    rules: { version: 1, enabled: local.enabled, tags: [...tagMap.values()], users: [...userMap.values()], keywords: [...kwMap.values()] },
    addedTags,
    addedUsers,
    skippedTags,
    skippedUsers,
  };
}

export function mergeCollectionsBackup(
  local: CollectionMeta[],
  incoming: BackupCollectionEntry[],
  nowMs = Date.now(),
): { collections: CollectionMeta[]; added: number; updated: number; skipped: number } {
  const map = new Map(local.map((c) => [c.key, c]));
  let added = 0;
  let updated = 0;
  let skipped = 0;
  for (const inc of incoming) {
    const cur = map.get(inc.key);
    if (cur) {
      // 本地已存在：绝对保留快照/count/updatedAt/task；只补缺失的 maxWorksOverride
      if (cur.maxWorksOverride == null && inc.maxWorksOverride != null) {
        map.set(inc.key, { ...cur, maxWorksOverride: inc.maxWorksOverride, updatedAt: nowMs });
        updated++;
      } else skipped++;
      continue;
    }
    const parsed = parseCollectionKey(inc.key);
    const id = parsed?.kind === inc.kind ? parsed.id : inc.key.slice(inc.key.indexOf(':') + 1);
    const meta: CollectionMeta = {
      key: inc.key,
      kind: inc.kind,
      id,
      label: inc.label,
      count: 0,
      engines: [],
      updatedAt: nowMs,
      ...(inc.searchTarget ? { searchTarget: inc.searchTarget } : {}),
      ...(inc.maxWorksOverride !== undefined ? { maxWorksOverride: inc.maxWorksOverride } : {}),
    };
    map.set(inc.key, meta);
    added++;
  }
  return { collections: [...map.values()].sort((a, b) => b.updatedAt - a.updatedAt), added, updated, skipped };
}

function mergeNamedGroups<T extends { id: string; name: string; createdAt: number; updatedAt: number }>(
  local: T[],
  incoming: T[],
  mode: 'merge' | 'overwrite',
  union: (a: T, b: T) => T,
): { groups: T[]; added: number; merged: number } {
  if (mode === 'overwrite') {
    const seen = new Set<string>();
    const groups = incoming.map((g) => ({ ...g }));
    // 覆盖时也按 id 去重
    return { groups: groups.filter((g) => (seen.has(g.id) ? false : (seen.add(g.id), true))), added: groups.length, merged: 0 };
  }
  const out = [...local];
  let added = 0;
  let merged = 0;
  for (const inc of incoming) {
    let idx = out.findIndex((g) => g.id === inc.id);
    if (idx < 0) idx = out.findIndex((g) => g.name === inc.name);
    if (idx >= 0) {
      out[idx] = union(out[idx], inc);
      merged++;
    } else {
      out.push({ ...inc });
      added++;
    }
  }
  return { groups: out, added, merged };
}

export function mergeBookmarkGroups(
  local: BookmarkGroup[],
  incoming: BookmarkGroup[],
  mode: 'merge' | 'overwrite',
): { groups: BookmarkGroup[]; added: number; merged: number } {
  return mergeNamedGroups(local, incoming, mode, (a, b) => ({
    ...a,
    pids: [...new Set([...a.pids, ...b.pids])],
    createdAt: a.createdAt ? Math.min(a.createdAt, b.createdAt || a.createdAt) : b.createdAt,
    updatedAt: Math.max(a.updatedAt, b.updatedAt),
  }));
}

export function mergeArtistGroups(
  local: ArtistGroup[],
  incoming: ArtistGroup[],
  mode: 'merge' | 'overwrite',
): { groups: ArtistGroup[]; added: number; merged: number } {
  return mergeNamedGroups(local, incoming, mode, (a, b) => ({
    ...a,
    userIds: [...new Set([...a.userIds, ...b.userIds])],
    createdAt: a.createdAt ? Math.min(a.createdAt, b.createdAt || a.createdAt) : b.createdAt,
    updatedAt: Math.max(a.updatedAt, b.updatedAt),
  }));
}

export function mergeViewHistoryRecords(
  local: ViewHistoryRecord[],
  incoming: ViewHistoryRecord[],
  mode: 'merge' | 'overwrite',
  nowMs = Date.now(),
): { records: ViewHistoryRecord[]; added: number; updated: number } {
  const since = nowMs - VIEW_HISTORY_RETENTION_MS;
  if (mode === 'overwrite') {
    return { records: incoming.filter((r) => r.viewedAt >= since), added: incoming.length, updated: 0 };
  }
  const map = new Map<number, ViewHistoryRecord>();
  for (const r of local) if (r.viewedAt >= since) map.set(r.pid, r);
  let added = 0;
  let updated = 0;
  for (const inc of incoming) {
    if (inc.viewedAt < since) continue;
    const cur = map.get(inc.pid);
    if (!cur) {
      map.set(inc.pid, inc);
      added++;
      continue;
    }
    const newerSource = inc.viewedAt > cur.viewedAt ? inc.sourceCollectionKey : cur.sourceCollectionKey;
    const next: ViewHistoryRecord = {
      pid: cur.pid,
      viewedAt: Math.max(cur.viewedAt, inc.viewedAt),
      viewCount: Math.max(cur.viewCount, inc.viewCount),
      sourceCollectionKey: newerSource ?? cur.sourceCollectionKey ?? inc.sourceCollectionKey,
    };
    if (next.viewedAt !== cur.viewedAt || next.viewCount !== cur.viewCount || next.sourceCollectionKey !== cur.sourceCollectionKey) updated++;
    map.set(cur.pid, next);
  }
  return { records: [...map.values()].sort((a, b) => b.viewedAt - a.viewedAt), added, updated };
}

// ---------------------------------------------------------------------------
// 执行导入（0 网络请求；meta + collections 单事务；view_history 分批）
// ---------------------------------------------------------------------------

export interface BackupImportOptions {
  sections: BackupSectionKey[];
  mode: 'merge' | 'overwrite';
  remapToUserId?: number;
  nowMs?: number;
}

export interface BackupImportSummary {
  lines: string[];
  collectionsAdded: number;
  collectionsUpdated: number;
  viewHistoryWritten: number;
}

async function writeViewHistoryIncremental(records: ViewHistoryRecord[]): Promise<number> {
  const d = await db();
  const batchSize = 1000;
  for (let i = 0; i < records.length; i += batchSize) {
    const batch = records.slice(i, i + batchSize);
    const tx = d.transaction('view_history', 'readwrite');
    for (const r of batch) await tx.store.put(r);
    await tx.done;
  }
  return records.length;
}

async function writeViewHistoryFinal(records: ViewHistoryRecord[]): Promise<number> {
  const d = await db();
  const clearTx = d.transaction('view_history', 'readwrite');
  await clearTx.store.clear();
  await clearTx.done;
  const batchSize = 1000;
  for (let i = 0; i < records.length; i += batchSize) {
    const batch = records.slice(i, i + batchSize);
    const tx = d.transaction('view_history', 'readwrite');
    for (const r of batch) await tx.store.put(r);
    await tx.done;
  }
  return records.length;
}

export async function applyBackupImport(
  backup: HyperRankBackupV1,
  opts: BackupImportOptions,
): Promise<BackupImportSummary> {
  const now = opts.nowMs ?? Date.now();
  const selected = new Set(opts.sections);
  const mode = opts.mode;
  const remap = opts.remapToUserId && opts.remapToUserId > 0 ? opts.remapToUserId : undefined;
  const lines: string[] = [];
  // 先把防抖的观看历史刷盘：覆盖导入 clear 后不能被旧的 1s 定时器反手写回。
  await flushViewHistory();

  // 运行中任务保护（races 的兜底；UI 也会检查）。崩溃遗留的僵尸 running 任务（超过 2 分钟无更新）不阻挡导入。
  const tasks = await (await db()).getAll('tasks');
  if (tasks.some((t) => (t.status === 'running' || t.status === 'queued') && now - (t.updatedAt || 0) < 120_000)) {
    throw new Error('当前有后台同步任务运行中，请先暂停后再导入备份');
  }

  // 读取当前状态（纯内存合并）
  const currentSettings = await getSettings();
  const currentSearch = await loadSearchHistory();
  const currentPresets = await loadFilterPresets();
  const currentMute = await loadMuteRules();
  const currentCollections = await getCollections();
  const bookmarkMirrors = (await getMeta<BookmarkMirrorsStore | null>('bookmarkMirrors', null)) ?? { version: 1, byUser: {} };
  const bookmarkGroups = (await getMeta<BookmarkGroupsStore | null>('bookmarkGroups', null)) ?? { version: 1, byUser: {} };
  const followingMirrors = (await getMeta<FollowingMirrorsStore | null>('followingMirrors', null)) ?? { version: 1, byUser: {} };
  const artistGroups = (await getMeta<ArtistGroupsStore | null>('artistGroups', null)) ?? { version: 1, byUser: {} };
  const d = await db();

  // 逐分区计算最终对象
  const metaWrites: Array<[string, unknown]> = [];
  let nextSettings = currentSettings;
  let nextSearch = currentSearch;
  let nextPresets = currentPresets;
  let nextMute = currentMute;
  let nextCollections = currentCollections;
  let bmChanged = false;
  let bgChanged = false;
  let fmChanged = false;
  let fgChanged = false;

  if (selected.has('settings') && backup.data.settings) {
    nextSettings = mergeSettings(currentSettings, backup.data.settings);
    metaWrites.push(['settings', nextSettings]);
    lines.push('设置：已更新');
  }
  if (selected.has('searchHistory') && backup.data.searchHistory) {
    const r = mergeSearchHistoryItems(currentSearch, backup.data.searchHistory, mode);
    nextSearch = r.items;
    metaWrites.push(['searchHistory', { version: 1, items: r.items }]);
    lines.push(`搜索历史：新增 ${r.added}，更新 ${r.updated}，现有 ${r.items.length}`);
  }
  if (selected.has('filterPresets') && backup.data.filterPresets) {
    const r = mergeFilterPresets(currentPresets, backup.data.filterPresets, mode);
    nextPresets = r.items;
    metaWrites.push(['filterPresets', { version: 1, items: r.items }]);
    lines.push(`筛选预设：新增 ${r.added}，更新 ${r.updated}，跳过 ${r.skipped}`);
  }
  if (selected.has('muteRules') && backup.data.muteRules) {
    const r = mergeMuteRules(currentMute, backup.data.muteRules, mode);
    nextMute = r.rules;
    metaWrites.push(['muteRules', r.rules]);
    lines.push(`全局屏蔽：新增 ${r.addedTags} 标签 / ${r.addedUsers} 画师，跳过 ${r.skippedTags} / ${r.skippedUsers}`);
  }
  if (selected.has('collections') && backup.data.collections) {
    const r = mergeCollectionsBackup(currentCollections, backup.data.collections, now);
    nextCollections = r.collections;
    lines.push(`集合清单：新增 ${r.added} 个骨架，更新 ${r.updated}，跳过 ${r.skipped}（已有本地作品不受影响）`);
  }
  if (selected.has('bookmarks') && backup.data.bookmarks) {
    const sec = backup.data.bookmarks;
    for (const [uid, prefs] of Object.entries(sec.prefsByUser ?? {})) {
      const target = remap ? String(remap) : uid;
      if (!bookmarkMirrors.byUser[target]) {
        const mirror = emptyBookmarkMirror(Number(target), prefs.userName);
        mirror.includePrivate = prefs.includePrivate;
        bookmarkMirrors.byUser[target] = mirror;
        bmChanged = true;
      }
    }
    for (const [uid, groups] of Object.entries(sec.groupsByUser ?? {})) {
      const target = remap ? String(remap) : uid;
      const cur = bookmarkGroups.byUser[target] ?? [];
      const r = mergeBookmarkGroups(cur, groups, mode);
      bookmarkGroups.byUser[target] = r.groups;
      bgChanged = true;
      lines.push(`收藏分组（账号 ${target}）：新增 ${r.added}，合并 ${r.merged}`);
    }
    if (bmChanged) metaWrites.push(['bookmarkMirrors', bookmarkMirrors]);
    if (bgChanged) metaWrites.push(['bookmarkGroups', { version: 1, byUser: bookmarkGroups.byUser }]);
  }
  if (selected.has('following') && backup.data.following) {
    const sec = backup.data.following;
    for (const [uid, prefs] of Object.entries(sec.prefsByUser ?? {})) {
      const target = remap ? String(remap) : uid;
      if (!followingMirrors.byUser[target]) {
        const mirror = emptyFollowingMirror(Number(target), prefs.userName);
        mirror.includePrivate = prefs.includePrivate;
        followingMirrors.byUser[target] = mirror;
        fmChanged = true;
      }
    }
    for (const [uid, groups] of Object.entries(sec.groupsByUser ?? {})) {
      const target = remap ? String(remap) : uid;
      const cur = artistGroups.byUser[target] ?? [];
      const r = mergeArtistGroups(cur, groups, mode);
      artistGroups.byUser[target] = r.groups;
      fgChanged = true;
      lines.push(`画师分组（账号 ${target}）：新增 ${r.added}，合并 ${r.merged}`);
    }
    if (fmChanged) metaWrites.push(['followingMirrors', followingMirrors]);
    if (fgChanged) metaWrites.push(['artistGroups', { version: 1, byUser: artistGroups.byUser }]);
  }

  // 阶段 1：meta + collections 单事务
  const tx = d.transaction(['meta', 'collections'], 'readwrite');
  const metaStore = tx.objectStore('meta');
  for (const [key, value] of metaWrites) {
    metaStore.put({ key, value, updatedAt: now });
  }
  const colStore = tx.objectStore('collections');
  if (selected.has('collections') && backup.data.collections) {
    for (const c of nextCollections) colStore.put(c);
  }
  await tx.done;

  // 阶段 2：浏览历史（分批；合并/覆盖都先算最终集合再写）
  let viewWritten = 0;
  if (selected.has('viewHistory') && backup.data.viewHistory) {
    const incoming = decodeViewHistoryBackup(backup.data.viewHistory, now);
    if (mode === 'overwrite') {
      viewWritten = await writeViewHistoryFinal(incoming);
      lines.push(`浏览历史：覆盖写入 ${viewWritten} 条`);
    } else {
      // 合并模式绝不 clear：只 put 本地不存在或 viewedAt/viewCount 更大的真正增量行（中断零丢数）。
      const local = (await d.getAll('view_history')) as ViewHistoryRecord[];
      const localMap = new Map(local.map((r) => [r.pid, r]));
      const merged = mergeViewHistoryRecords(local, incoming, 'merge', now);
      const mergedMap = new Map(merged.records.map((r) => [r.pid, r]));
      const toWrite: ViewHistoryRecord[] = [];
      for (const inc of incoming) {
        const cur = localMap.get(inc.pid);
        const next = mergedMap.get(inc.pid);
        if (!next) continue;
        if (
          !cur ||
          next.viewedAt !== cur.viewedAt ||
          next.viewCount !== cur.viewCount ||
          next.sourceCollectionKey !== cur.sourceCollectionKey
        ) {
          toWrite.push(next);
        }
      }
      viewWritten = await writeViewHistoryIncremental(toWrite);
      lines.push(`浏览历史：合并写入 ${viewWritten} 条（新增/更新，其余保持不变）`);
    }
  }

  return {
    lines,
    collectionsAdded: 0,
    collectionsUpdated: 0,
    viewHistoryWritten: viewWritten,
  };
}

export function summarizeBackup(backup: HyperRankBackupV1): string[] {
  const lines: string[] = [];
  const d = backup.data;
  if (d.settings) lines.push('基础设置');
  if (d.collections) lines.push(`集合清单 ${d.collections.length} 个`);
  if (d.searchHistory) lines.push(`搜索历史 ${d.searchHistory.length} 条`);
  if (d.filterPresets) lines.push(`筛选预设 ${d.filterPresets.length} 个`);
  if (d.muteRules) lines.push(`全局屏蔽 ${d.muteRules.tags.length} 标签 / ${d.muteRules.users.length} 画师`);
  if (d.bookmarks) {
    const groups = Object.values(d.bookmarks.groupsByUser ?? {}).reduce((n, g) => n + g.length, 0);
    lines.push(`收藏分组 ${groups} 个`);
  }
  if (d.following) {
    const groups = Object.values(d.following.groupsByUser ?? {}).reduce((n, g) => n + g.length, 0);
    lines.push(`画师分组 ${groups} 个`);
  }
  if (d.viewHistory) lines.push(`浏览历史 ${d.viewHistory.rows.length} 条`);
  return lines;
}
