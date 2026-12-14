// 标签整数化字典 + 升序倒排索引（CSR 基线 + 增量）+ 双语别名词典。
//
// - names/aliasList 平行数组，保存“正式 tag 名”与官方译名（zh / en / romaji…）
// - 基线倒排用 CSR：csrOffsets[tid]..csrOffsets[tid+1] 指向 csrRows 的区间，
//   单块 Uint32Array，没有“每个 tag 一个数组对象”的开销（40 万级省几十 MB）
// - 压缩之后新增的行进 delta（Map<tid, number[]>），查询时按 tag 懒合并并缓存
// - fuzzy() 支持子串匹配（“足” → 裸足/足裏/素足…），按库内作品数排序
// - 导出格式：字典 v2（名字 + 别名）；倒排 v2（CSR），兼容读取旧版 v1

const DICT_MAGIC = 0x50585444; // 'PXTD'
const INDEX_MAGIC = 0x50585449; // 'PXTI'
const DICT_VERSION = 2;
const INDEX_VERSION = 2;

export interface FuzzyTag {
  id: number;
  name: string;
  aliases: string[];
  count: number;
}

/** 合并两个升序数组并去重。 */
function mergeSorted(a: Uint32Array, b: readonly number[]): Uint32Array {
  const out = new Uint32Array(a.length + b.length);
  let i = 0;
  let j = 0;
  let k = 0;
  let last = -1;
  while (i < a.length && j < b.length) {
    const v = a[i] <= b[j] ? a[i++] : b[j++];
    if (v !== last) {
      out[k++] = v;
      last = v;
    }
  }
  while (i < a.length) {
    const v = a[i++];
    if (v !== last) {
      out[k++] = v;
      last = v;
    }
  }
  while (j < b.length) {
    const v = b[j++];
    if (v !== last) {
      out[k++] = v;
      last = v;
    }
  }
  return k === out.length ? out : out.slice(0, k);
}

export class TagIndex {
  public readonly names: string[] = [];
  public readonly aliasList: string[][] = [];
  private readonly byName = new Map<string, number>();

  /** CSR 基线：offsets 长度 = numTags + 1 */
  private csrOffsets: Uint32Array = new Uint32Array(1);
  private csrRows: Uint32Array = new Uint32Array(0);
  /** 压缩后新增行的倒排增量（行号升序） */
  private readonly delta = new Map<number, number[]>();
  /** 查询用的基线+增量合并缓存（仅 delta 非空的 tag） */
  private readonly merged = new Map<number, Uint32Array>();

  public get size(): number {
    return this.names.length;
  }

  /** 保证 offsets 覆盖 0..numTags 且新 tag 的区间为空。 */
  private ensureOffsets(numTags: number): void {
    if (this.csrOffsets.length >= numTags + 1) return;
    const next = new Uint32Array(numTags + 1);
    next.set(this.csrOffsets);
    next.fill(this.csrRows.length, this.csrOffsets.length, next.length);
    this.csrOffsets = next;
  }

  public idOf(name: string): number {
    const existing = this.byName.get(name);
    if (existing !== undefined) return existing;
    const id = this.names.length;
    this.names.push(name);
    this.aliasList.push([]);
    this.byName.set(name, id);
    this.ensureOffsets(id + 1);
    return id;
  }

  public idOfNoCreate(name: string): number | undefined {
    return this.byName.get(name);
  }

  /** 登记某个 tag 的官方译名（会把“中文名 → tagId”反向索引一起建好） */
  public addAliases(tagId: number, aliases: readonly string[]): void {
    if (tagId < 0 || tagId >= this.names.length) return;
    const bucket = this.aliasList[tagId];
    const existing = new Set(bucket.map((a) => a.toLowerCase()));
    for (const raw of aliases) {
      const alias = raw.trim();
      if (!alias) continue;
      const key = alias.toLowerCase();
      if (existing.has(key)) continue;
      existing.add(key);
      bucket.push(alias);
    }
  }

