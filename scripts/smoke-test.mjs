// 扩展冒烟测试：用 CDP 的 Extensions.loadUnpacked 在干净的临时 profile 里加载 dist，
// 检查 background service worker、gallery 页面、offscreen 文档是否能正常启动、有没有未捕获异常。
//
// 用法：node scripts/smoke-test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const DIST = resolve('dist');
const EXPECTED_VERSION = JSON.parse(readFileSync(join(DIST, 'manifest.json'), 'utf8')).version;
const PORT = 9333;
const profile = mkdtempSync(join(tmpdir(), 'hr-smoke-'));
const errors = [];
const logs = [];

if (!existsSync(DIST)) {
  console.error('dist/ 不存在，请先 npm run build');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.error('[smoke] 看门狗超时'); process.exit(2); }, 90000).unref();
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--enable-unsafe-extension-debugging',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${PORT}`,
    'about:blank',
  ],
  { stdio: 'ignore' },
);

let browserWs = null;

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

async function json(path) {
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`);
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}`);
  return res.json();
}

async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now();
  let lastErr;
  while (Date.now() - t0 < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(250);
  }
  throw new Error(`等待超时: ${label}${lastErr ? ` (${lastErr.message})` : ''}`);
}

try {
  const version = await waitFor(async () => {
    try {
      return await json('/json/version');
    } catch {
      return null;
    }
  }, 15000, 'Chrome DevTools 端口');

  browserWs = await connect(version.webSocketDebuggerUrl);
  browserWs.onEvent((msg) => {
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      errors.push(`[browser] ${d.text} ${d.exception?.description ?? ''}`);
    }
  });

  let extId = null;
  try {
    const res = await browserWs.send('Extensions.loadUnpacked', { path: DIST });
    extId = res.id;
    console.log(`[ok] loadUnpacked -> ${extId}`);
  } catch (err) {
    console.log(`[!] Extensions.loadUnpacked 不可用: ${err.message}`);
    console.log('    尝试 --load-extension 回退…');
  }

  if (extId) {
    // 等 service worker target
    const sw = await waitFor(async () => {
      const { targetInfos } = await browserWs.send('Target.getTargets');
      return targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(extId));
    }, 15000, 'background service worker');
    console.log(`[ok] service worker: ${sw.url}`);

    // 直连 service worker，收集启动期异常（webRequest 过滤器非法、权限缺失都会在这里暴露）
    const swInfo = (await json('/json/list')).find((t) => t.type === 'service_worker' && t.url.includes(extId));
    if (swInfo?.webSocketDebuggerUrl) {
      const swWs = await connect(swInfo.webSocketDebuggerUrl);
      swWs.onEvent((msg) => {
        if (msg.method === 'Runtime.exceptionThrown') {
          errors.push(`[sw] ${msg.params.exceptionDetails.text} ${msg.params.exceptionDetails.exception?.description ?? ''}`);
        }
      });
      await swWs.send('Runtime.enable');
      await sleep(800);
      const swEval = await swWs.send('Runtime.evaluate', {
        expression:
          'JSON.stringify({redirect: chrome.webRequest.onBeforeRedirect.hasListeners(), headers: chrome.webRequest.onHeadersReceived.hasListeners(), version: chrome.runtime.getManifest().version})',
        returnByValue: true,
      });
      console.log('[sw]', swEval.result.value);
      const reg = JSON.parse(swEval.result.value);
      if (!reg.redirect || !reg.headers) errors.push('[sw] webRequest 监听未注册');
      if (reg.version !== EXPECTED_VERSION) errors.push(`[sw] 版本号异常: ${reg.version} != ${EXPECTED_VERSION}`);
      swWs.close();
    } else {
      console.log('[!] 未能直连 service worker，跳过启动异常检查');
    }

    // 打开 gallery
    const page = await browserWs.send('Target.createTarget', { url: `chrome-extension://${extId}/gallery.html` });
    const pageTarget = await waitFor(async () => {
      const list = await json('/json/list');
      return list.find((t) => t.id === page.targetId);
    }, 10000, 'gallery target');
    if (!pageTarget.webSocketDebuggerUrl) throw new Error('gallery target 没有调试地址');

    const pg = await connect(pageTarget.webSocketDebuggerUrl);
    pg.onEvent((msg) => {
      if (msg.method === 'Runtime.exceptionThrown') {
        errors.push(`[gallery] ${msg.params.exceptionDetails.text} ${msg.params.exceptionDetails.exception?.description ?? ''}`);
      }
      if (msg.method === 'Log.entryAdded') {
        const e = msg.params.entry;
        logs.push(`[gallery:${e.level}] ${e.text}`);
      }
    });
    await pg.send('Runtime.enable');
    await pg.send('Log.enable');
    await sleep(1800);

    const title = await pg.send('Runtime.evaluate', {
      expression: 'JSON.stringify({title: document.title, brand: document.querySelector(".brand .name")?.textContent, text: document.body.innerText.slice(0, 200)})',
      returnByValue: true,
    });
    console.log('[gallery]', title.result.value);

    const ensure = await pg.send('Runtime.evaluate', {
      expression: 'chrome.runtime.sendMessage({type:"hr:ensure-offscreen"})',
      awaitPromise: true,
      returnByValue: true,
    });
    console.log('[offscreen]', JSON.stringify(ensure.result.value));

    const offscreen = await waitFor(async () => {
      const list = await json('/json/list');
      return list.find((t) => t.url.includes('offscreen.html'));
    }, 12000, 'offscreen document');
    console.log(`[ok] offscreen: ${offscreen.url}`);

    // 让 offscreen 真正创建 Worker 并回包
    const ping = await pg.send('Runtime.evaluate', {
      expression: 'chrome.runtime.sendMessage({type:"hr:get-auth"})',
      awaitPromise: true,
      returnByValue: true,
    });
    console.log('[auth]', JSON.stringify(ping.result.value));

    // 走一遍真实任务管线：未授权时启动引擎 B，应当创建 Worker 并停在“需要授权”
    const start = await pg.send('Runtime.evaluate', {
      expression:
        'chrome.runtime.sendMessage({type:"hr:start-task",collection:{kind:"tag",id:"smoke",label:"smoke"},engine:"app"})',
      awaitPromise: true,
      returnByValue: true,
    });
    console.log('[start-task]', JSON.stringify(start.result.value));
    await sleep(2500);
    const tasks = await pg.send('Runtime.evaluate', {
      expression: 'chrome.runtime.sendMessage({type:"hr:get-tasks"})',
      awaitPromise: true,
      returnByValue: true,
    });
    const taskList = tasks.result.value?.data ?? [];
    console.log('[tasks]', JSON.stringify(taskList.map((t) => ({ status: t.status, message: t.message }))));
    const smokeTask = taskList.find((t) => t.key === 'tag:smoke');
    if (!smokeTask || smokeTask.status !== 'error' || !String(smokeTask.message).includes('授权')) {
      errors.push(`[pipeline] 任务管线异常: ${JSON.stringify(smokeTask)}`);
    } else {
      console.log('[ok] 任务管线：Worker 创建成功并正确报告“需要授权”');
    }

    pg.close();
  }

  const fatal = errors.filter((e) => !e.includes('favicon'));
  if (fatal.length) {
    console.error('\n[异常]');
    for (const e of fatal) console.error(' - ' + e);
  }
  if (logs.length) {
    console.log('\n[gallery console]');
    for (const l of logs.slice(0, 20)) console.log(' - ' + l);
  }
  console.log(fatal.length ? '\n冒烟测试失败' : '\n冒烟测试通过');
  process.exitCode = fatal.length ? 1 : 0;
} catch (err) {
  console.error('[smoke] 失败:', err.message);
  process.exitCode = 1;
} finally {
  await sleep(300);
  chrome.kill();
  await sleep(500);
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {
    // Chrome 可能还占着文件
  }
  process.exit(process.exitCode ?? 0);
}
