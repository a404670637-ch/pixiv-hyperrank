import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskCheckpoint } from '../src/types';
import type { EngineContext } from '../src/net/engines/types';
import { HttpError } from '../src/net/http';

const h = vi.hoisted(() => ({
  followingPages: new Map<string, unknown>(),
  feedPages: new Map<string, unknown>(),
  mirror: null as unknown,
  known: new Set<number>(),
  before: new Set<number>(),
  fetchedFollowing: [] as string[],
  fetchedFeed: [] as string[],
  followingThrows: [] as string[],
  feedThrows: [] as string[],
}));

vi.mock('../src/net/pixiv-app', () => {
  class PixivAppClient {
    constructor(_tokens: unknown) {}
    async followingList(params: { restrict: string; offset?: number }) {
      const key = `${params.restrict}:${params.offset ?? 0}`;
      h.fetchedFollowing.push(key);
      if (h.followingThrows.includes(key)) {
        const { HttpError } = await import('../src/net/http');
        throw new HttpError(400, 'offset must be less than 5000');
      }
      if (!h.followingPages.has(key)) throw new Error(`unexpected following page ${key}`);
      return h.followingPages.get(key);
    }
    async followIllusts(params: { restrict: string; offset?: number }) {
      const key = `${params.restrict}:${params.offset ?? 0}`;
      h.fetchedFeed.push(key);
      if (h.feedThrows.includes(key)) {
        const { HttpError } = await import('../src/net/http');
        throw new HttpError(400, 'offset must be less than 5000');
      }
      if (!h.feedPages.has(key)) throw new Error(`unexpected feed page ${key}`);
      return h.feedPages.get(key);
    }
  }
  return {
    PixivAppClient,
    getValidTokens: vi.fn(async () => ({ userId: '1', userName: 'tester', accessToken: 'a', refreshToken: 'r', expiresAt: 0, source: 'oauth' })),
    AuthRequiredError: class AuthRequiredError extends Error {},
  };
});

vi.mock('../src/storage/following', () => ({
  ensureFollowingMirror: vi.fn(async () => h.mirror),
  saveFollowingMirror: vi.fn(async (m: unknown) => {
    h.mirror = m;
  }),
  emptyFeedState: () => ({
    verifiedHeadTs: null,
    headAnchorPids: [],
    lastSyncedAt: 0,
    lastFullRefreshAt: 0,
    pendingOffset: null,
    pendingHeadTs: null,
    pendingHeadPids: [],
  }),
}));

import { runFollowFeedEngine } from '../src/net/engines/follow-feed-engine';
import type { FollowingMirrorState } from '../src/types';

function illust(id: number, createdAt: number, extra: Record<string, unknown> = {}) {
  const iso = new Date(createdAt * 1000).toISOString();
  return {
    id,
    title: `t${id}`,
    type: 0,
    image_urls: {},
    user: { id: 500, name: 'artist' },
    tags: [],
    create_date: iso,
    page_count: 1,
    width: 100,
    height: 100,
    x_restrict: 0,
    illust_ai_type: 0,
    total_view: 10,
    total_bookmarks: 5,
    visible: true,
    ...extra,
  };
}

function feedPage(illusts: unknown[], offset: number | null) {
  return {
    illusts,
    next_url:
      offset === null
        ? null
        : `https://app-api.pixiv.net/v2/illust/follow?restrict=all&offset=${offset}&filter=for_android`,
  };
}

function followingPage(users: Array<{ id: number; name?: string; account?: string }>, restrict: string, nextOffset: number | null) {
  return {
    user_previews: users.map((u) => ({ user: { id: u.id, name: u.name ?? `user${u.id}`, account: u.account } })),
    next_url:
      nextOffset === null
        ? null
        : `https://app-api.pixiv.net/v1/user/following?user_id=1&restrict=${restrict}&offset=${nextOffset}&filter=for_android`,
  };
}

function emptyFeed() {
  return {
    verifiedHeadTs: null as number | null,
    headAnchorPids: [] as number[],
    lastSyncedAt: 0,
    lastFullRefreshAt: 0,
    pendingOffset: null as number | null,
    pendingHeadTs: null as number | null,
    pendingHeadPids: [] as number[],
    lastIncludePrivate: undefined as boolean | undefined,
    pendingStartedAt: 0,
  };
}

function makeMirror(over: Partial<FollowingMirrorState> = {}): FollowingMirrorState {
  return {
    userId: 1,
    userName: 'tester',
    includePrivate: true,
    artists: [],
    lastSyncedAt: 0,
    feedState: emptyFeed(),
    ...over,
  };
}

