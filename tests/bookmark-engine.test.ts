import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskCheckpoint } from '../src/types';
import type { EngineContext } from '../src/net/engines/types';

const h = vi.hoisted(() => ({
  pages: new Map<string, unknown>(),
  mirror: null as unknown,
  known: new Set<number>(),
  before: new Set<number>(),
  fetched: [] as string[],
}));

vi.mock('../src/net/pixiv-app', () => {
  class PixivAppClient {
    constructor(_tokens: unknown) {}
    async bookmarksIllust(params: { restrict: string; maxBookmarkId?: string | null }) {
      const key = `${params.restrict}:${params.maxBookmarkId ?? 'HEAD'}`;
      h.fetched.push(key);
      const page = h.pages.get(key);
      if (!page) throw new Error(`unexpected page ${key}`);
      return page;
    }
  }
  return {
    PixivAppClient,
    getValidTokens: vi.fn(async () => ({ userId: '1', userName: 'tester', accessToken: 'a', refreshToken: 'r', expiresAt: 0, source: 'oauth' })),
    AuthRequiredError: class AuthRequiredError extends Error {},
  };
});

vi.mock('../src/storage/bookmark-mirror', () => ({
  ensureBookmarkMirror: vi.fn(async () => h.mirror),
  saveBookmarkMirror: vi.fn(async (m: unknown) => {
    h.mirror = m;
  }),
  emptyStream: () => ({ cursor: null, exhausted: false, headAnchorPids: [] }),
}));

import { runBookmarkEngine } from '../src/net/engines/bookmark-engine';
import type { BookmarkMirrorState } from '../src/types';

