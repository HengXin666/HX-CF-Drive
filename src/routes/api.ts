/** REST API v1。所有接口需要 Authorization: Bearer <token> */
import { Hono, type Context } from 'hono';
import type { AppEnv, Env } from '../env';
import { chunkSizeOf, num, publicOrigin } from '../env';
import { activeChannels, allBots, type BotRow, decodeBots, invalidateBotCache, invalidateChannelCache, sealToken, tgCall } from '../drivers/tg';
import { forgetToken, requireScope } from '../lib/auth';
import { signLink } from '../lib/sign';
import {
  assertAccess, getNode, getNodeAccessCached, getNodeWithAncestors, listChildren, listChildrenPage, mkdirp, moveNode, type NodeRow, pathFor, pathsOf, publicNode, resolvePath, trashNode,
  pathsOfIds, subtree, forgetNode,
} from '../lib/tree';
import { HttpError, newId, now, sha256Hex } from '../lib/util';
import { canReveal, openApiToken, sealApiToken } from '../lib/tokenSeal';
import { runMaintenance } from '../services/maintenance';
import { checkUrl, fetchMore, fetchStart } from '../services/fetchurl';
import { EXPORT_PAGE, exportPage, IMPORT_BATCH, importRows, TABLES } from '../services/backup';
import { cachedStats, invalidateStats, liveUsage, putStats, STAT_KEYS, usageFromCounters } from '../services/stats';
import { ensureParts, IMMUTABLE, loadBlob, serveNode } from '../services/serve';
import { commitUpload, foldReceipts, initUpload, openTicket, openTicketBare, putChunk, uploadStream } from '../services/upload';
import { FORM_PASS_MIN, MULTIPART_TOO_LARGE, openMultipart, uploadFormPass } from '../services/multipart';
import { type BatchReq, runBatch } from '../services/batch';
import { DERIVED_CACHE, putDerived, serveVariant, variantOf } from '../services/derived';
import { type Category, CATEGORIES, categorySql } from '../lib/category';
import { trash } from './trash';

export const api = new Hono<AppEnv>();

type C = Context<AppEnv>;

/** 通过 id 或 path 定位节点, 并检查令牌范围 */
async function locate(c: C, id?: string | null, path?: string | null): Promise<NodeRow> {
  const p = c.get('principal');
  if (!id) {
    // 从令牌根解析的路径天然在根之下, 不用再查祖先
    const node = await resolvePath(c.env, p.rootId, path ?? '/');
    if (!node) throw new HttpError(404, 'not found');
    return node;
  }
  // getNode 本来就读出了整条祖先链, 权限直接查这个集合 (以前再发一次 isWithin)
  const a = await getNodeWithAncestors(c.env, id);
  if (!a) throw new HttpError(404, 'not found');
  await assertAccess(c.env, p, a.node.id, a.ancestors);
  return a.node;
}

/**
 * 签名直链。有过期时间的链接带上内容版本 v (不参与签名): 内容没变时 /f 按剩余有效期给浏览器缓存, 覆盖上传后 v 对不上就不缓存。
 * 永久直链不带 v, 保持地址稳定 (用户会拿去贴到别处)。
 */
export async function fileLink(env: Env, origin: string, node: NodeRow, expiresInSec = 0, tid = 'admin'): Promise<string> {
  const exp = expiresInSec > 0 ? Math.floor(Date.now() / 1000) + expiresInSec : 0;
  const v = exp && node.blob_id ? `&v=${encodeURIComponent(node.blob_id)}` : '';
  return `${origin}/f/${node.id}/${encodeURIComponent(node.name)}?${await signLink(env.SIGNING_KEY, node.id, exp, tid)}${v}`;
}

/** 当前令牌签的直链 */
const linkFor = (c: C, node: NodeRow, expiresInSec = 0) => fileLink(c.env, publicOrigin(c.env, c.req.url), node, expiresInSec, c.get('principal').id);

// ---------------- 目录 ----------------

/**
 * 列目录。不带 limit: 全部子项, 目录在前按名字排序 (原行为)。
 * 带 limit (1~1000): 分页, 按名字字节序, ?after=<上一页的 next> 取下一页, 每页只读 limit + 1 行。
 */
api.get('/fs/list', requireScope('read'), async (c) => {
  const node = await locate(c, c.req.query('id'), c.req.query('path'));
  if (node.kind !== 'dir') return c.json({ node: publicNode(node), children: [] });
  const limit = c.req.query('limit');
  if (limit !== undefined) {
    const n = Math.min(Math.max(Math.floor(Number(limit)) || 0, 1), 1000);
    const page = await listChildrenPage(c.env, node.id, n, c.req.query('after') ?? '');
    return c.json({ node: publicNode(node), path: await pathFor(c.env, node), children: page.items.map(publicNode), next: page.next });
  }
  const children = await listChildren(c.env, node.id);
  return c.json({ node: publicNode(node), path: await pathFor(c.env, node), children: children.map(publicNode) });
});

api.get('/fs/stat', requireScope('read'), async (c) => {
  const node = await locate(c, c.req.query('id'), c.req.query('path'));
  return c.json({ node: publicNode(node), path: await pathFor(c.env, node) });
});

api.post('/fs/mkdir', requireScope('write'), async (c) => {
  const { path } = await c.req.json<{ path: string }>();
  const p = c.get('principal');
  const node = await mkdirp(c.env, p.rootId, path);
  return c.json({ node: publicNode(node) });
});

api.post('/fs/move', requireScope('write'), async (c) => {
  const b = await c.req.json<{ id?: string; path?: string; toParentId?: string; toPath?: string; name?: string; overwrite?: boolean }>();
  const node = await locate(c, b.id, b.path);
  const target = b.toParentId || b.toPath ? await locate(c, b.toParentId, b.toPath): await getNode(c.env, node.parent_id!);
  if (!target) throw new HttpError(404, 'target not found');
  await moveNode(c.env, node.id, target.id, b.name ?? node.name, !!b.overwrite);
  return c.json({ node: publicNode((await getNode(c.env, node.id))!) });
});

api.post('/fs/copy', requireScope('write'), async (c) => {
  const b = await c.req.json<{ id?: string; path?: string; toParentId?: string; toPath?: string; name?: string }>();
  const src = await locate(c, b.id, b.path);
  const dst = await locate(c, b.toParentId, b.toPath);
  const node = await copyTree(c.env, src, dst.id, b.name ?? src.name);
  return c.json({ node: publicNode(node) });
});

