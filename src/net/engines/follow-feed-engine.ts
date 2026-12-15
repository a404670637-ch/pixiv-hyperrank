// 关注画师 + 关注新作归档引擎（仅使用官方 App API 只读接口；不涉及关注/取关写操作）。
// - 关注列表：/v1/user/following（public/private 双流，offset 翻页，约 5000 截断保护）
// - 关注新作：/v2/illust/follow（单流：includePrivate ? all : public；按投稿时间倒序）
// - 新作归档：增量水位线 + 24h 重叠 + 顶部 N 页已知早停；首次/完整刷新则翻完服务端窗口
// - 中断续跑：pendingOffset / pendingHeadTs / pendingHeadPids 存在 followingMirrors.feedState

import type { AppIllust, AppSearchResponse, FollowingResponse } from '../pixiv-app';
import type { FollowingArtistRecord, FollowingMirrorState, WorkRecord } from '../../types';
import { fromAppIllust } from '../normalize';
import { PixivAppClient, getValidTokens, AuthRequiredError } from '../pixiv-app';
import { HttpError } from '../http';
import { withRetry, parseNextOffset } from './app-engine';
import { cancellableSleep } from '../abort';
import type { EngineContext, EngineResult } from './types';
import { ensureFollowingMirror, saveFollowingMirror, emptyFeedState } from '../../storage/following';

const MAX_LIST_PAGES = 400;
const MAX_FEED_PAGES = 5000;
const OVERLAP_SEC = 86_400;
const KNOWN_STOP_RATIO = 0.95;
const KNOWN_STOP_CONSECUTIVE = 2;
const ANCHOR_STOP_HITS = 3;
const EMPTY_RETRY_WAITS = [10_000, 20_000];

function isOffsetLimit(err: unknown): boolean {
  return err instanceof HttpError && err.status === 400;
}

function visibleIllusts(page: AppSearchResponse): AppIllust[] {
  return (page.illusts ?? []).filter(
    (it) => !!it && Number.isFinite(it.id) && it.id > 0 && it.visible !== false && !(it.user && it.user.id === 0),
  );
}

function feedLabel(mirror: FollowingMirrorState): string {
  return mirror.includePrivate ? '全部关注' : '公开关注';
}

function activeArtists(mirror: FollowingMirrorState): FollowingArtistRecord[] {
  return mirror.artists.filter((a) => !a.unfollowedAt);
}

// ---------------------------------------------------------------------------
// 关注列表同步
// ---------------------------------------------------------------------------

async function fetchFollowingPage(
  client: PixivAppClient,
  ctx: EngineContext,
  userId: string,
  restrict: 'public' | 'private',
  offset: number,
): Promise<FollowingResponse> {
  return withRetry(ctx, '关注列表', () =>
    client.followingList({ userId, restrict, offset, signal: ctx.signal }),
  );
}

