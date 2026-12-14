import { describe, expect, it } from 'vitest';
import { TagIndex } from '../src/worker/tag-index';

describe('TagIndex · 别名与模糊匹配', () => {
  it('子串匹配命中正式名与别名', () => {
    const t = new TagIndex();
    const bare = t.idOf('裸足');
    t.addAliases(bare, ['barefoot']);
    const sole = t.idOf('足裏');
    const black = t.idOf('黒タイツ');
    t.addAliases(black, ['黑丝', 'thigh-high']);

    t.addRow(0, [bare]);
    t.addRow(1, [sole]);
    t.addRow(2, [black]);
    t.addRow(3, [black]);
    t.finalize();

    const jp = t.fuzzy('足');
    expect(jp.map((x) => x.name)).toEqual(expect.arrayContaining(['裸足', '足裏']));

    const cn = t.fuzzy('黑丝');
    expect(cn[0]?.name).toBe('黒タイツ');
    expect(cn[0]?.aliases).toContain('黑丝');
    expect(cn[0]?.count).toBe(2);

    expect(t.fuzzy('nothing')).toHaveLength(0);
  });

  it('字典 v2 导出/导入保留别名', () => {
    const t = new TagIndex();
    const id = t.idOf('黒タイツ');
    t.addAliases(id, ['黑丝', 'thigh-high']);
    t.idOf('裸足');
    const buf = t.exportDict();
    const restored = new TagIndex();
    restored.importDict(buf);
    expect(restored.names).toEqual(['黒タイツ', '裸足']);
    expect(restored.aliasList[0]).toEqual(['黑丝', 'thigh-high']);
    expect(restored.fuzzy('黑丝')[0]?.name).toBe('黒タイツ');
  });

  it('兼容读取旧版 v1 字典（只有名字）', () => {
    const enc = new TextEncoder();
    const names = ['foo', 'bar'];
    let bytes = 12;
    const encoded = names.map((n) => enc.encode(n));
    for (const e of encoded) bytes += 4 + e.length;
    const buf = new ArrayBuffer(bytes);
    const dv = new DataView(buf);
    const head = new Uint32Array(buf, 0, 3);
    head[0] = 0x50585444;
    head[1] = 1;
    head[2] = names.length;
    let off = 12;
    for (const e of encoded) {
      dv.setUint32(off, e.length, true);
      off += 4;
      new Uint8Array(buf, off, e.length).set(e);
      off += e.length;
    }
    const t = new TagIndex();
    t.importDict(buf);
    expect(t.names).toEqual(['foo', 'bar']);
    expect(t.aliasList).toEqual([[], []]);
  });
});
