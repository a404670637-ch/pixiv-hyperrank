// 入库 WAL（预写日志）编解码。
// 每页/每几页把「新增作品的热字段 + 标签名/别名」编码成一个小 ArrayBuffer 追加到 IndexedDB；
// 暂停/完成/攒够 1 万条时再整体压缩成完整快照并清空 WAL。

import { computeFlags, type WorkRecord } from '../types';

export const WAL_MAGIC = 0x5058574c; // 'PXWL'
export const WAL_VERSION = 1;

export interface WalTag {
  name: string;
  aliases: string[];
}

export interface WalRow {
  id: number;
  userId: number;
  bookmarks: number;
  views: number;
  createdAt: number;
  width: number;
  height: number;
  pageCount: number;
  flags: number;
  tags: WalTag[];
}

export function encodeWalChunk(records: readonly WorkRecord[], newIds?: ReadonlySet<number>): ArrayBuffer {
  const enc = new TextEncoder();
  const cache = new Map<string, Uint8Array>();
  const bytesOf = (s: string): Uint8Array => {
    let b = cache.get(s);
    if (!b) {
      b = enc.encode(s);
      cache.set(s, b);
    }
    return b;
  };

  let size = 12;
  const encodedRows = records.map((r) => {
    // 已存在行的热度刷新写 hot-only（标签已在索引里，不必重复写标签串）
    const withTags = !newIds || newIds.has(r.id);
    const tags = withTags
      ? r.tags.map((name, i) => ({ name: bytesOf(name), aliases: (r.aliases?.[i] ?? []).map(bytesOf) }))
      : [];
    let rowSize = 4 * 5 + 2 * 3 + 1 + 2;
    for (const t of tags) {
      rowSize += 2 + t.name.length + 1;
      for (const a of t.aliases) rowSize += 2 + a.length;
    }
    size += rowSize;
    return { r, tags };
  });

  const buf = new ArrayBuffer(size);
  const dv = new DataView(buf);
  const head = new Uint32Array(buf, 0, 3);
  head[0] = WAL_MAGIC;
  head[1] = WAL_VERSION;
  head[2] = records.length;

  let off = 12;
  for (const { r, tags } of encodedRows) {
    dv.setUint32(off, r.id, true);
    off += 4;
    dv.setUint32(off, r.userId >>> 0, true);
    off += 4;
    dv.setUint32(off, Math.max(0, r.bookmarks) >>> 0, true);
    off += 4;
    dv.setUint32(off, Math.max(0, r.views) >>> 0, true);
    off += 4;
    dv.setUint32(off, Math.max(0, r.createdAt) >>> 0, true);
    off += 4;
    dv.setUint16(off, Math.min(65535, r.width), true);
    off += 2;
    dv.setUint16(off, Math.min(65535, r.height), true);
    off += 2;
    dv.setUint16(off, Math.min(65535, r.pageCount), true);
    off += 2;
    dv.setUint8(off, computeFlags(r) & 0xff);
    off += 1;
    dv.setUint16(off, tags.length, true);
    off += 2;
    for (const t of tags) {
      dv.setUint16(off, t.name.length, true);
      off += 2;
      new Uint8Array(buf, off, t.name.length).set(t.name);
      off += t.name.length;
      dv.setUint8(off, t.aliases.length);
      off += 1;
      for (const a of t.aliases) {
        dv.setUint16(off, a.length, true);
        off += 2;
        new Uint8Array(buf, off, a.length).set(a);
        off += a.length;
      }
    }
  }
  return buf;
}

export function decodeWalChunk(buf: ArrayBuffer): WalRow[] {
  if (buf.byteLength < 12) throw new Error('wal chunk too small');
  const head = new Uint32Array(buf, 0, 3);
  if (head[0] !== WAL_MAGIC) throw new Error('Invalid wal magic');
  if (head[1] !== WAL_VERSION) throw new Error(`Unsupported wal version ${head[1]}`);
  const count = head[2];
  const dv = new DataView(buf);
  const dec = new TextDecoder();
  let off = 12;
  const rows: WalRow[] = [];
  for (let i = 0; i < count; i++) {
    if (off + 29 > buf.byteLength) throw new Error('wal truncated');
    const id = dv.getUint32(off, true);
    off += 4;
    const userId = dv.getUint32(off, true);
    off += 4;
    const bookmarks = dv.getUint32(off, true);
    off += 4;
    const views = dv.getUint32(off, true);
    off += 4;
    const createdAt = dv.getUint32(off, true);
    off += 4;
    const width = dv.getUint16(off, true);
    off += 2;
    const height = dv.getUint16(off, true);
    off += 2;
    const pageCount = dv.getUint16(off, true);
    off += 2;
    const flags = dv.getUint8(off);
    off += 1;
    const tagCount = dv.getUint16(off, true);
    off += 2;
    const tags: WalTag[] = [];
    for (let t = 0; t < tagCount; t++) {
      if (off + 2 > buf.byteLength) throw new Error('wal truncated');
      const nameLen = dv.getUint16(off, true);
      off += 2;
      if (off + nameLen > buf.byteLength) throw new Error('wal truncated');
      const name = dec.decode(new Uint8Array(buf, off, nameLen));
      off += nameLen;
      if (off + 1 > buf.byteLength) throw new Error('wal truncated');
      const aliasCount = dv.getUint8(off);
      off += 1;
      const aliases: string[] = [];
      for (let a = 0; a < aliasCount; a++) {
        if (off + 2 > buf.byteLength) throw new Error('wal truncated');
        const alen = dv.getUint16(off, true);
        off += 2;
        if (off + alen > buf.byteLength) throw new Error('wal truncated');
        aliases.push(dec.decode(new Uint8Array(buf, off, alen)));
        off += alen;
      }
      tags.push({ name, aliases });
    }
    rows.push({ id, userId, bookmarks, views, createdAt, width, height, pageCount, flags, tags });
  }
  return rows;
}
