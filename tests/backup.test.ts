import { describe, expect, it } from 'vitest';
import {
  BACKUP_MAGIC,
  assertNoSecrets,
  decodeViewHistoryBackup,
  encodeViewHistoryRecords,
  mergeArtistGroups,
  mergeBookmarkGroups,
  mergeCollectionsBackup,
  mergeFilterPresets,
  mergeMuteRules,
  mergeSearchHistoryItems,
  mergeSettings,
  mergeViewHistoryRecords,
  summarizeBackup,
  validateBackupPayload,
  type HyperRankBackupV1,
} from '../src/storage/backup';
import { DEFAULT_SETTINGS, type CollectionMeta, type ViewHistoryRecord } from '../src/types';

function validBackup(over: Partial<HyperRankBackupV1> = {}): HyperRankBackupV1 {
  return {
    magic: BACKUP_MAGIC,
    schemaVersion: 1,
    appVersion: '1.12.0',
    exportedAt: 1_800_000_000_000,
    includedSections: ['settings'],
    accounts: [{ userId: 111, userName: 'test' }],
    data: {
      settings: { defaultEngine: 'app', maxWorksPerCollection: 300000 },
    },
    ...over,
  };
}

describe('备份防泄漏守卫', () => {
  it('正常备份可通过；嵌套 token/cookie/verifier 会抛错', () => {
    expect(() => assertNoSecrets(validBackup())).not.toThrow();
    expect(() => assertNoSecrets({ a: { refresh_token: 'x' } })).toThrow(/敏感字段/);
    expect(() => assertNoSecrets({ list: [{ cookie: 'a' }] })).toThrow(/敏感字段/);
    expect(() => assertNoSecrets({ code_verifier: 'x' })).toThrow(/敏感字段/);
  });
});

describe('备份校验与清洗', () => {
  it('错误 magic / 更高版本 / 非对象 给出明确错误', () => {
    expect(validateBackupPayload(null).ok).toBe(false);
    expect(validateBackupPayload({ ...validBackup(), magic: 'nope' }).error).toMatch(/不是 Pixiv HyperRank 备份/);
    expect(validateBackupPayload({ ...validBackup(), schemaVersion: 99 }).error).toMatch(/更新版本/);
    expect(validateBackupPayload({ ...validBackup(), schemaVersion: 0 }).ok).toBe(false);
  });

  it('脏条目被跳过并产出 warnings，合法条目保留', () => {
    const raw = {
      ...validBackup(),
      data: {
        settings: { defaultEngine: 'bad', maxRequestsPerRun: 50 },
        collections: [
          { key: 'tag:good', kind: 'tag', label: 'good' },
          { key: 'tag:bad', kind: 'artist', label: 'mismatch' },
          { nope: true },
        ],
        searchHistory: [
          { key: 'tag:a', kind: 'tag', rawQuery: 'a', lastUsedAt: 5, useCount: 2 },
          { key: 'boo', kind: 'tag', rawQuery: 'x' },
          null,
        ],
        filterPresets: [
          { id: 'p1', name: 'P', filter: { sortMode: 'bookmarks', dateSpec: { kind: 'none' }, includeTags: [{ pattern: '足', mode: 'contains' }], excludeTags: [] }, createdAt: 1, updatedAt: 2 },
          { id: 'p2', name: 'bad', filter: null },
        ],
        muteRules: { enabled: true, tags: [{ pattern: 'a', mode: 'exact', addedAt: 1 }, { pattern: '  ' }], users: [{ userId: 3, userName: 'u' }, { userId: -1 }], keywords: [] },
        viewHistory: { sources: ['tag:a'], rows: [[1, Date.now(), 2, 0], ['bad', 1, 1, 0]] },
      },
    };
    const r = validateBackupPayload(raw, { nowMs: Date.now() });
    expect(r.ok).toBe(true);
    const b = r.backup!;
    expect(b.data.settings).toEqual({ maxRequestsPerRun: 50 });
    expect(b.data.collections?.map((c) => c.key)).toEqual(['tag:good']);
    expect(b.data.searchHistory?.map((x) => x.key)).toEqual(['tag:a']);
    expect(b.data.filterPresets?.map((x) => x.id)).toEqual(['p1']);
    expect(b.data.muteRules?.tags).toHaveLength(1);
    expect(b.data.muteRules?.users).toHaveLength(1);
    expect(b.data.viewHistory?.rows).toHaveLength(1);
    expect(r.warnings.length).toBeGreaterThanOrEqual(4);
  });
});

