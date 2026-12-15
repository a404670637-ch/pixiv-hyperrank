// 引擎 B：Pixiv App API。
// - 分页完全跟随 next_url 的 offset（Pixiv 每页不保证 30 条）
// - 空页 / 软限流可识别：原地重试 → 无日期探针 → 冷却续跑
// - 所有等待与请求都可被 AbortSignal 取消
// - Smart Sync：顶部追新（时间水位线 + 24h 重叠）→ 底部 Backfill（从已覆盖的最早日期继续往过去挖）
// - essence 模式：users入り 阶梯桶 + 近 90 天

import type { CollectionRef, EngineBMode, SearchTarget, SyncAction, WorkRecord } from '../../types';
import { fromAppIllust } from '../normalize';
import { PixivAppClient, getValidTokens, AuthRequiredError } from '../pixiv-app';
import { HttpError } from '../http';
import { cancellableSleep, isAbortError } from '../abort';
import type { EngineContext, EngineResult } from './types';

const MAX_OFFSET = 4950;
const MAX_SAFE_OFFSET = 4980;
const PIXIV_LAUNCH_DATE = '2007-09-10';
const SOFT_BAN_WAIT_MS = 240_000;
const MAX_SOFT_BAN_ROUNDS = 4;
/** 已知必定有结果的探针词：用来区分“搜索式本身 0 条”和“接口被软限流”。 */
const CANARY_WORD = '女の子';
const MAX_PAGES_PER_PHASE = 6000;
const TOP_OVERLAP_SEC = 86_400;
const ESSENCE_BUCKETS = [10_000, 5_000, 1_000, 500, 100] as const;

export class SoftLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SoftLimitError';
  }
}

// ---------------------------------------------------------------------------
// 日期工具（Pixiv 的 create_date 已经是 JST）
// ---------------------------------------------------------------------------

export function jstDate(dateStr?: string | null): string | null {
  if (!dateStr) return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(dateStr);
  return m ? m[1] : null;
}

export function todayJst(now: number = Date.now()): string {
  return new Date(now + 9 * 3600_000).toISOString().slice(0, 10);
}

export function subtractDays(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map((v) => Number(v));
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - days);
  return dt.toISOString().slice(0, 10);
}

export function jstDateFromSec(sec: number): string {
  return new Date((sec + 9 * 3600) * 1000).toISOString().slice(0, 10);
}

/** 从 next_url 里解析服务端给出的下一个 offset（Pixiv 的 offset 是槽位） */
export function parseNextOffset(nextUrl: string | null | undefined): number | null {
  if (!nextUrl) return null;
  try {
    const value = new URL(nextUrl, 'https://app-api.pixiv.net').searchParams.get('offset');
    const n = value === null ? Number.NaN : Number(value);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 重试：只有真正像限流的错误才惩罚限流器，5xx/超时/断网不惩罚
// ---------------------------------------------------------------------------

export async function withRetry<T>(ctx: EngineContext, label: string, fn: () => Promise<T>): Promise<T> {
  const networkDelays = [2_000, 5_000, 12_000, 25_000, 60_000];
  let attempt = 0;

  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (isAbortError(err)) throw err;

      const status = err instanceof HttpError ? err.status : 0;
      const body = err instanceof HttpError ? err.bodyText : '';
      const retryAfter = err instanceof HttpError ? err.retryAfterMs : undefined;

      // 403 + JSON（OAuth / 不正アクセス / invalid_client）：不是限流，别惩罚，直接交给 UI 重新授权
      if (status === 403 && /oauth|invalid_client|不正アクセス|アクセストークン/i.test(body)) {
        throw new AuthRequiredError('Pixiv 返回 403（授权/签名异常），请重新授权引擎 B 后再试');
      }

      if (status === 429) {
        if (attempt >= 5) throw err;
        const wait = Math.min(360_000, Math.max(retryAfter ?? 0, 60_000 * 2 ** attempt));
        ctx.limiter.penalize({ multiplier: 1.5, cooldownMs: wait });
        attempt++;
        await ctx.report({ message: `${label}被限流（429），${Math.round(wait / 1000)}s 后重试 ${attempt}/5` });
        await cancellableSleep(wait, ctx.signal);
        continue;
      }

      if (status === 403) {
        // 空 body / HTML：Cloudflare 或节点风控，轻罚 + 短冷却，最多 2 次
        if (attempt >= 2) throw err;
        const wait = attempt === 0 ? 60_000 : 120_000;
        ctx.limiter.penalize({ multiplier: 1.25, cooldownMs: wait });
        attempt++;
        await ctx.report({ message: `${label}被风控（403），${Math.round(wait / 1000)}s 后重试 ${attempt}/2` });
        await cancellableSleep(wait, ctx.signal);
        continue;
      }

      const transient = status === 0 || status === 408 || status >= 500;
      if (!transient || attempt >= 5) throw err;

      const wait = networkDelays[Math.min(attempt, networkDelays.length - 1)];
      attempt++;
      await ctx.report({
        message: `${label}失败（${status || '网络'}），${Math.round(wait / 1000)}s 后重试 ${attempt}/5`,
      });
      await cancellableSleep(wait, ctx.signal);
    }
  }
}

