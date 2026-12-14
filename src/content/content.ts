// Content script：只做两件事
// 1) 在 /tags/* 与 /users/* 页面注入「用 HyperRank 打开」按钮
// 2) 作为同源代理，替扩展后台请求 www.pixiv.net 的 ajax 接口（自动带登录 Cookie）

import { normalizeSearchQuery, type CollectionRef } from '../types';

declare global {
  interface Window {
    __hyperrankLoaded?: boolean;
  }
}

if (!window.__hyperrankLoaded) {
  window.__hyperrankLoaded = true;
  main();
}

function currentTarget(): CollectionRef | null {
  const path = location.pathname;
  // Pixiv 的 SPA 搜索页：/search?q=...&s_mode=s_tag|s_tag_full|s_tc（也兼容老参数 word）
  if (path === '/search' || path.startsWith('/search/')) {
    const p = new URLSearchParams(location.search);
    const raw = p.get('q') ?? p.get('word') ?? '';
    const name = normalizeSearchQuery(raw);
    if (!name) return null;
    const mode = p.get('s_mode');
    const searchTarget = mode === 's_tag_full' ? 'exact' : mode === 's_tc' ? 'title_caption' : 'partial';
    return { kind: 'tag', id: name, label: name, searchTarget };
  }
  const tag = /^\/tags\/([^/]+)/.exec(path);
  if (tag) {
    const name = decodeURIComponent(tag[1]);
    return { kind: 'tag', id: name, label: name, searchTarget: 'partial' };
  }
  const user = /^\/users\/(\d+)/.exec(path);
  if (user) {
    return { kind: 'artist', id: user[1], label: `画师 ${user[1]}` };
  }
  return null;
}

function main(): void {
  const host = document.createElement('div');
  host.id = 'hyperrank-host';
  host.style.cssText = 'position:fixed;top:74px;right:18px;z-index:2147483000;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>
      :host { all: initial; }
      .btn {
        display: inline-flex; align-items: center; gap: 6px;
        font: 600 13px/1.2 "Helvetica Neue", "PingFang SC", "Microsoft YaHei", sans-serif;
        color: #0b3b5c; background: #ffffff;
        border: 1px solid rgba(0, 145, 255, .28);
        border-radius: 999px; padding: 8px 14px;
        box-shadow: 0 4px 14px rgba(0, 90, 160, .16);
        cursor: pointer; user-select: none;
        transition: transform .12s ease, box-shadow .12s ease, background .12s ease;
      }
      .btn:hover { transform: translateY(-1px); box-shadow: 0 8px 20px rgba(0, 90, 160, .22); background: #f5fbff; }
      .btn:active { transform: translateY(0); }
      .bolt { font-size: 14px; }
      .hint { margin-left: 2px; font-weight: 500; color: #4a6b82; font-size: 11px; }
      @media (prefers-color-scheme: dark) {
        .btn { background: #1f2733; color: #cfe9ff; border-color: rgba(90, 180, 255, .35); box-shadow: 0 4px 14px rgba(0,0,0,.4); }
        .btn:hover { background: #263142; }
        .hint { color: #8ba6bd; }
      }
    </style>
    <button class="btn" title="用本地列式引擎对该 Tag/画师做免会员人气排序">
      <span class="bolt">⚡</span><span class="txt">HyperRank 排序</span><span class="hint">免会员</span>
    </button>
  `;
  const btn = root.querySelector<HTMLButtonElement>('.btn')!;
  const txt = root.querySelector<HTMLElement>('.txt')!;

  const sync = () => {
    const target = currentTarget();
    if (!target) {
      host.style.display = 'none';
      return;
    }
    host.style.display = 'block';
    txt.textContent = target.kind === 'tag' ? `HyperRank 排序 · ${truncate(target.label, 14)}` : 'HyperRank 排序 · 该画师';
  };

  btn.addEventListener('click', () => {
    if (!chrome.runtime?.id) return;
    const target = currentTarget();
    if (!target) return;
    btn.disabled = true;
    chrome.runtime
      .sendMessage({ type: 'hr:open-gallery', collection: target })
      .catch(() => undefined)
      .finally(() => {
        btn.disabled = false;
      });
  });

  const attach = () => {
    if (!document.body.contains(host)) document.body.appendChild(host);
    sync();
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', attach, { once: true });
  } else {
    attach();
  }

  // Pixiv 是 SPA：监听地址变化
  let lastHref = location.href;
  setInterval(() => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      sync();
    }
  }, 800);
  window.addEventListener('popstate', sync);

}

// 同源代理监听器独立于页面按钮：即使 UI 已经在旧 world 里初始化过，重新注入
// content.js 时也一定能把 relay 通道重新挂上（扩展刷新后旧标签页无需手动刷新）。
installRelay();

function installRelay(): void {
  const w = window as unknown as { __hyperrankRelayInstalled?: boolean };
  if (w.__hyperrankRelayInstalled) return;
  w.__hyperrankRelayInstalled = true;
  if (!chrome.runtime?.id) return;
  chrome.runtime.onMessage.addListener((msg: unknown, _sender, sendResponse) => {
    const m = msg as { __hyperrank?: string; path?: string; init?: { method?: string; body?: string } };
    if (m?.__hyperrank === 'ping') {
      sendResponse({ ok: true });
      return false;
    }
    if (m?.__hyperrank === 'relay' && typeof m.path === 'string') {
      void relay(m.path, m.init).then(
        (r) => sendResponse(r),
        (err) => sendResponse({ ok: false, status: 0, text: '', error: (err as Error)?.message ?? String(err) }),
      );
      return true;
    }
    return false;
  });
}

async function relay(
  path: string,
  init?: { method?: string; body?: string },
): Promise<{ ok: boolean; status: number; text: string }> {
  const headers: Record<string, string> = { Accept: 'application/json, text/plain, */*' };
  if (init?.body) headers['Content-Type'] = 'application/json';
  const token = document.querySelector('meta[name="csrf-token"]')?.getAttribute('content');
  if (token) headers['x-csrf-token'] = token;

  const url = new URL(path, location.origin);
  if (url.origin !== location.origin) throw new Error('relay 只允许同源请求');
  const res = await fetch(url.toString(), {
    method: init?.method ?? 'GET',
    headers,
    credentials: 'include',
    body: init?.body,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  return { ok: res.ok, status: res.status, text };
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
