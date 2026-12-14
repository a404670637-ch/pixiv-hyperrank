// Offscreen document：MV3 的后台抓取容器。
// 它持有 Web Worker（列式引擎）与任务执行器，服务 worker 被回收也不会中断。

import { TaskRunner } from './task-runner';

const runner = new TaskRunner();

chrome.runtime.onMessage.addListener((raw: unknown, _sender, sendResponse) => {
  const msg = raw as { type?: string; task?: unknown; action?: string; key?: string };
  if (!msg || typeof msg.type !== 'string') return false;

  switch (msg.type) {
    case 'hr:offscreen-ping':
      sendResponse({ ok: true });
      return false;
    case 'hr:run-task':
      void runner
        .start(msg.task as never)
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: (err as Error).message }));
      return true;
    case 'hr:task-control': {
      const key = String(msg.key ?? '');
      const p =
        msg.action === 'pause'
          ? runner.pause(key)
          : msg.action === 'resume'
            ? runner.resume(key)
            : runner.cancel(key);
      void p.then(() => sendResponse({ ok: true })).catch((err) => sendResponse({ ok: false, error: (err as Error).message }));
      return true;
    }
    default:
      return false;
  }
});

// 让 background 知道 offscreen 已就绪
void chrome.runtime.sendMessage({ type: 'hr:offscreen-ready' }).catch(() => undefined);
