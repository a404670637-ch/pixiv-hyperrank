// 全局本地屏蔽规则：存在 meta 表的 muteRules key 下，跨所有集合生效。
// 首次加载时把旧版 blockedUsers 一次性迁移进来；旧 key 保留只读，不再写入。

import { getMeta, setMeta } from './repo';
import { emptyMuteRules, type MuteRules, type MutedTagRule, type MutedUserRule } from '../types';
import { normalizeTagText } from '../worker/mute-match';

const MUTE_KEY = 'muteRules';
const LEGACY_BLOCKED_KEY = 'blockedUsers';

function sanitize(input: Partial<MuteRules> | null | undefined): MuteRules {
  const base = emptyMuteRules();
  if (!input || typeof input !== 'object') return base;
  const tags = Array.isArray(input.tags)
    ? input.tags.filter(
        (t): t is MutedTagRule =>
          !!t && typeof t.pattern === 'string' && t.pattern.trim().length > 0 && (t.mode === 'exact' || t.mode === 'contains'),
      )
    : [];
  const users = Array.isArray(input.users)
    ? input.users.filter((u): u is MutedUserRule => !!u && Number.isFinite(u.userId) && u.userId > 0)
    : [];
  return {
    version: 1,
    enabled: input.enabled !== false,
    tags: dedupeTags(tags),
    keywords: Array.isArray(input.keywords) ? input.keywords.filter((k) => !!k && typeof k.keyword === 'string') : [],
    users: dedupeUsers(users),
  };
}

function dedupeTags(tags: MutedTagRule[]): MutedTagRule[] {
  const seen = new Set<string>();
  const out: MutedTagRule[] = [];
  for (const t of tags) {
    const key = `${t.mode}|${normalizeTagText(t.pattern)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...t, pattern: t.pattern.trim() });
  }
  return out;
}

function dedupeUsers(users: MutedUserRule[]): MutedUserRule[] {
  const seen = new Set<number>();
  const out: MutedUserRule[] = [];
  for (const u of users) {
    if (seen.has(u.userId)) continue;
    seen.add(u.userId);
    out.push({ ...u, userId: Math.round(u.userId) });
  }
  return out;
}

/** 加载规则；旧版只有 blockedUsers 时惰性迁移一次。 */
export async function loadMuteRules(): Promise<MuteRules> {
  const existing = await getMeta<MuteRules | null>(MUTE_KEY, null);
  if (existing && typeof existing === 'object') return sanitize(existing);
  const legacy = await getMeta<number[]>(LEGACY_BLOCKED_KEY, []);
  const rules = sanitize({
    ...emptyMuteRules(),
    users: (Array.isArray(legacy) ? legacy : []).map((userId) => ({ userId, addedAt: 0 })),
  });
  await setMeta(MUTE_KEY, rules);
  return rules;
}

export async function saveMuteRules(rules: MuteRules): Promise<MuteRules> {
  const next = sanitize(rules);
  await setMeta(MUTE_KEY, next);
  return next;
}

/** 当前实际生效的拉黑画师（总开关关闭时为空）。 */
export function effectiveBlockedUsers(rules: MuteRules): number[] {
  if (!rules.enabled) return [];
  return rules.users.map((u) => u.userId);
}

export function muteRuleCount(rules: MuteRules): number {
  return rules.tags.length + rules.users.length;
}

export function addMuteTagRule(rules: MuteRules, pattern: string, mode: MutedTagRule['mode']): MuteRules {
  const next: MuteRules = { ...rules, tags: [...rules.tags] };
  const normalized = normalizeTagText(pattern);
  if (!normalized) return rules;
  const exists = rules.tags.some((t) => t.mode === mode && normalizeTagText(t.pattern) === normalized);
  if (!exists) next.tags.push({ pattern: pattern.trim(), mode, addedAt: Date.now() });
  return next;
}

export function removeMuteTagRule(rules: MuteRules, index: number): MuteRules {
  return { ...rules, tags: rules.tags.filter((_, i) => i !== index) };
}

export function addMuteUserRule(rules: MuteRules, userId: number, userName?: string): MuteRules {
  if (!Number.isFinite(userId) || userId <= 0) return rules;
  if (rules.users.some((u) => u.userId === userId)) return rules;
  return {
    ...rules,
    users: [...rules.users, { userId: Math.round(userId), userName, addedAt: Date.now() }],
  };
}

export function removeMuteUserRule(rules: MuteRules, userId: number): MuteRules {
  return { ...rules, users: rules.users.filter((u) => u.userId !== userId) };
}
