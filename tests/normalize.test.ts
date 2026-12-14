import { describe, expect, it } from 'vitest';
import { AiHeuristic, fromAppIllust, fromWebDetail, fromWebItem } from '../src/net/normalize';
import type { AppIllust } from '../src/net/pixiv-app';

const baseIllust: AppIllust = {
  id: 123,
  title: 'test',
  type: 0,
  image_urls: { px_480mw: 'https://i.pximg.net/c/480x960/img-master/a_p0_master1200.jpg' },
  user: { id: 42, name: 'artist' },
  tags: [{ name: 'original' }, { name: 'AIイラスト' }],
  create_date: '2026-01-02T03:04:05+09:00',
  page_count: 1,
  width: 1200,
  height: 1600,
  x_restrict: 0,
  illust_ai_type: 2,
  total_view: 5000,
  total_bookmarks: 300,
  is_bookmarked: true,
};

describe('normalize', () => {
  it('App 作品：AI / 收藏 / 时间字段', () => {
    const w = fromAppIllust(baseIllust);
    expect(w.id).toBe(123);
    expect(w.userId).toBe(42);
    expect(w.isAI).toBe(true);
    expect(w.bookmarked).toBe(true);
    expect(w.bookmarks).toBe(300);
    expect(w.views).toBe(5000);
    expect(w.createdAt).toBe(Math.floor(Date.parse('2026-01-02T03:04:05+09:00') / 1000));
    expect(w.tags).toContain('AIイラスト');
  });

  it('Web 列表项没有收藏数（需详情补全）', () => {
    const w = fromWebItem({
      id: '999',
      title: 'web',
      userId: '7',
      userName: 'u',
      width: 800,
      height: 600,
      pageCount: 2,
      urls: { thumb: 'https://i.pximg.net/c/360x360_70/img-master/x_p0_square1200.jpg' },
      tags: ['original', 'NovelAI'],
      createDate: '2025-05-05T00:00:00+00:00',
    });
    expect(w.bookmarks).toBe(0);
    expect(w.pageCount).toBe(2);
    expect(w.isAI).toBe(true);
  });

  it('Web 详情带精确收藏数/浏览量', () => {
    const w = fromWebDetail({
      id: '999',
      title: 'detail',
      userId: '7',
      userName: 'u',
      width: 800,
      height: 600,
      pageCount: 1,
      bookmarkCount: 4321,
      viewCount: 98765,
      createDate: '2025-05-05T00:00:00+00:00',
      illustType: 0,
      xRestrict: 1,
      urls: { thumb: 'https://i.pximg.net/x.jpg' },
      tags: { tags: [{ tag: 'R-18' }] },
    });
    expect(w.bookmarks).toBe(4321);
    expect(w.views).toBe(98765);
    expect(w.xRestrict).toBe(1);
  });

  it('疑似 AI 启发式：同画师 AI 占比高时标记未打标作品', () => {
    const h = new AiHeuristic();
    for (let i = 0; i < 7; i++) h.observe(42, true);
    h.observe(42, false);
    const w = fromAppIllust({ ...baseIllust, illust_ai_type: 1, tags: [{ name: 'original' }], total_bookmarks: 0 });
    h.apply(w);
    expect(w.suspectedAI).toBe(true);
  });
});
