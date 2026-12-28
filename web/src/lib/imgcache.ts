// 图片原图缓存 (#20): 列表里加载过的原图, 预览和下载直接复用, 不再请求。
// 两层: 内存里的 object URL (按字节 LRU), 浏览器 Cache Storage (刷新页面后仍在, 也按字节 LRU)。
// 取图走 GET /api/v1/files/:id/content (带 Bearer), 不签直链, 每张图只花 1 个 Workers 请求, 命中缓存 0 个。
import { useEffect, useState } from 'react';
import { auth, type Node } from './api';
import { getPrefs } from './compress';

const PREF = 'hxd_imgprev';
const INDEX = 'hxd_imgcache';
const STORE = 'hxd-img-v1';
const MEM_CAP = 200 * 1024 * 1024;
const DISK_CAP = 500 * 1024 * 1024;
const PARALLEL = 6;

export interface ImgPrefs { on: boolean; maxMB: number }
export const prefs = {
  get(): ImgPrefs {
    try { return { on: false, maxMB: 5, ...JSON.parse(localStorage.getItem(PREF) ?? '{}') }; } catch { return { on: false, maxMB: 5 }; }
  },
  set(p: ImgPrefs) {
    localStorage.setItem(PREF, JSON.stringify(p));
    listeners.forEach((f) => f(p));
  },
};
const listeners = new Set<(p: ImgPrefs) => void>();
export function usePrefs(): [ImgPrefs, (p: ImgPrefs) => void] {
  const [p, setP] = useState(prefs.get);
  useEffect(() => { listeners.add(setP); return () => { listeners.delete(setP); }; }, []);
  return [p, prefs.set];
}

/** 取哪个版本: 原图, 缩略图 (#42), 预览图 (#42) */
export type Variant = 'thumb' | 'preview';
/** 内容变了 (覆盖上传) 大小或时间会变, key 跟着变; 缩略图 / 预览图另占一个 key */
const keyOf = (n: Node, v?: Variant) => `${n.id}:${n.size}:${n.updatedAt}${v ? `:${v}` : ''}`;
export const isImage = (n: Node) => n.kind === 'file' && !!n.mime?.startsWith('image/');
/** 用不用缩略图 / 预览图: 节点有, 且上传设置里的 "生成缩略图" 开着 (关掉就和 #42 之前完全一样) */
export const hasVariant = (n: Node, v: Variant) => !!n[v] && getPrefs().thumbs;
/** 列表里该不该自动加载原图 (#20) */
export const wantsPreview = (n: Node, p: ImgPrefs) => p.on && isImage(n) && n.size > 0 && n.size <= p.maxMB * 1024 * 1024;
/** 列表单元格显示什么: 有缩略图就用缩略图 (视频也是), 否则按 #20 的开关和大小上限决定是否加载原图 */
export const cellImage = (n: Node, p: ImgPrefs): 'thumb' | 'full' | null => (hasVariant(n, 'thumb') ? 'thumb' : wantsPreview(n, p) ? 'full' : null);

// ---------- 内存层 ----------
const mem = new Map<string, { url: string; size: number }>(); // Map 保持插入顺序, 头部最旧
let memBytes = 0;
function memPut(k: string, b: Blob): string {
  const url = URL.createObjectURL(b);
  mem.set(k, { url, size: b.size });
  memBytes += b.size;
  while (memBytes > MEM_CAP && mem.size > 1) {
    const [old, v] = mem.entries().next().value as [string, { url: string; size: number }];
    mem.delete(old);
    memBytes -= v.size;
    // 正在显示的 <img> 已解码, revoke 不影响它; 再次需要时从磁盘层取回
    URL.revokeObjectURL(v.url);
  }
  return url;
}
function memGet(k: string): string | null {
  const v = mem.get(k);
  if (!v) return null;
  mem.delete(k);
  mem.set(k, v); // 移到最新
  return v.url;
}

