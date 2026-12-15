// Background Service Worker：消息总线、标签页/同源代理、OAuth、通知。
// 抓取逻辑不在这里（MV3 SW 会被回收），全部交给 offscreen document。

import { collectionKeyOf, type AuthState, type CollectionRef, type EngineBMode, type EngineKind, type HrRequest, type SyncAction } from '../types';
import type { TaskCheckpoint } from '../types';
import {
  deleteCollection as removeCollectionRecord,
  deleteTask,
  getCollections,
  getTask,
  listTasks,
  putTask,
} from '../storage/repo';
import { broadcast, getSettings, saveSettings } from '../storage/settings';
import { getValidTokens, PixivAppClient, exchangeAuthCode, refreshAccessToken, AuthRequiredError } from '../net/pixiv-app';
import { beginOAuth, looksLikeCallback, takeVerifier } from '../auth/oauth';
import { clearTokens, loadTokens, saveTokens, tokenHint } from '../auth/secure-store';
import { ensureBookmarkMirror, markBookmarkReadded, markBookmarkRemoved } from '../storage/bookmark-mirror';
import { ensureFollowingMirror } from '../storage/following';
import { extractAuthCode } from '../util/b64';

const OFFSCREEN_URL = 'offscreen.html';
const GALLERY_URL = 'gallery.html';

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    void openGallery();
  }
  void markStaleTasks();
});

chrome.runtime.onStartup.addListener(() => {
  void markStaleTasks();
});

async function markStaleTasks(): Promise<void> {
  const tasks = await listTasks();
  for (const t of tasks) {
    if (t.status === 'running' || t.status === 'queued') {
      t.status = 'paused';
      t.message = '浏览器已重启，任务已暂停（可继续）';
      t.updatedAt = Date.now();
      await putTask(t);
      broadcast({ type: 'hr:task-update', task: t });
    }
  }
}

chrome.action.onClicked.addListener(() => {
  void openGallery();
});

// ---------------------------------------------------------------------------
// 画廊 tab
// ---------------------------------------------------------------------------

async function openGallery(collection?: CollectionRef, engine?: EngineKind): Promise<void> {
  const base = chrome.runtime.getURL(GALLERY_URL);
  const url = new URL(base);
  if (collection) {
    url.searchParams.set('kind', collection.kind);
    url.searchParams.set('id', collection.id);
    url.searchParams.set('label', collection.label);
    if (collection.searchTarget) url.searchParams.set('target', collection.searchTarget);
  }
  if (engine) url.searchParams.set('engine', engine);

  const existing = await chrome.tabs.query({ url: `${base}*` });
  if (existing[0]?.id) {
    await chrome.tabs.update(existing[0].id, { url: url.toString(), active: true });
    if (existing[0].windowId) await chrome.windows.update(existing[0].windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: url.toString() });
  }
}

// ---------------------------------------------------------------------------
// offscreen 生命周期
// ---------------------------------------------------------------------------

async function ensureOffscreen(): Promise<void> {
  const has = await chrome.offscreen.hasDocument();
  if (has) return;
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: [chrome.offscreen.Reason.WORKERS],
      justification: '在后台运行 Pixiv 抓取调度器与列式索引 Web Worker，避免 MV3 Service Worker 30 秒休眠中断任务',
    });
  } catch (err) {
    if (!String(err).includes('Only a single offscreen')) throw err;
  }
  // 等 offscreen 的 message listener 就绪
  for (let i = 0; i < 20; i++) {
    await sleep(150);
    try {
      const ok = await chrome.runtime.sendMessage({ type: 'hr:offscreen-ping' });
      if (ok?.ok) return;
    } catch {
      // 继续等
    }
  }
}

async function sendToOffscreen<T>(message: unknown): Promise<T> {
  await ensureOffscreen();
  let lastErr: unknown = null;
  for (let i = 0; i < 10; i++) {
    try {
      const res = (await chrome.runtime.sendMessage(message)) as T | undefined;
      if (res) return res;
    } catch (err) {
      lastErr = err;
    }
    await sleep(200);
  }
  throw lastErr ?? new Error('offscreen 无响应');
}

