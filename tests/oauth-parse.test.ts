import { describe, expect, it } from 'vitest';
import { extractAuthCode } from '../src/util/b64';

describe('OAuth 回调解析', () => {
  it('解析 pixiv:// 自定义协议', () => {
    expect(extractAuthCode('pixiv://account/login?code=abc123&via=login')).toBe('abc123');
    expect(extractAuthCode('pixiv://account/login?code=abc%2Fdef&via=login')).toBe('abc/def');
  });

  it('解析 https 回调', () => {
    expect(
      extractAuthCode('https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback?state=x&code=xyz789'),
    ).toBe('xyz789');
  });

  it('拒绝没有 code 的地址', () => {
    expect(extractAuthCode('https://accounts.pixiv.net/post-redirect?return_to=abc')).toBeNull();
    expect(extractAuthCode('')).toBeNull();
  });
});
