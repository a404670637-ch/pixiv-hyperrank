// 收藏夹镜像与自定义分组的 meta 侧表（不升级 IDB v4、不改快照/WAL/字典格式）。
// 镜像集合的作品数据仍走现有 collections / tasks / snapshot_parts / wal / works_cold。

import { getMeta, setMeta } from './repo';
import type {
  BookmarkGroup,
  BookmarkGroupsStore,
  BookmarkMirrorState,
  BookmarkMirrorsStore,
  BookmarkStreamState,
} from '../types';

const MIRRORS_KEY = 'bookmarkMirrors';
const GROUPS_KEY = 'bookmarkGroups';

export function emptyStream(): BookmarkStreamState {
  return { cursor: null, exhausted: false, headAnchorPids: [] };
}

export function emptyBookmarkMirror(userId: number, userName?: string): BookmarkMirrorState {
  return {
    userId,
    userName,
    includePrivate: true,
    publicStream: emptyStream(),
    privateStream: emptyStream(),
    privatePids: [],
    removedPids: [],
    lastTopSyncedAt: 0,
    lastFullReconciledAt: 0,
  };
}

function sanitizeStream(x: unknown): BookmarkStreamState {
  const s = (x && typeof x === 'object' ? x : {}) as Partial<BookmarkStreamState>;
  return {
    cursor: typeof s.cursor === 'string' ? s.cursor : null,
    exhausted: !!s.exhausted,
    headAnchorPids: Array.isArray(s.headAnchorPids) ? s.headAnchorPids.filter((n) => Number.isFinite(n)) : [],
  };
}

function sanitizeMirror(x: unknown, userId: number): BookmarkMirrorState {
  const m = (x && typeof x === 'object' ? x : {}) as Partial<BookmarkMirrorState>;
  const pids = (v: unknown): number[] =>
    Array.isArray(v) ? [...new Set(v.filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0))] : [];
  return {
    userId,
    userName: typeof m.userName === 'string' ? m.userName : undefined,
    includePrivate: m.includePrivate !== false,
    publicStream: sanitizeStream(m.publicStream),
    privateStream: sanitizeStream(m.privateStream),
    privatePids: pids(m.privatePids),
    removedPids: pids(m.removedPids),
    lastTopSyncedAt: typeof m.lastTopSyncedAt === 'number' ? m.lastTopSyncedAt : 0,
    lastFullReconciledAt: typeof m.lastFullReconciledAt === 'number' ? m.lastFullReconciledAt : 0,
  };
}

export async function loadBookmarkMirrors(): Promise<BookmarkMirrorsStore> {
  const store = await getMeta<BookmarkMirrorsStore | null>(MIRRORS_KEY, null);
  const out: BookmarkMirrorsStore = { version: 1, byUser: {} };
  if (!store || typeof store !== 'object' || !store.byUser) return out;
  for (const [k, v] of Object.entries(store.byUser)) {
    const uid = Number(k);
    if (Number.isFinite(uid) && uid > 0) out.byUser[k] = sanitizeMirror(v, uid);
  }
  return out;
}

async function writeMirrors(store: BookmarkMirrorsStore): Promise<void> {
  await setMeta(MIRRORS_KEY, { version: 1, byUser: store.byUser } satisfies BookmarkMirrorsStore);
}

export async function getBookmarkMirror(userId: number): Promise<BookmarkMirrorState | null> {
  const store = await loadBookmarkMirrors();
  return store.byUser[String(userId)] ?? null;
}

export async function ensureBookmarkMirror(userId: number, userName?: string): Promise<BookmarkMirrorState> {
  const store = await loadBookmarkMirrors();
  const key = String(userId);
  const existing = store.byUser[key];
  if (existing) {
    if (userName && existing.userName !== userName) {
      existing.userName = userName;
      await writeMirrors(store);
    }
    return existing;
  }
  const next = emptyBookmarkMirror(userId, userName);
  store.byUser[key] = next;
  await writeMirrors(store);
  return next;
}

export async function saveBookmarkMirror(state: BookmarkMirrorState): Promise<void> {
  const store = await loadBookmarkMirrors();
  store.byUser[String(state.userId)] = sanitizeMirror(state, state.userId);
  await writeMirrors(store);
}

/** 读-改-写；回调可原地修改或返回新对象。镜像不存在时返回 null。 */
export async function updateBookmarkMirror(
  userId: number,
  fn: (state: BookmarkMirrorState) => BookmarkMirrorState | void,
): Promise<BookmarkMirrorState | null> {
  const store = await loadBookmarkMirrors();
  const key = String(userId);
  const existing = store.byUser[key];
  if (!existing) return null;
  const next = fn(existing) ?? existing;
  store.byUser[key] = sanitizeMirror(next, userId);
  await writeMirrors(store);
  return store.byUser[key];
}

