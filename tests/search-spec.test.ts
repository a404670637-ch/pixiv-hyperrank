import { describe, expect, it } from 'vitest';
import {
  collectionKeyOf,
  normalizeSearchQuery,
  parseCollectionKey,
  type CollectionRef,
} from '../src/types';
import { buildPhases } from '../src/net/engines/app-engine';
import { webBucketPath, webSearchPath } from '../src/net/pixiv-web';

describe('搜索表达式 · 规范化与集合 Key', () => {
  it('全角空格与连续空白归一，保留 OR / - / 括号', () => {
    expect(normalizeSearchQuery('  黒ストッキング　足  ')).toBe('黒ストッキング 足');
    expect(normalizeSearchQuery('A   B')).toBe('A B');
    expect(normalizeSearchQuery('A OR B -C')).toBe('A OR B -C');
    expect(normalizeSearchQuery('A (B OR C)')).toBe('A (B OR C)');
  });

  it('partial 保持旧 Key；exact / title_caption 有独立后缀', () => {
    const base: CollectionRef = { kind: 'tag', id: '足', label: '足' };
    expect(collectionKeyOf(base)).toBe('tag:足');
    expect(collectionKeyOf({ ...base, searchTarget: 'partial' })).toBe('tag:足');
    expect(collectionKeyOf({ ...base, searchTarget: 'exact' })).toBe('tag:足::exact');
    expect(collectionKeyOf({ ...base, searchTarget: 'title_caption' })).toBe('tag:足::title_caption');

    expect(parseCollectionKey('tag:足')).toMatchObject({ kind: 'tag', id: '足', searchTarget: undefined });
    expect(parseCollectionKey('tag:足::exact')).toMatchObject({ kind: 'tag', id: '足', searchTarget: 'exact' });
    expect(parseCollectionKey('tag:足::title_caption')).toMatchObject({
      kind: 'tag',
      id: '足',
      searchTarget: 'title_caption',
    });
    expect(parseCollectionKey('artist:123')).toMatchObject({ kind: 'artist', id: '123' });
  });
});

describe('搜索表达式 · Web / App 参数', () => {
  it('三档匹配映射到正确的 s_mode', () => {
    expect(webSearchPath('足', 1, 'partial')).toContain('s_mode=s_tag&');
    expect(webSearchPath('足', 1, 'exact')).toContain('s_mode=s_tag_full&');
    expect(webSearchPath('足', 1, 'title_caption')).toContain('s_mode=s_tc&');
  });

  it('含空格的查询拼 users入り 桶时加括号，避免 AND/OR 优先级被改写', () => {
    const path = webBucketPath('黒ストッキング 足', 1000, 1);
    expect(decodeURIComponent(path.split('?')[0])).toContain('/ajax/search/artworks/( 黒ストッキング 足 ) 1000users入り');
    const simple = webBucketPath('原神', 10000, 1);
    expect(decodeURIComponent(simple.split('?')[0])).toContain('/ajax/search/artworks/原神 10000users入り');
  });

  it('essence 桶只用于 partial；exact/title 只走近 90 天', () => {
    const partial = buildPhases('足', 'essence', '2026-12-14', 'partial');
    expect(partial.some((p) => p.label.includes('users入り'))).toBe(true);
    const exact = buildPhases('足', 'essence', '2026-12-14', 'exact');
    expect(exact).toHaveLength(1);
    expect(exact[0].label).toBe('近 90 天');
  });
});
