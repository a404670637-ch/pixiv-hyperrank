// base64url / base64 工具：PKCE、回调地址解析都会用到。

export function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  const b64 = btoa(bin);
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 生成 PKCE code_verifier：RFC 7636 允许的 43-128 位 unreserved 字符 */
export function makeCodeVerifier(length = 64): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

export async function sha256Base64Url(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return bytesToBase64Url(new Uint8Array(digest));
}

/** 从 pixiv://account/login?code=xxx 或普通 URL 中解析 code */
export function extractAuthCode(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  const m = /[?&]code=([^&#\s]+)/.exec(text);
  if (m) return decodeURIComponent(m[1]);
  if (text.startsWith('pixiv://')) {
    const idx = text.indexOf('?');
    if (idx > 0) return text.slice(idx + 1).split('&').find((p) => p.startsWith('code='))?.slice(5) ?? null;
  }
  return null;
}
