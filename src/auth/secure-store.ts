// token 静态加密：AES-GCM + 不可导出的本地密钥（密钥存 IndexedDB keys 表）。
// 说明：这能防止 token 以明文形式出现在 IndexedDB/备份里；
// 但它不能防御已经拿到扩展上下文的攻击者——这是浏览器扩展的固有边界。
//
// 注意：offscreen document 不能可靠使用 chrome.storage，所以密文也存 IndexedDB。

import { db } from '../storage/db';
import { bytesToBase64Url, base64UrlToBytes } from '../util/b64';

export interface StoredTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  userId?: string;
  userName?: string;
  userAccount?: string;
  source: 'oauth' | 'manual';
}

const TOKENS_ID = 'hr-tokens-v1';
const KEY_ID = 'hr-token-key';

async function getKey(): Promise<CryptoKey> {
  const d = await db();
  const existing = await d.get('keys', KEY_ID);
  if (existing) return existing;
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  await d.put('keys', key, KEY_ID);
  return key;
}

export async function saveTokens(tokens: StoredTokens): Promise<void> {
  const key = await getKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify(tokens));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, plain as BufferSource);
  await (await db()).put('meta', {
    key: TOKENS_ID,
    value: { iv: bytesToBase64Url(iv), data: bytesToBase64Url(new Uint8Array(cipher)) },
    updatedAt: Date.now(),
  });
}

export async function loadTokens(): Promise<StoredTokens | null> {
  const d = await db();
  const row = await d.get('meta', TOKENS_ID);
  const payload = row?.value as { iv?: string; data?: string } | undefined;
  if (!payload?.iv || !payload.data) return null;
  try {
    const key = await getKey();
    const iv = base64UrlToBytes(payload.iv);
    const data = base64UrlToBytes(payload.data);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      data as BufferSource,
    );
    return JSON.parse(new TextDecoder().decode(plain)) as StoredTokens;
  } catch {
    return null;
  }
}

export async function clearTokens(): Promise<void> {
  await (await db()).delete('meta', TOKENS_ID);
}

export function tokenHint(token: string): string {
  if (!token) return '';
  return token.length <= 8 ? '****' : `…${token.slice(-6)}`;
}