async function syncFollowingList(client: PixivAppClient, ctx: EngineContext, mirror: FollowingMirrorState): Promise<void> {
  const now = Date.now();
  const streams: Array<'public' | 'private'> = mirror.includePrivate ? ['public', 'private'] : ['public'];
  let totalVisible = 0;
  const streamResults: Array<{
    stream: 'public' | 'private';
    seen: Set<number>;
    complete: boolean;
    truncated: boolean;
  }> = [];

  for (const stream of streams) {
    const seen = new Set<number>();
    let offset = 0;
    let pages = 0;
    let complete = false;
    let truncated = false;

    while (pages < MAX_LIST_PAGES) {
      ctx.checkAbort();
      await ctx.report({ message: `关注列表：正在同步${stream === 'public' ? '公开' : '私密'}关注第 ${pages + 1} 页…` });
      let page: FollowingResponse;
      try {
        page = await fetchFollowingPage(client, ctx, String(mirror.userId), stream, offset);
      } catch (err) {
        if (isOffsetLimit(err) && offset > 0) {
          truncated = true;
          break;
        }
        throw err;
      }
      pages++;
      const previews = page.user_previews ?? [];
      for (let i = 0; i < previews.length; i++) {
        const u = previews[i]?.user;
        if (!u || !Number.isFinite(u.id) || u.id <= 0) continue;
        seen.add(u.id);
        const orderIndex = (pages - 1) * 30 + i;
        const avatarUrl = u.profile_image_urls?.medium ?? u.profile_image_urls?.px_170x170 ?? undefined;
        let rec = mirror.artists.find((a) => a.userId === u.id);
        if (!rec) {
          rec = {
            userId: u.id,
            userName: u.name ?? '',
            account: u.account,
            avatarUrl,
            restrict: stream,
            orderIndex,
            firstSeenAt: now,
          };
          mirror.artists.push(rec);
        } else {
          rec.userName = u.name ?? rec.userName;
          rec.account = u.account ?? rec.account;
          rec.avatarUrl = avatarUrl ?? rec.avatarUrl;
          rec.restrict = stream;
          rec.orderIndex = orderIndex;
          rec.unfollowedAt = undefined;
        }
      }

      const hasNext = !!page.next_url;
      const nextOffset = hasNext ? parseNextOffset(page.next_url) : null;
      if (!hasNext) {
        complete = true;
        break;
      }
      if (nextOffset === null) {
        // next_url 存在但解析不出 offset：保守处理为截断，不执行取关清理。
        truncated = true;
        break;
      }
      offset = nextOffset;
      await saveFollowingMirror(mirror);
      await ctx.report({
        message: `关注列表：${stream === 'public' ? '公开' : '私密'}关注已同步 ${seen.size} 位（第 ${pages} 页）`,
      });
    }

    if (!complete && !truncated && pages >= MAX_LIST_PAGES) truncated = true;
    totalVisible += seen.size;
    streamResults.push({ stream, seen, complete, truncated });
    if (stream === 'public') mirror.publicTruncated = truncated ? true : undefined;
    else mirror.privateTruncated = truncated ? true : undefined;
    await saveFollowingMirror(mirror);
    await ctx.report({
      message: `${stream === 'public' ? '公开' : '私密'}关注同步${complete ? '完成' : truncated ? '被服务端截断（本次不做取关清理）' : '未完成'}：本流 ${seen.size} 位`,
    });
  }

  // 先跑完本轮启用的全部流，再汇总结算取关：
  // 公开↔私密互转的画师只会出现在另一条流中，不能被单流差集误标取关。
  const seenAll = new Set<number>();
  for (const r of streamResults) for (const id of r.seen) seenAll.add(id);
  const ranStreams = new Map(streamResults.map((r) => [r.stream, r]));
  for (const a of mirror.artists) {
    if (a.unfollowedAt || seenAll.has(a.userId)) continue;
    const r = ranStreams.get(a.restrict);
    if (r && r.complete && !r.truncated) a.unfollowedAt = now;
  }
  await saveFollowingMirror(mirror);

  mirror.lastSyncedAt = now;
  await saveFollowingMirror(mirror);
  const list = activeArtists(mirror);
  const pub = list.filter((a) => a.restrict === 'public').length;
  const priv = list.filter((a) => a.restrict === 'private').length;
  await ctx.report({
    message: `关注列表同步完成：在关注 ${list.length} 位（公开 ${pub} / 私密 ${priv}），本次共见到 ${totalVisible} 位`,
  });
}

// ---------------------------------------------------------------------------
// 关注新作归档
// ---------------------------------------------------------------------------

async function fetchFeedPage(
  client: PixivAppClient,
  ctx: EngineContext,
  restrict: 'all' | 'public',
  offset: number,
  retryEmpty: boolean,
): Promise<AppSearchResponse> {
  const fetchOnce = () =>
    withRetry(ctx, '关注新作', () =>
      client.followIllusts({ restrict, offset, signal: ctx.signal }),
    );
  let page = await fetchOnce();
  if (retryEmpty && offset > 0 && visibleIllusts(page).length === 0 && !page.next_url) {
    for (const wait of EMPTY_RETRY_WAITS) {
      await ctx.report({ message: `关注新作翻页出现空页（offset ${offset}），${Math.round(wait / 1000)}s 后重试确认…` });
      await cancellableSleep(wait, ctx.signal);
      page = await fetchOnce();
      if (visibleIllusts(page).length > 0 || page.next_url) break;
    }
  }
  return page;
}

interface FeedOutcome {
  visibleIds: number[];
  added: number;
  oldestTs: number | null;
  newestTs: number | null;
  nextOffset: number | null;
  ended: boolean;
}

async function ingestFeedPage(
  ctx: EngineContext,
  mirror: FollowingMirrorState,
  page: AppSearchResponse,
): Promise<FeedOutcome> {
  const illusts = visibleIllusts(page);
  const works: WorkRecord[] = illusts.map((it) => fromAppIllust(it));
  const ids = works.map((w) => w.id);
  let oldest: number | null = null;
  let newest: number | null = null;
  for (const w of works) {
    if (!w.createdAt) continue;
    if (oldest === null || w.createdAt < oldest) oldest = w.createdAt;
    if (newest === null || w.createdAt > newest) newest = w.createdAt;
  }
  let added = 0;
  if (works.length > 0) {
    added = await ctx.ingest(works);
    ctx.task.scanned += works.length;
    ctx.task.stored += added;
  }
  const hasNext = !!page.next_url;
  const nextOffset = hasNext ? parseNextOffset(page.next_url) : null;
  return {
    visibleIds: ids,
    added,
    oldestTs: oldest,
    newestTs: newest,
    nextOffset,
    ended: !hasNext || nextOffset === null,
  };
}

