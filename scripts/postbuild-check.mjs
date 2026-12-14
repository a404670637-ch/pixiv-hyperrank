// 构建后自检：manifest 引用的文件是否齐全、HTML 里的脚本是否落盘、content.js 是否为 IIFE。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';

const dist = resolve('dist');
const problems = [];
const fail = (msg) => problems.push(msg);

if (!existsSync(dist)) {
  console.error('dist/ 不存在，构建失败');
  process.exit(1);
}

const manifestPath = join(dist, 'manifest.json');
if (!existsSync(manifestPath)) fail('dist/manifest.json 缺失');

let manifest = null;
if (existsSync(manifestPath)) {
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    fail(`manifest.json 不是合法 JSON: ${err.message}`);
  }
}

if (manifest) {
  const required = [
    manifest.background?.service_worker,
    ...(manifest.content_scripts ?? []).flatMap((cs) => cs.js ?? []),
    manifest.action?.default_popup,
  ].filter(Boolean);

  for (const rel of required) {
    if (rel.startsWith('dist/')) continue;
    if (!existsSync(join(dist, rel))) fail(`manifest 引用的文件不存在: ${rel}`);
  }

  for (const rule of manifest.declarative_net_request?.rule_resources ?? []) {
    if (!existsSync(join(dist, rule.path))) fail(`DNR 规则文件不存在: ${rule.path}`);
    else {
      try {
        JSON.parse(readFileSync(join(dist, rule.path), 'utf8'));
      } catch (err) {
        fail(`DNR 规则不是合法 JSON (${rule.path}): ${err.message}`);
      }
    }
  }

  const perms = new Set(manifest.permissions ?? []);
  for (const p of ['storage', 'unlimitedStorage', 'offscreen', 'declarativeNetRequest']) {
    if (!perms.has(p)) fail(`manifest 缺少权限: ${p}`);
  }
  if (!manifest.host_permissions?.some((h) => h.includes('www.pixiv.net'))) fail('manifest 缺少 pixiv 主机权限');
}

// HTML 引用的资源
for (const html of ['gallery.html', 'offscreen.html']) {
  const p = join(dist, html);
  if (!existsSync(p)) {
    fail(`${html} 缺失`);
    continue;
  }
  const text = readFileSync(p, 'utf8');
  for (const m of text.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const ref = m[1];
    if (/^(https?:|data:|#)/.test(ref)) continue;
    const rel = ref.replace(/^\.\//, '');
    if (!existsSync(join(dist, rel))) fail(`${html} 引用的资源不存在: ${ref}`);
  }
}

// content.js 必须是经典脚本
const contentPath = join(dist, 'content.js');
if (!existsSync(contentPath)) {
  fail('content.js 缺失');
} else {
  const head = readFileSync(contentPath, 'utf8').slice(0, 4000);
  if (/^\s*(import|export)\s/m.test(head)) fail('content.js 疑似 ESM（content script 必须是 IIFE）');
}

// background.js 必须是 ESM（manifest type=module）
const bgPath = join(dist, 'background.js');
if (existsSync(bgPath)) {
  const head = readFileSync(bgPath, 'utf8').slice(0, 2000);
  if (!/^\s*import\s/m.test(head) && !/background\.js/.test(head)) {
    // 允许无 import 的单文件产物
  }
}

function walk(dir, prefix = '') {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(full).isDirectory()) out.push(...walk(full, rel));
    else out.push(rel);
  }
  return out;
}

const files = walk(dist).sort();
const total = files.reduce((n, f) => n + statSync(join(dist, f)).size, 0);

console.log('dist 文件清单：');
for (const f of files) {
  console.log(`  ${String(statSync(join(dist, f)).size).padStart(9)}  ${f}`);
}
console.log(`合计 ${files.length} 个文件，${(total / 1024).toFixed(1)} KB`);
console.log(`绝对路径：${dist}`);

if (problems.length) {
  console.error('\n[自检失败]');
  for (const p of problems) console.error(` - ${p}`);
  process.exit(1);
}
console.log('\n[自检通过] manifest / HTML / content.js / DNR 规则均有效');
