// 统一 HTTP 封装：超时、错误分类、Retry-After 解析、可取消。

import { isTimeoutError } from './abort';

export class HttpError extends Error {
  public readonly status: number;
  public readonly retryAfterMs?: number;
  public readonly bodyText: string;
  public readonly isSoftBan: boolean;

  constructor(status: number, bodyText: string, retryAfterMs?: number, isSoftBan = false) {
    super(`HTTP ${status}: ${bodyText.slice(0, 300)}`);
    this.name = 'HttpError';
    this.status = status;
    this.bodyText = bodyText;
    this.retryAfterMs = retryAfterMs;
    this.isSoftBan = isSoftBan;
  }
}

export interface FetchOptions extends RequestInit {
  timeoutMs?: number;
}

export async function requestText(
  url: string,
  init: FetchOptions = {},
): Promise<{ status: number; text: string; headers: Headers }> {
  const { timeoutMs = 20_000, signal, ...rest } = init;

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  try {
    const res = await fetch(url, { ...rest, signal: combined });
    const text = await res.text();
    if (!res.ok) {
      const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
      // Pixiv 的软封通常表现为 429、或 403 + 空 body
      const soft = res.status === 429 || (res.status === 403 && text.trim() === '');
      throw new HttpError(res.status, text, retryAfter, soft);
    }
    return { status: res.status, text, headers: res.headers };
  } catch (err) {
    if (isTimeoutError(err)) throw new HttpError(0, 'request timeout');
    throw err;
  }
}

export async function requestJson<T>(url: string, init: FetchOptions = {}): Promise<T> {
  const { text } = await requestText(url, init);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`invalid JSON from ${url}: ${text.slice(0, 120)}`);
  }
}

export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}
