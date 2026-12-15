// 常用筛选预设：只保存“可移植筛选声明”，标签存原始词 + 匹配模式，不存集合局部 tagId。
// 日期支持 none / relative / absolute，应用时再展开。

import type { SortMode } from '../types';

export interface PortableTagTerm {
  pattern: string;
  mode: 'exact' | 'contains';
}

export type PresetDateSpec =
  | { kind: 'none' }
  | { kind: 'relative'; days: number }
  | { kind: 'absolute'; startSec?: number; endSec?: number };

export interface PortableFilterSnapshot {
  sortMode: SortMode;
  hideAI?: boolean;
  hideSuspectedAI?: boolean;
  hideBookmarked?: boolean;
  r18Mode?: 'all' | 'safe' | 'r18';
  minBookmarks?: number;
  minWidth?: number;
  minHeight?: number;
  orientation?: 'all' | 'landscape' | 'portrait' | 'square';
  singlePageOnly?: boolean;
  maxPerArtist?: number;
  tagMatchMode?: 'contains' | 'exact';
  dateSpec: PresetDateSpec;
  includeTags: PortableTagTerm[];
  excludeTags: PortableTagTerm[];
}

export interface FilterPreset {
  id: string;
  name: string;
  filter: PortableFilterSnapshot;
  createdAt: number;
  updatedAt: number;
}

interface FilterPresetStore {
  version: 1;
  items: FilterPreset[];
}

const KEY = 'filterPresets';
export const FILTER_PRESET_LIMIT = 50;

export function resolvePresetDate(spec: PresetDateSpec, nowSec: number): { dateStart: number; dateEnd: number } {
  if (spec.kind === 'relative') {
    const days = Math.max(0, spec.days);
    return { dateStart: Math.floor(nowSec - days * 86_400), dateEnd: 0 };
  }
  if (spec.kind === 'absolute') {
    return { dateStart: spec.startSec ?? 0, dateEnd: spec.endSec ?? 0 };
  }
  return { dateStart: 0, dateEnd: 0 };
}

function sanitize(items: unknown): FilterPreset[] {
  if (!Array.isArray(items)) return [];
  return items
    .filter(
      (x): x is FilterPreset =>
        !!x && typeof x.id === 'string' && typeof x.name === 'string' && !!x.filter && typeof x.filter === 'object',
    )
    .map((x) => ({
      ...x,
      filter: {
        ...x.filter,
        includeTags: Array.isArray(x.filter.includeTags) ? x.filter.includeTags : [],
        excludeTags: Array.isArray(x.filter.excludeTags) ? x.filter.excludeTags : [],
        dateSpec: x.filter.dateSpec ?? { kind: 'none' },
      },
      createdAt: x.createdAt || 0,
      updatedAt: x.updatedAt || 0,
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, FILTER_PRESET_LIMIT);
}

export async function loadFilterPresets(): Promise<FilterPreset[]> {
  const store = await getMetaStore();
  return store;
}

async function getMetaStore(): Promise<FilterPreset[]> {
  const { getMeta } = await import('./repo');
  const store = await getMeta<FilterPresetStore | null>(KEY, null);
  if (store && typeof store === 'object') return sanitize(store.items);
  return [];
}

export async function saveFilterPresets(items: FilterPreset[]): Promise<FilterPreset[]> {
  const { setMeta } = await import('./repo');
  const next = sanitize(items);
  await setMeta(KEY, { version: 1, items: next } satisfies FilterPresetStore);
  return next;
}

export function newFilterPresetId(): string {
  return `preset_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

export function upsertFilterPreset(
  items: FilterPreset[],
  name: string,
  filter: PortableFilterSnapshot,
  existingId?: string,
): FilterPreset[] {
  const now = Date.now();
  const trimmed = name.trim() || `预设 ${new Date(now).toLocaleString('zh-CN')}`;
  if (existingId) {
    return items.map((p) =>
      p.id === existingId ? { ...p, name: trimmed, filter, updatedAt: now } : p,
    );
  }
  const preset: FilterPreset = {
    id: newFilterPresetId(),
    name: trimmed,
    filter,
    createdAt: now,
    updatedAt: now,
  };
  return [preset, ...items];
}
