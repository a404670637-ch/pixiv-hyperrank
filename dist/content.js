"use strict";
(() => {
  // src/types.ts
  function normalizeSearchQuery(raw) {
    return raw.replace(/　/g, " ").trim().replace(/\s+/g, " ");
  }

  // src/content/content.ts
  if (!window.__hyperrankLoaded) {
    window.__hyperrankLoaded = true;
    main();
  }
  function currentTarget() {
    const path = location.pathname;
    if (path === "/search" || path.startsWith("/search/")) {
      const p = new URLSearchParams(location.search);
      const raw = p.get("q") ?? p.get("word") ?? "";
      const name = normalizeSearchQuery(raw);
      if (!name) return null;
      const mode = p.get("s_mode");
      const searchTarget = mode === "s_tag_full" ? "exact" : mode === "s_tc" ? "title_caption" : "partial";
      return { kind: "tag", id: name, label: name, searchTarget };
    }
    const tag = /^\/tags\/([^/]+)/.exec(path);
    if (tag) {
      const name = decodeURIComponent(tag[1]);
      return { kind: "tag", id: name, label: name, searchTarget: "partial" };
    }
    const user = /^\/users\/(\d+)/.exec(path);
    if (user) {
      return { kind: "artist", id: user[1], label: `\u753B\u5E08 ${user[1]}` };
    }
    return null;
  }
  function main() {
    const host = document.createElement("div");
    host.id = "hyperrank-host";
    host.style.cssText = "position:fixed;top:74px;right:18px;z-index:2147483000;";
    const root = host.attachShadow({ mode: "open" });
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
    <button class="btn" title="\u7528\u672C\u5730\u5217\u5F0F\u5F15\u64CE\u5BF9\u8BE5 Tag/\u753B\u5E08\u505A\u514D\u4F1A\u5458\u4EBA\u6C14\u6392\u5E8F">
      <span class="bolt">\u26A1</span><span class="txt">HyperRank \u6392\u5E8F</span><span class="hint">\u514D\u4F1A\u5458</span>
    </button>
  `;
    const btn = root.querySelector(".btn");
    const txt = root.querySelector(".txt");
    const sync = () => {
      const target = currentTarget();
      if (!target) {
        host.style.display = "none";
        return;
      }
      host.style.display = "block";
      txt.textContent = target.kind === "tag" ? `HyperRank \u6392\u5E8F \xB7 ${truncate(target.label, 14)}` : "HyperRank \u6392\u5E8F \xB7 \u8BE5\u753B\u5E08";
    };
    btn.addEventListener("click", () => {
      if (!chrome.runtime?.id) return;
      const target = currentTarget();
      if (!target) return;
      btn.disabled = true;
      chrome.runtime.sendMessage({ type: "hr:open-gallery", collection: target }).catch(() => void 0).finally(() => {
        btn.disabled = false;
      });
    });
    const attach = () => {
      if (!document.body.contains(host)) document.body.appendChild(host);
      sync();
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", attach, { once: true });
    } else {
      attach();
    }
    let lastHref = location.href;
    setInterval(() => {
      if (location.href !== lastHref) {
        lastHref = location.href;
        sync();
      }
    }, 800);
    window.addEventListener("popstate", sync);
  }
  installRelay();
  function installRelay() {
    const w = window;
    if (w.__hyperrankRelayInstalled) return;
    w.__hyperrankRelayInstalled = true;
    if (!chrome.runtime?.id) return;
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      const m = msg;
      if (m?.__hyperrank === "ping") {
        sendResponse({ ok: true });
        return false;
      }
      if (m?.__hyperrank === "relay" && typeof m.path === "string") {
        void relay(m.path, m.init).then(
          (r) => sendResponse(r),
          (err) => sendResponse({ ok: false, status: 0, text: "", error: err?.message ?? String(err) })
        );
        return true;
      }
      return false;
    });
  }
  async function relay(path, init) {
    const headers = { Accept: "application/json, text/plain, */*" };
    if (init?.body) headers["Content-Type"] = "application/json";
    const token = document.querySelector('meta[name="csrf-token"]')?.getAttribute("content");
    if (token) headers["x-csrf-token"] = token;
    const url = new URL(path, location.origin);
    if (url.origin !== location.origin) throw new Error("relay \u53EA\u5141\u8BB8\u540C\u6E90\u8BF7\u6C42");
    const res = await fetch(url.toString(), {
      method: init?.method ?? "GET",
      headers,
      credentials: "include",
      body: init?.body,
      signal: AbortSignal.timeout(15e3)
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  }
  function truncate(s, n) {
    return s.length > n ? `${s.slice(0, n)}\u2026` : s;
  }
})();
