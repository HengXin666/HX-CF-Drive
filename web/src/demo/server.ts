// 模拟 REST API v1: 路由与返回结构对齐 src/routes/api.ts, 数据落在浏览器本地
import { CATEGORIES, categoryOf } from '../../../src/lib/category';
import { handleMcp } from '../../../src/lib/mcpcore';
import { type DShare, delData, getData, newId, now, putData, save, sha256Hex, state } from './db';
import { attachBlob, storeBlob } from './derived';
import { BASE, fileLink, json, serveNode, servePublicFile, serveShare, serveVariant, shareLink, variantOf } from './serve';
import {
  children, claimName, copy, getNode, HttpError, insert, maintenance, mkdirp, move, pathOf, publicNode, purge, resolvePath, restore, ROOT, trash, trashList,
} from './tree';

type Scope = 'read' | 'write' | 'admin' | 'stats';
interface Ctx { req: Request; url: URL; scopes: Scope[]; body: () => Promise<Record<string, unknown>> }
type Handler = (c: Ctx, m: RegExpMatchArray) => Promise<Response> | Response;

const CHUNK = 2 * 1024 * 1024; // 演示用 2 MiB 分片, 小文件也能看到分片进度 (真实部署为 19 MiB)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = () => sleep(120 + Math.random() * 260);

const routes: [string, RegExp, Scope, Handler][] = [];
const on = (method: string, path: string, scope: Scope, h: Handler) => routes.push([method, new RegExp(`^${path}$`), scope, h]);

const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

/** 通过 id 或 path 定位节点 */
function locate(id?: unknown, path?: unknown) {
  const n = str(id) ? getNode(id as string) : resolvePath(str(path) ?? '/');
  if (!n) throw new HttpError(404, 'not found');
  return n;
}

// ---------------- 目录 ----------------

on('GET', '/fs/list', 'read', ({ url }) => {
  const n = locate(url.searchParams.get('id'), url.searchParams.get('path'));
  if (n.kind !== 'dir') return json(200, { node: publicNode(n), children: [] });
  return json(200, { node: publicNode(n), path: pathOf(n), children: children(n.id).map(publicNode) });
});

on('GET', '/fs/stat', 'read', ({ url }) => {
  const n = locate(url.searchParams.get('id'), url.searchParams.get('path'));
  return json(200, { node: publicNode(n), path: pathOf(n) });
});

on('POST', '/fs/mkdir', 'write', async (c) => json(200, { node: publicNode(mkdirp(String((await c.body()).path ?? '/'))) }));

on('POST', '/fs/move', 'write', async (c) => {
  const b = await c.body();
  const n = locate(b.id, b.path);
  const to = b.toParentId || b.toPath ? locate(b.toParentId, b.toPath) : getNode(n.parentId ?? '');
  if (!to) throw new HttpError(404, 'target not found');
  return json(200, { node: publicNode(move(n.id, to.id, str(b.name) ?? n.name, !!b.overwrite)) });
});

on('POST', '/fs/copy', 'write', async (c) => {
  const b = await c.body();
  const src = locate(b.id, b.path);
  const dst = locate(b.toParentId, b.toPath);
  return json(200, { node: publicNode(copy(src, dst.id, str(b.name) ?? src.name)) });
});

on('POST', '/fs/delete', 'write', async (c) => {
  const b = await c.body();
  return json(200, { trashed: trash(locate(b.id, b.path).id) });
});

