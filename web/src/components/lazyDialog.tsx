// 弹窗懒加载包装: 第一次打开时才下载实现, 之后一直挂着 (保留关闭动画); preload 供空闲时预取
import { type ComponentType, lazy, Suspense, useState } from 'react';

export function lazyDialog<P extends object>(load: () => Promise<ComponentType<P>>, isOpen: (p: P) => boolean) {
  const Impl = lazy(() => load().then((c) => ({ default: c })));
  function LazyDialog(props: P) {
    const open = isOpen(props);
    const [used, setUsed] = useState(open);
    if (open && !used) setUsed(true);
    if (!used && !open) return null;
    return <Suspense fallback={null}><Impl {...props} /></Suspense>;
  }
  return Object.assign(LazyDialog, { preload: () => void load().catch(() => {}) });
}
