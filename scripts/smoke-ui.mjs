// UI 端到端冒烟：往扩展的 IndexedDB 里塞一个 500 条的假快照，
// 重新打开 gallery，验证 Worker 载入、查询、虚拟网格与卡片渲染都正常。
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const DIST = resolve('dist');
const PORT = 9334;
const profile = mkdtempSync(join(tmpdir(), 'hr-ui-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.error('[ui-smoke] 看门狗超时'); process.exit(2); }, 100000).unref();

const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--disable-background-networking', '--enable-unsafe-extension-debugging',
  `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, 'about:blank',
], { stdio: 'ignore' });

function connect(url) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(url);
    const pending = new Map();
    const listeners = [];
    let seq = 0;
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.method) for (const fn of listeners) fn(m);
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) p.j(new Error(m.error.message));
        else p.r(m.result);
      }
    };
    ws.onopen = () => res({
      send(method, params = {}) {
        const id = ++seq;
        return new Promise((r, j) => {
          pending.set(id, { r, j });
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      onEvent(fn) { listeners.push(fn); },
      close() { ws.close(); },
    });
    ws.onerror = () => rej(new Error('websocket error'));
  });
}

async function list() {
  const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
  return r.json();
}

async function waitFor(fn, ms, label) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < ms) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await sleep(300);
  }
  throw new Error(`timeout: ${label}${last ? ` (${last.message})` : ''}`);
}

const seedScript = `(async () => {
  const N = 500;
  const ids = new Uint32Array(N), users = new Uint32Array(N), bm = new Uint32Array(N);
  const views = new Uint32Array(N), created = new Uint32Array(N);
  const w = new Uint16Array(N), h = new Uint16Array(N), pc = new Uint16Array(N), flags = new Uint8Array(N);
  const now = Math.floor(Date.now() / 1000);
  for (let i = 0; i < N; i++) {
    ids[i] = 900000 + i; users[i] = 1 + (i % 20); bm[i] = (i * 37) % 5000;
    views[i] = bm[i] * 9 + 100; created[i] = now - i * 3600;
    w[i] = 800 + (i % 4) * 100; h[i] = 600 + (i % 3) * 200; pc[i] = i % 5 === 0 ? 12 : 1;
    flags[i] =
      (i % 17 === 0 ? 1 : 0) |
      (i % 23 === 0 ? 4 : 0) |
      (i % 11 === 0 ? 8 : 0) |
      (i === 1 ? 64 : 0); // 一条“引擎 A 未补全收藏数”记录
  }
  const snap = new ArrayBuffer(12 + N * 28);
  const hdr = new Uint32Array(snap, 0, 3); hdr[0] = 0x50585343; hdr[1] = 1; hdr[2] = N;
  let off = 12;
  for (const arr of [ids, users, bm, views, created]) { new Uint32Array(snap, off, N).set(arr); off += N * 4; }
  for (const arr of [w, h, pc]) { new Uint16Array(snap, off, N).set(arr); off += N * 2; }
  new Uint8Array(snap, off, N).set(flags);

  const enc = new TextEncoder();
  const names = ['demo', 'even', 'odd'];
  let dbytes = 12; for (const n of names) dbytes += 4 + enc.encode(n).length;
  const dict = new ArrayBuffer(dbytes);
  const dh = new Uint32Array(dict, 0, 3); dh[0] = 0x50585444; dh[1] = 1; dh[2] = names.length;
  let doff = 12;
  for (const n of names) { const e = enc.encode(n); new DataView(dict).setUint32(doff, e.length, true); doff += 4; new Uint8Array(dict, doff, e.length).set(e); doff += e.length; }

  const lists = [Array.from({length:N},(_,i)=>i), Array.from({length:N},(_,i)=>i).filter(i=>i%2===0), Array.from({length:N},(_,i)=>i).filter(i=>i%2===1)];
  let ibytes = 12; for (const l of lists) ibytes += 8 + l.length * 4;
  const idx = new ArrayBuffer(ibytes);
  const ih = new Uint32Array(idx, 0, 3); ih[0] = 0x50585449; ih[1] = 1; ih[2] = lists.length;
  const iu = new Uint32Array(idx); let cur = 3;
  lists.forEach((l, t) => { iu[cur++] = t; iu[cur++] = l.length; iu.set(l, cur); cur += l.length; });

  // 50 条只存在于 WAL 的增量（测试快照+WAL 回放路径）
  const WALN = 50;
  const walRows = [];
  let walBytes = 12;
  for (let k = 0; k < WALN; k++) {
    const tags = [{ name: 'demo', aliases: ['演示'] }, { name: k % 2 === 0 ? 'even' : 'odd', aliases: [] }];
    let sz = 29;
    for (const t of tags) { sz += 2 + enc.encode(t.name).length + 1; for (const a of t.aliases) sz += 2 + enc.encode(a).length; }
    walBytes += sz;
    walRows.push({ id: 900500 + k, userId: 1 + (k % 20), bm: 90000 + k * 3, views: (90000 + k * 3) * 9,
      created: now - (N + k) * 3600, w: 1200, h: 900, pc: 1, flags: 0, tags });
  }
  const wal = new ArrayBuffer(walBytes);
  const wdv = new DataView(wal);
  const wh = new Uint32Array(wal, 0, 3); wh[0] = 0x5058574c; wh[1] = 1; wh[2] = WALN;
  let wo = 12;
  for (const r of walRows) {
    wdv.setUint32(wo, r.id, true); wo += 4;
    wdv.setUint32(wo, r.userId, true); wo += 4;
    wdv.setUint32(wo, r.bm, true); wo += 4;
    wdv.setUint32(wo, r.views, true); wo += 4;
    wdv.setUint32(wo, r.created, true); wo += 4;
    wdv.setUint16(wo, r.w, true); wo += 2;
    wdv.setUint16(wo, r.h, true); wo += 2;
    wdv.setUint16(wo, r.pc, true); wo += 2;
    wdv.setUint8(wo, r.flags); wo += 1;
    wdv.setUint16(wo, r.tags.length, true); wo += 2;
    for (const t of r.tags) {
      const nb = enc.encode(t.name); wdv.setUint16(wo, nb.length, true); wo += 2;
      new Uint8Array(wal, wo, nb.length).set(nb); wo += nb.length;
      wdv.setUint8(wo, t.aliases.length); wo += 1;
      for (const a of t.aliases) {
        const ab = enc.encode(a); wdv.setUint16(wo, ab.length, true); wo += 2;
        new Uint8Array(wal, wo, ab.length).set(ab); wo += ab.length;
      }
    }
  }

  const db = await new Promise((res, rej) => {
    const r = indexedDB.open('pixiv-hyperrank', 3);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('view_history')) {
        const st = d.createObjectStore('view_history', { keyPath: 'pid' });
        st.createIndex('by_viewedAt', 'viewedAt');
      }
    };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const tx = db.transaction(['snapshot_parts','wal','works_cold','collections','tasks'], 'readwrite');
  const sp = tx.objectStore('snapshot_parts');
  const nowMs = Date.now();
  sp.put({ key:'tag:demo|hot', collectionKey:'tag:demo', part:'hot', data:snap, updatedAt:nowMs });
  sp.put({ key:'tag:demo|dict', collectionKey:'tag:demo', part:'dict', data:dict, updatedAt:nowMs });
  sp.put({ key:'tag:demo|index', collectionKey:'tag:demo', part:'index', data:idx, updatedAt:nowMs });
  sp.put({ key:'tag:demo|meta', collectionKey:'tag:demo', part:'meta', count:N, engines:['web'], updatedAt:nowMs });
  tx.objectStore('wal').add({ collectionKey:'tag:demo', data:wal, count:WALN, createdAt:nowMs });
  const cold = tx.objectStore('works_cold');
  for (let i = 0; i < N; i++) {
    cold.put({ id:ids[i], userId:users[i], userName:'artist'+(users[i]%20), title:'测试作品 '+i,
      thumbUrl:'', width:w[i], height:h[i], pageCount:pc[i], illustType:0, xRestrict:(flags[i]&4)?1:0,
      isAI:!!(flags[i]&1), suspectedAI:false, bookmarked:!!(flags[i]&8), createdAt:created[i],
      bookmarks:bm[i], views:views[i], tagIds:[0, (i%2===0)?1:2] });
  }
  for (let k = 0; k < WALN; k++) {
    const r = walRows[k];
    cold.put({ id:r.id, userId:r.userId, userName:'artist'+(r.userId%20), title:'增量作品 '+r.id,
      thumbUrl:'', width:r.w, height:r.h, pageCount:r.pc, illustType:0, xRestrict:0,
      isAI:false, suspectedAI:false, bookmarked:false, createdAt:r.created,
      bookmarks:r.bm, views:r.views, tagIds:[0, (k%2===0)?1:2] });
  }
  tx.objectStore('collections').put({ key:'tag:demo', kind:'tag', id:'demo', label:'Demo', count:N+WALN, engines:['web'], updatedAt:nowMs });
  // 收藏夹镜像集合（与 demo 共用同一份作品数据，验证 scope/分组过滤）
  sp.put({ key:'bookmarks:777|hot', collectionKey:'bookmarks:777', part:'hot', data:snap, updatedAt:nowMs });
  sp.put({ key:'bookmarks:777|dict', collectionKey:'bookmarks:777', part:'dict', data:dict, updatedAt:nowMs });
  sp.put({ key:'bookmarks:777|index', collectionKey:'bookmarks:777', part:'index', data:idx, updatedAt:nowMs });
  sp.put({ key:'bookmarks:777|meta', collectionKey:'bookmarks:777', part:'meta', count:N, engines:['app'], updatedAt:nowMs });
  tx.objectStore('wal').add({ collectionKey:'bookmarks:777', data:wal, count:WALN, createdAt:nowMs });
  tx.objectStore('collections').put({ key:'bookmarks:777', kind:'bookmarks', id:'777', label:'我的收藏夹 (测试)', count:N+WALN, engines:['app'], updatedAt:nowMs - 5000 });
  // 关注新作集合（同样复用作品数据，验证画师 scope/画师分组）
  sp.put({ key:'follow_feed:777|hot', collectionKey:'follow_feed:777', part:'hot', data:snap, updatedAt:nowMs });
  sp.put({ key:'follow_feed:777|dict', collectionKey:'follow_feed:777', part:'dict', data:dict, updatedAt:nowMs });
  sp.put({ key:'follow_feed:777|index', collectionKey:'follow_feed:777', part:'index', data:idx, updatedAt:nowMs });
  sp.put({ key:'follow_feed:777|meta', collectionKey:'follow_feed:777', part:'meta', count:N, engines:['app'], updatedAt:nowMs });
  tx.objectStore('wal').add({ collectionKey:'follow_feed:777', data:wal, count:WALN, createdAt:nowMs });
  tx.objectStore('collections').put({ key:'follow_feed:777', kind:'follow_feed', id:'777', label:'关注新作 (测试)', count:N+WALN, engines:['app'], updatedAt:nowMs - 6000 });
  tx.objectStore('tasks').put({ key:'tag:demo', kind:'tag', id:'demo', label:'Demo', engine:'app', status:'paused', stage:'listing',
    cursorDate:'2018-01-01', offset:0, scanned:0, stored:N+WALN, lastTopPid:0, startedAt:nowMs, updatedAt:nowMs,
    message:'已达集合上限 300,000 条（库内 550）', pauseReason:'limit_reached' });
  await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  const mtx = db.transaction('meta', 'readwrite');
  mtx.objectStore('meta').put({
    key: 'muteRules',
    value: { version: 1, enabled: true, tags: [], keywords: [], users: [{ userId: 99999, userName: '测试画师', addedAt: nowMs }] },
    updatedAt: nowMs,
  });
  mtx.objectStore('meta').put({
    key: 'searchHistory',
    value: { version: 1, items: [
      { key: 'tag:demo', kind: 'tag', rawQuery: 'demo', normalizedQuery: 'demo', searchTarget: 'partial', label: 'Demo', lastUsedAt: nowMs - 1000, useCount: 3 },
      { key: 'tag:neverbuilt::exact', kind: 'tag', rawQuery: 'neverbuilt', normalizedQuery: 'neverbuilt', searchTarget: 'exact', label: 'neverbuilt · 完全一致', lastUsedAt: nowMs - 2000, useCount: 1 },
      { key: 'artist:12345', kind: 'artist', rawQuery: '12345', normalizedQuery: '12345', label: '画师 12345', lastUsedAt: nowMs - 3000, useCount: 2 },
    ] },
    updatedAt: nowMs,
  });
  mtx.objectStore('meta').put({
    key: 'filterPresets',
    value: { version: 1, items: [
      { id: 'p_demo', name: '全部 demo', filter: { sortMode: 'bookmarks', hideAI: false, hideSuspectedAI: false, hideBookmarked: false, r18Mode: 'all', minBookmarks: 0, minWidth: 0, minHeight: 0, orientation: 'all', singlePageOnly: false, maxPerArtist: 0, tagMatchMode: 'exact', dateSpec: { kind: 'none' }, includeTags: [{ pattern: 'demo', mode: 'exact' }], excludeTags: [] }, createdAt: nowMs, updatedAt: nowMs },
      { id: 'p_missing', name: '缺失标签', filter: { sortMode: 'bookmarks', hideAI: false, hideSuspectedAI: false, hideBookmarked: false, r18Mode: 'all', minBookmarks: 0, minWidth: 0, minHeight: 0, orientation: 'all', singlePageOnly: false, maxPerArtist: 0, tagMatchMode: 'exact', dateSpec: { kind: 'none' }, includeTags: [{ pattern: 'zzz_missing', mode: 'exact' }], excludeTags: [] }, createdAt: nowMs - 1, updatedAt: nowMs - 1 },
    ] },
    updatedAt: nowMs,
  });
  await new Promise((res, rej) => { mtx.oncomplete = res; mtx.onerror = () => rej(mtx.error); });
  const bmtx = db.transaction('meta', 'readwrite');
  bmtx.objectStore('meta').put({
    key: 'bookmarkMirrors',
    value: { version: 1, byUser: { '777': {
      userId: 777, userName: '测试', includePrivate: true,
      publicStream: { cursor: null, exhausted: false, headAnchorPids: [] },
      privateStream: { cursor: null, exhausted: false, headAnchorPids: [] },
      privatePids: [900001, 900003, 900005], removedPids: [900004],
      lastTopSyncedAt: nowMs, lastFullReconciledAt: 0,
    } } },
    updatedAt: nowMs,
  });
  bmtx.objectStore('meta').put({
    key: 'bookmarkGroups',
    value: { version: 1, byUser: { '777': [
      { id: 'g1', name: '背景', pids: [900000, 900001, 900002], createdAt: nowMs, updatedAt: nowMs },
    ] } },
    updatedAt: nowMs,
  });
  bmtx.objectStore('meta').put({
    key: 'followingMirrors',
    value: { version: 1, byUser: { '777': {
      userId: 777, userName: '测试', includePrivate: true, lastSyncedAt: nowMs,
      artists: [
        { userId: 2, userName: '画师2', restrict: 'public', orderIndex: 0, firstSeenAt: nowMs },
        { userId: 4, userName: '画师4', restrict: 'public', orderIndex: 1, firstSeenAt: nowMs },
        { userId: 6, userName: '画师6', restrict: 'public', orderIndex: 2, firstSeenAt: nowMs },
        { userId: 8, userName: '画师8', restrict: 'public', orderIndex: 3, firstSeenAt: nowMs },
        { userId: 10, userName: '画师10', restrict: 'private', orderIndex: 4, firstSeenAt: nowMs },
        { userId: 12, userName: '画师12', restrict: 'private', orderIndex: 5, firstSeenAt: nowMs },
        { userId: 14, userName: '画师14', restrict: 'public', orderIndex: 6, firstSeenAt: nowMs, unfollowedAt: nowMs },
      ],
      feedState: { verifiedHeadTs: Math.floor(nowMs / 1000) - 3600, headAnchorPids: [900000], lastSyncedAt: nowMs, lastFullRefreshAt: 0, pendingOffset: null, pendingHeadTs: null, pendingHeadPids: [] },
    } } },
    updatedAt: nowMs,
  });
  bmtx.objectStore('meta').put({
    key: 'artistGroups',
    value: { version: 1, byUser: { '777': [
      { id: 'ag1', name: '画师组', userIds: [2, 10, 14], createdAt: nowMs, updatedAt: nowMs },
    ] } },
    updatedAt: nowMs,
  });
  await new Promise((res, rej) => { bmtx.oncomplete = res; bmtx.onerror = () => rej(bmtx.error); });
  const vtx = db.transaction('view_history', 'readwrite');
  vtx.objectStore('view_history').put({ pid: 900000, viewedAt: nowMs - 5 * 60_000, viewCount: 3, sourceCollectionKey: 'tag:demo' });
  vtx.objectStore('view_history').put({ pid: 900001, viewedAt: nowMs - 26 * 3600_000, viewCount: 1, sourceCollectionKey: 'tag:demo' });
  vtx.objectStore('view_history').put({ pid: 900549, viewedAt: nowMs - 3 * 86400_000, viewCount: 2, sourceCollectionKey: 'tag:demo' });
  await new Promise((res, rej) => { vtx.oncomplete = res; vtx.onerror = () => rej(vtx.error); });
  db.close();
  return 'seeded';
})().catch((e) => ({ error: String((e && e.stack) || e) }))`;

try {
  console.log('[step] 启动 Chrome');
  const version = await waitFor(async () => { try { return await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json(); } catch { return null; } }, 15000, 'cdp');
  console.log('[step] CDP 就绪', version['Browser']);
  const browser = await connect(version.webSocketDebuggerUrl);
  console.log('[step] 已连接浏览器');
  const { id: extId } = await browser.send('Extensions.loadUnpacked', { path: DIST });
  console.log('[step] 扩展已加载', extId);

  console.log('[step] 打开 gallery');
  const target = await browser.send('Target.createTarget', { url: `chrome-extension://${extId}/gallery.html` });
  const t = await waitFor(async () => (await list()).find((x) => x.id === target.targetId), 10000, 'page');
  const page = await connect(t.webSocketDebuggerUrl);
  const errs = [];
  page.onEvent((m) => {
    if (m.method === 'Runtime.exceptionThrown') errs.push(m.params.exceptionDetails.text + ' ' + (m.params.exceptionDetails.exception?.description ?? ''));
  });
  await page.send('Runtime.enable');
  await sleep(1200);

  console.log('[step] 注入种子数据…');
  const seed = await page.send('Runtime.evaluate', { expression: seedScript, awaitPromise: true, returnByValue: true });
  console.log('[seed]', JSON.stringify(seed.result.value), seed.exceptionDetails?.text ?? '');

  // 重新加载，让 gallery 读取 IDB
  await page.send('Page.enable');
  await page.send('Page.reload');
  await sleep(1600);

  const check = await page.send('Runtime.evaluate', {
    expression: `(async () => {
      const before = document.querySelectorAll('.card').length;
      // 先点开一张作品并停留 700ms，验证“观看”会写入 view_history
      const cards = [...document.querySelectorAll('.card')];
      cards[1]?.click();
      await new Promise((r) => setTimeout(r, 900));
      const close = [...document.querySelectorAll('.detail button')].find((b) => b.textContent.includes('关闭'));
      close?.click();
      await new Promise((r) => setTimeout(r, 300));
      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('浏览历史'));
      btn?.click();
      await new Promise((r) => setTimeout(r, 1000));
      const panel = document.querySelector('.history-panel');
      const closeHist = panel ? [...panel.querySelectorAll('button')].find((b) => b.textContent.trim() === '关闭') : null;
      closeHist?.click();
      await new Promise((r) => setTimeout(r, 300));
      const muteBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('全局屏蔽'));
      muteBtn?.click();
      await new Promise((r) => setTimeout(r, 500));
      const muteModal = [...document.querySelectorAll('.modal')].find((m) => m.textContent.includes('全局屏蔽'));
      const muteText = muteModal ? muteModal.innerText.slice(0, 240) : '';
      const userTab = muteModal ? [...muteModal.querySelectorAll('button')].find((b) => b.textContent.includes('拉黑画师')) : null;
      userTab?.click();
      await new Promise((r) => setTimeout(r, 250));
      const muteUserText = muteModal ? muteModal.innerText.slice(0, 240) : '';
      // 通过 UI 添加一条全局屏蔽标签 "even"（种子数据里一半作品带这个标签），验证即时生效
      const tagTab = muteModal ? [...muteModal.querySelectorAll('button')].find((b) => b.textContent.includes('屏蔽标签')) : null;
      tagTab?.click();
      await new Promise((r) => setTimeout(r, 200));
      const tagInput = muteModal ? muteModal.querySelector('input.input') : null;
      if (tagInput) {
        tagInput.value = 'even';
        tagInput.dispatchEvent(new Event('input', { bubbles: true }));
      }
      await new Promise((r) => setTimeout(r, 120));
      const addBtn = muteModal ? [...muteModal.querySelectorAll('button')].find((b) => b.textContent.trim() === '添加') : null;
      addBtn?.click();
      await new Promise((r) => setTimeout(r, 700));
      const closeMute = muteModal ? [...muteModal.querySelectorAll('button')].find((b) => b.textContent.trim() === '关闭') : null;
      closeMute?.click();
      await new Promise((r) => setTimeout(r, 500));
      const hitEl = document.querySelector('.statsbar .stat.accent b');
      const mutedHits = hitEl ? Number(hitEl.textContent.replace(/[^0-9]/g, '')) : -1;
      const engineBtns = [...document.querySelectorAll('.sidebar .seg.engine button')];
      return JSON.stringify({
        hasMute: !!muteModal,
        muteText,
        muteUserText,
        mutedHits,
        engineBtns: engineBtns.length,
        engineLabels: engineBtns.map((b) => b.textContent),
        engineOverflow: engineBtns.some((b) => b.scrollWidth > b.clientWidth + 1 || b.scrollHeight > b.clientHeight + 1),
        cards: before,
        bodyHasDemo: document.body.innerText.includes('Demo'),
        hittest: document.body.innerText.includes('550'),
        hasLimitUi: document.body.innerText.includes('本 Tag 无上限并继续'),
        hasUnenriched: document.body.innerText.includes('尚未补全收藏数'),
        firstTitle: document.querySelector('.card .title')?.textContent ?? '',
        hasSkel: !!document.querySelector('.skel'),
        hasHistory: !!panel,
        historyCards: panel ? panel.querySelectorAll('.card').length : 0,
      historyJustNow: panel ? panel.innerText.includes('刚刚') : false,
        historyText: panel ? panel.innerText.slice(0, 200) : '',
        text: document.body.innerText.slice(0, 260)
      });
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  console.log('[check]', check.result.value);

  // ------------------------------------------------------------------ 功能 2：搜索历史 + 筛选预设
  const feat2 = await page.send('Runtime.evaluate', {
    expression: `(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const hit = () => { const el = document.querySelector('.statsbar .stat.accent b'); return el ? Number(el.textContent.replace(/[^0-9]/g, '')) : -1; };
      const modalByTitle = (t) => [...document.querySelectorAll('.modal')].find((m) => m.querySelector('h3')?.textContent === t);
      const res = {};
      [...document.querySelectorAll('button')].find((b) => b.textContent.includes('新建建库'))?.click();
      await sleep(350);
      let am = modalByTitle('新建建库');
      res.addModal = !!am;
      res.historyCount = am ? am.querySelectorAll('.history-item').length : 0;
      res.historyHasBuilt = am ? am.innerText.includes('已建库') : false;
      res.historyHasKinds = am ? am.innerText.includes('Tag') && am.innerText.includes('画师') : false;
      const miss = am ? [...am.querySelectorAll('.history-item')].find((x) => x.textContent.includes('neverbuilt')) : null;
      miss?.click();
      await sleep(200);
      const inp = am ? am.querySelector('input.input') : null;
      res.filledQuery = inp ? inp.value : '';
      res.staysOpen = !!modalByTitle('新建建库');
      res.noNewTask = !document.body.innerText.includes('正在建库：neverbuilt');
      if (inp) { inp.value = ''; inp.dispatchEvent(new Event('input', { bubbles: true })); }
      await sleep(200);
      am = modalByTitle('新建建库');
      const built = am ? [...am.querySelectorAll('.history-item')].find((x) => x.textContent.includes('demo')) : null;
      res.builtFound = !!built;
      built?.click();
      await sleep(1300);
      res.addClosed = !modalByTitle('新建建库');
      [...document.querySelectorAll('button')].find((b) => b.textContent.includes('预设'))?.click();
      await sleep(400);
      let pm = modalByTitle('筛选预设');
      res.presetModal = !!pm;
      res.presetCount = pm ? pm.querySelectorAll('.preset-item').length : 0;
      res.presetNames = pm ? [...pm.querySelectorAll('.preset-item b')].map((x) => x.textContent) : [];
      const applyByName = (name) => {
        const item = [...pm.querySelectorAll('.preset-item')].find((x) => x.querySelector('b')?.textContent === name);
        const btn = item ? [...item.querySelectorAll('button')].find((x) => x.textContent.trim() === '应用') : null;
        btn?.click();
        return !!btn;
      };
      res.appliedDemo = applyByName('全部 demo');
      await sleep(1000);
      res.hitsAfterDemo = hit();
      const incInput = [...document.querySelectorAll('input.input')].find((x) => x.placeholder && x.placeholder.includes('包含标签'));
      res.tagInclude = incInput ? incInput.value : '';
      res.summaryApplied = document.body.innerText.includes('已应用预设「全部 demo」');
      [...document.querySelectorAll('button')].find((b) => b.textContent.includes('预设'))?.click();
      await sleep(400);
      pm = modalByTitle('筛选预设');
      res.appliedMissing = applyByName('缺失标签');
      await sleep(1000);
      res.hitsMissing = hit();
      res.missingWarn = document.body.innerText.includes('当前集合没有标签') || document.body.innerText.includes('结果将为 0');
      [...document.querySelectorAll('button')].find((b) => b.textContent.includes('预设'))?.click();
      await sleep(400);
      pm = modalByTitle('筛选预设');
      applyByName('全部 demo');
      await sleep(900);
      [...document.querySelectorAll('button')].find((b) => b.textContent.includes('预设'))?.click();
      await sleep(400);
      pm = modalByTitle('筛选预设');
      const nameInput = pm ? [...pm.querySelectorAll('input.input')].find((x) => x.placeholder && x.placeholder.includes('预设名称')) : null;
      if (nameInput) { nameInput.value = '新预设'; nameInput.dispatchEvent(new Event('input', { bubbles: true })); }
      await sleep(150);
      const saveBtn = pm ? [...pm.querySelectorAll('button')].find((b) => b.textContent.includes('保存当前筛选')) : null;
      res.saveClicked = !!saveBtn;
      saveBtn?.click();
      await sleep(800);
      pm = modalByTitle('筛选预设');
      res.presetSaved = pm ? [...pm.querySelectorAll('.preset-item b')].some((x) => x.textContent === '新预设') : false;
      res.presetCountAfter = pm ? pm.querySelectorAll('.preset-item').length : 0;
      const closeP = pm ? [...pm.querySelectorAll('button')].find((b) => b.textContent.trim() === '关闭') : null;
      closeP?.click();
      await sleep(300);
      res.finalHits = hit();
      return JSON.stringify(res);
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  console.log('[feat2]', feat2.result.value);
  const feat2Parsed = JSON.parse(feat2.result.value);

  // ------------------------------------------------------------------ 功能 3：收藏夹镜像 + 分组 + scope
  const feat3 = await page.send('Runtime.evaluate', {
    expression: `(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const hit = () => { const el = document.querySelector('.statsbar .stat.accent b'); return el ? Number(el.textContent.replace(/[^0-9]/g, '')) : -1; };
      const res = {};
      const coll = [...document.querySelectorAll('.coll')].find((x) => x.textContent.includes('我的收藏夹'));
      res.collFound = !!coll;
      coll?.click();
      await sleep(1300);
      res.barVisible = !!document.querySelector('.bookmark-bar');
      res.barText = document.querySelector('.bookmark-bar')?.innerText.slice(0, 180) ?? '';
      res.groupsVisible = !!document.querySelector('.bookmark-groups');
      res.hitsAll = hit();
      const visChip = (text) => [...document.querySelectorAll('.bookmark-bar .seg button')].find((b) => b.textContent.trim() === text);
      const grpChip = (text) => [...document.querySelectorAll('.bookmark-groups .seg button')].find((b) => b.textContent.includes(text));
      visChip('公开')?.click(); await sleep(600); res.hitsPublic = hit();
      visChip('私密')?.click(); await sleep(600); res.hitsPrivate = hit();
      visChip('全部')?.click(); await sleep(500);
      const grp = grpChip('背景');
      res.grpFound = !!grp;
      grp?.click(); await sleep(600); res.hitsGroup = hit();
      visChip('私密')?.click(); await sleep(600); res.hitsGroupPrivate = hit();
      visChip('全部')?.click(); await sleep(500);
      grpChip('未分组')?.click(); await sleep(600); res.hitsUngrouped = hit();
      grpChip('全部收藏')?.click(); await sleep(500);
      // 管理分组：新建
      [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '管理分组')?.click();
      await sleep(400);
      let gm = [...document.querySelectorAll('.modal')].find((m) => m.querySelector('h3')?.textContent === '收藏分组');
      res.groupModal = !!gm;
      res.groupListed = gm ? gm.innerText.includes('背景') : false;
      const gi = gm ? gm.querySelector('input.input') : null;
      if (gi) { gi.value = '测试分组'; gi.dispatchEvent(new Event('input', { bubbles: true })); }
      await sleep(120);
      gm ? [...gm.querySelectorAll('button')].find((b) => b.textContent.includes('创建分组'))?.click() : null;
      await sleep(500);
      gm = [...document.querySelectorAll('.modal')].find((m) => m.querySelector('h3')?.textContent === '收藏分组');
      res.groupCreated = gm ? gm.innerText.includes('测试分组') : false;
      gm ? [...gm.querySelectorAll('button')].find((b) => b.textContent.trim() === '关闭')?.click() : null;
      await sleep(300);
      // 详情 → 分组 picker
      document.querySelector('.card')?.click();
      await sleep(500);
      const detail = document.querySelector('.detail');
      res.detailOpen = !!detail;
      const gbtn = detail ? [...detail.querySelectorAll('button')].find((b) => b.textContent.includes('分组')) : null;
      res.groupBtn = !!gbtn;
      gbtn?.click(); await sleep(400);
      const picker = [...document.querySelectorAll('.modal')].find((m) => m.querySelector('h3')?.textContent === '把作品加入分组');
      res.pickerOpen = !!picker;
      picker ? [...picker.querySelectorAll('button')].find((b) => b.textContent.trim() === '关闭')?.click() : null;
      await sleep(300);
      document.querySelector('.detail .actions .ghost')?.click();
      await sleep(300);
      // 批量分组
      [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '批量分组')?.click();
      await sleep(300);
      res.batchbar = !!document.querySelector('.batchbar');
      document.querySelector('.card')?.click();
      await sleep(300);
      res.batchText = document.querySelector('.batchbar')?.innerText ?? '';
      [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '退出批量')?.click();
      await sleep(200);
      res.batchGone = !document.querySelector('.batchbar');
      res.finalHits = hit();
      return JSON.stringify(res);
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  console.log('[feat3]', feat3.result.value);
  const feat3Parsed = JSON.parse(feat3.result.value);

  // ------------------------------------------------------------------ 功能 4：关注画师 + 关注新作 scope/画师分组
  const feat4 = await page.send('Runtime.evaluate', {
    expression: `(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const hit = () => { const el = document.querySelector('.statsbar .stat.accent b'); return el ? Number(el.textContent.replace(/[^0-9]/g, '')) : -1; };
      const res = {};
      const coll = [...document.querySelectorAll('.coll')].find((x) => x.textContent.includes('关注新作'));
      res.collFound = !!coll;
      coll?.click();
      await sleep(1300);
      res.bar = !!document.querySelector('.bookmark-bar');
      res.barText = document.querySelector('.bookmark-bar')?.innerText.slice(0, 220) ?? '';
      res.groupsVisible = !!document.querySelector('.bookmark-groups');
      res.hitsAll = hit();
      const vis = (t) => [...document.querySelectorAll('.bookmark-bar .seg button')].find((b) => b.textContent.trim() === t);
      const grp = (t) => [...document.querySelectorAll('.bookmark-groups .seg button')].find((b) => b.textContent.includes(t));
      vis('公开关注')?.click(); await sleep(700); res.hitsPublic = hit();
      vis('私密关注')?.click(); await sleep(700); res.hitsPrivate = hit();
      vis('全部')?.click(); await sleep(500);
      grp('画师组')?.click(); await sleep(700); res.hitsGroup = hit();
      vis('公开关注')?.click(); await sleep(700); res.hitsGroupPublic = hit();
      vis('私密关注')?.click(); await sleep(700); res.hitsGroupPrivate = hit();
      vis('全部')?.click(); await sleep(500);
      grp('未分组')?.click(); await sleep(700); res.hitsUngrouped = hit();
      grp('全部画师')?.click(); await sleep(500);
      const unfField = [...document.querySelectorAll('.bookmark-bar .field')].find((f) => f.textContent.includes('显示已取关'));
      unfField?.querySelector('.switch')?.click(); await sleep(700); res.hitsWithUnfollowed = hit();
      unfField?.querySelector('.switch')?.click(); await sleep(700); res.hitsBack = hit();
      // 管理画师与分组
      [...document.querySelectorAll('button')].find((b) => b.textContent.includes('管理画师与分组'))?.click();
      await sleep(450);
      let fm = [...document.querySelectorAll('.modal')].find((m) => m.querySelector('h3')?.textContent === '关注画师与分组');
      res.manageModal = !!fm;
      res.manageText = fm ? fm.innerText.slice(0, 260) : '';
      const searchInput = fm ? [...fm.querySelectorAll('input.input')].find((i) => i.placeholder && i.placeholder.includes('搜索画师')) : null;
      if (searchInput) { searchInput.value = '画师10'; searchInput.dispatchEvent(new Event('input', { bubbles: true })); }
      await sleep(300);
      fm = [...document.querySelectorAll('.modal')].find((m) => m.querySelector('h3')?.textContent === '关注画师与分组');
      res.filteredRows = fm ? fm.querySelectorAll('.mute-item').length : -1;
      if (searchInput) { searchInput.value = ''; searchInput.dispatchEvent(new Event('input', { bubbles: true })); }
      await sleep(250);
      fm = [...document.querySelectorAll('.modal')].find((m) => m.querySelector('h3')?.textContent === '关注画师与分组');
      fm ? [...fm.querySelectorAll('.seg.mute-tabs button')].find((b) => b.textContent.includes('画师分组'))?.click() : null;
      await sleep(300);
      fm = [...document.querySelectorAll('.modal')].find((m) => m.querySelector('h3')?.textContent === '关注画师与分组');
      res.groupsTab = fm ? fm.innerText.includes('画师组') : false;
      const gi = fm ? [...fm.querySelectorAll('input.input')].find((i) => i.placeholder && i.placeholder.includes('新画师分组名称')) : null;
      if (gi) { gi.value = '新画师组'; gi.dispatchEvent(new Event('input', { bubbles: true })); }
      await sleep(150);
      fm ? [...fm.querySelectorAll('button')].find((b) => b.textContent.trim() === '创建分组')?.click() : null;
      await sleep(500);
      fm = [...document.querySelectorAll('.modal')].find((m) => m.querySelector('h3')?.textContent === '关注画师与分组');
      res.groupCreated = fm ? fm.innerText.includes('新画师组') : false;
      fm ? [...fm.querySelectorAll('button')].find((b) => b.textContent.trim() === '关闭')?.click() : null;
      await sleep(300);
      // 详情 → 画师分组 picker
      document.querySelector('.card')?.click();
      await sleep(500);
      const detail = document.querySelector('.detail');
      const abtn = detail ? [...detail.querySelectorAll('button')].find((b) => b.textContent.includes('画师分组')) : null;
      res.artistBtn = !!abtn;
      abtn?.click(); await sleep(400);
      const picker = [...document.querySelectorAll('.modal')].find((m) => m.querySelector('h3')?.textContent === '画师分组');
      res.picker = !!picker;
      picker ? [...picker.querySelectorAll('button')].find((b) => b.textContent.trim() === '关闭')?.click() : null;
      await sleep(250);
      document.querySelector('.detail .actions .ghost')?.click();
      await sleep(250);
      res.finalHits = hit();
      return JSON.stringify(res);
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  console.log('[feat4]', feat4.result.value);
  const feat4Parsed = JSON.parse(feat4.result.value);

  // ------------------------------------------------------------------ 功能 5：JSON 备份导出/导入
  const feat5 = await page.send('Runtime.evaluate', {
    expression: `(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const hit = () => { const el = document.querySelector('.statsbar .stat.accent b'); return el ? Number(el.textContent.replace(/[^0-9]/g, '')) : -1; };
      const res = {};
      [...document.querySelectorAll('button')].find((b) => b.textContent.includes('备份与迁移'))?.click();
      await sleep(400);
      let bm = [...document.querySelectorAll('.modal')].find((m) => m.querySelector('h3')?.textContent.includes('备份与迁移'));
      res.modal = !!bm;
      bm ? [...bm.querySelectorAll('button')].find((b) => b.textContent.includes('导出 JSON 备份'))?.click() : null;
      await sleep(900);
      bm = [...document.querySelectorAll('.modal')].find((m) => m.querySelector('h3')?.textContent.includes('备份与迁移'));
      res.exportMsg = bm ? bm.innerText.includes('已导出备份') : false;
      // 构造并导入一份备份
      const now = Date.now();
      const backup = {
        magic: 'pixiv-hyperrank-backup', schemaVersion: 1, appVersion: 'test-1.12', exportedAt: now,
        includedSections: ['searchHistory', 'muteRules', 'collections', 'filterPresets', 'bookmarks', 'following', 'viewHistory'],
        accounts: [{ userId: 555, userName: '导入测试' }],
        data: {
          searchHistory: [{ key: 'tag:imported', kind: 'tag', rawQuery: 'imported', normalizedQuery: 'imported', searchTarget: 'partial', label: 'imported', lastUsedAt: now, useCount: 1 }],
          muteRules: { version: 1, enabled: true, tags: [{ pattern: 'odd', mode: 'exact', addedAt: now }], users: [], keywords: [] },
          collections: [{ key: 'tag:imported', kind: 'tag', label: 'imported' }],
          filterPresets: [{ id: 'p_imported', name: '导入预设', filter: { sortMode: 'bookmarks', dateSpec: { kind: 'none' }, includeTags: [], excludeTags: [] }, createdAt: now, updatedAt: now }],
          bookmarks: { prefsByUser: { '555': { userName: '导入测试', includePrivate: false } }, groupsByUser: { '555': [{ id: 'ig1', name: '导入收藏组', pids: [900000], createdAt: now, updatedAt: now }] } },
          following: { prefsByUser: { '555': { userName: '导入测试', includePrivate: true } }, groupsByUser: { '555': [{ id: 'iag1', name: '导入画师组', userIds: [2], createdAt: now, updatedAt: now }] }, artistNameHints: { '2': '画师2' } },
          viewHistory: { sources: ['tag:demo'], rows: [[900000, now, 2, 0]] },
        },
      };
      const fileInput = bm ? bm.querySelector('input[type=file]') : null;
      res.hasFileInput = !!fileInput;
      if (fileInput) {
        const f = new File([JSON.stringify(backup)], 'test-backup.json', { type: 'application/json' });
        const dt = new DataTransfer();
        dt.items.add(f);
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
      await sleep(700);
      bm = [...document.querySelectorAll('.modal')].find((m) => m.querySelector('h3')?.textContent.includes('备份与迁移'));
      res.preview = !!bm && !!bm.querySelector('.backup-preview');
      res.previewText = bm ? bm.querySelector('.backup-preview')?.innerText.slice(0, 200) ?? '' : '';
      bm ? [...bm.querySelectorAll('button')].find((b) => b.textContent.trim() === '确认导入')?.click() : null;
      await sleep(1600);
      bm = [...document.querySelectorAll('.modal')].find((m) => m.querySelector('h3')?.textContent.includes('备份与迁移'));
      res.importMsg = bm ? bm.innerText.includes('导入完成') : false;
      res.importText = bm ? bm.innerText.slice(-260) : '';
      res.mutatedHits = hit();
      const closeB = bm ? [...bm.querySelectorAll('button')].find((b) => b.textContent.trim() === '关闭') : null;
      closeB?.click();
      await sleep(300);
      res.skeleton = [...document.querySelectorAll('.coll .label')].some((x) => x.textContent === 'imported');
      // 新建建库 → 搜索历史里出现 imported
      [...document.querySelectorAll('button')].find((b) => b.textContent.includes('新建建库'))?.click();
      await sleep(350);
      const am = [...document.querySelectorAll('.modal')].find((m) => m.querySelector('h3')?.textContent === '新建建库');
      res.historyImported = am ? am.innerText.includes('imported') : false;
      am ? [...am.querySelectorAll('button')].find((b) => b.textContent.trim() === '取消')?.click() : null;
      await sleep(250);
      // 预设弹窗里出现 导入预设
      [...document.querySelectorAll('button')].find((b) => b.textContent.includes('预设'))?.click();
      await sleep(350);
      const pm = [...document.querySelectorAll('.modal')].find((m) => m.querySelector('h3')?.textContent === '筛选预设');
      res.presetImported = pm ? pm.innerText.includes('导入预设') : false;
      pm ? [...pm.querySelectorAll('button')].find((b) => b.textContent.trim() === '关闭')?.click() : null;
      await sleep(250);
      const getMeta = (key) => new Promise((resolve, reject) => {
        const r = indexedDB.open('pixiv-hyperrank', 3);
        r.onsuccess = () => {
          const d = r.result;
          const tx = d.transaction('meta', 'readonly');
          const q = tx.objectStore('meta').get(key);
          q.onsuccess = () => { d.close(); resolve(q.result ? q.result.value : null); };
          q.onerror = () => reject(q.error);
        };
        r.onerror = () => reject(r.error);
      });
      const bg = await getMeta('bookmarkGroups');
      const ag = await getMeta('artistGroups');
      const bmir = await getMeta('bookmarkMirrors');
      const fmir = await getMeta('followingMirrors');
      res.bookmarkGroupImported = !!bg && bg.byUser && bg.byUser['555'] && bg.byUser['555'].some((g) => g.name === '导入收藏组' && g.pids.includes(900000));
      res.artistGroupImported = !!ag && ag.byUser && ag.byUser['555'] && ag.byUser['555'].some((g) => g.name === '导入画师组' && g.userIds.includes(2));
      res.prefImported = !!bmir && bmir.byUser && bmir.byUser['555'] && bmir.byUser['555'].includePrivate === false && !!fmir && fmir.byUser && fmir.byUser['555'];
      const vhCount = await new Promise((resolve, reject) => {
        const r = indexedDB.open('pixiv-hyperrank', 3);
        r.onsuccess = () => {
          const d = r.result;
          const tx = d.transaction('view_history', 'readonly');
          const q = tx.objectStore('view_history').count();
          q.onsuccess = () => { d.close(); resolve(q.result); };
          q.onerror = () => reject(q.error);
        };
        r.onerror = () => reject(r.error);
      });
      res.viewHistoryCount = vhCount;
      return JSON.stringify(res);
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  console.log('[feat5]', feat5.result.value);
  const feat5Parsed = JSON.parse(feat5.result.value);

  const stats = await page.send('Runtime.evaluate', {
    expression: `JSON.stringify({ cards: document.querySelectorAll('.card').length, img: document.querySelectorAll('.card img').length })`,
    returnByValue: true,
  });
  console.log('[stats]', stats.result.value);
  console.log('[exceptions]', errs.length ? errs.join(' | ') : 'none');

  // 窄屏断点（980px）下侧栏 260px，仍不能溢出
  await page.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  const narrow = await page.send('Runtime.evaluate', {
    expression: `JSON.stringify((() => {
      const btns = [...document.querySelectorAll('.sidebar .seg.engine button')];
      return { count: btns.length, overflow: btns.some((b) => b.scrollWidth > b.clientWidth + 1 || b.scrollHeight > b.clientHeight + 1), width: document.querySelector('.sidebar')?.clientWidth ?? 0 };
    })())`,
    returnByValue: true,
  });
  console.log('[narrow]', narrow.result.value);
  const parsed = JSON.parse(check.result.value);
  const walVisible = String(parsed.firstTitle).startsWith('增量作品');
  const narrowParsed = JSON.parse(narrow.result.value);
  const ok =
    parsed.cards > 5 &&
    parsed.bodyHasDemo &&
    parsed.hittest &&
    walVisible &&
    parsed.hasLimitUi &&
    parsed.hasUnenriched &&
    parsed.hasHistory &&
    parsed.historyCards >= 4 &&
    parsed.historyJustNow &&
    parsed.hasMute &&
    parsed.muteUserText.includes('99999') &&
    parsed.mutedHits > 100 &&
    parsed.mutedHits < 400 &&
    parsed.engineBtns === 2 &&
    !parsed.engineOverflow &&
    narrowParsed.count === 2 &&
    !narrowParsed.overflow &&
    feat2Parsed.addModal &&
    feat2Parsed.historyCount === 3 &&
    feat2Parsed.historyHasBuilt &&
    feat2Parsed.filledQuery === 'neverbuilt' &&
    feat2Parsed.staysOpen &&
    feat2Parsed.builtFound &&
    feat2Parsed.addClosed &&
    feat2Parsed.presetModal &&
    feat2Parsed.presetCount === 2 &&
    feat2Parsed.hitsAfterDemo === 275 &&
    feat2Parsed.tagInclude === 'demo' &&
    feat2Parsed.summaryApplied &&
    feat2Parsed.hitsMissing === 0 &&
    feat2Parsed.missingWarn &&
    feat2Parsed.saveClicked &&
    feat2Parsed.presetSaved &&
    feat2Parsed.presetCountAfter === 3 &&
    feat2Parsed.finalHits === 275 &&
    feat3Parsed.collFound &&
    feat3Parsed.barVisible &&
    feat3Parsed.groupsVisible &&
    feat3Parsed.hitsAll === 275 &&
    feat3Parsed.hitsPublic === 272 &&
    feat3Parsed.hitsPrivate === 3 &&
    feat3Parsed.grpFound &&
    feat3Parsed.hitsGroup === 1 &&
    feat3Parsed.hitsGroupPrivate === 1 &&
    feat3Parsed.hitsUngrouped === 274 &&
    feat3Parsed.groupModal &&
    feat3Parsed.groupListed &&
    feat3Parsed.groupCreated &&
    feat3Parsed.detailOpen &&
    feat3Parsed.groupBtn &&
    feat3Parsed.pickerOpen &&
    feat3Parsed.batchbar &&
    String(feat3Parsed.batchText).includes('已选 1') &&
    feat3Parsed.batchGone &&
    feat4Parsed.collFound &&
    feat4Parsed.bar &&
    feat4Parsed.groupsVisible &&
    feat4Parsed.hitsAll === 248 &&
    feat4Parsed.hitsPublic === 112 &&
    feat4Parsed.hitsPrivate === 55 &&
    feat4Parsed.hitsGroup === 56 &&
    feat4Parsed.hitsGroupPublic === 28 &&
    feat4Parsed.hitsGroupPrivate === 28 &&
    feat4Parsed.hitsUngrouped === 192 &&
    feat4Parsed.hitsWithUnfollowed === 275 &&
    feat4Parsed.hitsBack === 248 &&
    feat4Parsed.manageModal &&
    feat4Parsed.filteredRows === 1 &&
    feat4Parsed.groupsTab &&
    feat4Parsed.groupCreated &&
    feat4Parsed.artistBtn &&
    feat4Parsed.picker &&
    feat4Parsed.finalHits === 248 &&
    feat5Parsed.modal &&
    feat5Parsed.exportMsg &&
    feat5Parsed.hasFileInput &&
    feat5Parsed.preview &&
    feat5Parsed.importMsg &&
    feat5Parsed.mutatedHits === 0 &&
    feat5Parsed.skeleton &&
    feat5Parsed.historyImported &&
    feat5Parsed.presetImported &&
    feat5Parsed.bookmarkGroupImported &&
    feat5Parsed.artistGroupImported &&
    feat5Parsed.prefImported &&
    feat5Parsed.viewHistoryCount >= 3 &&
    errs.length === 0;
  console.log('[wal-visible]', walVisible, '| [history]', parsed.hasHistory, parsed.historyCards, '| [mute]', parsed.hasMute, parsed.mutedHits);
  console.log(ok ? '\nUI 冒烟通过' : '\nUI 冒烟失败');
  process.exitCode = ok ? 0 : 1;
  page.close();
  await browser.send('Browser.close').catch(() => undefined);
} catch (err) {
  console.error('[ui-smoke] 失败:', err.message);
  process.exitCode = 1;
} finally {
  await sleep(300);
  chrome.kill();
  await sleep(500);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
  process.exit(process.exitCode ?? 0);
}