  public addRow(row: number, tagIds: readonly number[]): void {
    if (tagIds.length === 0) return;
    const seen = new Set<number>();
    for (const tid of tagIds) {
      if (seen.has(tid)) continue;
      seen.add(tid);
      this.ensureOffsets(tid + 1);
      let list = this.delta.get(tid);
      if (!list) {
        list = [];
        this.delta.set(tid, list);
      }
      const last = list.length > 0 ? list[list.length - 1] : -1;
      if (last < row) {
        list.push(row);
      } else if (last > row) {
        let i = list.length - 1;
        while (i >= 0 && list[i] > row) i--;
        if (list[i] === row) continue;
        list.splice(i + 1, 0, row);
      } else {
        continue;
      }
      this.merged.delete(tid);
    }
  }

  /** 兼容旧调用：现在倒排是懒合并，不再需要显式 finalize。 */
  public finalize(): void {
    // no-op
  }

  public listOf(tagId: number): Uint32Array | undefined {
    if (tagId < 0 || tagId + 1 >= this.csrOffsets.length) return undefined;
    const start = this.csrOffsets[tagId];
    const end = this.csrOffsets[tagId + 1];
    const d = this.delta.get(tagId);
    if (!d || d.length === 0) {
      return start === end ? undefined : this.csrRows.subarray(start, end);
    }
    let m = this.merged.get(tagId);
    if (!m) {
      m = mergeSorted(this.csrRows.subarray(start, end), d);
      this.merged.set(tagId, m);
    }
    return m.length > 0 ? m : undefined;
  }

  public countOf(tagId: number): number {
    return this.listOf(tagId)?.length ?? 0;
  }

  public findIds(names: readonly string[]): number[] {
    const out: number[] = [];
    for (const name of names) {
      const id = this.byName.get(name);
      if (id !== undefined) out.push(id);
    }
    return out;
  }

  public namesOf(ids: readonly number[]): string[] {
    return ids.map((id) => this.names[id]).filter((n): n is string => typeof n === 'string');
  }

  public hasName(name: string): boolean {
    return this.byName.has(name);
  }

  /** 子串匹配（正式名或任意别名包含 query），按作品数降序 */
  public fuzzy(query: string, limit = 200): FuzzyTag[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const hits = new Set<number>();
    for (let id = 0; id < this.names.length; id++) {
      if (this.names[id].toLowerCase().includes(q)) {
        hits.add(id);
        continue;
      }
      const aliases = this.aliasList[id];
      if (aliases && aliases.some((a) => a.toLowerCase().includes(q))) hits.add(id);
    }
    const out: FuzzyTag[] = [];
    for (const id of hits) {
      out.push({ id, name: this.names[id], aliases: this.aliasList[id] ?? [], count: this.countOf(id) });
    }
    out.sort((a, b) => b.count - a.count);
    return out.slice(0, limit);
  }

  public clear(): void {
    this.names.length = 0;
    this.aliasList.length = 0;
    this.byName.clear();
    this.csrOffsets = new Uint32Array(1);
    this.csrRows = new Uint32Array(0);
    this.delta.clear();
    this.merged.clear();
  }

  /** 把增量并进 CSR 基线，清空 delta（压缩导出前调用，避免 delta 长期增长）。 */
  public compact(): void {
    if (this.delta.size === 0) return;
    const numTags = this.csrOffsets.length - 1;
    const offsets = new Uint32Array(numTags + 1);
    const extraTotal = [...this.delta.values()].reduce((n, l) => n + l.length, 0);
    const rows = new Uint32Array(this.csrRows.length + extraTotal);
    let cursor = 0;
    for (let tid = 0; tid < numTags; tid++) {
      offsets[tid] = cursor;
      const start = this.csrOffsets[tid];
      const end = this.csrOffsets[tid + 1];
      const d = this.delta.get(tid);
      if (!d || d.length === 0) {
        rows.set(this.csrRows.subarray(start, end), cursor);
        cursor += end - start;
        continue;
      }
      const base = this.csrRows.subarray(start, end);
      let i = 0;
      let j = 0;
      let last = -1;
      while (i < base.length && j < d.length) {
        const v = base[i] <= d[j] ? base[i++] : d[j++];
        if (v !== last) {
          rows[cursor++] = v;
          last = v;
        }
      }
      while (i < base.length) {
        const v = base[i++];
        if (v !== last) {
          rows[cursor++] = v;
          last = v;
        }
      }
      while (j < d.length) {
        const v = d[j++];
        if (v !== last) {
          rows[cursor++] = v;
          last = v;
        }
      }
    }
    offsets[numTags] = cursor;
    this.csrOffsets = offsets;
    this.csrRows = cursor === rows.length ? rows : rows.slice(0, cursor);
    this.delta.clear();
    this.merged.clear();
  }

