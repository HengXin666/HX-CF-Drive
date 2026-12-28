// 轻提示按需加载: sonner 与库里的 Toaster 不进首屏, 第一次弹提示 (或空闲预取) 时才下载。
// toast.xxx() 在加载完之前先排队, 预先分配 id, 调用方照样能拿 id 去更新 / 关闭同一条提示
import type { ExternalToast, ToasterProps } from 'sonner';
import { type ComponentType, lazy, type ReactNode, Suspense, useEffect, useState } from 'react';

type Sonner = typeof import('sonner');
type Kind = 'success' | 'info' | 'warning' | 'error' | 'loading' | 'message';
type Id = string | number;

let sonner: Sonner | null = null;
let ready = false;
const queue: ((s: Sonner) => void)[] = [];
const wakers = new Set<() => void>();
let seq = 0;

const load = () => Promise.all([import('sonner'), import('@hx/ui/ui/sonner')]);
/** 空闲时预取, 第一条提示不用等下载 */
export const preloadToast = () => { wakers.forEach((f) => f()); };

function run(f: (s: Sonner) => void) {
  if (sonner && ready) { f(sonner); return; }
  queue.push(f);
  wakers.forEach((w) => w());
}

const show = (kind: Kind | null) => (message: ReactNode, data?: ExternalToast): Id => {
  const id = data?.id ?? `hx-${++seq}`;
  run((s) => (kind ? s.toast[kind] : s.toast)(message, { ...data, id }));
  return id;
};

export const toast = Object.assign(show(null), {
  success: show('success'), info: show('info'), warning: show('warning'), error: show('error'), loading: show('loading'), message: show('message'),
  dismiss: (id?: Id) => { run((s) => s.toast.dismiss(id)); return id ?? ''; },
});

const Impl = lazy(() => load().then(([s, ui]) => {
  const Inner: ComponentType<ToasterProps> = (p) => {
    // 子组件 (sonner 的 Toaster) 的 effect 先跑, 这里已订阅好, 排队的提示可以放出来
    useEffect(() => {
      sonner = s;
      ready = true;
      queue.splice(0).forEach((f) => f(s));
      return () => { ready = false; };
    }, []);
    return <ui.Toaster {...p} />;
  };
  return { default: Inner };
}));

/** 同库里的 Toaster; 有提示要弹或空闲预取时才挂上真正的实现 */
export function Toaster(props: ToasterProps) {
  const [on, setOn] = useState(queue.length > 0 || !!sonner);
  useEffect(() => {
    const wake = () => setOn(true);
    wakers.add(wake);
    if (queue.length) wake();
    return () => { wakers.delete(wake); };
  }, []);
  if (!on) return null;
  return <Suspense fallback={null}><Impl {...props} /></Suspense>;
}