function illust(id: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    title: `t${id}`,
    type: 0,
    image_urls: {},
    user: { id: 100, name: 'artist' },
    tags: [],
    create_date: '2024-01-01T00:00:00+09:00',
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

function page(illusts: unknown[], next: string | null) {
  return { illusts, next_url: next };
}

function nextUrl(stream: string, id: string) {
  return `https://app-api.pixiv.net/v1/user/bookmarks/illust?user_id=1&restrict=${stream}&max_bookmark_id=${id}&filter=for_android`;
}

function makeMirror(over: Partial<BookmarkMirrorState> = {}): BookmarkMirrorState {
  return {
    userId: 1,
    userName: 'tester',
    includePrivate: true,
    publicStream: { cursor: null, exhausted: false, headAnchorPids: [] },
    privateStream: { cursor: null, exhausted: false, headAnchorPids: [] },
    privatePids: [],
    removedPids: [],
    lastTopSyncedAt: 0,
    lastFullReconciledAt: 0,
    ...over,
  };
}

function makeCtx(action: TaskCheckpoint['syncAction'], onAbort?: () => void): EngineContext {
  const task = {
    key: 'bookmarks:1',
    kind: 'bookmarks',
    id: '1',
    label: '我的收藏夹',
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
    checkAbort: () => {
      onAbort?.();
    },
    maxWorks: 0,
    maxDetails: 0,
    maxRequests: 0,
    requestsUsed: () => 0,
    hasPids: async (ids) => ids.map((id) => h.known.has(id)),
    allPids: async () => Uint32Array.from(h.known),
  };
}

const REF = { kind: 'bookmarks' as const, id: '1', label: '我的收藏夹' };

beforeEach(() => {
  h.pages.clear();
  h.known.clear();
  h.before.clear();
  h.fetched.length = 0;
  h.mirror = makeMirror();
});

describe('bookmark engine', () => {
  it('首次智能同步：公开+私密两条流顺序翻页，跳过不可见占位作品并跟随 next_url', async () => {
    h.mirror = makeMirror();
    h.pages.set('public:HEAD', page([illust(1), illust(2), illust(3), illust(9, { visible: false })], nextUrl('public', '50')));
    h.pages.set('public:50', page([illust(4), illust(5)], null));
    h.pages.set('private:HEAD', page([illust(6)], null));
    const before = new Set(h.known);
    h.before = before;

    const ctx = makeCtx('smart');
    const res = await runBookmarkEngine(REF, ctx);
    expect(res.scanned).toBe(6);
    expect(res.stored).toBe(6);
    expect([...h.known].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
    const m = h.mirror as BookmarkMirrorState;
    expect(m.publicStream.exhausted).toBe(true);
    expect(m.publicStream.cursor).toBeNull();
    expect(m.privateStream.exhausted).toBe(true);
    expect(m.privatePids).toEqual([6]);
    // 不可见占位 9 不得入库，且不应中断翻页（public:50 被请求到了）
    expect(h.pages.size).toBe(3);
  });

  it('已触底镜像的顶部追新：连续 2 页 ≥95% 已知后停止，不继续翻更早页面', async () => {
    const oldKnown = new Set<number>();
    for (let i = 1; i <= 60; i++) oldKnown.add(i);
    h.known = new Set(oldKnown);
    h.before = new Set(oldKnown);
    h.mirror = makeMirror({
      includePrivate: false,
      publicStream: { cursor: null, exhausted: true, headAnchorPids: [1] },
    });
    h.pages.set(
      'public:HEAD',
      page([illust(61), ...Array.from({ length: 29 }, (_, i) => illust(i + 1))], nextUrl('public', '50')),
    );
    h.pages.set(
      'public:50',
      page(Array.from({ length: 30 }, (_, i) => illust(i + 30)), nextUrl('public', '100')),
    );
    // public:100 故意不放：若继续翻页会抛错
    const ctx = makeCtx('smart');
    const res = await runBookmarkEngine(REF, ctx);
    expect(res.stored).toBe(1);
    expect(h.known.has(61)).toBe(true);
    const m = h.mirror as BookmarkMirrorState;
    expect(m.publicStream.exhausted).toBe(true);
    expect(m.publicStream.cursor).toBeNull();
  });

  it('顶部追新：removedPids 重收藏 / 私密转公开的 PID 不算本流已知，不提前停止', async () => {
    const oldKnown = new Set<number>();
    for (let i = 1; i <= 60; i++) oldKnown.add(i);
    oldKnown.add(61); // 曾在库，但刚取消又重新收藏
    oldKnown.add(62); // 曾在库，但从私密改成公开
    h.known = new Set(oldKnown);
    h.before = new Set(oldKnown);
    h.mirror = makeMirror({
      includePrivate: false,
      publicStream: { cursor: null, exhausted: true, headAnchorPids: [1] },
      removedPids: [61],
      privatePids: [62],
    });
    h.pages.set(
      'public:HEAD',
      page([illust(61), illust(62), ...Array.from({ length: 28 }, (_, i) => illust(i + 1))], nextUrl('public', '50')),
    );
    h.pages.set(
      'public:50',
      page([illust(61), illust(62), ...Array.from({ length: 28 }, (_, i) => illust(i + 29))], nextUrl('public', '100')),
    );
    h.pages.set(
      'public:100',
      page(Array.from({ length: 30 }, (_, i) => illust(i + 57)), null),
    );
    const ctx = makeCtx('smart');
    await runBookmarkEngine(REF, ctx);
    // 若用朴素的 hasPid 判定，会在第 2 页就误停；正确逻辑必须翻到第 3 页。
    expect(h.fetched).toContain('public:100');
    const m = h.mirror as BookmarkMirrorState;
    expect(m.removedPids).not.toContain(61);
    expect(m.privatePids).not.toContain(62);
  });

  it('完整对账：两条流都跑完后才把未出现的旧 PID 记入 removedPids', async () => {
    h.known = new Set([1, 2, 3, 4]);
    h.before = new Set([1, 2, 3, 4]);
    h.mirror = makeMirror({
      publicStream: { cursor: '999', exhausted: true, headAnchorPids: [] },
      privateStream: { cursor: '999', exhausted: true, headAnchorPids: [] },
      privatePids: [1, 2, 3, 4],
      removedPids: [88],
    });
    h.pages.set('public:HEAD', page([illust(1), illust(2)], null));
    h.pages.set('private:HEAD', page([illust(3)], null));
    const ctx = makeCtx('full');
    const res = await runBookmarkEngine(REF, ctx);
    expect(res.scanned).toBe(3);
    const m = h.mirror as BookmarkMirrorState;
    expect(m.removedPids).toEqual([4]);
    expect(m.privatePids).toEqual([3]);
    expect(m.publicStream.exhausted).toBe(true);
    expect(m.privateStream.exhausted).toBe(true);
    expect(m.lastFullReconciledAt).toBeGreaterThan(0);
  });

  it('完整对账中途暂停：不清理旧收藏，保留已扫断点', async () => {
    h.known = new Set([1, 2, 3]);
    h.before = new Set([1, 2, 3]);
    h.mirror = makeMirror({
      includePrivate: false,
      publicStream: { cursor: null, exhausted: false, headAnchorPids: [] },
      privatePids: [3],
      removedPids: [99],
    });
    h.pages.set('public:HEAD', page([illust(1)], nextUrl('public', '50')));
    h.pages.set('public:50', page([illust(2)], null));
    let calls = 0;
    const ctx = makeCtx('full', () => {
      calls++;
      if (calls >= 2) throw new Error('aborted');
    });
    await expect(runBookmarkEngine(REF, ctx)).rejects.toThrow('aborted');
    const m = h.mirror as BookmarkMirrorState;
    expect(m.removedPids).toEqual([99]);
    expect(m.lastFullReconciledAt).toBe(0);
    expect(m.publicStream.cursor).toBe('50');
    expect(m.publicStream.exhausted).toBe(false);
    // 未勾选私密时完整对账不应把旧 privatePids 丢掉
    expect(m.privatePids).toEqual([3]);
  });

  it('仅追新（top）在空镜像上也只翻有限的顶部页数，不误标为已触底', async () => {
    h.mirror = makeMirror({ includePrivate: false });
    // 生成 12 页（每次 next 指向下一页），top 最多 10 页
    for (let i = 0; i < 12; i++) {
      const key = i === 0 ? 'public:HEAD' : `public:${i * 10}`;
      h.pages.set(key, page([illust(i + 1)], nextUrl('public', String((i + 1) * 10))));
    }
    const ctx = makeCtx('top');
    const res = await runBookmarkEngine(REF, ctx);
    expect(res.stored).toBe(10);
    const m = h.mirror as BookmarkMirrorState;
    expect(m.publicStream.exhausted).toBe(false);
  });
});