async function syncFollowFeed(
  client: PixivAppClient,
  ctx: EngineContext,
  mirror: FollowingMirrorState,
  mode: 'smart' | 'full',
  forceFull = false,
): Promise<void> {
  if (!mirror.feedState) mirror.feedState = emptyFeedState();
  const state = mirror.feedState;
  const restrict: 'all' | 'public' = mirror.includePrivate ? 'all' : 'public';

  // offset 分页长暂停（>12h）后顶部可能已有新图：丢弃旧断点从 0 重跑（幂等去重，不漏图）。
  let resume = state.pendingOffset != null && !forceFull;
  if (resume && state.pendingStartedAt && Date.now() - state.pendingStartedAt > 12 * 3600_000) {
    state.pendingOffset = null;
    state.pendingHeadTs = null;
    state.pendingHeadPids = [];
    state.pendingStartedAt = 0;
    resume = false;
    await saveFollowingMirror(mirror);
    await ctx.report({ message: '关注新作断点已超过 12 小时，丢弃旧 offset 从最新重新追新…' });
  }
  if (forceFull) {
    state.pendingOffset = null;
    state.pendingHeadTs = null;
    state.pendingHeadPids = [];
    state.pendingStartedAt = 0;
  }

  // 增量条件：已有 verifiedHeadTs；forceFull（刚开启包含私密）时强制完整刷新当前窗口。
  const incremental = !forceFull && state.verifiedHeadTs != null;
  let offset = resume ? (state.pendingOffset ?? 0) : 0;
  let pendingHeadTs = resume ? state.pendingHeadTs : null;
  let pendingHeadPids = resume ? state.pendingHeadPids : [];
  let knownStreak = 0;
  let pages = 0;
  let truncated = false;
  let commit = false;
  const prevHead = incremental ? state.verifiedHeadTs : null;
  const anchorSet = new Set(state.headAnchorPids);
  const firstPageOfRun = !resume;
  const pendingStartedAt = resume ? state.pendingStartedAt || Date.now() : Date.now();
  const seenArtistIds = new Set<number>();

  await ctx.report({
    phase: mode === 'full' ? 'full' : 'top',
    message: incremental
      ? `${feedLabel(mirror)}：${resume ? `从断点 offset ${offset} 继续追新…` : '增量追新（最近新作）…'}`
      : `${feedLabel(mirror)}：首次拉取当前服务端窗口（约 30 条/页）…`,
  });

  while (pages < MAX_FEED_PAGES) {
    ctx.checkAbort();
    await ctx.report({
      message: `${feedLabel(mirror)}：第 ${pages + 1} 页（offset ${offset}）…`,
    });
    let page: AppSearchResponse;
    try {
      page = await fetchFeedPage(client, ctx, restrict, offset, offset > 0);
    } catch (err) {
      if (isOffsetLimit(err) && offset > 0) {
        truncated = true;
        commit = true;
        break;
      }
      throw err;
    }
    pages++;
    const illusts = visibleIllusts(page);
    const ids = illusts.map((it) => it.id);
    for (const it of illusts) if (it.user?.id) seenArtistIds.add(it.user.id);
    // 已知判定必须在入库之前
    const knownBefore = ids.length > 0 ? await ctx.hasPids(ids) : [];
    let anchorHits = 0;
    for (const id of ids) if (anchorSet.has(id)) anchorHits++;

    const outcome = await ingestFeedPage(ctx, mirror, page);
    if (firstPageOfRun && pages === 1 && outcome.newestTs != null && pendingHeadTs == null) {
      pendingHeadTs = outcome.newestTs;
      pendingHeadPids = ids.slice(0, 20);
    }

    if (ids.length > 0) {
      const knownCount = knownBefore.filter(Boolean).length;
      const ratio = knownCount / ids.length;
      if (ratio >= KNOWN_STOP_RATIO) knownStreak++;
      else knownStreak = 0;
    }

    const hitBoundary =
      incremental &&
      prevHead != null &&
      outcome.oldestTs != null &&
      outcome.oldestTs <= prevHead - OVERLAP_SEC;
    if (hitBoundary && (knownStreak >= KNOWN_STOP_CONSECUTIVE || anchorHits >= ANCHOR_STOP_HITS)) {
      commit = true;
      break;
    }
    if (outcome.ended) {
      commit = true;
      break;
    }

    offset = outcome.nextOffset ?? offset;
    state.pendingOffset = offset;
    state.pendingHeadTs = pendingHeadTs;
    state.pendingHeadPids = pendingHeadPids;
    state.pendingStartedAt = pendingStartedAt;
    await saveFollowingMirror(mirror);
    await ctx.report({
      message: `${feedLabel(mirror)}：第 ${pages} 页（本页 ${ids.length} 条），累计本次 ${ctx.task.scanned} 条；继续…`,
      stored: ctx.task.stored,
    });
  }

  if (!commit && pages >= MAX_FEED_PAGES) {
    // 达到单轮页数上限：不提交水位线，保留 pending 断点
    await ctx.report({
      message: `关注新作：达到单轮 ${MAX_FEED_PAGES} 页上限，已保留断点，下次继续；本次不更新水位线`,
    });
    return;
  }

  // 提交水位线（截断/早停/翻到底都安全：顶部一段已完整覆盖）
  if (pendingHeadTs != null) {
    if (state.verifiedHeadTs == null || pendingHeadTs > state.verifiedHeadTs) {
      state.verifiedHeadTs = pendingHeadTs;
    }
  }
  if (pendingHeadPids.length > 0) state.headAnchorPids = pendingHeadPids;
  state.pendingOffset = null;
  state.pendingHeadTs = null;
  state.pendingHeadPids = [];
  state.pendingStartedAt = 0;
  state.lastIncludePrivate = mirror.includePrivate;
  const nowSec = Math.floor(Date.now() / 1000);
  state.lastSyncedAt = nowSec;
  if (mode === 'full' || forceFull) state.lastFullRefreshAt = nowSec;
  // 新作里出现了关注列表镜像中不存在的画师：标记关注列表为脏，下次常规同步会先刷新列表。
  if (seenArtistIds.size > 0) {
    const known = new Set(mirror.artists.map((a) => a.userId));
    for (const id of seenArtistIds) {
      if (!known.has(id)) {
        mirror.lastSyncedAt = 0;
        break;
      }
    }
  }
  await saveFollowingMirror(mirror);
  await ctx.report({
    message: truncated
      ? `${feedLabel(mirror)}：服务端窗口已到上限（约 2000/5000 条），本次归档 ${ctx.task.scanned} 条；本地已保存的作品不会丢失`
      : `${feedLabel(mirror)}：同步完成（本次 ${pages} 页，归档 ${ctx.task.scanned} 条）`,
    stored: ctx.task.stored,
  });
}