// ---------------------------------------------------------------------------
// 同源代理：把请求转发到 pixiv 页面的 content script
// ---------------------------------------------------------------------------

let relayTabId: number | null = null;

async function findPixivTab(): Promise<number | null> {
  const tabs = await chrome.tabs.query({ url: 'https://www.pixiv.net/*' });
  // discarded / frozen 的标签页无法注入脚本或建立消息通道，直接跳过
  const usable = tabs.find(
    (t) => t.id !== undefined && !t.discarded && !(t as chrome.tabs.Tab & { frozen?: boolean }).frozen,
  );
  return usable?.id ?? null;
}

async function ensurePixivTab(): Promise<number> {
  if (relayTabId !== null) {
    try {
      const t = await chrome.tabs.get(relayTabId);
      if (t.discarded || (t as chrome.tabs.Tab & { frozen?: boolean }).frozen) relayTabId = null;
      else return relayTabId;
    } catch {
      relayTabId = null;
    }
  }
  const existing = await findPixivTab();
  if (existing !== null) {
    relayTabId = existing;
    return existing;
  }
  const settings = await getSettings();
  if (!settings.autoRelayTab) throw new Error('没有打开的 www.pixiv.net 标签页');
  const tab = await chrome.tabs.create({ url: 'https://www.pixiv.net/', active: false });
  if (tab.id === undefined) throw new Error('无法创建 pixiv 标签页');
  relayTabId = tab.id;
  // 等页面加载出 content script
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      const pong = await chrome.tabs.sendMessage(tab.id, { __hyperrank: 'ping' });
      if (pong?.ok) return tab.id;
    } catch {
      // 还没注入
    }
  }
  throw new Error('pixiv 页面加载超时（同源代理不可用）');
}

async function relayToPage(path: string, init?: { method?: string; body?: string }): Promise<{
  ok: boolean;
  status: number;
  text: string;
  error?: string;
}> {
  const tabId = await ensurePixivTab();
  let injected = false;
  let injectError = '';
  for (let i = 0; i < 6; i++) {
    try {
      const res = (await chrome.tabs.sendMessage(tabId, { __hyperrank: 'relay', path, init })) as
        | { ok: boolean; status: number; text: string; error?: string }
        | undefined;
      if (res) return res;
    } catch (err) {
      // 扩展安装/更新前就打开的 pixiv 标签页里没有 content script，手动注入一次
      if (!injected && i >= 1) {
        injected = true;
        try {
          await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'], world: 'ISOLATED' });
        } catch (e) {
          injectError = (e as Error)?.message ?? String(e);
        }
      }
      if (i === 5) {
        const msg = (err as Error).message;
        return {
          ok: false,
          status: 0,
          text: '',
          error: injectError ? `${msg}（注入 content.js 失败：${injectError}）` : msg,
        };
      }
    }
    await sleep(300);
  }
  return { ok: false, status: 0, text: '', error: '同源代理请求失败' };
}

// ---------------------------------------------------------------------------
// OAuth
// ---------------------------------------------------------------------------

let oauthTabId: number | null = null;

async function startOAuth(): Promise<{ url: string }> {
  const { url } = await beginOAuth();
  const tab = await chrome.tabs.create({ url, active: true });
  oauthTabId = tab.id ?? null;
  broadcast({ type: 'hr:oauth-status', status: { phase: 'waiting', message: '请在打开的页面完成 Pixiv 登录' } });
  return { url };
}

let callbackBusy = false;
let lastCallbackCode = '';

/** 关闭登录中转页（webRequest 与 tabs.onUpdated 可能拿到同一个 tab） */
async function closeLoginTab(tabId?: number): Promise<void> {
  const ids = new Set<number>();
  if (typeof tabId === 'number' && tabId >= 0) ids.add(tabId);
  if (oauthTabId !== null) ids.add(oauthTabId);
  oauthTabId = null;
  for (const id of ids) {
    try {
      await chrome.tabs.remove(id);
    } catch {
      // tab 已被用户关闭
    }
  }
}

