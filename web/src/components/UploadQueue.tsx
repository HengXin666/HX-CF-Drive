// 上传队列: 文件级并发 (默认 2), 显示哈希/上传进度, 失败可重试 (已传分片不重传)
// 状态放在模块级 store 里 (useSyncExternalStore), 只有队列面板订阅: 进度事件不会让文件页整表重渲染 (#23)。
// 进度刷新节流到每秒 4 次; 每个文件传完把服务端返回的节点交给文件页插进列表, 不再重新列目录。
// 上传, 压缩, 缩略图的实现和队列面板 (UploadPanel.tsx) 都按需加载, 不进首屏
import { lazy, Suspense, useSyncExternalStore } from 'react';
import { ApiError, fmtSize, type Node } from '../lib/api';
import { compressImage, getPrefs } from '../lib/compress';
import { type Progress as P, uploadFile, type UploadOpts } from '../lib/transfer';

export interface Item { id: number; file: File; dir: string; p: P; opts?: UploadOpts; error?: string; conflict?: boolean; node?: Node; prepared?: boolean; note?: string }

/** 上传前在浏览器里压缩 / 转 WebP (#22, 设置里开启才做); 每个文件只处理一次, 重试不再压 */
async function prepare(it: Item): Promise<Item> {
  if (it.prepared) return it;
  const prefs = getPrefs();
  let file = it.file;
  let note: string | undefined;
  if (prefs.on && it.file.type.startsWith('image/')) {
    patch(it.id, { p: { phase: 'hash', ratio: 0, note: '压缩中' } });
    const out = await compressImage(it.file, prefs).catch(() => null);
    if (out) { file = out; note = `${fmtSize(it.file.size)} → ${fmtSize(out.size)}`; }
  }
  // 上传设置里的自动删除 (#22 TTL)
  const opts = prefs.ttl > 0 && !it.opts?.expiresIn ? { ...it.opts, expiresIn: prefs.ttl } : it.opts;
  const next = { ...it, file, prepared: true, note, opts };
  patch(it.id, { file, prepared: true, note, opts });
  return next;
}

/** 同时上传几个文件。可在控制台 localStorage.hxd_upload_parallel = 1~4 调整; 太大会更快撞上 TG 限流 (429 会按 Retry-After 退避) */
const parallel = () => Math.min(4, Math.max(1, Number(localStorage.getItem('hxd_upload_parallel')) || 2));
const TICK = 250;

interface Handlers { onUploaded?: (node: Node, dir: string) => void; onIdle?: () => void }

let seq = 0;
let items: Item[] = [];
const waiting: Item[] = [];
let active = 0;
let handlers: Handlers = {};
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | null = null;

function emit(now = false) {
  if (now) {
    if (timer) { clearTimeout(timer); timer = null; }
    listeners.forEach((f) => f());
  } else if (!timer) {
    timer = setTimeout(() => { timer = null; listeners.forEach((f) => f()); }, TICK);
  }
}

function patch(id: number, d: Partial<Item>, now = true) {
  items = items.map((x) => (x.id === id ? { ...x, ...d } : x));
  emit(now);
}

function pump() {
  while (active < parallel() && waiting.length) {
    const queued = waiting.shift()!;
    active++;
    let phase = queued.p.phase;
    let cur = queued;
    void prepare(queued).then((it) => {
      cur = it;
      return uploadFile(it.file, it.dir, (p) => {
        // 阶段变化立刻显示, 进度百分比节流
        patch(it.id, { p }, p.phase !== phase);
        phase = p.phase;
      }, it.opts);
    }).then((node) => {
      if (!node) return;
      patch(cur.id, { node });
      handlers.onUploaded?.(node, cur.dir);
      // 后台生成并挂上缩略图 / 预览图 (#42); 不占上传并发槽, 失败不影响上传结果
      const it = cur;
      void import('../lib/derive').then((m) => m.attachDerived(it.file, node))
        .then((n) => { if (n) { patch(it.id, { node: n }); handlers.onUploaded?.(n, it.dir); } }, () => {});
    }, (e) => {
      const conflict = e instanceof ApiError && e.status === 409;
      patch(cur.id, { p: { phase: 'error', ratio: 0 }, conflict, error: conflict ? '已有同名文件' : (e as Error).message });
    }).finally(() => {
      active--;
      if (!active && !waiting.length) handlers.onIdle?.();
      pump();
    });
  }
}

export const uploads = {
  add(files: File[], dir: string) {
    this.addTree(files.map((file) => ({ file, dir })));
  },
  /** 每个文件各自的目标目录 (文件夹上传, #22): 服务端按 path 自动建目录, 保留层级 */
  addTree(list: { file: File; dir: string }[]) {
    if (!list.length) return;
    const fresh = list.map(({ file, dir }) => ({ id: ++seq, file, dir, p: { phase: 'queued', ratio: 0 } as P }));
    items = [...items, ...fresh];
    waiting.push(...fresh);
    emit(true);
    pump();
  },
  retry(it: Item, opts?: UploadOpts) {
    const again = { ...it, opts: opts ?? it.opts, error: undefined, conflict: false, p: { phase: 'upload', ratio: 0 } as P };
    patch(it.id, again);
    waiting.push(again);
    pump();
  },
  clearDone() {
    items = items.filter((x) => x.p.phase !== 'done');
    emit(true);
  },
  /** 文件页挂载时登记回调, 返回注销函数 */
  bind(h: Handlers) {
    handlers = h;
    return () => { if (handlers === h) handlers = {}; };
  },
};

export const subscribe = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; };
export const snapshot = () => items;

const Panel = lazy(() => import('./UploadPanel').then((m) => ({ default: m.UploadPanel })));
export const preloadUploadPanel = () => void import('./UploadPanel').catch(() => {});

/** 队列面板: 有上传任务时才加载并挂上 */
export function UploadQueue() {
  const list = useSyncExternalStore(subscribe, snapshot);
  if (!list.length) return null;
  return <Suspense fallback={null}><Panel /></Suspense>;
}