function makeCtx(action: TaskCheckpoint['syncAction']): EngineContext {
  const task = {
    key: 'follow_feed:1',
    kind: 'follow_feed',
    id: '1',
    label: '关注新作',
    engine: 'app',
    syncAction: action,
    status: 'running',
    stage: 'listing',
    cursorDate: null,
    offset: 0,
    scanned: 0,
    stored: 0,
    lastTopPid: 0,
    startedAt: 0,
    updatedAt: 0,
  } as TaskCheckpoint;
  return {
    task,
    searchTarget: 'partial',
    limiter: {} as never,
    signal: new AbortController().signal,
    report: async () => undefined,
    ingest: async (works) => {
      let added = 0;
      for (const w of works) {
        if (!h.before.has(w.id)) added++;
        h.known.add(w.id);
      }
      return added;
    },
    checkAbort: () => undefined,
    maxWorks: 0,
    maxDetails: 0,
    maxRequests: 0,
    requestsUsed: () => 0,
    hasPids: async (ids) => ids.map((id) => h.known.has(id)),
    allPids: async () => Uint32Array.from(h.known),
  };
}

const REF = { kind: 'follow_feed', id: '1', label: '关注新作' };

beforeEach(() => {
  h.followingPages.clear();
  h.feedPages.clear();
  h.known.clear();
  h.before.clear();
  h.fetchedFollowing.length = 0;
  h.fetchedFeed.length = 0;
  h.followingThrows.length = 0;
  h.feedThrows.length = 0;
  h.mirror = makeMirror();
});

describe('following list sync', () => {
  it('仅同步关注列表（top）：公开+私密双流、软标记取关、重新关注清除标记', async () => {
    h.mirror = makeMirror({
      includePrivate: true,
      artists: [
        { userId: 10, userName: 'oldName', restrict: 'public', orderIndex: 0, firstSeenAt: 1 },
        { userId: 20, userName: 'priv', restrict: 'private', orderIndex: 1, firstSeenAt: 1 },
        { userId: 30, userName: 'gone', restrict: 'public', orderIndex: 2, firstSeenAt: 1 },
        { userId: 40, userName: 'wasUnfollowed', restrict: 'public', orderIndex: 3, firstSeenAt: 1, unfollowedAt: 2 },
      ],
    });
    h.followingPages.set('public:0', followingPage([{ id: 10, name: 'newName' }, { id: 11 }], 'public', 30));
    h.followingPages.set('public:30', followingPage([{ id: 40 }], 'public', null));
    h.followingPages.set('private:0', followingPage([{ id: 20 }], 'private', null));

    const ctx = makeCtx('top');
    await runFollowFeedEngine(REF, ctx);
    const m = h.mirror as FollowingMirrorState;
    expect(h.fetchedFollowing).toEqual(['public:0', 'public:30', 'private:0']);
    expect(h.fetchedFeed.length).toBe(0);
    const byId = new Map(m.artists.map((a) => [a.userId, a]));
    expect(byId.get(10)?.userName).toBe('newName');
    expect(byId.get(11)?.restrict).toBe('public');
    expect(byId.get(20)?.unfollowedAt).toBeUndefined();
    expect(byId.get(20)?.restrict).toBe('private');
    expect(byId.get(30)?.unfollowedAt).toBeGreaterThan(0);
    expect(byId.get(40)?.unfollowedAt).toBeUndefined();
    expect(m.lastSyncedAt).toBeGreaterThan(0);
    expect(m.publicTruncated).toBeUndefined();
  });

  it('includePrivate=false：不请求私密流、不误标记旧私密画师取关', async () => {
    h.mirror = makeMirror({
      includePrivate: false,
      artists: [
        { userId: 10, userName: 'a', restrict: 'public', orderIndex: 0, firstSeenAt: 1 },
        { userId: 20, userName: 'priv', restrict: 'private', orderIndex: 1, firstSeenAt: 1 },
        { userId: 30, userName: 'gone', restrict: 'public', orderIndex: 2, firstSeenAt: 1 },
      ],
    });
    h.followingPages.set('public:0', followingPage([{ id: 10 }], 'public', null));
    await runFollowFeedEngine(REF, makeCtx('top'));
    const m = h.mirror as FollowingMirrorState;
    expect(h.fetchedFollowing).toEqual(['public:0']);
    const byId = new Map(m.artists.map((a) => [a.userId, a]));
    expect(byId.get(20)?.unfollowedAt).toBeUndefined();
    expect(byId.get(30)?.unfollowedAt).toBeGreaterThan(0);
  });

  it('关注列表 offset 400 截断：标记 truncated 且不执行取关清理', async () => {
    h.mirror = makeMirror({
      includePrivate: false,
      artists: [
        { userId: 10, userName: 'a', restrict: 'public', orderIndex: 0, firstSeenAt: 1 },
        { userId: 50, userName: 'keep', restrict: 'public', orderIndex: 1, firstSeenAt: 1 },
      ],
    });
    h.followingPages.set('public:0', followingPage([{ id: 10 }], 'public', 30));
    h.followingThrows.push('public:30');
    await runFollowFeedEngine(REF, makeCtx('top'));
    const m = h.mirror as FollowingMirrorState;
    expect(h.fetchedFollowing).toEqual(['public:0', 'public:30']);
    expect(m.publicTruncated).toBe(true);
    expect(m.artists.find((a) => a.userId === 50)?.unfollowedAt).toBeUndefined();
    expect(m.artists.find((a) => a.userId === 10)?.unfollowedAt).toBeUndefined();
  });
});

  it('公开↔私密互转：两流都跑完后再汇总结算，不误标取关', async () => {
    h.mirror = makeMirror({
      includePrivate: true,
      artists: [
        { userId: 10, userName: 'movedToPublic', restrict: 'private', orderIndex: 0, firstSeenAt: 1 },
        { userId: 20, userName: 'movedToPrivate', restrict: 'public', orderIndex: 1, firstSeenAt: 1 },
        { userId: 30, userName: 'gone', restrict: 'public', orderIndex: 2, firstSeenAt: 1 },
      ],
    });
    h.followingPages.set('public:0', followingPage([{ id: 10 }], 'public', null));
    h.followingPages.set('private:0', followingPage([{ id: 20 }], 'private', null));
    await runFollowFeedEngine(REF, makeCtx('top'));
    const m = h.mirror as FollowingMirrorState;
    const byId = new Map(m.artists.map((a) => [a.userId, a]));
    expect(byId.get(10)?.restrict).toBe('public');
    expect(byId.get(10)?.unfollowedAt).toBeUndefined();
    expect(byId.get(20)?.restrict).toBe('private');
    expect(byId.get(20)?.unfollowedAt).toBeUndefined();
    expect(byId.get(30)?.unfollowedAt).toBeGreaterThan(0);
  });

