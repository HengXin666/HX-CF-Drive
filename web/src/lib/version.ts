// 版本与更新记录 (#45): 当前版本编进网页 (__BUILD__), 更新记录是同一次构建发布的 /changelog.json。
// 这个浏览器看过的最新版本记在 localStorage, 部署了没看过的版本时侧栏「更新记录」带个点。
import type { Changelog } from '../../../scripts/changelog.mjs';

export type { Changelog, Item, Kind, Release } from '../../../scripts/changelog.mjs';

export const BUILD = __BUILD__;
const SEEN = 'hxd.seenVersion';

const parts = (v: string) => v.split('.').map((x) => Number(x) || 0);
/** a 比 b 新 */
export function newer(a: string, b: string): boolean {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

export function seenVersion(): string | null {
  try { return localStorage.getItem(SEEN); } catch { return null; }
}

export function markSeen(): void {
  try { localStorage.setItem(SEEN, BUILD.version); } catch { /* 隐私模式: 每次都算没看过 */ }
}

/** 侧栏的点: 从没打开过更新记录, 或之后又部署了新版本 */
export const hasUnseen = () => { const s = seenVersion(); return !s || newer(BUILD.version, s); };

let req: Promise<Changelog> | null = null;
export function loadChangelog(): Promise<Changelog> {
  req ??= fetch(`${import.meta.env.BASE_URL}changelog.json`, { cache: 'no-cache' }).then((r) => {
    if (!r.ok) throw new Error(`更新记录加载失败 (${r.status})`);
    return r.json() as Promise<Changelog>;
  });
  req.catch(() => { req = null; });
  return req;
}

/**
 * 网页开着时又部署了新版本: 回到这个标签页或每 15 分钟问一次 /api/v1/version, 比当前网页新就回调一次 (每个版本只一次)。
 * 返回取消函数。演示站没有服务端, 不检查
 */
export function watchDeploys(onNewer: (version: string) => void): () => void {
  if (__DEMO__) return () => {};
  let told = BUILD.version;
  let last = 0;
  const check = async () => {
    if (document.visibilityState !== 'visible' || Date.now() - last < 60_000) return;
    last = Date.now();
    try {
      const r = await fetch('/api/v1/version', { cache: 'no-cache' });
      const v = r.ok ? ((await r.json()) as { version?: string }).version : undefined;
      if (v && newer(v, told)) { told = v; onNewer(v); }
    } catch { /* 离线时下次再问 */ }
  };
  const timer = setInterval(() => void check(), 15 * 60_000);
  document.addEventListener('visibilitychange', check);
  return () => { clearInterval(timer); document.removeEventListener('visibilitychange', check); };
}