// ---------------------------------------------------------------------------
// 单阶段扫描
// ---------------------------------------------------------------------------

interface Phase {
  word: string;
  label: string;
  initialEndDate?: string | null;
  /** 当 cursorDate 早于该日期时停止（“近 90 天”） */
  cutoffDate?: string;
}

interface PhaseState {
  cursorDate: string | null;
  offset: number;
}

interface ScanOptions {
  /** 追上这个 PID 即停（旧增量语义，一般不用） */
  stopAtTopPid?: number;
  /** 第一页记录最新作品时间与 20 个锚点 */
  captureHead?: boolean;
  /** 本页最老作品时间 <= stopTs 时停止（顶部追新） */
  stopTs?: number;
  /** 把已扫到的最老日期写入 verifiedFloorDate */
  trackFloor?: boolean;
  /** 最多扫描多少页（用于冷启动时只抓第一页建立水位线） */
  maxPages?: number;
  /** 是否受集合数量上限约束；顶部追新应传 false，保证新作品仍能进来 */
  enforceCap?: boolean;
}

interface PhaseResult {
  done: boolean;
  reason: string;
  state: PhaseState;
  head?: { ts: number; pids: number[] };
  limitReached?: boolean;
}

async function fetchPage(
  client: PixivAppClient,
  ctx: EngineContext,
  params: { word: string; offset: number; endDate: string | null },
): Promise<{ illusts: import('../pixiv-app').AppIllust[]; next_url: string | null }> {
  return withRetry(ctx, '搜索', () =>
    ctx.limiter.schedule((signal) => client.searchIllust({ ...params, searchTarget: ctx.searchTarget, signal }), {
      priority: 'low',
      signal: ctx.signal,
    }),
  );
}

