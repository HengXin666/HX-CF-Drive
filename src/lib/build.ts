// 当前部署的版本: web 构建时 scripts/changelog.mjs 写进静态资源 /version.json (#45), Worker 和网页读同一份。
// 按 ASSETS 绑定缓存 (启动预热用的是假绑定, 不能污染真实请求); 读失败不缓存, 本地没构建网页时返回 0.0.0
import type { Env } from '../env';

export interface BuildInfo { version: string; commit: string; date: string; builtAt: string; repo?: string }

const UNKNOWN: BuildInfo = { version: '0.0.0', commit: '', date: '', builtAt: '' };
const cache = new WeakMap<Fetcher, BuildInfo>();

export async function buildInfo(env: Pick<Env, 'ASSETS'>): Promise<BuildInfo> {
  const hit = cache.get(env.ASSETS);
  if (hit) return hit;
  try {
    const res = await env.ASSETS.fetch('https://assets.local/version.json');
    if (!res.ok) return UNKNOWN;
    const b = await res.json<Partial<BuildInfo>>();
    if (typeof b.version !== 'string' || typeof b.commit !== 'string') return UNKNOWN;
    const info: BuildInfo = { version: b.version, commit: b.commit, date: String(b.date ?? ''), builtAt: String(b.builtAt ?? ''), ...(b.repo ? { repo: String(b.repo) } : {}) };
    cache.set(env.ASSETS, info);
    return info;
  } catch {
    return UNKNOWN;
  }
}
