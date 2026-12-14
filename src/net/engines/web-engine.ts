// 引擎 A：复用浏览器已登录的 www.pixiv.net Cookie。
// 请求由 pixiv 页面里的 content script 代发（同源、自动带 Cookie），offscreen 只负责编排。

import type { CollectionRef, WorkRecord } from '../../types';
import { relayFetch } from '../relay';
import { fromWebDetail, fromWebItem } from '../normalize';
import type { WebDetailBody, WebIllustItem, WebProfileAllBody, WebSearchBody, WebTagTranslation } from '../pixiv-web';
import {
  USER_BUCKETS,
  isAdItem,
  webBucketPath,
  webIllustDetailPath,
  webProfileAllPath,
  webRecommendPath,
  webSearchPath,
} from '../pixiv-web';
import { cancellableSleep, withAbort } from '../abort';
import type { EngineContext, EngineResult } from './types';

const PAGE_SIZE = 60;
const SMALL_TAG_LIMIT = 3000;
const MAX_PAGES = 50;

async function getJson<T>(path: string, ctx: EngineContext): Promise<T> {
  const res = await withAbort(
    ctx.limiter.schedule(() => relayFetch(path), {
      priority: 'low',
      signal: ctx.signal,
    }),
    ctx.signal,
  );
  if (!res.ok) {
    const detail = res.error ? `（${res.error}）` : '';
    throw new Error(`web ajax ${path} -> HTTP ${res.status}${detail} ${res.text.slice(0, 160)}`);
  }
  const json = JSON.parse(res.text) as T & { error?: boolean; message?: string };
  if (json.error) throw new Error(`web ajax error: ${json.message ?? 'unknown'}`);
  return json;
}