async function handleCallbackUrl(url: string, tabId?: number): Promise<boolean> {
  if (!looksLikeCallback(url)) return false;
  const code = extractAuthCode(url);
  if (!code) return false;

  // webRequest + tabs.onUpdated + webNavigation 可能同时命中同一个回调，只换一次票
  if (callbackBusy || code === lastCallbackCode) {
    await closeLoginTab(tabId);
    return true;
  }
  callbackBusy = true;
  lastCallbackCode = code;
  try {
    const verifier = await takeVerifier();
    if (!verifier) {
      lastCallbackCode = '';
      broadcast({
        type: 'hr:oauth-status',
        status: { phase: 'error', message: '登录会话已过期：请重新点击授权，或直接粘贴 refresh_token' },
      });
      return true;
    }
    broadcast({ type: 'hr:oauth-status', status: { phase: 'exchanging', message: '正在换取 token…' } });
    try {
      const tokens = await exchangeAuthCode(code, verifier);
      await saveTokens(tokens);
      await pushAuthUpdate();
      broadcast({ type: 'hr:oauth-status', status: { phase: 'idle', message: '授权成功，引擎 B 已解锁' } });
      // 成功后才关闭空白中转页；失败时保留页面方便用户手动提取 URL
      await closeLoginTab(tabId);
    } catch (err) {
      lastCallbackCode = ''; // 允许用户重走一次授权
      broadcast({ type: 'hr:oauth-status', status: { phase: 'error', message: (err as Error).message } });
    }
    return true;
  } finally {
    callbackBusy = false;
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  const url = changeInfo.url;
  if (url && (url.startsWith('pixiv://') || url.includes('code='))) {
    void handleCallbackUrl(url, tabId);
  }
});

// Chrome 对未知协议通常不会真的导航，onUpdated 可能不触发；这里再兜两层
chrome.webNavigation?.onBeforeNavigate?.addListener((details) => {
  if (details.url.startsWith('pixiv://')) void handleCallbackUrl(details.url, details.tabId);
});

chrome.webNavigation?.onErrorOccurred?.addListener((details) => {
  if (details.url.startsWith('pixiv://')) void handleCallbackUrl(details.url, details.tabId);
});

// 关键修复：302 -> pixiv://account/login?code=... 会在导航层被 Chrome 静默取消，
// 所以分多层捕获，任何一层拿到 code 都能完成换票：
//   1) onHeadersReceived：直接读 302 的 Location 响应头（早于外部协议拦截，最稳）
//   2) onBeforeRedirect：常规重定向事件
//   3) webNavigation.onBeforeNavigate / onErrorOccurred：兜底 JS 跳转
//   4) content script（oauth-fallback.js）：兜底 200 HTML 内嵌跳转
const OAUTH_HOSTS = ['https://app-api.pixiv.net/*', 'https://accounts.pixiv.net/*', 'https://www.pixiv.net/*'];

chrome.webRequest.onHeadersReceived.addListener(
  (details): undefined => {
    const location = details.responseHeaders?.find((h) => h.name.toLowerCase() === 'location')?.value;
    const interesting =
      details.url.includes('/auth/pixiv/') ||
      details.url.includes('post-redirect') ||
      (details.statusCode >= 300 && details.statusCode < 400);
    if (interesting) {
      // 留在 service worker 控制台里，便于定位链路断在哪一步
      console.info(`[OAuth Trace] ${details.statusCode} ${details.method} ${details.url} -> Location: ${location ?? '(none)'}`);
    }
    if (location && extractAuthCode(location)) {
      void handleCallbackUrl(location, details.tabId);
    }
    return undefined;
  },
  { urls: OAUTH_HOSTS },
  ['responseHeaders', 'extraHeaders'],
);