/** 复制只复制元数据并增加 blob 引用, 不复制实际数据。最多 COPY_MAX 个节点 */
export const COPY_MAX = 2000;
/** 每条 INSERT 带多少行 (整批作为一个 JSON 参数, 不受 D1 每条 100 个绑定参数的限制) */
const COPY_ROWS_PER_STMT = 200;

/**
 * 一次读出整棵子树, 在内存里生成新 id 与父子映射, 再用一个 batch (事务) 写完 (#23):
 * - 节点每 200 行一条 INSERT ... SELECT FROM json_each(?)
 * - 引用计数按 blob 聚合成一条 UPDATE
 * 复制 2000 个节点约 12 次查询 (原来每个节点 1 次 batch + 每个目录 1 次 list, 串行, 会超出单次调用的查询数上限)。
 * batch 是事务, 中途失败整体回滚, 不会留下半棵树。
 */
export async function copyTree(env: Env, src: NodeRow, parentId: string, name: string): Promise<NodeRow> {
  const plan = await copyPlan(env, src, parentId, name, COPY_MAX);
  try {
    await env.DB.batch(plan.stmts);
  } catch (e) {
    // 只有顶层可能重名 (子项都挂在新 id 下)
    if (/UNIQUE/i.test(String(e))) throw new HttpError(409, 'target exists');
    throw e;
  }
  return plan.node;
}

/** 复制的写入语句 (不执行), 批量复制 (#22) 把多棵子树的语句放进同一个 batch。max 为这次还能复制的节点数 */
export async function copyPlan(env: Env, src: NodeRow, parentId: string, name: string, max: number): Promise<{ stmts: D1PreparedStatement[]; node: NodeRow; count: number }> {
  const rows = src.kind === 'dir' ? await subtree(env, src.id, max + 1) : [src];
  if (rows.length > max) throw new HttpError(413, `copy too large (max ${COPY_MAX} nodes)`);
  const t = now();
  const ids = new Map<string, string>();
  for (const n of rows) ids.set(n.id, newId());
  const refs = new Map<string, number>();
  const values = rows.map((n) => {
    // 派生件 (#42) 跟着复制, 引用一起加
    for (const b of [n.blob_id, n.thumb_blob, n.preview_blob]) if (b) refs.set(b, (refs.get(b) ?? 0) + 1);
    const top = n.id === src.id;
    return [ids.get(n.id), top ? parentId : ids.get(n.parent_id!), top ? name : n.name, n.kind, n.size, n.mime, n.blob_id, n.thumb_blob ?? null, n.preview_blob ?? null, n.mtime ?? null];
  });
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < values.length; i += COPY_ROWS_PER_STMT) {
    stmts.push(env.DB.prepare(
      `INSERT INTO nodes (id, parent_id, name, kind, size, mime, blob_id, thumb_blob, preview_blob, mtime, created_at, updated_at)
       SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'),
              json_extract(value, '$[4]'), json_extract(value, '$[5]'), json_extract(value, '$[6]'), json_extract(value, '$[7]'), json_extract(value, '$[8]'),
              json_extract(value, '$[9]'), ?2, ?2
       FROM json_each(?1)`,
    ).bind(JSON.stringify(values.slice(i, i + COPY_ROWS_PER_STMT)), t));
  }
  if (refs.size) {
    stmts.push(env.DB.prepare(
      `UPDATE blobs SET ref_count = ref_count + j.n
       FROM (SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS n FROM json_each(?1)) AS j
       WHERE blobs.id = j.id`,
    ).bind(JSON.stringify([...refs])));
  }
  return { stmts, count: rows.length, node: { ...src, id: ids.get(src.id)!, parent_id: parentId, name, created_at: t, updated_at: t, deleted_at: null } };
}

/**
 * 批量操作 (#22): { op: move|copy|delete|restore|rename, ids | items, toParentId | toPath, overwrite }
 * 固定 3~4 条查询 + 1 次 batch (事务), 和项数无关; 校验不过的项进 failed, 其余照常执行。见 services/batch.ts
 */
api.post('/fs/batch', requireScope('write'), async (c) => {
  const b = await c.req.json<BatchReq & { toPath?: string }>();
  if (!['move', 'copy', 'delete', 'restore', 'rename'].includes(b.op)) throw new HttpError(400, 'bad op');
  if ((b.op === 'move' || b.op === 'copy') && !b.toParentId) b.toParentId = (await locate(c, null, b.toPath ?? '/')).id;
  const r = await runBatch(c.env, c.get('principal'), b);
  return c.json({ ok: r.ok, failed: r.failed, ...(r.nodes ? { nodes: r.nodes.map(publicNode) } : {}) });
});

api.post('/fs/delete', requireScope('write'), async (c) => {
  const b = await c.req.json<{ id?: string; path?: string }>();
  const node = await locate(c, b.id, b.path);
  const n = await trashNode(c.env, node.id);
  return c.json({ trashed: n });
});

// 回收站: 列表, 恢复, 彻底删除, 清空
api.route('/fs', trash);

/** 模糊搜索会扫全表 (读行数 ≈ 文件总数), 按令牌限频。计数在 isolate 内存里, 不耗额度 */
const searchHits = new Map<string, number[]>();
function searchAllowed(who: string, perMin: number): boolean {
  const t = now();
  const list = (searchHits.get(who) ?? []).filter((x) => t - x < 60_000);
  if (list.length >= perMin) return false;
  list.push(t);
  searchHits.set(who, list);
  return true;
}

/**
 * 搜索 (#22 起): q 文件名模糊匹配, type 按类型 (image / video / audio / doc / archive / other), 至少给一个。
 * dir / dirId: 只在这个目录的子树里搜 (读行 ≈ 子树大小, 比全表 LIKE 便宜); 受限令牌不给时就是它的根目录。
 */
