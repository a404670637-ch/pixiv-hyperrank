// 轻量虚拟网格：固定宽高比卡片、响应式列数、滚动窗口渲染。
// DOM 节点数只与视口行数相关（通常 < 60 个卡片）。
//
// 40 万条 × 3–4 列时，逻辑总高度会超过 Blink 的 33.5M px 上限（LayoutUnit）。
// 因此当逻辑高度超过 MAX_DISPLAY_PX 时启用线性坐标压缩：
//   displayHeight = MAX_DISPLAY_PX
//   scale = (logicalHeight - viewportH) / (MAX_DISPLAY_PX - viewportH)
//   logicalTop = scrollTop * scale
//   卡片 displayY = scrollTop + (logicalY - logicalTop)
// 视觉上仍是连续滚动，只是滚轮/滚动条的比例被压缩。

import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { RefObject } from 'preact';

export interface GridSlot {
  index: number;
  x: number;
  /** 显示坐标（压缩模式下是 .grid-inner 内的位置） */
  y: number;
  w: number;
  h: number;
}

export interface VirtualGrid {
  slots: GridSlot[];
  columns: number;
  cardW: number;
  cardH: number;
  imgH: number;
  totalHeight: number;
  logicalHeight: number;
  compressed: boolean;
  startIndex: number;
  endIndex: number;
  scrollToIndex: (index: number) => void;
  onScroll: () => void;
}

export const GAP = 12;
export const MIN_CARD_W = 205;
export const META_H = 74;
export const OVERSCAN_ROWS = 2;
/** 低于 Blink 33.5M px 硬上限的安全值 */
export const MAX_DISPLAY_PX = 10_000_000;
/** Windows 125%/150% DPI 下 scrollTop 与 scrollHeight 的整数差，到底时吸附到真实底部。 */
export const BOTTOM_SNAP_EPSILON = 1.5;

export interface GridMetrics {
  columns: number;
  cardW: number;
  imgH: number;
  cardH: number;
  rows: number;
  logicalHeight: number;
  displayHeight: number;
  scale: number;
  logicalTop: number;
  firstRow: number;
  lastRow: number;
  startIndex: number;
  endIndex: number;
  compressed: boolean;
}

/** 纯函数：给定总条数、容器宽度、视口高度与 scrollTop，算出网格几何。 */
export function computeGridMetrics(
  total: number,
  width: number,
  viewportH: number,
  scrollTop: number,
  overscan = OVERSCAN_ROWS,
): GridMetrics {
  const usable = Math.max(0, width - 32); // .grid 左右各 16px padding
  const columns = Math.max(1, Math.floor((usable + GAP) / (MIN_CARD_W + GAP)));
  const cardW = columns > 0 ? (usable - GAP * (columns - 1)) / columns : 0;
  const imgH = Math.max(60, Math.round(cardW * 0.72));
  const cardH = imgH + META_H + GAP;
  const rows = Math.ceil(Math.max(0, total) / columns);
  const logicalHeight = Math.max(0, rows * cardH - GAP);

  let displayHeight = logicalHeight;
  let scale = 1;
  let logicalTop = Math.max(0, scrollTop);
  let compressed = false;

  if (logicalHeight > MAX_DISPLAY_PX && logicalHeight > viewportH && viewportH > 0) {
    compressed = true;
    displayHeight = MAX_DISPLAY_PX;
    const scrollableLogical = logicalHeight - viewportH;
    const scrollableDisplay = MAX_DISPLAY_PX - viewportH;
    scale = scrollableLogical / Math.max(1, scrollableDisplay);
    logicalTop = Math.min(scrollableLogical, Math.max(0, scrollTop) * scale);
    if (scrollTop >= scrollableDisplay - BOTTOM_SNAP_EPSILON) logicalTop = scrollableLogical;
  }

  const firstRow = Math.max(0, Math.floor(logicalTop / cardH) - overscan);
  const lastRow = Math.min(rows - 1, Math.ceil((logicalTop + viewportH) / cardH) + overscan);
  const startIndex = firstRow * columns;
  const endIndex = Math.min(total, Math.max(0, (lastRow + 1) * columns));

  return {
    columns,
    cardW,
    imgH,
    cardH,
    rows,
    logicalHeight,
    displayHeight,
    scale,
    logicalTop,
    firstRow,
    lastRow,
    startIndex,
    endIndex,
    compressed,
  };
}

