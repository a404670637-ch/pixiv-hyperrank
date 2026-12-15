import { describe, expect, it } from 'vitest';
import { ColumnarEngine } from '../src/worker/columnar-engine';
import { DEFAULT_FILTER, bookmarkCollectionKey, collectionKeyOf, parseCollectionKey } from '../src/types';
import { parseNextBookmarkId } from '../src/net/engines/bookmark-engine';

describe('bookmarks 集合 key 与游标解析', () => {
  it('bookmarks:<userId> 可以往返解析，不带 tag 后缀', () => {
    const key = bookmarkCollectionKey('12345');
    expect(key).toBe('bookmarks:12345');
    const ref = { kind: 'bookmarks' as const, id: '12345', label: '我的收藏夹' };
    expect(collectionKeyOf(ref)).toBe('bookmarks:12345');
    const parsed = parseCollectionKey(key);
    expect(parsed?.kind).toBe('bookmarks');
    expect(parsed?.id).toBe('12345');
  });

  it('parseNextBookmarkId 从 next_url 中取 max_bookmark_id', () => {
    expect(
      parseNextBookmarkId(
        'https://app-api.pixiv.net/v1/user/bookmarks/illust?user_id=1&restrict=public&max_bookmark_id=987654321&filter=for_android',
      ),
    ).toBe('987654321');
    expect(parseNextBookmarkId('https://app-api.pixiv.net/v1/user/bookmarks/illust?user_id=1')).toBeNull();
    expect(parseNextBookmarkId(null)).toBeNull();
    expect(parseNextBookmarkId('not a url')).toBeNull();
  });
});

describe('ColumnarEngine 收藏夹 scope 位图', () => {
  function makeEngine(): ColumnarEngine {
    const e = new ColumnarEngine(16);
    for (let i = 0; i < 5; i++) {
      e.upsertEx({
        id: 100 + i,
        userId: 1,
        bookmarks: i,
        views: 0,
        createdAt: 1_700_000_000 + i,
        width: 100,
        height: 100,
        pageCount: 1,
        flags: 0,
      });
    }
    return e;
  }

  it('scopeAllowedBits 只放行置 1 的行，scopeExcludedBits 跳过置 1 的行', () => {
    const e = makeEngine();
    const allowed = new Uint32Array(1);
    allowed[0] = (1 << 0) | (1 << 2) | (1 << 4);
    const excluded = new Uint32Array(1);
    excluded[0] = 1 << 2;
    const r = e.query(
      {
        ...DEFAULT_FILTER,
        sortMode: 'date',
        scopeAllowedBits: allowed,
        scopeExcludedBits: excluded,
      } as never,
      undefined,
    );
    expect([...r.ids]).toEqual([104, 100]);
  });

  it('只给 scopeExcludedBits 时跳过指定行（removedPids/已分组/私密）', () => {
    const e = makeEngine();
    const excluded = new Uint32Array(1);
    excluded[0] = (1 << 1) | (1 << 3);
    const r = e.query({ ...DEFAULT_FILTER, sortMode: 'date', scopeExcludedBits: excluded } as never, undefined);
    expect([...r.ids].sort((a, b) => a - b)).toEqual([100, 102, 104]);
  });

  it('交集为空（全 0 allow 位图）返回 0 条，而不是退化放行全库', () => {
    const e = makeEngine();
    const allowed = new Uint32Array(1); // 例如 私密 ∩ 一个没有私密作品的分组
    const excluded = new Uint32Array(1);
    const r = e.query({ ...DEFAULT_FILTER, sortMode: 'date', scopeAllowedBits: allowed, scopeExcludedBits: excluded } as never, undefined);
    expect(r.totalMatched).toBe(0);
    expect(r.ids.length).toBe(0);
  });

  it('位图不覆盖的行按未放行处理（越界安全）', () => {
    const e = makeEngine();
    const allowed = new Uint32Array(1);
    allowed[0] = 1 << 0;
    const excluded = new Uint32Array(1);
    excluded[0] = 0;
    const r = e.query({ ...DEFAULT_FILTER, sortMode: 'date', scopeAllowedBits: allowed, scopeExcludedBits: excluded } as never, undefined);
    expect([...r.ids]).toEqual([100]);
  });
});
