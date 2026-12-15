// 本地搜索历史：只记录“正式提交建库”的 Tag / 画师查询；存在 meta 表，零 schema 变更。
// 同 key（kind + 规范化查询 + 匹配范围）只保留一条，重复提交置顶并累加 useCount。

import { getMeta, setMeta } from './repo';
import { collectionKeyOf, normalizeSearchQuery, type CollectionRef, type SearchTarget } from '../types';

export interface SearchHistoryItem {
  key: string;
  kind: 'tag' | 'artist';
  rawQuery: string;
  normalizedQuery: string;
  searchTarget?: SearchTarget;
  label?: string;
  lastUsedAt: number;
  useCount: number;
}

interface SearchHistoryStore {
  version: 1;
  items: SearchHistoryItem[];
}

const KEY = 'searchHistory';
export const SEARCH_HISTORY_LIMIT = 100;

function sanitize(items: unknown): SearchHistoryItem[] {
  if (!Array.isArray(items)) return [];
  return items
    .filter(
      (x): x is SearchHistoryItem =>
        !!x && typeof x.key === 'string' && (x.kind === 'tag' || x.kind === 'artist') && typeof x.rawQuery === 'string',
    )
    .map((x) => ({
      ...x,
      normalizedQuery: typeof x.normalizedQuery === 'string' ? x.normalizedQuery : normalizeSearchQuery(x.rawQuery),
      lastUsedAt: typeof x.lastUsedAt === 'number' ? x.lastUsedAt : 0,
      useCount: typeof x.useCount === 'number' ? x.useCount : 1,
    }))
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    .slice(0, SEARCH_HISTORY_LIMIT);
}

export async function loadSearchHistory(): Promise<SearchHistoryItem[]> {
  const store = await getMeta<SearchHistoryStore | null>(KEY, null);
  if (store && typeof store === 'object') return sanitize(store.items);
  return [];
}

async function write(items: SearchHistoryItem[]): Promise<SearchHistoryItem[]> {
  const next = sanitize(items);
  await setMeta(KEY, { version: 1, items: next } satisfies SearchHistoryStore);
  return next;
}

/** 纯合并逻辑：同 key 置顶并 useCount+1，超出上限截断。 */
export function mergeSearchHistory(
  items: SearchHistoryItem[],
  ref: CollectionRef,
  now = Date.now(),
): SearchHistoryItem[] {
  if (ref.kind !== 'tag' && ref.kind !== 'artist') return items;
  const key = collectionKeyOf(ref);
  const existing = items.find((x) => x.key === key);
  const item: SearchHistoryItem = {
    key,
    kind: ref.kind,
    rawQuery: ref.id,
    normalizedQuery: normalizeSearchQuery(ref.id),
    searchTarget: ref.kind === 'tag' ? ref.searchTarget ?? 'partial' : undefined,
    label: ref.label,
    lastUsedAt: now,
    useCount: (existing?.useCount ?? 0) + 1,
  };
  return sanitize([item, ...items.filter((x) => x.key !== key)]);
}

/** 正式提交建库时调用：同 key 置顶并 useCount+1。 */
export async function recordSearch(ref: CollectionRef): Promise<SearchHistoryItem[]> {
  const items = await loadSearchHistory();
  if (ref.kind !== 'tag' && ref.kind !== 'artist') return items;
  return write(mergeSearchHistory(items, ref));
}

/** 点击已有集合的历史条目时只刷新时间，不增加 useCount。 */
export async function touchSearchHistory(key: string): Promise<SearchHistoryItem[]> {
  const items = await loadSearchHistory();
  const now = Date.now();
  return write(items.map((x) => (x.key === key ? { ...x, lastUsedAt: now } : x)));
}

export async function removeSearchHistory(key: string): Promise<SearchHistoryItem[]> {
  const items = await loadSearchHistory();
  return write(items.filter((x) => x.key !== key));
}

export async function clearSearchHistory(): Promise<void> {
  await setMeta(KEY, { version: 1, items: [] } satisfies SearchHistoryStore);
}
