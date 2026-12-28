// 文件列表的悬停预取 (#50): 表格是 @hx/ui 的, 不暴露行, 所以在外层按 data-rk 找行, 不 fork 组件
import { type FocusEvent, type PointerEvent, type RefObject, type TouchEvent, useCallback, useEffect, useRef } from 'react';
import type { Node } from './api';
import { prefetchDir } from './dirCache';

const HOVER_MS = 120;
const keyOf = (el: HTMLElement) => el.dataset.rk ?? el.querySelector<HTMLElement>('[data-rk]')?.dataset.rk;
const rowOf = (t: EventTarget | null, root: HTMLElement) => {
  const el = (t as HTMLElement | null)?.closest?.<HTMLElement>('tbody tr, li[data-rk]');
  return el && root.contains(el) ? el : null;
};

/** 悬停预取: 停 120 ms 才拉, 移开就取消; 键盘焦点和触屏按下立即拉 */
export function useHoverPrefetch(root: RefObject<HTMLElement | null>, items: Node[], dirPath: (n: Node) => string) {
  const ref = useRef({ items, dirPath });
  ref.current = { items, dirPath };
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hovered = useRef<HTMLElement | null>(null);
  const dirAt = useCallback((t: EventTarget | null) => {
    const box = root.current;
    const el = box && rowOf(t, box);
    const k = el && keyOf(el);
    const n = k ? ref.current.items.find((x) => x.id === k) : undefined;
    return n?.kind === 'dir' ? { el: el!, path: ref.current.dirPath(n) } : null;
  }, [root]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return {
    onPointerOver: (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      const d = dirAt(e.target);
      if (d?.el === hovered.current) return;
      clearTimeout(timer.current);
      hovered.current = d?.el ?? null;
      if (d) timer.current = setTimeout(() => prefetchDir(d.path), HOVER_MS);
    },
    onPointerLeave: () => { clearTimeout(timer.current); hovered.current = null; },
    onFocus: (e: FocusEvent) => { const d = dirAt(e.target); if (d) prefetchDir(d.path); },
    onTouchStart: (e: TouchEvent) => { const d = dirAt(e.target); if (d) prefetchDir(d.path); },
  };
}
