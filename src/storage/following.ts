// 关注画师镜像与画师自定义分组的 meta 侧表（不升 IDB v4、不改快照/WAL/字典格式）。
// 关注新作作品数据走现有 collections / tasks / snapshot_parts / wal / works_cold。

import { getMeta, setMeta } from './repo';
import type {
  ArtistGroup,
  ArtistGroupsStore,
  FollowingArtistRecord,
  FollowingMirrorState,
  FollowingMirrorsStore,
  FollowFeedState,
} from '../types';

const FOLLOWING_KEY = 'followingMirrors';
const ARTIST_GROUPS_KEY = 'artistGroups';

export function emptyFeedState(): FollowFeedState {
  return {
    verifiedHeadTs: null,
    headAnchorPids: [],
    lastSyncedAt: 0,
    lastFullRefreshAt: 0,
    pendingOffset: null,
    pendingHeadTs: null,
    pendingHeadPids: [],
    lastIncludePrivate: undefined,
    pendingStartedAt: 0,
  };
}

export function emptyFollowingMirror(userId: number, userName?: string): FollowingMirrorState {
  return {
    userId,
    userName,
    includePrivate: true,
    artists: [],
    lastSyncedAt: 0,
    feedState: emptyFeedState(),
  };
}

function sanitizeArtist(x: unknown): FollowingArtistRecord | null {
  if (!x || typeof x !== 'object') return null;
  const a = x as Partial<FollowingArtistRecord>;
  if (typeof a.userId !== 'number' || !Number.isFinite(a.userId) || a.userId <= 0) return null;
  return {
    userId: a.userId,
    userName: typeof a.userName === 'string' ? a.userName : '',
    account: typeof a.account === 'string' ? a.account : undefined,
    avatarUrl: typeof a.avatarUrl === 'string' ? a.avatarUrl : undefined,
    restrict: a.restrict === 'private' ? 'private' : 'public',
    orderIndex: typeof a.orderIndex === 'number' && Number.isFinite(a.orderIndex) ? a.orderIndex : 0,
    firstSeenAt: typeof a.firstSeenAt === 'number' ? a.firstSeenAt : 0,
    unfollowedAt: typeof a.unfollowedAt === 'number' && a.unfollowedAt > 0 ? a.unfollowedAt : undefined,
  };
}

function sanitizeFeed(x: unknown): FollowFeedState {
  const f = (x && typeof x === 'object' ? x : {}) as Partial<FollowFeedState>;
  const pids = (v: unknown): number[] =>
    Array.isArray(v) ? v.filter((n): n is number => typeof n === 'number' && Number.isFinite(n)) : [];
  return {
    verifiedHeadTs: typeof f.verifiedHeadTs === 'number' ? f.verifiedHeadTs : null,
    headAnchorPids: pids(f.headAnchorPids),
    lastSyncedAt: typeof f.lastSyncedAt === 'number' ? f.lastSyncedAt : 0,
    lastFullRefreshAt: typeof f.lastFullRefreshAt === 'number' ? f.lastFullRefreshAt : 0,
    pendingOffset: typeof f.pendingOffset === 'number' && Number.isFinite(f.pendingOffset) ? f.pendingOffset : null,
    pendingHeadTs: typeof f.pendingHeadTs === 'number' ? f.pendingHeadTs : null,
    pendingHeadPids: pids(f.pendingHeadPids),
    lastIncludePrivate: typeof f.lastIncludePrivate === 'boolean' ? f.lastIncludePrivate : undefined,
    pendingStartedAt: typeof f.pendingStartedAt === 'number' ? f.pendingStartedAt : 0,
  };
}

function sanitizeMirror(x: unknown, userId: number): FollowingMirrorState {
  const m = (x && typeof x === 'object' ? x : {}) as Partial<FollowingMirrorState>;
  const artists = Array.isArray(m.artists)
    ? m.artists.map(sanitizeArtist).filter((a): a is FollowingArtistRecord => !!a)
    : [];
  return {
    userId,
    userName: typeof m.userName === 'string' ? m.userName : undefined,
    includePrivate: m.includePrivate !== false,
    artists,
    lastSyncedAt: typeof m.lastSyncedAt === 'number' ? m.lastSyncedAt : 0,
    publicTruncated: m.publicTruncated === true ? true : undefined,
    privateTruncated: m.privateTruncated === true ? true : undefined,
    feedState: sanitizeFeed(m.feedState),
  };
}

export async function loadFollowingMirrors(): Promise<FollowingMirrorsStore> {
  const store = await getMeta<FollowingMirrorsStore | null>(FOLLOWING_KEY, null);
  const out: FollowingMirrorsStore = { version: 1, byUser: {} };
  if (!store || typeof store !== 'object' || !store.byUser) return out;
  for (const [k, v] of Object.entries(store.byUser)) {
    const uid = Number(k);
    if (Number.isFinite(uid) && uid > 0) out.byUser[k] = sanitizeMirror(v, uid);
  }
  return out;
}

