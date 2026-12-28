// 首屏之后的空闲预取: 首屏渲染 2 秒后, 趁浏览器空闲下载上传, 弹窗, 轻提示等按需加载的块,
// 第一次上传或打开弹窗时基本不用等。省流量模式 (Save-Data) 下不预取
import { preloadUploadPanel } from './components/UploadQueue';
import { PromptDialog } from './components/PromptDialog';
import { RevealDialog } from './components/RevealDialog';
import { preloadTransfer } from './lib/transfer';
import { preloadConfirm, preloadToast } from './ui';

const TASKS: (() => unknown)[] = [
  preloadToast, preloadConfirm, PromptDialog.preload, RevealDialog.preload, preloadUploadPanel, preloadTransfer,
  () => import('./lib/compressImpl'), () => import('./lib/derive'),
  // 文件页里已按需加载的弹窗与预览 (pages/Files.tsx 的 lazy), 路径相同就是同一个块
  () => import('./components/Preview'), () => import('./components/MoveDialog'), () => import('./components/RenameDialog'),
  () => import('./components/LinkDialog'), () => import('./components/UploadSettings'),
];

let started = false;

export function prefetchIdle(delay = 2000) {
  if (started) return;
  started = true;
  if ((navigator as { connection?: { saveData?: boolean } }).connection?.saveData) return;
  const idle = (f: () => void) => (window.requestIdleCallback ? window.requestIdleCallback(f, { timeout: 3000 }) : setTimeout(f, 200));
  // 一次空闲回调发一个, 不和首屏的目录请求, 缩略图抢带宽
  const next = (i: number) => { if (i < TASKS.length) idle(() => { void Promise.resolve(TASKS[i]()).catch(() => {}); next(i + 1); }); };
  setTimeout(() => next(0), delay);
}
