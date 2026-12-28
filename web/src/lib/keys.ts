// 文件列表的键盘操作与悬停预取 (#50): 表格是 @hx/ui 的, 不暴露焦点行, 所以在外层按 data-rk 找行, 不 fork 组件
import { type FocusEvent, type PointerEvent, type RefObject, type TouchEvent, useCallback, useEffect, useRef } from 'react';
import type { Node } from './api';
import { prefetchDir } from './dirCache';

export interface ListKeyActions {
  /** 打开目录, 文件则预览 (Enter 与空格) */
  open: (n: Node) => void;
  up: () => void;
  remove: (ns: Node[], clear?: () => void) => void;
  rename: (n: Node) => void;
}
/** 网格视图的多选在页面里; 表格视图传 null, 多选按 DOM 读写 @hx/ui 表格 */
export interface GridSelection { picked: Node[]; all: () => void; clear: () => void }

const HOVER_MS = 120;
const rowsIn = (root: HTMLElement, grid: boolean) => [...root.querySelectorAll<HTMLElement>(grid ? 'li[data-rk]' : 'tbody tr')]
  .filter((el) => grid || el.querySelector('[data-rk]'));
const keyOf = (el: HTMLElement) => el.dataset.rk ?? el.querySelector<HTMLElement>('[data-rk]')?.dataset.rk;
const rowOf = (t: EventTarget | null, root: HTMLElement) => {
  const el = (t as HTMLElement | null)?.closest?.<HTMLElement>('tbody tr, li[data-rk]');
  return el && root.contains(el) ? el : null;
};
/** 网格每行几列: 数第一行里和第一个卡片同一高度的有几个 */
const gridCols = (els: HTMLElement[]) => Math.max(1, els.filter((el) => el.offsetTop === els[0]?.offsetTop).length);

export function useListKeys({ root, grid, path, items, act }: {
  root: RefObject<HTMLElement | null>;
  grid: GridSelection | null;
  path: string;
  items: Node[];
  act: ListKeyActions;
}) {
  const ref = useRef({ items, act, grid, path });
  ref.current = { items, act, grid, path };
  /** 键盘进出目录后, 列表到了要聚焦的行: 返回上一级时是刚离开的目录, 进入时是第一行 */
  const pending = useRef<{ name?: string; at: number } | null>(null);
  /** 最近聚焦的行: 弹窗关掉后焦点落回 body, 按键仍作用在这一行 */
  const last = useRef<string | undefined>(undefined);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const box = root.current;
      const t = e.target as HTMLElement;
      if (!box || e.defaultPrevented || e.isComposing) return;
      if (t.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) return;
      if (t !== document.body && !box.contains(t)) return;
      // 弹窗, 菜单, 预览开着时由它们自己处理
      if (document.querySelector('[role=dialog], [role=alertdialog], [role=menu]')) return;
      const { items, act, grid, path } = ref.current;
      const els = rowsIn(box, !!grid);
      let cur = rowOf(t, box);
      if (!cur && t === document.body && last.current) {
        cur = els.find((el) => keyOf(el) === last.current) ?? null;
        cur?.focus();
      }
      if (cur) last.current = keyOf(cur);
      const node = cur ? items.find((n) => n.id === keyOf(cur)) : undefined;
      const onControl = t !== cur && t !== document.body && t.closest('button, a, [role=checkbox]');
      const mod = e.ctrlKey || e.metaKey;
      const stop = () => { e.preventDefault(); e.stopPropagation(); };

      if ((e.key === 'Backspace' && !mod) || (e.key === 'ArrowUp' && e.altKey)) {
        if (path === '/') return;
        stop();
        pending.current = { name: path.split('/').filter(Boolean).pop(), at: Date.now() };
        act.up();
        return;
      }
      if (e.key.startsWith('Arrow') && !mod && !e.altKey && !e.shiftKey) {
        const step = e.key === 'ArrowDown' ? (grid ? gridCols(els) : 1) : e.key === 'ArrowUp' ? -(grid ? gridCols(els) : 1)
          : grid && e.key === 'ArrowRight' ? 1 : grid && e.key === 'ArrowLeft' ? -1 : 0;
        if (!step || !els.length) return;
        stop();
        const i = cur ? els.indexOf(cur) : -1;
        const next = i < 0 ? (step > 0 ? els[0] : els[els.length - 1]) : els[Math.min(els.length - 1, Math.max(0, i + step))];
        next.focus();
        next.scrollIntoView({ block: 'nearest' });
        last.current = keyOf(next);
        return;
      }
      if (mod && e.key.toLowerCase() === 'a') {
        stop();
        if (grid) grid.all(); else box.querySelector<HTMLElement>('thead [role=checkbox]:not([data-state=checked])')?.click();
        return;
      }
      if (e.key === 'Delete') {
        const sel = grid ? grid.picked : [...box.querySelectorAll<HTMLElement>('tbody tr[data-state=selected]')]
          .map((tr) => items.find((n) => n.id === keyOf(tr))).filter((n): n is Node => !!n);
        if (!sel.length && !node) return;
        stop();
        act.remove(sel.length ? sel : [node!], grid?.clear);
        return;
      }
      if (!node || onControl) return;
      if (e.key === 'Enter') {
        if (node.kind === 'dir') pending.current = { at: Date.now() };
        // 焦点在表格行上时 @hx/ui 的 onRowClick 已经处理了 Enter
        if (t === cur && cur.tagName === 'TR') return;
        stop();
        act.open(node);
        return;
      }
      if (e.key === ' ') { stop(); if (node.kind === 'file') act.open(node); return; }
      if (e.key === 'F2') { stop(); act.rename(node); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [root]);

  // 键盘进出目录后把焦点放回列表
  const isGrid = !!grid;
  useEffect(() => {
    const p = pending.current;
    const box = root.current;
    if (!p || !box || !items.length) return;
    if (Date.now() - p.at > 3000) { pending.current = null; return; }
    const els = rowsIn(box, isGrid);
    const target = p.name ? els.find((el) => items.find((n) => n.id === keyOf(el))?.name === p.name) : els[0];
    if (!target) return;
    pending.current = null;
    target.focus();
    target.scrollIntoView({ block: 'nearest' });
  }, [items, path, isGrid, root]);
}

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