// 批量操作 (#22), 同 /fs/batch: 逐项执行, 失败的项进 failed
on('POST', '/fs/batch', 'write', async (c) => {
  const b = await c.body();
  const op = String(b.op ?? '');
  if (!['move', 'copy', 'delete', 'restore', 'rename'].includes(op)) throw new HttpError(400, 'bad op');
  const items = op === 'rename'
    ? (Array.isArray(b.items) ? b.items : []).map((x) => ({ id: String((x as { id: string }).id), name: String((x as { name: string }).name ?? '').trim() }))
    : (Array.isArray(b.ids) ? b.ids : []).map((id) => ({ id: String(id), name: '' }));
  if (items.length > 500) throw new HttpError(413, 'too many items (max 500)');
  const to = op === 'move' || op === 'copy' ? locate(b.toParentId, b.toPath ?? '/') : null;
  const failed: { id: string; error: string }[] = [];
  const nodes = [];
  let ok = 0;
  for (const it of items) {
    try {
      if (op === 'restore') restore(it.id);
      else {
        const n = getNode(it.id);
        if (!n || n.id === ROOT) throw new HttpError(404, 'not found');
        if (op === 'delete') trash(n.id);
        else if (op === 'rename') move(n.id, n.parentId ?? ROOT, it.name, false);
        else if (op === 'move') nodes.push(publicNode(move(n.id, to!.id, n.name, !!b.overwrite)));
        else nodes.push(publicNode(copy(n, to!.id, n.name)));
      }
      ok++;
    } catch (e) {
      failed.push({ id: it.id, error: (e as Error).message });
    }
  }
  return json(200, { ok, failed, ...(to ? { nodes } : {}) });
});

// 设置 / 取消到期时间 (#22), 同 /fs/expire
on('POST', '/fs/expire', 'write', async (c) => {
  const b = await c.body();
  const n = locate(b.id, b.path);
  if (n.id === ROOT) throw new HttpError(400, 'cannot expire root');
  n.expiresAt = ttlAt(b.expiresIn);
  return json(200, { node: publicNode(n) });
});

on('GET', '/fs/trash', 'write', () => json(200, { items: trashList() }));

on('POST', '/fs/restore', 'write', async (c) => {
  restore(String((await c.body()).id ?? ''));
  return json(200, { ok: true });
});

on('POST', '/fs/purge', 'write', async (c) => {
  const id = String((await c.body()).id ?? '');
  if (!trashList().some((n) => n.id === id)) throw new HttpError(404, 'not in trash');
  return json(200, await purge([id]));
});

on('POST', '/fs/trash/empty', 'write', async () => json(200, await purge(null)));

on('GET', '/fs/search', 'read', ({ url }) => {
  const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
  const type = url.searchParams.get('type') ?? '';
  if (type && !(CATEGORIES as readonly string[]).includes(type)) throw new HttpError(400, 'bad type');
  if (!q && !type) throw new HttpError(400, 'q or type required');
  const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 200);
  // dir: 只搜这个目录的子树 (#22)
  const top = url.searchParams.get('dir') ? locate(null, url.searchParams.get('dir')) : getNode(ROOT)!;
  const items = Object.values(state().nodes)
    .filter((n) => n.id !== top.id && getNode(n.id) && (!q || n.name.toLowerCase().includes(q)) && (!type || categoryOf(n.kind, n.mime, n.name) === type))
    .filter((n) => { for (let p = getNode(n.parentId ?? ''); p; p = getNode(p.parentId ?? '')) if (p.id === top.id) return true; return false; })
    .slice(0, limit)
    .map((n) => ({ ...publicNode(n), path: pathOf(n) }));
  return json(200, { items });
});

// 单个签直链, 同 /fs/link (#22 改批量时误删, 预览视频 / 文本都要用)
on('POST', '/fs/link', 'read', async (c) => {
  const b = await c.body();
  const n = locate(b.id, b.path);
  if (n.kind !== 'file') throw new HttpError(400, 'not a file');
  return json(200, { url: fileLink(n, Number(b.expiresIn) || 0) });
});

on('POST', '/fs/links', 'read', async (c) => {
  const b = await c.body();
  const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(String))];
  if (ids.length > 200) throw new HttpError(413, 'too many ids (max 200)');
  const items = [];
  const missing: string[] = [];
  for (const id of ids) {
    const n = getNode(id);
    if (!n || n.kind !== 'file') { missing.push(id); continue; }
    items.push({ id, name: n.name, mime: n.mime, url: fileLink(n, Number(b.expiresIn) || 0) });
  }
  return json(200, { items, missing });
});