describe('合并幂等性', () => {
  it('搜索历史：重复合并 useCount/lastUsedAt 取 max，不翻倍', () => {
    const b = [{ key: 'tag:a', kind: 'tag' as const, rawQuery: 'a', normalizedQuery: 'a', label: 'a', lastUsedAt: 100, useCount: 3 }];
    const first = mergeSearchHistoryItems([], b, 'merge');
    expect(first.items[0].useCount).toBe(3);
    const second = mergeSearchHistoryItems(first.items, b, 'merge');
    expect(second.items[0].useCount).toBe(3);
    expect(second.items[0].lastUsedAt).toBe(100);
    expect(second.added + second.updated).toBe(0);
  });

  it('筛选预设：同名同内容去重；同名不同内容重命名为 (导入)', () => {
    const filter = {
      sortMode: 'bookmarks' as const,
      dateSpec: { kind: 'none' as const },
      includeTags: [{ pattern: '足', mode: 'contains' as const }],
      excludeTags: [],
    };
    const base = { id: 'p1', name: '预设', filter, createdAt: 1, updatedAt: 2 };
    const local = [{ ...base }];
    const same = mergeFilterPresets(local, [base], 'merge');
    expect(same.items).toHaveLength(1);
    expect(same.skipped).toBe(1);
    const diff = mergeFilterPresets(local, [{ ...base, id: 'p2', filter: { ...filter, minBookmarks: 100 } }], 'merge');
    expect(diff.items).toHaveLength(2);
    expect(diff.items.some((p) => p.name === '预设 (导入)')).toBe(true);
  });

  it('屏蔽规则：标签 NFKC/大小写归一化去重、画师并集、enabled 保留本地', () => {
    const local = {
      version: 1 as const,
      enabled: false,
      tags: [{ pattern: 'ABC', mode: 'exact' as const, addedAt: 1 }],
      users: [{ userId: 1, userName: '', addedAt: 1 }],
      keywords: [],
    };
    const incoming = {
      version: 1 as const,
      enabled: true,
      tags: [
        { pattern: 'ａｂｃ', mode: 'exact' as const, addedAt: 2 },
        { pattern: '新词', mode: 'contains' as const, addedAt: 3 },
      ],
      users: [
        { userId: 1, userName: 'name', addedAt: 2 },
        { userId: 2, userName: 'u2', addedAt: 2 },
      ],
      keywords: [{ keyword: 'kw', addedAt: 1 }],
    };
    const r = mergeMuteRules(local, incoming, 'merge');
    expect(r.rules.enabled).toBe(false);
    expect(r.rules.tags).toHaveLength(2);
    expect(r.rules.users).toHaveLength(2);
    expect(r.rules.users.find((u) => u.userId === 1)?.userName).toBe('name');
    expect(r.addedTags).toBe(1);
    expect(r.addedUsers).toBe(1);
  });

  it('分组：按 id/name 合并，pid/userId 并集无重复（两次合并幂等）', () => {
    const local = [{ id: 'g1', name: 'G', pids: [1, 2], createdAt: 1, updatedAt: 2 }];
    const incoming = [{ id: 'g2', name: 'G', pids: [2, 3], createdAt: 5, updatedAt: 3 }];
    const r1 = mergeBookmarkGroups(local, incoming, 'merge');
    expect(r1.groups).toHaveLength(1);
    expect(r1.groups[0].pids).toEqual([1, 2, 3]);
    const r2 = mergeBookmarkGroups(r1.groups, incoming, 'merge');
    expect(r2.groups[0].pids).toEqual([1, 2, 3]);
    const a = mergeArtistGroups([{ id: 'a1', name: 'A', userIds: [10], createdAt: 1, updatedAt: 1 }], [{ id: 'a1', name: 'A', userIds: [10, 20], createdAt: 1, updatedAt: 2 }], 'merge');
    expect(a.groups[0].userIds).toEqual([10, 20]);
  });

  it('集合清单：本地已存在保留 count/快照，只补 maxWorksOverride；新集合创建 count=0 骨架', () => {
    const local: CollectionMeta[] = [
      { key: 'tag:原神', kind: 'tag', id: '原神', label: '原神', count: 120000, engines: ['app'], updatedAt: 123 },
    ];
    const incoming = [
      { key: 'tag:原神', kind: 'tag' as const, label: '原神', maxWorksOverride: 500000 },
      { key: 'tag:新目标', kind: 'tag' as const, label: '新目标' },
    ];
    const r = mergeCollectionsBackup(local, incoming, 999);
    expect(r.collections.find((c) => c.key === 'tag:原神')?.count).toBe(120000);
    expect(r.collections.find((c) => c.key === 'tag:原神')?.maxWorksOverride).toBe(500000);
    const added = r.collections.find((c) => c.key === 'tag:新目标');
    expect(added?.count).toBe(0);
    expect(added?.label).toBe('新目标');
    expect(r.added).toBe(1);
  });

  it('设置只覆盖白名单字段，忽略未知字段', () => {
    const r = mergeSettings(DEFAULT_SETTINGS, { defaultEngine: 'app', maxRequestsPerRun: 100 });
    expect(r.defaultEngine).toBe('app');
    expect(r.maxRequestsPerRun).toBe(100);
    expect((r as unknown as { evil?: unknown }).evil).toBeUndefined();
  });
});