export function useVirtualGrid(total: number, containerRef: RefObject<HTMLDivElement>): VirtualGrid {
  const [viewport, setViewport] = useState({ w: 0, h: 0, top: 0 });
  const rafRef = useRef<number | null>(null);
  const layoutRef = useRef<GridMetrics | null>(null);
  const lastLogicalRef = useRef(0);
  const anchorRef = useRef<{ index: number; frac: number } | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      // 换列前记住「首个可视作品下标 + 行内比例」，换列后按同一作品恢复，
      // 否则压缩模式下统一按逻辑像素还原会跳到别的作品。
      const L = layoutRef.current;
      if (L && L.compressed && el.clientHeight > 0) {
        const logical = lastLogicalRef.current || el.scrollTop * L.scale;
        const rowFloat = logical / L.cardH;
        const row = Math.floor(rowFloat);
        anchorRef.current = { index: row * L.columns, frac: rowFloat - row };
      }
      setViewport((v) => ({ ...v, w: el.clientWidth, h: el.clientHeight }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [containerRef]);

  const onScroll = () => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const el = containerRef.current;
      if (el) {
        const L = layoutRef.current;
        if (L) {
          const maxLogical = Math.max(0, L.logicalHeight - el.clientHeight);
          const maxDisplay = Math.max(0, L.displayHeight - el.clientHeight);
          lastLogicalRef.current = L.compressed
            ? el.scrollTop >= maxDisplay - BOTTOM_SNAP_EPSILON
              ? maxLogical
              : Math.min(maxLogical, Math.max(0, el.scrollTop * L.scale))
            : Math.max(0, el.scrollTop);
        } else {
          lastLogicalRef.current = el.scrollTop;
        }
        setViewport((v) => (v.top === el.scrollTop ? v : { ...v, top: el.scrollTop }));
      }
    });
  };

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [containerRef]);

  // 压缩态拦截滚轮：浏览器原生一格滚轮会滚过约 4.7 倍逻辑距离（跳过 1.5+ 行），
  // 这里换算成 1:1 的逻辑滚动，滚动条拖动仍走原生比例映射。
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const L = layoutRef.current;
      if (!L || !L.compressed || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      e.preventDefault();
      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 40;
      else if (e.deltaMode === 2) dy *= el.clientHeight;
      const maxLogical = Math.max(0, L.logicalHeight - el.clientHeight);
      const maxDisplay = Math.max(0, L.displayHeight - el.clientHeight);
      const base = Math.min(maxLogical, Math.max(0, el.scrollTop * L.scale));
      const next = Math.min(maxLogical, Math.max(0, base + dy));
      lastLogicalRef.current = next;
      el.scrollTop = Math.min(maxDisplay, next / L.scale);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [containerRef]);

  // 视口尺寸变化（列数/比例变化）后，按记录的作品下标 + 行内比例恢复位置。
  useEffect(() => {
    const el = containerRef.current;
    const a = anchorRef.current;
    const L = layoutRef.current;
    anchorRef.current = null;
    if (!el || !a || !L) return;
    const row = Math.floor(a.index / L.columns);
    const maxLogical = Math.max(0, L.logicalHeight - el.clientHeight);
    const logical = Math.min(maxLogical, Math.max(0, (row + a.frac) * L.cardH));
    const target = L.compressed
      ? Math.min(Math.max(0, L.displayHeight - el.clientHeight), logical / L.scale)
      : logical;
    if (Math.abs(el.scrollTop - target) > 1) el.scrollTop = target;
    lastLogicalRef.current = logical;
    // 只在视口宽高变化时执行
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewport.w, viewport.h]);

  return useMemo(() => {
    const m = computeGridMetrics(total, viewport.w, viewport.h, viewport.top);
    layoutRef.current = m;

    const slots: GridSlot[] = [];
    for (let i = m.startIndex; i < m.endIndex; i++) {
      const row = Math.floor(i / m.columns);
      const col = i % m.columns;
      const logicalY = row * m.cardH;
      // 压缩模式下卡片按“当前滚动位置 + 逻辑偏移”摆放；普通模式直接按逻辑坐标。
      const y = m.compressed ? Math.max(0, viewport.top + (logicalY - m.logicalTop)) : logicalY;
      slots.push({
        index: i,
        x: col * (m.cardW + GAP),
        y,
        w: m.cardW,
        h: m.cardH - GAP,
      });
    }

    return {
      slots,
      columns: m.columns,
      cardW: m.cardW,
      cardH: m.cardH,
      imgH: m.imgH,
      totalHeight: m.displayHeight,
      logicalHeight: m.logicalHeight,
      compressed: m.compressed,
      startIndex: m.startIndex,
      endIndex: m.endIndex,
      scrollToIndex: (index: number) => {
        const el = containerRef.current;
        if (!el || m.cardH <= 0) return;
        const row = Math.floor(index / m.columns);
        const logicalTarget = Math.max(0, row * m.cardH - el.clientHeight / 2 + m.cardH / 2);
        const top = m.compressed
          ? Math.min(MAX_DISPLAY_PX - el.clientHeight, logicalTarget / m.scale)
          : logicalTarget;
        el.scrollTo({ top: Math.max(0, top), behavior: m.compressed ? 'auto' : 'smooth' });
      },
      onScroll,
    };
  }, [total, viewport, containerRef]);
}
