// Pixiv App API 客户端（Android 公开客户端参数）。
// 说明：client_id/client_secret/hash_secret 是社区长期公开的 Pixiv Android 客户端常量，
// 用于让扩展模拟官方 App 发请求；它们不是本项目的私有凭证。

import { md5Hex } from '../util/md5';
import { HttpError, requestJson } from './http';
import { loadTokens, saveTokens, type StoredTokens } from '../auth/secure-store';
import type { SearchTarget } from '../types';

export const PIXIV_APP = {
  // PKCE（client=pixiv-android）流程必须用这个 28 位 client_id；
  // 20 位的 MOBrBDS8blbauoSck0Zf 是旧 iOS 流程的写法，用在 code 换票上会被 Pixiv 判 403 不正アクセスです。
  clientId: 'MOBrBDS8blbauoSck0ZfDbtuzpyT',
  clientSecret: 'lsACyCD94FhDUtGTXi3QzcFE2uU1hqtDaKeqrdwj',
  hashSecret: '28c1fdd170a5204386cb1313c7077b34f83e4aaf4aa829ce78c231e05b0bae2c',
  userAgent: 'PixivAndroidApp/5.0.234 (Android 14; Pixel 8)',
  redirectUri: 'https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback',
  loginUrl: 'https://app-api.pixiv.net/web/v1/login',
} as const;

export class AuthRequiredError extends Error {
  constructor(message = '需要先授权引擎 B（App API）') {
    super(message);
    this.name = 'AuthRequiredError';
  }
}

export function clientTime(now: Date = new Date()): string {
  // Pixiv 接受 ISO8601，带 +00:00 的形式最稳
  return now.toISOString().replace(/\.\d{3}Z$/, '+00:00');
}

export function clientHash(timeIso: string): string {
  return md5Hex(timeIso + PIXIV_APP.hashSecret);
}

/** 换票专用头：对齐社区验证可用的 pixiv_auth.py（只带 UA + App-OS，不带 X-Client-*） */
export function tokenHeaders(): Record<string, string> {
  return {
    'User-Agent': PIXIV_APP.userAgent,
    'App-OS': 'android',
    'App-OS-Version': '14',
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  };
}

export function appHeaders(accessToken?: string): Record<string, string> {
  const time = clientTime();
  const headers: Record<string, string> = {
    'User-Agent': PIXIV_APP.userAgent,
    'X-Client-Time': time,
    'X-Client-Hash': clientHash(time),
    Accept: 'application/json',
  };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  return headers;
}

interface TokenResponse {
  response?: {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    user?: { id: string; name?: string; account?: string };
  };
  has_error?: boolean;
  errors?: unknown;
}

export async function exchangeAuthCode(code: string, codeVerifier: string): Promise<StoredTokens> {
  // 与 pixiv_auth.py 保持一致：单次请求、固定 redirect_uri、code 一次性使用。
  // 不要再对同一个 code 做“换 redirect_uri 重试”——那会把 code 用掉并导致 403。
  const body = new URLSearchParams({
    client_id: PIXIV_APP.clientId,
    client_secret: PIXIV_APP.clientSecret,
    code,
    code_verifier: codeVerifier,
    grant_type: 'authorization_code',
    include_policy: 'true',
    redirect_uri: PIXIV_APP.redirectUri,
  });
  const json = await requestJson<TokenResponse>('https://oauth.secure.pixiv.net/auth/token', {
    method: 'POST',
    headers: tokenHeaders(),
    body: body.toString(),
  });
  const r = json.response;
  if (!r?.access_token) throw new Error(`token exchange failed: ${JSON.stringify(json.errors ?? json).slice(0, 200)}`);
  return {
    accessToken: r.access_token,
    refreshToken: r.refresh_token,
    expiresAt: Date.now() + (r.expires_in ?? 3600) * 1000,
    userId: r.user?.id,
    userName: r.user?.name,
    userAccount: r.user?.account,
    source: 'oauth',
  };
}