api.get('/fs/search', requireScope('read'), async (c) => {
  if (!searchAllowed(c.get('principal').id, num(c.env.SEARCH_PER_MIN, 6))) throw new HttpError(429, 'search rate limited', { 'Retry-After': '10' });
  const q = (c.req.query('q') ?? '').trim();
  const type = c.req.query('type') ?? '';
  if (type && !(CATEGORIES as readonly string[]).includes(type)) throw new HttpError(400, 'bad type');
  if (q.length < 1 && !type) throw new HttpError(400, 'q or type required');
  const limit = Math.min(num(c.req.query('limit'), 50), 200);
  const where: string[] = ['n.deleted_at IS NULL'];
  const args: unknown[] = [];
  if (q) { where.push("n.name LIKE ? ESCAPE '\\'"); args.push(`%${q.replace(/[%_\\]/g, (m) => '\\' + m)}%`); }
  if (type) { const [w, a] = categorySql(type as Category); where.push(w); args.push(...a); }
  const dirQ = c.req.query('dirId') || c.req.query('dir');
  const dir = dirQ ? await locate(c, c.req.query('dirId'), c.req.query('dir')) : null;
  if (dir && dir.kind !== 'dir') throw new HttpError(400, 'not a dir');
  const rootId = dir?.id ?? c.get('principal').rootId;
  // 受限令牌或限定目录时只扫子树: 先全表 LIMIT 再过滤会被别人的文件挤掉, 一条结果都拿不到
  const r = rootId === 'root'
    ? await c.env.DB.prepare(`SELECT n.* FROM nodes n WHERE ${where.join(' AND ')} LIMIT ?`).bind(...args, limit).all<NodeRow>()
    : await c.env.DB.prepare(
      `WITH RECURSIVE sub(id) AS (
         SELECT ? UNION ALL SELECT n.id FROM nodes n JOIN sub ON n.parent_id = sub.id WHERE n.deleted_at IS NULL AND n.kind = 'dir' LIMIT 20000
       ) SELECT n.* FROM nodes n JOIN sub ON n.parent_id = sub.id WHERE ${where.join(' AND ')} LIMIT ?`,
    ).bind(rootId, ...args, limit).all<NodeRow>();
  // 路径和权限一次批量查完, 不再每条结果查一次
  const p = c.get('principal');
  const paths = await pathsOf(c.env, r.results);
  const items = [];
  for (const n of r.results) {
    if (items.length >= limit) break;
    const e = paths.get(n.id);
    if (!e || e.dead || (p.rootId !== 'root' && !e.ancestors.has(p.rootId))) continue;
    items.push({ ...publicNode(n), path: e.path });
  }
  return c.json({ items });
});

api.post('/fs/link', requireScope('read'), async (c) => {
  const b = await c.req.json<{ id?: string; path?: string; expiresIn?: number }>();
  const node = await locate(c, b.id, b.path);
  if (node.kind !== 'file') throw new HttpError(400, 'not a file');
  return c.json({ url: await linkFor(c, node, b.expiresIn ?? 0) });
});

/** 一次最多给多少个文件签直链 */
export const LINKS_MAX = 200;

/**
 * 批量签直链 (#22, 复制整批链接用): { ids, expiresIn } → { items: [{ id, name, mime, url }] }。
 * 节点 1 条 IN 查询 + 路径/权限 1 条递归 CTE (pathsOf), 共 2 次查询, 不再每个文件一次 /fs/link。
 * 不存在, 已删除, 在令牌根外或不是文件的 id 放进 missing。
 */
api.post('/fs/links', requireScope('read'), async (c) => {
  const b = await c.req.json<{ ids?: string[]; expiresIn?: number }>();
  const ids = [...new Set((b.ids ?? []).filter((x) => typeof x === 'string'))];
  if (ids.length > LINKS_MAX) throw new HttpError(413, `too many ids (max ${LINKS_MAX})`);
  const p = c.get('principal');
  const r = ids.length
    ? await c.env.DB.prepare('SELECT * FROM nodes WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL').bind(JSON.stringify(ids)).all<NodeRow>()
    : { results: [] as NodeRow[] };
  const paths = await pathsOf(c.env, r.results);
  const byId = new Map(r.results.map((n) => [n.id, n]));
  const items = [];
  const missing: string[] = [];
  for (const id of ids) {
    const n = byId.get(id);
    const e = n && paths.get(id);
    if (!n || !e || e.dead || n.kind !== 'file' || (p.rootId !== 'root' && !e.ancestors.has(p.rootId))) { missing.push(id); continue; }
    items.push({ id, name: n.name, mime: n.mime, url: await linkFor(c, n, b.expiresIn ?? 0) });
  }
  return c.json({ items, missing });
});

/**
 * 分片清单 (只读): 每片的 Bot, TG file_id, 大小。持有对应 Bot 令牌的客户端 (如 AIOA 主人的手机) 可以直接从 TG 并发拉取,
 * 字节不经过 Worker。file_id 只对上传它的 Bot 有效, 没有 Bot 令牌拿到也下不了, 所以和读内容同权限 (read, 只限自己的子树)。
 */
api.get('/fs/manifest', requireScope('read'), async (c) => {
  const node = await locate(c, c.req.query('id'), c.req.query('path'));
  if (node.kind !== 'file' || !node.blob_id) throw new HttpError(400, 'not a file');
  const b = await loadBlob(c.env, node.blob_id);
  const count = Math.max(1, Math.ceil(b.size / b.chunkSize));
  await ensureParts(c.env, b, 0, count - 1);
  const chunks = [];
  for (let i = 0; i < count && b.size > 0; i++) {
    const r = b.refs[i];
    if (!r) throw new HttpError(500, 'manifest incomplete');
    chunks.push({ bot: r.b, fileId: r.f, size: r.s });
  }
  return c.json({ id: node.id, size: b.size, chunkSize: b.chunkSize, chunks });
});

// ---------------- 读取内容 ----------------

api.on(['GET', 'HEAD'], '/files/:id/content', requireScope('read'), async (c) => {
  const a = await getNodeAccessCached(c.env, c.req.param('id')!);
  if (!a) throw new HttpError(404, 'not found');
  await assertAccess(c.env, c.get('principal'), a.node.id, a.ancestors);
  const node = a.node;
  // ?v=thumb / ?v=preview: 派生件 (#42), 没有时 404
  const variant = variantOf(c.req.query('v'));
  if (variant) {
    return serveVariant(c.env, node, variant, c.req.raw, {
      download: c.req.query('download') === '1', cacheControl: DERIVED_CACHE, waitUntil: (p) => c.executionCtx.waitUntil(p),
    });
  }
  // ?v= 是当前版本: 同一个 URL 的内容永远不变, 浏览器可以一直用缓存 (覆盖上传后版本变了, URL 跟着变)
  const fresh = !!node.blob_id && c.req.query('v') === node.blob_id;
  return serveNode(c.env, node, c.req.raw, {
    download: c.req.query('download') === '1',
    cacheControl: fresh ? IMMUTABLE : undefined,
    waitUntil: (p) => c.executionCtx.waitUntil(p),
  });
});

/**
 * 挂派生件 (#42): POST /files/:id/derived?v=thumb|preview, 原始 body (image/webp 或 image/jpeg, ≤ 2 MiB)。
 * 单片原生直通 TG; 写 2 行 (blob + 节点), 替换已有派生件时旧 blob 减引用再多 1~2 行。秒传, WebDAV 上传的文件同样能挂
 */
