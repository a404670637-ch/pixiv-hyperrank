import { describe, expect, it } from 'vitest';
import { buildPhases, jstDate, parseNextOffset, subtractDays, todayJst } from '../src/net/engines/app-engine';

describe('引擎 B 日期窗口', () => {
  it('从 create_date 直接取 JST 日期，不做时区换算', () => {
    expect(jstDate('2026-12-13T23:59:59+09:00')).toBe('2026-12-13');
    expect(jstDate('2026-01-01T00:00:00+09:00')).toBe('2026-01-01');
    expect(jstDate(null)).toBeNull();
    expect(jstDate('bad')).toBeNull();
  });

  it('日期加减跨月/跨年', () => {
    expect(subtractDays('2026-01-01', 1)).toBe('2025-12-31');
    expect(subtractDays('2024-03-01', 1)).toBe('2024-02-29');
    expect(subtractDays('2026-12-13', 90)).toBe('2026-09-14');
  });

  it('全量模式只有一个阶段', () => {
    const phases = buildPhases('原神', 'full');
    expect(phases).toHaveLength(1);
    expect(phases[0].word).toBe('原神');
  });

  it('精华模式 = 5 个人气桶 + 近 90 天', () => {
    const phases = buildPhases('原神', 'essence', '2026-12-13');
    expect(phases).toHaveLength(6);
    expect(phases[0].word).toBe('原神 10000users入り');
    expect(phases[4].word).toBe('原神 100users入り');
    expect(phases[5].cutoffDate).toBe('2026-09-14');
    expect(phases[5].initialEndDate).toBe('2026-12-13');
  });

  it('从 next_url 解析服务端 offset', () => {
    expect(
      parseNextOffset('https://app-api.pixiv.net/v1/search/illust?word=x&offset=270&end_date=2026-01-01'),
    ).toBe(270);
    expect(parseNextOffset('https://app-api.pixiv.net/v1/search/illust?word=x')).toBeNull();
    expect(parseNextOffset(null)).toBeNull();
    expect(parseNextOffset('')).toBeNull();
  });

  it('todayJst 用 UTC+9', () => {
    const utcMidnight = Date.UTC(2026, 0, 1, 0, 0, 0); // JST 09:00
    expect(todayJst(utcMidnight)).toBe('2026-01-01');
    const utcLate = Date.UTC(2026, 0, 1, 16, 0, 0); // JST 次日 01:00
    expect(todayJst(utcLate)).toBe('2026-01-02');
  });
});
