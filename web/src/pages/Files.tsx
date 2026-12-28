// 文件浏览: 路径眉标, 上传 (拖放/选择), 新建目录, 搜索, 预览, 下载, 直链, 分享, 重命名, 移动 (目录树), 删除, 多选批量操作
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ContextMenu, useContextMenu } from '../components/ContextMenu';
import { Icon, IconButton } from '../components/Icon';
import { Grid } from '../components/Grid';
import { ImageCell } from '../components/ImageCell';
import { usePreview } from '../components/preview/usePreview';
import { previewable } from '../lib/kind';
import { PromptDialog, type PromptRequest } from '../components/PromptDialog';
import { RevealDialog, type RevealRequest } from '../components/RevealDialog';
import { Meta, Page } from '../components/Shell';
import { type Column, DataTable } from '../components/Table';
import { UploadQueue, uploads } from '../components/UploadQueue';
import { fileIcon } from '../icons';
import { admin, ApiError, fmtSize, fmtTime, fs, joinPath, type Node, shares, tempLink, type TokenRow } from '../lib/api';
import { cellImage, isImage, peek, usePrefs } from '../lib/imgcache';
import { type Category, CATEGORIES, CATEGORY_LABEL, categoryOf } from '../../../src/lib/category';
import type { IconName } from '../icons';
import { fromClipboard, fromDrop, fromInput } from '../lib/picker';
import { download } from '../lib/transfer';
import { invalidateDir, isMissing, patchDir, useDirList } from '../lib/dirCache';
import { useHoverPrefetch, useListKeys } from '../lib/keys';
import { getPrefs } from '../lib/compress';
import {
  Button, cn, confirmDialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, Input, toast,
} from '../ui';

// 弹窗按需加载 (#23): 第一次用到时才下载, 之后一直挂着 (保留关闭动画)
const MoveDialog = lazy(() => import('../components/MoveDialog').then((m) => ({ default: m.MoveDialog })));
const LinkDialog = lazy(() => import('../components/LinkDialog').then((m) => ({ default: m.LinkDialog })));
const UploadSettings = lazy(() => import('../components/UploadSettings').then((m) => ({ default: m.UploadSettings })));
const RenameDialog = lazy(() => import('../components/RenameDialog').then((m) => ({ default: m.RenameDialog })));
const Preview = lazy(() => import('../components/Preview').then((m) => ({ default: m.Preview })));

/** 名字后面的到期标记: 已过期红色, 未到期显示剩余时间 */
function Expiry({ at }: { at: number }) {
  const left = at - Date.now();
  const text = left <= 0 ? '已过期' : left < 3600_000 ? `${Math.ceil(left / 60_000)} 分钟后删除` : left < 86400_000 ? `${Math.ceil(left / 3600_000)} 小时后删除` : `${Math.ceil(left / 86400_000)} 天后删除`;
  return (
    <span title={`到期: ${fmtTime(at)}`} className={cn('inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs', left <= 0 ? 'border-destructive/50 text-destructive' : 'text-muted-foreground')}>
      <Icon name="clock" className="size-3" />{text}
    </span>
  );
}
const CAT_ICON: Record<Category, IconName> = { image: 'image', video: 'video', audio: 'audio', doc: 'fileText', archive: 'zip', other: 'more' };
const parentOf = (p: string) => p.replace(/\/[^/]+\/?$/, '') || '/';
/** 和服务端 listChildren 一样的顺序: 目录在前, 名字按 locale 不分大小写 */
const COLL = new Intl.Collator(undefined, { sensitivity: 'base' });
const byKindName = (a: Node, b: Node) => (a.kind === b.kind ? COLL.compare(a.name, b.name) : a.kind < b.kind ? -1 : 1);
const within = (p: string, dir: string) => dir === '/' || p === dir || p.startsWith(dir + '/');

/**
 * 受影响的令牌: 只限定在某个子目录的令牌 (如 AIOA 的 /aioa) 按节点 id 引用文件,
 * 在目录内改名, 移动都不影响它; 删掉 (进回收站) 或移出它的根目录后, 持有令牌的服务就找不到了。
 * inside: 节点在令牌根目录里; holds: 节点就是或包含令牌根目录。
 */
function tokensAt(tokens: TokenRow[], p: string) {
  const scoped = tokens.filter((t) => t.root_path && t.root_path !== '/');
  return { inside: scoped.filter((t) => within(p, t.root_path) && p !== t.root_path), holds: scoped.filter((t) => within(t.root_path, p)) };
}
const ERR: Record<string, string> = { 'target exists': '目标已有同名项', 'already there': '已经在这个目录里', 'not found': '不存在', 'outside token root': '不在令牌目录里' };
/** 批量接口的 failed 换成可读的一段话 */
const batchErr = (items: Node[], failed: { id: string; error: string }[]) => failed.slice(0, 5)
  .map((f) => `${items.find((n) => n.id === f.id)?.name ?? f.id}: ${ERR[f.error] ?? f.error}`).join('\n') + (failed.length > 5 ? `\n等 ${failed.length} 项` : '');