// ---------- 磁盘层 (Cache Storage, 只在安全上下文可用) ----------
// 索引 (key -> 字节数, Map 头部最旧) 只在内存里维护 (#23): 第一次用到时从 localStorage 读一次,
// 之后命中/写入只改内存, 1 秒防抖写回, 页面隐藏/关闭时立即写回。原来每次磁盘命中都要同步 parse + stringify 整个索引。
const hasDisk = () => typeof caches !== 'undefined' && isSecureContext;
const diskUrl = (k: string) => `/__img/${encodeURIComponent(k)}`;
let idx: Map<string, number> | null = null;
let idxBytes = 0;
let flushTimer: ReturnType<typeof setTimeout> | undefined;
function index(): Map<string, number> {
  if (idx) return idx;
  idx = new Map();
  try { for (const [k, n] of JSON.parse(localStorage.getItem(INDEX) ?? '[]') as [string, number][]) idx.set(k, n); } catch { /* 坏了就当空的 */ }
  idxBytes = 0;
  for (const n of idx.values()) idxBytes += n;
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', flushIdx);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushIdx(); });
  }
  return idx;
}
function flushIdx() {
  clearTimeout(flushTimer);
  flushTimer = undefined;
  if (idx) try { localStorage.setItem(INDEX, JSON.stringify([...idx])); } catch { /* 配额满了: 下次重建 */ }
}
const scheduleFlush = () => { if (flushTimer === undefined) flushTimer = setTimeout(flushIdx, 1000); };
/** 记一笔并移到最新 */
function touch(k: string, n: number) {
  const m = index();
  const old = m.get(k);
  if (old !== undefined) { m.delete(k); idxBytes -= old; }
  m.set(k, n);
  idxBytes += n;
  scheduleFlush();
}

async function diskGet(k: string): Promise<Blob | null> {
  if (!hasDisk()) return null;
  const r = await (await caches.open(STORE)).match(diskUrl(k)).catch(() => undefined);
  if (!r) return null;
  touch(k, Number(r.headers.get('Content-Length')) || 0);
  return r.blob();
}
async function diskPut(k: string, b: Blob) {
  if (!hasDisk() || b.size > DISK_CAP) return;
  const c = await caches.open(STORE);
  await c.put(diskUrl(k), new Response(b, { headers: { 'Content-Type': b.type, 'Content-Length': String(b.size) } }));
  touch(k, b.size);
  const m = index();
  while (idxBytes > DISK_CAP && m.size > 1) {
    const [old, n] = m.entries().next().value as [string, number];
    m.delete(old);
    idxBytes -= n;
    await c.delete(diskUrl(old));
  }
}

// ---------- 取图: 去重 + 并发上限 ----------
const inflight = new Map<string, Promise<string>>();
let running = 0;
const queue: (() => void)[] = [];
const slot = () => new Promise<void>((res) => { if (running < PARALLEL) { running++; res(); } else queue.push(() => { running++; res(); }); });
const release = () => { running--; queue.shift()?.(); };

/** 已在内存里就同步返回, 不发请求 */
export const peek = (n: Node, v?: Variant) => memGet(keyOf(n, v));

/** 取原图 (或缩略图 / 预览图) 的 object URL: 内存 -> 磁盘 -> 网络 (1 个 Workers 请求) */
export function load(n: Node, v?: Variant): Promise<string> {
  const k = keyOf(n, v);
  const hit = memGet(k);
  if (hit) return Promise.resolve(hit);
  const p = inflight.get(k) ?? (async () => {
    try {
      const d = await diskGet(k);
      if (d) return memPut(k, d);
      await slot();
      try {
        // 带上内容版本: 服务端回 immutable, 浏览器 HTTP 缓存也能命中 (Cache Storage 不可用的非安全上下文也受益)
        // 缩略图 / 预览图: ?v=thumb / ?v=preview, 服务端回 7 天缓存
        const q = v ? `?v=${v}` : n.version ? `?v=${encodeURIComponent(n.version)}` : '';
        const r = await fetch(`/api/v1/files/${encodeURIComponent(n.id)}/content${q}`, { headers: { Authorization: `Bearer ${auth.get()}` } });
        if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
        const b = await r.blob();
        void diskPut(k, b).catch(() => {});
        return memPut(k, b);
      } finally { release(); }
    } finally { inflight.delete(k); }
  })();
  inflight.set(k, p);
  return p;
}

/** 退出登录时清掉, 别把图留在这台设备上 */
export async function clearImages() {
  for (const v of mem.values()) URL.revokeObjectURL(v.url);
  mem.clear();
  memBytes = 0;
  clearTimeout(flushTimer);
  flushTimer = undefined;
  idx = new Map();
  idxBytes = 0;
  localStorage.removeItem(INDEX);
  if (hasDisk()) await caches.delete(STORE).catch(() => {});
}
