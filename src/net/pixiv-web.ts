// Pixiv Web 端 ajax 接口的 URL 构造与响应类型。
// 这些请求必须由运行在 www.pixiv.net 页面里的 content script 发出（同源带 Cookie），
// 详见 src/content/content.ts 的 relay 分支。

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

export function webSearchPath(tag: string, page: number, exactTags = false): string {
  const q = new URLSearchParams({
    word: tag,
    order: 'date_d',
    mode: 'all',
    p: String(page),
    s_mode: exactTags ? 's_tag_full' : 's_tag',
    type: 'all',
    lang: 'zh',
  });
  return `/ajax/search/artworks/${encodeURIComponent(tag)}?${q.toString()}`;
}

/** “2000users入り” 阶梯桶：用部分匹配，才能同时命中 `10000users入り` 与 `原神10000users入り`。 */
export function webBucketPath(tag: string, bucket: number, page: number): string {
  const q = new URLSearchParams({
    word: `${tag} ${bucket}users入り`,
    order: 'date_d',
    mode: 'all',
    p: String(page),
    s_mode: 's_tag',
    type: 'all',
    lang: 'zh',
  });
  return `/ajax/search/artworks/${encodeURIComponent(`${tag} ${bucket}users入り`)}?${q.toString()}`;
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