  /** 物理重排后按 oldRow→newRow 映射倒排行号，并保持每个 tag 的升序。 */
  public remapRows(oldToNew: Uint32Array): void {
    const n = oldToNew.length;
    if (this.csrRows.length > 0) {
      const rows = new Uint32Array(this.csrRows.length);
      const numTags = this.csrOffsets.length - 1;
      for (let tid = 0; tid < numTags; tid++) {
        const start = this.csrOffsets[tid];
        const end = this.csrOffsets[tid + 1];
        for (let p = start; p < end; p++) {
          const old = this.csrRows[p];
      
          rows[p] = old < n ? oldToNew[old] : 0;
        }
        rows.subarray(start, end).sort();
      }
      this.csrRows = rows;
    }
    for (const list of this.delta.values()) {
      for (let i = 0; i < list.length; i++) {
        const old = list[i];
        list[i] = old < n ? oldToNew[old] : 0;
      }
      list.sort((a, b) => a - b);
    }
    this.merged.clear();
  }

  /** 导出标签字典（v2：名字 + 别名）。 */
  public exportDict(): ArrayBuffer {
    const enc = new TextEncoder();
    const encoded = this.names.map((n, i) => ({
      name: enc.encode(n),
      aliases: (this.aliasList[i] ?? []).map((a) => enc.encode(a)),
    }));
    let bytes = 12;
    for (const e of encoded) {
      bytes += 4 + e.name.length;
      bytes += 4;
      for (const a of e.aliases) bytes += 4 + a.length;
    }
    const buf = new ArrayBuffer(bytes);
    const dv = new DataView(buf);
    const head = new Uint32Array(buf, 0, 3);
    head[0] = DICT_MAGIC;
    head[1] = DICT_VERSION;
    head[2] = this.names.length;
    let off = 12;
    for (const e of encoded) {
      dv.setUint32(off, e.name.length, true);
      off += 4;
      new Uint8Array(buf, off, e.name.length).set(e.name);
      off += e.name.length;
      dv.setUint32(off, e.aliases.length, true);
      off += 4;
      for (const a of e.aliases) {
        dv.setUint32(off, a.length, true);
        off += 4;
        new Uint8Array(buf, off, a.length).set(a);
        off += a.length;
      }
    }
    return buf;
  }

  public importDict(buf: ArrayBuffer): void {
    if (buf.byteLength < 12) throw new Error('tag dict too small');
    const head = new Uint32Array(buf, 0, 3);
    if (head[0] !== DICT_MAGIC) throw new Error('Invalid tag dict magic');
    const version = head[1];
    if (version !== 1 && version !== DICT_VERSION) throw new Error(`Unsupported tag dict version ${version}`);
    const count = head[2];
    this.clear();
    const dv = new DataView(buf);
    const dec = new TextDecoder();
    let off = 12;
    for (let i = 0; i < count; i++) {
      if (off + 4 > buf.byteLength) throw new Error('tag dict truncated');
      const len = dv.getUint32(off, true);
      off += 4;
      if (off + len > buf.byteLength) throw new Error('tag dict truncated');
      const name = dec.decode(new Uint8Array(buf, off, len));
      off += len;
      this.byName.set(name, i);
      this.names.push(name);

      const aliases: string[] = [];
      if (version >= 2) {
        if (off + 4 > buf.byteLength) throw new Error('tag dict truncated');
        const aliasCount = dv.getUint32(off, true);
        off += 4;
        for (let a = 0; a < aliasCount; a++) {
          if (off + 4 > buf.byteLength) throw new Error('tag dict truncated');
          const alen = dv.getUint32(off, true);
          off += 4;
          if (off + alen > buf.byteLength) throw new Error('tag dict truncated');
          aliases.push(dec.decode(new Uint8Array(buf, off, alen)));
          off += alen;
        }
      }
      this.aliasList.push(aliases);
    }
    this.ensureOffsets(this.names.length);
  }

