// 演示模式入口: 拦截 fetch, 准备本地数据, 渲染横幅 + 应用 (或直链/分享页)
import { lazy, type ReactNode, Suspense } from 'react';
import { DemoFrame } from './Banner';
import { load } from './db';
import { seed } from './seed';
import { publicKind } from './serve';
import { handle, route } from './server';

// 直链 / 分享页才用得到, 按需加载
const PublicView = lazy(() => import('./PublicView').then((m) => ({ default: m.PublicView })));

function patchFetch() {
  const real = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    // 先按地址判断, 不归演示层的请求原样交给浏览器, 避免提前消费请求体
    if (!route(href)) return real(input, init);
    return handle(new Request(input instanceof Request ? input : new URL(href, location.href), init));
  };
}

export async function boot(render: (node: ReactNode) => void, app: ReactNode): Promise<void> {
  patchFetch();
  if (!(await load())) await seed();
  render(<DemoFrame>{publicKind() ? <Suspense fallback={null}><PublicView /></Suspense> : app}</DemoFrame>);
}
