// Pixiv Web 端 ajax 接口的 URL 构造与响应类型。
// 1.8.0 起由扩展（offscreen）直接 fetch，host_permissions + credentials:'include' 带 Cookie；
// 只有直连传输失败时才回退到 content script 的同源中继。

import type { SearchTarget } from '../types';

export interface WebIllustItem {
  id: string;
  title: string;
  illustType?: number;
  xRestrict?: number;
  urls?: { mini?: string; thumb?: string; small?: string; regular?: string; original?: string };
  userId: string;
  userName: string;
  width: number;
  height: number;
  pageCount: number;
  bookmarkData?: { id?: string; isBookmarked?: boolean } | null;
  tags?: Array<string | { tag: string; translation?: string }>;
  createDate?: string;
  isAdContainer?: boolean;
}

export type WebTagTranslation = Record<string, { en?: string; zh?: string; zh_tw?: string; ko?: string; romaji?: string } | undefined>;

export interface WebSearchBody {
  illustManga?: { total?: number; data?: WebIllustItem[] };
  tagTranslation?: WebTagTranslation;
  popular?: { permanent?: WebIllustItem[]; recent?: WebIllustItem[] };
  relatedTags?: unknown;
  total?: number;
}

export interface WebDetailBody {
  id: string;
  title: string;
  illustType?: number;
  xRestrict?: number;
  userId: string;
  userName: string;
  width: number;
  height: number;
  pageCount: number;
  bookmarkCount?: number;
  likeCount?: number;
  viewCount?: number;
  createDate?: string;
  uploadDate?: string;
  urls?: { mini?: string; thumb?: string; small?: string; regular?: string; original?: string };
  tags?: { tags?: Array<{ tag: string; translated_name?: string | null }> };
}

export interface WebProfileAllBody {
  illusts?: Record<string, unknown>;
  manga?: Record<string, unknown>;
  novels?: Record<string, unknown>;
}

export const USER_BUCKETS = [10000, 5000, 1000, 500, 100] as const;

export function webSearchPath(tag: string, page: number, target: SearchTarget = 'partial'): string {
  const q = new URLSearchParams({
    word: tag,
    order: 'date_d',
    mode: 'all',
    p: String(page),
    s_mode: target === 'exact' ? 's_tag_full' : target === 'title_caption' ? 's_tc' : 's_tag',
    type: 'all',
    lang: 'zh',
  });
  return `/ajax/search/artworks/${encodeURIComponent(tag)}?${q.toString()}`;
}

/** 查询串里含空格 / OR / - / 括号时，拼 users入り 桶必须加括号，否则 AND/OR 优先级会被改写。 */
function wrapForBucket(tag: string): string {
  return /[()]|\s|(^|\s)-|(^|\s)OR(\s|$)/.test(tag) ? `( ${tag} )` : tag;
}

/** “2000users入り” 阶梯桶：用部分匹配，才能同时命中 `10000users入り` 与 `原神10000users入り`。 */
export function webBucketPath(tag: string, bucket: number, page: number): string {
  const query = `${wrapForBucket(tag)} ${bucket}users入り`;
  const q = new URLSearchParams({
    word: query,
    order: 'date_d',
    mode: 'all',
    p: String(page),
    s_mode: 's_tag',
    type: 'all',
    lang: 'zh',
  });
  return `/ajax/search/artworks/${encodeURIComponent(query)}?${q.toString()}`;
}

export function webProfileAllPath(userId: string): string {
  return `/ajax/user/${encodeURIComponent(userId)}/profile/all?lang=zh`;
}

export function webIllustDetailPath(id: number | string): string {
  return `/ajax/illust/${encodeURIComponent(String(id))}?lang=zh`;
}

export function webRecommendPath(id: number | string, limit = 18): string {
  return `/ajax/illust/${encodeURIComponent(String(id))}/recommend/init?limit=${limit}&lang=zh`;
}

export function isAdItem(item: WebIllustItem): boolean {
  return item.isAdContainer === true || !/^\d+$/.test(item.id);
}