describe('follow feed sync', () => {
  it('首次同步：翻到 next_url=null，跳过不可见占位，建立 verifiedHeadTs 与归档作品', async () => {
    h.mirror = makeMirror({ includePrivate: false, lastSyncedAt: Date.now() }); // 关注列表新鲜，跳过列表同步
    const T = 1_800_000_000;
    h.feedPages.set('public:0', feedPage([illust(1, T), illust(2, T - 10), illust(9, T, { visible: false })], 30));
    h.feedPages.set('public:30', feedPage([illust(3, T - 20)], null));
    const ctx = makeCtx('smart');
    const res = await runFollowFeedEngine(REF, ctx);
    expect(h.fetchedFollowing.length).toBe(0);
    expect(h.fetchedFeed).toEqual(['public:0', 'public:30']);
    expect([...h.known].sort((a, b) => a - b)).toEqual([1, 2, 3]);
    expect(res.stored).toBe(3);
    const m = h.mirror as FollowingMirrorState;
    expect(m.feedState?.verifiedHeadTs).toBe(T);
    expect(m.feedState?.headAnchorPids?.length).toBeGreaterThan(0);
    expect(m.feedState?.pendingOffset).toBeNull();
    expect(m.feedState?.lastSyncedAt).toBeGreaterThan(0);
  });

  it('增量追新：过 24h 重叠边界且连续 2 页 ≥95% 已知时提前停止，提交新水位线', async () => {
    const T = 1_800_000_000;
    const old = new Set<number>();
    for (let i = 1; i <= 40; i++) old.add(i);
    h.known = new Set(old);
    h.before = new Set(old);
    h.mirror = makeMirror({
      includePrivate: false,
      lastSyncedAt: Date.now(),
      feedState: {
        ...emptyFeed(),
        verifiedHeadTs: T,
        headAnchorPids: [1, 2, 3],
        lastSyncedAt: T - 100,
        pendingOffset: null,
      },
    });
    // 第 1 页：1 条新作 + 29 条已知（ratio 29/30≈0.967），尚未过 24h 边界
    h.feedPages.set(
      'public:0',
      feedPage([illust(41, T + 100), ...Array.from({ length: 29 }, (_, i) => illust(i + 1, T - 1000 - i))], 30),
    );
    // 第 2 页：30 条全部已知且全部早于 T-24h → 满足边界 + 连续两页已知 → 停止
    h.feedPages.set(
      'public:30',
      feedPage(Array.from({ length: 30 }, (_, i) => illust(i + 11, T - 90_000 - i)), 60),
    );
    // public:60 故意不放，若继续翻页会抛错
    const ctx = makeCtx('smart');
    const res = await runFollowFeedEngine(REF, ctx);
    expect(h.fetchedFeed).toEqual(['public:0', 'public:30']);
    expect(res.stored).toBe(1);
    expect(h.known.has(41)).toBe(true);
    const m = h.mirror as FollowingMirrorState;
    expect(m.feedState?.verifiedHeadTs).toBe(T + 100);
    expect(m.feedState?.pendingOffset).toBeNull();
    expect(m.feedState?.headAnchorPids?.[0]).toBe(41);
  });

  it('关注新作 offset 400 截断：已扫到的顶部提交水位线，不丢已归档作品', async () => {
    const T = 1_800_000_000;
    h.mirror = makeMirror({ includePrivate: false, lastSyncedAt: Date.now() });
    h.feedPages.set('public:0', feedPage([illust(1, T)], 30));
    h.feedThrows.push('public:30');
    const ctx = makeCtx('smart');
    await runFollowFeedEngine(REF, ctx);
    const m = h.mirror as FollowingMirrorState;
    expect(h.known.has(1)).toBe(true);
    expect(m.feedState?.pendingOffset).toBeNull();
    expect(m.feedState?.verifiedHeadTs).toBe(T);
    expect(h.fetchedFeed).toEqual(['public:0', 'public:30']);
  });

  it('关闭包含私密后再开启：自动完整刷新当前窗口，不因旧水位线早停漏掉私密画师作品', async () => {
    const T = 1_800_000_000;
    const old = new Set<number>();
    for (let i = 1; i <= 40; i++) old.add(i);
    h.known = new Set(old);
    h.before = new Set(old);
    h.mirror = makeMirror({
      includePrivate: true,
      lastSyncedAt: Date.now(),
      feedState: {
        ...emptyFeed(),
        verifiedHeadTs: T,
        headAnchorPids: [1, 2, 3],
        lastSyncedAt: T - 100,
        lastIncludePrivate: false,
      },
    });
    h.feedPages.set(
      'all:0',
      feedPage([illust(41, T + 100), ...Array.from({ length: 29 }, (_, i) => illust(i + 1, T - 1000 - i))], 30),
    );
    h.feedPages.set(
      'all:30',
      feedPage(Array.from({ length: 30 }, (_, i) => illust(i + 11, T - 90_000 - i)), 60),
    );
    h.feedPages.set('all:60', feedPage([illust(42, T - 90_000)], null));
    const ctx = makeCtx('smart');
    const res = await runFollowFeedEngine(REF, ctx);
    expect(h.fetchedFeed).toEqual(['all:0', 'all:30', 'all:60']);
    expect(res.stored).toBe(2);
    expect(h.known.has(42)).toBe(true);
    const m = h.mirror as FollowingMirrorState;
    expect(m.feedState?.verifiedHeadTs).toBe(T + 100);
    expect(m.feedState?.lastIncludePrivate).toBe(true);
    expect(m.feedState?.lastFullRefreshAt).toBeGreaterThan(0);
  });

  it('offset 断点超过 12 小时自动丢弃，从 offset 0 重新追新', async () => {
    const T = 1_800_000_000;
    h.known = new Set([1, 2]);
    h.before = new Set([1, 2]);
    h.mirror = makeMirror({
      includePrivate: false,
      lastSyncedAt: Date.now(),
      feedState: {
        ...emptyFeed(),
        verifiedHeadTs: T,
        pendingOffset: 30,
        pendingHeadTs: T + 5,
        pendingHeadPids: [3],
        pendingStartedAt: Date.now() - 13 * 3600_000,
      },
    });
    h.feedPages.set(
      'public:0',
      feedPage([illust(1, T - 10), illust(2, T - 20), illust(3, T + 100)], 30),
    );
    h.feedPages.set('public:30', feedPage([illust(3, T + 100)], null));
    const ctx = makeCtx('smart');
    await runFollowFeedEngine(REF, ctx);
    expect(h.fetchedFeed).toEqual(['public:0', 'public:30']);
    const m = h.mirror as FollowingMirrorState;
    expect(m.feedState?.verifiedHeadTs).toBe(T + 100);
    expect(m.feedState?.pendingOffset).toBeNull();
  });
});
