import { describe, expect, it } from 'vitest';
import { BOTTOM_SNAP_EPSILON, computeGridMetrics, MAX_DISPLAY_PX } from '../src/gallery/use-virtual-grid';

describe('虚拟网格坐标压缩（40 万级）', () => {
  it('400k 条在 3–4 列下仍压缩到 10M px，且能滚到最后一行', () => {
    for (const width of [900, 1100, 1400]) {
      const top = computeGridMetrics(400_000, width, 900, 0);
      expect(top.logicalHeight).toBeGreaterThan(MAX_DISPLAY_PX);
      expect(top.compressed).toBe(true);
      expect(top.displayHeight).toBe(MAX_DISPLAY_PX);
      expect(top.scale).toBeCloseTo((top.logicalHeight - 900) / (MAX_DISPLAY_PX - 900), 8);
      expect(top.startIndex).toBe(0);

      const maxScroll = MAX_DISPLAY_PX - 900;
      const bottom = computeGridMetrics(400_000, width, 900, maxScroll);
      expect(bottom.logicalTop).toBeCloseTo(bottom.logicalHeight - 900, 6);
      expect(bottom.lastRow).toBe(bottom.rows - 1);
      expect(bottom.endIndex).toBe(400_000);
      expect(bottom.startIndex).toBeLessThanOrEqual(400_000 - bottom.columns);
    }
  });

  it('底部吸附：Windows DPI 下差 1–1.5px 也落到真实最后一行', () => {
    const width = 1400;
    const maxScroll = MAX_DISPLAY_PX - 900;
    const m = computeGridMetrics(400_000, width, 900, maxScroll - BOTTOM_SNAP_EPSILON + 0.4);
    expect(m.logicalTop).toBeCloseTo(m.logicalHeight - 900, 6);
    expect(m.endIndex).toBe(400_000);
    const mid = computeGridMetrics(400_000, width, 900, maxScroll - 40);
    expect(mid.logicalTop).toBeCloseTo((maxScroll - 40) * mid.scale, 6);
  });

  it('550 条不压缩，映射保持恒等', () => {
    const m = computeGridMetrics(550, 1400, 900, 300);
    expect(m.compressed).toBe(false);
    expect(m.scale).toBe(1);
    expect(m.displayHeight).toBe(m.logicalHeight);
    expect(m.logicalTop).toBe(300);
  });

  it('末行不足列时 endIndex 不越界', () => {
    const m = computeGridMetrics(10, 1400, 900, 0);
    expect(m.columns).toBeGreaterThan(1);
    expect(m.endIndex).toBe(10);
    expect(m.startIndex).toBe(0);
  });

  it('顶部/中部窗口只渲染视口附近的行', () => {
    const mid = computeGridMetrics(400_000, 1400, 900, MAX_DISPLAY_PX / 2);
    expect(mid.startIndex).toBeGreaterThan(0);
    expect(mid.endIndex).toBeLessThan(400_000);
    const rendered = mid.endIndex - mid.startIndex;
    expect(rendered).toBeLessThan(mid.columns * 12);
  });
});
