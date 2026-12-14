// 通过 background 转发到 pixiv 页面 content script 的同源请求。
// offscreen 不能直接拿 Cookie / 操作标签页，所以链路是：
//   offscreen --runtime--> background --tabs--> content(pixiv origin) --fetch--> pixiv

import type { HrResponse } from '../types';

export interface RelayResult {
  ok: boolean;
  status: number;
  text: string;
  error?: string;
}

export async function relayFetch(path: string, init?: { method?: string; body?: string }): Promise<RelayResult> {
  const res = (await chrome.runtime.sendMessage({ type: 'hr:relay-fetch', path, init })) as
    | HrResponse<RelayResult>
    | undefined;
  if (!res) throw new Error('同源代理无响应：请确认已打开 www.pixiv.net 标签页');
  if (!res.ok || !res.data) throw new Error(res.error ?? '同源代理请求失败');
  return res.data;
}