on('(GET|HEAD)', '/files/([^/]+)/content', 'read', (c, m) => {
  const n = getNode(decodeURIComponent(m[1]));
  if (!n) throw new HttpError(404, 'not found');
  const v = variantOf(c.url.searchParams.get('v'));
  if (v) return serveVariant(n, v, c.req, c.url.searchParams.get('download') === '1');
  return serveNode(n, c.req, c.url.searchParams.get('download') === '1');
});

// 挂缩略图 / 预览图 (#42), 同 POST /files/:id/derived: image/webp 或 image/jpeg, ≤ 2 MiB, 替换时旧的减引用
on('POST', '/files/([^/]+)/derived', 'write', async ({ req, url }, m) => {
  const v = variantOf(url.searchParams.get('v'));
  if (!v) throw new HttpError(400, 'v must be thumb or preview');
  const n = getNode(decodeURIComponent(m[1]));
  if (!n) throw new HttpError(404, 'not found');
  if (n.kind !== 'file') throw new HttpError(400, 'not a file');
  const mime = (req.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
  if (mime !== 'image/webp' && mime !== 'image/jpeg') throw new HttpError(415, 'derived image must be image/webp or image/jpeg');
  const data = await req.blob();
  if (data.size > 2 * 1024 * 1024) throw new HttpError(413, 'derived image is limited to 2097152 bytes');
  if (!data.size) throw new HttpError(400, 'empty body');
  attachBlob(n, v, await storeBlob(data, mime));
  await save();
  return json(200, { node: publicNode(n) });
});

// ---------------- 上传 ----------------

/** 落一个文件节点: 内容按 sha256 去重 */
/** TTL (#22): 秒 → 到期时间 */
function ttlAt(v: unknown): number | null {
  if (v === undefined || v === null || v === '' || Number(v) === 0) return null;
  const sec = Number(v);
  if (!Number.isFinite(sec) || sec < 60 || sec > 10 * 365 * 86400) throw new HttpError(400, 'expiresIn must be 60..315360000 seconds');
  return now() + sec * 1000;
}

async function putFile(parentId: string, name: string, data: Blob, mime: string | null, overwrite: boolean, expiresAt: number | null = null) {
  claimName(parentId, name, overwrite);
  const id = await sha256Hex(data);
  if (!state().blobs[id]) {
    await putData(id, data);
    state().blobs[id] = { id, size: data.size, refs: 0 };
  }
  return insert({ parentId, name, kind: 'file', size: data.size, mime, blobId: id, expiresAt });
}

on('POST', '/uploads', 'write', async (c) => {
  const b = await c.body();
  const name = String(b.name ?? '');
  const size = Number(b.size) || 0;
  const parent = str(b.parentId) ? locate(b.parentId) : b.mkdirs === false ? locate(null, b.path) : mkdirp(str(b.path) ?? '/');
  const mime = str(b.mime) ?? null;
  const expiresAt = ttlAt(b.expiresIn);
  claimName(parent.id, name, !!b.overwrite);
  // 秒传: 已有相同 sha256 的数据块就直接建节点
  const hit = str(b.sha256) ? state().blobs[String(b.sha256).toLowerCase()] : undefined;
  if (size === 0 || (hit && hit.size === size)) {
    const node = size === 0 ? await putFile(parent.id, name, new Blob([]), mime, !!b.overwrite, expiresAt)
      : insert({ parentId: parent.id, name, kind: 'file', size, mime, blobId: hit!.id, expiresAt });
    return json(200, { done: true, node: publicNode(node), url: fileLink(node) });
  }
  const ticket = `t_${newId(24)}`;
  const chunkCount = Math.max(1, Math.ceil(size / CHUNK));
  state().tickets[ticket] = { ticket, parentId: parent.id, name, size, mime, overwrite: !!b.overwrite, chunkSize: CHUNK, chunkCount, expiresAt };
  return json(200, { done: false, ticket, chunkSize: CHUNK, chunkCount });
});

on('PUT', '/uploads/chunk', 'write', async ({ req, url }) => {
  const t = state().tickets[url.searchParams.get('ticket') ?? ''];
  if (!t) throw new HttpError(403, 'bad ticket');
  const i = Number(url.searchParams.get('i'));
  if (!Number.isInteger(i) || i < 0 || i >= t.chunkCount) throw new HttpError(400, 'bad chunk index');
  const data = await req.blob();
  const want = Math.min(t.chunkSize, t.size - i * t.chunkSize);
  if (data.size !== want) throw new HttpError(400, `chunk ${i} size ${data.size}, expected ${want}`);
  await sleep(Math.min(2500, data.size / (12 * 1024))); // 约 12 MB/s 的上行
  await putData(`chunk:${t.ticket}:${i}`, data);
  return json(200, { receipt: `${t.ticket}.${i}.${data.size}` });
});

// 分批提交: 演示站里聚合回执就是 "f.<组号>.<片号,片号...>"
on('POST', '/uploads/fold', 'write', async (c) => {
  const b = await c.body();
  const t = state().tickets[String(b.ticket ?? '')];
  if (!t) throw new HttpError(403, 'bad ticket');
  const idx = (Array.isArray(b.receipts) ? b.receipts : []).map((r) => Number(String(r).split('.')[1]));
  const groups = new Set(idx.map((i) => Math.floor(i / 256)));
  if (groups.size !== 1) throw new HttpError(400, 'receipts span more than one group');
  const g = [...groups][0];
  const size = Math.min(256, t.chunkCount - g * 256);
  if (new Set(idx).size !== size) throw new HttpError(400, 'missing chunks in group');
  return json(200, { fold: `f.${g}.${idx.join(',')}` });
});

on('POST', '/uploads/commit', 'write', async (c) => {
  const b = await c.body();
  const t = state().tickets[String(b.ticket ?? '')];
  if (!t) throw new HttpError(403, 'bad ticket');
  const folded = (Array.isArray(b.folds) ? b.folds : []).flatMap((f) => String(f).split('.')[2]?.split(',').map(Number) ?? []);
  const got = new Set([...folded, ...(Array.isArray(b.receipts) ? b.receipts : []).map((r) => Number(String(r).split('.')[1]))]);
  const missing = Array.from({ length: t.chunkCount }, (_, i) => i).filter((i) => !got.has(i));
  if (missing.length) throw new HttpError(400, `missing chunks: ${missing.join(',')}`);
  const parts: Blob[] = [];
  for (let i = 0; i < t.chunkCount; i++) {
    const p = await getData(`chunk:${t.ticket}:${i}`);
    if (!p) throw new HttpError(400, `missing chunks: ${i}`);
    parts.push(p);
  }
  const node = await putFile(t.parentId, t.name, new Blob(parts, { type: t.mime ?? '' }), t.mime, t.overwrite, t.expiresAt ?? null);
  for (let i = 0; i < t.chunkCount; i++) await delData(`chunk:${t.ticket}:${i}`);
  delete state().tickets[t.ticket];
  return json(200, { node: publicNode(node), url: fileLink(node) });
});

// URL 远程上传 (#22), 同 /fs/fetch。演示版在浏览器里直接 fetch (远程要允许 CORS), 一次拉完, 不分段
on('POST', '/fs/fetch', 'write', async (c) => {
  const b = await c.body();
  let u: URL;
  try { u = new URL(String(b.url ?? '')); } catch { throw new HttpError(400, 'bad url'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new HttpError(400, 'only http(s) urls');
  const expiresAt = ttlAt(b.expiresIn);
  const parent = str(b.parentId) ? locate(b.parentId) : mkdirp(str(b.path) ?? '/');
  const r = await fetch(u).catch(() => null);
  if (!r) throw new HttpError(502, 'remote unreachable (demo: needs CORS)');
  if (!r.ok) throw new HttpError(502, `remote responded ${r.status}`);
  const data = await r.blob();
  if (data.size > 100 * 1024 * 1024) throw new HttpError(413, 'demo url upload limited to 100 MB');
  let name = str(b.name)?.trim() ?? '';
  if (!name) { try { name = decodeURIComponent(u.pathname.split('/').pop() ?? ''); } catch { name = ''; } }
  name = name.replace(/[\\/]/g, '_') || 'download';
  const node = await putFile(parent.id, name, data, r.headers.get('Content-Type'), !!b.overwrite, expiresAt);
  return json(200, { done: true, node: publicNode(node), url: fileLink(node) });
});
on('POST', '/uploads/fetch', 'write', () => { throw new HttpError(400, 'demo url upload is single-shot'); });

// 收藏 (#22), 同 /fs/stars 与 /fs/star
on('GET', '/fs/stars', 'read', () => {
  const st = state().stars ?? {};
  const items = Object.entries(st).sort((a, b) => b[1] - a[1]).flatMap(([id, at]) => {
    const n = getNode(id);
    return n ? [{ ...publicNode(n), path: pathOf(n), starredAt: at }] : [];
  });
  return json(200, { items });
});
on('POST', '/fs/star', 'read', async (c) => {
  const b = await c.body();
  const n = locate(b.id, b.path);
  const st = (state().stars ??= {});
  if (b.on === false) delete st[n.id]; else st[n.id] ??= now();
  return json(200, { ok: true, starred: b.on !== false });
});

// 一次性上传: multipart 字段 file (可多个), 或原始 body + ?name=
on('POST', '/upload', 'write', async ({ req, url }) => {
  const parent = mkdirp(url.searchParams.get('path') ?? '/');
  const overwrite = url.searchParams.get('overwrite') === '1';
  const expiresAt = ttlAt(url.searchParams.get('expiresIn'));
  const rename = (n: string) => (url.searchParams.get('rename') === '1'
    ? `${new Date().toISOString().slice(0, 10)}-${newId(8)}${n.lastIndexOf('.') > 0 ? n.slice(n.lastIndexOf('.')) : ''}` : n);
  const files: { name: string; data: Blob; mime: string | null }[] = [];
  if ((req.headers.get('Content-Type') ?? '').startsWith('multipart/form-data')) {
    const entries = [...(await req.formData()).entries()];
    for (const [, v] of entries) if (typeof v !== 'string') files.push({ name: rename(v.name), data: v, mime: v.type || null });
    // 和服务端一致 (#25): 整个表单 ≤ 1 MiB, 更大的 413
    const total = Number(req.headers.get('Content-Length')) || files.reduce((n, f) => n + f.data.size, 0);
    if (total > 1024 * 1024) {
      throw new HttpError(413, 'multipart/form-data is limited to 1048576 bytes; send larger files as a raw body (POST /api/v1/upload?name=..., curl --data-binary @file) or use chunked upload (/api/v1/uploads)');
    }
  } else {
    const name = url.searchParams.get('name');
    if (!name) throw new HttpError(400, 'raw upload needs ?name= and Content-Length');
    files.push({ name: rename(name), data: await req.blob(), mime: req.headers.get('Content-Type') });
  }
  if (!files.length) throw new HttpError(400, 'no file');
  const results = [];
  for (const f of files) {
    const node = await putFile(parent.id, f.name, f.data, f.mime, overwrite, expiresAt);
    results.push({ node: publicNode(node), url: fileLink(node) });
  }
  return json(200, { success: true, url: results[0].url, data: results[0], files: results });
});

// ---------------- 分享 ----------------

on('POST', '/shares', 'read', async (c) => {
  const b = await c.body();
  const n = locate(b.id, b.path);
  const id = newId(10);
  state().shares.unshift({ id, nodeId: n.id, password: str(b.password) ?? null, expiresAt: Number(b.expiresIn) ? now() + Number(b.expiresIn) * 1000 : null, createdAt: now(), remark: str(b.remark)?.trim().slice(0, 200) ?? null, maxDownloads: maxDl(b.maxDownloads), downloads: 0 });
  return json(200, { id, url: shareLink(id) });
});

on('GET', '/shares', 'read', () => json(200, {
  items: state().shares.flatMap((s) => {
    const n = state().nodes[s.nodeId];
    return n ? [shareRow(s, n.name)] : [];
  }),
}));

function maxDl(v: unknown): number | null {
  if (v === undefined || v === null || v === '' || Number(v) === 0) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 1_000_000) throw new HttpError(400, 'maxDownloads must be 1..1000000');
  return n;
}
const shareRow = (s: DShare, name: string) => ({
  id: s.id, node_id: s.nodeId, name, expires_at: s.expiresAt, created_at: s.createdAt, has_password: s.password ? 1 : 0, disabled: s.disabled ? 1 : 0, remark: s.remark ?? null,
  max_downloads: s.maxDownloads ?? null, downloads: s.downloads ?? 0,
});

// 编辑分享 (#22), 同 PATCH /shares/:id: 只改传了的字段
on('PATCH', '/shares/([^/]+)', 'write', async (c, m) => {
  const s = state().shares.find((x) => x.id === m[1]);
  if (!s) throw new HttpError(404, 'share not found');
  const b = await c.body();
  if ('password' in b) s.password = str(b.password) ?? null;
  if ('expiresIn' in b) s.expiresAt = Number(b.expiresIn) > 0 ? now() + Number(b.expiresIn) * 1000 : null;
  if ('disabled' in b) s.disabled = !!b.disabled;
  if ('remark' in b) s.remark = str(b.remark)?.trim().slice(0, 200) ?? null;
  if ('maxDownloads' in b) s.maxDownloads = maxDl(b.maxDownloads);
  if (b.resetDownloads) s.downloads = 0;
  return json(200, { share: shareRow(s, state().nodes[s.nodeId]?.name ?? '') });
});

on('DELETE', '/shares/([^/]+)', 'write', (_c, m) => {
  state().shares = state().shares.filter((s) => s.id !== m[1]);
  return json(200, { ok: true });
});

// ---------------- MCP (#22) ----------------

// 和 Worker 共用同一份 JSON-RPC 分发与工具表; 每个工具在本地再走一遍上面的模拟路由
on('POST', '/mcp', 'read', async ({ req }) => {
  const msg = await req.json().catch(() => undefined);
  if (msg === undefined) return json(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
  const auth = req.headers.get('Authorization') ?? '';
  const out = await handleMcp(msg, async (method, path, body, raw) => {
    const headers: Record<string, string> = { Authorization: auth };
    if (raw) headers['Content-Type'] = raw.mime;
    else if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await handle(new Request(`${location.origin}${BASE}api/v1${path}`, {
      method, headers, body: raw ? new Blob([raw.data as BlobPart]) : body !== undefined ? JSON.stringify(body) : undefined,
    }));
    const text = await res.text();
    try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
  });
  return out === null ? new Response(null, { status: 202 }) : json(200, out);
});

// ---------------- 管理 ----------------

on('GET', '/admin/stats', 'admin', () => {
  const s = state();
  const alive = Object.values(s.nodes).filter((n) => n.deletedAt === null && n.id !== ROOT);
  const blobs = Object.values(s.blobs);
  return json(200, {
    nodes: (['dir', 'file'] as const).map((kind) => ({ kind, n: alive.filter((n) => n.kind === kind).length })),
    blobs: { n: blobs.length, bytes: blobs.reduce((a, b) => a + b.size, 0) },
    snapshotAt: now(),
    bots: s.bots,
    channels: s.channels,
  });
});

// 演示层的 /me: 返回当前令牌的权限 (scope 写 read, 只要令牌有效)
on('GET', '/me', 'read', ({ scopes }) => json(200, { scopes, rootId: ROOT }));

// 演示数据没有真实分片清单: 按 blob id 哈希把分片分给 Bot 和频道, 只为让拓扑图有东西可看
on('GET', '/admin/topology', 'admin', (c) => {
  const s = state();
  const h = (x: string) => [...x].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 0);
  const bots = s.bots.filter((b) => b.status === 'active');
  const usage = new Map<string, { c: string; b: string; n: number; bytes: number }>();
  for (const blob of Object.values(s.blobs)) {
    if (!bots.length || !s.channels.length) break;
    const ch = s.channels[h(blob.id) % s.channels.length].id;
    const n = Math.max(1, Math.ceil(blob.size / (19 * 1024 * 1024)));
    for (let i = 0; i < n; i++) {
      const b = bots[h(blob.id + i) % bots.length].id;
      const u = usage.get(`${b}|${ch}`) ?? { c: ch, b, n: 0, bytes: 0 };
      u.n++;
      u.bytes += i < n - 1 ? 19 * 1024 * 1024 : blob.size - (n - 1) * 19 * 1024 * 1024;
      usage.set(`${b}|${ch}`, u);
    }
  }
  const perms: Record<string, string> = {};
  if (c.url.searchParams.get('check') === '1') for (const b of bots) for (const ch of s.channels) if (ch.status !== 'dead') perms[`${b.id}|${ch.id}`] = 'ok';
  // 和服务端一致 (#23): 只在 usage=1 / fresh=1 时给分片统计
  const want = c.url.searchParams.get('usage') === '1' || c.url.searchParams.get('fresh') === '1';
  return json(200, { at: want ? now() : null, bots: s.bots, channels: s.channels, usage: want ? [...usage.values()] : null, perms });
});

const adminCheck = () => Object.fromEntries(state().channels.filter((c) => c.status === 'active').map((c) => [c.id, 'ok']));

on('POST', '/admin/bots', 'admin', async (c) => {
  const token = String((await c.body()).token ?? '');
  if (!/^\d{5,}:[\w-]{10,}$/.test(token)) throw new HttpError(400, 'telegram: Unauthorized (演示模式只校验格式, 形如 123456789:ABCdef...)');
  const id = token.split(':')[0];
  const username = `demo_${id.slice(-4)}_bot`;
  state().bots = [...state().bots.filter((b) => b.id !== id), { id, username, status: 'active', last_error: null }];
  return json(200, { id, username, channels: adminCheck() });
});

on('DELETE', '/admin/bots/([^/]+)', 'admin', ({ url }, m) => {
  const s = state();
  if (url.searchParams.get('force') === '1') s.bots = s.bots.filter((b) => b.id !== m[1]);
  else s.bots.forEach((b) => { if (b.id === m[1]) b.status = 'dead'; });
  return json(200, { ok: true });
});

on('POST', '/admin/channels', 'admin', async (c) => {
  const id = String((await c.body()).id ?? '');
  if (!/^-100\d+$/.test(id)) throw new HttpError(400, 'channel id must look like -100xxxxxxxxxx');
  const s = state();
  if (!s.bots.length) throw new HttpError(400, 'add a bot first');
  const title = `演示频道 ${id.slice(-4)}`;
  s.channels = [...s.channels.filter((x) => x.id !== id), { id, title, status: 'active' }];
  return json(200, { id, title, bots: Object.fromEntries(s.bots.filter((b) => b.status === 'active').map((b) => [b.username ?? b.id, 'ok'])) });
});

on('PATCH', '/admin/channels/([^/]+)', 'admin', async (c, m) => {
  const status = String((await c.body()).status ?? '');
  state().channels.forEach((x) => { if (x.id === decodeURIComponent(m[1])) x.status = status; });
  return json(200, { ok: true });
});

on('POST', '/admin/tokens', 'admin', async (c) => {
  const b = await c.body();
  const scopes = (Array.isArray(b.scopes) ? b.scopes : ['read']).filter((s) => ['read', 'write', 'admin', 'stats'].includes(String(s))).map(String);
  const root = str(b.rootPath) ? mkdirp(String(b.rootPath)) : getNode(ROOT)!;
  const token = `hxd_${newId(32)}`;
  const id = newId();
  state().tokens.unshift({ id, name: String(b.name ?? ''), scopes: scopes.join(','), root_id: root.id, expires_at: Number(b.expiresIn) ? now() + Number(b.expiresIn) * 1000 : null, created_at: now(), token });
  return json(200, { id, token, scopes, root: str(b.rootPath) ?? '/', revealable: true });
});

on('GET', '/admin/tokens', 'admin', () => json(200, {
  items: state().tokens.map(({ token: _t, legacy, ...r }) => ({ ...r, root_path: getNode(r.root_id) ? pathOf(getNode(r.root_id)!) : '/', reveal: legacy ? 'legacy' : 'ok', reveal_count: r.reveal_count ?? 0, revealed_at: r.revealed_at ?? null })),
  revealEnabled: true,
}));

on('POST', '/admin/tokens/([^/]+)/reveal', 'admin', (_c, m) => {
  const t = state().tokens.find((x) => x.id === m[1]);
  if (!t) throw new HttpError(404, 'not found');
  if (t.legacy) throw new HttpError(410, 'legacy token: created before reveal was enabled, recreate it to copy again');
  t.reveal_count = (t.reveal_count ?? 0) + 1;
  t.revealed_at = now();
  return json(200, { id: t.id, token: t.token });
});

on('DELETE', '/admin/tokens/([^/]+)', 'admin', (_c, m) => {
  state().tokens = state().tokens.filter((t) => t.id !== m[1]);
  return json(200, { ok: true });
});

on('POST', '/admin/maintenance', 'admin', async () => json(200, await maintenance()));

// ---------------- 入口 ----------------

/** 任意非空令牌都能进; 后台签发的令牌按它自己的权限 */
function scopesOf(req: Request, _url: URL): Scope[] {
  const tok = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '') || '';
  if (!tok) throw new HttpError(401, 'unauthorized');
  const t = state().tokens.find((x) => x.token === tok);
  if (t?.expires_at && t.expires_at < now()) throw new HttpError(401, 'unauthorized');
  return t ? (t.scopes.split(',') as Scope[]) : ['read', 'write', 'admin'];
}

const has = (scopes: Scope[], need: Scope) => scopes.includes('admin') || scopes.includes(need) || (need === 'read' && scopes.includes('write'));

/** 判断地址是否归演示层处理: 同源且路径 (去掉站点子路径后) 以 /api/v1/, /f/, /s/ 开头 */
export function route(href: string): { kind: string; rest: string } | null {
  const url = new URL(href, location.href);
  if (url.origin !== location.origin) return null;
  const p = url.pathname.startsWith(BASE) ? '/' + url.pathname.slice(BASE.length) : url.pathname;
  const kind = /^\/(api\/v1|f|s)\//.exec(p)?.[1];
  return kind ? { kind, rest: p.slice(kind.length + 2) } : null;
}

/** 处理一个已确认归演示层的请求 */
export async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const { kind, rest } = route(req.url)!;
  try {
    await jitter();
    if (kind === 'f') return await servePublicFile(rest, url, req);
    if (kind === 's') return await serveShare(rest, url, req);
    const sub = '/' + rest;
    for (const [method, re, scope, h] of routes) {
      const m = sub.match(re);
      if (!m || !new RegExp(`^${method}$`).test(req.method)) continue;
      const scopes = scopesOf(req, url);
      if (!has(scopes, scope)) throw new HttpError(403, `scope ${scope} required`);
      const res = await h({ req, url, scopes, body: () => req.json().catch(() => ({})) }, m);
      if (req.method !== 'GET' && req.method !== 'HEAD') await save();
      return res;
    }
    throw new HttpError(404, 'not found');
  } catch (e) {
    if (e instanceof HttpError) return json(e.status, { error: e.message }, e.headers);
    return json(500, { error: (e as Error).message || 'internal error' });
  }
}
