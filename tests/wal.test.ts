import { describe, expect, it } from 'vitest';
import { ColumnarEngine } from '../src/worker/columnar-engine';
import { TagIndex } from '../src/worker/tag-index';
import { decodeWalChunk, encodeWalChunk } from '../src/worker/wal';
import { computeFlags, type WorkRecord } from '../src/types';

function work(id: number, over: Partial<WorkRecord> = {}): WorkRecord {
  return {
    id,
    userId: 1000 + (id % 7),
    userName: 'artist',
    title: `作品 ${id}`,
    thumbUrl: '',
    width: 1200,
    height: 1600,
    pageCount: 1,
    bookmarks: id * 3,
    views: id * 11,
    createdAt: 1_700_000_000 + id,
    illustType: 0,
    xRestrict: 0,
    isAI: false,
    suspectedAI: false,
    bookmarked: false,
    tags: ['原神', `tag${id % 3}`],
    ...over,
  };
}

function applyWal(engine: ColumnarEngine, tags: TagIndex, buf: ArrayBuffer): number {
  let added = 0;
  for (const w of decodeWalChunk(buf)) {
    const { row, isNew } = engine.upsertEx({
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
      const id = tags.idOf(t.name);
      if (t.aliases.length > 0) tags.addAliases(id, t.aliases);
      return id;
    });
    if (isNew) {
      added++;
      tags.addRow(row, ids);
    }
  }
  tags.finalize();
  return added;
}

describe('WAL 增量日志', () => {
  it('编解码往返保持热字段与标签/别名', () => {
    const records = [
      work(1, { aliases: [['Genshin Impact', '原神']] }),
      work(2, { isAI: true, xRestrict: 1, pageCount: 4 }),
      work(3, { bookmarked: true, width: 8000, height: 2000 }),
    ];
    const buf = encodeWalChunk(records);
    const rows = decodeWalChunk(buf);
    expect(rows).toHaveLength(3);
    expect(rows[0].id).toBe(1);
    expect(rows[0].tags[0]).toEqual({ name: '原神', aliases: ['Genshin Impact', '原神'] });
    expect(rows[1].flags & 1).toBe(1); // AI
    expect(rows[2].flags & 8).toBe(8); // bookmarked
    expect(rows[2].width).toBe(8000);
  });

  it('已有行写 hot-only（不带标签串），回放只更新热度', () => {
    const records = [work(1, { bookmarks: 111 }), work(2, { bookmarks: 222 }), work(3, { bookmarks: 333 })];
    const buf = encodeWalChunk(records, new Set([1]));
    const rows = decodeWalChunk(buf);
    expect(rows.map((r) => r.tags.length)).toEqual([2, 0, 0]);
    expect(rows[1].bookmarks).toBe(222);

    // 快照已有全部 3 行；随后同一批数据热度变化，只写 changed 行（hot-only）
    const engine = new ColumnarEngine(1024);
    const tags = new TagIndex();
    for (const w of records) {
      const { row, isNew } = engine.upsertEx({
        id: w.id, userId: w.userId, bookmarks: w.bookmarks, views: w.views,
        createdAt: w.createdAt, width: w.width, height: w.height, pageCount: w.pageCount,
        flags: computeFlags(w),
      });
      if (isNew) tags.addRow(row, w.tags.map((t) => tags.idOf(t)));
    }
    tags.finalize();
    const upd = [work(2, { bookmarks: 9999 }), work(3, { bookmarks: 7777 })];
    const added = applyWal(engine, tags, encodeWalChunk(upd, new Set()));
    expect(added).toBe(0);
    expect(engine.bookmarks[engine.rowOf(2)!]).toBe(9999);
    expect(engine.bookmarks[engine.rowOf(3)!]).toBe(7777);
    expect(tags.idOfNoCreate('原神')).not.toBeUndefined();
  });

  it('快照 + WAL 回放后与直接入库等价', () => {
    const direct = new ColumnarEngine(1024);
    const directTags = new TagIndex();
    const all = Array.from({ length: 10 }, (_, i) => work(100 + i));
    for (const w of all) {
      const { row, isNew } = direct.upsertEx({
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
      const ids = w.tags.map((t) => directTags.idOf(t));
      if (isNew) directTags.addRow(row, ids);
    }
    directTags.finalize();

    // 前 6 条进快照，后 4 条只进 WAL
    const base = new ColumnarEngine(1024);
    const baseTags = new TagIndex();
    for (const w of all.slice(0, 6)) {
      const { row, isNew } = base.upsertEx({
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
      const ids = w.tags.map((t) => baseTags.idOf(t));
      if (isNew) baseTags.addRow(row, ids);
    }
    baseTags.finalize();
    const snap = base.exportSnapshot();
    const dict = baseTags.exportDict();
    const index = baseTags.exportIndex();

    const restored = new ColumnarEngine(1024);
    const restoredTags = new TagIndex();
    restored.importSnapshot(snap);
    restoredTags.importDict(dict);
    restoredTags.importIndex(index);
    expect(applyWal(restored, restoredTags, encodeWalChunk(all.slice(6)))).toBe(4);
    expect(restored.count).toBe(10);
    expect(restoredTags.size).toBe(directTags.size);

    // 重复回放同一 WAL 是幂等的
    expect(applyWal(restored, restoredTags, encodeWalChunk(all.slice(6)))).toBe(0);
    expect(restored.count).toBe(10);

    // 标签倒排包含所有行
    const genshin = restoredTags.idOfNoCreate('原神');
    expect(restoredTags.countOf(genshin!)).toBe(10);
  });
});