api.post('/files/:id/derived', requireScope('write'), async (c) => {
  const v = variantOf(c.req.query('v'));
  if (!v) throw new HttpError(400, 'v must be thumb or preview');
  const node = await locate(c, c.req.param('id'));
  if (!c.req.raw.body) throw new HttpError(411, 'Content-Length required');
  const n = await putDerived(c.env, node, v, c.req.raw.body, Number(c.req.header('Content-Length')), c.req.header('Content-Type') ?? '', c.get('principal').id);
  return c.json({ node: publicNode(n) });
});

// ---------------- 上传 ----------------

/** TTL (#22): 秒数 → 到期时间 (毫秒)。不传或 0 为不过期; 1 分钟到 10 年之间 */
const TTL_MAX = 10 * 365 * 86400;
function ttlAt(v: unknown): number | null {
  if (v === undefined || v === null || v === '' || Number(v) === 0) return null;
  const sec = Number(v);
  if (!Number.isFinite(sec) || sec < 60 || sec > TTL_MAX) throw new HttpError(400, `expiresIn must be 60..${TTL_MAX} seconds`);
  return now() + Math.round(sec * 1000);
}

/**
 * 给已有的文件或目录设置 / 取消到期时间 (#22): { id | path, expiresIn: 秒 | null }。到期后访问返回 410, 维护时移进回收站 (目录连同内容)。
 * 写 1 行 (+ 部分索引 1 行)。
 */
api.post('/fs/expire', requireScope('write'), async (c) => {
  const b = await c.req.json<{ id?: string; path?: string; expiresIn?: number | null }>();
  const node = await locate(c, b.id, b.path);
  if (node.id === 'root' || node.id === c.get('principal').rootId) throw new HttpError(400, 'cannot expire root');
  const at = ttlAt(b.expiresIn);
  await c.env.DB.prepare('UPDATE nodes SET expires_at = ? WHERE id = ?').bind(at, node.id).run();
  forgetNode(node.id);
  return c.json({ node: publicNode({ ...node, expires_at: at }) });
});

/**
 * URL 远程上传 (#22): { url, path | parentId, name?, overwrite?, expiresIn? }。Worker 拉远程内容流式写 TG。
 * 一次 1 片 (FETCH_CHUNKS, 远程响应体原样直通 TG); 更大的返回 { done:false, ticket, receipts, next }, 客户端用 /uploads/fetch 续拉, 再 /uploads/commit。
 */
api.post('/fs/fetch', requireScope('write'), async (c) => {
  const b = await c.req.json<{ url: string; parentId?: string; path?: string; name?: string; overwrite?: boolean; expiresIn?: number }>();
  const url = checkUrl(b.url);
  const expiresAt = ttlAt(b.expiresIn);
  const p = c.get('principal');
  const parent = b.parentId ? await locate(c, b.parentId) : await mkdirp(c.env, p.rootId, b.path ?? '/');
  const r = await fetchStart(c.env, p, url, { parentId: parent.id, parent, name: b.name, overwrite: b.overwrite, expiresAt });
  if (r.done) return c.json({ done: true, node: publicNode(r.node), url: await linkFor(c, r.node) });
  return c.json(r);
});

/** URL 远程上传续拉: { ticket, url, from } → { receipts, next } (next 为 null 表示拉完了) */
api.post('/uploads/fetch', requireScope('write'), async (c) => {
  const b = await c.req.json<{ ticket: string; url: string; from: number }>();
  return c.json(await fetchMore(c.env, c.get('principal'), b.ticket, checkUrl(b.url), Number(b.from)));
});

/** 第 1 步: 申请上传。带 sha256 时可能直接秒传完成 */
api.post('/uploads', requireScope('write'), async (c) => {
  const b = await c.req.json<{ parentId?: string; path?: string; name: string; size: number; mime?: string; sha256?: string; overwrite?: boolean; mkdirs?: boolean; expiresIn?: number }>();
  const expiresAt = ttlAt(b.expiresIn);
  const p = c.get('principal');
  let parent: NodeRow;
  if (b.parentId) parent = await locate(c, b.parentId);
  else if (b.mkdirs !== false) parent = await mkdirp(c.env, p.rootId, b.path ?? '/');
  else parent = await locate(c, null, b.path ?? '/');
  const r = await initUpload(c.env, p, { parentId: parent.id, parent, name: b.name, size: b.size, mime: b.mime, sha256: b.sha256, overwrite: b.overwrite, expiresAt });
  if (r.done) return c.json({ done: true, node: publicNode(r.node), url: await linkFor(c, r.node) });
  // chunkUrl: 公网分片地址, 只凭票据就能传 (v0.4); 调用方据此判断能否让客户端直传
  return c.json({ ...r, chunkUrl: `${publicOrigin(c.env, c.req.url)}/api/v1/uploads/chunk` });
});

/**
 * 第 2 步: 上传分片, 请求体是原始字节。?ticket=...&i=序号。返回回执, 客户端自己保存。
 * 带令牌时校验令牌与票据属于同一令牌; 不带 Authorization 时只凭票据 (v0.4, 见 openTicketBare)。
 */
// 只要带了 Authorization (哪怕是空的或格式不对) 就按令牌校验, 坏令牌照样 401, 不退回只凭票据
api.put('/uploads/chunk', async (c, next) => (c.req.raw.headers.has('Authorization') ? requireScope('write')(c, next) : next()), async (c) => {
  const sealed = c.req.query('ticket') ?? '';
  const p = c.get('principal');
  const t = p ? await openTicket(c.env, p, sealed) : await openTicketBare(c.env, sealed);
  const len = Number(c.req.header('Content-Length'));
  if (!Number.isFinite(len) || !c.req.raw.body) throw new HttpError(411, 'Content-Length required');
  const receipt = await putChunk(c.env, t, Number(c.req.query('i')), c.req.raw.body, len);
  return c.json({ receipt });
});

/**
 * 可选: 大文件每凑满一组 256 片 (按 256 对齐, 最后一组可以不足), 把这组回执换成一个聚合回执 { ticket, receipts } → { fold }。
 * commit 时交聚合回执, 验签只要一次 HMAC, 避免几千片在一次请求里验签超时。
 */
api.post('/uploads/fold', requireScope('write'), async (c) => {
  const b = await c.req.json<{ ticket: string; receipts: string[] }>();
  const t = await openTicket(c.env, c.get('principal'), b.ticket);
  return c.json({ fold: await foldReceipts(c.env, t, b.receipts ?? []) });
});

/** 第 3 步: 提交 { ticket, receipts: [...], folds?: [...] }。folds 覆盖的组不需要再给零散回执 */
api.post('/uploads/commit', requireScope('write'), async (c) => {
  const b = await c.req.json<{ ticket: string; receipts?: string[]; folds?: string[] }>();
  const t = await openTicket(c.env, c.get('principal'), b.ticket);
  const node = await commitUpload(c.env, t, b.receipts ?? [], b.folds ?? []);
  return c.json({ node: publicNode(node), url: await linkFor(c, node) });
});