const names = (ts: TokenRow[]) => [...new Set(ts.map((t) => `${t.name} (${t.root_path})`))].join(', ');

/** 顶栏路径: 每段可点; 窄屏只留根和最后两段, 中间折成 … */
function Crumbs({ path, go }: { path: string; go: (p: string) => void }) {
  const parts = path.split('/').filter(Boolean);
  const seg = 'shrink-0 rounded px-1 py-0.5 transition-colors hover:bg-accent hover:text-foreground';
  const at = (i: number) => '/' + parts.slice(0, i + 1).join('/');
  return (
    <nav aria-label="路径" className="flex min-w-0 items-center gap-0.5 overflow-hidden">
      <button type="button" aria-label="全部文件" className={cn(seg, 'inline-flex items-center', parts.length === 0 && 'text-brand')} onClick={() => go('/')}>
        <Icon name="home" className="size-3.5" />
      </button>
      {parts.map((c, i) => {
        const last = i === parts.length - 1;
        const hideNarrow = parts.length > 2 && i < parts.length - 2;
        return (
          <span key={i} className={cn('flex min-w-0 items-center gap-0.5', hideNarrow && 'hidden sm:flex')}>
            <Icon name="chevron" className="size-3 opacity-50" />
            <button type="button" className={cn(seg, 'min-w-0 truncate', last && 'text-foreground')} onClick={() => go(at(i))}>{c}</button>
          </span>
        );
      })}
          </nav>
  );
}

type Item = Node & { fullPath: string };