async function writeMirrors(store: FollowingMirrorsStore): Promise<void> {
  await setMeta(FOLLOWING_KEY, { version: 1, byUser: store.byUser } satisfies FollowingMirrorsStore);
}

export async function getFollowingMirror(userId: number): Promise<FollowingMirrorState | null> {
  const store = await loadFollowingMirrors();
  return store.byUser[String(userId)] ?? null;
}

export async function ensureFollowingMirror(userId: number, userName?: string): Promise<FollowingMirrorState> {
  const store = await loadFollowingMirrors();
  const key = String(userId);
  const existing = store.byUser[key];
  if (existing) {
    if (userName && existing.userName !== userName) {
      existing.userName = userName;
      await writeMirrors(store);
    }
    return existing;
  }
  const next = emptyFollowingMirror(userId, userName);
  store.byUser[key] = next;
  await writeMirrors(store);
  return next;
}

export async function saveFollowingMirror(state: FollowingMirrorState): Promise<void> {
  const store = await loadFollowingMirrors();
  store.byUser[String(state.userId)] = sanitizeMirror(state, state.userId);
  await writeMirrors(store);
}

export async function updateFollowingMirror(
  userId: number,
  fn: (state: FollowingMirrorState) => FollowingMirrorState | void,
): Promise<FollowingMirrorState | null> {
  const store = await loadFollowingMirrors();
  const key = String(userId);
  const existing = store.byUser[key];
  if (!existing) return null;
  const next = fn(existing) ?? existing;
  store.byUser[key] = sanitizeMirror(next, userId);
  await writeMirrors(store);
  return store.byUser[key];
}

// ---------------------------------------------------------------------------
// 画师自定义分组
// ---------------------------------------------------------------------------

function sanitizeGroups(items: unknown): ArtistGroup[] {
  if (!Array.isArray(items)) return [];
  return items
    .filter((x): x is ArtistGroup => !!x && typeof x.id === 'string' && typeof x.name === 'string')
    .map((g) => ({
      id: g.id,
      name: g.name,
      userIds: Array.isArray(g.userIds)
        ? [...new Set(g.userIds.filter((n) => typeof n === 'number' && Number.isFinite(n) && n > 0))]
        : [],
      createdAt: typeof g.createdAt === 'number' ? g.createdAt : 0,
      updatedAt: typeof g.updatedAt === 'number' ? g.updatedAt : 0,
    }));
}

export async function loadArtistGroups(userId: number): Promise<ArtistGroup[]> {
  const store = await getMeta<ArtistGroupsStore | null>(ARTIST_GROUPS_KEY, null);
  if (!store || typeof store !== 'object' || !store.byUser) return [];
  return sanitizeGroups(store.byUser[String(userId)]);
}

export async function saveArtistGroups(userId: number, groups: ArtistGroup[]): Promise<ArtistGroup[]> {
  const store = (await getMeta<ArtistGroupsStore | null>(ARTIST_GROUPS_KEY, null)) ?? { version: 1, byUser: {} };
  const next = sanitizeGroups(groups);
  store.version = 1;
  store.byUser[String(userId)] = next;
  await setMeta(ARTIST_GROUPS_KEY, store);
  return next;
}

export function newArtistGroupId(): string {
  return `agrp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

export async function createArtistGroup(userId: number, name: string): Promise<ArtistGroup[]> {
  const groups = await loadArtistGroups(userId);
  const now = Date.now();
  const g: ArtistGroup = {
    id: newArtistGroupId(),
    name: name.trim() || `画师分组 ${groups.length + 1}`,
    userIds: [],
    createdAt: now,
    updatedAt: now,
  };
  return saveArtistGroups(userId, [...groups, g]);
}

export async function renameArtistGroup(userId: number, id: string, name: string): Promise<ArtistGroup[]> {
  const groups = await loadArtistGroups(userId);
  const trimmed = name.trim();
  if (!trimmed) return groups;
  return saveArtistGroups(
    userId,
    groups.map((g) => (g.id === id ? { ...g, name: trimmed, updatedAt: Date.now() } : g)),
  );
}

export async function deleteArtistGroup(userId: number, id: string): Promise<ArtistGroup[]> {
  const groups = await loadArtistGroups(userId);
  return saveArtistGroups(userId, groups.filter((g) => g.id !== id));
}

export async function setArtistGroupMembership(
  userId: number,
  groupId: string,
  artistIds: number[],
  add: boolean,
): Promise<ArtistGroup[]> {
  const groups = await loadArtistGroups(userId);
  const idSet = new Set(artistIds.filter((n) => Number.isFinite(n) && n > 0));
  const now = Date.now();
  return saveArtistGroups(
    userId,
    groups.map((g) => {
      if (g.id !== groupId) return g;
      const next = add ? [...new Set([...g.userIds, ...idSet])] : g.userIds.filter((p) => !idSet.has(p));
      return { ...g, userIds: next, updatedAt: now };
    }),
  );
}

export function allGroupedArtistIds(groups: ArtistGroup[]): number[] {
  const set = new Set<number>();
  for (const g of groups) for (const id of g.userIds) set.add(id);
  return [...set];
}