async function scanPhase(
  client: PixivAppClient,
  ctx: EngineContext,
  phase: Phase,
  initial: PhaseState,
  opts: ScanOptions = {},
): Promise<PhaseResult> {
  let cursorDate = initial.cursorDate ?? phase.initialEndDate ?? null;
  let offset = Math.max(0, initial.offset || 0);
  let softRounds = 0;
  let pages = 0;
  let verifyingEnd = false;
  let lastSeenDate: string | null = ctx.task.lastSeenDate ?? null;
  let firstPage = true;
  let head: { ts: number; pids: number[] } | undefined;

  for (;;) {
    ctx.checkAbort();
    if (opts.enforceCap !== false && ctx.maxWorks > 0 && ctx.task.stored >= ctx.maxWorks) {
      return { done: true, reason: '达到数量上限', state: { cursorDate, offset }, head, limitReached: true };
    }
    if (phase.cutoffDate && cursorDate && cursorDate < phase.cutoffDate) {
      return { done: true, reason: '到达时间截止', state: { cursorDate, offset }, head };
    }
    if (++pages > MAX_PAGES_PER_PHASE) {
      return { done: true, reason: '达到单阶段页数上限', state: { cursorDate, offset }, head };
    }
    if (opts.maxPages && pages > opts.maxPages) {
      return { done: true, reason: '达到页数上限', state: { cursorDate, offset }, head };
    }

    let page = await fetchPage(client, ctx, { word: phase.word, offset, endDate: cursorDate });

    // ===================== A. 本页 0 条 =====================
    if (!page.illusts || page.illusts.length === 0) {
      const nextOffset = parseNextOffset(page.next_url);

      // A1. 服务端给了下一页 offset：整页被后置过滤，但后面还有
      if (nextOffset !== null && nextOffset > offset && nextOffset < MAX_SAFE_OFFSET) {
        offset = nextOffset;
        await ctx.report({ cursorDate, offset, message: `本页 0 条（被过滤），跳到 offset=${offset}` });
        continue;
      }

      // A1.5 第一页就空且没有下一页：可能只是这个搜索式真的 0 条。
      // 短暂重试一次；若仍空，用全局金丝雀确认接口可用，可用则直接判 0 条，
      // 避免进入 4 轮 × 240s 的软限流死等。
      if (!verifyingEnd && cursorDate === null && offset === 0 && ctx.task.scanned === 0) {
        await cancellableSleep(4_000, ctx.signal);
        page = await fetchPage(client, ctx, { word: phase.word, offset: 0, endDate: cursorDate });
        if (!page.illusts || page.illusts.length === 0) {
          const canary = await fetchPage(client, ctx, { word: CANARY_WORD, offset: 0, endDate: null });
          if ((canary.illusts?.length ?? 0) > 0) {
            return { done: true, reason: '搜索式无匹配结果', state: { cursorDate, offset }, head };
          }
        }
      }

      // A2. 原地重试两次（终局验证阶段不必重试；A1.5 已重试成功则跳过）
      if (!verifyingEnd && (!page.illusts || page.illusts.length === 0)) {
        for (const wait of [15_000, 45_000]) {
          await ctx.report({ message: `空结果，${Math.round(wait / 1000)}s 后原地重试…` });
          await cancellableSleep(wait, ctx.signal);
          const retry = await fetchPage(client, ctx, { word: phase.word, offset, endDate: cursorDate });
          if ((retry.illusts?.length ?? 0) > 0 || retry.next_url) {
            page = retry;
            break;
          }
        }
        if (!page.illusts || page.illusts.length === 0) {
          const retryOffset = parseNextOffset(page.next_url);
          if (retryOffset !== null && retryOffset > offset && retryOffset < MAX_SAFE_OFFSET) {
            offset = retryOffset;
            continue;
          }
        }
      }

      // A3. 金丝雀探针
      if (!page.illusts || page.illusts.length === 0) {
        const probe = await fetchPage(client, ctx, { word: CANARY_WORD, offset: 0, endDate: null });

        if (!probe.illusts || probe.illusts.length === 0) {
          softRounds++;
          if (softRounds > MAX_SOFT_BAN_ROUNDS) {
            throw new SoftLimitError('Pixiv 搜索接口连续返回空结果，疑似软限流；已保留断点，请稍后继续');
          }
          ctx.limiter.penalize({ multiplier: 1.4, cooldownMs: SOFT_BAN_WAIT_MS });
          await ctx.report({
            message: `疑似软限流，冷却 ${SOFT_BAN_WAIT_MS / 1000}s 后继续（${softRounds}/${MAX_SOFT_BAN_ROUNDS}）`,
          });
          await cancellableSleep(SOFT_BAN_WAIT_MS, ctx.signal);
          continue;
        }

        // 探针正常：退一天做终局验证；验证过仍空 = 真的到底
        if (!verifyingEnd && lastSeenDate && lastSeenDate > PIXIV_LAUNCH_DATE) {
          const probeDate = subtractDays(lastSeenDate, 1);
          if (probeDate !== cursorDate) {
            cursorDate = probeDate;
            offset = 0;
            verifyingEnd = true;
            await ctx.report({ cursorDate, offset, message: `空页验证：回退到 ${cursorDate} 确认是否到底` });
            continue;
          }
        }
        return { done: true, reason: '已到达历史最早作品', state: { cursorDate, offset }, head };
      }
    }

    // ===================== B. 本页有作品 =====================
    softRounds = 0;
    verifyingEnd = false;

    const illusts = page.illusts;
    if (opts.captureHead && firstPage && illusts[0]) {
      const ts = Math.floor(Date.parse(illusts[0].create_date) / 1000);
      if (Number.isFinite(ts) && ts > 0) {
        head = { ts, pids: illusts.slice(0, 20).map((it) => it.id) };
      }
    }
    firstPage = false;

    const records: WorkRecord[] = illusts.map(fromAppIllust);
    const added = await ctx.ingest(records);
    ctx.task.scanned += illusts.length;
    ctx.task.stored += added;

    if (opts.stopAtTopPid && opts.stopAtTopPid > 0 && illusts.some((it) => it.id === opts.stopAtTopPid)) {
      await ctx.report({ cursorDate, offset, message: '已追上上次进度，增量更新完成' });
      return { done: true, reason: 'incremental-hit', state: { cursorDate, offset }, head };
    }

    const lastItem = illusts[illusts.length - 1];
    const pageOldest = jstDate(lastItem?.create_date);
    // 用真实投稿时间判断水位线，而不是“日期 00:00”，否则会提前一天停
    const pageOldestTs = lastItem?.create_date ? Math.floor(Date.parse(lastItem.create_date) / 1000) : 0;

    if (pageOldest && (!lastSeenDate || pageOldest < lastSeenDate)) {
      lastSeenDate = pageOldest;
      ctx.task.lastSeenDate = pageOldest;
    }
    if (opts.trackFloor && pageOldest) {
      if (!ctx.task.verifiedFloorDate || pageOldest < ctx.task.verifiedFloorDate) {
        ctx.task.verifiedFloorDate = pageOldest;
      }
    }

    // 顶部追新：本页最老作品已经越过目标水位线
    if (opts.stopTs && pageOldestTs > 0 && pageOldestTs <= opts.stopTs) {
      await ctx.report({
        cursorDate,
        offset,
        message: `顶部追新到达水位线（${pageOldest ?? ''}），已扫描 ${ctx.task.scanned} 条`,
      });
      return { done: true, reason: 'reached-target', state: { cursorDate, offset }, head };
    }

    const nextOffset = parseNextOffset(page.next_url);

    // B1. 服务端给了下一页 offset
    if (nextOffset !== null && nextOffset > offset && nextOffset < MAX_SAFE_OFFSET) {
      offset = nextOffset;
      await ctx.report({
        cursorDate,
        offset,
        message: `已扫描 ${ctx.task.scanned} 条，入库 ${ctx.task.stored}（offset=${offset}）`,
      });
      continue;
    }

    // B2. 逼近单窗上限：切换 end_date
    if (offset >= MAX_OFFSET || (nextOffset !== null && nextOffset >= MAX_SAFE_OFFSET)) {
      if (!pageOldest) return { done: true, reason: '日期解析失败', state: { cursorDate, offset }, head };
      if (!cursorDate || pageOldest < cursorDate) cursorDate = pageOldest;
      else cursorDate = subtractDays(cursorDate, 1);
      offset = 0;
      await ctx.report({ cursorDate, offset, message: `窗口切换：end_date=${cursorDate}` });
      continue;
    }

    // B3. offset 很小但 next_url 为 null：退一天做终局验证
    if (pageOldest && pageOldest > PIXIV_LAUNCH_DATE) {
      const nextDate = subtractDays(pageOldest, 1);
      if (nextDate !== cursorDate) {
        cursorDate = nextDate;
        offset = 0;
        verifyingEnd = true;
        await ctx.report({ cursorDate, offset, message: `列表见底验证：回退到 ${cursorDate}` });
        continue;
      }
    }

    return { done: true, reason: '已到达历史最早作品', state: { cursorDate, offset }, head };
  }
}