  /** 导出倒排索引（CSR，v2）。 */
  public exportIndex(): ArrayBuffer {
    this.compact();
    const numTags = this.csrOffsets.length - 1;
    const total = this.csrRows.length;
    const buf = new ArrayBuffer(16 + (numTags + 1) * 4 + total * 4);
    const u32 = new Uint32Array(buf);
    u32[0] = INDEX_MAGIC;
    u32[1] = INDEX_VERSION;
    u32[2] = numTags;
    u32[3] = total;
    u32.set(this.csrOffsets.subarray(0, numTags + 1), 4);
    u32.set(this.csrRows, 4 + numTags + 1);
    return buf;
  }

  public importIndex(buf: ArrayBuffer): void {
    if (buf.byteLength < 12) throw new Error('tag index too small');
    const head = new Uint32Array(buf, 0, 3);
    if (head[0] !== INDEX_MAGIC) throw new Error('Invalid tag index magic');
    const version = head[1];
    if (version !== 1 && version !== INDEX_VERSION) throw new Error(`Unsupported tag index version ${version}`);
    const u32 = new Uint32Array(buf);

    let offsets: Uint32Array;
    let rows: Uint32Array;

    if (version === 1) {
      const count = head[2];
      const entries: Array<{ tid: number; rows: Uint32Array }> = [];
      let cursor = 3;
      let maxTid = -1;
      let total = 0;
      for (let i = 0; i < count; i++) {
        if (cursor + 2 > u32.length) throw new Error('tag index truncated');
        const tid = u32[cursor++];
        const n = u32[cursor++];
        if (cursor + n > u32.length) throw new Error('tag index truncated');
        entries.push({ tid, rows: u32.subarray(cursor, cursor + n) });
        if (tid > maxTid) maxTid = tid;
        total += n;
        cursor += n;
      }
      // v1 文件按 tid 升序写；保险起见再排一次，后面的累计偏移依赖这个顺序
      entries.sort((a, b) => a.tid - b.tid);
      const numTags = Math.max(this.names.length, maxTid + 1);
      offsets = new Uint32Array(numTags + 1);
      rows = new Uint32Array(total);
      const lenByTid = new Uint32Array(numTags);
      let pos = 0;
      for (const e of entries) {
        offsets[e.tid] = pos;
        lenByTid[e.tid] = e.rows.length;
        rows.set(e.rows, pos);
        pos += e.rows.length;
      }
      let acc = 0;
      for (let tid = 0; tid < numTags; tid++) {
        acc += lenByTid[tid];
        offsets[tid + 1] = acc;
      }
    } else {
      if (buf.byteLength < 16) throw new Error('tag index too small');
      const numTags = u32[2];
      const total = u32[3];
      if (u32.length < 4 + numTags + 1 + total) throw new Error('tag index truncated');
      const rawOffsets = u32.subarray(4, 4 + numTags + 1);
      const rawRows = u32.subarray(4 + numTags + 1, 4 + numTags + 1 + total);
      const finalTags = Math.max(numTags, this.names.length);
      offsets = new Uint32Array(finalTags + 1);
      offsets.set(rawOffsets);
      offsets.fill(total, numTags + 1);
      rows = rawRows;
    }

    this.csrOffsets = offsets;
    this.csrRows = rows;
    this.delta.clear();
    this.merged.clear();
  }

  public suggest(prefix: string, limit = 20): string[] {
    return this.fuzzy(prefix, limit).map((t) => t.name);
  }
}
