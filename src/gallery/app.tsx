import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { QueryWorkerClient } from '../worker/worker-client';
import type { WorkerStats } from '../worker/query.worker';
import { getColdRows, getCollections, getSnapshotData, getTask, putColdRows, putCollection } from '../storage/repo';
import {
  clearSearchHistory,
  loadSearchHistory,
  recordSearch,
  removeSearchHistory,
  touchSearchHistory,
  type SearchHistoryItem,
} from '../storage/search-history';
import {
  FILTER_PRESET_LIMIT,
  loadFilterPresets,
  resolvePresetDate,
  saveFilterPresets,
  upsertFilterPreset,
  type FilterPreset,
  type PortableFilterSnapshot,
  type PortableTagTerm,
  type PresetDateSpec,
} from '../storage/filter-presets';
import {
  addMuteTagRule,
  addMuteUserRule,
  effectiveBlockedUsers,
  loadMuteRules,
  muteRuleCount,
  removeMuteTagRule,
  removeMuteUserRule,
  saveMuteRules,
} from '../storage/mute-rules';
import {
  DEFAULT_FILTER,
  DEFAULT_SETTINGS,
  bookmarkCollectionKey,
  collectionKeyOf,
  followFeedCollectionKey,
  emptyMuteRules,
  normalizeSearchQuery,
  type SearchTarget,
  type ArtistGroup,
  type AuthState,
  type BookmarkGroup,
  type BookmarkGroupMode,
  type BookmarkMirrorState,
  type BookmarkScope,
  type BookmarkVisibility,
  type CollectionKind,
  type CollectionMeta,
  type CollectionRef,
  type EngineBMode,
  type FollowFeedScope,
  type FollowingArtistRecord,
  type FollowingMirrorState,
  type EngineKind,
  type GalleryFilter,
  type QueryResultLite,
  type MuteRules,
  type MuteTagMatchMode,
  type Settings,
  type SyncAction,
  type TaskCheckpoint,
  type WorkColdRow,
} from '../types';
import {
  ALL_BACKUP_SECTIONS,
  applyBackupImport,
  BACKUP_MAX_FILE_BYTES,
  exportBackupSnapshot,
  summarizeBackup,
  validateBackupPayload,
  type BackupSectionKey,
  type HyperRankBackupV1,
} from '../storage/backup';
import {
  allGroupedArtistIds,
  createArtistGroup,
  deleteArtistGroup,
  ensureFollowingMirror,
  getFollowingMirror,
  loadArtistGroups,
  loadFollowingMirrors,
  renameArtistGroup,
  saveFollowingMirror,
  setArtistGroupMembership,
} from '../storage/following';
import {
  allGroupedPids,
  createBookmarkGroup,
  deleteBookmarkGroup,
  ensureBookmarkMirror,
  getBookmarkMirror,
  loadBookmarkGroups,
  loadBookmarkMirrors,
  renameBookmarkGroup,
  saveBookmarkMirror,
  setBookmarkGroupMembership,
} from '../storage/bookmark-mirror';
import { useVirtualGrid } from './use-virtual-grid';
import { estimateEngineASec, estimateEngineBSec, fmtEta } from './estimate';
import {
  clearViewHistory,
  flushViewHistory,
  loadViewHistoryIndex,
  pruneViewHistoryIfNeeded,
  recordView,
} from '../storage/view-history';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const nf = new Intl.NumberFormat('zh-CN');

function fmtNum(n: number | undefined | null): string {
  return nf.format(Math.round(n ?? 0));
}

