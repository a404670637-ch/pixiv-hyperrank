import { describe, expect, it } from 'vitest';
import { ColumnarEngine } from '../src/worker/columnar-engine';
import { WorkFlags, computeFlags, type WorkRecord } from '../src/types';

function rec(id: number, bookmarks: number, createdAt: number, unenriched = false): WorkRecord {
  return {
    id,
    userId: id,
    userName: 'a',
    title: `w${id}`,
    thumbUrl: '',
    width: 1000,
    height: 1400,
    pageCount: 1,
    bookmarks,
    views: 0,
    createdAt,
    illustType: 0,
    xRestrict: 0,
    isAI: false,
    suspectedAI: false,
    bookmarked: false,
    statsUnenriched: unenriched,
    tags: ['t'],
  };
}

function add(engine: ColumnarEngine, w: WorkRecord): void {
  engine.upsert(w.id, w.userId, w.bookmarks, w.views, w.createdAt, w.width, w.height, w.pageCount, computeFlags(w));
}

function q(engine: ColumnarEngine, sortMode: 'bookmarks' | 'date', minBookmarks = 0) {
  return engine.query({
    hideAI: false,
    hideSuspectedAI: false,
    hideBookmarked: false,
    r18Mode: 'all',
    minBookmarks,
    minWidth: 0,
    minHeight: 0,
    orientation: 'all',
    dateStart: 0,
    dateEnd: 0,
    singlePageOnly: false,
    sortMode,
    maxPerArtist: 0,
    blockedUserIds: new Set(),
  });
}

describe('引擎 A 未补全收藏数', () => {
  it('人气排序时已补全在前（含真实 0），未补全按时间垫后', () => {
    const e = new ColumnarEngine(32);
    add(e, rec(1, 0, 100)); // 已补全、真实 0
    add(e, rec(2, 10, 200)); // 已补全
    add(e, rec(3, 0, 300, true)); // 未补全
    add(e, rec(4, 0, 400, true)); // 未补全

    const r = q(e, 'bookmarks');
    expect([...r.ids]).toEqual([2, 1, 4, 3]);
    expect(r.unenrichedTotal).toBe(2);
    expect([...r.unenrichedIds]).toEqual([4, 3]);
  });

  it('最低收藏数筛选排除未补全（未知不等于 0）', () => {
    const e = new ColumnarEngine(32);
    add(e, rec(1, 0, 100));
    add(e, rec(2, 10, 200));
    add(e, rec(3, 0, 300, true));
    const r = q(e, 'bookmarks', 1);
    expect([...r.ids]).toEqual([2]);
    expect(r.unenrichedTotal).toBe(1);
  });

  it('按投稿时间排序时不拆分，未补全按真实 createdAt 混排', () => {
    const e = new ColumnarEngine(32);
    add(e, rec(1, 0, 100));
    add(e, rec(2, 10, 200));
    add(e, rec(3, 0, 300, true));
    const r = q(e, 'date');
    expect([...r.ids]).toEqual([3, 2, 1]);
  });

  it('列表刷新不会把已补全的收藏数/标记覆盖回未补全', () => {
    const e = new ColumnarEngine(32);
    add(e, rec(1, 0, 100, true));
    expect(e.flags[0] & WorkFlags.STATS_UNENRICHED).toBe(WorkFlags.STATS_UNENRICHED);

    // 详情补全
    add(e, rec(1, 42, 100, false));
    expect(e.bookmarks[e.rowOf(1)!]).toBe(42);
    expect(e.flags[0] & WorkFlags.STATS_UNENRICHED).toBe(0);

    // 后续再次列表刷新（bookmarks=0、带未补全位）不应回退
    add(e, rec(1, 0, 100, true));
    expect(e.bookmarks[e.rowOf(1)!]).toBe(42);
    expect(e.flags[0] & WorkFlags.STATS_UNENRICHED).toBe(0);
  });
});