export async function refreshAccessToken(refreshToken: string): Promise<StoredTokens> {
  const body = new URLSearchParams({
    client_id: PIXIV_APP.clientId,
    client_secret: PIXIV_APP.clientSecret,
    grant_type: 'refresh_token',
    include_policy: 'true',
    refresh_token: refreshToken,
  });
  const json = await requestJson<TokenResponse>('https://oauth.secure.pixiv.net/auth/token', {
    method: 'POST',
    headers: tokenHeaders(),
    body: body.toString(),
  });
  const r = json.response;
  if (!r?.access_token) throw new AuthRequiredError('refresh_token 已失效，请重新授权');
  return {
    accessToken: r.access_token,
    refreshToken: r.refresh_token ?? refreshToken,
    expiresAt: Date.now() + (r.expires_in ?? 3600) * 1000,
    userId: r.user?.id,
    userName: r.user?.name,
    userAccount: r.user?.account,
    source: 'oauth',
  };
}

/** 读取 token；临近过期自动刷新并写回。 */
export async function getValidTokens(forceRefresh = false): Promise<StoredTokens> {
  const tokens = await loadTokens();
  if (!tokens) throw new AuthRequiredError();
  if (!forceRefresh && tokens.expiresAt - 90_000 > Date.now()) return tokens;
  try {
    const refreshed = await refreshAccessToken(tokens.refreshToken);
    refreshed.source = tokens.source;
    refreshed.userId = refreshed.userId ?? tokens.userId;
    refreshed.userName = refreshed.userName ?? tokens.userName;
    refreshed.userAccount = refreshed.userAccount ?? tokens.userAccount;
    await saveTokens(refreshed);
    return refreshed;
  } catch (err) {
    throw new AuthRequiredError((err as Error).message || '授权过期，请重新授权');
  }
}

// ---------------------------------------------------------------------------
// App API 数据
// ---------------------------------------------------------------------------

export interface AppIllust {
  id: number;
  title: string;
  type: number;
  image_urls: { px_128x128?: string; px_480mw?: string; large?: string; medium?: string };
  user: { id: number; name: string; account?: string };
  tags: Array<{ name: string; translated_name?: string | null }>;
  create_date: string;
  page_count: number;
  width: number;
  height: number;
  x_restrict: number;
  illust_ai_type?: number;
  total_view: number;
  total_bookmarks: number;
  is_bookmarked?: boolean;
  visible?: boolean;
  is_muted?: boolean;
}

export interface AppSearchResponse {
  illusts: AppIllust[];
  next_url: string | null;
}

export interface FollowingUserPreview {
  user: {
    id: number;
    name: string;
    account?: string;
    profile_image_urls?: { medium?: string; px_170x170?: string };
  };
  illusts?: unknown[];
}

export interface FollowingResponse {
  user_previews: FollowingUserPreview[];
  next_url: string | null;
}

export class PixivAppClient {
  private tokens: StoredTokens;

  constructor(tokens: StoredTokens) {
    this.tokens = tokens;
  }

  public get userId(): string | undefined {
    return this.tokens.userId;
  }

