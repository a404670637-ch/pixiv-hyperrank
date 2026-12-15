// 收藏夹镜像引擎：复用 App API 授权/限流/重试/断点基础设施，
// 把当前账号的公开/私密收藏灌入现有集合（快照/WAL/CSR 格式完全不变）。
//
// 分页是 keyset 游标 max_bookmark_id（按收藏时间降序，无 5000 条 offset 上限）。
// 三种动作（syncAction）：
//   smart  = 顶部追新（遇到已知页面即停）+ 从镜像断点继续往更早历史翻到 next_url=null
//   top    = 只做顶部追新
//   full   = 从头到尾完整对账，结束才清理 removedPids（中断不删任何旧收藏）

import type { AppIllust, AppSearchResponse } from '../pixiv-app';
import type { BookmarkMirrorState, CollectionRef, WorkRecord } from '../../types';
import { fromAppIllust } from '../normalize';
import { PixivAppClient, getValidTokens, AuthRequiredError } from '../pixiv-app';
import { withRetry } from './app-engine';
import { cancellableSleep } from '../abort';
import type { EngineContext, EngineResult } from './types';
import { ensureBookmarkMirror, saveBookmarkMirror, emptyStream } from '../../storage/bookmark-mirror';

type StreamName = 'public' | 'private';

const MAX_BACKFILL_PAGES = 5000;
const TOP_STOP_KNOWN_RATIO = 0.95;
const TOP_STOP_CONSECUTIVE = 2;
const TOP_MAX_PAGES_PRIOR = 60;
const TOP_MAX_PAGES_FRESH = 10;
const EMPTY_RETRY_WAITS = [10_000, 20_000];

export function parseNextBookmarkId(nextUrl: string | null | undefined): string | null {
  if (!nextUrl) return null;
  try {
    return new URL(nextUrl, 'https://app-api.pixiv.net').searchParams.get('max_bookmark_id');
  } catch {
    return null;
  }
}

/** 过滤已删除/不可见占位作品（visible=false 或 user.id=0）；翻页仍必须跟随 next_url。 */
function visibleIllusts(page: AppSearchResponse): AppIllust[] {
  return (page.illusts ?? []).filter(
    (it) => !!it && Number.isFinite(it.id) && it.id > 0 && it.visible !== false && !(it.user && it.user.id === 0),
  );
}

async function fetchBookmarkPage(
  client: PixivAppClient,
  ctx: EngineContext,
  userId: string,
  stream: StreamName,
  cursor: string | null,
  retryEmpty: boolean,
): Promise<AppSearchResponse> {
  const fetchOnce = () =>
    withRetry(ctx, '收藏夹', () =>
      client.bookmarksIllust({ userId, restrict: stream, maxBookmarkId: cursor, signal: ctx.signal }),
    );
  let page = await fetchOnce();
  // 翻页中途（已有 max_bookmark_id）返回空页且无 next_url：可能是软限流，短退避确认 1-2 次。
  if (retryEmpty && cursor && visibleIllusts(page).length === 0 && !page.next_url) {
    for (const wait of EMPTY_RETRY_WAITS) {
      await ctx.report({ message: `收藏夹翻页出现空页（游标 ${cursor}），${Math.round(wait / 1000)}s 后重试确认…` });
      await cancellableSleep(wait, ctx.signal);
      page = await fetchOnce();
      if (visibleIllusts(page).length > 0 || page.next_url) break;
    }
  }
  return page;
}

interface PageOutcome {
  visibleIds: number[];
  added: number;
  next: string | null;
  ended: boolean;
}