function dedupe(items: WebIllustItem[]): WebIllustItem[] {
  const seen = new Set<number>();
  const out: WebIllustItem[] = [];
  for (const item of items) {
    if (isAdItem(item)) continue;
    const id = Number(item.id);
    if (!Number.isFinite(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(item);
  }
  return out;
}

async function absorb(items: WebIllustItem[], ctx: EngineContext, translations?: WebTagTranslation): Promise<number> {
  if (items.length === 0) return 0;
  const records: WorkRecord[] = items.map((it) => fromWebItem(it, translations));
  const added = await ctx.ingest(records);
  ctx.task.scanned += items.length;
  ctx.task.stored += added;
  return items.length;
}

async function searchPage(
  tag: string,
  page: number,
  ctx: EngineContext,
  bucket?: number,
): Promise<{ items: WebIllustItem[]; total: number; translations?: WebTagTranslation }> {
  const path = bucket ? webBucketPath(tag, bucket, page) : webSearchPath(tag, page, ctx.searchTarget);
  const json = await getJson<{ body: WebSearchBody }>(path, ctx);
  const body = json.body ?? {};
  const items = dedupe(body.illustManga?.data ?? []);
  const total = body.illustManga?.total ?? body.total ?? items.length;
  return { items, total, translations: body.tagTranslation };
}

/** 视口优先补全精确收藏数/浏览数：逐个走详情接口。 */
async function enrichDetails(ids: number[], ctx: EngineContext, seen: Set<number>, limit: number): Promise<void> {
  let done = 0;
  for (const id of ids) {
    ctx.checkAbort();
    if (done >= limit) break;
    if (seen.has(id)) continue;
    seen.add(id);
    try {
      const json = await getJson<{ body: WebDetailBody }>(webIllustDetailPath(id), ctx);
      if (json.body) {
        await ctx.ingest([fromWebDetail(json.body)]);
        done++;
      }
    } catch (err) {
      ctx.task.message = (err as Error).message;
    }
    if (done % 10 === 0) {
      await ctx.report({ message: `补全详情 ${done}/${Math.min(limit, ids.length)}` });
    }
  }
  await ctx.report({ message: `详情补全完成（${done} 条）` });
}

export async function runWebEngine(ref: CollectionRef, ctx: EngineContext): Promise<EngineResult> {
  const cap = ctx.maxWorks > 0 ? ctx.maxWorks : Infinity;
  let truncated = false;
  let limitReached = false;

  ctx.checkAbort();
  await ctx.report({ stage: 'listing', message: '读取列表…' });

  if (ref.kind === 'artist') {
    const json = await getJson<{ body: WebProfileAllBody }>(webProfileAllPath(ref.id), ctx);
    const ids = Object.keys({ ...(json.body?.illusts ?? {}), ...(json.body?.manga ?? {}) })
      .map((k) => Number(k))
      .filter((n) => Number.isFinite(n))
      .sort((a, b) => b - a);
    if (ids.length > cap) {
      ids.length = cap;
      truncated = true;
      limitReached = true;
    }
    // 先落占位，保证画廊立刻有作品；随后逐条补详情
    const placeholders: WorkRecord[] = ids.map((id) => ({
      id,
      userId: Number(ref.id),
      userName: ref.label,
      title: `#${id}`,
      thumbUrl: '',
      width: 0,
      height: 0,
      pageCount: 1,
      bookmarks: 0,
      views: 0,
      createdAt: 0,
      illustType: 0,
      xRestrict: 0,
      isAI: false,
      suspectedAI: false,
      bookmarked: false,
      statsUnenriched: true,
      tags: [],
    }));
    const added = await ctx.ingest(placeholders);
    ctx.task.scanned = ids.length;
    ctx.task.stored += added;
    await ctx.report({ stage: 'details', message: `补全 ${ids.length} 个画师作品详情` });

    await enrichDetails(ids, ctx, new Set<number>(), 100_000);
    return { scanned: ids.length, stored: ctx.task.stored, truncated, limitReached };
  }

  // tag：第一页定规模
  let first = await searchPage(ref.id, 1, ctx);
  // 0 结果：先短暂重试，再用金丝雀词确认接口没被限流；确认可用就直接完成，不白跑桶/推荐。
  if (first.items.length === 0 && first.total === 0) {
    await ctx.report({ message: '没有匹配结果，3 秒后确认一次…' });
    await cancellableSleep(3_000, ctx.signal);
    first = await searchPage(ref.id, 1, ctx);
    if (first.items.length === 0) {
      const canary = await searchPage('女の子', 1, ctx);
      if (canary.items.length > 0) {
        await ctx.report({ message: '搜索式无匹配结果（0 条）' });
        return { scanned: 0, stored: 0, truncated: false, limitReached: false };
      }
      throw new Error('Web 搜索接口连续返回空结果，疑似被限流；请稍后点「继续」');
    }
  }
  ctx.checkAbort();
  await absorb(first.items, ctx, first.translations);
  const total = first.total;
  ctx.task.totalHint = total;
  const small = total > 0 && total <= SMALL_TAG_LIMIT;
  const detailIds: number[] = first.items.map((it) => Number(it.id));
  await ctx.report({ offset: 1, message: small ? `小中 Tag（${total} 条）` : `大 Tag（${total} 条），走阶梯桶` });

  // 完全一致 / 标题+说明：不做 users入り 桶（桶只对部分一致标签有意义），直接线性翻页。
  if (small || ctx.searchTarget !== 'partial') {
    const pages = Math.min(MAX_PAGES, Math.ceil(total / PAGE_SIZE));
    for (let p = 2; p <= pages; p++) {
      ctx.checkAbort();
      const page = await searchPage(ref.id, p, ctx);
      for (const it of page.items) detailIds.push(Number(it.id));
      await absorb(page.items, ctx, page.translations);
      await ctx.report({ offset: p, message: `列表 ${p}/${pages}` });
      if (page.items.length === 0) break;
      if (ctx.task.stored >= cap) {
        truncated = true;
        limitReached = true;
        break;
      }
    }
  } else {
    // 大 Tag：users入り 阶梯桶（快速拿到高人气头部）
    for (const bucket of USER_BUCKETS) {
      ctx.checkAbort();
      for (let p = 1; p <= 3; p++) {
        try {
          const page = await searchPage(ref.id, p, ctx, bucket);
          for (const it of page.items) detailIds.push(Number(it.id));
          await absorb(page.items, ctx, page.translations);
          if (page.items.length < PAGE_SIZE) break;
        } catch (err) {
          ctx.task.message = `桶 ${bucket} 失败：${(err as Error).message}`;
          break;
        }
      }
      await ctx.report({ message: `人气桶 ${bucket}users入り` });
    }

    // 近 30 天新图
    const cutoff = Math.floor(Date.now() / 1000) - 30 * 86400;
    for (let p = 1; p <= 20; p++) {
      ctx.checkAbort();
      const page = await searchPage(ref.id, p, ctx);
      for (const it of page.items) detailIds.push(Number(it.id));
      await absorb(page.items, ctx, page.translations);
      const oldest = page.items.reduce((min, it) => {
        const t = Date.parse(it.createDate ?? '');
        return Number.isFinite(t) ? Math.min(min, t) : min;
      }, Number.POSITIVE_INFINITY);
      if (Number.isFinite(oldest) && oldest / 1000 < cutoff) break;
      if (page.items.length < PAGE_SIZE) break;
      await ctx.report({ message: `近 30 天 ${p}/20` });
    }

    // 头部种子推荐扩散
    const seeds = first.items.slice(0, 24).map((it) => Number(it.id));
    for (let i = 0; i < seeds.length; i += 4) {
      ctx.checkAbort();
      const batch = seeds.slice(i, i + 4);
      const results = await Promise.all(
        batch.map((id) =>
          getJson<{ body: { illusts?: WebIllustItem[] } }>(webRecommendPath(id, 18), ctx).catch(() => null),
        ),
      );
      const items: WebIllustItem[] = [];
      for (const r of results) {
        if (r?.body?.illusts) items.push(...r.body.illusts);
      }
      await absorb(dedupe(items), ctx);
      await ctx.report({ message: `推荐扩散 ${Math.min(i + 4, seeds.length)}/${seeds.length}` });
    }
  }

  if (ctx.task.stored >= cap) {
    truncated = true;
    limitReached = true;
  }

  // 详情补全：精确收藏数是排序依据，按 detailLimit 限制调用量
  const unique = [...new Set(detailIds)].slice(0, Math.max(0, ctx.maxDetails));
  await ctx.report({ stage: 'details', message: `补全精确收藏数（最多 ${unique.length} 条）` });
  await enrichDetails(unique, ctx, new Set<number>(), unique.length);

  return { scanned: ctx.task.scanned, stored: ctx.task.stored, truncated, limitReached };
}
