// Offscreen 里的任务调度器：
// - 串行执行抓取任务（同一 Pixiv 账号/IP 共享一个 AIMD 限流器）
// - 维护列式引擎 Worker，定期导出二进制快照到 IndexedDB
// - 处理暂停 / 继续 / 取消与断点续传

import { QueryWorkerClient } from '../worker/worker-client';
import { AdaptiveRateLimiter } from '../net/rate-limiter';
import { runWebEngine } from '../net/engines/web-engine';
import { runAppEngine } from '../net/engines/app-engine';
import { runBookmarkEngine } from '../net/engines/bookmark-engine';
import { runFollowFeedEngine } from '../net/engines/follow-feed-engine';
import { BudgetExhaustedError, TaskAbortError, type EngineContext } from '../net/engines/types';
import { AiHeuristic } from '../net/normalize';
import { AuthRequiredError } from '../net/pixiv-app';
import { SoftLimitError } from '../net/engines/app-engine';
import { isAbortError } from '../net/abort';
import {
  appendWal,
  getCollection,
  getCollections,
  getSnapshotData,
  getTask,
  maxWalId,
  putColdRows,
  putCollection,
  putSnapshotParts,
  putTask,
} from '../storage/repo';
import { encodeWalChunk } from '../worker/wal';
import { broadcast, getSettings } from '../storage/settings';
import type { CollectionMeta, TaskCheckpoint, WorkColdRow, WorkRecord } from '../types';

/** 每新增这么多行做一次全量压缩；其余时间只追加 WAL */
const COMPACT_EVERY_ROWS = 10_000;

export class TaskRunner {
  private worker: QueryWorkerClient | null = null;
  private loadedKey: string | null = null;
  private readonly limiter = new AdaptiveRateLimiter();
  private readonly queue: string[] = [];
  private readonly tasks = new Map<string, TaskCheckpoint>();
  private readonly aborts = new Map<string, 'pause' | 'cancel'>();
  private readonly heuristics = new Map<string, AiHeuristic>();
  private readonly controllers = new Map<string, AbortController>();
  private draining = false;
  private walRowsSinceCompact = 0;
  private dirty = false;

  public async start(task: TaskCheckpoint): Promise<void> {
    const existing = await getTask(task.key);
    const merged: TaskCheckpoint =
      existing && existing.status !== 'done' && existing.status !== 'cancelled'
        ? { ...existing, ...task, status: 'queued', updatedAt: Date.now() }
        : { ...task, status: 'queued', updatedAt: Date.now() };

    merged.pauseReason = undefined;
    this.tasks.set(task.key, merged);
    this.aborts.delete(task.key);
    this.heuristics.set(task.key, new AiHeuristic());
    await putTask(merged);
    broadcast({ type: 'hr:task-update', task: merged });

    if (!this.queue.includes(task.key)) this.queue.push(task.key);
    if (!this.draining) void this.drain();
  }

  public async pause(key: string): Promise<void> {
    const task = this.tasks.get(key) ?? (await getTask(key));
    if (!task) return;
    if (task.status === 'queued' && !this.queue.includes(key)) {
      task.status = 'paused';
      task.updatedAt = Date.now();
      await putTask(task);
      broadcast({ type: 'hr:task-update', task });
      return;
    }
    this.aborts.set(key, 'pause');
    this.controllers.get(key)?.abort();
  }

  public async resume(key: string): Promise<void> {
    const task = (await getTask(key)) ?? this.tasks.get(key);
    if (!task) return;
    this.aborts.delete(key);
    // 从断点续跑：绝不能按 lastTopPid 提前停止（那是“新一轮增量更新”的语义）
    const resumed: TaskCheckpoint = { ...task, status: 'queued', incremental: false };
    this.tasks.set(key, resumed);
    await this.start(resumed);
  }

