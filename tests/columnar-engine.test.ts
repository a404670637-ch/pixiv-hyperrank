import { describe, expect, it } from 'vitest';
import { ColumnarEngine } from '../src/worker/columnar-engine';
import { TagIndex } from '../src/worker/tag-index';
import { computeFlags, type GalleryFilter } from '../src/types';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const N = 120_000;

function buildEngine(n: number): { engine: ColumnarEngine; tags: TagIndex; rnd: () => number } {
  const rnd = mulberry32(20261213);
  const engine = new ColumnarEngine(1024);
  const tags = new TagIndex();
  const now = Math.floor(Date.now() / 1000);

  for (let i = 0; i < n; i++) {
    const id = 100_000_000 + i;
    const userId = 1 + Math.floor(rnd() * 8000);
    const bookmarks = Math.floor(rnd() * 50_000);
    const views = bookmarks * (2 + Math.floor(rnd() * 12));
    const createdAt = now - Math.floor(rnd() * 6 * 365 * 86400);
    const width = 400 + Math.floor(rnd() * 2600);
    const height = 400 + Math.floor(rnd() * 2600);
    const pageCount = 1 + Math.floor(rnd() * 8);
    const illustType = rnd() < 0.1 ? 1 : rnd() < 0.02 ? 2 : 0;
    const xRestrict = rnd() < 0.25 ? 1 : 0;
    const isAI = rnd() < 0.08;
    const flags = computeFlags({
      isAI,
      suspectedAI: !isAI && rnd() < 0.05,
      xRestrict,
      bookmarked: rnd() < 0.1,
      illustType,
      pageCount,
    });
    const { row, isNew } = engine.upsertEx({ id, userId, bookmarks, views, createdAt, width, height, pageCount, flags });
    if (isNew) {
      const ids = [tags.idOf('all'), tags.idOf(`artist:${userId % 50}`)];
      if (i % 2 === 0) ids.push(tags.idOf('even'));
      if (xRestrict > 0) ids.push(tags.idOf('r18'));
      tags.addRow(row, ids);
    }
  }
  tags.finalize();
  return { engine, tags, rnd };
}

function baseFilter(): GalleryFilter {
  return {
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
    blockedUserIds: [],
    sortMode: 'bookmarks',
    maxPerArtist: 0,
  };
}

describe('ColumnarEngine · 120k 压测', () => {
  it('12 万条筛选+排序 < 10ms，热索引 < 8MB', () => {
    const { engine, tags } = buildEngine(N);
    expect(engine.count).toBe(N);
    expect((engine.capacity * 28) / 1024 / 1024).toBeLessThan(8);

    const evenTag = tags.idOfNoCreate('even')!;
    const filter = baseFilter();
    filter.sortMode = 'hot_decay';
    filter.minBookmarks = 100;
    filter.hideSuspectedAI = true;
    filter.maxPerArtist = 2;
    filter.includeTagIds = [evenTag];

    // 预热
    for (let i = 0; i < 3; i++) engine.query(filter as never, tags);
    let best = Number.POSITIVE_INFINITY;
    let matched = 0;
    for (let i = 0; i < 5; i++) {
      const r = engine.query(filter as never, tags);
      best = Math.min(best, r.elapsedMs);
      matched = r.totalMatched;
    }
    // eslint-disable-next-line no-console
    console.log(
      `[bench] 120k 筛选+基数排序 best=${best.toFixed(2)}ms matched=${matched} hot=${((engine.capacity * 28) / 1024 / 1024).toFixed(2)}MB`,
    );
    expect(matched).toBeGreaterThan(0);
    expect(best).toBeLessThan(10);
  });

  it('二进制快照导入导出保持一致', () => {
    const { engine } = buildEngine(5000);
    // 跑一次查询，触发内部缓冲区
    engine.query({ ...baseFilter(), sortMode: 'date' } as never);
    const buf = engine.exportSnapshot();
    expect(buf.byteLength).toBe(12 + engine.count * 28);

    const restored = new ColumnarEngine(16);
    restored.importSnapshot(buf);
    expect(restored.count).toBe(engine.count);
    expect(restored.ids[0]).toBe(engine.ids[0]);
    expect(restored.bookmarks[engine.count - 1]).toBe(engine.bookmarks[engine.count - 1]);
    expect(restored.flags[1234]).toBe(engine.flags[1234]);

    const q1 = engine.query({ ...baseFilter(), sortMode: 'bookmarks' } as never);
    const q2 = restored.query({ ...baseFilter(), sortMode: 'bookmarks' } as never);
    expect([...q2.ids.slice(0, 100)]).toEqual([...q1.ids.slice(0, 100)]);
  });

  it('单画师折叠正确', () => {
    const engine = new ColumnarEngine(64);
    for (let i = 0; i < 6; i++) {
      engine.upsert(100 + i, i % 2 === 0 ? 7 : 8, 1000 + i, 0, 1700000000, 1000, 1000, 1, 0);
    }
    const r = engine.query({ ...baseFilter(), sortMode: 'bookmarks', maxPerArtist: 2 } as never);
    expect(r.totalMatched).toBe(6);
    expect(r.ids.length).toBe(4);
    expect(r.collapsedArtistCounts?.get(7)).toBe(1);
    expect(r.collapsedArtistCounts?.get(8)).toBe(1);
  });

  it('标签倒排 AND / NOT 过滤', () => {
    const engine = new ColumnarEngine(16);
    const tags = new TagIndex();
    for (let i = 0; i < 10; i++) {
      const row = engine.upsert(i + 1, 1, i * 10, 0, 1700000000, 800, 600, 1, 0);
      const ids = [tags.idOf('base')];
      if (i % 3 === 0) ids.push(tags.idOf('tri'));
      if (i % 2 === 0) ids.push(tags.idOf('even'));
      tags.addRow(row, ids);
    }
    tags.finalize();
    const r = engine.query(
      { ...baseFilter(), sortMode: 'bookmarks', includeTagIds: [tags.idOf('tri')], excludeTagIds: [tags.idOf('even')] } as never,
      tags,
    );
    // i=3,9 是 3 的倍数且不是偶数
    expect([...r.ids]).toEqual([10, 4]);
  });
});

describe('ColumnarEngine · 标签组位图', () => {
  it('组内 OR、组间 AND、排除组', () => {
    const engine = new ColumnarEngine(16);
    const tags = new TagIndex();
    const a = tags.idOf('a');
    const b = tags.idOf('b');
    const r0 = engine.upsert(1, 10, 50, 0, 1700000000, 800, 600, 1, 0);
    const r1 = engine.upsert(2, 11, 40, 0, 1700000000, 800, 600, 1, 0);
    const r2 = engine.upsert(3, 12, 30, 0, 1700000000, 800, 600, 1, 0);
    tags.addRow(r0, [a]);
    tags.addRow(r1, [b]);
    tags.addRow(r2, [a, b]);
    tags.finalize();

    const or = engine.query({ sortMode: 'bookmarks', includeTagGroups: [[a, b]] } as never, tags);
    expect([...or.ids].sort()).toEqual([1, 2, 3]);

    const and = engine.query({ sortMode: 'bookmarks', includeTagGroups: [[a], [b]] } as never, tags);
    expect([...and.ids]).toEqual([3]);

    const exclude = engine.query({ sortMode: 'bookmarks', excludeTagGroups: [[a]] } as never, tags);
    expect([...exclude.ids]).toEqual([2]);
  });
});
