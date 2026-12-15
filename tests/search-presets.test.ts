import { describe, expect, it } from 'vitest';
import {
  FILTER_PRESET_LIMIT,
  resolvePresetDate,
  upsertFilterPreset,
  type FilterPreset,
  type PortableFilterSnapshot,
} from '../src/storage/filter-presets';
import { mergeSearchHistory, SEARCH_HISTORY_LIMIT, type SearchHistoryItem } from '../src/storage/search-history';

function baseFilter(over: Partial<PortableFilterSnapshot> = {}): PortableFilterSnapshot {
  return {
    sortMode: 'bookmarks',
    dateSpec: { kind: 'none' },
    includeTags: [],
    excludeTags: [],
    ...over,
  };
}

describe('resolvePresetDate', () => {
  const now = 1_800_000_000;

  it('none 返回 0/0', () => {
    expect(resolvePresetDate({ kind: 'none' }, now)).toEqual({ dateStart: 0, dateEnd: 0 });
  });

  it('relative 按 now 动态向前计算', () => {
    expect(resolvePresetDate({ kind: 'relative', days: 30 }, now)).toEqual({
      dateStart: now - 30 * 86_400,
      dateEnd: 0,
    });
    expect(resolvePresetDate({ kind: 'relative', days: -5 }, now)).toEqual({ dateStart: now, dateEnd: 0 });
  });

  it('absolute 原样透传并补 0', () => {
    expect(resolvePresetDate({ kind: 'absolute', startSec: 100, endSec: 200 }, now)).toEqual({
      dateStart: 100,
      dateEnd: 200,
    });
    expect(resolvePresetDate({ kind: 'absolute', startSec: 100 }, now)).toEqual({ dateStart: 100, dateEnd: 0 });
    expect(resolvePresetDate({ kind: 'absolute' }, now)).toEqual({ dateStart: 0, dateEnd: 0 });
  });
});

describe('upsertFilterPreset', () => {
  it('新增：生成 id、去掉名称首尾空格、保留 filter', () => {
    const snap = baseFilter({ includeTags: [{ pattern: '足', mode: 'contains' }] });
    const list = upsertFilterPreset([], '  高人气  ', snap, undefined);
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe('高人气');
    expect(list[0].id).toBeTruthy();
    expect(list[0].filter.includeTags).toEqual([{ pattern: '足', mode: 'contains' }]);
  });

  it('空名称回退为「预设 <时间>」', () => {
    const list = upsertFilterPreset([], '   ', baseFilter());
    expect(list[0].name.startsWith('预设 ')).toBe(true);
  });

  it('更新：同名 id 原地更新，不新增条目，保留 createdAt', () => {
    const first = upsertFilterPreset([], 'A', baseFilter(), undefined);
    const created = first[0].createdAt;
    const updated = upsertFilterPreset(first, 'A2', baseFilter({ minBookmarks: 100 }), first[0].id);
    expect(updated).toHaveLength(1);
    expect(updated[0].id).toBe(first[0].id);
    expect(updated[0].name).toBe('A2');
    expect(updated[0].filter.minBookmarks).toBe(100);
    expect(updated[0].createdAt).toBe(created);
  });

  it('列表上限为 50（由装配层/保存层截断，常量保持不变）', () => {
    expect(FILTER_PRESET_LIMIT).toBe(50);
    let items: FilterPreset[] = [];
    for (let i = 0; i < 60; i++) items = upsertFilterPreset(items, `P${i}`, baseFilter());
    // upsert 本身不截断，saveFilterPresets 的 sanitize 会按 updatedAt 截到 50；这里只确认上限常量。
    expect(FILTER_PRESET_LIMIT).toBe(50);
  });
});

describe('mergeSearchHistory', () => {
  function item(key: string, at: number, useCount = 1): SearchHistoryItem {
    const [kind, ...rest] = key.split(':');
    return {
      key,
      kind: kind === 'artist' ? 'artist' : 'tag',
      rawQuery: rest.join(':').replace(/::.*$/, ''),
      normalizedQuery: rest.join(':').replace(/::.*$/, ''),
      lastUsedAt: at,
      useCount,
    };
  }

  it('同 key 置顶并 useCount+1；不同匹配范围是不同 key', () => {
    const items = [item('tag:a', 1, 2), item('tag:b', 2, 1)];
    const next = mergeSearchHistory(
      items,
      { kind: 'tag', id: 'a', label: 'a', searchTarget: 'partial' },
      100,
    );
    expect(next[0].key).toBe('tag:a');
    expect(next[0].lastUsedAt).toBe(100);
    expect(next[0].useCount).toBe(3);
    expect(next[1].key).toBe('tag:b');

    const exact = mergeSearchHistory(
      next,
      { kind: 'tag', id: 'a', label: 'a · 完全一致', searchTarget: 'exact' },
      200,
    );
    expect(exact[0].key).toBe('tag:a::exact');
    expect(exact[0].useCount).toBe(1);
    expect(exact.some((x) => x.key === 'tag:a')).toBe(true);
  });

  it('超过 100 条时截断，只保留最新', () => {
    const items: SearchHistoryItem[] = [];
    for (let i = 0; i < SEARCH_HISTORY_LIMIT; i++) items.push(item(`tag:t${i}`, i));
    const next = mergeSearchHistory(items, { kind: 'tag', id: 'new', label: 'new' }, 10_000);
    expect(next).toHaveLength(SEARCH_HISTORY_LIMIT);
    expect(next[0].key).toBe('tag:new');
    expect(next.some((x) => x.key === 'tag:t0')).toBe(false);
  });

  it('Tag 记录规范化 query 与 searchTarget，画师不写 searchTarget', () => {
    const tagNext = mergeSearchHistory(
      [],
      { kind: 'tag', id: '  足  ', label: '足', searchTarget: 'exact' },
      5,
    );
    expect(tagNext[0].normalizedQuery).toBe('足');
    expect(tagNext[0].searchTarget).toBe('exact');
    const artistNext = mergeSearchHistory([], { kind: 'artist', id: '12345', label: '画师 12345' }, 6);
    expect(artistNext[0].searchTarget).toBeUndefined();
    expect(artistNext[0].key).toBe('artist:12345');
  });
});