describe('浏览历史紧凑格式', () => {
  it('导出过滤 365 天外记录、按来源表压缩，往返还原', () => {
    const now = 1_800_000_000_000;
    const records: ViewHistoryRecord[] = [
      { pid: 1, viewedAt: now - 1000, viewCount: 3, sourceCollectionKey: 'tag:a' },
      { pid: 2, viewedAt: now - 90_000, viewCount: 1, sourceCollectionKey: 'tag:a' },
      { pid: 3, viewedAt: now - 400 * 86_400_000, viewCount: 1, sourceCollectionKey: 'tag:a' },
    ];
    const compact = encodeViewHistoryRecords(records, now);
    expect(compact.rows).toHaveLength(2);
    expect(compact.sources).toEqual(['tag:a']);
    const decoded = decodeViewHistoryBackup(compact, now);
    expect(decoded.map((r) => r.pid).sort()).toEqual([1, 2]);
    expect(decoded.find((r) => r.pid === 1)?.viewCount).toBe(3);
  });

  it('合并浏览历史：viewedAt/viewCount 取最大、来源取较新，重复合并幂等', () => {
    const now = 1_800_000_000_000;
    const local: ViewHistoryRecord[] = [{ pid: 1, viewedAt: now - 10, viewCount: 2, sourceCollectionKey: 'tag:a' }];
    const incoming: ViewHistoryRecord[] = [{ pid: 1, viewedAt: now - 5, viewCount: 1, sourceCollectionKey: 'tag:b' }, { pid: 2, viewedAt: now - 3, viewCount: 1 }];
    const r1 = mergeViewHistoryRecords(local, incoming, 'merge', now);
    expect(r1.records.find((r) => r.pid === 1)).toMatchObject({ viewedAt: now - 5, viewCount: 2, sourceCollectionKey: 'tag:b' });
    const r2 = mergeViewHistoryRecords(r1.records, incoming, 'merge', now);
    expect(r2.records.find((r) => r.pid === 1)?.viewedAt).toBe(now - 5);
    expect(r2.records.find((r) => r.pid === 1)?.viewCount).toBe(2);
  });
});

describe('备份摘要', () => {
  it('summarizeBackup 列出各分区数量', () => {
    const b = validBackup({
      data: {
        settings: {},
        collections: [{ key: 'tag:a', kind: 'tag', label: 'a' }],
        searchHistory: [],
        muteRules: { version: 1, enabled: true, tags: [], users: [], keywords: [] },
        viewHistory: { sources: [], rows: [[1, 2, 1, -1]] },
      },
    });
    const lines = summarizeBackup(b);
    expect(lines.join(' | ')).toContain('集合清单 1 个');
    expect(lines.join(' | ')).toContain('浏览历史 1 条');
  });
});