// ---------------------------------------------------------------------------
// 顶部追新 / 底部深挖
// ---------------------------------------------------------------------------

async function runTopSync(client: PixivAppClient, ctx: EngineContext, word: string): Promise<void> {
  const state = { cursorDate: ctx.task.cursorDate ?? null, offset: Math.max(0, ctx.task.offset || 0) };
  const stopTs = (ctx.task.verifiedHeadTs ?? 0) - TOP_OVERLAP_SEC;

  const result = await scanPhase(
    client,
    ctx,
    { word, label: '顶部追新' },
    state,
    { captureHead: true, stopTs: stopTs > 0 ? stopTs : undefined, enforceCap: false },
  );

  if (result.head) {
    if (!ctx.task.verifiedHeadTs || result.head.ts > ctx.task.verifiedHeadTs) {
      ctx.task.verifiedHeadTs = result.head.ts;
      ctx.task.headAnchorPids = result.head.pids;
    }
    ctx.task.lastHotRefreshAt = Math.floor(Date.now() / 1000);
  }

  ctx.task.phase = 'backfill';
  ctx.task.cursorDate = ctx.task.verifiedFloorDate ?? null;
  ctx.task.offset = 0;
  await ctx.report({
    phase: 'backfill',
    cursorDate: ctx.task.cursorDate,
    offset: 0,
    message: '顶部追新完成，转入历史深挖…',
  });
}

