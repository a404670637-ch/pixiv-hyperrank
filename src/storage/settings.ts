// 设置读写：放在 IndexedDB（而不是 chrome.storage），
// 因为 offscreen document 只暴露有限的 chrome.* API，但 IndexedDB 完全可用。

import { DEFAULT_SETTINGS, type Settings, type HrEvent } from '../types';
import { getMeta, setMeta } from './repo';

const KEY = 'settings';

export async function getSettings(): Promise<Settings> {
  const saved = await getMeta<Partial<Settings>>(KEY, {});
  const settings: Settings = { ...DEFAULT_SETTINGS, ...saved };
  // 迁移：旧默认值 12 万从未在 UI 暴露过，统一抬到 30 万
  if (settings.maxWorksPerCollection === 120_000) {
    settings.maxWorksPerCollection = DEFAULT_SETTINGS.maxWorksPerCollection;
    await setMeta(KEY, settings);
  }
  // 迁移：旧版 A 详情上限 3000 没有 UI 入口，默认降到 300（用户仍可在 UI 调回）
  if (settings.detailLimit === 3_000) {
    settings.detailLimit = DEFAULT_SETTINGS.detailLimit;
    await setMeta(KEY, settings);
  }
  return settings;
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const current = await getSettings();
  const next: Settings = { ...current, ...patch };
  await setMeta(KEY, next);
  return next;
}

export function broadcast(event: HrEvent): void {
  try {
    void chrome.runtime.sendMessage(event).catch(() => undefined);
  } catch {
    // 没有监听者时会抛错，忽略
  }
}