function fmtRelative(ms: number): string {
  const diff = Date.now() - ms;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function fmtDate(sec: number): string {
  if (!sec) return '—';
  const d = new Date(sec * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function send<T = unknown>(msg: unknown): Promise<{ ok: boolean; data?: T; error?: string }> {
  try {
    const res = (await chrome.runtime.sendMessage(msg)) as { ok: boolean; data?: T; error?: string } | undefined;
    return res ?? { ok: false, error: '扩展后台无响应' };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

function loadFilter(): GalleryFilter {
  try {
    const raw = localStorage.getItem('hr:filter');
    if (raw) return { ...DEFAULT_FILTER, ...(JSON.parse(raw) as Partial<GalleryFilter>) };
  } catch {
    // ignore
  }
  return { ...DEFAULT_FILTER };
}

function jstDateFromSec(sec: number): string {
  return new Date((sec + 9 * 3600) * 1000).toISOString().slice(0, 10);
}

const BACKUP_SECTION_LABELS: Record<BackupSectionKey, string> = {
  settings: '基础设置',
  collections: '集合清单（Tag / 画师）',
  searchHistory: '搜索历史',
  filterPresets: '筛选预设',
  muteRules: '全局屏蔽',
  bookmarks: '收藏分组与偏好',
  following: '画师分组与偏好',
  viewHistory: '浏览历史（近 1 年）',
};

function presetDateLabel(spec: PresetDateSpec | undefined): string {
  if (!spec || spec.kind === 'none') return '不限日期';
  if (spec.kind === 'relative') return `近 ${spec.days} 天`;
  const st = spec.startSec ? jstDateFromSec(spec.startSec) : '';
  const en = spec.endSec ? jstDateFromSec(spec.endSec) : '';
  if (st && en) return `${st} ~ ${en}`;
  if (st) return `${st} 起`;
  if (en) return `至 ${en}`;
  return '不限日期';
}

function upgradeThumb(url: string): string {
  if (!url) return '';
  // 缩略图形如 https://i.pximg.net/c/360x360_70/img-master/...，去掉裁剪段即原图
  return url.replace(/\/c\/[^/]+\//, '/');
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

export function App() {
  const workerRef = useRef<QueryWorkerClient | null>(null);

  const [workerUp, setWorkerUp] = useState(false);
  const [collections, setCollections] = useState<CollectionMeta[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [activeRef, setActiveRef] = useState<CollectionRef | null>(null);
  const [stats, setStats] = useState<WorkerStats | null>(null);
  const [result, setResult] = useState<QueryResultLite | null>(null);
  const [queryMs, setQueryMs] = useState<number | null>(null);
  const [filter, setFilter] = useState<GalleryFilter>(loadFilter);
  const [task, setTask] = useState<TaskCheckpoint | null>(null);
  const [auth, setAuth] = useState<AuthState>({ authorized: false, tokenHint: '', expiresAt: 0, source: null });
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [blocked, setBlocked] = useState<number[]>([]);
  const [muteRules, setMuteRulesState] = useState<MuteRules>(emptyMuteRules);
  const muteRulesRef = useRef<MuteRules>(emptyMuteRules());
  const [showMute, setShowMute] = useState(false);
  const [muteTab, setMuteTab] = useState<'tags' | 'users'>('tags');
  const [muteTagInput, setMuteTagInput] = useState('');
  const [muteTagMode, setMuteTagMode] = useState<MuteTagMatchMode>('exact');
  const [muteUserInput, setMuteUserInput] = useState('');
  const [bookmarkMirror, setBookmarkMirrorState] = useState<BookmarkMirrorState | null>(null);
  const bookmarkMirrorRef = useRef<BookmarkMirrorState | null>(null);
  const [bookmarkVis, setBookmarkVisState] = useState<BookmarkVisibility>('all');
  const bookmarkVisRef = useRef<BookmarkVisibility>('all');
  const [bookmarkGroupMode, setBookmarkGroupModeState] = useState<BookmarkGroupMode>('all');
  const bookmarkGroupModeRef = useRef<BookmarkGroupMode>('all');
  const [bookmarkGroupId, setBookmarkGroupIdState] = useState<string | null>(null);
  const bookmarkGroupIdRef = useRef<string | null>(null);
  const [bookmarkGroups, setBookmarkGroupsState] = useState<BookmarkGroup[]>([]);
  const bookmarkGroupsRef = useRef<BookmarkGroup[]>([]);
  const [showGroups, setShowGroups] = useState(false);
  const [groupName, setGroupName] = useState('');
  const [groupPickerPid, setGroupPickerPid] = useState<number | null>(null);
  const [batchMode, setBatchMode] = useState(false);
  const [batchSelected, setBatchSelected] = useState<Set<number>>(new Set());
  const [followingMirror, setFollowingMirrorState] = useState<FollowingMirrorState | null>(null);
  const followingMirrorRef = useRef<FollowingMirrorState | null>(null);
  const [followVis, setFollowVisState] = useState<'all' | 'public' | 'private'>('all');
  const followVisRef = useRef<'all' | 'public' | 'private'>('all');
  const [artistGroups, setArtistGroupsState] = useState<ArtistGroup[]>([]);
  const artistGroupsRef = useRef<ArtistGroup[]>([]);
  const [artistGroupMode, setArtistGroupModeState] = useState<'all' | 'ungrouped' | 'group'>('all');
  const artistGroupModeRef = useRef<'all' | 'ungrouped' | 'group'>('all');
  const [artistGroupId, setArtistGroupIdState] = useState<string | null>(null);
  const artistGroupIdRef = useRef<string | null>(null);
  const [showUnfollowed, setShowUnfollowedState] = useState(false);
  const showUnfollowedRef = useRef(false);
  const [showFollowManage, setShowFollowManage] = useState(false);
  const [followManageTab, setFollowManageTab] = useState<'artists' | 'groups'>('artists');
  const [followSearch, setFollowSearch] = useState('');
  const [followFilter, setFollowFilter] = useState<'all' | 'public' | 'private' | 'ungrouped' | 'unfollowed'>('all');
  const [newArtistGroupName, setNewArtistGroupName] = useState('');
  const [artistPickerUid, setArtistPickerUid] = useState<number | null>(null);
  const [showBackup, setShowBackup] = useState(false);
  const [backupExportSel, setBackupExportSel] = useState({
    base: true,
    collections: true,
    groups: true,
    viewHistory: true,
  });
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupMessage, setBackupMessage] = useState('');
  const [backupError, setBackupError] = useState('');
  const [backupPreview, setBackupPreview] = useState<{
    backup: HyperRankBackupV1;
    warnings: string[];
    sections: Record<BackupSectionKey, boolean>;
    mode: 'merge' | 'overwrite';
    remap: boolean;
  } | null>(null);
  const [searchHistory, setSearchHistory] = useState<SearchHistoryItem[]>([]);
  const [showPresets, setShowPresets] = useState(false);
  const [presetName, setPresetName] = useState('');
  const [presetRelative, setPresetRelative] = useState(false);
  const [presetRelativeDays, setPresetRelativeDays] = useState(30);
  const [filterPresets, setFilterPresets] = useState<FilterPreset[]>([]);
  const [engineChoice, setEngineChoice] = useState<EngineKind>('web');
  const [bMode, setBMode] = useState<EngineBMode>('full');
  const [busy, setBusy] = useState(false);
  const [booting, setBooting] = useState(true);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [cacheVersion, setCacheVersion] = useState(0);
  const [toast, setToastState] = useState<{ level: 'info' | 'warn' | 'error'; message: string } | null>(null);
  const [showAuth, setShowAuth] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [historyRefreshKey, setHistoryRefreshKey] = useState(0);
  const engineDefaulted = useRef(false);
  const [oauthMsg, setOauthMsg] = useState('');
  const [refreshToken, setRefreshToken] = useState('');
  const [callbackUrl, setCallbackUrl] = useState('');
  const [tagInclude, setTagInclude] = useState('');
  const [tagExclude, setTagExclude] = useState('');
  const [tagSummary, setTagSummary] = useState('');
  const [addKind, setAddKind] = useState<CollectionKind>('tag');
  const [addTarget, setAddTarget] = useState<SearchTarget>('partial');
  const [addValue, setAddValue] = useState('');

  const coldCache = useRef(new Map<number, WorkColdRow>());
  const activeKeyRef = useRef<string | null>(null);
  const filterRef = useRef(filter);
  const blockedRef = useRef<number[]>([]);
  const taskStatusRef = useRef<string>('');
  const gridRef = useRef<HTMLDivElement | null>(null);

  const toastTimer = useRef<number | null>(null);
  const showToast = useCallback((level: 'info' | 'warn' | 'error', message: string) => {
    setToastState({ level, message });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastState(null), 4200);
  }, []);

  // ------------------------------------------------------------------ query
  const runQuery = useCallback(
    async (f: GalleryFilter, key: string | null = activeKeyRef.current) => {
      const w = workerRef.current;
      if (!w || !key) return;
      try {
        const started = performance.now();
        // 收藏夹视图里，“隐藏已收藏”会自动忽略，避免套用逛新图预设时瞬间清空。
        const eff = key.startsWith('bookmarks:') && f.hideBookmarked ? { ...f, hideBookmarked: false } : f;
        const res = await w.query({ ...eff, blockedUserIds: blockedRef.current });
        setResult(res);
        setQueryMs(res.elapsedMs);
        setSelectedIndex(null);
        void performance.now();
        void started;
      } catch (err) {
        showToast('error', `查询失败：${(err as Error).message}`);
      }
    },
    [showToast],
  );

  // ------------------------------------------------------------------ load
  async function loadCollection(key: string): Promise<void> {
    const w = workerRef.current;
    if (!w) return;
    setBusy(true);
    activeKeyRef.current = key;
    setActiveKey(key);
    try {
      const cols = await getCollections();
      setCollections(cols);
      const meta = cols.find((c) => c.key === key) ?? null;
      const savedTask = await getTask(key).catch(() => undefined);
      if (savedTask) {
        setTask(savedTask);
        taskStatusRef.current = savedTask.status;
        setEngineChoice(savedTask.engine);
        setBMode(savedTask.mode ?? 'full');
      } else if (meta?.engines.includes('app')) {
        setEngineChoice('app');
      }
      const snap = await getSnapshotData(key);
      const st = await w.load({
        snapshot: snap?.hot,
        dict: snap?.dict,
        index: snap?.index,
        wal: snap?.wal,
      });
      // 快照装载/WAL 回放完成后，把全局屏蔽规则交给 Worker 重建位图；之后再查询
      await w.setMuteRules(muteRulesRef.current);
      // 收藏夹/关注新作视图：从 meta 侧表恢复镜像/分组，并把 scope 交给 Worker
      await loadBookmarkMetaFor(key);
      await loadFollowMetaFor(key);
      await applyBookmarkScope();
      await applyFollowScope();
      setStats(st);
      coldCache.current.clear();
      setCacheVersion((v) => v + 1);
      setResult(null);
      filterRef.current = filter;
      await runQuery(filter, key);
    } catch (err) {
      showToast('error', `载入失败：${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  // ------------------------------------------------------------------ task
  async function startTask(
    col: CollectionRef,
    engine: EngineKind,
    action: SyncAction = 'smart',
  ): Promise<void> {
    let seed: { headTs: number; floorDate: string; topPids: number[] } | undefined;
    if (engine === 'app') {
      try {
        const b = await workerRef.current?.boundary();
        if (b && b.maxCreatedAt > 0) {
          seed = { headTs: b.maxCreatedAt, floorDate: jstDateFromSec(b.minCreatedAt), topPids: b.topPids };
        }
      } catch {
        // 空库或 worker 未就绪时忽略，引擎会走冷启动
      }
    }

    const res = await send({
      type: 'hr:start-task',
      collection: col,
      engine,
      mode: engine === 'app' ? bMode : undefined,
      action: engine === 'app' ? action : undefined,
      seed,
    });
    if (!res.ok) {
      showToast('error', res.error ?? '任务启动失败');
      return;
    }
    const actionLabel = engine === 'app' ? ({ smart: '智能同步', top: '仅追新', backfill: '深挖历史', full: '完整重扫' }[action]) : '建库';
    showToast('info', `已开始：${col.label}（${engine === 'app' ? '引擎 B' : '引擎 A'} · ${actionLabel}）`);
    const key = collectionKeyOf(col);
    activeKeyRef.current = key;
    setActiveRef(col);
    taskStatusRef.current = 'queued';
    const list = await send<TaskCheckpoint[]>({ type: 'hr:get-tasks' });
    if (list.ok && list.data) setTask(list.data.find((t) => t.key === key) ?? null);
  }

  async function control(action: 'pause' | 'resume' | 'cancel'): Promise<void> {
    if (!activeKey) return;
    const map = { pause: 'hr:pause-task', resume: 'hr:resume-task', cancel: 'hr:cancel-task' } as const;
    const res = await send({ type: map[action], key: activeKey });
    if (!res.ok) showToast('error', res.error ?? '操作失败');
  }

  /** 从引擎 A 切到 B：先暂停当前 A 任务，再用智能同步续上（PID 去重，不会重复建库）。 */
  async function switchToB(): Promise<void> {
    if (!activeRef) return;
    if (!auth.authorized) {
      setShowAuth(true);
      return;
    }
    if (task && (task.status === 'running' || task.status === 'queued')) {
      await control('pause');
      await new Promise((r) => setTimeout(r, 500));
    }
    await startTask(activeRef, 'app', 'smart');
  }

  const taskEtaA =
    task?.engine === 'web' && task.totalHint && task.totalHint > 0
      ? estimateEngineASec(task.totalHint, settings.detailLimit)
      : 0;
  const taskEtaB = task?.totalHint && task.totalHint > 0 ? estimateEngineBSec(task.totalHint) : 0;
  const unenrichedTotal = result?.unenrichedTotal ?? 0;

  /** 设置单集合上限覆盖：null=跟随全局，0=无上限 */
  async function setCollectionCap(value: number | null): Promise<void> {
    const key = activeKeyRef.current;
    if (!key) return;
    const meta = (await getCollections()).find((c) => c.key === key);
    if (!meta) return;
    await putCollection({ ...meta, maxWorksOverride: value, updatedAt: Date.now() });
    await refreshCollections();
  }

  async function unlimitedAndResume(): Promise<void> {
    await setCollectionCap(0);
    await control('resume');
  }

  const cap = settings.maxWorksPerCollection;
  const nextCap = cap <= 0 ? 0 : cap < 300_000 ? 300_000 : cap < 500_000 ? 500_000 : cap < 1_000_000 ? 1_000_000 : 0;

  async function raiseCapAndResume(): Promise<void> {
    if (nextCap > 0 && nextCap !== cap) {
      setSettings((prev) => ({ ...prev, maxWorksPerCollection: nextCap }));
      await send({ type: 'hr:save-settings', settings: { maxWorksPerCollection: nextCap } });
    }
    await control('resume');
  }

  // ------------------------------------------------------------------ bootstrap
  useEffect(() => {
    const worker = new QueryWorkerClient();
    workerRef.current = worker;
    setWorkerUp(true);
    let disposed = false;

    void (async () => {
      const [cols, st, authState, loadedMute, tasks, loadedHistory, loadedPresets] = await Promise.all([
        getCollections(),
        send<Settings>({ type: 'hr:get-settings' }),
        send<AuthState>({ type: 'hr:get-auth' }),
        loadMuteRules(),
        send<TaskCheckpoint[]>({ type: 'hr:get-tasks' }),
        loadSearchHistory(),
        loadFilterPresets(),
      ]);
      if (disposed) return;
      setCollections(cols);
      if (st.ok && st.data) {
        setSettings(st.data);
        setEngineChoice(st.data.defaultEngine);
      }
      if (authState.ok && authState.data) setAuth(authState.data);
      setSearchHistory(loadedHistory);
      setFilterPresets(loadedPresets);
      muteRulesRef.current = loadedMute;
      setMuteRulesState(loadedMute);
      const effectiveBlocked = effectiveBlockedUsers(loadedMute);
      setBlocked(effectiveBlocked);
      blockedRef.current = effectiveBlocked;

      const p = new URLSearchParams(location.search);
      const kind = p.get('kind') as CollectionKind | null;
      const id = p.get('id');
      const label = p.get('label') ?? id ?? '';
      const engineParam = p.get('engine') as EngineKind | null;
      const targetParam = p.get('target') as SearchTarget | null;

      if (kind && id) {
        const col: CollectionRef = { kind, id, label: label || id, searchTarget: targetParam ?? undefined };
        setActiveRef(col);
        const key = collectionKeyOf(col);
        if (!disposed) {
          try {
            const hist = await recordSearch(col);
            if (!disposed) setSearchHistory(hist);
          } catch {
            // 搜索历史失败不影响建库
          }
          // 先装载本地快照，Smart Sync 才能拿到覆盖带边界
          await loadCollection(key);
          await startTask(col, engineParam ?? (st.data?.defaultEngine ?? 'web'));
          const list = await send<TaskCheckpoint[]>({ type: 'hr:get-tasks' });
          if (!disposed && list.ok && list.data) {
            const t = list.data.find((x) => x.key === key) ?? null;
            setTask(t);
            if (t) taskStatusRef.current = t.status;
          }
        }
        history.replaceState(null, '', location.pathname);
      } else if (cols[0]) {
        setActiveRef({ kind: cols[0].kind, id: cols[0].id, label: cols[0].label });
        await loadCollection(cols[0].key);
        const t = (tasks.ok ? tasks.data : undefined)?.find((x) => x.key === cols[0].key);
        if (t) {
          setTask(t);
          taskStatusRef.current = t.status;
        }
      }
      if (!disposed) setBooting(false);
    })();

    const onMsg = (raw: unknown) => {
      const msg = raw as { type?: string; task?: TaskCheckpoint; collection?: CollectionMeta; auth?: AuthState; status?: { message?: string } };
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'hr:task-update' && msg.task) {
        const t = msg.task;
        if (t.key === activeKeyRef.current) {
          setTask(t);
          if (
            (t.status === 'done' || t.status === 'cancelled' || t.status === 'paused') &&
            taskStatusRef.current !== t.status
          ) {
            void loadCollection(t.key);
          }
          taskStatusRef.current = t.status;
        }
        void refreshCollections();
      } else if (msg.type === 'hr:collection-update') {
        void refreshCollections();
      } else if (msg.type === 'hr:auth-update' && msg.auth) {
        setAuth(msg.auth);
      } else if (msg.type === 'hr:bookmark-mirror-update') {
        if (activeKeyRef.current?.startsWith('bookmarks:')) void refreshBookmarkView();
      } else if (msg.type === 'hr:oauth-status') {
        setOauthMsg(msg.status?.message ?? '');
      } else if (msg.type === 'hr:toast') {
        showToast('info', (msg as { message?: string }).message ?? '');
      }
    };
    chrome.runtime.onMessage.addListener(onMsg);

    return () => {
      disposed = true;
      chrome.runtime.onMessage.removeListener(onMsg);
      worker.dispose();
      workerRef.current = null;
      setWorkerUp(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function refreshCollections(): Promise<void> {
    const cols = await getCollections();
    setCollections(cols);
  }

  // 切换集合时回到顶部
  useEffect(() => {
    if (gridRef.current) gridRef.current.scrollTop = 0;
  }, [activeKey]);

  // 引擎 B 已授权时默认用 B（30 倍请求效率）；用户之后仍可手动切回 A。
  useEffect(() => {
    if (engineDefaulted.current) return;
    if (auth.authorized) {
      engineDefaulted.current = true;
      setEngineChoice('app');
    }
  }, [auth.authorized]);

  // filter -> query
  useEffect(() => {
    filterRef.current = filter;
    try {
      localStorage.setItem('hr:filter', JSON.stringify(filter));
    } catch {
      // ignore
    }
    // 筛选条件变化后旧的滚动位置已无意义，回到顶部（压缩态尤其明显）
    if (gridRef.current) gridRef.current.scrollTop = 0;
    if (!stats || !activeKey) return;
    const t = window.setTimeout(() => void runQuery(filter), 120);
    return () => window.clearTimeout(t);
  }, [filter, stats, activeKey, blocked, runQuery]);

  // ------------------------------------------------------------------ tags
  async function applyTagFilter(): Promise<void> {
    const w = workerRef.current;
    if (!w) return;
    const mode = filter.tagMatchMode ?? 'contains';
    const inc = tagInclude.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
    const exc = tagExclude.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
    const missing: string[] = [];
    const notes: string[] = [];

    const resolve = async (token: string): Promise<number[]> => {
      if (mode === 'exact') {
        const r = await w.resolveTags([token]);
        if (r.ids.length === 0) missing.push(token);
        return r.ids;
      }
      const r = await w.fuzzyTags(token, 200);
      if (r.ids.length === 0) missing.push(token);
      else {
        notes.push(`“${token}” → ${r.ids.length} 个标签`);
        if (r.ids.length >= 200) notes.push(`“${token}” 命中过多，已截断到 200 个标签`);
      }
      return r.ids;
    };

    const includeGroups: number[][] = [];
    for (const token of inc) {
      const ids = await resolve(token);
      if (ids.length > 0) includeGroups.push(ids);
    }
    const excludeGroups: number[][] = [];
    for (const token of exc) {
      const ids = await resolve(token);
      if (ids.length > 0) excludeGroups.push(ids);
    }

    if (missing.length) showToast('warn', `库内没有匹配的标签：${missing.join('、')}`);
    setTagSummary(notes.join(' · '));
    setFilter((f) => ({
      ...f,
      includeTagGroups: includeGroups,
      excludeTagGroups: excludeGroups,
      includeTagIds: [],
      excludeTagIds: [],
    }));
  }

  // ------------------------------------------------------------------ view history
  // 启动 2.5s 后惰性清理一年前的记录；离开页面时把缓冲立即刷盘。
  useEffect(() => {
    const t = window.setTimeout(() => void pruneViewHistoryIfNeeded(), 2500);
    const flush = () => void flushViewHistory();
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  // 打开详情后停留 400ms 才算“看过”，避免 ←/→ 快速翻页把历史刷爆。
  useEffect(() => {
    if (selectedIndex === null || !result) return;
    const pid = result.ids[selectedIndex];
    if (!pid) return;
    const t = window.setTimeout(
      () => recordView({ pid, sourceCollectionKey: activeKeyRef.current ?? undefined }),
      400,
    );
    return () => window.clearTimeout(t);
  }, [selectedIndex, result]);

  // ------------------------------------------------------------------ cold rows
  const ensureRows = useCallback(async (start: number, end: number) => {
    const res = result;
    if (!res) return;
    const ids = res.ids;
    const missing: number[] = [];
    for (let i = start; i < Math.min(end, ids.length); i++) {
      const id = ids[i];
      if (!coldCache.current.has(id)) missing.push(id);
    }
    if (missing.length === 0) return;
    try {
      const map = await getColdRows(missing);
      for (const [id, row] of map) coldCache.current.set(id, row);
      if (coldCache.current.size > 2200) {
        const keys = [...coldCache.current.keys()];
        for (let i = 0; i < keys.length - 1800; i++) coldCache.current.delete(keys[i]);
      }
      setCacheVersion((v) => v + 1);
    } catch {
      // 视口加载失败不致命，下一帧会重试
    }
  }, [result]);

  // ------------------------------------------------------------------ actions
  async function toggleBookmark(row: WorkColdRow): Promise<void> {
    const next = !row.bookmarked;
    const res = await send({ type: 'hr:bookmark', illustId: row.id, bookmarked: next });
    if (!res.ok) {
      showToast('error', res.error ?? '收藏失败');
      if (!auth.authorized) setShowAuth(true);
      return;
    }
    const updated: WorkColdRow = { ...row, bookmarked: next };
    coldCache.current.set(row.id, updated);
    await putColdRows([updated]);
    await workerRef.current?.setBookmarked([row.id], next);
    setCacheVersion((v) => v + 1);
    showToast('info', next ? '已收藏' : '已取消收藏');
    // 收藏夹视图：后台会更新 mirror.removedPids，这里立刻重建 scope 让卡片即时隐藏/恢复。
    if (activeKeyRef.current?.startsWith('bookmarks:')) {
      await loadBookmarkMetaFor(activeKeyRef.current);
      await applyBookmarkScope();
    }
    void runQuery(filter);
  }

  /** 写入全局屏蔽规则并即时刷新当前查询（不重建快照）。 */
  async function applyMuteRules(next: MuteRules): Promise<void> {
    const saved = await saveMuteRules(next);
    muteRulesRef.current = saved;
    setMuteRulesState(saved);
    const effective = effectiveBlockedUsers(saved);
    setBlocked(effective);
    blockedRef.current = effective;
    await workerRef.current?.setMuteRules(saved);
    if (activeKeyRef.current) void runQuery(filterRef.current);
  }

  async function addMuteTag(): Promise<void> {
    const value = muteTagInput.trim();
    if (!value) {
      showToast('warn', '请输入要屏蔽的标签名或别名');
      return;
    }
    const next = addMuteTagRule(muteRulesRef.current, value, muteTagMode);
    if (next === muteRulesRef.current) {
      showToast('info', '这条屏蔽标签规则已经存在');
      return;
    }
    await applyMuteRules(next);
    setMuteTagInput('');
  }

  async function addMuteUser(): Promise<void> {
    const id = Number(muteUserInput.trim());
    if (!Number.isInteger(id) || id <= 0) {
      showToast('warn', '画师 ID 必须是正整数');
      return;
    }
    const next = addMuteUserRule(muteRulesRef.current, id);
    if (next === muteRulesRef.current) {
      showToast('info', '这个画师已经在拉黑列表里');
      return;
    }
    await applyMuteRules(next);
    setMuteUserInput('');
  }

  async function blockArtist(row: WorkColdRow): Promise<void> {
    const next = addMuteUserRule(muteRulesRef.current, row.userId, row.userName);
    await applyMuteRules(next);
    showToast('info', `已拉黑画师 ${row.userName || row.userId}`);
    setSelectedIndex(null);
  }

  async function deleteCollection(key: string): Promise<void> {
    const res = await send({ type: 'hr:delete-collection', key });
    if (!res.ok) {
      showToast('error', res.error ?? '删除失败');
      return;
    }
    if (key === activeKeyRef.current) {
      activeKeyRef.current = null;
      setActiveKey(null);
      setStats(null);
      setResult(null);
      setActiveRef(null);
      setTask(null);
    }
    await refreshCollections();
  }

  // ------------------------------------------------------------------ derive
  const selectedRow = useMemo(() => {
    if (selectedIndex === null || !result) return null;
    return coldCache.current.get(result.ids[selectedIndex]) ?? null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedIndex, result, cacheVersion]);

  const foldMap = useMemo(() => {
    const m = new Map<number, number>();
    if (result?.collapsed) for (const [uid, n] of result.collapsed) m.set(uid, n);
    return m;
  }, [result]);

  const backupRemapSource = useMemo(() => {
    const p = backupPreview;
    if (!p) return null;
    const ids = new Set<number>();
    for (const sec of [p.backup.data.bookmarks, p.backup.data.following]) {
      if (!sec) continue;
      for (const k of Object.keys(sec.prefsByUser ?? {})) ids.add(Number(k));
      for (const k of Object.keys(sec.groupsByUser ?? {})) ids.add(Number(k));
    }
    ids.delete(Number.NaN);
    if (ids.size !== 1) return null;
    const [only] = [...ids];
    if (!auth.userId || !/^\d+$/.test(auth.userId) || String(only) === auth.userId) return null;
    return only;
  }, [backupPreview, auth.userId]);

  const activeMeta = collections.find((c) => c.key === activeKey) ?? null;
  const taskRunning = task?.status === 'running' || task?.status === 'queued';
  const isBookmarkView = activeRef?.kind === 'bookmarks' || (activeKey?.startsWith('bookmarks:') ?? false);
  const bookmarkCollection = collections.find((c) => c.kind === 'bookmarks') ?? null;
  const bookmarkPrivate = bookmarkMirror?.privatePids.length ?? 0;
  const bookmarkRemoved = bookmarkMirror?.removedPids.length ?? 0;
  // 有效条数 = 集合总数 - 已取消收藏；公开 = 有效 - 私密（均只用于状态条估算）
  const bookmarkTotal = Math.max(0, (activeMeta?.count ?? stats?.count ?? 0) - bookmarkRemoved);
  const bookmarkPublic = Math.max(0, bookmarkTotal - bookmarkPrivate);
  const isFollowView = activeRef?.kind === 'follow_feed' || (activeKey?.startsWith('follow_feed:') ?? false);
  const followCollection = collections.find((c) => c.kind === 'follow_feed') ?? null;
  const followArtists = followingMirror?.artists ?? [];
  const followActiveArtists = followArtists.filter((a) => !a.unfollowedAt);
  const followPublicCount = followActiveArtists.filter((a) => a.restrict === 'public').length;
  const followPrivateCount = followActiveArtists.filter((a) => a.restrict === 'private').length;
  const followUnfollowedCount = followArtists.length - followActiveArtists.length;
  const followLastSynced = followingMirror?.feedState?.lastSyncedAt ?? 0;
  const followArtistsFiltered = followArtists.filter((a) => {
    const q = followSearch.trim().toLowerCase();
    if (
      q &&
      !(
        a.userName.toLowerCase().includes(q) ||
        (a.account ?? '').toLowerCase().includes(q) ||
        String(a.userId).includes(q)
      )
    ) {
      return false;
    }
    if (followFilter === 'public' && a.restrict !== 'public') return false;
    if (followFilter === 'private' && a.restrict !== 'private') return false;
    if (followFilter === 'unfollowed' && !a.unfollowedAt) return false;
    if (followFilter === 'ungrouped' && artistGroups.some((g) => g.userIds.includes(a.userId))) return false;
    return true;
  });

  // ------------------------------------------------------------------ render
  return (
    <div class="app">
      <header class="topbar">
        <div class="brand">
          <span class="mark">⚡</span>
          <span class="name">HyperRank</span>
          <span class="sub">Pixiv local rank</span>
        </div>

        <div class="pill">
          <span class="dot" style={activeRef ? 'background:#38c6ff' : ''} />
          {activeRef
            ? `${activeRef.kind === 'tag' ? 'Tag' : activeRef.kind === 'artist' ? '画师' : activeRef.kind === 'bookmarks' ? '收藏夹' : '关注新作'} · ${activeRef.label}`
            : '未选择集合'}
        </div>

        <div class="top-spacer" />

        {workerUp ? (
          <span class="pill ok">
            <span class="dot" />
            本地引擎就绪
          </span>
        ) : null}
        <button class={`pill ${auth.authorized ? 'ok' : ''}`} onClick={() => setShowAuth(true)} title="引擎 B 授权">
          <span class="dot" />
          {auth.authorized ? '引擎 B 已授权' : '引擎 B 未授权'}
        </button>
        <button class="btn primary" onClick={() => setShowAdd(true)}>
          ＋ 新建建库
        </button>
      </header>

      <div class="body">
        <aside class="sidebar">
          {/* collections */}
          <section class="section">
            <div class="section-title">
              <span>集合</span>
              <span class="count">{collections.length}</span>
            </div>
            <div class="coll-list">
              {collections.length === 0 ? (
                <div style="color:var(--dim);font-size:12px;padding:4px 2px">还没有集合，点右上角「新建建库」</div>
              ) : (
                collections.map((c) => (
                  <div
                    class={`coll ${c.key === activeKey ? 'active' : ''}`}
                    key={c.key}
                    onClick={() => {
                      setActiveRef({ kind: c.kind, id: c.id, label: c.label, searchTarget: c.searchTarget });
                      void loadCollection(c.key);
                    }}
                  >
                    <div class="ico">{c.kind === 'tag' ? '#' : c.kind === 'artist' ? '👤' : c.kind === 'bookmarks' ? '⭐' : '👥'}</div>
                    <div class="meta">
                      <div class="label">{c.label}</div>
                      <div class="sub">
                        {fmtNum(c.count)} 条 · {c.engines.includes('app') ? 'A+B' : 'A'}
                      </div>
                    </div>
                    <button
                      class="x"
                      title="删除集合（保留作品冷数据）"
                      onClick={(e) => {
                        e.stopPropagation();
                        void deleteCollection(c.key);
                      }}
                    >
                      ✕
                    </button>
                  </div>
                ))
              )}
            </div>
            <button class="btn sm ghost" style="margin-top:8px;width:100%" onClick={() => void openBookmarks()}>
              ⭐ 我的收藏夹{bookmarkCollection ? `（${fmtNum(bookmarkCollection.count)}）` : ''}
            </button>
            <button class="btn sm ghost" style="width:100%" onClick={() => void openFollowFeed()}>
              👥 关注新作{followCollection ? `（${fmtNum(followCollection.count)}）` : ''}
            </button>
            <button class="btn sm ghost" style="width:100%" onClick={() => setShowHistory(true)}>
              🕘 浏览历史（保留 1 年）
            </button>
            <button class="btn sm ghost" style="width:100%" onClick={() => setShowMute(true)}>
              🚫 全局屏蔽{muteRuleCount(muteRules) > 0 ? `（${muteRuleCount(muteRules)}）` : ''}
              {!muteRules.enabled ? ' · 已暂停' : ''}
            </button>
            <button class="btn sm ghost" style="width:100%" onClick={() => setShowBackup(true)}>
              💾 备份与迁移
            </button>
          </section>

          {/* task */}
          <section class="section">
            <div class="section-title">
              <span>建库任务</span>
              <span class="count">{task?.status ?? '—'}</span>
            </div>

            <div class="seg engine" role="group" aria-label="选择建库引擎">
              <button
                class={engineChoice === 'web' ? 'on' : ''}
                title="引擎 A · Web（免授权预览）"
                aria-label="引擎 A · Web（免授权预览）"
                aria-pressed={engineChoice === 'web'}
                onClick={() => setEngineChoice('web')}
              >
                A · 免授权预览
              </button>
              <button
                class={engineChoice === 'app' ? 'on' : ''}
                title="引擎 B · App（高速全量）"
                aria-label="引擎 B · App（高速全量）"
                aria-pressed={engineChoice === 'app'}
                onClick={() => setEngineChoice('app')}
              >
                B · 高速全量
              </button>
            </div>
            <div class="engine-hint">
              当前：{engineChoice === 'app'
                ? '引擎 B · App（高速全量），每页自带精确收藏数'
                : '引擎 A · Web（免授权预览），无需授权'}
            </div>

            {engineChoice === 'app' ? (
              <div class="field">
                <span>B 模式</span>
                <select
                  class="select grow"
                  value={bMode}
                  onChange={(e) => setBMode((e.target as HTMLSelectElement).value as EngineBMode)}
                >
                  <option value="full">全量历史（慢，可断点续传）</option>
                  <option value="essence">精华：桶 + 近 90 天</option>
                </select>
              </div>
            ) : null}

            <div class="field">
              <span title="每个集合最多收录多少作品；触达上限会暂停并保留断点">数量上限</span>
              <select
                class="select grow"
                value={String(settings.maxWorksPerCollection)}
                onChange={(e) => {
                  const v = Number((e.target as HTMLSelectElement).value);
                  setSettings((prev) => ({ ...prev, maxWorksPerCollection: v }));
                  void send({ type: 'hr:save-settings', settings: { maxWorksPerCollection: v } });
                }}
              >
                <option value="100000">10 万</option>
                <option value="300000">30 万</option>
                <option value="500000">50 万</option>
                <option value="1000000">100 万</option>
                <option value="0">无上限</option>
              </select>
            </div>

            <div class="field">
              <span title="单轮最多发多少次请求（含重试与探针）；用完会暂停并保留断点">每轮请求预算</span>
              <select
                class="select grow"
                value={String(settings.maxRequestsPerRun)}
                onChange={(e) => {
                  const v = Number((e.target as HTMLSelectElement).value);
                  setSettings((prev) => ({ ...prev, maxRequestsPerRun: v }));
                  void send({ type: 'hr:save-settings', settings: { maxRequestsPerRun: v } });
                }}
              >
                <option value="1000">1,000 次</option>
                <option value="2500">2,500 次</option>
                <option value="5000">5,000 次</option>
                <option value="0">不限</option>
              </select>
            </div>

            <div class="field">
              <span title="引擎 A 逐条补详情的上限；0=只拉列表，最快">A 详情补全上限</span>
              <select
                class="select grow"
                value={String(settings.detailLimit)}
                onChange={(e) => {
                  const v = Number((e.target as HTMLSelectElement).value);
                  setSettings((prev) => ({ ...prev, detailLimit: v }));
                  void send({ type: 'hr:save-settings', settings: { detailLimit: v } });
                }}
              >
                <option value="0">0 · 仅列表（最快）</option>
                <option value="300">300 条（约 9 分钟）</option>
                <option value="600">600 条（约 18 分钟）</option>
                <option value="1500">1500 条（约 45 分钟）</option>
                <option value="3000">3000 条（约 90 分钟）</option>
              </select>
            </div>

            {activeKey ? (
              <div class="field">
                <span title="只影响当前集合；覆盖全局上限">本集合上限</span>
                <select
                  class="select grow"
                  value={collections.find((c) => c.key === activeKey)?.maxWorksOverride == null
                    ? ''
                    : String(collections.find((c) => c.key === activeKey)?.maxWorksOverride)}
                  onChange={(e) => {
                    const raw = (e.target as HTMLSelectElement).value;
                    void setCollectionCap(raw === '' ? null : Number(raw));
                  }}
                >
                  <option value="">跟随全局（{cap > 0 ? fmtNum(cap) : '无上限'}）</option>
                  <option value="100000">10 万</option>
                  <option value="300000">30 万</option>
                  <option value="500000">50 万</option>
                  <option value="1000000">100 万</option>
                  <option value="0">无上限</option>
                </select>
              </div>
            ) : null}

            {task ? (
              <>
                <div class="progress-wrap">
                  <div class={`progress ${taskRunning ? 'indeterminate' : ''}`}>
                    <i style={taskRunning ? '' : 'width:100%'} />
                  </div>
                  <span class="stat">
                    <b>{fmtNum(task.stored)}</b>
                    <span class="u">条</span>
                  </span>
                </div>
                <div style="color:var(--muted);font-size:11.5px;line-height:1.5">
                  {task.message ?? ''}
                  {task.requests ? ` · 本轮 ${fmtNum(task.requests)} 请求` : ''}
                  {task.rateLimitMs ? ` · 节流 ${task.rateLimitMs}ms` : ''}
                  {task.cooldownMs ? ` · 冷却 ${Math.ceil(task.cooldownMs / 1000)}s` : ''}
                </div>
                {task.engine === 'web' &&
                task.totalHint &&
                task.totalHint > 0 &&
                taskEtaA > 300 &&
                (task.status === 'running' || task.status === 'queued' || task.status === 'paused') ? (
                  <div class="note" style="margin:0">
                    引擎 A 共 {fmtNum(task.totalHint)} 条，需逐条补{' '}
                    {fmtNum(Math.min(task.totalHint, settings.detailLimit))} 条详情，预计约 {fmtEta(taskEtaA)}；
                    引擎 B 约 {fmtEta(taskEtaB)}。
                    <div class="row" style="margin-top:6px">
                      <button class="btn sm primary" onClick={() => void switchToB()}>
                        {auth.authorized ? '改用引擎 B 极速抓取' : '先授权引擎 B'}
                      </button>
                    </div>
                  </div>
                ) : null}
                {task.status === 'paused' && task.pauseReason === 'limit_reached' ? (
                  <div class="row" style="gap:6px;flex-wrap:wrap">
                    {nextCap > 0 ? (
                      <button class="btn sm primary" onClick={() => void raiseCapAndResume()}>
                        提高至 {fmtNum(nextCap)} 并继续
                      </button>
                    ) : null}
                    <button class="btn sm" onClick={() => void unlimitedAndResume()}>
                      本 Tag 无上限并继续
                    </button>
                  </div>
                ) : null}
                <div class="row">
                  {task.status === 'running' || task.status === 'queued' ? (
                    <>
                      <button class="btn sm" onClick={() => void control('pause')}>暂停</button>
                      <button class="btn sm danger" onClick={() => void control('cancel')}>取消</button>
                    </>
                  ) : task.status === 'paused' || task.status === 'error' || task.status === 'cancelled' ? (
                    <>
                      <button class="btn sm primary" onClick={() => void control('resume')}>
                        继续
                      </button>
                      <button
                        class="btn sm"
                        onClick={() => activeRef && void startTask(activeRef, engineChoice, 'full')}
                        title="清空连续覆盖带，从最新重新扫一遍（PID 去重）"
                      >
                        完整重扫
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        class="btn sm primary"
                        onClick={() => activeRef && void startTask(activeRef, engineChoice, 'smart')}
                        title="先补最新作品，再从已覆盖的最早日期继续往历史挖（不重扫中间）"
                      >
                        智能同步
                      </button>
                      <button
                        class="btn sm"
                        onClick={() => activeRef && void startTask(activeRef, engineChoice, 'top')}
                        title="只从最新补到上次同步的位置，不深挖历史"
                      >
                        仅追新
                      </button>
                      <button
                        class="btn sm ghost"
                        onClick={() => activeRef && void startTask(activeRef, engineChoice, 'full')}
                        title="清空连续覆盖带，从最新完整重扫（会重扫已入库页，慎用）"
                      >
                        完整重扫
                      </button>
                    </>
                  )}
                </div>
              </>
            ) : (
              <button
                class="btn primary"
                disabled={!activeRef}
                onClick={() => activeRef && void startTask(activeRef, engineChoice, 'smart')}
              >
                {activeRef ? '开始同步' : '先选择或新建集合'}
              </button>
            )}

            {!auth.authorized && engineChoice === 'app' ? (
              <div style="color:var(--warn);font-size:11.5px">引擎 B 需要先在右上角完成授权。</div>
            ) : null}
          </section>

          {/* filters */}
          <section class="section">
            <div class="section-title">
              <span>排序</span>
            </div>
            <select
              class="select"
              value={filter.sortMode}
              onChange={(e) => setFilter((f) => ({ ...f, sortMode: (e.target as HTMLSelectElement).value as GalleryFilter['sortMode'] }))}
            >
              <option value="bookmarks">收藏数（绝对人气）</option>
              <option value="views">浏览量</option>
              <option value="date">投稿时间</option>
              <option value="bayesian_rate">贝叶斯收藏转化率</option>
              <option value="hot_decay">时间衰减近期爆发</option>
            </select>
            <div class="field">
              <span>单画师折叠</span>
              <select
                class="select grow"
                value={String(filter.maxPerArtist)}
                onChange={(e) => setFilter((f) => ({ ...f, maxPerArtist: Number((e.target as HTMLSelectElement).value) }))}
              >
                <option value="0">不折叠</option>
                <option value="1">每人 Top 1</option>
                <option value="2">每人 Top 2</option>
                <option value="3">每人 Top 3</option>
              </select>
            </div>
          </section>

          <section class="section">
            <div class="section-title">
              <span>筛选</span>
            </div>
            <label class="field">
              <span>隐藏官方 AI</span>
              <span
                class={`switch ${filter.hideAI ? 'on' : ''}`}
                onClick={() => setFilter((f) => ({ ...f, hideAI: !f.hideAI }))}
              />
            </label>
            <label class="field">
              <span>隐藏疑似 AI</span>
              <span
                class={`switch ${filter.hideSuspectedAI ? 'on' : ''}`}
                onClick={() => setFilter((f) => ({ ...f, hideSuspectedAI: !f.hideSuspectedAI }))}
              />
            </label>
            <label class="field">
              <span>隐藏已收藏</span>
              <span
                class={`switch ${filter.hideBookmarked ? 'on' : ''}`}
                onClick={() => setFilter((f) => ({ ...f, hideBookmarked: !f.hideBookmarked }))}
              />
            </label>
            <label class="field">
              <span>仅单图</span>
              <span
                class={`switch ${filter.singlePageOnly ? 'on' : ''}`}
                onClick={() => setFilter((f) => ({ ...f, singlePageOnly: !f.singlePageOnly }))}
              />
            </label>

            <div class="field">
              <span>R18</span>
              <select
                class="select grow"
                value={filter.r18Mode}
                onChange={(e) => setFilter((f) => ({ ...f, r18Mode: (e.target as HTMLSelectElement).value as GalleryFilter['r18Mode'] }))}
              >
                <option value="all">全部</option>
                <option value="safe">仅全年龄</option>
                <option value="r18">仅 R18</option>
              </select>
            </div>
            <div class="field">
              <span>方向</span>
              <select
                class="select grow"
                value={filter.orientation}
                onChange={(e) =>
                  setFilter((f) => ({ ...f, orientation: (e.target as HTMLSelectElement).value as GalleryFilter['orientation'] }))
                }
              >
                <option value="all">不限</option>
                <option value="landscape">横图</option>
                <option value="portrait">竖图</option>
                <option value="square">方图</option>
              </select>
            </div>
            <div class="field">
              <span>最低收藏</span>
              <input
                class="input grow"
                type="number"
                min={0}
                value={filter.minBookmarks}
                onInput={(e) => setFilter((f) => ({ ...f, minBookmarks: Number((e.target as HTMLInputElement).value) || 0 }))}
              />
            </div>
            <div class="row">
              <label class="field" style="flex:1">
                <span>宽≥</span>
                <input
                  class="input"
                  type="number"
                  min={0}
                  value={filter.minWidth}
                  onInput={(e) => setFilter((f) => ({ ...f, minWidth: Number((e.target as HTMLInputElement).value) || 0 }))}
                />
              </label>
              <label class="field" style="flex:1">
                <span>高≥</span>
                <input
                  class="input"
                  type="number"
                  min={0}
                  value={filter.minHeight}
                  onInput={(e) => setFilter((f) => ({ ...f, minHeight: Number((e.target as HTMLInputElement).value) || 0 }))}
                />
              </label>
            </div>
            <div class="row">
              <label class="field" style="flex:1">
                <span>起</span>
                <input
                  class="input"
                  type="date"
                  value={filter.dateStart ? new Date(filter.dateStart * 1000).toISOString().slice(0, 10) : ''}
                  onInput={(e) => {
                    const v = (e.target as HTMLInputElement).value;
                    setFilter((f) => ({ ...f, dateStart: v ? Math.floor(new Date(v).getTime() / 1000) : 0 }));
                  }}
                />
              </label>
              <label class="field" style="flex:1">
                <span>止</span>
                <input
                  class="input"
                  type="date"
                  value={filter.dateEnd ? new Date(filter.dateEnd * 1000).toISOString().slice(0, 10) : ''}
                  onInput={(e) => {
                    const v = (e.target as HTMLInputElement).value;
                    setFilter((f) => ({ ...f, dateEnd: v ? Math.floor(new Date(v).getTime() / 1000) + 86399 : 0 }));
                  }}
                />
              </label>
            </div>
            <div class="seg">
              <button
                class={filter.tagMatchMode !== 'exact' ? 'on' : ''}
                onClick={() => setFilter((f) => ({ ...f, tagMatchMode: 'contains' }))}
                title="子串匹配：输入“足”会命中裸足/足裏/素足等所有包含“足”的标签"
              >
                包含匹配
              </button>
              <button
                class={filter.tagMatchMode === 'exact' ? 'on' : ''}
                onClick={() => setFilter((f) => ({ ...f, tagMatchMode: 'exact' }))}
                title="只匹配同名标签"
              >
                精确匹配
              </button>
            </div>
            <input
              class="input"
              placeholder={filter.tagMatchMode === 'exact' ? '包含标签（精确同名，空格分隔为 AND）' : '包含标签（子串匹配，空格分隔为 AND）'}
              value={tagInclude}
              onInput={(e) => setTagInclude((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => e.key === 'Enter' && void applyTagFilter()}
            />
            <input
              class="input"
              placeholder="排除标签（NOT）"
              value={tagExclude}
              onInput={(e) => setTagExclude((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => e.key === 'Enter' && void applyTagFilter()}
            />
            <button class="btn sm" onClick={() => void applyTagFilter()}>
              应用标签筛选
            </button>
            {tagSummary ? <div style="color:var(--muted);font-size:11.5px">{tagSummary}</div> : null}
          </section>

          <section class="section">
            <div class="section-title">
              <span>运行状态</span>
            </div>
            <div class="field"><span>命中</span><b>{fmtNum(result?.totalMatched ?? 0)}</b></div>
            <div class="field"><span>查询耗时</span><b>{queryMs === null ? '—' : `${queryMs.toFixed(2)} ms`}</b></div>
            <div class="field"><span>标签字典</span><b>{fmtNum(stats?.tagCount ?? 0)}</b></div>
            <div class="field">
              <span>热索引</span>
              <b>{stats ? `${(stats.hotBytes / 1024 / 1024).toFixed(1)} MB` : '—'}</b>
            </div>
            <div class="field">
              <span>已拉黑画师</span>
              <b>
                {fmtNum(muteRules.users.length)}
                {!muteRules.enabled && muteRules.users.length > 0 ? '（已暂停）' : ''}
              </b>
            </div>
            <div class="row" style="margin-top:2px">
              <button class="btn sm ghost" onClick={() => activeKey && void loadCollection(activeKey)} disabled={!activeKey || busy}>
                刷新数据
              </button>
            </div>
          </section>
        </aside>

        <main class="main">
          {isBookmarkView ? (
            <>
              <div class="bookmark-bar">
                <div class="bookmark-title">
                  <b>⭐ 我的收藏夹</b>
                  <span class="bookmark-meta">
                    {fmtNum(bookmarkTotal)} 条（公开 {fmtNum(bookmarkPublic)} / 私密 {fmtNum(bookmarkPrivate)}）
                    {bookmarkRemoved > 0 ? ` · 已取消收藏 ${fmtNum(bookmarkRemoved)}` : ''}
                    {bookmarkMirror?.lastTopSyncedAt
                      ? ` · 上次同步 ${fmtRelative(bookmarkMirror.lastTopSyncedAt * 1000)}`
                      : ' · 尚未同步'}
                  </span>
                </div>
                <div class="seg mute-tabs" role="group" aria-label="收藏可见性">
                  <button class={bookmarkVis === 'all' ? 'on' : ''} onClick={() => changeBookmarkVis('all')}>全部</button>
                  <button class={bookmarkVis === 'public' ? 'on' : ''} onClick={() => changeBookmarkVis('public')}>公开</button>
                  {bookmarkMirror?.includePrivate !== false ? (
                    <button class={bookmarkVis === 'private' ? 'on' : ''} onClick={() => changeBookmarkVis('private')}>私密</button>
                  ) : null}
                </div>
                <div class="field bookmark-toggle" style="flex:0 0 auto">
                  <span>包含私密</span>
                  <span
                    class={`switch ${bookmarkMirror?.includePrivate !== false ? 'on' : ''}`}
                    onClick={() => void toggleIncludePrivate()}
                    title="关闭后下次同步不再拉取私密收藏；已入库私密作品仍保留"
                  />
                </div>
                <div class="top-spacer" />
                {taskRunning ? (
                  <>
                    <button class="btn sm" onClick={() => void control('pause')}>暂停</button>
                    <button class="btn sm danger" onClick={() => void control('cancel')}>取消</button>
                  </>
                ) : task && (task.status === 'paused' || task.status === 'error' || task.status === 'cancelled') ? (
                  <button class="btn sm" onClick={() => void control('resume')}>继续</button>
                ) : null}
                {auth.authorized ? (
                  <>
                    <button class="btn sm primary" onClick={() => void syncBookmarks('smart')} disabled={taskRunning}>同步收藏夹</button>
                    <button class="btn sm" onClick={() => void syncBookmarks('top')} disabled={taskRunning}>仅追新</button>
                    <button class="btn sm" onClick={() => void syncBookmarks('full')} disabled={taskRunning}>完整对账</button>
                  </>
                ) : (
                  <button class="btn sm primary" onClick={() => setShowAuth(true)}>去授权引擎 B</button>
                )}
              </div>
              {bookmarkMirror ? (
                <div class="bookmark-groups">
                  <div class="seg mute-tabs" role="group" aria-label="收藏分组">
                    <button class={bookmarkGroupMode === 'all' ? 'on' : ''} onClick={() => changeBookmarkGroup('all', null)}>全部收藏</button>
                    <button class={bookmarkGroupMode === 'ungrouped' ? 'on' : ''} onClick={() => changeBookmarkGroup('ungrouped', null)}>未分组</button>
                    {bookmarkGroups.map((g) => (
                      <button
                        key={g.id}
                        class={bookmarkGroupMode === 'group' && bookmarkGroupId === g.id ? 'on' : ''}
                        onClick={() => changeBookmarkGroup('group', g.id)}
                        title={`${g.name}：${g.pids.length} 件`}
                      >
                        {g.name} ({g.pids.length})
                      </button>
                    ))}
                  </div>
                  <div class="top-spacer" />
                  <button class="btn sm ghost" onClick={() => setShowGroups(true)}>＋ 新建分组</button>
                  <button class="btn sm ghost" onClick={() => setShowGroups(true)}>管理分组</button>
                  <button
                    class={`btn sm ${batchMode ? 'primary' : 'ghost'}`}
                    onClick={() => {
                      setBatchMode((v) => !v);
                      setBatchSelected(new Set());
                    }}
                    title="开启后点击卡片勾选多张，批量加入分组"
                  >
                    批量分组
                  </button>
                </div>
              ) : null}
              {batchMode ? (
                <div class="batchbar">
                  <span>
                    批量分组：已选 <b>{batchSelected.size}</b> 件
                  </span>
                  <select
                    class="select"
                    style="width:auto;min-width:150px"
                    value=""
                    onChange={(e) => {
                      const gid = (e.target as HTMLSelectElement).value;
                      (e.target as HTMLSelectElement).value = '';
                      if (gid) void batchAssign(gid);
                    }}
                  >
                    <option value="">加入分组…</option>
                    {bookmarkGroups.map((g) => (
                      <option value={g.id}>{g.name}</option>
                    ))}
                  </select>
                  {bookmarkGroupMode === 'group' && bookmarkGroupId ? (
                    <button class="btn sm" onClick={() => void batchRemoveCurrent()}>移出当前分组</button>
                  ) : null}
                  <button
                    class="btn sm ghost"
                    onClick={() => {
                      setBatchMode(false);
                      setBatchSelected(new Set());
                    }}
                  >
                    退出批量
                  </button>
                </div>
              ) : null}
              {isBookmarkView && filter.hideBookmarked ? (
                <div class="note" style="margin:8px 16px 0">
                  收藏夹内自动忽略「隐藏已收藏」开关，避免套用逛新图预设时清空画面。
                </div>
              ) : null}
            </>
          ) : null}
          {isFollowView ? (
            <>
              <div class="bookmark-bar">
                <div class="bookmark-title">
                  <b>👥 关注新作</b>
                  <span class="bookmark-meta">
                    已归档 {fmtNum(activeMeta?.count ?? stats?.count ?? 0)} 条 · 关注 {fmtNum(followActiveArtists.length)} 位（公开{' '}
                    {fmtNum(followPublicCount)} / 私密 {fmtNum(followPrivateCount)}）
                    {followUnfollowedCount > 0 ? ` · 已取关 ${fmtNum(followUnfollowedCount)} 位` : ''}
                    {followLastSynced ? ` · 上次同步 ${fmtRelative(followLastSynced * 1000)}` : ' · 尚未同步'}
                  </span>
                </div>
                <div class="seg mute-tabs" role="group" aria-label="关注可见性">
                  <button class={followVis === 'all' ? 'on' : ''} onClick={() => changeFollowVis('all')}>全部</button>
                  <button class={followVis === 'public' ? 'on' : ''} onClick={() => changeFollowVis('public')}>公开关注</button>
                  <button class={followVis === 'private' ? 'on' : ''} onClick={() => changeFollowVis('private')}>私密关注</button>
                </div>
                <div class="field bookmark-toggle" style="flex:0 0 auto">
                  <span>包含私密关注</span>
                  <span
                    class={`switch ${followingMirror?.includePrivate !== false ? 'on' : ''}`}
                    onClick={() => void toggleIncludePrivateFollow()}
                    title="关闭后下次同步关注列表与新作时不再请求私密部分；已归档作品保留"
                  />
                </div>
                <div class="field bookmark-toggle" style="flex:0 0 auto">
                  <span>显示已取关</span>
                  <span
                    class={`switch ${showUnfollowed ? 'on' : ''}`}
                    onClick={() => toggleShowUnfollowed()}
                    title="默认只看仍在关注画师的作品；取关画师的历史作品仍保留在本地"
                  />
                </div>
                <div class="top-spacer" />
                {taskRunning ? (
                  <>
                    <button class="btn sm" onClick={() => void control('pause')}>暂停</button>
                    <button class="btn sm danger" onClick={() => void control('cancel')}>取消</button>
                  </>
                ) : task && (task.status === 'paused' || task.status === 'error' || task.status === 'cancelled') ? (
                  <button class="btn sm" onClick={() => void control('resume')}>继续</button>
                ) : null}
                {auth.authorized ? (
                  <>
                    <button class="btn sm primary" onClick={() => void syncFollowFeed('smart')} disabled={taskRunning}>同步新作</button>
                    <button class="btn sm" onClick={() => void syncFollowFeed('full')} disabled={taskRunning}>完整刷新</button>
                  </>
                ) : (
                  <button class="btn sm primary" onClick={() => setShowAuth(true)}>去授权引擎 B</button>
                )}
                <button
                  class="btn sm"
                  onClick={() => {
                    setFollowManageTab('artists');
                    setShowFollowManage(true);
                  }}
                >
                  管理画师与分组
                </button>
              </div>
              {followingMirror ? (
                <div class="bookmark-groups">
                  <div class="seg mute-tabs" role="group" aria-label="画师分组">
                    <button class={artistGroupMode === 'all' ? 'on' : ''} onClick={() => changeArtistGroup('all', null)}>全部画师</button>
                    <button class={artistGroupMode === 'ungrouped' ? 'on' : ''} onClick={() => changeArtistGroup('ungrouped', null)}>未分组</button>
                    {artistGroups.map((g) => (
                      <button
                        key={g.id}
                        class={artistGroupMode === 'group' && artistGroupId === g.id ? 'on' : ''}
                        onClick={() => changeArtistGroup('group', g.id)}
                        title={`${g.name}：${g.userIds.length} 位画师`}
                      >
                        {g.name} ({g.userIds.length})
                      </button>
                    ))}
                  </div>
                  <div class="top-spacer" />
                  <button
                    class="btn sm ghost"
                    onClick={() => {
                      setFollowManageTab('groups');
                      setShowFollowManage(true);
                    }}
                  >
                    ＋ 新建分组
                  </button>
                  <button
                    class="btn sm ghost"
                    onClick={() => {
                      setFollowManageTab('artists');
                      setShowFollowManage(true);
                    }}
                  >
                    管理画师
                  </button>
                </div>
              ) : null}
            </>
          ) : null}
          <div class="statsbar">
            <span class="stat accent">
              <b>{fmtNum(result?.ids.length ?? 0)}</b>
              <span class="u">件命中</span>
            </span>
            <span class="stat">
              <b>{fmtNum(result?.totalMatched ?? 0)}</b>
              <span class="u">折叠前</span>
            </span>
            {result?.collapsed?.length ? (
              <span class="stat">
                <b>{fmtNum(result.collapsed.length)}</b>
                <span class="u">位画师被折叠</span>
              </span>
            ) : null}
            {busy ? <span class="stat">载入中…</span> : null}
            <button
              class="btn sm"
              onClick={() => setShowPresets(true)}
              title="保存 / 应用常用筛选预设"
            >
              ⭐ 预设{filterPresets.length > 0 ? `（${filterPresets.length}）` : ''}
            </button>
            <div class="top-spacer" />
            <span class="stat" style="color:var(--dim)">
              <span class="kbd">←</span><span class="kbd">→</span> 浏览 · <span class="kbd">Enter</span> 详情 ·{' '}
              <span class="kbd">Esc</span> 关闭
            </span>
          </div>

          {unenrichedTotal > 0 ? (
            <div
              class="note"
              style="margin:8px 16px 0;display:flex;align-items:center;gap:10px;flex-wrap:wrap"
            >
              <span>
                当前有 {fmtNum(unenrichedTotal)} 条作品尚未补全收藏数，按人气排序时已排在末尾（不是 0 收藏）。
              </span>
              <button class="btn sm" onClick={() => void switchToB()}>
                {auth.authorized ? '用引擎 B 极速补全' : '先授权引擎 B 补全'}
              </button>
            </div>
          ) : null}

          <div class="grid" ref={gridRef} onClick={() => setSelectedIndex(null)}>
            {booting ? (
              <div class="empty">
                <div class="box">
                  <div class="big">⚡</div>
                  <h2>正在装载本地索引…</h2>
                </div>
              </div>
            ) : !result || result.ids.length === 0 ? (
              <div class="empty">
                <div class="box">
                  <div class="big">🗂️</div>
                  <h2>{activeKey ? '这个集合还没有作品' : '从 Pixiv 标签页或左上角开始'}</h2>
                  <p>
                    {activeKey
                      ? '任务可能刚刚启动：留在此页，进度会自动刷新。也可以先点右上角「新建建库」。'
                      : '在 Pixiv 的 Tag / 画师主页点「⚡ HyperRank 排序」，或在这里新建一个建库任务。'}
                  </p>
                </div>
              </div>
            ) : (
              <GridBody
                result={result}
                cache={coldCache.current}
                version={cacheVersion}
                selectedIndex={selectedIndex}
                foldMap={foldMap}
                containerRef={gridRef}
                onVisible={(start, end) => void ensureRows(start, end)}
                onOpen={(index) => {
                  if (isBookmarkView && batchMode && result) {
                    const pid = result.ids[index];
                    if (pid) toggleBatchPid(pid);
                    return;
                  }
                  setSelectedIndex(index);
                  void ensureRows(index, index + 1);
                }}
                paused={showHistory}
                onExternalOpen={(pid) =>
                  recordView({ pid, sourceCollectionKey: activeKeyRef.current ?? undefined })
                }
              />
            )}
          </div>
        </main>
      </div>

      {showBackup ? (
        <div class="mask" onClick={(e) => e.target === e.currentTarget && setShowBackup(false)}>
          <div class="modal" style="width:min(620px,94vw)">
            <h3>💾 备份与迁移</h3>
            <p>
              只导出个人配置、集合清单、本地分组与观看记录；<b>绝不含 OAuth 凭证、Cookie、密码和作品缓存</b>。导入全程不发起任何网络请求，也不会删除本地已有的作品快照。
            </p>
            <div class="section-title"><span>导出备份</span></div>
            <div class="backup-checks">
              <label class="row">
                <input
                  type="checkbox"
                  checked={backupExportSel.base}
                  onChange={(e) => setBackupExportSel((v) => ({ ...v, base: (e.target as HTMLInputElement).checked }))}
                />
                基础配置（设置 / 搜索历史 / 筛选预设 / 全局屏蔽）
              </label>
              <label class="row">
                <input
                  type="checkbox"
                  checked={backupExportSel.collections}
                  onChange={(e) => setBackupExportSel((v) => ({ ...v, collections: (e.target as HTMLInputElement).checked }))}
                />
                集合清单（Tag / 画师目录，不含作品数据）
              </label>
              <label class="row">
                <input
                  type="checkbox"
                  checked={backupExportSel.groups}
                  onChange={(e) => setBackupExportSel((v) => ({ ...v, groups: (e.target as HTMLInputElement).checked }))}
                />
                收藏与关注分组（本地收藏分组 / 画师分组及偏好）
              </label>
              <label class="row">
                <input
                  type="checkbox"
                  checked={backupExportSel.viewHistory}
                  onChange={(e) => setBackupExportSel((v) => ({ ...v, viewHistory: (e.target as HTMLInputElement).checked }))}
                />
                浏览历史（近 1 年记录）
              </label>
            </div>
            <div class="row">
              <button class="btn primary" onClick={() => void exportBackupNow()} disabled={backupBusy}>
                导出 JSON 备份
              </button>
              <span class="bookmark-meta">文件名含日期时间；建议定期保存到安全位置。</span>
            </div>
            <div class="section-title"><span>导入备份</span></div>
            <div class="row" style="flex-wrap:wrap">
              <label class="btn sm" style="cursor:pointer">
                选择备份文件 (.json)
                <input
                  type="file"
                  accept="application/json,.json"
                  style="display:none"
                  onChange={(e) => void onBackupFile(e)}
                />
              </label>
              {backupPreview ? (
                <select
                  class="select"
                  style="width:auto"
                  value={backupPreview.mode}
                  onChange={(e) =>
                    setBackupPreview({
                      ...backupPreview,
                      mode: (e.target as HTMLSelectElement).value as 'merge' | 'overwrite',
                    })
                  }
                >
                  <option value="merge">智能合并（推荐，不丢失本地数据）</option>
                  <option value="overwrite">覆盖所选分类</option>
                </select>
              ) : null}
            </div>
            {backupError ? <div class="note" style="color:var(--warn)">{backupError}</div> : null}
            {backupMessage ? <div class="note" style="color:var(--ok)">{backupMessage}</div> : null}
            {backupPreview ? (
              <div class="backup-preview">
                <div class="note">
                  来源：v{backupPreview.backup.appVersion} · 导出于 {fmtRelative(backupPreview.backup.exportedAt)} · 账号{' '}
                  {backupPreview.backup.accounts.length
                    ? backupPreview.backup.accounts.map((a) => `#${a.userId}${a.userName ? `（${a.userName}）` : ''}`).join('、')
                    : '—'}
                  <div style="margin-top:4px">包含：{summarizeBackup(backupPreview.backup).join(' · ') || '（空）'}</div>
                  {backupPreview.warnings.length ? (
                    <div style="margin-top:4px;color:var(--warn)">警告：{backupPreview.warnings.join('；')}</div>
                  ) : null}
                </div>
                <div class="backup-checks">
                  {ALL_BACKUP_SECTIONS.map((sec) => (
                    <label class="row" key={sec}>
                      <input
                        type="checkbox"
                        checked={backupPreview.sections[sec]}
                        onChange={(e) =>
                          setBackupPreview({
                            ...backupPreview,
                            sections: { ...backupPreview.sections, [sec]: (e.target as HTMLInputElement).checked },
                          })
                        }
                      />
                      {BACKUP_SECTION_LABELS[sec]}
                      {backupPreview.backup.data[sec] === undefined ? '（备份中无）' : ''}
                    </label>
                  ))}
                </div>
                {backupRemapSource != null ? (
                  <label class="row">
                    <input
                      type="checkbox"
                      checked={backupPreview.remap}
                      onChange={(e) => setBackupPreview({ ...backupPreview, remap: (e.target as HTMLInputElement).checked })}
                    />
                    将备份中原账号 #{backupRemapSource} 的分组映射到当前账号 #{auth.userId}
                  </label>
                ) : null}
                <div class="note">
                  智能合并：搜索历史/筛选预设/分组按 key、id、name 去重；已有本地集合保留快照与计数，集合清单只补缺失骨架。
                  覆盖所选分类只替换所选配置与分组，不清空收藏夹/关注镜像的同步状态。导入后保持当前页面，仅即时刷新 Worker。
                </div>
                <div class="row">
                  <button class="btn primary" onClick={() => void confirmBackupImport()} disabled={backupBusy}>
                    确认导入
                  </button>
                  <button class="btn ghost" onClick={() => setBackupPreview(null)} disabled={backupBusy}>
                    取消
                  </button>
                </div>
              </div>
            ) : null}
            <div class="row">
              <button class="btn ghost" onClick={() => setShowBackup(false)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {showMute ? (
        <div class="mask" onClick={(e) => e.target === e.currentTarget && setShowMute(false)}>
          <div class="modal" style="width:min(640px,94vw)">
            <div class="row" style="align-items:center;gap:8px">
              <h3 style="margin:0">🚫 全局屏蔽</h3>
              <div class="top-spacer" />
              <label class="mute-toggle">
                <input
                  type="checkbox"
                  checked={muteRules.enabled}
                  onChange={(e) =>
                    void applyMuteRules({ ...muteRulesRef.current, enabled: (e.target as HTMLInputElement).checked })
                  }
                />
                启用全局屏蔽
              </label>
              <button class="btn sm ghost" onClick={() => setShowMute(false)}>
                关闭
              </button>
            </div>
            <div class="note">
              跨所有本地集合即时生效，不删除已入库数据，也不影响 Pixiv 官网。标题关键词屏蔽需要额外索引，本轮暂未支持。
            </div>
            <div class="seg mute-tabs" role="tablist">
              <button class={muteTab === 'tags' ? 'on' : ''} onClick={() => setMuteTab('tags')}>
                屏蔽标签 ({muteRules.tags.length})
              </button>
              <button class={muteTab === 'users' ? 'on' : ''} onClick={() => setMuteTab('users')}>
                拉黑画师 ({muteRules.users.length})
              </button>
            </div>
            {muteTab === 'tags' ? (
              <>
                <div class="row">
                  <input
                    class="input"
                    style="flex:1 1 200px"
                    placeholder="标签名或官方别名，例如：足、黑丝"
                    value={muteTagInput}
                    onInput={(e) => setMuteTagInput((e.target as HTMLInputElement).value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void addMuteTag();
                    }}
                  />
                  <select
                    class="select"
                    style="flex:0 0 auto"
                    value={muteTagMode}
                    onChange={(e) => setMuteTagMode((e.target as HTMLSelectElement).value as MuteTagMatchMode)}
                  >
                    <option value="exact">精确（含别名）</option>
                    <option value="contains">包含（慎用短词）</option>
                  </select>
                  <button class="btn primary" onClick={() => void addMuteTag()}>
                    添加
                  </button>
                </div>
                <div class="note">
                  精确模式自动匹配官方译名/别名；包含模式会匹配所有含该词的子标签（例如“足”命中裸足、3本足）。
                </div>
                <div class="mute-list">
                  {muteRules.tags.length === 0 ? (
                    <div class="mute-empty">还没有屏蔽标签</div>
                  ) : (
                    muteRules.tags.map((r, i) => (
                      <div class="mute-item" key={`${r.mode}-${r.pattern}-${i}`}>
                        <span class="mute-pattern">{r.pattern}</span>
                        <span class="badge">{r.mode === 'exact' ? '精确' : '包含'}</span>
                        <button
                          class="btn sm ghost"
                          onClick={() => void applyMuteRules(removeMuteTagRule(muteRulesRef.current, i))}
                        >
                          移除
                        </button>
                      </div>
                    ))
                  )}
                </div>
                {muteRules.tags.length > 0 ? (
                  <div class="row">
                    <button
                      class="btn sm danger"
                      onClick={() => {
                        if (window.confirm('清空全部标签屏蔽？')) {
                          void applyMuteRules({ ...muteRulesRef.current, tags: [] });
                        }
                      }}
                    >
                      清空标签屏蔽
                    </button>
                  </div>
                ) : null}
              </>
            ) : (
              <>
                <div class="row">
                  <input
                    class="input"
                    style="flex:1 1 200px"
                    placeholder="画师 ID（数字）"
                    value={muteUserInput}
                    onInput={(e) => setMuteUserInput((e.target as HTMLInputElement).value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void addMuteUser();
                    }}
                  />
                  <button class="btn primary" onClick={() => void addMuteUser()}>
                    添加
                  </button>
                </div>
                <div class="note">在画廊卡片/详情点“拉黑画师”也会自动加到这里；这里可以取消拉黑。</div>
                <div class="mute-list">
                  {muteRules.users.length === 0 ? (
                    <div class="mute-empty">还没有拉黑画师</div>
                  ) : (
                    muteRules.users.map((u) => (
                      <div class="mute-item" key={u.userId}>
                        <a
                          class="mute-pattern"
                          href={`https://www.pixiv.net/users/${u.userId}`}
                          target="_blank"
                          rel="noopener"
                        >
                          {u.userName || `画师 #${u.userId}`}
                        </a>
                        <span class="mute-id">ID: {u.userId}</span>
                        <button
                          class="btn sm ghost"
                          onClick={() => void applyMuteRules(removeMuteUserRule(muteRulesRef.current, u.userId))}
                        >
                          取消拉黑
                        </button>
                      </div>
                    ))
                  )}
                </div>
                {muteRules.users.length > 0 ? (
                  <div class="row">
                    <button
                      class="btn sm danger"
                      onClick={() => {
                        if (window.confirm('清空全部拉黑画师？')) {
                          void applyMuteRules({ ...muteRulesRef.current, users: [] });
                        }
                      }}
                    >
                      清空拉黑画师
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </div>
        </div>
      ) : null}

      {showHistory ? (
        <HistoryPanel
          key={historyRefreshKey}
          onClose={() => setShowHistory(false)}
          onBookmark={toggleBookmark}
          onBlock={blockArtist}
        />
      ) : null}

      {selectedRow ? (
        <DetailModal
          row={selectedRow}
          folded={foldMap.get(selectedRow.userId) ?? 0}
          onClose={() => setSelectedIndex(null)}
          onBookmark={() => void toggleBookmark(selectedRow)}
          onBlock={() => void blockArtist(selectedRow)}
          onGroup={isBookmarkView && bookmarkMirror ? () => setGroupPickerPid(selectedRow.id) : undefined}
          onArtistGroup={isFollowView && followingMirror ? () => setArtistPickerUid(selectedRow.userId) : undefined}
          unenriched={selectedRow ? !!result?.unenrichedIds?.includes(selectedRow.id) : false}
        />
      ) : null}

      {showAuth ? (
        <div class="mask" onClick={(e) => e.target === e.currentTarget && setShowAuth(false)}>
          <div class="modal">
            <h3>引擎 B · App API 授权</h3>
            <p>
              引擎 A 只复用浏览器 Cookie，能力受限；引擎 B 直连 Pixiv App API，能拿到精确收藏数/浏览量并突破 5000 条上限。
            </p>
            <div class="note">
              <b>方式一：一键登录</b>
              <br />
              点击后会打开 Pixiv 官方登录页。登录成功后若浏览器跳到 <code>pixiv://account/login?code=…</code> 而无法打开，请把地址栏里那一整段 URL 粘贴到下面第二个输入框。
            </div>
            <div class="row">
              <button
                class="btn primary"
                onClick={async () => {
                  setOauthMsg('正在打开登录页…');
                  const res = await send<{ url: string }>({ type: 'hr:start-oauth' });
                  setOauthMsg(res.ok ? '已打开登录页，请完成登录' : res.error ?? '打开失败');
                }}
              >
                打开 Pixiv 登录
              </button>
              {auth.authorized ? (
                <button
                  class="btn ghost"
                  onClick={async () => {
                    await send({ type: 'hr:logout' });
                    setOauthMsg('已退出授权');
                  }}
                >
                  退出授权
                </button>
              ) : null}
            </div>
            <input
              class="input"
              placeholder="粘贴回调 URL（pixiv://account/login?code=…）"
              value={callbackUrl}
              onInput={(e) => setCallbackUrl((e.target as HTMLInputElement).value)}
            />
            <button
              class="btn sm"
              onClick={async () => {
                const res = await send({ type: 'hr:submit-callback', url: callbackUrl.trim() });
                setOauthMsg(res.ok ? '已提交，正在换票…' : res.error ?? '提交失败');
              }}
            >
              提交回调 URL
            </button>
            <div class="note">
              <b>方式二：手动粘贴 refresh_token（最稳）</b>
              <br />
              如果你已经用其他工具拿到 refresh_token，直接粘贴到这里；扩展会先刷新一次验证有效性，再加密保存。
            </div>
            <input
              class="input"
              placeholder="refresh_token"
              value={refreshToken}
              onInput={(e) => setRefreshToken((e.target as HTMLInputElement).value)}
            />
            <div class="row">
              <button
                class="btn primary"
                onClick={async () => {
                  const res = await send({ type: 'hr:save-refresh-token', token: refreshToken.trim() });
                  setOauthMsg(res.ok ? '授权成功' : res.error ?? '保存失败');
                }}
              >
                保存 refresh_token
              </button>
              <button class="btn ghost" onClick={() => setShowAuth(false)}>关闭</button>
            </div>
            <div style="color:var(--muted);font-size:12px;min-height:18px">{oauthMsg}</div>
            <div style="color:var(--dim);font-size:11.5px">
              当前状态：{auth.authorized ? `已授权（…${auth.tokenHint}，${auth.source === 'manual' ? '手动' : 'OAuth'}）` : '未授权'}
            </div>
          </div>
        </div>
      ) : null}

      {showFollowManage ? (
        <div class="mask" onClick={(e) => e.target === e.currentTarget && setShowFollowManage(false)}>
          <div class="modal" style="width:min(640px,94vw)">
            <h3>关注画师与分组</h3>
            <div class="seg mute-tabs" role="group" aria-label="关注管理标签页">
              <button class={followManageTab === 'artists' ? 'on' : ''} onClick={() => setFollowManageTab('artists')}>
                已关注画师（{followArtists.length}）
              </button>
              <button class={followManageTab === 'groups' ? 'on' : ''} onClick={() => setFollowManageTab('groups')}>
                画师分组（{artistGroups.length}）
              </button>
            </div>
            {followManageTab === 'artists' ? (
              <>
                <div class="row">
                  <input
                    class="input grow"
                    placeholder="搜索画师名 / account / ID"
                    value={followSearch}
                    onInput={(e) => setFollowSearch((e.target as HTMLInputElement).value)}
                  />
                  <select
                    class="select"
                    style="width:auto"
                    value={followFilter}
                    onChange={(e) =>
                      setFollowFilter((e.target as HTMLSelectElement).value as typeof followFilter)
                    }
                  >
                    <option value="all">全部</option>
                    <option value="public">公开关注</option>
                    <option value="private">私密关注</option>
                    <option value="ungrouped">未分组</option>
                    <option value="unfollowed">已取关</option>
                  </select>
                </div>
                <div class="row" style="flex-wrap:wrap">
                  <button class="btn sm" onClick={() => void syncFollowFeed('top')} disabled={taskRunning}>
                    仅同步关注列表
                  </button>
                  <span class="bookmark-meta">
                    列表同步只更新关注关系（约 30 位/页）；取关画师仅软标记，分组归属保留，重新关注会自动恢复。
                  </span>
                </div>
                <div class="mute-list">
                  {followArtistsFiltered.length === 0 ? (
                    <div class="mute-empty">没有匹配的画师</div>
                  ) : (
                    followArtistsFiltered.map((a) => {
                      const groups = artistGroups.filter((g) => g.userIds.includes(a.userId));
                      const muted = muteRules.users.some((u) => u.userId === a.userId);
                      return (
                        <div class="mute-item" key={a.userId}>
                          {a.avatarUrl ? (
                            <img
                              src={a.avatarUrl}
                              alt=""
                              style="width:28px;height:28px;border-radius:50%;object-fit:cover;flex:0 0 auto"
                              loading="lazy"
                            />
                          ) : null}
                          <div class="preset-main">
                            <div class="history-q" title={a.account ?? ''}>
                              {a.userName || `画师 ${a.userId}`}{' '}
                              <span class="mute-id">ID {a.userId}</span>
                            </div>
                            <div class="preset-meta">
                              <span class="badge">{a.restrict === 'private' ? '私密关注' : '公开关注'}</span>{' '}
                              {a.unfollowedAt ? <span class="badge">已取关</span> : null}{' '}
                              {muted ? <span class="badge">已全局拉黑</span> : null}{' '}
                              {groups.map((g) => (
                                <span class="badge" key={g.id}>
                                  {g.name}
                                </span>
                              ))}
                            </div>
                          </div>
                          <div class="preset-actions">
                            <button class="btn sm" onClick={() => setArtistPickerUid(a.userId)}>
                              分组
                            </button>
                            <button class="btn sm ghost" onClick={() => openArtistCollection(a.userId, a.userName)}>
                              全作建库
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </>
            ) : (
              <>
                <div class="row">
                  <input
                    class="input grow"
                    placeholder="新画师分组名称，例如：背景大神"
                    value={newArtistGroupName}
                    onInput={(e) => setNewArtistGroupName((e.target as HTMLInputElement).value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void addArtistGroup();
                    }}
                  />
                  <button class="btn primary" onClick={() => void addArtistGroup()}>创建分组</button>
                </div>
                <div class="preset-list">
                  {artistGroups.length === 0 ? (
                    <div class="mute-empty">还没有画师分组，先创建一个吧。</div>
                  ) : (
                    artistGroups.map((g) => (
                      <div class="preset-item" key={g.id}>
                        <div class="preset-main">
                          <b>{g.name}</b>
                          <div class="preset-meta">{g.userIds.length} 位画师</div>
                        </div>
                        <div class="preset-actions">
                          <button
                            class="btn sm"
                            onClick={() => {
                              setShowFollowManage(false);
                              changeArtistGroup('group', g.id);
                            }}
                          >
                            查看
                          </button>
                          <button class="btn sm ghost" onClick={() => void renameArtistGroupDialog(g)}>重命名</button>
                          <button class="btn sm ghost" onClick={() => void removeArtistGroup(g.id)}>删除</button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </>
            )}
            <div class="row">
              <button class="btn ghost" onClick={() => setShowFollowManage(false)}>关闭</button>
            </div>
          </div>
        </div>
      ) : null}

      {artistPickerUid != null ? (
        <div class="mask" onClick={(e) => e.target === e.currentTarget && setArtistPickerUid(null)}>
          <div class="modal" style="width:min(420px,92vw)">
            <h3>画师分组</h3>
            <p>画师 ID {artistPickerUid} · 勾选或取消勾选立即生效，可同时加入多个画师分组；同一画师的全部作品都会归入。</p>
            {artistGroups.length === 0 ? (
              <div class="mute-empty">还没有画师分组，请先在「管理画师与分组」里创建。</div>
            ) : (
              <div class="mute-list">
                {artistGroups.map((g) => {
                  const has = g.userIds.includes(artistPickerUid);
                  return (
                    <div class="mute-item" key={g.id}>
                      <span
                        class={`switch ${has ? 'on' : ''}`}
                        onClick={() => void toggleArtistInGroup(g, artistPickerUid)}
                        title={has ? '点击移出该分组' : '点击加入该分组'}
                      />
                      <span class="mute-pattern">{g.name}</span>
                      <span class="mute-id">{g.userIds.length}</span>
                    </div>
                  );
                })}
              </div>
            )}
            <div class="row">
              <button class="btn ghost" onClick={() => setArtistPickerUid(null)}>关闭</button>
            </div>
          </div>
        </div>
      ) : null}

      {showGroups ? (
        <div class="mask" onClick={(e) => e.target === e.currentTarget && setShowGroups(false)}>
          <div class="modal" style="width:min(520px,92vw)">
            <h3>收藏分组</h3>
            <p>分组只保存本地显式 PID 列表（同一作品可属于多个分组），不修改 Pixiv 官方收藏标签；换电脑前可用导出功能备份。</p>
            <div class="row">
              <input
                class="input grow"
                placeholder="新分组名称，例如：背景参考"
                value={groupName}
                onInput={(e) => setGroupName((e.target as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void addBookmarkGroup();
                }}
              />
              <button class="btn primary" onClick={() => void addBookmarkGroup()}>创建分组</button>
            </div>
            <div class="preset-list">
              {bookmarkGroups.length === 0 ? (
                <div class="mute-empty">还没有分组，先创建一个吧。</div>
              ) : (
                bookmarkGroups.map((g) => (
                  <div class="preset-item" key={g.id}>
                    <div class="preset-main">
                      <b>{g.name}</b>
                      <div class="preset-meta">{g.pids.length} 件作品</div>
                    </div>
                    <div class="preset-actions">
                      <button
                        class="btn sm"
                        onClick={() => {
                          setShowGroups(false);
                          changeBookmarkGroup('group', g.id);
                        }}
                      >
                        查看
                      </button>
                      <button class="btn sm ghost" onClick={() => void renameGroupDialog(g)}>重命名</button>
                      <button class="btn sm ghost" onClick={() => void removeBookmarkGroup(g.id)}>删除</button>
                    </div>
                  </div>
                ))
              )}
            </div>
            <div class="row">
              <button class="btn ghost" onClick={() => setShowGroups(false)}>关闭</button>
            </div>
          </div>
        </div>
      ) : null}

      {groupPickerPid != null ? (
        <div class="mask" onClick={(e) => e.target === e.currentTarget && setGroupPickerPid(null)}>
          <div class="modal" style="width:min(420px,92vw)">
            <h3>把作品加入分组</h3>
            <p>PID {groupPickerPid} · 勾选或取消勾选立即生效，可同时加入多个分组。</p>
            {bookmarkGroups.length === 0 ? (
              <div class="mute-empty">还没有分组，请先关闭本窗口，在「管理分组」里创建。</div>
            ) : (
              <div class="mute-list">
                {bookmarkGroups.map((g) => {
                  const has = g.pids.includes(groupPickerPid);
                  return (
                    <div class="mute-item" key={g.id}>
                      <span
                        class={`switch ${has ? 'on' : ''}`}
                        onClick={() => void togglePidInGroup(g, groupPickerPid)}
                        title={has ? '点击移出该分组' : '点击加入该分组'}
                      />
                      <span class="mute-pattern">{g.name}</span>
                      <span class="mute-id">{g.pids.length}</span>
                    </div>
                  );
                })}
              </div>
            )}
            <div class="row">
              <button class="btn ghost" onClick={() => setGroupPickerPid(null)}>关闭</button>
            </div>
          </div>
        </div>
      ) : null}

      {showPresets ? (
        <div class="mask" onClick={(e) => e.target === e.currentTarget && setShowPresets(false)}>
          <div class="modal" style="width:min(560px,92vw)">
            <h3>筛选预设</h3>
            <p>
              预设只保存筛选条件与标签词（不保存 tagId），应用时按当前集合重新解析；不包含全局屏蔽、引擎和集合上限。
            </p>
            <div class="row">
              <input
                class="input grow"
                placeholder="预设名称，例如：高人气横图"
                value={presetName}
                onInput={(e) => setPresetName((e.target as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void saveCurrentPreset();
                }}
              />
              <button class="btn primary" onClick={() => void saveCurrentPreset()}>
                保存当前筛选
              </button>
            </div>
            {filter.dateStart || filter.dateEnd ? (
              <div class="field">
                <span>日期</span>
                <span
                  class={`switch ${presetRelative ? 'on' : ''}`}
                  onClick={() => setPresetRelative((v) => !v)}
                  title="开启后，预设按应用时往前 N 天动态计算"
                />
                <span>存为相对近</span>
                <input
                  class="input"
                  style="width:72px"
                  type="number"
                  min={1}
                  value={presetRelativeDays}
                  disabled={!presetRelative}
                  onInput={(e) => setPresetRelativeDays(Number((e.target as HTMLInputElement).value) || 30)}
                />
                <span>天</span>
              </div>
            ) : null}
            <div class="preset-list">
              {filterPresets.length === 0 ? (
                <div class="mute-empty">还没有保存的预设。设置好筛选后点上面的「保存当前筛选」。</div>
              ) : (
                filterPresets.map((p) => (
                  <div class="preset-item" key={p.id}>
                    <div class="preset-main">
                      <b>{p.name}</b>
                      <div class="preset-meta">
                        包含 {p.filter.includeTags.length} · 排除 {p.filter.excludeTags.length} ·{' '}
                        {presetDateLabel(p.filter.dateSpec)}
                      </div>
                    </div>
                    <div class="preset-actions">
                      <button class="btn sm primary" onClick={() => void applyFilterPreset(p)}>
                        应用
                      </button>
                      <button class="btn sm ghost" onClick={() => void renameFilterPreset(p)}>
                        重命名
                      </button>
                      <button class="btn sm ghost" onClick={() => void deleteFilterPreset(p.id)}>
                        删除
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
            <div class="row">
              <button class="btn ghost" onClick={() => setShowPresets(false)}>关闭</button>
            </div>
          </div>
        </div>
      ) : null}

      {showAdd ? (
        <div class="mask" onClick={(e) => e.target === e.currentTarget && setShowAdd(false)}>
          <div class="modal" style="width:min(520px,92vw)">
            <h3>新建建库</h3>
            <p>输入 Pixiv 标签或画师 ID。大 Tag 建议直接选引擎 B（需要授权）。</p>
            <div class="seg">
              <button class={addKind === 'tag' ? 'on' : ''} onClick={() => setAddKind('tag')}>Tag</button>
              <button class={addKind === 'artist' ? 'on' : ''} onClick={() => setAddKind('artist')}>画师 ID</button>
            </div>
            <input
              class="input"
              placeholder={addKind === 'tag' ? '例如：原神、Blue Archive' : '例如：12345678'}
              value={addValue}
              onInput={(e) => setAddValue((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void doAdd();
              }}
            />
            {searchHistory.length > 0 ? (
              <div class="history-list">
                <div class="history-head">
                  <span>最近搜索</span>
                  <button class="btn sm ghost" onClick={() => void clearHistory()}>清空</button>
                </div>
                {searchHistory
                  .filter((it) => !addValue.trim() || it.rawQuery.toLowerCase().includes(addValue.trim().toLowerCase()))
                  .slice(0, 10)
                  .map((it) => {
                    const built = collections.some((c) => c.key === it.key);
                    const range =
                      it.kind === 'artist'
                        ? '画师'
                        : it.searchTarget === 'exact'
                          ? '完全一致'
                          : it.searchTarget === 'title_caption'
                            ? '标题+说明'
                            : '部分一致';
                    return (
                      <div
                        class="history-item"
                        key={it.key}
                        onClick={() => void openHistoryItem(it)}
                        title={built ? '本地已有集合：点击直接加载（0 网络请求）' : '点击填入表单'}
                      >
                        <span class="history-kind">{it.kind === 'tag' ? 'Tag' : '画师'}</span>
                        <span class="history-q">{it.rawQuery}</span>
                        <span class="badge">{range}</span>
                        {built ? <span class="badge ok">已建库</span> : null}
                        <span class="history-actions">
                          <button
                            class="btn sm ghost"
                            title="填入表单"
                            onClick={(e) => {
                              e.stopPropagation();
                              fillHistoryItem(it);
                            }}
                          >
                            填入
                          </button>
                          <button
                            class="btn sm ghost"
                            title="删除这条历史"
                            onClick={(e) => {
                              e.stopPropagation();
                              void deleteHistoryItem(it.key);
                            }}
                          >
                            ×
                          </button>
                        </span>
                      </div>
                    );
                  })}
              </div>
            ) : null}
            {addKind === 'tag' ? (
              <div class="field">
                <span title="对齐 Pixiv 搜索框的三档匹配范围">匹配范围</span>
                <select
                  class="select grow"
                  value={addTarget}
                  onChange={(e) => setAddTarget((e.target as HTMLSelectElement).value as SearchTarget)}
                >
                  <option value="partial">标签 · 部分一致（默认，含“裸足/3本足”这类子标签）</option>
                  <option value="exact">标签 · 完全一致（只命中同名标签）</option>
                  <option value="title_caption">标签 + 标题/说明（范围最宽）</option>
                </select>
              </div>
            ) : null}
            {addKind === 'tag' ? (
              <div class="note">
                支持 Pixiv 搜索语法：空格 = AND，<code>-词</code> = 排除，<code>OR</code> = 或，括号分组前后要留空格。
                例如 <code>黒ストッキング 足</code> 会同时要求两个标签（各自按所选范围匹配）。
              </div>
            ) : null}
            {engineChoice === 'web' ? (
              <div class="note">
                引擎 A 会为每条作品单独补详情（约 1.8 秒/条）；当前上限 {settings.detailLimit} 条约需{' '}
                {fmtEta(estimateEngineASec(Math.max(1, settings.detailLimit), settings.detailLimit))}。大 Tag 建议切引擎 B。
              </div>
            ) : null}
            {engineChoice === 'app' ? (
              <div class="field">
                <span>B 模式</span>
                <select
                  class="select grow"
                  value={bMode}
                  onChange={(e) => setBMode((e.target as HTMLSelectElement).value as EngineBMode)}
                >
                  <option value="full">全量历史（慢，可断点续传）</option>
                  <option value="essence">精华：桶 + 近 90 天</option>
                </select>
              </div>
            ) : null}
            <div class="note">
              当前引擎：<b>{engineChoice === 'app' ? `B · App API（${bMode === 'essence' ? '精华：桶 + 近 90 天' : '全量历史'}）` : 'A · Web（免授权预览）'}</b>
              。可以稍后在左侧切换。引擎 A 需要浏览器里已登录 www.pixiv.net；引擎 B 需要先授权。
            </div>
            <div class="row">
              <button class="btn primary" onClick={() => void doAdd()} disabled={!addValue.trim()}>
                开始建库
              </button>
              <button class="btn ghost" onClick={() => setShowAdd(false)}>取消</button>
            </div>
          </div>
        </div>
      ) : null}

      {toast ? <div class={`toast ${toast.level === 'error' ? 'err' : toast.level === 'warn' ? 'warn' : ''}`}>{toast.message}</div> : null}
    </div>
  );

  function backupExportSections(): BackupSectionKey[] {
    const out: BackupSectionKey[] = [];
    if (backupExportSel.base) out.push('settings', 'searchHistory', 'filterPresets', 'muteRules');
    if (backupExportSel.collections) out.push('collections');
    if (backupExportSel.groups) out.push('bookmarks', 'following');
    if (backupExportSel.viewHistory) out.push('viewHistory');
    return out;
  }

  async function exportBackupNow(): Promise<void> {
    setBackupBusy(true);
    setBackupError('');
    setBackupMessage('');
    try {
      const sections = backupExportSections();
      if (sections.length === 0) {
        setBackupError('请至少勾选一类要导出的内容');
        return;
      }
      const version = chrome.runtime.getManifest().version;
      const backup = await exportBackupSnapshot({ sections, appVersion: version });
      const json = JSON.stringify(backup);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const d = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
      const a = document.createElement('a');
      a.href = url;
      a.download = `pixiv-hyperrank-backup-${stamp}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 2000);
      setBackupMessage(`已导出备份（${(json.length / 1024).toFixed(1)} KB，${sections.length} 个分类）`);
    } catch (err) {
      setBackupError(`导出失败：${(err as Error).message}`);
    } finally {
      setBackupBusy(false);
    }
  }

  async function onBackupFile(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    setBackupError('');
    setBackupMessage('');
    setBackupPreview(null);
    if (file.size > BACKUP_MAX_FILE_BYTES) {
      setBackupError('备份文件超过 50 MB 上限，已拒绝读取');
      return;
    }
    try {
      const text = await file.text();
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        setBackupError('文件不是有效的 JSON 格式');
        return;
      }
      const result = validateBackupPayload(raw);
      if (!result.ok || !result.backup) {
        setBackupError(result.error ?? '备份文件校验失败');
        return;
      }
      const sections = Object.fromEntries(
        ALL_BACKUP_SECTIONS.map((sec) => [sec, result.backup!.data[sec] !== undefined]),
      ) as Record<BackupSectionKey, boolean>;
      if (!Object.values(sections).some(Boolean)) {
        setBackupError('备份文件中没有可导入的分类');
        return;
      }
      setBackupPreview({ backup: result.backup, warnings: result.warnings, sections, mode: 'merge', remap: false });
    } catch (err) {
      setBackupError(`读取备份失败：${(err as Error).message}`);
    }
  }

  async function refreshAfterBackupImport(): Promise<void> {
    const st = await send<Settings>({ type: 'hr:get-settings' });
    if (st.ok && st.data) setSettings((prev) => ({ ...prev, ...st.data }));
    const cols = await getCollections();
    setCollections(cols);
    setSearchHistory(await loadSearchHistory());
    setFilterPresets(await loadFilterPresets());
    const mr = await loadMuteRules();
    muteRulesRef.current = mr;
    setMuteRulesState(mr);
    const eff = effectiveBlockedUsers(mr);
    setBlocked(eff);
    blockedRef.current = eff;
    await workerRef.current?.setMuteRules(mr);
    if (activeKeyRef.current) await loadCollection(activeKeyRef.current);
    else await runQuery(filterRef.current);
    // 浏览历史面板若正开着，用新 key 重挂载以重新读取导入后的 view_history。
    setHistoryRefreshKey((k) => k + 1);
  }

  async function confirmBackupImport(): Promise<void> {
    const p = backupPreview;
    if (!p) return;
    setBackupBusy(true);
    setBackupError('');
    setBackupMessage('');
    try {
      const tasks = await send<TaskCheckpoint[]>({ type: 'hr:get-tasks' });
      if (
        tasks.ok &&
        tasks.data?.some(
          (t) =>
            (t.status === 'running' || t.status === 'queued') && Date.now() - (t.updatedAt || 0) < 120_000,
        )
      ) {
        setBackupError('当前有后台同步任务运行中，请先暂停后再导入备份');
        return;
      }
      const sections = ALL_BACKUP_SECTIONS.filter((sec) => p.sections[sec]);
      if (sections.length === 0) {
        setBackupError('请至少选择一个要导入的分类');
        return;
      }
      const remap =
        p.remap && auth.userId && /^\d+$/.test(auth.userId) ? Number(auth.userId) : undefined;
      const summary = await applyBackupImport(p.backup, { sections, mode: p.mode, remapToUserId: remap });
      await refreshAfterBackupImport();
      setBackupPreview(null);
      setBackupMessage(`导入完成：${summary.lines.join('；') || '无变更'}`);
    } catch (err) {
      setBackupError(`导入失败：${(err as Error).message}`);
    } finally {
      setBackupBusy(false);
    }
  }

  async function loadFollowMetaFor(key: string): Promise<void> {
    if (!key.startsWith('follow_feed:')) {
      followingMirrorRef.current = null;
      setFollowingMirrorState(null);
      artistGroupsRef.current = [];
      setArtistGroupsState([]);
      return;
    }
    const uid = Number(key.slice('follow_feed:'.length));
    if (!Number.isFinite(uid) || uid <= 0) return;
    const m = await getFollowingMirror(uid);
    followingMirrorRef.current = m;
    setFollowingMirrorState(m);
    const groups = await loadArtistGroups(uid);
    artistGroupsRef.current = groups;
    setArtistGroupsState(groups);
    if (artistGroupIdRef.current && !groups.some((g) => g.id === artistGroupIdRef.current)) {
      artistGroupModeRef.current = 'all';
      artistGroupIdRef.current = null;
      setArtistGroupModeState('all');
      setArtistGroupIdState(null);
    }
  }

  async function applyFollowScope(): Promise<void> {
    const w = workerRef.current;
    if (!w) return;
    const key = activeKeyRef.current;
    const m = followingMirrorRef.current;
    if (!key || !key.startsWith('follow_feed:') || !m) {
      await w.setFollowScope(null);
      return;
    }
    const artists = m.artists;
    const groups = artistGroupsRef.current;
    const vis = followVisRef.current;
    let allowed: Set<number> | null = null;
    if (vis === 'public') allowed = new Set(artists.filter((a) => a.restrict === 'public').map((a) => a.userId));
    else if (vis === 'private') allowed = new Set(artists.filter((a) => a.restrict === 'private').map((a) => a.userId));
    const mode = artistGroupModeRef.current;
    if (mode === 'group') {
      const g = groups.find((x) => x.id === artistGroupIdRef.current);
      const gset = new Set(g?.userIds ?? []);
      if (allowed) {
        const inter = new Set<number>();
        for (const id of allowed) if (gset.has(id)) inter.add(id);
        allowed = inter;
      } else {
        allowed = gset;
      }
    }
    const excluded = new Set<number>();
    if (!showUnfollowedRef.current) {
      for (const a of artists) if (a.unfollowedAt) excluded.add(a.userId);
    }
    if (mode === 'ungrouped') {
      for (const id of allGroupedArtistIds(groups)) excluded.add(id);
    }
    const scope: FollowFeedScope = {
      allowedUserIds: allowed ? [...allowed] : null,
      excludedUserIds: excluded.size ? [...excluded] : null,
    };
    await w.setFollowScope(scope);
  }

  async function refreshFollowView(): Promise<void> {
    await loadFollowMetaFor(activeKeyRef.current ?? '');
    await applyFollowScope();
    await runQuery(filterRef.current);
  }

  function changeFollowVis(v: 'all' | 'public' | 'private'): void {
    followVisRef.current = v;
    setFollowVisState(v);
    void (async () => {
      await applyFollowScope();
      await runQuery(filterRef.current);
    })();
  }

  function changeArtistGroup(mode: 'all' | 'ungrouped' | 'group', gid: string | null = null): void {
    artistGroupModeRef.current = mode;
    artistGroupIdRef.current = gid;
    setArtistGroupModeState(mode);
    setArtistGroupIdState(gid);
    void (async () => {
      await applyFollowScope();
      await runQuery(filterRef.current);
    })();
  }

  function toggleShowUnfollowed(): void {
    showUnfollowedRef.current = !showUnfollowedRef.current;
    setShowUnfollowedState(showUnfollowedRef.current);
    void (async () => {
      await applyFollowScope();
      await runQuery(filterRef.current);
    })();
  }

  async function openFollowFeed(): Promise<void> {
    let uid = auth.userId;
    let uname = auth.userName;
    if (!uid && auth.authorized) {
      const res = await send<AuthState>({ type: 'hr:get-auth' });
      if (res.ok && res.data) {
        setAuth(res.data);
        uid = res.data.userId;
        uname = res.data.userName;
      }
    }
    if (!uid || !/^\d+$/.test(String(uid))) {
      const existing = collections.find((c) => c.kind === 'follow_feed');
      if (existing) {
        setActiveRef({ kind: 'follow_feed', id: existing.id, label: existing.label });
        await loadCollection(existing.key);
        return;
      }
      const mirrors = await loadFollowingMirrors();
      const latest = Object.values(mirrors.byUser)
        // 空壳镜像（导入偏好创建、未真正同步）不参与离线回退。
        .filter((m) => m.lastSyncedAt > 0 || (m.feedState?.lastSyncedAt ?? 0) > 0 || m.artists.length > 0)
        .sort(
          (a, b) =>
            Math.max(b.lastSyncedAt, b.feedState?.lastSyncedAt ?? 0) -
            Math.max(a.lastSyncedAt, a.feedState?.lastSyncedAt ?? 0),
        )[0];
      if (latest) {
        const key = followFeedCollectionKey(latest.userId);
        const label = latest.userName ? `关注新作 (${latest.userName})` : '关注新作';
        const cols = await getCollections();
        if (!cols.some((c) => c.key === key)) {
          await putCollection({ key, kind: 'follow_feed', id: String(latest.userId), label, count: 0, engines: ['app'], updatedAt: Date.now() });
          await refreshCollections();
        }
        setActiveRef({ kind: 'follow_feed', id: String(latest.userId), label });
        await loadCollection(key);
        return;
      }
      showToast('warn', '请先授权引擎 B，再打开并同步关注新作');
      setShowAuth(true);
      return;
    }
    const key = followFeedCollectionKey(uid);
    await ensureFollowingMirror(Number(uid), uname);
    const cols = await getCollections();
    const label = uname ? `关注新作 (${uname})` : '关注新作';
    if (!cols.some((c) => c.key === key)) {
      await putCollection({ key, kind: 'follow_feed', id: String(uid), label, count: 0, engines: ['app'], updatedAt: Date.now() });
      await refreshCollections();
    }
    setActiveRef({ kind: 'follow_feed', id: String(uid), label });
    await loadCollection(key);
  }

  async function syncFollowFeed(action: SyncAction): Promise<void> {
    if (!auth.authorized) {
      setShowAuth(true);
      return;
    }
    if (!activeRef || activeRef.kind !== 'follow_feed') return;
    await startTask(activeRef, 'app', action);
    await refreshFollowView();
  }

  async function toggleIncludePrivateFollow(): Promise<void> {
    const m = followingMirrorRef.current;
    if (!m) return;
    const next = { ...m, includePrivate: !m.includePrivate };
    await saveFollowingMirror(next);
    followingMirrorRef.current = next;
    setFollowingMirrorState(next);
    if (!next.includePrivate && followVisRef.current === 'private') {
      changeFollowVis('all');
    } else {
      await applyFollowScope();
      await runQuery(filterRef.current);
    }
  }

  async function addArtistGroup(): Promise<void> {
    const m = followingMirrorRef.current;
    if (!m) return;
    const name = newArtistGroupName.trim();
    if (!name) {
      showToast('warn', '请输入画师分组名称');
      return;
    }
    try {
      const groups = await createArtistGroup(m.userId, name);
      artistGroupsRef.current = groups;
      setArtistGroupsState(groups);
      setNewArtistGroupName('');
      showToast('info', `已创建画师分组「${name}」`);
    } catch (err) {
      showToast('error', `创建画师分组失败：${(err as Error).message}`);
    }
  }

  async function removeArtistGroup(id: string): Promise<void> {
    const m = followingMirrorRef.current;
    if (!m) return;
    const groups = await deleteArtistGroup(m.userId, id);
    artistGroupsRef.current = groups;
    setArtistGroupsState(groups);
    if (artistGroupIdRef.current === id) changeArtistGroup('all', null);
    else void (async () => { await applyFollowScope(); await runQuery(filterRef.current); })();
  }

  async function renameArtistGroupDialog(g: ArtistGroup): Promise<void> {
    const m = followingMirrorRef.current;
    if (!m) return;
    const name = window.prompt('画师分组名称', g.name)?.trim();
    if (!name || name === g.name) return;
    const groups = await renameArtistGroup(m.userId, g.id, name);
    artistGroupsRef.current = groups;
    setArtistGroupsState(groups);
  }

  async function assignArtistsToGroup(groupId: string, userIds: number[], add: boolean): Promise<void> {
    const m = followingMirrorRef.current;
    if (!m) return;
    const groups = await setArtistGroupMembership(m.userId, groupId, userIds, add);
    artistGroupsRef.current = groups;
    setArtistGroupsState(groups);
    await applyFollowScope();
    await runQuery(filterRef.current);
  }

  async function toggleArtistInGroup(g: ArtistGroup, uid: number): Promise<void> {
    await assignArtistsToGroup(g.id, [uid], !g.userIds.includes(uid));
  }

  function openArtistCollection(uid: number, name: string): void {
    setShowFollowManage(false);
    setAddKind('artist');
    setAddValue(String(uid));
    setShowAdd(true);
    showToast('info', `已预填画师 ID ${uid}${name ? `（${name}）` : ''}，确认引擎后点开始建库`);
  }

  async function loadBookmarkMetaFor(key: string): Promise<void> {
    if (!key.startsWith('bookmarks:')) {
      bookmarkMirrorRef.current = null;
      setBookmarkMirrorState(null);
      bookmarkGroupsRef.current = [];
      setBookmarkGroupsState([]);
      return;
    }
    const uid = Number(key.slice('bookmarks:'.length));
    if (!Number.isFinite(uid) || uid <= 0) return;
    const m = await getBookmarkMirror(uid);
    bookmarkMirrorRef.current = m;
    setBookmarkMirrorState(m);
    const groups = await loadBookmarkGroups(uid);
    bookmarkGroupsRef.current = groups;
    setBookmarkGroupsState(groups);
    if (bookmarkGroupIdRef.current && !groups.some((g) => g.id === bookmarkGroupIdRef.current)) {
      bookmarkGroupModeRef.current = 'all';
      bookmarkGroupIdRef.current = null;
      setBookmarkGroupModeState('all');
      setBookmarkGroupIdState(null);
    }
  }

  async function applyBookmarkScope(): Promise<void> {
    const w = workerRef.current;
    if (!w) return;
    const key = activeKeyRef.current;
    const m = bookmarkMirrorRef.current;
    if (!key || !key.startsWith('bookmarks:') || !m) {
      await w.setBookmarkScope(null);
      return;
    }
    const groups = bookmarkGroupsRef.current;
    const gid = bookmarkGroupIdRef.current;
    const activeGroup = gid ? groups.find((g) => g.id === gid) : undefined;
    const mode = bookmarkGroupModeRef.current;
    const scope: BookmarkScope = {
      visibility: bookmarkVisRef.current,
      groupMode: mode === 'group' && activeGroup ? 'group' : mode === 'ungrouped' ? 'ungrouped' : 'all',
      removedPids: m.removedPids,
      privatePids: m.privatePids,
      groupPids: activeGroup?.pids ?? [],
      allGroupedPids: allGroupedPids(groups),
    };
    await w.setBookmarkScope(scope);
  }

  async function refreshBookmarkView(): Promise<void> {
    await loadBookmarkMetaFor(activeKeyRef.current ?? '');
    await applyBookmarkScope();
    await runQuery(filterRef.current);
  }

  function changeBookmarkVis(v: BookmarkVisibility): void {
    bookmarkVisRef.current = v;
    setBookmarkVisState(v);
    void (async () => {
      await applyBookmarkScope();
      await runQuery(filterRef.current);
    })();
  }

  function changeBookmarkGroup(mode: BookmarkGroupMode, gid: string | null = null): void {
    bookmarkGroupModeRef.current = mode;
    bookmarkGroupIdRef.current = gid;
    setBookmarkGroupModeState(mode);
    setBookmarkGroupIdState(gid);
    void (async () => {
      await applyBookmarkScope();
      await runQuery(filterRef.current);
    })();
  }

  async function openBookmarks(): Promise<void> {
    let uid = auth.userId;
    let uname = auth.userName;
    if (!uid && auth.authorized) {
      const res = await send<AuthState>({ type: 'hr:get-auth' });
      if (res.ok && res.data) {
        setAuth(res.data);
        uid = res.data.userId;
        uname = res.data.userName;
      }
    }
    if (!uid || !/^\d+$/.test(String(uid))) {
      // 未授权/已退出：优先打开本地已有收藏夹集合；没有集合则回退到最近同步过的镜像。
      const existing = collections.find((c) => c.kind === 'bookmarks');
      if (existing) {
        setActiveRef({ kind: 'bookmarks', id: existing.id, label: existing.label });
        await loadCollection(existing.key);
        return;
      }
      const mirrors = await loadBookmarkMirrors();
      const latest = Object.values(mirrors.byUser)
        // 只选真正同步过/有本地数据的镜像；导入偏好创建的空壳镜像（全空、lastSyncedAt=0）不参与离线回退。
        .filter(
          (m) =>
            m.lastTopSyncedAt > 0 ||
            m.lastFullReconciledAt > 0 ||
            m.privatePids.length > 0 ||
            m.removedPids.length > 0,
        )
        .sort((a, b) => Math.max(b.lastTopSyncedAt, b.lastFullReconciledAt) - Math.max(a.lastTopSyncedAt, a.lastFullReconciledAt))[0];
      if (latest) {
        const key = bookmarkCollectionKey(latest.userId);
        const label = latest.userName ? `我的收藏夹 (${latest.userName})` : '我的收藏夹';
        const cols = await getCollections();
        if (!cols.some((c) => c.key === key)) {
          await putCollection({ key, kind: 'bookmarks', id: String(latest.userId), label, count: 0, engines: ['app'], updatedAt: Date.now() });
          await refreshCollections();
        }
        setActiveRef({ kind: 'bookmarks', id: String(latest.userId), label });
        await loadCollection(key);
        return;
      }
      showToast('warn', '请先授权引擎 B，再打开并同步我的收藏夹');
      setShowAuth(true);
      return;
    }
    const key = bookmarkCollectionKey(uid);
    await ensureBookmarkMirror(Number(uid), uname);
    const cols = await getCollections();
    const label = uname ? `我的收藏夹 (${uname})` : '我的收藏夹';
    if (!cols.some((c) => c.key === key)) {
      await putCollection({
        key,
        kind: 'bookmarks',
        id: String(uid),
        label,
        count: 0,
        engines: ['app'],
        updatedAt: Date.now(),
      });
      await refreshCollections();
    }
    setActiveRef({ kind: 'bookmarks', id: String(uid), label });
    await loadCollection(key);
  }

  async function syncBookmarks(action: SyncAction): Promise<void> {
    if (!auth.authorized) {
      setShowAuth(true);
      return;
    }
    if (!activeRef || activeRef.kind !== 'bookmarks') return;
    await startTask(activeRef, 'app', action);
    await refreshBookmarkView();
  }

  async function toggleIncludePrivate(): Promise<void> {
    const m = bookmarkMirrorRef.current;
    if (!m) return;
    const next = { ...m, includePrivate: !m.includePrivate };
    await saveBookmarkMirror(next);
    bookmarkMirrorRef.current = next;
    setBookmarkMirrorState(next);
    if (!next.includePrivate && bookmarkVisRef.current === 'private') {
      changeBookmarkVis('all');
    } else {
      await applyBookmarkScope();
      await runQuery(filterRef.current);
    }
  }

  async function addBookmarkGroup(): Promise<void> {
    const m = bookmarkMirrorRef.current;
    if (!m) return;
    const name = groupName.trim();
    if (!name) {
      showToast('warn', '请输入分组名称');
      return;
    }
    try {
      const groups = await createBookmarkGroup(m.userId, name);
      bookmarkGroupsRef.current = groups;
      setBookmarkGroupsState(groups);
      setGroupName('');
      showToast('info', `已创建分组「${name}」`);
    } catch (err) {
      showToast('error', `创建分组失败：${(err as Error).message}`);
    }
  }

  async function removeBookmarkGroup(id: string): Promise<void> {
    const m = bookmarkMirrorRef.current;
    if (!m) return;
    const groups = await deleteBookmarkGroup(m.userId, id);
    bookmarkGroupsRef.current = groups;
    setBookmarkGroupsState(groups);
    if (bookmarkGroupIdRef.current === id) {
      changeBookmarkGroup('all', null);
    } else {
      await applyBookmarkScope();
      await runQuery(filterRef.current);
    }
  }

  async function renameGroupDialog(g: BookmarkGroup): Promise<void> {
    const m = bookmarkMirrorRef.current;
    if (!m) return;
    const name = window.prompt('分组名称', g.name)?.trim();
    if (!name || name === g.name) return;
    const groups = await renameBookmarkGroup(m.userId, g.id, name);
    bookmarkGroupsRef.current = groups;
    setBookmarkGroupsState(groups);
  }

  async function assignPidsToGroup(groupId: string, pids: number[], add: boolean): Promise<void> {
    const m = bookmarkMirrorRef.current;
    if (!m) return;
    const groups = await setBookmarkGroupMembership(m.userId, groupId, pids, add);
    bookmarkGroupsRef.current = groups;
    setBookmarkGroupsState(groups);
    await applyBookmarkScope();
    await runQuery(filterRef.current);
  }

  async function togglePidInGroup(g: BookmarkGroup, pid: number): Promise<void> {
    await assignPidsToGroup(g.id, [pid], !g.pids.includes(pid));
  }

  async function batchAssign(groupId: string): Promise<void> {
    if (batchSelected.size === 0) return;
    const count = batchSelected.size;
    await assignPidsToGroup(groupId, [...batchSelected], true);
    setBatchSelected(new Set());
    showToast('info', `已把 ${count} 件作品加入分组`);
  }

  async function batchRemoveCurrent(): Promise<void> {
    const gid = bookmarkGroupIdRef.current;
    if (!gid || batchSelected.size === 0) return;
    const count = batchSelected.size;
    await assignPidsToGroup(gid, [...batchSelected], false);
    setBatchSelected(new Set());
    showToast('info', `已把 ${count} 件作品移出当前分组`);
  }

  function toggleBatchPid(pid: number): void {
    setBatchSelected((prev) => {
      const next = new Set(prev);
      if (next.has(pid)) next.delete(pid);
      else next.add(pid);
      return next;
    });
  }

  function fillHistoryItem(item: SearchHistoryItem): void {
    setAddKind(item.kind);
    setAddValue(item.rawQuery);
    if (item.kind === 'tag') setAddTarget(item.searchTarget ?? 'partial');
  }

  async function openHistoryItem(item: SearchHistoryItem): Promise<void> {
    if (collections.some((c) => c.key === item.key)) {
      const col: CollectionRef = {
        kind: item.kind,
        id: item.normalizedQuery,
        label: item.label ?? item.rawQuery,
        searchTarget: item.kind === 'tag' ? item.searchTarget ?? 'partial' : undefined,
      };
      setShowAdd(false);
      setActiveRef(col);
      await loadCollection(item.key);
      try {
        setSearchHistory(await touchSearchHistory(item.key));
      } catch {
        // ignore
      }
    } else {
      fillHistoryItem(item);
    }
  }

  async function deleteHistoryItem(key: string): Promise<void> {
    try {
      setSearchHistory(await removeSearchHistory(key));
    } catch {
      // ignore
    }
  }

  async function clearHistory(): Promise<void> {
    try {
      await clearSearchHistory();
      setSearchHistory([]);
    } catch {
      // ignore
    }
  }

  function parseTagTokens(text: string): string[] {
    return text
      .split(/[,，\s]+/)
      .map((x) => x.trim())
      .filter(Boolean);
  }

  function snapshotCurrentFilter(): PortableFilterSnapshot {
    const mode: 'contains' | 'exact' = filter.tagMatchMode === 'exact' ? 'exact' : 'contains';
    const hasDates = !!(filter.dateStart || filter.dateEnd);
    const dateSpec: PresetDateSpec = !hasDates
      ? { kind: 'none' }
      : presetRelative
        ? { kind: 'relative', days: Math.max(1, Math.floor(presetRelativeDays) || 30) }
        : {
            kind: 'absolute',
            startSec: filter.dateStart || undefined,
            endSec: filter.dateEnd || undefined,
          };
    return {
      sortMode: filter.sortMode,
      hideAI: filter.hideAI,
      hideSuspectedAI: filter.hideSuspectedAI,
      hideBookmarked: filter.hideBookmarked,
      r18Mode: filter.r18Mode,
      minBookmarks: filter.minBookmarks,
      minWidth: filter.minWidth,
      minHeight: filter.minHeight,
      orientation: filter.orientation,
      singlePageOnly: filter.singlePageOnly,
      maxPerArtist: filter.maxPerArtist,
      tagMatchMode: mode,
      dateSpec,
      includeTags: parseTagTokens(tagInclude).map((pattern) => ({ pattern, mode })),
      excludeTags: parseTagTokens(tagExclude).map((pattern) => ({ pattern, mode })),
    };
  }

  async function saveCurrentPreset(): Promise<void> {
    const name = presetName.trim();
    if (!name) {
      showToast('warn', '请先输入预设名称');
      return;
    }
    try {
      const snap = snapshotCurrentFilter();
      const next = upsertFilterPreset(filterPresets, name, snap);
      const saved = await saveFilterPresets(next);
      setFilterPresets(saved);
      setPresetName('');
      showToast('info', `已保存预设「${name}」`);
    } catch (err) {
      showToast('error', `保存预设失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function applyFilterPreset(preset: FilterPreset): Promise<void> {
    const w = workerRef.current;
    if (!w) {
      showToast('warn', '本地索引尚未就绪');
      return;
    }
    const f = preset.filter;
    const missing: string[] = [];
    const resolveTerm = async (term: PortableTagTerm): Promise<number[]> => {
      if (term.mode === 'exact') {
        const r = await w.resolveTags([term.pattern]);
        return r.ids;
      }
      const r = await w.fuzzyTags(term.pattern, 200);
      return r.ids;
    };
    try {
      const includeTagGroups: number[][] = [];
      for (const term of f.includeTags ?? []) {
        const ids = await resolveTerm(term);
        if (ids.length === 0) missing.push(term.pattern);
        // 未命中的包含标签保留空组：查询结果应为 0，而不是静默放行。
        includeTagGroups.push(ids);
      }
      const excludeTagGroups: number[][] = [];
      for (const term of f.excludeTags ?? []) {
        const ids = await resolveTerm(term);
        if (ids.length > 0) excludeTagGroups.push(ids);
      }
      const { dateStart, dateEnd } = resolvePresetDate(f.dateSpec ?? { kind: 'none' }, Math.floor(Date.now() / 1000));
      const next: GalleryFilter = {
        ...DEFAULT_FILTER,
        sortMode: f.sortMode ?? 'bookmarks',
        hideAI: !!f.hideAI,
        hideSuspectedAI: !!f.hideSuspectedAI,
        hideBookmarked: !!f.hideBookmarked,
        r18Mode: f.r18Mode ?? 'all',
        minBookmarks: f.minBookmarks ?? 0,
        minWidth: f.minWidth ?? 0,
        minHeight: f.minHeight ?? 0,
        orientation: f.orientation ?? 'all',
        singlePageOnly: !!f.singlePageOnly,
        maxPerArtist: f.maxPerArtist ?? 0,
        tagMatchMode: f.tagMatchMode ?? 'contains',
        includeTagGroups,
        excludeTagGroups,
        includeTagIds: [],
        excludeTagIds: [],
        blockedUserIds: [],
        dateStart,
        dateEnd,
      };
      setTagInclude((f.includeTags ?? []).map((t) => t.pattern).join(' '));
      setTagExclude((f.excludeTags ?? []).map((t) => t.pattern).join(' '));
      if (missing.length > 0) {
        setTagSummary(`预设「${preset.name}」：当前集合没有标签 ${missing.join('、')}（包含条件按 0 条处理）`);
        showToast('warn', `当前集合缺少标签：${missing.join('、')}，结果将为 0 条`);
      } else {
        setTagSummary(`已应用预设「${preset.name}」`);
        showToast('info', `已应用预设「${preset.name}」`);
      }
      setFilter(next);
      setShowPresets(false);
    } catch (err) {
      showToast('error', `应用预设失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function deleteFilterPreset(id: string): Promise<void> {
    try {
      setFilterPresets(await saveFilterPresets(filterPresets.filter((p) => p.id !== id)));
    } catch {
      // ignore
    }
  }

  async function renameFilterPreset(preset: FilterPreset): Promise<void> {
    const name = window.prompt('预设名称', preset.name)?.trim();
    if (!name || name === preset.name) return;
    try {
      const next = filterPresets.map((p) => (p.id === preset.id ? { ...p, name, updatedAt: Date.now() } : p));
      setFilterPresets(await saveFilterPresets(next));
    } catch {
      // ignore
    }
  }

  async function doAdd(): Promise<void> {
    const raw = normalizeSearchQuery(addValue);
    if (!raw) return;
    let col: CollectionRef;
    if (addKind === 'artist') {
      if (!/^\d+$/.test(raw)) {
        showToast('error', '画师 ID 必须是数字');
        return;
      }
      col = { kind: 'artist', id: raw, label: `画师 ${raw}` };
    } else {
      const suffix = addTarget === 'exact' ? ' · 完全一致' : addTarget === 'title_caption' ? ' · 标题+说明' : '';
      col = { kind: 'tag', id: raw, label: `${raw}${suffix}`, searchTarget: addTarget };
    }
    setShowAdd(false);
    setAddValue('');
    setActiveRef(col);
    const key = collectionKeyOf(col);
    try {
      const hist = await recordSearch(col);
      setSearchHistory(hist);
    } catch {
      // ignore
    }
    await loadCollection(key);
    await startTask(col, engineChoice, engineChoice === 'app' ? 'smart' : 'full');
    const list = await send<TaskCheckpoint[]>({ type: 'hr:get-tasks' });
    if (list.ok && list.data) {
      const t = list.data.find((x) => x.key === key) ?? null;
      setTask(t);
      taskStatusRef.current = t?.status ?? '';
    }
  }
}

// ---------------------------------------------------------------------------
// Virtual grid body
// ---------------------------------------------------------------------------

interface GridProps {
  result: QueryResultLite;
  cache: Map<number, WorkColdRow>;
  version: number;
  selectedIndex: number | null;
  foldMap: Map<number, number>;
  containerRef: { current: HTMLDivElement | null };
  onVisible: (start: number, end: number) => void;
  onOpen: (index: number) => void;
  /** 历史浮层打开时暂停画廊的全局快捷键 */
  paused?: boolean;
  onExternalOpen?: (pid: number) => void;
}

function GridBody(props: GridProps) {
  const { result, cache, selectedIndex, foldMap, containerRef, onVisible, onOpen, paused, onExternalOpen } = props;
  const vg = useVirtualGrid(result.ids.length, containerRef as never);
  const unenriched = useMemo(() => new Set(result.unenrichedIds ?? []), [result]);

  useEffect(() => {
    onVisible(vg.startIndex, vg.endIndex);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vg.startIndex, vg.endIndex, result]);

  useEffect(() => {
    if (selectedIndex !== null) vg.scrollToIndex(selectedIndex);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedIndex]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (paused) return;
      const el = e.target as HTMLElement | null;
      if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        const next = Math.min(result.ids.length - 1, (selectedIndex ?? -1) + 1);
        onOpen(next);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        const prev = Math.max(0, (selectedIndex ?? 1) - 1);
        onOpen(prev);
      } else if (e.key === 'Enter' && selectedIndex !== null) {
        const id = result.ids[selectedIndex];
        onExternalOpen?.(id);
        window.open(`https://www.pixiv.net/artworks/${id}`, '_blank', 'noopener');
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [selectedIndex, result, onOpen, paused, onExternalOpen]);

  return (
    <div class="grid-inner" style={{ height: `${vg.totalHeight}px` }}>
      {vg.slots.map((slot) => {
        const id = result.ids[slot.index];
        const row = cache.get(id);
        return (
          <Card
            key={id}
            slot={slot}
            row={row}
            imgH={vg.imgH}
            selected={selectedIndex === slot.index}
            folded={row ? foldMap.get(row.userId) ?? 0 : 0}
            unenriched={unenriched.has(id)}
            onOpen={() => onOpen(slot.index)}
          />
        );
      })}
    </div>
  );
}

function Card(props: {
  slot: { index: number; x: number; y: number; w: number; h: number };
  row: WorkColdRow | undefined;
  imgH: number;
  selected: boolean;
  folded: number;
  onOpen: () => void;
  /** 引擎 A 未补全收藏数：显示 ♥ — 而不是 ♥ 0 */
  unenriched?: boolean;
  /** 历史视图用：替代收藏数显示相对观看时间 */
  subText?: string;
}) {
  const { slot, row, imgH, selected, folded, onOpen, subText, unenriched } = props;
  return (
    <div
      class={`card ${selected ? 'selected' : ''}`}
      style={`left:${slot.x}px;top:${slot.y}px;width:${slot.w}px;height:${slot.h}px`}
      onClick={(e) => {
        e.stopPropagation();
        onOpen();
      }}
    >
      <div class="thumb" style={`height:${imgH}px`}>
        {row ? (
          row.thumbUrl ? (
            <img src={row.thumbUrl} loading="lazy" decoding="async" draggable={false} alt="" />
          ) : (
            <div class="ph">NO IMAGE</div>
          )
        ) : (
          <div class="skel" />
        )}
        <div class="badges">
          {row?.isAI ? <span class="badge ai">AI</span> : null}
          {row?.suspectedAI ? <span class="badge ai">疑似AI</span> : null}
          {row && row.xRestrict > 0 ? <span class="badge r18">R18</span> : null}
          {row && row.pageCount > 1 ? <span class="badge">多图</span> : null}
        </div>
        {folded > 0 ? <div class="foldnum">+{folded} 同画师</div> : null}
      </div>
      <div class="meta">
        <div class="title">{row?.title ?? '加载中…'}</div>
        <div class="sub">
          <span class="artist">{row?.userName ?? ''}</span>
          <span
            class="bm"
            title={unenriched ? '引擎 A 尚未补全收藏数（不是 0 收藏）' : undefined}
          >
            {subText ?? (unenriched ? '♥ —' : `♥ ${row ? fmtNum(row.bookmarks) : '—'}`)}
          </span>
        </div>
      </div>
    </div>
  );
}

function placeholderCold(pid: number): WorkColdRow {
  return {
    id: pid,
    userId: 0,
    userName: '',
    title: `作品 #${pid}`,
    thumbUrl: '',
    width: 0,
    height: 0,
    pageCount: 1,
    illustType: 0,
    xRestrict: 0,
    isAI: false,
    suspectedAI: false,
    bookmarked: false,
    createdAt: 0,
    bookmarks: 0,
    views: 0,
    tagIds: [],
  };
}

function HistoryPanel(props: {
  onClose: () => void;
  onBookmark: (row: WorkColdRow) => Promise<void>;
  onBlock: (row: WorkColdRow) => Promise<void>;
}) {
  const [range, setRange] = useState<'all' | '7' | '30' | '90'>('all');
  const [data, setData] = useState<{ pids: Uint32Array; viewedAts: Float64Array; total: number } | null>(null);
  const [cache, setCache] = useState<Map<number, WorkColdRow>>(new Map());
  const [selectedPid, setSelectedPid] = useState<number | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const vg = useVirtualGrid(data?.pids.length ?? 0, containerRef as never);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await flushViewHistory();
      await pruneViewHistoryIfNeeded();
      const sinceMs = range === 'all' ? undefined : Date.now() - Number(range) * 86_400_000;
      const index = await loadViewHistoryIndex({ sinceMs });
      if (!cancelled) {
        setData(index);
        setCache(new Map());
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [range]);

  useEffect(() => {
    if (!data) return;
    const ids: number[] = [];
    for (let i = vg.startIndex; i < vg.endIndex; i++) {
      const pid = data.pids[i];
      if (pid && !cache.has(pid) && !ids.includes(pid)) ids.push(pid);
    }
    if (ids.length === 0) return;
    let cancelled = false;
    void getColdRows(ids).then((map) => {
      if (cancelled) return;
      setCache((prev) => {
        const next = new Map(prev);
        for (const pid of ids) next.set(pid, map.get(pid) ?? placeholderCold(pid));
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [data, vg.startIndex, vg.endIndex, cache]);

  useEffect(() => {
    if (!selectedPid || cache.has(selectedPid)) return;
    let cancelled = false;
    void getColdRows([selectedPid]).then((map) => {
      if (cancelled) return;
      setCache((prev) => new Map(prev).set(selectedPid, map.get(selectedPid) ?? placeholderCold(selectedPid)));
    });
    return () => {
      cancelled = true;
    };
  }, [selectedPid, cache]);

  // 历史页里也按 400ms 停留记录复看，刷新 viewedAt，但不重排当前列表。
  useEffect(() => {
    if (!selectedPid) return;
    const t = window.setTimeout(() => recordView({ pid: selectedPid }), 400);
    return () => window.clearTimeout(t);
  }, [selectedPid]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (selectedPid) setSelectedPid(null);
      else props.onClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [selectedPid, props]);

  const selectedRow = selectedPid ? cache.get(selectedPid) : undefined;
  const total = data?.total ?? 0;

  return (
    <div class="mask" onClick={(e) => e.target === e.currentTarget && props.onClose()}>
      <div class="history-panel" onClick={(e) => e.stopPropagation()}>
        <div class="history-head">
          <b>🕘 浏览历史</b>
          <span class="stat">
            <b>{fmtNum(total)}</b>
            <span class="u">条 · 保留 365 天</span>
          </span>
          <div class="top-spacer" />
          <select
            class="select"
            value={range}
            onChange={(e) => setRange((e.target as HTMLSelectElement).value as 'all' | '7' | '30' | '90')}
          >
            <option value="all">全部（1 年内）</option>
            <option value="7">近 7 天</option>
            <option value="30">近 30 天</option>
            <option value="90">近 90 天</option>
          </select>
          <button
            class="btn sm"
            onClick={async () => {
              if (!window.confirm('清空全部浏览历史？此操作不可撤销。')) return;
              await clearViewHistory();
              setData({ pids: new Uint32Array(0), viewedAts: new Float64Array(0), total: 0 });
              setCache(new Map());
            }}
          >
            清空
          </button>
          <button class="btn sm ghost" onClick={props.onClose}>
            关闭
          </button>
        </div>
        <div class="note" style="margin:0;padding:8px 16px;border-bottom:1px solid var(--line)">
          只记录你在本画廊内停留观看的作品（400ms 以上），不会读取或同步 Pixiv 官方浏览历史；同一作品再次观看会刷新时间。
        </div>
        <div class="grid" ref={containerRef}>
          {data && data.total > 0 ? (
            <div class="grid-inner" style={{ height: `${vg.totalHeight}px` }}>
              {vg.slots.map((slot) => {
                const pid = data.pids[slot.index];
                const row = cache.get(pid);
                return (
                  <Card
                    key={pid}
                    slot={slot}
                    row={row}
                    imgH={vg.imgH}
                    selected={selectedPid === pid}
                    folded={0}
                    subText={row ? fmtRelative(data.viewedAts[slot.index]) : undefined}
                    onOpen={() => setSelectedPid(pid)}
                  />
                );
              })}
            </div>
          ) : (
            <div class="empty">
              <div class="box">
                <div class="big">🕘</div>
                <h2>{data ? '还没有浏览记录' : '正在读取浏览历史…'}</h2>
                <p>在画廊里点开作品并停留片刻，就会记录在这里；超过一年的记录会自动清除。</p>
              </div>
            </div>
          )}
        </div>
        {selectedRow ? (
          <DetailModal
            row={selectedRow}
            folded={0}
            onClose={() => setSelectedPid(null)}
            onBookmark={() => void props.onBookmark(selectedRow)}
            onBlock={() => void props.onBlock(selectedRow)}
          />
        ) : null}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Detail modal
// ---------------------------------------------------------------------------

function DetailModal(props: {
  row: WorkColdRow;
  folded: number;
  onClose: () => void;
  onBookmark: () => void;
  onBlock: () => void;
  onGroup?: () => void;
  onArtistGroup?: () => void;
  unenriched?: boolean;
}) {
  const { row, folded, onClose, onBookmark, onBlock, onGroup, onArtistGroup, unenriched } = props;
  const src = upgradeThumb(row.thumbUrl);
  return (
    <div class="mask" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div class="detail">
        <div class="view">{src ? <img src={src} alt="" /> : <div class="ph">NO IMAGE</div>}</div>
        <div class="info">
          <h3>{row.title}</h3>
          <div class="kv">
            <span>画师：<b>{row.userName || row.userId}</b></span>
            {unenriched ? (
              <span style="color:var(--warn)">
                收藏数：<b>未补全</b>（引擎 A 只抓了列表，不是 0 收藏；可在提示条用引擎 B 补全）
              </span>
            ) : (
              <span>收藏：<b>♥ {fmtNum(row.bookmarks)}</b>{row.views ? ` · 浏览 ${fmtNum(row.views)}` : ''}</span>
            )}
            <span>投稿：<b>{fmtDate(row.createdAt)}</b> · {row.width}×{row.height}</span>
            <span>
              类型：<b>{row.illustType === 2 ? '动图' : row.illustType === 1 ? '漫画' : '插画'}</b>
              {row.pageCount > 1 ? ` · ${row.pageCount} 页` : ''}
            </span>
            {folded > 0 ? <span>该画师在本集合还有 <b>{folded}</b> 件被折叠</span> : null}
            {row.isAI ? <span style="color:#ffd0a3">官方标记为 AI 作品</span> : null}
            {row.suspectedAI ? <span style="color:#ffd0a3">启发式判定疑似 AI</span> : null}
          </div>
          <div class="actions">
            <button class="btn primary" onClick={() => window.open(`https://www.pixiv.net/artworks/${row.id}`, '_blank', 'noopener')}>
              打开 Pixiv
            </button>
            <button class="btn" onClick={onBookmark}>
              {row.bookmarked ? '取消收藏' : '收藏'}
            </button>
            {onGroup ? (
              <button class="btn" onClick={onGroup}>
                📁 分组
              </button>
            ) : null}
            {onArtistGroup ? (
              <button class="btn" onClick={onArtistGroup}>
                👥 画师分组
              </button>
            ) : null}
            <button class="btn danger" onClick={onBlock}>
              拉黑画师
            </button>
            <button class="btn ghost" onClick={onClose}>
              关闭
            </button>
          </div>
          <div style="color:var(--dim);font-size:11px">
            PID {row.id} · 快捷键 ← → 切换，Enter 打开，Esc 关闭
          </div>
        </div>
      </div>
    </div>
  );
}