chrome.webRequest.onBeforeRedirect.addListener(
  (details) => {
    const target = details.redirectUrl;
    if (!target || !target.startsWith('pixiv://account/login')) return;
    console.info(`[OAuth Trace] onBeforeRedirect ${details.url} -> ${target.slice(0, 60)}…`);
    void handleCallbackUrl(target, details.tabId);
  },
  { urls: OAUTH_HOSTS },
);

let lastAuthBackfillAt = 0;

async function pushAuthUpdate(): Promise<AuthState> {
  let tokens = await loadTokens();
  // 旧版 token 没存 userId：首次读取时刷新一次换票接口，回填账号信息（失败则保持旧状态）。
  // 5 分钟冷却，避免断网/5xx 时每次读 auth 都反复打 OAuth 接口。
  if (tokens && !tokens.userId && Date.now() - lastAuthBackfillAt > 300_000) {
    lastAuthBackfillAt = Date.now();
    try {
      const refreshed = await refreshAccessToken(tokens.refreshToken);
      refreshed.source = tokens.source;
      refreshed.userId = refreshed.userId ?? tokens.userId;
      refreshed.userName = refreshed.userName ?? tokens.userName;
      refreshed.userAccount = refreshed.userAccount ?? tokens.userAccount;
      await saveTokens(refreshed);
      tokens = refreshed;
    } catch {
      // 网络/授权失败时不阻塞画廊；等用户重新授权
    }
  }
  const auth: AuthState = tokens
    ? {
        authorized: true,
        tokenHint: tokenHint(tokens.refreshToken),
        expiresAt: tokens.expiresAt,
        source: tokens.source,
        userId: tokens.userId,
        userName: tokens.userName,
      }
    : { authorized: false, tokenHint: '', expiresAt: 0, source: null };
  broadcast({ type: 'hr:auth-update', auth });
  return auth;
}

// ---------------------------------------------------------------------------
// 任务
// ---------------------------------------------------------------------------

interface StartOptions {
  mode?: EngineBMode;
  action?: SyncAction;
  seed?: { headTs: number; floorDate: string; topPids: number[] };
  rescan?: boolean;
}