/**
 * 一次性上传 (图床/PicGo/ShareX 用, 原始 body ≤ 一片 19 MiB)
 * - multipart/form-data: 字段 file。≤ 64 KiB 的表单在 Worker 里解析 (可以多个文件); 更大的原样直通 TG, 只取第一个文件,
 *   文件 ≤ 一片 19 MiB (review #25); 没有 Content-Length 的表单 ≤ 1 MiB
 * - 其他 Content-Type: 原始 body, 必须带 ?name= 和 Content-Length
 */
api.post('/upload', requireScope('write'), async (c) => {
  const p = c.get('principal');
  const path = c.req.query('path') ?? '/';
  const ct = c.req.header('Content-Type') ?? '';
  const overwrite = c.req.query('overwrite') === '1';
  const expiresAt = ttlAt(c.req.query('expiresIn'));
  const len = Number(c.req.header('Content-Length'));
  const multipart = ct.startsWith('multipart/form-data');
  // 表单超过一片 (加 64 KiB 字段余量) 直接 413, 先于建目录, 不读请求体 (#25)
  if (multipart && len > chunkSizeOf(c.env) + FORM_PASS_MIN) throw new HttpError(413, MULTIPART_TOO_LARGE);
  // 原始 body 超过一片要在 Worker 里按片切字节, 线上约 1.2 ms/MB (95 MB 112 ms), 远超 Free 计划每请求 10 ms (#25);
  // 一片以内原生直通 TG, CPU 和大小无关。更大的走分片接口, 同样先于建目录、不读请求体
  if (!multipart && len > chunkSizeOf(c.env)) throw new HttpError(413, rawTooLarge(chunkSizeOf(c.env)));
  const parent = await mkdirp(c.env, p.rootId, path);
  const results = [];
  if (multipart && Number.isFinite(len) && len > FORM_PASS_MIN && c.req.raw.body) {
    // 原样直通 TG, 字节不进 JS (见 uploadFormPass)
    const node = await uploadFormPass(c.env, p, { parentId: parent.id, parent, overwrite, expiresAt, rename: c.req.query('rename') === '1' ? renameRandom : undefined }, c.req.raw.body, ct, len);
    results.push({ node: publicNode(node), url: await linkFor(c, node) });
  } else if (multipart) {
    // 不用 formData(): 它在 Worker 里缓冲并解析整个表单, CPU 随文件大小涨 (#25)
    const files = c.req.raw.body ? await openMultipart(c.req.raw.body, ct, len) : [];
    for (const f of files) {
      const name = c.req.query('rename') === '1' ? renameRandom(f.name): f.name;
      const node = await uploadStream(c.env, p, { parentId: parent.id, parent, name, size: f.size, mime: f.type || undefined, overwrite, expiresAt }, f.data);
      results.push({ node: publicNode(node), url: await linkFor(c, node) });
    }
  } else {
    const name = c.req.query('name');
    if (!name || !Number.isFinite(len)) throw new HttpError(400, 'raw upload needs ?name= and Content-Length');
    const node = await uploadStream(c.env, p, { parentId: parent.id, parent, name, size: len, mime: ct || undefined, overwrite, expiresAt }, c.req.raw.body ?? new ReadableStream({ start: (ctl) => ctl.close() }));
    results.push({ node: publicNode(node), url: await linkFor(c, node) });
  }
  if (results.length === 0) throw new HttpError(400, 'no file');
  // 兼容 PicGo 自定义 Web 图床插件: 取 data.url / url
  return c.json({ success: true, url: results[0].url, data: results[0], files: results });
});

const rawTooLarge = (max: number) => `raw upload is limited to ${max} bytes (one chunk); use chunked upload for larger files: POST /api/v1/uploads, PUT /api/v1/uploads/chunk, POST /api/v1/uploads/commit`;

function renameRandom(name: string): string {
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot): '';
  return `${new Date().toISOString().slice(0, 10)}-${newId(8)}${ext}`;
}

// ---------------- 分享 ----------------

api.post('/shares', requireScope('read'), async (c) => {
  const b = await c.req.json<{ id?: string; path?: string; password?: string; expiresIn?: number; remark?: string; maxDownloads?: number | null }>();
  const node = await locate(c, b.id, b.path);
  const id = newId(10);
  await c.env.DB.prepare('INSERT INTO shares (id, node_id, password_hash, expires_at, created_at, token_id, remark, max_downloads) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, node.id, b.password ? await sha256Hex(`${id}:${b.password}`): null, b.expiresIn ? now() + b.expiresIn * 1000 : null, now(), c.get('principal').id, remarkOf(b.remark), maxDl(b.maxDownloads))
    .run();
  return c.json({ id, url: `${publicOrigin(c.env, c.req.url)}/s/${id}` });
});

const SHARE_COLS = 's.id, s.node_id, s.expires_at, s.created_at, s.disabled, s.remark, s.max_downloads, s.downloads, n.name, (s.password_hash IS NOT NULL) AS has_password';
/** 下载次数上限 (#22): 1 ~ 100 万, 不传 / null / 0 为不限 (不计数) */
function maxDl(v: unknown): number | null {
  if (v === undefined || v === null || v === '' || Number(v) === 0) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 1_000_000) throw new HttpError(400, 'maxDownloads must be 1..1000000');
  return n;
}
const remarkOf = (r: unknown) => (typeof r === 'string' && r.trim() ? r.trim().slice(0, 200) : null);

/** 分享列表按令牌范围隔离: 受限令牌只看得到自己根目录下的分享 (分享 id 就是公开访问凭证, 不能泄露给别的令牌) */
api.get('/shares', requireScope('read'), async (c) => {
  const p = c.get('principal');
  if (p.rootId === 'root') {
    const r = await c.env.DB.prepare(
      `SELECT ${SHARE_COLS} FROM shares s JOIN nodes n ON n.id = s.node_id ORDER BY s.created_at DESC LIMIT 200`,
    ).all();
    return c.json({ items: r.results });
  }
  const r = await c.env.DB.prepare(
    `WITH RECURSIVE sub(id) AS (
       SELECT ?1 UNION ALL SELECT n.id FROM nodes n JOIN sub ON n.parent_id = sub.id WHERE n.deleted_at IS NULL LIMIT 20000
     ) SELECT ${SHARE_COLS}
       FROM shares s JOIN sub ON sub.id = s.node_id JOIN nodes n ON n.id = s.node_id ORDER BY s.created_at DESC LIMIT 200`,
  ).bind(p.rootId).all();
  return c.json({ items: r.results });
});