async function ingestPage(
  ctx: EngineContext,
  mirror: { removedPids: number[]; privatePids: number[] },
  stream: StreamName,
  page: AppSearchResponse,
): Promise<PageOutcome> {
  const illusts = visibleIllusts(page);
  const ids = illusts.map((it) => it.id);
  const works: WorkRecord[] = illusts.map((it) => {
    const w = fromAppIllust(it);
    w.bookmarked = true;
    return w;
  });
  let added = 0;
  if (works.length > 0) {
    added = await ctx.ingest(works);
    ctx.task.scanned += works.length;
    ctx.task.stored += added;
    // 重新收藏（或完整对账看到的）作品移出 removedPids；公开流看到的移出 privatePids。
    if (mirror.removedPids.length > 0) {
      const removed = new Set(mirror.removedPids);
      for (const id of ids) removed.delete(id);
      mirror.removedPids = [...removed];
    }
    if (stream === 'public' && mirror.privatePids.length > 0) {
      const priv = new Set(mirror.privatePids);
      for (const id of ids) priv.delete(id);
      mirror.privatePids = [...priv];
    } else if (stream === 'private') {
      const priv = new Set(mirror.privatePids);
      let changed = false;
      for (const id of ids) {
        if (!priv.has(id)) {
          priv.add(id);
          changed = true;
        }
      }
      if (changed) mirror.privatePids = [...priv];
    }
  }
  const next = page.next_url ? parseNextBookmarkId(page.next_url) : null;
  const ended = !page.next_url || next === null;
  return { visibleIds: ids, added, next, ended };
}

function streamLabel(stream: StreamName): string {
  return stream === 'public' ? '公开收藏' : '私密收藏';
}

/** 顶部追新：从最新开始，连续 2 页 ≥95% PID 已在本地即停；返回是否一路翻到底。 */
async function scanTop(
  client: PixivAppClient,
  ctx: EngineContext,
  mirror: BookmarkMirrorState,
  stream: StreamName,
  streamState: { cursor: string | null; exhausted: boolean; headAnchorPids: number[] },
  hasPrior: boolean,
): Promise<{ reachedBottom: boolean }> {
  let cursor: string | null = null;
  let pages = 0;
  let knownStreak = 0;
  let reachedBottom = false;
  let pageTotal = 0;
  const maxPages = hasPrior ? TOP_MAX_PAGES_PRIOR : TOP_MAX_PAGES_FRESH;
  let anchors: number[] | null = null;

  while (pages < maxPages) {
    ctx.checkAbort();
    await ctx.report({ message: `${streamLabel(stream)}：顶部追新（第 ${pages + 1} 页）…`, activeStream: stream });
    const page = await fetchBookmarkPage(client, ctx, String(mirror.userId), stream, cursor, false);
    pages++;
    if (anchors === null) anchors = visibleIllusts(page).map((it) => it.id).slice(0, 20);
    // “已知”判定必须用翻页前的状态：removedPids（取消后重收藏）、
    // 私密↔公开互转的 PID 不能算“本流已知”，否则会误触发 2 页停止。
    const prevRemoved = new Set(mirror.removedPids);
    const prevPrivate = new Set(mirror.privatePids);
    const outcome = await ingestPage(ctx, mirror, stream, page);
    pageTotal += outcome.visibleIds.length;

    if (outcome.visibleIds.length > 0) {
      const known = await ctx.hasPids(outcome.visibleIds);
      let knownCount = 0;
      for (let i = 0; i < outcome.visibleIds.length; i++) {
        const id = outcome.visibleIds[i];
        if (!known[i]) continue;
        if (prevRemoved.has(id)) continue;
        if (stream === 'public' ? prevPrivate.has(id) : !prevPrivate.has(id)) continue;
        knownCount++;
      }
      const ratio = knownCount / outcome.visibleIds.length;
      if (ratio >= TOP_STOP_KNOWN_RATIO) knownStreak++;
      else knownStreak = 0;
    }
    if (outcome.ended) {
      reachedBottom = true;
      await saveBookmarkMirror(mirror);
      break;
    }
    if (hasPrior && pages >= 2 && knownStreak >= TOP_STOP_CONSECUTIVE) {
      await saveBookmarkMirror(mirror);
      break;
    }
    cursor = outcome.next;
    await saveBookmarkMirror(mirror);
    await ctx.report({
      activeStream: stream,
      streamCursor: cursor,
      scanned: ctx.task.scanned,
      stored: ctx.task.stored,
      message: `${streamLabel(stream)}：顶部追新第 ${pages} 页（本页 ${outcome.visibleIds.length} 条，本次合计 ${pageTotal} 条）`,
    });
  }

  if (anchors && anchors.length > 0) streamState.headAnchorPids = anchors;
  if (reachedBottom) {
    streamState.exhausted = true;
    streamState.cursor = null;
  }
  await saveBookmarkMirror(mirror);
  await ctx.report({
    activeStream: stream,
    streamCursor: streamState.cursor,
    message: reachedBottom
      ? `${streamLabel(stream)}：追新已翻到末尾`
      : `${streamLabel(stream)}：顶部追新完成（${pages} 页，${pageTotal} 条）`,
  });
  return { reachedBottom };
}