  public async cancel(key: string): Promise<void> {
    this.aborts.set(key, 'cancel');
    this.controllers.get(key)?.abort();
    const task = this.tasks.get(key) ?? (await getTask(key));
    if (!task) return;
    if (task.status === 'queued') {
      const idx = this.queue.indexOf(key);
      if (idx >= 0) this.queue.splice(idx, 1);
      task.status = 'cancelled';
      task.updatedAt = Date.now();
      await putTask(task);
      broadcast({ type: 'hr:task-update', task });
    }
  }

  private async drain(): Promise<void> {
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const key = this.queue.shift()!;
        const task = this.tasks.get(key) ?? (await getTask(key));
        if (!task || task.status === 'cancelled' || task.status === 'done') continue;
        await this.runOne(task);
      }
    } finally {
      this.draining = false;
    }
  }

  private async runOne(task: TaskCheckpoint): Promise<void> {
    task.status = 'running';
    task.stage = task.stage === 'done' ? 'listing' : task.stage;
    task.startedAt = task.startedAt || Date.now();
    task.updatedAt = Date.now();
    await putTask(task);
    broadcast({ type: 'hr:task-update', task });

    const settings = await getSettings();
    const collection = await getCollection(task.key);
    const effectiveCap = collection?.maxWorksOverride ?? settings.maxWorksPerCollection;
    const controller = new AbortController();
    this.controllers.set(task.key, controller);
    let engineFinished = false;
    let requestsUsed: () => number = () => 0;

    try {
      await this.ensureWorker(task.key);
      const stats = await this.worker!.stats();
      // 已有集合继续建库时，让进度以集合总量为准
      task.stored = Math.max(task.stored, stats.count);
      this.heuristics.set(task.key, new AiHeuristic());

      this.limiter.softResetForNewTask();
      const requestBaseline = this.limiter.getStatus().totalRequests;
      const maxRequests = settings.maxRequestsPerRun > 0 ? settings.maxRequestsPerRun : 0;
      requestsUsed = () => Math.max(0, this.limiter.getStatus().totalRequests - requestBaseline);
      const ctx: EngineContext = {
        task,
        searchTarget: task.searchTarget ?? 'partial',
        limiter: this.limiter,
        signal: controller.signal,
        maxWorks: effectiveCap,
        maxDetails: settings.detailLimit,
        maxRequests,
        requestsUsed,
        report: async (patch) => {
          Object.assign(task, patch);
          const rl = this.limiter.getStatus();
          task.rateLimitMs = rl.currentIntervalMs;
          task.cooldownMs = rl.cooldownRemainingMs;
          task.requests = requestsUsed();
          task.updatedAt = Date.now();
          await putTask(task);
          broadcast({ type: 'hr:task-update', task });
        },
        ingest: (works) => this.ingest(task, works),
        checkAbort: () => {
          const a = this.aborts.get(task.key);
          if (a) throw new TaskAbortError(a);
          // 预算在请求循环顶部检查：超出的那一次计入后，下一轮即暂停并落盘
          if (maxRequests > 0 && requestsUsed() >= maxRequests) {
            throw new BudgetExhaustedError(maxRequests);
          }
        },
        hasPids: (ids) => this.worker!.hasPids(ids),
        allPids: () => this.worker!.allPids(),
      };

      const ref = { kind: task.kind, id: task.id, label: task.label };
      const result =
        task.kind === 'bookmarks'
          ? await runBookmarkEngine(ref, ctx)
          : task.kind === 'follow_feed'
            ? await runFollowFeedEngine(ref, ctx)
            : task.engine === 'app'
              ? await runAppEngine(ref, ctx)
              : await runWebEngine(ref, ctx);

      engineFinished = true;
      if (result.limitReached) {
        // 到达集合上限 ≠ 扫完：保留断点，置为暂停，等用户提高上限后继续
        task.status = 'paused';
        task.pauseReason = 'limit_reached';
        task.message = `已达集合上限 ${effectiveCap.toLocaleString('zh-CN')} 条（库内 ${task.stored}）。仍有更早历史未扫描；提高上限后点「继续」，断点与已覆盖区间都已保留。`;
        task.updatedAt = Date.now();
        await this.compact(task, true);
        await this.touchCollection(task, false);
        await putTask(task);
        broadcast({ type: 'hr:task-update', task });
        return;
      }
      task.status = 'done';
      task.stage = 'done';
      task.pauseReason = undefined;
      task.message = `完成：本次扫描 ${task.scanned} 条，库内共 ${task.stored} 条`;
      task.updatedAt = Date.now();
      await this.compact(task, true);
      await this.touchCollection(task, true);
      await putTask(task);
      broadcast({ type: 'hr:task-update', task });
      void chrome.runtime.sendMessage({
        type: 'hr:notify',
        title: 'HyperRank 建库完成',
        message: `${task.label}：${task.stored} 条作品已入库`,
      }).catch(() => undefined);
    } catch (err) {
      const e = err as Error;
      const abortKind = this.aborts.get(task.key);
      if (err instanceof TaskAbortError) {
        task.status = err.kind === 'cancel' ? 'cancelled' : 'paused';
        task.message = err.kind === 'cancel' ? '已取消（数据已保留）' : '已暂停';
      } else if (isAbortError(err) && abortKind) {
        task.status = abortKind === 'cancel' ? 'cancelled' : 'paused';
        task.message = abortKind === 'cancel' ? '已取消（数据已保留）' : '已暂停';
      } else if (err instanceof BudgetExhaustedError) {
        task.status = 'paused';
        task.pauseReason = 'budget_reached';
        task.requests = requestsUsed();
        task.message = `本轮已达 ${err.limit.toLocaleString('zh-CN')} 次请求预算。进度与断点已保存，点「继续」接着扫；可在设置里调高预算或改为不限。`;
        void chrome.runtime.sendMessage({
          type: 'hr:notify',
          title: 'HyperRank 本轮预算已用完',
          message: `${task.label}：已暂停并保存进度，点「继续」接着扫`,
        }).catch(() => undefined);
      } else if (err instanceof SoftLimitError) {
        task.status = 'paused';
        task.message = err.message;
      } else if (err instanceof AuthRequiredError) {
        task.status = 'error';
        task.message = '需要授权引擎 B（App API）';
      } else {
        task.status = 'error';
        task.message = e?.message ?? String(err);
      }
      task.updatedAt = Date.now();
      // 暂停 / 取消 / 出错时压缩一次，把 WAL 里的增量固化进快照
      await this.compact(task, true).catch(() => undefined);
      if (task.status === 'error' || task.status === 'cancelled') {
        await this.touchCollection(task, false).catch(() => undefined);
      }
      await putTask(task);
      broadcast({ type: 'hr:task-update', task });
    } finally {
      this.aborts.delete(task.key);
      this.controllers.delete(task.key);
      if (engineFinished) {
        // 结束的任务从内存里移除，避免 resume 时误用旧对象
        this.tasks.delete(task.key);
      }
      // 任务结束后释放整套引擎（下次从 IDB 快照 + WAL 重建），
      // 避免 Offscreen 与画廊长期各驻留一份 40 万行引擎。
      this.worker?.dispose();
      this.worker = null;
      this.loadedKey = null;
      this.dirty = false;
      this.walRowsSinceCompact = 0;
    }
  }

  private async ensureWorker(key: string): Promise<void> {
    if (this.worker && this.loadedKey === key) return;
    if (this.worker && this.loadedKey && this.loadedKey !== key) {
      const old = await getTask(this.loadedKey);
      if (old) await this.compact(old, false).catch(() => undefined);
    }
    if (!this.worker) this.worker = new QueryWorkerClient();
    const snap = await getSnapshotData(key);
    await this.worker.load({
      snapshot: snap?.hot,
      dict: snap?.dict,
      index: snap?.index,
      wal: snap?.wal,
    });
    this.loadedKey = key;
    this.walRowsSinceCompact = 0;
    this.dirty = false;
  }

  private async ingest(task: TaskCheckpoint, works: WorkRecord[]): Promise<number> {
    if (!this.worker) throw new Error('worker not ready');
    const heuristic = this.heuristics.get(task.key) ?? new AiHeuristic();
    this.heuristics.set(task.key, heuristic);

    const byId = new Map<number, WorkRecord>();
    for (const w of works) {
      if (!Number.isFinite(w.id) || w.id <= 0) continue;
      if (w.tags.length > 64) w.tags = w.tags.slice(0, 64);
      byId.set(w.id, heuristic.apply(w));
    }
    const list = [...byId.values()];
    if (list.length === 0) return 0;

    // 先入库拿到真正新增的 PID；WAL 只记录新增行，重扫时不会膨胀。
    const res = await this.worker.ingest(list);
    this.dirty = true;

    // 冷数据每页都写：榜单/收藏数会变，卡片显示依赖它；WAL 只记真正新增的行。
    const cold: WorkColdRow[] = list.map((w, i) => ({
      id: w.id,
      userId: w.userId,
      userName: w.userName,
      title: w.title,
      thumbUrl: w.thumbUrl,
      width: w.width,
      height: w.height,
      pageCount: w.pageCount,
      illustType: w.illustType,
      xRestrict: w.xRestrict,
      isAI: w.isAI,
      suspectedAI: w.suspectedAI,
      bookmarked: w.bookmarked,
      createdAt: w.createdAt,
      bookmarks: w.bookmarks,
      views: w.views,
      tagIds: res.tagIds[i] ?? [],
    }));
    await putColdRows(cold);

    // 新行写完整 WAL（含标签），已有行只在热度/收藏/尺寸等变化时写 hot-only，
    // 否则重扫几十万旧 PID 会白写几十 MB。顺序：冷数据 → WAL → 页面报告；
    // 崩溃后由 WAL 补齐，报告之前崩溃则重抓本页。
    const newSet = new Set(res.newIds);
    const changedSet = new Set(res.changedIds);
    if (newSet.size > 0 || changedSet.size > 0) {
      const walRecords = list.filter((w) => newSet.has(w.id) || changedSet.has(w.id));
      await appendWal(task.key, encodeWalChunk(walRecords, newSet), walRecords.length);
      this.walRowsSinceCompact += walRecords.length;
    }

    if (this.walRowsSinceCompact >= COMPACT_EVERY_ROWS) {
      await this.compact(task, false);
    }
    return res.added;
  }

  /** 把引擎当前状态压缩成 hot/dict/index/meta 四条记录，并在同一事务里删掉已覆盖的 WAL。 */
  private async compact(task: TaskCheckpoint, complete: boolean): Promise<void> {
    if (!this.worker || this.loadedKey !== task.key || !this.dirty) return;
    // 先在导出前记录水位：导出/写盘期间不会再有本任务的 WAL 追加（单线程），
    // 但若将来有并发写，> watermark 的块会保留，下次压缩再覆盖。
    const watermark = await maxWalId(task.key);
    const payload = await this.worker.export(true);
    const previous = await getCollection(task.key);
    const engines = [...new Set([...(previous?.engines ?? []), task.engine])];
    await putSnapshotParts(
      task.key,
      {
        hot: payload.snapshot,
        dict: payload.dict,
        index: payload.index ?? new ArrayBuffer(0),
        count: payload.stats.count,
        engines,
      },
      watermark,
    );
    this.dirty = false;
    this.walRowsSinceCompact = 0;
    if (!complete) await this.touchCollection(task, false, payload.stats.count);
  }

  private async touchCollection(task: TaskCheckpoint, completed: boolean, count?: number): Promise<void> {
    const existing = await getCollection(task.key);
    const engines = [...new Set([...(existing?.engines ?? []), task.engine])];
    const meta: CollectionMeta = {
      key: task.key,
      kind: task.kind,
      id: task.id,
      label: task.label,
      searchTarget: task.searchTarget ?? 'partial',
      count: count ?? Math.max(existing?.count ?? 0, task.stored),
      engines,
      updatedAt: Date.now(),
      lastCompletedAt: completed ? Date.now() : existing?.lastCompletedAt,
    };
    await putCollection(meta);
    broadcast({ type: 'hr:collection-update', collection: meta });
  }
}