/** 画廊内取消收藏：立即从收藏夹视图隐藏（不删分组 PID，重新收藏可自动恢复）。 */
export async function markBookmarkRemoved(userId: number, pid: number): Promise<boolean> {
  const res = await updateBookmarkMirror(userId, (m) => {
    if (!m.removedPids.includes(pid)) m.removedPids.push(pid);
    m.privatePids = m.privatePids.filter((x) => x !== pid);
  });
  return !!res;
}

/** 画廊内重新收藏：从 removedPids 移出，下次同步或立即可见（若作品仍在镜像引擎中）。 */
export async function markBookmarkReadded(userId: number, pid: number): Promise<boolean> {
  const res = await updateBookmarkMirror(userId, (m) => {
    m.removedPids = m.removedPids.filter((x) => x !== pid);
  });
  return !!res;
}

// ---------------------------------------------------------------------------
// 自定义分组
// ---------------------------------------------------------------------------

function sanitizeGroups(items: unknown): BookmarkGroup[] {
  if (!Array.isArray(items)) return [];
  return items
    .filter((x): x is BookmarkGroup => !!x && typeof x.id === 'string' && typeof x.name === 'string')
    .map((g) => ({
      id: g.id,
      name: g.name,
      pids: Array.isArray(g.pids) ? [...new Set(g.pids.filter((n) => typeof n === 'number' && Number.isFinite(n) && n > 0))] : [],
      createdAt: typeof g.createdAt === 'number' ? g.createdAt : 0,
      updatedAt: typeof g.updatedAt === 'number' ? g.updatedAt : 0,
    }));
}

export async function loadBookmarkGroups(userId: number): Promise<BookmarkGroup[]> {
  const store = await getMeta<BookmarkGroupsStore | null>(GROUPS_KEY, null);
  if (!store || typeof store !== 'object' || !store.byUser) return [];
  return sanitizeGroups(store.byUser[String(userId)]);
}

export async function saveBookmarkGroups(userId: number, groups: BookmarkGroup[]): Promise<BookmarkGroup[]> {
  const store = (await getMeta<BookmarkGroupsStore | null>(GROUPS_KEY, null)) ?? { version: 1, byUser: {} };
  const next = sanitizeGroups(groups);
  store.version = 1;
  store.byUser[String(userId)] = next;
  await setMeta(GROUPS_KEY, store);
  return next;
}

export function newBookmarkGroupId(): string {
  return `grp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

export async function createBookmarkGroup(userId: number, name: string): Promise<BookmarkGroup[]> {
  const groups = await loadBookmarkGroups(userId);
  const now = Date.now();
  const g: BookmarkGroup = {
    id: newBookmarkGroupId(),
    name: name.trim() || `分组 ${groups.length + 1}`,
    pids: [],
    createdAt: now,
    updatedAt: now,
  };
  return saveBookmarkGroups(userId, [...groups, g]);
}

export async function renameBookmarkGroup(userId: number, id: string, name: string): Promise<BookmarkGroup[]> {
  const groups = await loadBookmarkGroups(userId);
  const trimmed = name.trim();
  if (!trimmed) return groups;
  return saveBookmarkGroups(
    userId,
    groups.map((g) => (g.id === id ? { ...g, name: trimmed, updatedAt: Date.now() } : g)),
  );
}

export async function deleteBookmarkGroup(userId: number, id: string): Promise<BookmarkGroup[]> {
  const groups = await loadBookmarkGroups(userId);
  return saveBookmarkGroups(userId, groups.filter((g) => g.id !== id));
}

/** 把 PID 加入/移出指定分组（同一 PID 可属于多个分组；移除不影响其他分组）。 */
export async function setBookmarkGroupMembership(
  userId: number,
  groupId: string,
  pids: number[],
  add: boolean,
): Promise<BookmarkGroup[]> {
  const groups = await loadBookmarkGroups(userId);
  const idSet = new Set(pids.filter((n) => Number.isFinite(n) && n > 0));
  const now = Date.now();
  return saveBookmarkGroups(
    userId,
    groups.map((g) => {
      if (g.id !== groupId) return g;
      const next = add ? [...new Set([...g.pids, ...idSet])] : g.pids.filter((p) => !idSet.has(p));
      return { ...g, pids: next, updatedAt: now };
    }),
  );
}

/** 所有分组 PID 的并集，用于「未分组」视图（Worker 屏蔽位图）。 */
export function allGroupedPids(groups: BookmarkGroup[]): number[] {
  const set = new Set<number>();
  for (const g of groups) for (const p of g.pids) set.add(p);
  return [...set];
}