/** 从给定游标（默认流断点）往更早历史翻页，直到 next_url=null。 */
async function scanBackfill(
  client: PixivAppClient,
  ctx: EngineContext,
  mirror: BookmarkMirrorState,
  stream: StreamName,
  streamState: { cursor: string | null; exhausted: boolean; headAnchorPids: number[] },
  options: { fromHead?: boolean; collect?: Set<number>; label?: string } = {},
): Promise<{ completed: boolean }> {
  let cursor: string | null = options.fromHead ? null : streamState.cursor;
  let pages = 0;
  const label = options.label ?? streamLabel(stream);

  while (pages < MAX_BACKFILL_PAGES) {
    ctx.checkAbort();
    await ctx.report({ activeStream: stream, streamCursor: cursor, message: `${label}：翻页扫描第 ${pages + 1} 页…` });
    const page = await fetchBookmarkPage(client, ctx, String(mirror.userId), stream, cursor, true);
    pages++;
    if (options.collect) {
      // 完整对账：记录本次看到的全部可见 PID（先记，再入库）
      for (const it of visibleIllusts(page)) options.collect.add(it.id);
    }
    const outcome = await ingestPage(ctx, mirror, stream, page);
    if (outcome.ended) {
      streamState.cursor = null;
      streamState.exhausted = true;
      await saveBookmarkMirror(mirror);
      await ctx.report({
        activeStream: stream,
        streamCursor: null,
        scanned: ctx.task.scanned,
        stored: ctx.task.stored,
        message: `${label}：已完成（本次翻 ${pages} 页，已扫 ${ctx.task.scanned} 条）`,
      });
      return { completed: true };
    }
    streamState.cursor = outcome.next;
    await saveBookmarkMirror(mirror);
    await ctx.report({
      activeStream: stream,
      streamCursor: streamState.cursor,
      scanned: ctx.task.scanned,
      stored: ctx.task.stored,
      message: `${label}：第 ${pages} 页（本页 ${outcome.visibleIds.length} 条），继续往更早翻…`,
    });
    cursor = outcome.next;
  }

  await saveBookmarkMirror(mirror);
  await ctx.report({
    activeStream: stream,
    streamCursor: streamState.cursor,
    message: `${label}：达到单轮 ${MAX_BACKFILL_PAGES} 页上限，任务将正常结束；下次同步会从断点继续`,
  });
  return { completed: false };
}