/**
 * 编辑分享 (#22): 只改传了的字段。password: 字符串设新密码, null 或 '' 去掉密码 (都会清掉错误计数和锁, 旧 Cookie 随之失效);
 * expiresIn: 秒数从现在起算, null 或 0 为永久; disabled: 停用后访问返回 410; remark: 备注 (≤ 200 字)。
 * 读 1 行 + 权限 1 条查询, 写 1 行。
 */
api.patch('/shares/:id', requireScope('write'), async (c) => {
  const id = c.req.param('id')!;
  const s = await c.env.DB.prepare('SELECT node_id FROM shares WHERE id = ?').bind(id).first<{ node_id: string }>();
  if (!s) throw new HttpError(404, 'share not found');
  await assertAccess(c.env, c.get('principal'), s.node_id);
  const b = await c.req.json<{ password?: string | null; expiresIn?: number | null; disabled?: boolean; remark?: string | null; maxDownloads?: number | null; resetDownloads?: boolean }>();
  const sets: string[] = [];
  const args: unknown[] = [];
  if (b.password !== undefined) {
    sets.push('password_hash = ?', 'fails = 0', 'locked_until = NULL');
    args.push(b.password ? await sha256Hex(`${id}:${b.password}`) : null);
  }
  if (b.expiresIn !== undefined) {
    const sec = Number(b.expiresIn) || 0;
    if (sec < 0) throw new HttpError(400, 'bad expiresIn');
    sets.push('expires_at = ?');
    args.push(sec ? now() + sec * 1000 : null);
  }
  if (b.disabled !== undefined) { sets.push('disabled = ?'); args.push(b.disabled ? 1 : 0); }
  if (b.remark !== undefined) { sets.push('remark = ?'); args.push(remarkOf(b.remark)); }
  if (b.maxDownloads !== undefined) { sets.push('max_downloads = ?'); args.push(maxDl(b.maxDownloads)); }
  if (b.resetDownloads) sets.push('downloads = 0');
  if (!sets.length) throw new HttpError(400, 'nothing to update');
  await c.env.DB.prepare(`UPDATE shares SET ${sets.join(', ')} WHERE id = ?`).bind(...args, id).run();
  const row = await c.env.DB.prepare(`SELECT ${SHARE_COLS} FROM shares s JOIN nodes n ON n.id = s.node_id WHERE s.id = ?`).bind(id).first();
  return c.json({ share: row });
});

api.delete('/shares/:id', requireScope('write'), async (c) => {
  const s = await c.env.DB.prepare('SELECT node_id FROM shares WHERE id = ?').bind(c.req.param('id')).first<{ node_id: string }>();
  if (!s) throw new HttpError(404, 'share not found');
  await assertAccess(c.env, c.get('principal'), s.node_id);
  await c.env.DB.prepare('DELETE FROM shares WHERE id = ?').bind(c.req.param('id')).run();
  return c.json({ ok: true });
});

// ---------------- 收藏 (#22) ----------------

/** 收藏列表: 按令牌各自收藏, 最新的在前, 最多 500 个。已删除的不列; 带完整路径。2 条查询 (收藏 JOIN 节点 + 路径) */
api.get('/fs/stars', requireScope('read'), async (c) => {
  const p = c.get('principal');
  const rows = (await c.env.DB.prepare(
    `SELECT n.*, s.created_at AS starred_at FROM stars s JOIN nodes n ON n.id = s.node_id
     WHERE s.owner = ? AND n.deleted_at IS NULL ORDER BY s.created_at DESC LIMIT 500`,
  ).bind(p.id).all<NodeRow & { starred_at: number }>()).results;
  const paths = await pathsOf(c.env, rows);
  const items = rows.flatMap((n) => {
    const e = paths.get(n.id);
    // 祖先已删除, 或 (受限令牌) 已被移出自己的根目录: 不列
    if (!e || e.dead || (p.rootId !== 'root' && !e.ancestors.has(p.rootId))) return [];
    return [{ ...publicNode(n), path: e.path, starredAt: n.starred_at }];
  });
  return c.json({ items });
});

/** 加星 / 取消: { id | path, on: boolean }。1 行写 */
api.post('/fs/star', requireScope('read'), async (c) => {
  const b = await c.req.json<{ id?: string; path?: string; on?: boolean }>();
  const node = await locate(c, b.id, b.path);
  const p = c.get('principal');
  if (b.on === false) await c.env.DB.prepare('DELETE FROM stars WHERE owner = ? AND node_id = ?').bind(p.id, node.id).run();
  else await c.env.DB.prepare('INSERT OR IGNORE INTO stars (owner, node_id, created_at) VALUES (?, ?, ?)').bind(p.id, node.id, now()).run();
  return c.json({ ok: true, starred: b.on !== false });
});

// ---------------- 管理 ----------------

/** 用量与健康。`stats` scope 只读这一个接口, 给别的服务 (如 AIOA 额度页) 用, 不必发管理员令牌。
 * 节点数和总字节数读维护任务写的快照 (见 services/stats.ts), 不再每次全表扫描 */
api.get('/admin/stats', requireScope('stats'), async (c) => {
  const isAdmin = c.get('principal').scopes.has('admin');
  const hit = cachedStats(isAdmin);
  if (hit) return c.json(hit);
  const [bots, channels, counters] = await c.env.DB.batch([
    c.env.DB.prepare('SELECT id, username, status, last_error FROM bots'),
    c.env.DB.prepare('SELECT * FROM channels'),
    c.env.DB.prepare('SELECT name, n FROM counters'),
  ]);
  const all = Object.fromEntries((counters.results as { name: string; n: number }[]).map((r) => [r.name, r.n]));
  const usage = usageFromCounters(all) ?? (await liveUsage(c.env));
  const body = {
    nodes: usage.nodes,
    blobs: usage.blobs,
    /** 统计时间 (毫秒)。最多滞后一个维护周期 (6 小时) */
    snapshotAt: usage.at,
    // Bot 的报错和频道细节只给管理员
    bots: isAdmin ? bots.results : (bots.results as { status: string }[]).map((b) => ({ status: b.status })),
    channels: isAdmin ? channels.results : channels.results.length,
    counters: Object.fromEntries(Object.entries(all).filter(([k]) => !(STAT_KEYS as readonly string[]).includes(k))),
  };
  putStats(isAdmin, body);
  return c.json(body);
});