export async function runFollowFeedEngine(ref: { kind: string; id: string; label: string }, ctx: EngineContext): Promise<EngineResult> {
  let client: PixivAppClient;
  let tokens;
  try {
    tokens = await getValidTokens();
    client = new PixivAppClient(tokens);
  } catch (err) {
    if (err instanceof AuthRequiredError) throw err;
    throw new AuthRequiredError((err as Error).message);
  }
  if (tokens.userId && String(tokens.userId) !== String(ref.id)) {
    throw new AuthRequiredError('关注新作与当前授权账号不一致，请重新授权引擎 B');
  }

  const userId = Number(ref.id);
  const mirror = await ensureFollowingMirror(userId, tokens.userName);
  const action = ctx.task.syncAction ?? 'smart';
  const now = Date.now();
  const listStale = mirror.lastSyncedAt === 0 || now - mirror.lastSyncedAt > 86_400_000;

  if (action === 'top') {
    // 仅同步关注列表
    await syncFollowingList(client, ctx, mirror);
    return { scanned: ctx.task.scanned, stored: ctx.task.stored, truncated: false };
  }

  if (action === 'full' || listStale) {
    await syncFollowingList(client, ctx, mirror);
  }

  // 之前关闭私密、现在开启：强制做一次完整窗口刷新，避免增量早停漏掉私密画师的旧新作。
  const privateTurnedOn =
    action !== 'full' &&
    mirror.feedState?.lastIncludePrivate === false &&
    mirror.includePrivate === true;
  await syncFollowFeed(client, ctx, mirror, action === 'full' ? 'full' : 'smart', privateTurnedOn);
  return { scanned: ctx.task.scanned, stored: ctx.task.stored, truncated: false };
}
