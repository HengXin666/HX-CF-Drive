// 列表里的图片 (#20 原图, #42 缩略图): 滚到可见区域才加载, 加载过的留在缓存里给预览和下载复用。视频的缩略图叠一个播放角标
import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { Node } from '../lib/api';
import { load, peek } from '../lib/imgcache';
import { cn } from '../ui';
import { Icon } from './Icon';

export function ImageCell({ node, fallback, className, thumb }: { node: Node; fallback: ReactNode; className?: string; thumb?: boolean }) {
  const v = thumb ? 'thumb' : undefined;
  const ref = useRef<HTMLSpanElement>(null);
  const [src, setSrc] = useState(() => peek(node, v));
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (src || failed || !ref.current) return;
    let dead = false;
    const io = new IntersectionObserver((es) => {
      if (!es.some((e) => e.isIntersecting)) return;
      io.disconnect();
      setBusy(true);
      load(node, v).then((u) => { if (!dead) setSrc(u); }, () => { if (!dead) setFailed(true); });
    }, { rootMargin: '600px' });
    io.observe(ref.current);
    return () => { dead = true; io.disconnect(); };
  }, [node, v, src, failed]);
  if (failed) return <>{fallback}</>;
  const video = !!node.mime?.startsWith('video/');
  return (
    <span ref={ref} className={cn('relative grid size-12 shrink-0 place-items-center overflow-hidden rounded-md border bg-muted/40', className)}>
      {src ? <img src={src} alt="" decoding="async" draggable={false} className="size-full object-cover" />
        : busy ? <Icon name="spinner" className="size-4 animate-spin text-muted-foreground" /> : fallback}
      {src && video && (
        <span className="absolute right-1 bottom-1 grid size-5 place-items-center rounded-full bg-background/80 text-foreground backdrop-blur" aria-label="视频" role="img">
          <Icon name="play" className="size-3 fill-current" />
        </span>
      )}
    </span>
  );
}
