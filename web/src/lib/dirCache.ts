// 目录列表的内存缓存 (stale-while-revalidate, #50): 进目录先画缓存, 后台再拉一次; 只存最近 50 个目录, 不落 sessionStorage
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, fs, type Node } from './api';

export interface DirEntry { node: Node; children: Node[]; at: number }

const MAX = 50;
/** 拉到后这么久内再进同一目录不重拉 (悬停预取后马上点进去只发一次); 本页的增删改会显式失效 */
const FRESH_MS = 5_000;
const cache = new Map<string, DirEntry>();
const inflight = new Map<string, Promise<DirEntry>>();

/** 读缓存并刷新它的 LRU 位置 */
export function peekDir(path: string): DirEntry | undefined {
  const e = cache.get(path);
  if (e) { cache.delete(path); cache.set(path, e); }
  return e;
}

function put(path: string, e: DirEntry) {
  cache.delete(path);
  cache.set(path, e);
  while (cache.size > MAX) cache.delete(cache.keys().next().value!);
}

export const isFresh = (e: DirEntry | undefined) => !!e && Date.now() - e.at < FRESH_MS;

/** 拉一次目录并写进缓存; 同一目录同时只发一个请求; force: 刚改过, 正在跑的那个可能是改之前发的, 等它结束再拉一次 */
export function fetchDir(path: string, force = false): Promise<DirEntry> {
  const running = inflight.get(path);
  if (running) return force ? running.catch(() => {}).then(() => fetchDir(path)) : running;
  const p = fs.list(path).then((r) => {
    const e = { node: r.node, children: r.children, at: Date.now() };
    put(path, e);
    return e;
  }).finally(() => inflight.delete(path));
  inflight.set(path, p);
  return p;
}

/** 本页直接改了列表 (如上传完成插入一项), 同步改缓存, 不另发请求 */
export function patchDir(path: string, fn: (children: Node[]) => Node[]) {
  const e = cache.get(path);
  if (e) e.children = fn(e.children);
}

/** 失效: 列表还留着 (下次进来先画旧的), 但一定重拉; subtree 为真时连子目录的缓存一起丢掉 (改名, 移动, 删除的目录) */
export function invalidateDir(paths: string[], subtree: string[] = []) {
  for (const p of paths) { const e = cache.get(p); if (e) e.at = 0; }
  for (const d of subtree) for (const k of [...cache.keys()]) if (k === d || k.startsWith(d + '/')) cache.delete(k);
}

/** 两次结果一样就不替换, 免得表格无谓重渲染 */
export function sameList(a: Node[], b: Node[]) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x.id !== y.id || x.name !== y.name || x.updatedAt !== y.updatedAt || x.size !== y.size || x.expiresAt !== y.expiresAt || x.version !== y.version || x.thumb !== y.thumb || x.preview !== y.preview) return false;
  }
  return true;
}

// 预取: 同一目录 10 秒内不重复, 同时最多 2 个
const PREFETCH_GAP = 10_000;
const PREFETCH_MAX = 2;
const tried = new Map<string, number>();
let running = 0;

export function prefetchDir(path: string) {
  const t = Date.now();
  if (isFresh(cache.get(path)) || inflight.has(path) || t - (tried.get(path) ?? 0) < PREFETCH_GAP || running >= PREFETCH_MAX) return;
  tried.set(path, t);
  running++;
  fetchDir(path).catch(() => {}).finally(() => { running--; });
}

/**
 * 文件页的目录列表: 有缓存就同步画出来 (不显示加载态), 不新鲜再后台拉, 结果不同才替换;
 * reload(true) 给本页的增删改用, 一定重拉; 目录不存在时调用 onMissing
 */
export function useDirList(path: string, onError: (e: unknown) => void) {
  const [rows, setRows] = useState<Node[]>(() => peekDir(path)?.children ?? []);
  const [loading, setLoading] = useState(() => !peekDir(path));
  // 换目录时在渲染里就换成缓存 (React 直接重渲染, 不先提交一次旧列表), 省掉一轮整表渲染
  const [shown, setShown] = useState(path);
  if (shown !== path) {
    const hit = peekDir(path);
    setShown(path);
    setRows(hit?.children ?? []);
    setLoading(!hit);
  }
  const cur = useRef(path);
  cur.current = path;
  const err = useRef(onError);
  err.current = onError;
  const reload = useCallback(async (force = false) => {
    const hit = peekDir(path);
    if (hit) { setRows(hit.children); setLoading(false); } else if (!force) { setRows([]); setLoading(true); }
    if (!force && isFresh(hit)) return;
    try {
      const e = await fetchDir(path, force);
      if (cur.current !== path) return;
      setRows((r) => (sameList(r, e.children) ? r : e.children));
    } catch (e) {
      if (cur.current === path) err.current(e);
    } finally {
      if (cur.current === path) setLoading(false);
    }
  }, [path]);
  useEffect(() => { void reload(); }, [reload]);
  /** 本页直接改列表 (上传完成等): 当前状态和缓存一起改 */
  const patch = useCallback((fn: (r: Node[]) => Node[]) => { setRows(fn); patchDir(path, fn); }, [path]);
  return { rows, setRows, patch, loading, reload };
}

export const isMissing = (e: unknown) => e instanceof ApiError && e.status === 404;
