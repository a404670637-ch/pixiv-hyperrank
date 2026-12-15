import { describe, expect, it } from 'vitest';
import { ColumnarEngine } from '../src/worker/columnar-engine';
import { DEFAULT_FILTER, collectionKeyOf, followFeedCollectionKey, parseCollectionKey } from '../src/types';

describe('follow_feed 集合 key', () => {
  it('follow_feed:<userId> 可以往返解析', () => {
    const key = followFeedCollectionKey('9876');
    expect(key).toBe('follow_feed:9876');
    expect(collectionKeyOf({ kind: 'follow_feed', id: '9876', label: '关注新作' })).toBe('follow_feed:9876');
    const parsed = parseCollectionKey(key);
    expect(parsed?.kind).toBe('follow_feed');
    expect(parsed?.id).toBe('9876');
  });
});

describe('ColumnarEngine 关注新作 scope（按画师 userId）', () => {
  function makeEngine(): ColumnarEngine {
    const e = new ColumnarEngine(16);
    const userIds = [1, 2, 1, 3, 4];
    for (let i = 0; i < userIds.length; i++) {
      e.upsertEx({
        id: 200 + i,
        userId: userIds[i],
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

  it('allowedUserIds 只放行指定画师的行', () => {
    const e = makeEngine();
    const r = e.query(
      { ...DEFAULT_FILTER, sortMode: 'date', followAllowedUserIds: new Set([1, 3]) } as never,
      undefined,
    );
    expect([...r.ids].sort((a, b) => a - b)).toEqual([200, 202, 203]);
  });

  it('allowedUserIds 为空集合必须返回 0 条，不能退化成不限', () => {
    const e = makeEngine();
    const r = e.query(
      { ...DEFAULT_FILTER, sortMode: 'date', followAllowedUserIds: new Set<number>() } as never,
      undefined,
    );
    expect(r.totalMatched).toBe(0);
    expect(r.ids.length).toBe(0);
  });

  it('excludedUserIds 跳过已取关/已分组的画师，可与 allowed 叠加', () => {
    const e = makeEngine();
    const r1 = e.query(
      { ...DEFAULT_FILTER, sortMode: 'date', followExcludedUserIds: new Set([2]) } as never,
      undefined,
    );
    expect([...r1.ids].sort((a, b) => a - b)).toEqual([200, 202, 203, 204]);
    const r2 = e.query(
      {
        ...DEFAULT_FILTER,
        sortMode: 'date',
        followAllowedUserIds: new Set([1, 2]),
        followExcludedUserIds: new Set([2]),
      } as never,
      undefined,
    );
    expect([...r2.ids].sort((a, b) => a - b)).toEqual([200, 202]);
  });
});