/** 当前令牌的权限与根目录。前端据此决定要不要请求管理接口 (不是管理员就不发, 省一个必然 403 的请求) */
api.get('/me', requireScope(), (c) => {
  const p = c.get('principal');
  return c.json({ scopes: [...p.scopes], rootId: p.rootId });
});

api.post('/admin/bots', requireScope('admin'), async (c) => {
  const { token } = await c.req.json<{ token: string }>();
  const me = await tgCall<{ id: number; username: string; is_bot: boolean }>(token, 'getMe');
  await c.env.DB.prepare('INSERT OR REPLACE INTO bots (id, token, username, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(String(me.id), await sealToken(c.env, token), me.username, 'active', now())
    .run();
  invalidateBotCache();
  invalidateStats();
  // 检查它在每个频道里是不是管理员
  const check: Record<string, string> = {};
  for (const ch of await activeChannels(c.env)) check[ch] = await adminStatus(token, ch, me.id);
  return c.json({ id: String(me.id), username: me.username, channels: check });
});

api.delete('/admin/bots/:id', requireScope('admin'), async (c) => {
  // 默认只标记 dead: 它上传的分片读取时会自动换 Bot 重绑。?force=1 才真正删除
  const sql = c.req.query('force') === '1' ? 'DELETE FROM bots WHERE id = ?' : "UPDATE bots SET status = 'dead' WHERE id = ?";
  await c.env.DB.prepare(sql).bind(c.req.param('id')).run();
  invalidateBotCache();
  invalidateStats();
  return c.json({ ok: true });
});

api.post('/admin/channels', requireScope('admin'), async (c) => {
  const { id } = await c.req.json<{ id: string }>();
  if (!/^-100\d+$/.test(id)) throw new HttpError(400, 'channel id must look like -100xxxxxxxxxx');
  const bots = await allBots(c.env);
  if (bots.length === 0) throw new HttpError(400, 'add a bot first');
  const chat = await tgCall<{ title?: string; type: string }>(bots[0].token, 'getChat', { chat_id: id });
  if (chat.type !== 'channel') throw new HttpError(400, `chat type is ${chat.type}, expected channel`);
  const check: Record<string, string> = {};
  for (const b of bots) check[b.username ?? b.id] = await adminStatus(b.token, id, Number(b.id));
  await c.env.DB.prepare('INSERT OR REPLACE INTO channels (id, title, status, created_at) VALUES (?, ?, ?, ?)').bind(id, chat.title ?? '', 'active', now()).run();
  invalidateChannelCache();
  invalidateStats();
  return c.json({ id, title: chat.title, bots: check });
});

api.patch('/admin/channels/:id', requireScope('admin'), async (c) => {
  const { status } = await c.req.json<{ status: 'active' | 'readonly' | 'dead' }>();
  await c.env.DB.prepare('UPDATE channels SET status = ? WHERE id = ?').bind(status, c.req.param('id')).run();
  invalidateChannelCache();
  invalidateStats();
  return c.json({ ok: true });
});

/**
 * Bot 与频道的拓扑 (后台 SVG 图用)。
 * 上传时 Bot 和频道各自按哈希从池里选, 任何可用 Bot 都可能写任何 active 频道, 所以连线就是 Bot 池 x 频道池;
 * 这里补上每条线实际存了多少分片 (从清单里数), 以及 ?check=1 时每对的管理员权限。
 * 分片统计扫全部清单, isolate 内缓存 10 分钟; 权限检查每对 1 次 getChatMember, 受 SUBREQ_BUDGET 限制, 超出的标为 unchecked。
 */
type Usage = { c: string; b: string; n: number; bytes: number };
let topoCache: { at: number; usage: Usage[] } | null = null;

api.get('/admin/topology', requireScope('admin'), async (c) => {
  const [bots, channels] = await c.env.DB.batch([
    c.env.DB.prepare('SELECT id, token, username, status FROM bots ORDER BY created_at'),
    c.env.DB.prepare('SELECT id, title, status FROM channels ORDER BY created_at'),
  ]);
  // 分片统计要 json_each 全部清单 (读行 = blobs + blob_parts), 只在明确要时算 (#23): ?usage=1 用 10 分钟缓存, ?fresh=1 重算;
  // 都不带时只回 Bot 和频道, 本 isolate 里恰好有未过期的统计就顺带给出 (不花读行), 否则 usage 为 null
  const fresh = c.req.query('fresh') === '1';
  const want = fresh || c.req.query('usage') === '1';
  const stale = !topoCache || now() - topoCache.at > 600_000;
  if (fresh || (want && stale)) {
    // 整份清单 (数组) 在 blobs.manifest, 分段清单在 blob_parts.refs; 两处的元素都是 {c,m,b,f,s}
    const r = await c.env.DB.prepare(
      `SELECT json_extract(j.value, '$.c') AS c, json_extract(j.value, '$.b') AS b, COUNT(*) AS n, SUM(json_extract(j.value, '$.s')) AS bytes
       FROM (SELECT manifest AS m FROM blobs WHERE json_type(manifest) = 'array' UNION ALL SELECT refs AS m FROM blob_parts) t, json_each(t.m) j
       GROUP BY 1, 2`,
    ).all<Usage>();
    topoCache = { at: now(), usage: r.results.map((u) => ({ c: String(u.c), b: String(u.b), n: u.n, bytes: u.bytes ?? 0 })) };
  }
  // token 在 D1 里是加密的 (drivers/tg.ts sealToken); 只有 ?check=1 要用 token 时才解密
  const botRows = c.req.query('check') === '1' ? await decodeBots(c.env, bots.results as BotRow[]) : (bots.results as BotRow[]);
  const chanRows = channels.results as { id: string; title: string | null; status: string }[];
  const perms: Record<string, string> = {};
  if (c.req.query('check') === '1') {
    let budget = num(c.env.SUBREQ_BUDGET, 48);
    const jobs: Promise<void>[] = [];
    for (const b of botRows.filter((x) => x.status === 'active')) {
      for (const ch of chanRows.filter((x) => x.status !== 'dead')) {
        const k = `${b.id}|${ch.id}`;
        if (budget-- <= 0) { perms[k] = 'unchecked'; continue; }
        jobs.push(adminStatus(b.token, ch.id, Number(b.id)).then((s) => { perms[k] = s; }));
      }
    }
    await Promise.all(jobs);
  }
  const usage = topoCache && (want || !stale) ? topoCache : null;
  return c.json({
    at: usage?.at ?? null,
    bots: botRows.map(({ token: _t, ...b }) => b),
    channels: chanRows,
    usage: usage?.usage ?? null,
    perms,
  });
});

async function adminStatus(token: string, chatId: string, botId: number): Promise<string> {
  try {
    const m = await tgCall<{ status: string; can_post_messages?: boolean; can_delete_messages?: boolean }>(token, 'getChatMember', { chat_id: chatId, user_id: botId });
    if (m.status !== 'administrator' && m.status !== 'creator') return `NOT ADMIN (${m.status})`;
    if (m.can_post_messages === false) return 'admin but cannot post';
    if (m.can_delete_messages === false) return 'ok (cannot delete: trash purge will leave messages)';
    return 'ok';
  } catch (e) {
    return `error: ${(e as Error).message}`;
  }
}

api.post('/admin/tokens', requireScope('admin'), async (c) => {
  const b = await c.req.json<{ name: string; scopes?: string[]; rootPath?: string; expiresIn?: number }>();
  const scopes = (b.scopes ?? ['read']).filter((s) => ['read', 'write', 'admin', 'stats'].includes(s));
  const root = b.rootPath ? await mkdirp(c.env, 'root', b.rootPath): await getNode(c.env, 'root');
  const plain = `hxd_${newId(32)}`;
  const id = newId();
  const enc = await sealApiToken(c.env, id, plain);
  await c.env.DB.prepare('INSERT INTO tokens (id, name, token_hash, scopes, root_id, expires_at, created_at, token_enc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, b.name, await sha256Hex(plain), scopes.join(','), root!.id, b.expiresIn ? now() + b.expiresIn * 1000 : null, now(), enc)
    .run();
  return c.json({ id, token: plain, scopes, root: b.rootPath ?? '/', revealable: !!enc, note: enc ? 'admin can reveal it later' : 'token is shown only once' });
});

/** reveal: ok = 能再次查看; legacy = 本功能之前建的 (或建时没配密钥), 只能重建; off = 部署没配 TOKEN_ENC_KEY */
api.get('/admin/tokens', requireScope('admin'), async (c) => {
  const r = await c.env.DB.prepare('SELECT id, name, scopes, root_id, expires_at, created_at, token_enc IS NOT NULL AS sealed, reveal_count, revealed_at FROM tokens ORDER BY created_at DESC')
    .all<{ root_id: string; sealed: number }>();
  // 带上根目录的路径: 前端删除或移出某个令牌的根目录时据此提醒 (持有令牌的服务会找不到文件)
  // 所有根目录的路径一条递归 CTE 批量求 (#23, 原来每个令牌一次 pathOf)
  const paths = await pathsOfIds(c.env, r.results.map((t) => t.root_id));
  const on = canReveal(c.env);
  const items = r.results.map(({ sealed, ...t }) => ({ ...t, root_path: paths.get(t.root_id) ?? '/', reveal: !sealed ? 'legacy' : on ? 'ok' : 'off' }));
  return c.json({ items, revealEnabled: on });
});

/** 查看令牌限流: 每个调用方每分钟 REVEAL_PER_MIN 次 (isolate 内), 防脚本批量导出 */
const REVEAL_PER_MIN = 10;
const revealHits = new Map<string, number[]>();
function revealAllowed(who: string): boolean {
  const t = now();
  const list = (revealHits.get(who) ?? []).filter((x) => t - x < 60_000);
  if (list.length >= REVEAL_PER_MIN) return false;
  list.push(t);
  revealHits.set(who, list);
  return true;
}

/**
 * 再次查看令牌明文 (#46), 只给 admin。每次查看记进 reveal_count / revealed_at, 并打一行 event=token.reveal 日志。
 * 旧令牌 (没有密文) 410, 没配 TOKEN_ENC_KEY 503, 密钥换过解不开 409; 都只能删掉重建
 */
api.post('/admin/tokens/:id/reveal', requireScope('admin'), async (c) => {
  const id = c.req.param('id')!;
  const by = c.get('principal').id;
  if (!revealAllowed(by)) throw new HttpError(429, 'reveal rate limited', { 'Retry-After': '60' });
  const row = await c.env.DB.prepare('SELECT name, token_enc FROM tokens WHERE id = ?').bind(id).first<{ name: string; token_enc: string | null }>();
  if (!row) throw new HttpError(404, 'not found');
  if (!row.token_enc) throw new HttpError(410, 'legacy token: created before reveal was enabled, recreate it to copy again');
  if (!canReveal(c.env)) throw new HttpError(503, 'TOKEN_ENC_KEY is not set');
  const token = await openApiToken(c.env, id, row.token_enc);
  if (!token) throw new HttpError(409, 'cannot decrypt (TOKEN_ENC_KEY changed?), recreate the token');
  const at = now();
  await c.env.DB.prepare('UPDATE tokens SET reveal_count = reveal_count + 1, revealed_at = ? WHERE id = ?').bind(at, id).run();
  console.log(JSON.stringify({ event: 'token.reveal', id, name: row.name, by, ip: c.req.header('cf-connecting-ip') ?? null, at }));
  return c.json({ id, token }, 200, { 'Cache-Control': 'no-store' });
});

/** 吊销令牌: 它签的直链随之失效 (见 tokenAlive), 它建的分享一并删除 */
api.delete('/admin/tokens/:id', requireScope('admin'), async (c) => {
  const id = c.req.param('id')!;
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM tokens WHERE id = ?').bind(id),
    c.env.DB.prepare('DELETE FROM shares WHERE token_id = ?').bind(id),
  ]);
  forgetToken(id);
  return c.json({ ok: true });
});