async function startTask(
  collection: CollectionRef,
  engineInput: EngineKind,
  opts: StartOptions = {},
): Promise<TaskCheckpoint> {
  let engine = engineInput;
  if (collection.kind === 'bookmarks' || collection.kind === 'follow_feed') {
    const tokens = await getValidTokens();
    if (!tokens.userId) throw new AuthRequiredError('无法获取 Pixiv 账号 ID，请重新授权引擎 B');
    if (String(collection.id) !== String(tokens.userId)) {
      throw new Error(collection.kind === 'bookmarks' ? '收藏夹仅支持当前已授权账号' : '关注新作仅支持当前已授权账号');
    }
    if (collection.kind === 'bookmarks') await ensureBookmarkMirror(Number(tokens.userId), tokens.userName);
    else await ensureFollowingMirror(Number(tokens.userId), tokens.userName);
    engine = 'app';
  }
  const key = collectionKeyOf(collection);
  const existing = await getTask(key);
  const now = Date.now();
  const nextMode: EngineBMode = opts.mode ?? existing?.mode ?? 'full';
  const modeChanged = existing ? nextMode !== (existing.mode ?? 'full') : false;
  const action: SyncAction = opts.action ?? existing?.syncAction ?? (opts.rescan ? 'full' : 'smart');
  const searchTarget = collection.searchTarget ?? existing?.searchTarget ?? 'partial';
  const seed = opts.seed;

  const seedFields = seed
    ? {
        verifiedHeadTs: existing?.verifiedHeadTs ?? seed.headTs,
        verifiedFloorDate: existing?.verifiedFloorDate ?? seed.floorDate,
        headAnchorPids: existing?.headAnchorPids?.length ? existing.headAnchorPids : seed.topPids,
      }
    : {
        verifiedHeadTs: existing?.verifiedHeadTs,
        verifiedFloorDate: existing?.verifiedFloorDate,
        headAnchorPids: existing?.headAnchorPids,
      };

  let task: TaskCheckpoint;

  if (!existing) {
    task = {
      key,
      kind: collection.kind,
      id: collection.id,
      label: collection.label,
      engine,
      searchTarget,
      mode: nextMode,
      syncAction: action,
      phase:
        collection.kind === 'bookmarks'
          ? action === 'full'
            ? 'full'
            : 'top'
          : action === 'backfill' || action === 'full'
            ? 'backfill'
            : 'top',
      ...seedFields,
      historyExhausted: false,
      lastHotRefreshAt: 0,
      phaseIndex: 0,
      lastSeenDate: undefined,
      incremental: false,
      status: 'queued',
      stage: 'listing',
      cursorDate: action === 'top' ? null : seedFields.verifiedFloorDate ?? null,
      offset: 0,
      scanned: 0,
      stored: 0,
      lastTopPid: 0,
      startedAt: now,
      updatedAt: now,
    };
  } else if (opts.rescan || action === 'full') {
    // 完整重扫：清空连续覆盖带，保留已入库作品（PID 去重）
    task = {
      ...existing,
      engine,
      searchTarget,
      mode: nextMode,
      syncAction: 'full',
      phase: 'backfill',
      verifiedHeadTs: undefined,
      verifiedFloorDate: undefined,
      headAnchorPids: undefined,
      historyExhausted: false,
      lastHotRefreshAt: 0,
      incremental: false,
      status: 'queued',
      stage: 'listing',
      cursorDate: null,
      offset: 0,
      phaseIndex: 0,
      lastSeenDate: undefined,
      scanned: 0,
      stored: existing.stored,
      message: '完整重扫…',
      updatedAt: now,
    };
  } else if (existing.status === 'paused' || existing.status === 'error' || existing.status === 'cancelled') {
    // 继续：保留阶段、游标与 offset
    task = {
      ...existing,
      engine,
      searchTarget,
      mode: nextMode,
      ...(collection.kind === 'bookmarks' || collection.kind === 'follow_feed' ? { syncAction: action } : {}),
      ...seedFields,
      incremental: false,
      status: 'queued',
      message: modeChanged ? '切换模式，重新开始…' : '继续任务…',
      ...(modeChanged ? { phaseIndex: 0, cursorDate: null, offset: 0 } : {}),
      updatedAt: now,
    };
  } else {
    // 已完成的集合：开始新的同步动作
    const phase: 'top' | 'backfill' =
      collection.kind === 'bookmarks' ? 'top' : action === 'backfill' ? 'backfill' : 'top';
    task = {
      ...existing,
      engine,
      searchTarget,
      mode: nextMode,
      syncAction: action,
      phase,
      ...seedFields,
      historyExhausted: existing.historyExhausted ?? false,
      incremental: false,
      status: 'queued',
      stage: 'listing',
      cursorDate: phase === 'top' ? null : seedFields.verifiedFloorDate ?? null,
      offset: 0,
      phaseIndex: 0,
      lastSeenDate: undefined,
      scanned: 0,
      stored: existing.stored,
      lastTopPid: existing.lastTopPid,
      message:
        collection.kind === 'bookmarks'
          ? action === 'top'
            ? '追新收藏夹…'
            : '同步收藏夹…'
          : action === 'top'
            ? '仅追新…'
            : action === 'backfill'
              ? '继续深挖历史…'
              : '智能同步…',
      updatedAt: now,
    };
  }

  task.pauseReason = undefined;
  await putTask(task);
  broadcast({ type: 'hr:task-update', task });
  await sendToOffscreen({ type: 'hr:run-task', task });
  return task;
}