  private async call<T>(url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<T> {
    const doRequest = (accessToken: string) =>
      requestJson<T>(url, {
        ...init,
        signal,
        headers: { ...appHeaders(accessToken), ...(init.headers ?? {}) },
      });

    try {
      return await doRequest(this.tokens.accessToken);
    } catch (err) {
      // 401，或 400 里明确提示 OAuth/token 过期：刷新一次再重试
      const expired =
        err instanceof HttpError &&
        (err.status === 401 ||
          (err.status === 400 && /oauth|invalid_grant|expired|access[ _]?token/i.test(err.bodyText)));
      if (expired) {
        this.tokens = await getValidTokens(true);
        return doRequest(this.tokens.accessToken);
      }
      throw err;
    }
  }

  public searchIllust(params: {
    word: string;
    offset?: number;
    endDate?: string | null;
    sort?: 'date_desc' | 'popular_desc';
    searchTarget?: SearchTarget;
    signal?: AbortSignal;
  }): Promise<AppSearchResponse> {
    const target =
      params.searchTarget === 'exact'
        ? 'exact_match_for_tags'
        : params.searchTarget === 'title_caption'
          ? 'title_and_caption'
          : 'partial_match_for_tags';
    const q = new URLSearchParams({
      word: params.word,
      search_target: target,
      sort: params.sort ?? 'date_desc',
      filter: 'for_android',
      offset: String(params.offset ?? 0),
      include_translated_tag_results: 'true',
      merge_plain_keyword_results: 'true',
    });
    if (params.endDate) q.set('end_date', params.endDate);
    return this.call<AppSearchResponse>(`https://app-api.pixiv.net/v1/search/illust?${q.toString()}`, {}, params.signal);
  }

  /** 画师全部作品（App API 同样用 offset 翻页，上限 4950） */
  public userIllusts(params: {
    userId: string | number;
    offset?: number;
    type?: 'illust' | 'manga';
    signal?: AbortSignal;
  }): Promise<AppSearchResponse> {
    const q = new URLSearchParams({
      user_id: String(params.userId),
      type: params.type ?? 'illust',
      filter: 'for_android',
      offset: String(params.offset ?? 0),
    });
    return this.call<AppSearchResponse>(`https://app-api.pixiv.net/v1/user/illusts?${q.toString()}`, {}, params.signal);
  }

  /** 当前用户的收藏列表（keyset 游标：max_bookmark_id，按收藏时间降序，无 5000 条 offset 上限） */
  public bookmarksIllust(params: {
    userId: string | number;
    restrict: 'public' | 'private';
    maxBookmarkId?: string | null;
    signal?: AbortSignal;
  }): Promise<AppSearchResponse> {
    const q = new URLSearchParams({
      user_id: String(params.userId),
      restrict: params.restrict,
      filter: 'for_android',
    });
    if (params.maxBookmarkId) q.set('max_bookmark_id', params.maxBookmarkId);
    return this.call<AppSearchResponse>(
      `https://app-api.pixiv.net/v1/user/bookmarks/illust?${q.toString()}`,
      {},
      params.signal,
    );
  }

  /** 当前账号的关注画师列表（offset 翻页，每页约 30；接口不返回 followedAt，按最近关注倒序） */
  public followingList(params: {
    userId: string | number;
    restrict: 'public' | 'private';
    offset?: number;
    signal?: AbortSignal;
  }): Promise<FollowingResponse> {
    const q = new URLSearchParams({
      user_id: String(params.userId),
      restrict: params.restrict,
      filter: 'for_android',
      offset: String(params.offset ?? 0),
    });
    return this.call<FollowingResponse>(`https://app-api.pixiv.net/v1/user/following?${q.toString()}`, {}, params.signal);
  }

  /** 关注画师新作流（单流：restrict=all 或 public；按投稿时间倒序） */
  public followIllusts(params: {
    restrict?: 'all' | 'public' | 'private';
    offset?: number;
    signal?: AbortSignal;
  } = {}): Promise<AppSearchResponse> {
    const q = new URLSearchParams({
      restrict: params.restrict ?? 'all',
      filter: 'for_android',
      offset: String(params.offset ?? 0),
    });
    return this.call<AppSearchResponse>(`https://app-api.pixiv.net/v2/illust/follow?${q.toString()}`, {}, params.signal);
  }

  public illustDetail(id: number): Promise<{ illust: AppIllust }> {
    return this.call(`https://app-api.pixiv.net/v1/illust/detail?illust_id=${id}`);
  }

  public async bookmarkAdd(id: number, restrict: 'public' | 'private' = 'public'): Promise<void> {
    const body = new URLSearchParams({ illust_id: String(id), restrict });
    await this.call('https://app-api.pixiv.net/v2/illust/bookmark/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
  }

  public async bookmarkDelete(id: number): Promise<void> {
    const body = new URLSearchParams({ illust_id: String(id) });
    await this.call('https://app-api.pixiv.net/v1/illust/bookmark/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
  }
}