export function Files({ path, go, isAdmin }: { path: string; go: (p: string) => void; isAdmin: boolean }) {
  // 目录列表走内存缓存 (#50): 进过的目录先画出来, 后台再刷新
  const { rows, setRows, patch, loading, reload } = useDirList(path, (e) => {
    toast.error((e as Error).message);
    if (isMissing(e)) go('/');
  });
  const [q, setQ] = useState('');
  const [searching, setSearching] = useState<Node[] | null>(null);
  const [searchedQ, setSearchedQ] = useState('');
  // 按类型筛选 (#22): 当前目录本地筛选 (0 请求), 搜索时也带上
  const [cat, setCat] = useState<Category | ''>('');
  const [prompt, setPrompt] = useState<PromptRequest | null>(null);
  const [reveal, setReveal] = useState<RevealRequest | null>(null);
  const [moving, setMoving] = useState<Item[] | null>(null);
  const [copying, setCopying] = useState<Item[] | null>(null);
  const [renaming, setRenaming] = useState<Node[] | null>(null);
  /** 批量复制 / 重命名成功后清掉多选 */
  const clearSel = useRef<(() => void) | null>(null);
  const pv = usePreview(previewable);
  const preview = pv.target;
  const [linking, setLinking] = useState<Node[] | null>(null);
  const [settings, setSettings] = useState(false);
  // 弹窗用过一次才挂载 (懒加载的代码到那时才下载)
  const used = useRef({ move: false, preview: false, link: false, settings: false, copy: false, rename: false }).current;
  if (linking) used.link = true;
  if (settings) used.settings = true;
  if (copying) used.copy = true;
  if (renaming) used.rename = true;
  if (moving) used.move = true;
  if (preview) used.preview = true;
  const [drag, setDrag] = useState(false);
  const [img, setImg] = usePrefs();
  // 列表 / 网格视图 (#22), 记在本浏览器
  const [view, setViewState] = useState<'list' | 'grid'>(() => (localStorage.getItem('hxd_view') === 'grid' ? 'grid' : 'list'));
  const setView = (v: 'list' | 'grid') => { localStorage.setItem('hxd_view', v); setViewState(v); };
  const rowMenu = useContextMenu<Node>();
  const blankMenu = useContextMenu<null>();
  const picker = useRef<HTMLInputElement>(null);
  const dirPicker = useRef<HTMLInputElement>(null);
  // React 不认 webkitdirectory 属性, 挂载后手动加上
  useEffect(() => { dirPicker.current?.setAttribute('webkitdirectory', ''); }, []);
  // 只有管理员能列令牌; 不是管理员就不发这个必然 403 的请求
  const [tokens, setTokens] = useState<TokenRow[]>([]);
  useEffect(() => { if (isAdmin) admin.tokens().then((r) => setTokens(r.items), () => setTokens([])); }, [isAdmin]);

  // 收藏 (#22): 打开文件页时取一次本令牌的收藏 id, 列表里显示星标
  const [stars, setStars] = useState<Set<string>>(() => new Set());
  useEffect(() => { fs.stars().then((r) => setStars(new Set(r.items.map((x) => x.id))), () => {}); }, []);
  const toggleStar = async (n: Node) => {
    const on = !stars.has(n.id);
    try {
      await fs.star(n.id, on);
      setStars((s) => { const x = new Set(s); if (on) x.add(n.id); else x.delete(n.id); return x; });
      toast.success(on ? `已收藏 ${n.name}` : `已取消收藏 ${n.name}`);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  useEffect(() => { setSearching(null); setQ(''); setCat(''); }, [path]);
  // 用量统计是维护任务写的快照, 文件操作和上传不会让它马上变, 所以这里不再刷新侧栏 (以前每传完一个文件就全表扫一次 nodes + blobs)
  // 本页改动后: 当前目录重拉 (不显示加载态), also 是同时变了的目录 (如移动的目标), gone 是改名, 移走, 删掉的目录 (连子目录缓存一起丢)
  const changed = useCallback((also: string[] = [], gone: string[] = []) => { invalidateDir(also, gone); void reload(true); }, [reload]);
  // 上传完一个文件: 服务端返回的节点直接插进当前列表 (同名的覆盖), 不再每个文件重新列一次目录
  const pathRef = useRef(path);
  pathRef.current = path;
  // 传进了当前目录的子目录 (文件夹上传): 新目录要等全部传完重新列一次才看得到
  const nested = useRef(false);
  const live = useRef({ reload, patch });
  live.current = { reload, patch };
  useEffect(() => uploads.bind({
    onUploaded: (node, dir) => {
      const put = (list: Node[]) => [...list.filter((x) => x.id !== node.id && x.name !== node.name), node].sort(byKindName);
      if (dir !== pathRef.current) {
        // 传进了别的目录 (如离开后才传完): 有缓存就直接插进去
        patchDir(dir, put);
        if (dir.startsWith(pathRef.current === '/' ? '/' : pathRef.current + '/')) nested.current = true;
        return;
      }
      live.current.patch(put);
    },
    onIdle: () => { if (nested.current) { nested.current = false; void live.current.reload(true); } },
  }), []);

  /** 文件夹上传: 文件按相对路径进队列, 空目录先建出来 */
  const enqueue = async (list: { file: File; dir: string }[], emptyDirs: string[] = []) => {
    for (const d of emptyDirs) await fs.mkdir(d).catch(fail);
    if (emptyDirs.length && !list.length) { changed(); return; }
    if (list.some((x) => x.dir !== path)) nested.current = true;
    uploads.addTree(list);
  };

  // 粘贴上传 (#22): 焦点不在输入框时 Ctrl+V 粘贴图片或文件, 传到当前目录
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if ((e.target as HTMLElement | null)?.closest?.('input, textarea, [contenteditable]')) return;
      const files = fromClipboard(e.clipboardData);
      if (!files.length) return;
      e.preventDefault();
      uploads.add(files, pathRef.current);
      toast.info(`已粘贴 ${files.length} 个文件, 开始上传`);
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, []);

  /** 服务端搜索: here = 只搜当前目录的子树 (比全盘便宜), 否则全盘; 带上类型筛选 (#22) */
  const runSearch = async (here = false) => {
    if (!q.trim() && !cat) { setSearching(null); return; }
    try {
      setSearching((await fs.search(q.trim(), { type: cat || undefined, dir: here ? path : undefined })).items);
      setSearchedQ(`${here ? `${path === '/' ? '全部文件' : path} 内` : '全盘'}${q.trim() ? `搜索 “${q.trim()}”` : ''}${cat ? ` · ${CATEGORY_LABEL[cat]}` : ''}`);
    } catch (e) {
      toast.error(e instanceof ApiError && e.status === 429 ? '搜索太频繁, 稍后再试' : (e as Error).message);
    }
  };

  const full = (n: Node): Item => ({ ...n, fullPath: n.path ?? joinPath(path, n.name) });
  const save = async (n: Node) => {
    // 列表或预览里已经加载过的图片直接存, 不再请求
    const cached = isImage(n) ? peek(n) : null;
    if (cached) {
      const a = document.createElement('a');
      a.href = cached;
      a.download = n.name;
      a.click();
      return;
    }
    const url = await tempLink(n);
    await download(url, n.name, n.size, () => {});
  };
  const open = async (n: Node) => {
    if (n.kind === 'dir') { go(full(n).fullPath); return; }
    // 不能预览的也打开弹窗, 显示文件信息和下载按钮, 不再一点就下载
    await pv.open(n, list);
  };

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    try {
      await fn();
      if (ok) toast.success(ok);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      changed();
    }
  };

  const share = (n: Node) => setPrompt({
    title: `分享 ${n.name}`,
    fields: [{ key: 'pw', label: '密码', description: '留空则任何拿到链接的人都能看', type: 'password' }, { key: 'days', label: '有效天数', description: '留空为永久', type: 'number' }],
    okText: '创建',
    onOk: async (v) => {
      const r = await shares.create(n.id, v.pw || undefined, v.days ? Number(v.days) * 86400 : undefined);
      setReveal({ title: `已分享 ${n.name}`, label: '分享链接', value: r.url, description: '之后也能在「分享」页复制这条链接。' });
    },
  });

  const rename = (n: Node) => setPrompt({
    title: '重命名', fields: [{ key: 'name', label: '新名称', value: n.name }],
    onOk: async (v) => { await fs.move(n.id, undefined, v.name.trim()); changed([], n.kind === 'dir' ? [full(n).fullPath] : []); },
  });
  /** 设置 / 取消到期 (#22 TTL) */
  const expire = (n: Node) => setPrompt({
    title: `${n.name} 到期自动删除`,
    note: n.expiresAt ? `现在 ${fmtTime(n.expiresAt)} 到期。` : '到期后访问返回 410, 定时维护移进回收站 (目录连同内容)。',
    fields: [{ key: 'days', label: '从现在起多少天后删除', type: 'number', placeholder: '如 0.5 = 12 小时', description: '留空或 0 为取消到期', value: '' }],
    okText: '保存',
    onOk: async (v) => {
      const d = Number(v.days || 0);
      await fs.expire(n.id, d > 0 ? Math.max(60, Math.round(d * 86400)) : null);
      toast.success(d > 0 ? '已设置到期时间' : '已取消到期');
      changed();
    },
  });
  /** URL 远程上传 (#22): 服务端去拉, 浏览器不经手内容; 上传设置里的 TTL 同样生效 */
  const fromUrl = () => setPrompt({
    title: '从 URL 上传',
    note: '由服务端拉取远程文件写进 Telegram, 浏览器不下载内容。超过约 57 MB 时远程需要支持 Range, 会分段拉取。',
    fields: [
      { key: 'url', label: '文件地址', placeholder: 'https://example.com/a.zip' },
      { key: 'name', label: '保存为 (可选)', placeholder: '留空取 URL 里的文件名', value: '' },
    ],
    okText: '开始',
    onOk: async (v) => {
      const url = v.url.trim();
      if (!/^https?:\/\//i.test(url)) throw new Error('只支持 http(s) 地址');
      const id = toast.loading('正在拉取…');
      void (async () => { try {
        const ttl = getPrefs().ttl;
        const r = await fs.fetchUrl(url, path, { name: v.name.trim(), expiresIn: ttl > 0 ? ttl : undefined },
          (d, t) => toast.loading(`正在拉取… ${d} / ${t} 片`, { id }));
        toast.success(`已上传 ${r.node.name}`, { id });
        changed();
      } catch (e) {
        toast.error((e as Error).message, { id });
      } })();
    },
  });
  const mkdir = () => setPrompt({
    title: '新建目录', fields: [{ key: 'name', label: '目录名' }],
    onOk: async (v) => { await fs.mkdir(joinPath(path, v.name.trim())); changed(); },
  });
  const fail = (e: unknown) => toast.error((e as Error).message);

  /** 删除或移出令牌根目录时的提醒; 没有受影响的令牌返回空串 */
  const tokenWarn = (items: Item[], verb: string) => {
    const inside = items.flatMap((n) => tokensAt(tokens, n.fullPath).inside);
    const holds = items.flatMap((n) => tokensAt(tokens, n.fullPath).holds);
    if (holds.length) return `其中包含令牌 ${names(holds)} 的根目录, ${verb}后这些令牌的服务会找不到里面所有文件, 新上传也会失败。`;
    if (inside.length) return `位于令牌 ${names(inside)} 的根目录里, ${verb}后持有令牌的服务会找不到 (在目录内改名, 移动不受影响)。`;
    return '';
  };

  const remove = async (items: Item[], clear?: () => void) => {
    if (!items.length) return;
    const dirs = items.filter((n) => n.kind === 'dir');
    const one = items.length === 1 ? items[0] : null;
    const warn = tokenWarn(items, '删除');
    const ok = await confirmDialog({
      title: one ? `删除${one.kind === 'dir' ? '目录' : ''} ${one.name}?` : `删除 ${items.length} 个项目?`,
      message: [dirs.length ? '目录连同里面的所有内容都会放进回收站, 保留期内可以恢复。' : '会放进回收站, 保留期内可以恢复。', warn].filter(Boolean).join(' '),
      confirmLabel: '删除',
      danger: true,
      // 删目录像删 GitHub 仓库一样手动输入名字确认; 一次删多个时输入 "删除"
      confirmText: dirs.length ? (one ? one.name : '删除') : undefined,
    });
    if (!ok) return;
    invalidateDir([], dirs.map((d) => d.fullPath));
    // 一个请求批量删除 (#22, 服务端一个 D1 batch), 不再逐项调用
    await act(async () => {
      const r = await fs.batch({ op: 'delete', ids: items.map((n) => n.id) });
      if (r.failed.length) throw new Error(batchErr(items, r.failed));
    }, items.length > 1 ? `已把 ${items.length} 项移入回收站` : '已移入回收站');
    clear?.();
  };

  const moveTo = async (items: Item[], to: string) => {
    const lost = items.flatMap((n) => tokensAt(tokens, n.fullPath).inside.filter((t) => !within(to, t.root_path)));
    if (lost.length && !(await confirmDialog({
      title: '移出令牌目录?',
      message: `${items.length === 1 ? items[0].name : `这 ${items.length} 项`}位于令牌 ${names(lost)} 的根目录里, 移到 ${to} 后持有令牌的服务会找不到。`,
      confirmLabel: '仍然移动',
      danger: true,
    }))) return;
    const r = await fs.batch({ op: 'move', ids: items.map((n) => n.id), toPath: to });
    changed([to], items.filter((n) => n.kind === 'dir').map((n) => n.fullPath));
    if (r.failed.length) throw new Error(batchErr(items, r.failed));
    toast.success(items.length > 1 ? `已移动 ${items.length} 项到 ${to}` : `已移动到 ${to}`);
  };
  const copyTo = async (items: Item[], to: string) => {
    const r = await fs.batch({ op: 'copy', ids: items.map((n) => n.id), toPath: to });
    changed([to]);
    if (r.failed.length) throw new Error(batchErr(items, r.failed));
    clearSel.current?.();
    toast.success(`已复制 ${r.ok} 项到 ${to}`);
  };

  // 列定义 memo 化 (#23): 只在图片开关或搜索状态变化时重建, 表格 (TanStack 列定义) 不再每次 render 都重算;
  // 列里用到的操作每次 render 更新到 ref, 点下去总是最新的闭包
  const act$ = useRef({ save, share, remove, full, rename, setLinking, expire, toggleStar, stars });
  act$.current = { save, share, remove, full, rename, setLinking, expire, toggleStar, stars };
  const isSearch = !!searching;
  const columns = useMemo<Column<Node>[]>(() => [
    { key: 'name', header: '名称', sort: (n) => (n.kind === 'dir' ? '0' : '1') + n.name.toLowerCase(), render: (n) => {
      const fi = fileIcon(n.kind, n.mime, n.name);
      return (
        <span className="flex min-w-0 items-center gap-2.5 sm:min-w-64">
          {cellImage(n, img) ? <ImageCell node={n} thumb={cellImage(n, img) === 'thumb'} fallback={<Icon as={fi.icon} className={fi.tone} />} /> : <Icon as={fi.icon} className={fi.tone} />}
          <span className="grid min-w-0">
            <span className="truncate">{n.name}</span>
            {/* 窄屏隐藏了大小和时间两列, 放到名字下面 */}
            <span className="truncate text-xs text-muted-foreground sm:hidden">
              {n.kind === 'dir' ? '' : `${fmtSize(n.size)} · `}{fmtTime(n.updatedAt)}
            </span>
          </span>
          {stars.has(n.id) && <span role="img" aria-label="已收藏" title="已收藏" className="inline-flex shrink-0"><Icon name="star" className="size-3.5 fill-current text-amber-400" /></span>}
          {n.expiresAt && <Expiry at={n.expiresAt} />}
          {isSearch && n.path && <span className="truncate font-mono text-xs text-muted-foreground">{parentOf(n.path)}</span>}
        </span>
      );
    } },
    { key: 'size', header: '大小', align: 'right', hideOnMobile: true, sort: (n) => (n.kind === 'dir' ? -1 : n.size),
      render: (n) => <span className="tabular-nums text-muted-foreground">{n.kind === 'dir' ? '' : fmtSize(n.size)}</span> },
    { key: 'time', header: '修改时间', hideOnMobile: true, sort: (n) => n.updatedAt,
      render: (n) => <span className="whitespace-nowrap tabular-nums text-muted-foreground">{fmtTime(n.updatedAt)}</span> },
    { key: 'op', header: '', align: 'right', render: (n) => (
      <div className="flex justify-end gap-0.5" onClick={(e) => e.stopPropagation()}>
        <span className="hidden gap-0.5 sm:flex">
          {n.kind === 'file' && <IconButton name="download" label="下载" onClick={() => void act$.current.save(n).catch((e) => toast.error((e as Error).message))} />}
          <IconButton name="share" label="分享" onClick={() => act$.current.share(n)} />
        </span>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="icon-sm" variant="ghost" aria-label="更多" className="text-muted-foreground"><Icon name="more" /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-40">
            {n.kind === 'file' && <DropdownMenuItem className="sm:hidden" onSelect={() => void act$.current.save(n).catch((e) => toast.error((e as Error).message))}><Icon name="download" /> 下载</DropdownMenuItem>}
            <DropdownMenuItem className="sm:hidden" onSelect={() => act$.current.share(n)}><Icon name="share" /> 分享</DropdownMenuItem>
            {n.kind === 'file' && (
              <DropdownMenuItem onSelect={() => act$.current.setLinking([n])}>
                <Icon name="link" /> 复制链接…
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={() => act$.current.rename(n)}><Icon name="rename" /> 重命名</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setMoving([act$.current.full(n)])}><Icon name="move" /> 移动到…</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => act$.current.expire(n)}><Icon name="clock" /> 设置到期…</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void act$.current.toggleStar(n)}><Icon name={act$.current.stars.has(n.id) ? 'starOff' : 'star'} /> {act$.current.stars.has(n.id) ? '取消收藏' : '收藏'}</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => void act$.current.remove([act$.current.full(n)])}><Icon name="trash" /> 删除</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    ) },
  ], [img, isSearch, stars]);

  const here = path.split('/').filter(Boolean).pop();
  // 搜索框默认只在当前目录已加载的列表里筛选 (#23, 0 请求); 全盘搜索要点按钮, 走 /fs/search (LIKE 扫全库)
  const needle = q.trim().toLocaleLowerCase();
  const filtered = useMemo(() => (needle || cat
    ? rows.filter((n) => (!needle || n.name.toLocaleLowerCase().includes(needle)) && (!cat || categoryOf(n.kind, n.mime, n.name) === cat))
    : rows), [rows, needle, cat]);
  const list = searching ?? filtered;
  const dirCount = list.filter((n) => n.kind === 'dir').length;
  // 悬停 / 聚焦 / 触屏按下目录时预取进缓存 (#50)
  const box = useRef<HTMLDivElement>(null);
  const hover = useHoverPrefetch(box, list, (n) => full(n).fullPath);

  const toolbar = (
    <>
      {/* 输入即在当前目录筛选; 回车不发请求, 全盘搜索是显式按钮 */}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="sm" variant={cat ? 'secondary' : 'outline'} aria-label="按类型筛选">
            <Icon name="filter" /><span className="hidden sm:inline">{cat ? CATEGORY_LABEL[cat] : '类型'}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-36">
          <DropdownMenuItem onSelect={() => setCat('')}><Icon name={cat ? 'files' : 'check'} /> 全部类型</DropdownMenuItem>
          <DropdownMenuSeparator />
          {CATEGORIES.map((c) => (
            <DropdownMenuItem key={c} onSelect={() => setCat(c)}><Icon name={cat === c ? 'check' : CAT_ICON[c]} /> {CATEGORY_LABEL[c]}</DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <form onSubmit={(e) => e.preventDefault()}>
        <Input size="sm" className="w-40 sm:w-60" leading={<Icon name="search" />} placeholder="筛选当前目录" aria-label="筛选当前目录"
          value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') setQ(''); }} />
      </form>
      {(needle || cat) && !searching && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="outline" aria-label="搜索"><Icon name="search" /><span className="hidden sm:inline">搜索</span></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-48">
            <DropdownMenuItem onSelect={() => void runSearch(true)}><Icon name="folder" /> 搜索当前目录及子目录</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void runSearch(false)}><Icon name="search" /> 搜索全部文件</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="sm" variant={img.on ? 'secondary' : 'outline'} aria-label="图片预览">
            <Icon name="image" /><span className="hidden sm:inline">{img.on ? `预览 ≤ ${img.maxMB} MB` : '图片预览'}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-48">
          <DropdownMenuItem onSelect={() => setImg({ ...img, on: !img.on })}>
            <Icon name={img.on ? 'close' : 'eye'} /> {img.on ? '关闭图片预览' : '在列表里显示图片'}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {[1, 2, 5, 10, 20].map((mb) => (
            <DropdownMenuItem key={mb} onSelect={() => setImg({ on: true, maxMB: mb })}>
              <Icon name={img.on && img.maxMB === mb ? 'check' : 'image'} /> 只显示 ≤ {mb} MB 的图片
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <Button size="sm" variant="outline" aria-label={view === 'grid' ? '列表视图' : '网格视图'} title={view === 'grid' ? '切换到列表视图' : '切换到网格视图'}
        onClick={() => setView(view === 'grid' ? 'list' : 'grid')}>
        <Icon name={view === 'grid' ? 'list' : 'grid'} />
      </Button>
      <Button size="sm" variant="outline" aria-label="新建目录" onClick={mkdir}>
        <Icon name="newFolder" /><span className="hidden sm:inline">新建目录</span>
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="sm" aria-label="上传"><Icon name="upload" /><span className="hidden sm:inline">上传</span></Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-44">
          <DropdownMenuItem onSelect={() => picker.current?.click()}><Icon name="upload" /> 上传文件</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => dirPicker.current?.click()}><Icon name="folderUp" /> 上传文件夹</DropdownMenuItem>
          <DropdownMenuItem onSelect={fromUrl}><Icon name="globe" /> 从 URL 上传…</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setSettings(true)}><Icon name="settings" /> 上传设置 (压缩 / WebP)…</DropdownMenuItem>
          <DropdownMenuItem disabled><Icon name="clipboard" /> 也可以 Ctrl+V 粘贴</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <input ref={picker} type="file" multiple hidden onChange={(e) => {
        if (e.target.files?.length) uploads.add([...e.target.files], path);
        e.target.value = '';
      }} />
      <input ref={dirPicker} type="file" multiple hidden data-testid="dir-picker" onChange={(e) => {
        if (e.target.files?.length) void enqueue(fromInput(e.target.files, path));
        e.target.value = '';
      }} />
    </>
  );
  const bulk = (sel: Node[], clear: () => void) => (
    <>
      {sel.some((n) => n.kind === 'file') && (
        <Button size="sm" variant="outline" aria-label="复制链接" onClick={() => setLinking(sel)}><Icon name="link" /><span className="hidden sm:inline">复制链接</span></Button>
      )}
      <Button size="sm" variant="outline" aria-label="复制到" onClick={() => { clearSel.current = clear; setCopying(sel.map(full)); }}><Icon name="copy" /><span className="hidden sm:inline">复制到…</span></Button>
      <Button size="sm" variant="outline" aria-label="批量重命名" onClick={() => { clearSel.current = clear; setRenaming(sel); }}><Icon name="rename" /><span className="hidden sm:inline">重命名</span></Button>
      <Button size="sm" variant="outline" aria-label="移动到" onClick={() => setMoving(sel.map(full))}><Icon name="move" /><span className="hidden sm:inline">移动到…</span></Button>
      <Button size="sm" variant="destructive" aria-label="删除" onClick={() => void remove(sel.map(full), clear)}><Icon name="trash" /><span className="hidden sm:inline">删除</span></Button>
    </>
  );
  // 网格视图的多选 (列表视图的多选在表格里)
  const [picked, setPicked] = useState<Set<string>>(new Set());
  useEffect(() => setPicked((s) => (s.size ? new Set() : s)), [path, view, searching]);
  const pickedRows = list.filter((n) => picked.has(n.id));
  const clearPicked = () => setPicked(new Set());
  // 列表键盘 (#50); 网格的多选在这里, 表格的多选在 @hx/ui 里由 keys.ts 按 DOM 读写
  useListKeys({ root: box, grid: view === 'grid' ? { picked: pickedRows, all: () => setPicked(new Set(list.map((n) => n.id))), clear: clearPicked } : null,
    path, items: list, act: { open: (n) => void open(n).catch(fail), up: () => go(parentOf(path)), remove: (ns, clear) => void remove(ns.map(full), clear), rename } });

  return (
    <Page
      eyebrow={<Crumbs path={path} go={go} />}
      icon={searching ? 'search' : path === '/' ? 'files' : 'folder'}
      title={searching ? searchedQ : here ?? '全部文件'}
      meta={loading ? <span className="inline-flex items-center gap-1.5"><Icon name="spinner" className="size-3.5 animate-spin" />加载中…</span> : searching
        ? <><Meta icon="fileText">{searching.length} 条结果</Meta><button type="button" className="inline-flex items-center gap-1 text-brand hover:underline" onClick={() => setSearching(null)}><Icon name="back" className="size-3.5" />返回目录</button></>
        : needle || cat
          ? <><Meta icon="search">当前目录 {list.length} / {rows.length} 项匹配</Meta><button type="button" className="inline-flex items-center gap-1 text-brand hover:underline" onClick={() => void runSearch(true)}><Icon name="search" className="size-3.5" />搜索子目录</button><button type="button" className="inline-flex items-center gap-1 text-brand hover:underline" onClick={() => void runSearch()}><Icon name="search" className="size-3.5" />搜索全部文件</button></>
          : <><Meta icon="folder">{dirCount}</Meta><Meta icon="fileText">{list.length - dirCount}</Meta><span className="hidden items-center gap-1 sm:inline-flex"><Icon name="upload" className="size-3.5" />可拖入文件 / 文件夹或粘贴上传</span></>}
    >
      <div ref={box} {...hover}
        className={cn('relative rounded-xl transition-shadow',
          // 键盘焦点行描一圈 ring 令牌色; 表格行上 outline 不显示, 画在单元格的内阴影上
          '[&_tbody_tr:focus-visible>td]:shadow-[inset_0_2px_0_var(--ring),inset_0_-2px_0_var(--ring)] [&_tbody_tr:focus-visible>td:first-child]:shadow-[inset_2px_2px_0_var(--ring),inset_0_-2px_0_var(--ring)] [&_tbody_tr:focus-visible>td:last-child]:shadow-[inset_-2px_2px_0_var(--ring),inset_0_-2px_0_var(--ring)]', drag && 'ring-2 ring-brand ring-offset-4 ring-offset-background')}
        onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDrag(true); } }}
        onDragLeave={() => setDrag(false)}
        onContextMenu={(e) => {
          // 输入框保留浏览器菜单 (粘贴等)
          if ((e.target as HTMLElement).closest('input, textarea')) return;
          blankMenu.open(e, null);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          if (!e.dataTransfer.files.length) return;
          fromDrop(e.dataTransfer, path).then((r) => enqueue(r.files, r.emptyDirs), fail);
        }}
      >
        {view === 'grid' ? (
          <div className="flex flex-col gap-3">
            <div className="flex min-h-9 flex-wrap items-center justify-end gap-2">
              {pickedRows.length ? (
                <>
                  <Button size="sm" variant="ghost" aria-label="取消选择" onClick={clearPicked}><Icon name="close" /></Button>
                  <span className="mr-auto text-sm">已选 {pickedRows.length} 项</span>
                  <Button size="sm" variant="ghost" onClick={() => setPicked(new Set(list.map((n) => n.id)))}>全选</Button>
                  {bulk(pickedRows, clearPicked)}
                </>
              ) : toolbar}
            </div>
            <Grid rows={list} img={img} selected={picked} loading={loading}
              onToggle={(n) => setPicked((s) => { const x = new Set(s); if (!x.delete(n.id)) x.add(n.id); return x; })}
              onOpen={(n) => { open(n).catch(fail); }}
              onContextMenu={(n, e) => rowMenu.open(e, n)}
              empty={searching ? '没有匹配的文件' : '空目录, 把文件拖进来或点上传'} />
          </div>
        ) : (
        <DataTable
          columns={columns}
          rows={list}
          rowKey={(n) => n.id}
          loading={loading}
          selectable
          toolbar={toolbar}
          bulkActions={bulk}
          onRowClick={(n) => { open(n).catch((e) => toast.error((e as Error).message)); }}
          onRowContextMenu={(n, e) => rowMenu.open(e, n)}
          emptyText={searching ? '没有匹配的文件' : '空目录, 把文件拖进来或点上传'}
          emptyIcon={searching ? 'search' : 'upload'}
        />
        )}
      </div>
      <ContextMenu at={rowMenu.at} onClose={rowMenu.close}>
        {(n) => (
          <>
            <DropdownMenuItem onSelect={() => void open(n).catch(fail)}><Icon name={n.kind === 'dir' ? 'folder' : 'eye'} /> {n.kind === 'dir' ? '打开' : '预览'}</DropdownMenuItem>
            {n.kind === 'file' && <DropdownMenuItem onSelect={() => void save(n).catch(fail)}><Icon name="download" /> 下载</DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => share(n)}><Icon name="share" /> 分享</DropdownMenuItem>
            {n.kind === 'file' && <DropdownMenuItem onSelect={() => setLinking([n])}><Icon name="link" /> 复制链接…</DropdownMenuItem>}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => rename(n)}><Icon name="rename" /> 重命名</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setMoving([full(n)])}><Icon name="move" /> 移动到…</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => expire(n)}><Icon name="clock" /> 设置到期…</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void toggleStar(n)}><Icon name={stars.has(n.id) ? 'starOff' : 'star'} /> {stars.has(n.id) ? '取消收藏' : '收藏'}</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => void remove([full(n)])}><Icon name="trash" /> 删除</DropdownMenuItem>
          </>
        )}
      </ContextMenu>
      <ContextMenu at={blankMenu.at} onClose={blankMenu.close}>
        {() => (
          <>
            <DropdownMenuItem onSelect={mkdir}><Icon name="newFolder" /> 新建目录</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => picker.current?.click()}><Icon name="upload" /> 上传文件</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => dirPicker.current?.click()}><Icon name="folderUp" /> 上传文件夹</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void reload(true)}><Icon name="refresh" /> 刷新</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setImg({ ...img, on: !img.on })}><Icon name={img.on ? 'close' : 'image'} /> {img.on ? '关闭图片预览' : '在列表里显示图片'}</DropdownMenuItem>
          </>
        )}
      </ContextMenu>
      <PromptDialog req={prompt} onClose={() => setPrompt(null)} />
      <RevealDialog req={reveal} onClose={() => setReveal(null)} />
      <Suspense fallback={null}>
        {used.move && (
          <MoveDialog
            nodes={moving}
            from={moving?.length ? parentOf(moving[0].fullPath) : path}
            onClose={() => setMoving(null)}
            onMove={(to) => moveTo(moving ?? [], to)}
          />
        )}
        {used.copy && (
          <MoveDialog copy nodes={copying} from={copying?.length ? parentOf(copying[0].fullPath) : path}
            onClose={() => setCopying(null)} onMove={(to) => copyTo(copying ?? [], to)} />
        )}
        {used.rename && <RenameDialog nodes={renaming} onClose={() => setRenaming(null)} onDone={() => { clearSel.current?.(); changed([], (renaming ?? []).filter((n) => n.kind === 'dir').map((n) => full(n).fullPath)); }} />}
        {used.settings && <UploadSettings open={settings} onClose={() => { setSettings(false); setRows((r) => r.map((x) => ({ ...x }))); }} />}
        {used.link && <LinkDialog nodes={linking} onClose={() => setLinking(null)} />}
        {used.preview && <Preview target={preview} pos={{ index: pv.index, total: pv.total }} siblings={pv.dir} onNav={pv.nav} onClose={pv.close} onDownload={(n) => void save(n)} onOriginal={(n) => void pv.original(n)} />}
      </Suspense>
      <UploadQueue />
    </Page>
  );
}
