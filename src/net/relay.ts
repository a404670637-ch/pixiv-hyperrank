// 引擎 A 的 Web 请求：优先由 Offscreen/扩展页直接 fetch。
// 扩展持有 https://www.pixiv.net/* 的 host permission，`credentials: 'include'` 会带上
// Pixiv 的登录 Cookie（不再依赖“必须有一个 pixiv 标签页”与 content script 消息通道）。
// 直连失败（例如扩展刚刷新、webRequest 环境异常）时，再退回页面内 content script 中继。

import type { HrResponse } from '../types';

export interface RelayResult {
  ok: boolean;
  status: number;
  text: string;
  error?: string;
}

const WEB_ORIGIN = 'https://www.pixiv.net';

async function directFetch(path: string, init?: { method?: string; body?: string }): Promise<RelayResult> {
  try {
    const url = new URL(path, WEB_ORIGIN);
    if (url.origin !== WEB_ORIGIN) throw new Error('只允许请求 www.pixiv.net');
    const res = await fetch(url.toString(), {
      method: init?.method ?? 'GET',
      credentials: 'include',
      headers: {
        Accept: 'application/json, text/plain, */*',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init?.body,
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    if (res.url.includes('accounts.pixiv.net')) {
      return { ok: false, status: 401, text: '', error: 'Pixiv 网页未登录或登录已过期' };
    }
    return { ok: res.ok, status: res.status, text };
  } catch (err) {
    return { ok: false, status: 0, text: '', error: `直连失败：${(err as Error)?.message ?? String(err)}` };
  }
}

/** 兜底：通过已打开的 pixiv 标签页里的 content script 发同源请求（带 CSRF）。 */
async function viaContentScript(
  path: string,
  init?: { method?: string; body?: string },
): Promise<RelayResult> {
  try {
    const res = (await chrome.runtime.sendMessage({ type: 'hr:relay-fetch', path, init })) as
      | HrResponse<RelayResult>
      | undefined;
    if (!res) return { ok: false, status: 0, text: '', error: '同源代理无响应' };
    if (!res.ok || !res.data) {
      return { ok: false, status: 0, text: '', error: res.error ?? '同源代理请求失败' };
    }
    return res.data;
  } catch (err) {
    return { ok: false, status: 0, text: '', error: `同源代理失败：${(err as Error)?.message ?? String(err)}` };
  }
}

export async function relayFetch(path: string, init?: { method?: string; body?: string }): Promise<RelayResult> {
  const direct = await directFetch(path, init);
  // 0 = 传输层失败（扩展刷新/无网络/被中断）；这种情况下再试一次页面内中继。
  if (direct.status !== 0) return direct;
  const relay = await viaContentScript(path, init);
  return relay.ok || relay.status !== 0 ? relay : direct;
}
