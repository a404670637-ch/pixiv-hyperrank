// Pixiv OAuth PKCE 流程的纯函数部分（不碰 chrome.tabs，tab 控制在 background）。

import { makeCodeVerifier, sha256Base64Url } from '../util/b64';
import { PIXIV_APP } from '../net/pixiv-app';

const VERIFIER_KEY = 'hr:oauth:verifier';

export interface OAuthStart {
  url: string;
  verifier: string;
}

export async function beginOAuth(): Promise<OAuthStart> {
  const verifier = makeCodeVerifier();
  const challenge = await sha256Base64Url(verifier);
  const url = `${PIXIV_APP.loginUrl}?code_challenge=${challenge}&code_challenge_method=S256&client=pixiv-android`;
  // session 存储不会落盘，浏览器重启即失效，正好符合 PKCE verifier 的生命周期
  await chrome.storage.session.set({ [VERIFIER_KEY]: { verifier, createdAt: Date.now() } });
  return { url, verifier };
}

export async function takeVerifier(maxAgeMs = 15 * 60_000): Promise<string | null> {
  const bag = await chrome.storage.session.get(VERIFIER_KEY);
  const entry = bag[VERIFIER_KEY] as { verifier?: string; createdAt?: number } | undefined;
  await chrome.storage.session.remove(VERIFIER_KEY);
  if (!entry?.verifier || !entry.createdAt) return null;
  if (Date.now() - entry.createdAt > maxAgeMs) return null;
  return entry.verifier;
}

export function isPixivLoginUrl(url: string): boolean {
  return url.startsWith('https://app-api.pixiv.net/web/v1/login') || url.startsWith('https://accounts.pixiv.net');
}

/** 回调页/自定义协议里是否带了 code */
export function looksLikeCallback(url: string): boolean {
  return url.startsWith('pixiv://account/login') || (url.includes('pixiv') && url.includes('code='));
}
