// 上传队列面板: 进度, 重试, 复制链接; 状态在 UploadQueue.tsx 的 store 里, 有上传任务时才加载这个文件
import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from 'react';
import { fmtSize, type Node } from '../lib/api';
import type { Progress as P } from '../lib/transfer';
import { Button, Progress } from '../ui';
import { snapshot, subscribe, uploads } from './UploadQueue';

const LinkDialog = lazy(() => import('./LinkDialog').then((m) => ({ default: m.LinkDialog })));

// 同名时 "保留两者": a.png -> a (1).png
const copyName = (n: string) => n.replace(/(\.[^.]*)?$/, (ext) => ` (${Date.now() % 1000})${ext}`);

const PHASE: Record<P['phase'], string> = { queued: '等待中', hash: '计算哈希', upload: '上传中', done: '完成', error: '失败' };

export function UploadPanel() {
  const list = useSyncExternalStore(subscribe, snapshot);
  const [open, setOpen] = useState(true);
  const [linking, setLinking] = useState<Node[] | null>(null);
  const done = list.flatMap((x) => (x.p.phase === 'done' && x.node ? [x.node] : []));
  useEffect(() => { if (list.some((x) => x.p.phase !== 'done')) setOpen(true); }, [list]);
  return (
    <div className="fixed inset-x-2 bottom-2 z-40 sm:inset-x-auto sm:right-4 sm:bottom-4 sm:w-96 rounded-xl border bg-popover p-3 text-popover-foreground shadow-float">
      <div className="mb-2 flex items-center justify-between text-sm font-medium">
        <span>上传 ({list.filter((x) => x.p.phase === 'done').length}/{list.length})</span>
        <div className="flex gap-1">
          {done.length > 0 && <Button size="xs" variant="ghost" onClick={() => setLinking(done)}>复制链接</Button>}
          <Button size="xs" variant="ghost" onClick={uploads.clearDone}>清除已完成</Button>
          <Button size="xs" variant="ghost" onClick={() => setOpen(!open)}>{open ? '收起' : '展开'}</Button>
        </div>
      </div>
      {open && (
        <ul className="flex max-h-72 flex-col gap-2 overflow-auto">
          {list.map((it) => (
            <li key={it.id} className="text-xs">
              <div className="flex justify-between gap-2">
                <span className="truncate">{it.opts?.name ?? it.file.name}</span>
                <span className="shrink-0 font-mono text-muted-foreground">
                  {it.note ?? fmtSize(it.file.size)} · {it.p.note ?? PHASE[it.p.phase]}
                </span>
              </div>
              {it.p.phase !== 'done' && (
                // ≤256 MiB 的 crypto.subtle 哈希没有中间进度 (算完才回调一次): 用不确定进度条, 不要一直停在 0%
                <Progress className="mt-1.5" size="sm" tone={it.error ? 'destructive' : 'default'}
                  value={it.p.phase === 'hash' && it.p.ratio === 0 ? null : it.p.ratio * 100} />
              )}
              {it.error && (
                <div className="mt-1 flex items-center justify-between gap-2 text-destructive">
                  <span className="truncate">{it.error}</span>
                  <div className="flex shrink-0 gap-1">
                    {it.conflict ? (
                      <>
                        <Button size="xs" variant="outline" onClick={() => uploads.retry(it, { overwrite: true })}>覆盖</Button>
                        <Button size="xs" variant="outline" onClick={() => uploads.retry(it, { name: copyName(it.file.name) })}>保留两者</Button>
                      </>
                    ) : (
                      <Button size="xs" variant="outline" onClick={() => uploads.retry(it)}>重试</Button>
                    )}
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {linking && <Suspense fallback={null}><LinkDialog nodes={linking} onClose={() => setLinking(null)} /></Suspense>}
    </div>
  );
}
