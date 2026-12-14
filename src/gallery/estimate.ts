// 引擎 A/B 的粗略耗时估算：用于新建建库和第 1 页返回后的提示。
// 常量来自实测：单请求（含节流与 RTT）A≈1.8s、B≈1.6s；每 250 次请求静休 20s。

const SEC_PER_REQ_A = 1.8;
const SEC_PER_REQ_B = 1.6;
const BREATHER_EVERY = 250;
const BREATHER_SEC = 20;

export function estimateEngineASec(total: number, detailLimit: number): number {
  const capped = Math.min(Math.max(0, total), 3_000);
  const listReqs = total <= 3_000 ? Math.ceil(capped / 60) : 35;
  const detailReqs = Math.min(capped, Math.max(0, detailLimit));
  const reqs = listReqs + detailReqs;
  return Math.round(reqs * SEC_PER_REQ_A + Math.floor(reqs / BREATHER_EVERY) * BREATHER_SEC);
}

export function estimateEngineBSec(total: number, cap = 3_000): number {
  const reqs = Math.ceil(Math.min(Math.max(0, total), cap) / 30);
  return Math.round(reqs * SEC_PER_REQ_B + Math.floor(reqs / BREATHER_EVERY) * BREATHER_SEC);
}

export function fmtEta(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '不到 1 秒';
  if (sec < 60) return `${Math.round(sec)} 秒`;
  if (sec < 3_600) return `${Math.round(sec / 60)} 分钟`;
  const h = Math.floor(sec / 3_600);
  const m = Math.round((sec % 3_600) / 60);
  return m > 0 ? `${h} 小时 ${m} 分` : `${h} 小时`;
}