async function runBackfill(client: PixivAppClient, ctx: EngineContext, word: string): Promise<boolean> {
  // 注意：这里不能回退到 verifiedFloorDate——顶部追新/冷启动已经把 cursorDate 设成正确位置
  const initial = {
    cursorDate: ctx.task.cursorDate ?? null,
    offset: Math.max(0, ctx.task.offset || 0),
  };
  const result = await scanPhase(client, ctx, { word, label: '历史深挖' }, initial, { trackFloor: true });
  if (result.done && (result.reason === '已到达历史最早作品' || result.reason === '没有更多数据')) {
    ctx.task.historyExhausted = true;
  }
  await ctx.report({ message: `历史深挖：${result.reason}` });
  return Boolean(result.limitReached);
}

// ---------------------------------------------------------------------------
// 画师主页
// ---------------------------------------------------------------------------

async function scanArtist(client: PixivAppClient, ctx: EngineContext, ref: CollectionRef): Promise<EngineResult> {
  let offset = Math.max(0, ctx.task.offset || 0);
  let truncated = false;
  let limitReached = false;

  for (;;) {
    ctx.checkAbort();
    if (ctx.maxWorks > 0 && ctx.task.stored >= ctx.maxWorks) {
      truncated = true;
      limitReached = true;
      break;
    }
    const page = await withRetry(ctx, '画师作品', () =>
      ctx.limiter.schedule((signal) => client.userIllusts({ userId: ref.id, offset, signal }), {
        priority: 'low',
        signal: ctx.signal,
      }),
    );
    if (!page.illusts || page.illusts.length === 0) break;
    const records: WorkRecord[] = page.illusts.map(fromAppIllust);
    ctx.task.scanned += page.illusts.length;
    ctx.task.stored += await ctx.ingest(records);
    offset += page.illusts.length;
    await ctx.report({ offset, message: `已扫描 ${ctx.task.scanned} 条，入库 ${ctx.task.stored}` });
    if (offset >= MAX_OFFSET) {
      truncated = true;
      break;
    }
  }

  return { scanned: ctx.task.scanned, stored: ctx.task.stored, truncated, limitReached };
}

// ---------------------------------------------------------------------------
// essence 模式（桶 + 近 90 天）
// ---------------------------------------------------------------------------

export function buildPhases(
  tag: string,
  mode: EngineBMode,
  today: string = todayJst(),
  target: SearchTarget = 'partial',
): Phase[] {
  if (mode !== 'essence') return [{ word: tag, label: '全量历史' }];
  // users入り 桶只对“标签部分一致”有意义；完全一致/标题+说明走近 90 天直搜，避免语义串味。
  if (target !== 'partial') {
    return [
      {
        word: tag,
        label: '近 90 天',
        initialEndDate: today,
        cutoffDate: subtractDays(today, 90),
      },
    ];
  }
  const wrapped = /[()]|\s|(^|\s)-|(^|\s)OR(\s|$)/.test(tag) ? `( ${tag} )` : tag;
  return [
    ...ESSENCE_BUCKETS.map((bucket) => ({ word: `${wrapped} ${bucket}users入り`, label: `${bucket}users入り` })),
    {
      word: tag,
      label: '近 90 天',
      initialEndDate: today,
      cutoffDate: subtractDays(today, 90),
    },
  ];
}

