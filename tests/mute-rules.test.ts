import { describe, expect, it } from 'vitest';
import { tagMatchesMuteRule, workMutedByTagRules } from '../src/worker/mute-match';
import { ColumnarEngine } from '../src/worker/columnar-engine';
import { computeFlags, type WorkRecord } from '../src/types';

describe('全局屏蔽 · 标签规则匹配', () => {
  it('精确模式匹配正式名与官方别名，并做 NFKC + 大小写归一', () => {
    expect(tagMatchesMuteRule('黒タイツ', ['黑丝', 'thigh-high'], { pattern: '黑丝', mode: 'exact' })).toBe(true);
    expect(tagMatchesMuteRule('黒タイツ', ['黑丝'], { pattern: '黑', mode: 'exact' })).toBe(false);
    expect(tagMatchesMuteRule('Blue Archive', undefined, { pattern: 'ｂｌｕｅ　ａｒｃｈｉｖｅ', mode: 'exact' })).toBe(true);
    expect(tagMatchesMuteRule('黒タイツ', ['黑丝'], { pattern: '黑丝', mode: 'contains' })).toBe(true);
  });

  it('包含模式命中子标签（足 → 裸足/3本足），精确模式不命中', () => {
    expect(tagMatchesMuteRule('裸足', [], { pattern: '足', mode: 'contains' })).toBe(true);
    expect(tagMatchesMuteRule('3本足', [], { pattern: '足', mode: 'contains' })).toBe(true);
    expect(tagMatchesMuteRule('裸足', [], { pattern: '足', mode: 'exact' })).toBe(false);
    expect(tagMatchesMuteRule('足', [], { pattern: '足', mode: 'exact' })).toBe(true);
  });

  it('作品的任一标签/别名命中规则即视为屏蔽', () => {
    const rules = [
      { pattern: '黑丝', mode: 'exact' as const },
      { pattern: '足', mode: 'contains' as const },
    ];
    expect(workMutedByTagRules(['オリジナル', '黒タイツ'], [['原创'], ['黑丝']], rules)).toBe(true);
    expect(workMutedByTagRules(['裸足'], undefined, rules)).toBe(true);
    expect(workMutedByTagRules(['女の子'], [['女孩']], rules)).toBe(false);
    expect(workMutedByTagRules(['任何'], undefined, [])).toBe(false);
  });
});

function rec(id: number, userId: number, tags: string[]): WorkRecord {
  return {
    id,
    userId,
    userName: 'a',
    title: `w${id}`,
    thumbUrl: '',
    width: 1000,
    height: 1400,
    pageCount: 1,
    bookmarks: 10,
    views: 0,
    createdAt: 1_700_000_000 + id,
    illustType: 0,
    xRestrict: 0,
    isAI: false,
    suspectedAI: false,
    bookmarked: false,
    tags,
  };
}

describe('全局屏蔽 · 引擎位图过滤', () => {
  it('globalExcludeBits 命中的行被排除，并与现有过滤互不影响', () => {
    const e = new ColumnarEngine(32);
    const works = [rec(1, 100, ['a']), rec(2, 200, ['b']), rec(3, 300, ['a']), rec(4, 400, ['b'])];
    for (const w of works) e.upsert(w.id, w.userId, w.bookmarks, w.views, w.createdAt, w.width, w.height, w.pageCount, computeFlags(w));
    const bits = new Uint32Array(Math.ceil(e.capacity / 32));
    // 屏蔽行 0 与行 2
    bits[0] |= 1 | 4;
    const result = e.query({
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
      sortMode: 'bookmarks',
      maxPerArtist: 0,
      blockedUserIds: new Set(),
      globalExcludeBits: bits,
    });
    expect([...result.ids].sort()).toEqual([2, 4]);
  });
});