// ---------------------------------------------------------------------------
// 消息总线
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((raw: unknown, sender, sendResponse) => {
  // 兜底 content script 扫到了 200 HTML 里的 pixiv:// 回调
  const fromContent = raw as { type?: string; code?: string };
  if (fromContent?.type === 'OAUTH_CODE_FROM_CONTENT' && typeof fromContent.code === 'string') {
    void handleCallbackUrl(`pixiv://account/login?code=${encodeURIComponent(fromContent.code)}`, sender.tab?.id);
    return false;
  }

  const msg = raw as HrRequest & { type: string };
  if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('hr:')) return false;

  const reply = (promise: Promise<unknown>) => {
    promise.then((data) => sendResponse({ ok: true, data })).catch((err) => sendResponse({ ok: false, error: (err as Error).message }));
    return true;
  };

  switch (msg.type) {
    case 'hr:open-gallery':
      return reply(openGallery(msg.collection, msg.engine));
    case 'hr:start-task':
      return reply(
        startTask(msg.collection, msg.engine, {
          mode: msg.mode,
          action: msg.action,
          seed: msg.seed,
          rescan: msg.rescan,
        }),
      );
    case 'hr:pause-task':
      return reply(sendToOffscreen({ type: 'hr:task-control', action: 'pause', key: msg.key }));
    case 'hr:resume-task':
      return reply(sendToOffscreen({ type: 'hr:task-control', action: 'resume', key: msg.key }));
    case 'hr:cancel-task':
      return reply(sendToOffscreen({ type: 'hr:task-control', action: 'cancel', key: msg.key }));
    case 'hr:get-tasks':
      return reply(listTasks());
    case 'hr:task-list':
      return reply(listTasks());
    case 'hr:get-collections':
      return reply(getCollections());
    case 'hr:get-settings':
      return reply(getSettings());
    case 'hr:save-settings':
      return reply(saveSettings(msg.settings));
    case 'hr:get-auth':
      return reply(pushAuthUpdate());
    case 'hr:start-oauth':
      return reply(startOAuth());
    case 'hr:submit-callback':
      return reply(
        (async () => {
          const done = await handleCallbackUrl(msg.url);
          if (!done) throw new Error('没有从这段文本里解析出 code');
          return { ok: true };
        })(),
      );
    case 'hr:save-refresh-token':
      return reply(
        (async () => {
          const token = msg.token.trim();
          if (!token) throw new Error('refresh_token 为空');
          const tokens = await refreshAccessToken(token);
          tokens.source = 'manual';
          await saveTokens(tokens);
          const auth = await pushAuthUpdate();
          broadcast({ type: 'hr:oauth-status', status: { phase: 'idle', message: 'refresh_token 已保存' } });
          return auth;
        })(),
      );
    case 'hr:logout':
      return reply(
        (async () => {
          await clearTokens();
          return pushAuthUpdate();
        })(),
      );
    case 'hr:bookmark':
      return reply(
        (async () => {
          const tokens = await getValidTokens();
          const client = new PixivAppClient(tokens);
          if (msg.bookmarked) await client.bookmarkAdd(msg.illustId);
          else await client.bookmarkDelete(msg.illustId);
          // 同步本地收藏夹镜像的 removedPids：取消收藏立即隐藏，重新收藏恢复可见。
          if (tokens.userId) {
            const uid = Number(tokens.userId);
            if (Number.isFinite(uid) && uid > 0) {
              if (msg.bookmarked) await markBookmarkReadded(uid, msg.illustId);
              else await markBookmarkRemoved(uid, msg.illustId);
              broadcast({ type: 'hr:bookmark-mirror-update', userId: uid });
            }
          }
          return { ok: true };
        })(),
      );
    case 'hr:relay-fetch':
      return reply(relayToPage(msg.path, msg.init));
    case 'hr:notify':
      return reply(notify(msg.title, msg.message));
    case 'hr:ensure-offscreen':
      return reply(ensureOffscreen());
    case 'hr:delete-collection':
      return reply(
        (async () => {
          try {
            await sendToOffscreen({ type: 'hr:task-control', action: 'cancel', key: msg.key });
          } catch {
            // offscreen 可能没启动
          }
          await removeCollectionRecord(msg.key);
          await deleteTask(msg.key);
        })(),
      );
    default:
      return false;
  }
});

async function notify(title: string, message: string): Promise<void> {
  try {
    await chrome.notifications.create({
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title,
      message,
      priority: 0,
    });
  } catch {
    // 通知失败不应影响任务
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// 启动时确保认证状态可见
void pushAuthUpdate();
