// 全局屏蔽规则的文本匹配（纯函数，供 Worker / 测试共用）。
// 标签名与别名统一做 NFKC + 小写，避免全角/大小写/繁简差异漏判。

import type { MutedTagRule } from '../types';

export function normalizeTagText(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

/** 一个标签（正式名 + 别名）是否命中某条屏蔽规则。 */
export function tagMatchesMuteRule(
  name: string,
  aliases: readonly string[] | undefined,
  rule: Pick<MutedTagRule, 'pattern' | 'mode'>,
): boolean {
  const pattern = normalizeTagText(rule.pattern);
  if (!pattern) return false;
  const candidates = [name, ...(aliases ?? [])];
  for (const raw of candidates) {
    const value = normalizeTagText(raw);
    if (!value) continue;
    if (rule.mode === 'contains' ? value.includes(pattern) : value === pattern) return true;
  }
  return false;
}

/** 一条作品的所有标签/别名是否命中任意一条屏蔽规则。 */
export function workMutedByTagRules(
  tags: readonly string[],
  aliases: readonly (readonly string[])[] | undefined,
  rules: readonly Pick<MutedTagRule, 'pattern' | 'mode'>[],
): boolean {
  if (rules.length === 0) return false;
  for (let i = 0; i < tags.length; i++) {
    const name = tags[i];
    const al = aliases?.[i];
    for (const rule of rules) {
      if (tagMatchesMuteRule(name, al, rule)) return true;
    }
  }
  return false;
}
