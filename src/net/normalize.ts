// 把 Web / App 两套接口的原始对象规范化成统一的 WorkRecord。

import { looksLikeAITag, type WorkRecord } from '../types';
import type { WebDetailBody, WebIllustItem, WebTagTranslation } from './pixiv-web';
import type { AppIllust } from './pixiv-app';

function ts(dateStr: string | undefined | null): number {
  if (!dateStr) return 0;
  const ms = Date.parse(dateStr);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

function tagList(tags: WebIllustItem['tags'] | WebDetailBody['tags']): string[] {
  if (!tags) return [];
  if (Array.isArray(tags)) {
    return tags
      .map((t) => (typeof t === 'string' ? t : t?.tag))
      .filter((t): t is string => typeof t === 'string' && t.length > 0);
  }
  return (tags.tags ?? []).map((t) => t.tag).filter((t): t is string => typeof t === 'string');
}

function webThumb(item: WebIllustItem | WebDetailBody): string {
  const u = item.urls ?? {};
  return (u.thumb ?? u.small ?? u.mini ?? u.regular ?? '').replace(/^http:\/\//, 'https://');
}

function webAliases(tags: string[], translations: WebTagTranslation | undefined): string[][] {
  return tags.map((t) => {
    const tr = translations?.[t];
    if (!tr) return [];
    return [tr.zh, tr.zh_tw, tr.en, tr.ko, tr.romaji].filter((x): x is string => typeof x === 'string' && x.length > 0);
  });
}

/** Web 列表项：字段最全时也缺 viewCount，需要详情补全。 */
export function fromWebItem(item: WebIllustItem, translations?: WebTagTranslation): WorkRecord {
  const tags = tagList(item.tags);
  const isAI = tags.some(looksLikeAITag);
  return {
    id: Number(item.id),
    userId: Number(item.userId),
    userName: item.userName ?? '',
    title: item.title ?? '',
    thumbUrl: webThumb(item),
    width: item.width ?? 0,
    height: item.height ?? 0,
    pageCount: item.pageCount ?? 1,
    bookmarks: 0,
    views: 0,
    createdAt: ts(item.createDate),
    illustType: item.illustType ?? 0,
    xRestrict: item.xRestrict ?? 0,
    isAI,
    suspectedAI: false,
    bookmarked: item.bookmarkData?.isBookmarked === true,
    statsUnenriched: true,
    tags,
    aliases: webAliases(tags, translations),
  };
}

/** Web 详情：唯一能拿到精确 bookmarkCount / viewCount 的地方。 */
export function fromWebDetail(detail: WebDetailBody): WorkRecord {
  const raw = (detail.tags?.tags ?? []).filter((t) => typeof t.tag === 'string' && t.tag.length > 0);
  const tags = raw.map((t) => t.tag);
  const aliases = raw.map((t) => (t.translated_name ? [t.translated_name] : []));
  const isAI = tags.some(looksLikeAITag);
  return {
    id: Number(detail.id),
    userId: Number(detail.userId),
    userName: detail.userName ?? '',
    title: detail.title ?? '',
    thumbUrl: webThumb(detail),
    width: detail.width ?? 0,
    height: detail.height ?? 0,
    pageCount: detail.pageCount ?? 1,
    bookmarks: detail.bookmarkCount ?? 0,
    views: detail.viewCount ?? 0,
    createdAt: ts(detail.createDate ?? detail.uploadDate),
    illustType: detail.illustType ?? 0,
    xRestrict: detail.xRestrict ?? 0,
    isAI,
    suspectedAI: false,
    bookmarked: false,
    tags,
    aliases,
  };
}

export function fromAppIllust(illust: AppIllust): WorkRecord {
  const pairs = (illust.tags ?? []).filter(
    (t): t is { name: string; translated_name?: string | null } => typeof t.name === 'string' && t.name.length > 0,
  );
  const tags = pairs.map((t) => t.name);
  const aliases = pairs.map((t) => (t.translated_name ? [t.translated_name] : []));
  const isAI = illust.illust_ai_type === 2 || tags.some(looksLikeAITag);
  const thumb = (illust.image_urls?.px_480mw ?? illust.image_urls?.large ?? illust.image_urls?.medium ?? '').replace(
    /^http:\/\//,
    'https://',
  );
  return {
    id: illust.id,
    userId: illust.user?.id ?? 0,
    userName: illust.user?.name ?? '',
    title: illust.title ?? '',
    thumbUrl: thumb,
    width: illust.width ?? 0,
    height: illust.height ?? 0,
    pageCount: illust.page_count ?? 1,
    bookmarks: illust.total_bookmarks ?? 0,
    views: illust.total_view ?? 0,
    createdAt: ts(illust.create_date),
    illustType: illust.type ?? 0,
    xRestrict: illust.x_restrict ?? 0,
    isAI,
    suspectedAI: false,
    bookmarked: illust.is_bookmarked === true,
    tags,
    aliases,
  };
}

/**
 * 疑似 AI 启发式：同一画师在本集合内 AI 作品占比很高，但其未打 AI 标签的作品也按疑似处理。
 * 这是"启发式"，不是判决；UI 里可以单独开关。
 */
export class AiHeuristic {
  private readonly stats = new Map<number, { ai: number; total: number }>();

  public observe(userId: number, isAI: boolean): void {
    const s = this.stats.get(userId);
    if (s) {
      s.total++;
      if (isAI) s.ai++;
    } else {
      this.stats.set(userId, { ai: isAI ? 1 : 0, total: 1 });
    }
  }

  public suspected(userId: number, isAI: boolean): boolean {
    if (isAI) return false;
    const s = this.stats.get(userId);
    if (!s || s.total < 8) return false;
    return s.ai / s.total >= 0.55;
  }

  public apply(record: WorkRecord): WorkRecord {
    this.observe(record.userId, record.isAI);
    record.suspectedAI = this.suspected(record.userId, record.isAI);
    return record;
  }
}