/**
 * 元数据导出 (#22): 按表分页, ?table=nodes&after=<上一页 next 的 JSON>&limit=≤2000。读行 = 返回行数。
 * 备份含 Bot Token 和令牌哈希, 只给 admin
 */
api.get('/admin/export', requireScope('admin'), async (c) => {
  if (!c.req.query('table')) return c.json({ format: 'hx-cf-drive-backup', version: 1, tables: Object.keys(TABLES), page: EXPORT_PAGE, batch: IMPORT_BATCH });
  let after: unknown[] | null = null;
  const a = c.req.query('after');
  if (a) { try { after = JSON.parse(a); } catch { throw new HttpError(400, 'bad cursor'); } }
  return c.json(await exportPage(c.env, c.req.query('table')!, after, Number(c.req.query('limit'))));
});

/** 元数据导入 (#22): { table, rows } 每批 ≤ 1000 行, 同主键覆盖。1 次查询 */
api.post('/admin/import', requireScope('admin'), async (c) => {
  const b = await c.req.json<{ table: string; rows: unknown[] }>();
  return c.json({ table: b.table, written: await importRows(c.env, b.table, b.rows) });
});

api.post('/admin/maintenance', requireScope('admin'), async (c) => c.json(await runMaintenance(c.env, { sweep: c.req.query('sweep') !== '0' })));


