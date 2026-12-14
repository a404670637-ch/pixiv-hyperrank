import { describe, expect, it } from 'vitest';
import { ColumnarEngine } from '../src/worker/columnar-engine';
import { TagIndex } from '../src/worker/tag-index';
import { computeFlags, type WorkRecord } from '../src/types';

function work(id: number, ts: number, bookmarks: number, tags: string[]): WorkRecord {
  return {
    id,
    userId: 1,
    userName: 'a',
    title: `w${id}`,
    thumbUrl: '',
    width: 1000,
    height: 1400,
    pageCount: 1,
    bookmarks,
    views: 0,
    createdAt: ts,
    illustType: 0,
    xRestrict: 0,
    isAI: false,
    suspectedAI: false,
    bookmarked: false,
    tags,
  };
}

function addRow(engine: ColumnarEngine, tags: TagIndex, w: WorkRecord): void {
  const { row, isNew } = engine.upsertEx({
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
  if (isNew) tags.addRow(row, w.tags.map((t) => tags.idOf(t)));
}

describe('TagIndex · CSR 基线 + 增量', () => {
  it('CSR v2 导出/导入后倒排与合并增量正确', () => {
    const t = new TagIndex();
    const a = t.idOf('A');
    const b = t.idOf('B');
    t.addRow(0, [a]);
    t.addRow(1, [a, b]);
    t.addRow(2, [b]);

    const dict = t.exportDict();
    const index = t.exportIndex(); // 导出时 compact，delta 清空

    const r = new TagIndex();
    r.importDict(dict);
    r.importIndex(index);
    expect([...(r.listOf(a) ?? [])]).toEqual([0, 1]);
    expect([...(r.listOf(b) ?? [])]).toEqual([1, 2]);

    // 压缩后新增的行进入 delta，listOf 懒合并
    r.addRow(3, [b]);
    r.addRow(4, [a, b]);
    expect([...(r.listOf(b) ?? [])]).toEqual([1, 2, 3, 4]);
    expect([...(r.listOf(a) ?? [])]).toEqual([0, 1, 4]);

    // 再压缩导出，增量被折叠进 CSR
    const index2 = r.exportIndex();
    const r2 = new TagIndex();
    r2.importDict(dict);
    r2.importIndex(index2);
    expect([...(r2.listOf(b) ?? [])]).toEqual([1, 2, 3, 4]);
  });

  it('兼容读取旧版 v1 倒排（tid/len/rows 逐条）', () => {
    const entries: Array<{ tid: number; rows: number[] }> = [
      { tid: 0, rows: [0, 3] },
      { tid: 2, rows: [1] },
    ];
    let words = 3;
    for (const e of entries) words += 2 + e.rows.length;
    const buf = new ArrayBuffer(words * 4);
    const u32 = new Uint32Array(buf);
    u32[0] = 0x50585449;
    u32[1] = 1;
    u32[2] = entries.length;
    let c = 3;
    for (const e of entries) {
      u32[c++] = e.tid;
      u32[c++] = e.rows.length;
      for (const r of e.rows) u32[c++] = r;
    }
    const t = new TagIndex();
    t.importDict(new TagIndex().exportDict()); // 空字典，仅为初始化
    t.importIndex(buf);
    expect([...(t.listOf(0) ?? [])]).toEqual([0, 3]);
    expect([...(t.listOf(2) ?? [])]).toEqual([1]);
    expect(t.countOf(1)).toBe(0);
  });
});

describe('ColumnarEngine · 压缩时按 createdAt 物理重排', () => {
  it('热列按时间降序、pidToRow 重建、倒排同步重映射', () => {
    const engine = new ColumnarEngine(64);
    const tags = new TagIndex();
    // 行号 0(ts100) / 1(ts300) / 2(ts200)
    addRow(engine, tags, work(11, 100, 5, ['x']));
    addRow(engine, tags, work(12, 300, 5, ['x', 'y']));
    addRow(engine, tags, work(13, 200, 5, ['y']));
    const x = tags.idOfNoCreate('x')!;
    const y = tags.idOfNoCreate('y')!;

    const oldToNew = engine.reorderByCreatedAtDesc();
    expect([...oldToNew]).toEqual([2, 0, 1]); // 旧0(100)->2, 旧1(300)->0, 旧2(200)->1
    expect([...engine.ids.subarray(0, 3)]).toEqual([12, 13, 11]);
    expect([...engine.createdAt.subarray(0, 3)]).toEqual([300, 200, 100]);
    expect(engine.rowOf(12)).toBe(0);
    expect(engine.rowOf(13)).toBe(1);
    expect(engine.rowOf(11)).toBe(2);

    tags.remapRows(oldToNew);
    expect([...(tags.listOf(x) ?? [])]).toEqual([0, 2]);
    expect([...(tags.listOf(y) ?? [])]).toEqual([0, 1]);
  });
});
