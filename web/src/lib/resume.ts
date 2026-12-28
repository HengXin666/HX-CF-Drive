// 续播进度与倍速, 存 localStorage: 按 (node.id, 内容版本) 记, 播到 95% 以后清掉, 最多留最近 200 条
// 倍速另记一份全局的, 新文件沿用上次的倍速
import type { Node } from './api';

const KEY = 'hxd_resume';
const RATE = 'hxd_rate';
const CAP = 200;
/** 太短的不记进度 */
export const RESUME_MIN = 30;

interface Entry { t: number; rate: number; at: number }
const keyOf = (n: Node) => `${n.id}:${n.version ?? n.updatedAt}`;

function all(): Record<string, Entry> {
  try { return JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, Entry>; } catch { return {}; }
}
function write(m: Record<string, Entry>) {
  const keys = Object.keys(m);
  if (keys.length > CAP) for (const k of keys.sort((a, b) => m[a].at - m[b].at).slice(0, keys.length - CAP)) delete m[k];
  try { localStorage.setItem(KEY, JSON.stringify(m)); } catch { /* 配额满了就不记 */ }
}

export const resume = {
  get: (n: Node): Entry | null => all()[keyOf(n)] ?? null,
  rate: (n: Node): number => all()[keyOf(n)]?.rate ?? (Number(localStorage.getItem(RATE)) || 1),
  /** 记一次进度; 播到 95% 以后清掉这一条 */
  save(n: Node, t: number, duration: number, rate: number) {
    const m = all();
    const k = keyOf(n);
    if (!(duration >= RESUME_MIN) || t / duration >= 0.95 || t < 5) delete m[k];
    else m[k] = { t: Math.floor(t), rate, at: Date.now() };
    write(m);
  },
  setRate(n: Node, rate: number) {
    localStorage.setItem(RATE, String(rate));
    const m = all();
    const e = m[keyOf(n)];
    if (e) { e.rate = rate; e.at = Date.now(); write(m); }
  },
};

export const fmtClock = (s: number) => {
  const t = Math.floor(s);
  const h = Math.floor(t / 3600);
  const mm = String(Math.floor((t % 3600) / 60)).padStart(h ? 2 : 1, '0');
  return `${h ? `${h}:` : ''}${mm}:${String(t % 60).padStart(2, '0')}`;
};
