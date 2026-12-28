// 预览状态: 当前文件, 画廊 (打开时当前列表的快照, 按页面上显示的顺序), 左右切换, 图片原图 / 预览图, 预加载相邻图片
import { useCallback, useRef, useState } from 'react';
import { type Node, tempLink } from '../../lib/api';
import { hasVariant, isImage, load as loadImage, peek } from '../../lib/imgcache';
import { toast } from '../../ui';

/** reduced: 显示的是预览图 (#42), 标题栏给「原图」按钮; loading: 原图正在加载; url 为空表示还在取 */
export interface PreviewTarget { node: Node; url: string; reduced?: boolean; loading?: boolean }

/** 没有预览图的图片, 超过这个大小不预加载原图 */
const PRELOAD_MAX = 30 * 1024 * 1024;

/** 按页面上显示的顺序排 (表格可能按列排过序, 网格同样带 data-rk); 不在当前页的项接在后面, 保持原顺序 */
function displayOrder(list: Node[]): Node[] {
  const byId = new Map(list.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const out: Node[] = [];
  for (const el of document.querySelectorAll<HTMLElement>('[data-rk]')) {
    const id = el.dataset.rk!;
    const n = byId.get(id);
    if (n && !seen.has(id)) { seen.add(id); out.push(n); }
  }
  for (const n of list) if (!seen.has(n.id)) out.push(n);
  return out;
}

export function usePreview(canPreview: (n: Node) => boolean) {
  const [target, setTarget] = useState<PreviewTarget | null>(null);
  const [items, setItems] = useState<Node[]>([]);
  // 打开时所在列表的全部项 (找同名字幕用)
  const [dir, setDir] = useState<Node[]>([]);
  // 最近一次要看的文件: 快速连按时, 晚到的旧结果不覆盖新的
  const want = useRef('');
  const set = (id: string, f: (p: PreviewTarget | null) => PreviewTarget | null) => setTarget((p) => (want.current === id ? f(p) : p));

  /** 图片原图走缓存: 命中直接显示, 没命中取一次原图并留在缓存里, 下次点开不再请求; 不签直链 */
  const original = useCallback(async (n: Node) => {
    const hit = peek(n);
    // 正在看预览图: 原图到之前继续显示预览图, 按钮转圈
    set(n.id, (p) => (hit ? { node: n, url: hit } : p?.node.id === n.id && p.reduced ? { ...p, loading: true } : { node: n, url: '' }));
    const url = await loadImage(n).catch((e: Error) => { toast.error(e.message); return null; });
    set(n.id, (p) => (p?.node.id !== n.id ? p : url ? { node: n, url } : { ...p, loading: false }));
  }, []);

  const show = useCallback(async (n: Node) => {
    want.current = n.id;
    if (isImage(n)) {
      // 有预览图 (#42) 且原图还没缓存: 先显示预览图, 点「原图」再拉原文件; 预览图取不到就回落原图
      if (hasVariant(n, 'preview') && !peek(n)) {
        setTarget({ node: n, url: peek(n, 'preview') ?? '', reduced: true });
        const url = await loadImage(n, 'preview').catch(() => null);
        if (url) { set(n.id, () => ({ node: n, url, reduced: true })); return; }
      }
      await original(n);
      return;
    }
    setTarget({ node: n, url: '' });
    // 不能预览的只显示文件信息, 不用签直链
    if (!canPreview(n)) return;
    const url = await tempLink(n);
    set(n.id, () => ({ node: n, url }));
  }, [original, canPreview]);

  /** 相邻的图片提前进缓存 (优先预览图), 其他类型提前签好直链 */
  const preload = (n: Node | undefined) => {
    if (!n) return;
    if (isImage(n)) {
      const v = hasVariant(n, 'preview') ? 'preview' : undefined;
      if (v || n.size <= PRELOAD_MAX) void loadImage(n, v).catch(() => {});
    } else void tempLink(n).catch(() => {});
  };

  const open = useCallback(async (n: Node, list: Node[]) => {
    // 不能预览的文件单独看, 不进画廊
    const g = canPreview(n) ? displayOrder(list).filter((x) => x.kind === 'file' && canPreview(x)) : [n];
    setItems(g);
    setDir(list);
    const i = g.findIndex((x) => x.id === n.id);
    preload(g[i + 1]);
    await show(n);
  }, [show, canPreview]);

  const index = target ? items.findIndex((x) => x.id === target.node.id) : -1;
  const nav = useCallback((d: number) => {
    if (index < 0 || items.length < 2) return;
    const i = (index + d + items.length) % items.length;
    preload(items[(i + d + items.length) % items.length]);
    show(items[i]).catch((e: Error) => toast.error(e.message));
  }, [index, items, show]);

  const close = useCallback(() => { want.current = ''; setTarget(null); }, []);

  return { target, index, total: items.length, items, dir, open, nav, close, original };
}