export async function runBookmarkEngine(ref: CollectionRef, ctx: EngineContext): Promise<EngineResult> {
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
    throw new AuthRequiredError('收藏夹与当前授权账号不一致，请重新授权引擎 B');
  }

  const userId = Number(ref.id);
  const mirror = await ensureBookmarkMirror(userId, tokens.userName);
  const action = ctx.task.syncAction ?? 'smart';
  const streams: StreamName[] = mirror.includePrivate ? ['public', 'private'] : ['public'];

  // ---- 完整对账：从头扫两条流，只有两条流都完整跑到末尾才清理 removedPids ----
  if (action === 'full') {
    mirror.publicStream = emptyStream();
    mirror.privateStream = emptyStream();
    const oldPrivate = [...mirror.privatePids];
    // 不立刻清空 privatePids/removedPids：中断时保持旧状态，不误删
    await saveBookmarkMirror(mirror);
    const seen: Record<StreamName, Set<number>> = { public: new Set(), private: new Set() };
    await ctx.report({ phase: 'full', message: '开始完整对账：公开收藏…', activeStream: 'public', streamCursor: null });
    let completed = true;
    for (const stream of streams) {
      const st = stream === 'public' ? mirror.publicStream : mirror.privateStream;
      const label = stream === 'public' ? '完整对账 · 公开收藏' : '完整对账 · 私密收藏';
      await ctx.report({ message: `${label}…`, activeStream: stream });
      const r = await scanBackfill(client, ctx, mirror, stream, st, { fromHead: true, collect: seen[stream], label });
      if (!r.completed) {
        completed = false;
        break;
      }
    }
    if (completed) {
      const allPids = await ctx.allPids();
      const live = new Set<number>([...seen.public, ...seen.private]);
      if (streams.includes('private')) {
        mirror.privatePids = [...seen.private];
      } else {
        // 未勾选私密：保留旧 privatePids，不把它们误判为已取消收藏
        mirror.privatePids = oldPrivate;
        for (const p of oldPrivate) live.add(p);
      }
      const removed: number[] = [];
      for (let i = 0; i < allPids.length; i++) {
        const pid = allPids[i];
        if (!live.has(pid)) removed.push(pid);
      }
      mirror.removedPids = removed;
      mirror.lastFullReconciledAt = Math.floor(Date.now() / 1000);
      await saveBookmarkMirror(mirror);
      await ctx.report({
        message: `完整对账完成：本地 ${allPids.length} 条，标记已取消收藏 ${removed.length} 条`,
      });
    } else {
      await ctx.report({ message: '完整对账未完成（达到单轮页数上限或已暂停）；本次不清理任何旧收藏，下次继续' });
    }
    return { scanned: ctx.task.scanned, stored: ctx.task.stored, truncated: false };
  }

  // ---- 智能同步 / 仅追新 / 仅深挖 ----
  for (const stream of streams) {
    const st = stream === 'public' ? mirror.publicStream : mirror.privateStream;
    const prior = st.exhausted || st.cursor !== null;
    await ctx.report({ activeStream: stream, streamCursor: st.cursor });

    if (action === 'backfill') {
      if (st.exhausted) {
        await ctx.report({ message: `${streamLabel(stream)}：历史已翻到底，无更早内容` });
        continue;
      }
      await ctx.report({ phase: 'backfill' });
      await scanBackfill(client, ctx, mirror, stream, st);
      continue;
    }

    if (action === 'top') {
      await ctx.report({ phase: 'top' });
      await scanTop(client, ctx, mirror, stream, st, prior);
      continue;
    }

    // smart：
    if (prior) {
      await ctx.report({ phase: 'top', message: `${streamLabel(stream)}：顶部追新…` });
      const topResult = await scanTop(client, ctx, mirror, stream, st, true);
      if (topResult.reachedBottom) {
        // 追新一路翻到底说明已覆盖全部，视作已触底
        st.exhausted = true;
        st.cursor = null;
        await saveBookmarkMirror(mirror);
        await ctx.report({ activeStream: stream, streamCursor: null });
        continue;
      }
      if (!st.exhausted) {
        await ctx.report({ phase: 'backfill', message: `${streamLabel(stream)}：从断点继续往更早历史…` });
        await scanBackfill(client, ctx, mirror, stream, st);
      }
    } else {
      // 首次同步：直接从最新翻到底（等同于历史全量，不必额外追新一遍）
      await ctx.report({ phase: 'backfill', message: `${streamLabel(stream)}：首次同步，从最新开始往更早历史…` });
      await scanBackfill(client, ctx, mirror, stream, st);
    }
  }

  mirror.lastTopSyncedAt = Math.floor(Date.now() / 1000);
  await saveBookmarkMirror(mirror);
  return { scanned: ctx.task.scanned, stored: ctx.task.stored, truncated: false };
}