async function runEssence(client: PixivAppClient, ctx: EngineContext, tag: string): Promise<boolean> {
  const phases = buildPhases(tag, 'essence', todayJst(), ctx.searchTarget);
  const startPhase = Math.min(Math.max(0, ctx.task.phaseIndex ?? 0), phases.length - 1);
  let state: PhaseState = { cursorDate: ctx.task.cursorDate ?? null, offset: Math.max(0, ctx.task.offset || 0) };
  let limitReached = false;

  for (let i = startPhase; i < phases.length; i++) {
    const phase = phases[i];
    await ctx.report({ stage: 'listing', phaseIndex: i, message: `阶段 ${i + 1}/${phases.length}：${phase.label}` });
    const initial = i === startPhase ? state : { cursorDate: phase.initialEndDate ?? null, offset: 0 };
    const result = await scanPhase(client, ctx, phase, initial, { trackFloor: i === phases.length - 1 });
    await ctx.report({
      phaseIndex: i + 1,
      cursorDate: result.state.cursorDate,
      offset: 0,
      message: `${phase.label} 完成：${result.reason}`,
    });
    state = { cursorDate: null, offset: 0 };
    if (result.limitReached) {
      limitReached = true;
      break;
    }
  }
  return limitReached;
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

export async function runAppEngine(ref: CollectionRef, ctx: EngineContext): Promise<EngineResult> {
  let client: PixivAppClient;
  try {
    client = new PixivAppClient(await getValidTokens());
  } catch (err) {
    if (err instanceof AuthRequiredError) throw err;
    throw new AuthRequiredError((err as Error).message);
  }

  if (ref.kind === 'artist') return scanArtist(client, ctx, ref);

  const mode: EngineBMode = ctx.task.mode ?? 'full';
  if (mode === 'essence') {
    const limitReached = await runEssence(client, ctx, ref.id);
    return { scanned: ctx.task.scanned, stored: ctx.task.stored, truncated: false, limitReached };
  }

  const action: SyncAction = ctx.task.syncAction ?? 'full';
  let phase = ctx.task.phase ?? (action === 'backfill' || action === 'full' ? 'backfill' : 'top');

  if (action === 'backfill' || action === 'full') phase = 'backfill';

  if (phase === 'top') {
    if (ctx.task.verifiedHeadTs) {
      await runTopSync(client, ctx, ref.id);
    } else {
      // 冷启动：先抓第一页建立顶部水位线，再从第二页开始往历史挖
      const captured = await scanPhase(
        client,
        ctx,
        { word: ref.id, label: '建立水位线' },
        { cursorDate: null, offset: 0 },
        { captureHead: true, maxPages: 1, trackFloor: true, enforceCap: false },
      );
      if (captured.head) {
        ctx.task.verifiedHeadTs = captured.head.ts;
        ctx.task.headAnchorPids = captured.head.pids;
        ctx.task.lastHotRefreshAt = Math.floor(Date.now() / 1000);
      }
      ctx.task.phase = 'backfill';
      ctx.task.cursorDate = captured.state.cursorDate;
      ctx.task.offset = captured.state.offset;
      await ctx.report({
        phase: 'backfill',
        cursorDate: ctx.task.cursorDate,
        offset: ctx.task.offset,
        message: '顶部水位线已建立，开始历史深挖…',
      });
    }
    phase = 'backfill';
  }

  let limitReached = false;
  if (action !== 'top' && phase === 'backfill' && !ctx.task.historyExhausted) {
    limitReached = await runBackfill(client, ctx, ref.id);
  } else if (action !== 'top' && ctx.task.historyExhausted) {
    await ctx.report({ message: '历史已挖完，无需继续' });
  }

  return { scanned: ctx.task.scanned, stored: ctx.task.stored, truncated: false, limitReached };
}
