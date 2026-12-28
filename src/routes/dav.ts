/**
 * WebDAV (RFC 4918 子集), 挂在 /dav。认证: Basic, 用户名随意, 密码填 API 令牌。
 * 支持: OPTIONS PROPFIND PROPPATCH GET HEAD PUT MKCOL DELETE MOVE COPY LOCK UNLOCK
 * 客户端: rclone (vendor=nextcloud 或 other), RaiDrive, Windows 资源管理器, macOS Finder, Infuse, OpenList WebDAV 驱动
 * 同一套路由也挂在 /remote.php/dav/files/<user> (Nextcloud 形状), 分块上传见 davChunk.ts
 */
import { Hono, type Context } from 'hono';
import type { AppEnv, Env } from '../env';
import { chunkSizeOf, num } from '../env';
import { requireScope } from '../lib/auth';
import {
  byKindName, childByName, forgetNode, listChildren, mkdir, moveNode, type NodeRow, resolvePath, trashNode,
} from '../lib/tree';
import { HttpError, newId, splitPath } from '../lib/util';
import { serveNode } from '../services/serve';
import { EMPTY_SUMS, esc, hrefOf, ocMtime, ocSha1, propXml, proppatchMtime, type Sums } from './davXml';
import { usedBytes } from '../services/stats';
import { uploadStream } from '../services/upload';
import { copyTree } from './api';
import { davChunk } from './davChunk';

export const dav = new Hono<AppEnv>();

/** 挂到主应用: /dav, 以及 Nextcloud 形状的 /remote.php/dav/files/<user> (rclone vendor=nextcloud) 与分块上传 */
export function mountDav(app: Hono<AppEnv>) {
  app.route('/dav', dav);
  app.route('/remote.php/dav/files/:user', dav);
  app.route('/remote.php/dav/uploads/:user', davChunk);
}
type C = Context<AppEnv>;

/** Nextcloud 形状的前缀 (user 段随意, 原样回给客户端) */
const NC = /^\/remote\.php\/dav\/files\/[^/]+/;
/** 本次请求的前缀: /dav 或 /remote.php/dav/files/<user>; href 要用同一个, 客户端按它算相对路径 */
const prefixOf = (c: C) => NC.exec(new URL(c.req.url).pathname)?.[0] ?? '/dav';
/** 没设 DAV_QUOTA_GB 时报告的总容量: TG 不限容量, 报 1 PiB, 客户端显示的剩余空间就是它减已用 */
const DAV_UNLIMITED = 2 ** 50;
const rel = (c: C) => decodeURIComponent(new URL(c.req.url).pathname.slice(prefixOf(c).length) || '/');

async function nodeAt(c: C, path: string) {
  const p = c.get('principal');
  return resolvePath(c.env, p.rootId, path);
}

function parentAndName(path: string) {
  const segs = splitPath(path);
  const name = segs.pop() ?? '';
  return { parent: '/' + segs.join('/'), name };
}

/** Destination 头 → 相对路径; 两种前缀都认 */
function destPath(c: C): string {
  const d = c.req.header('Destination');
  if (!d) throw new HttpError(400, 'Destination header required');
  const p = new URL(d, c.req.url).pathname;
  const m = NC.exec(p)?.[0] ?? (p === '/dav' || p.startsWith('/dav/') ? '/dav' : null);
  if (!m) throw new HttpError(502, 'Destination outside /dav');
  return decodeURIComponent(p.slice(m.length) || '/');
}

dav.options('/*', (c) =>
  c.body(null, 200, { DAV: '1, 2', Allow: 'OPTIONS, PROPFIND, PROPPATCH, PATCH, GET, HEAD, PUT, MKCOL, DELETE, MOVE, COPY, LOCK, UNLOCK', 'MS-Author-Via': 'DAV' }),
);

dav.on('PROPFIND', '/*', requireScope('read'), async (c) => {
  const path = rel(c);
  const node = await nodeAt(c, path);
  if (!node) return c.body(null, 404);
  const depth = c.req.header('Depth') ?? '1';
  // 整棵树一次列出来行读不封顶, 按 RFC 4918 9.1 拒绝, 客户端会退回逐级 Depth: 1
  if (depth.toLowerCase() === 'infinity') {
    return c.body(`<?xml version="1.0" encoding="utf-8"?>\n<D:error xmlns:D="DAV:"><D:propfind-finite-depth/></D:error>`, 403, {
      'Content-Type': 'application/xml; charset=utf-8',
    });
  }
  // RFC 4331 配额属性不属于 allprop, 只有请求体里点名要了才算 (rclone about, Finder, Windows 资源管理器会要)
  const body = c.req.header('Content-Length') === '0' ? '' : await c.req.text().catch(() => '');
  // 校验和: allprop (空请求体) 或点名要 oc:checksums (rclone vendor=nextcloud / owncloud) 时才 JOIN blobs, Finder 等不付这份行读
  const wantSums = !body.trim() || /checksums/i.test(body);
  const selfSums = wantSums && node.kind === 'file' && node.blob_id ? await blobSums(c.env, node.blob_id) : undefined;
  const parts = [propXml(node, hrefOf(prefixOf(c), path, node.kind === 'dir'), selfSums)];
  if (node.kind === 'dir' && /quota-(used|available)-bytes/.test(body)) {
    const used = await usedBytes(c.env, c.get('principal').rootId);
    const total = num(c.env.DAV_QUOTA_GB, 0) * 1024 ** 3 || DAV_UNLIMITED;
    parts[0] = parts[0].replace('</D:prop>', `<D:quota-used-bytes>${used}</D:quota-used-bytes><D:quota-available-bytes>${Math.max(0, total - used)}</D:quota-available-bytes></D:prop>`);
  }
  if (node.kind === 'dir' && depth !== '0') {
    const base = path.endsWith('/') ? path : path + '/';
    if (wantSums) {
      for (const ch of await listChildrenSums(c.env, node.id)) parts.push(propXml(ch, hrefOf(prefixOf(c), base + ch.name, ch.kind === 'dir'), { sha256: ch.b_sha256, sha1: ch.b_sha1 }));
    } else {
      for (const ch of await listChildren(c.env, node.id)) parts.push(propXml(ch, hrefOf(prefixOf(c), base + ch.name, ch.kind === 'dir')));
    }
  }
  return c.body(`<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:" xmlns:oc="http://owncloud.org/ns">${parts.join('')}</D:multistatus>`, 207, {
    'Content-Type': 'application/xml; charset=utf-8',
  });
});

/** 一个 blob 的校验和: 主键读 1 行 */
async function blobSums(env: Env, blobId: string): Promise<Sums> {
  return (await env.DB.prepare('SELECT sha256, sha1 FROM blobs WHERE id = ?').bind(blobId).first<Sums>()) ?? {};
}

/** 列目录并带上校验和: 一条 LEFT JOIN, 行读 = 子项数 (索引) + 文件数 (blobs 主键), 不超过 2 倍子项数 */
async function listChildrenSums(env: Env, parentId: string) {
  const r = await env.DB.prepare(
    'SELECT n.*, b.sha256 AS b_sha256, b.sha1 AS b_sha1 FROM nodes n LEFT JOIN blobs b ON b.id = n.blob_id WHERE n.parent_id = ? AND n.deleted_at IS NULL',
  ).bind(parentId).all<NodeRow & { b_sha256: string | null; b_sha1: string | null }>();
  return r.results.sort(byKindName);
}

/** nextcloud 扩展: rclone 上传后若 PROPFIND 没拿到哈希会发 PATCH + X-Recalculate-Hash; 服务端不重算, 有存就回存的 */
dav.patch('/*', requireScope('write'), async (c) => {
  const node = await nodeAt(c, rel(c));
  if (!node) return c.body(null, 404);
  if (node.kind !== 'file' || !c.req.header('X-Recalculate-Hash')) return c.body(null, 405);
  const s = node.blob_id === 'empty' ? EMPTY_SUMS : await blobSums(c.env, node.blob_id!);
  return c.body(null, 204, s.sha1 ? { 'OC-Checksum': `SHA1:${s.sha1}` } : {});
});

dav.on('PROPPATCH', '/*', requireScope('write'), async (c) => {
  const path = rel(c);
  const node = await nodeAt(c, path);
  if (!node) return c.body(null, 404);
  // 只真正保存修改时间, 其他属性照旧假装成功 (Windows 写文件后会设一串 Win32 属性)
  const ms = proppatchMtime(await c.req.text().catch(() => ''));
  if (ms !== null && node.id !== c.get('principal').rootId) {
    await c.env.DB.prepare('UPDATE nodes SET mtime = ? WHERE id = ?').bind(ms, node.id).run();
    forgetNode(node.id);
  }
  return c.body(
    `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:"><D:response><D:href>${esc(hrefOf(prefixOf(c), path, node.kind === 'dir'))}</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`,
    207,
    { 'Content-Type': 'application/xml; charset=utf-8' },
  );
});

dav.on(['GET', 'HEAD'], '/*', requireScope('read'), async (c) => {
  const node = await nodeAt(c, rel(c));
  if (!node) return c.body(null, 404);
  if (node.kind === 'dir') {
    const items = await listChildren(c.env, node.id);
    const html = `<!doctype html><meta charset="utf-8"><h3>${esc(rel(c))}</h3><ul>${items
      .map((i) => `<li><a href="${encodeURIComponent(i.name)}${i.kind === 'dir' ? '/' : ''}">${esc(i.name)}${i.kind === 'dir' ? '/' : ''}</a></li>`)
      .join('')}</ul>`;
    return c.html(html);
  }
  return serveNode(c.env, node, c.req.raw, { waitUntil: (p) => c.executionCtx.waitUntil(p) });
});

dav.put('/*', requireScope('write'), async (c) => {
  const p = c.get('principal');
  const { parent, name } = parentAndName(rel(c));
  const dir = await resolvePath(c.env, p.rootId, parent);
  if (!dir || dir.kind !== 'dir') return c.body(null, 409);
  let len = Number(c.req.header('Content-Length') ?? NaN);
  let body: ReadableStream<Uint8Array> = c.req.raw.body ?? new ReadableStream({ start: (ctl) => ctl.close() });
  if (!Number.isFinite(len)) {
    // 没有 Content-Length (Transfer-Encoding: chunked, macOS Finder 这样传): 原生一次读入, 只收一片以内
    const max = chunkSizeOf(c.env);
    const tooBig = `PUT without Content-Length is limited to ${max} bytes; send Content-Length, or use chunked upload (rclone vendor=nextcloud, /api/v1/uploads)`;
    // Finder 会带 X-Expected-Entity-Length, 已知超了就不读进内存
    if (Number(c.req.header('X-Expected-Entity-Length') ?? 0) > max) {
      await c.req.raw.body?.cancel().catch(() => {});
      throw new HttpError(413, tooBig);
    }
    const buf = await c.req.arrayBuffer();
    if (buf.byteLength > max) throw new HttpError(413, tooBig);
    len = buf.byteLength;
    body = new Blob([buf]).stream();
  }
  const existed = !!(await childByName(c.env, dir.id, name));
  const mtime = ocMtime(c.req.header('X-OC-Mtime'));
  await uploadStream(c.env, p, { parentId: dir.id, parent: dir, name, size: len, mime: c.req.header('Content-Type') || undefined, overwrite: true, mtime, sha1: ocSha1(c.req.header('OC-Checksum')) }, body);
  return c.body(null, existed ? 204 : 201, mtime !== null ? { 'X-OC-MTime': 'accepted' } : {});
});

dav.on('MKCOL', '/*', requireScope('write'), async (c) => {
  const p = c.get('principal');
  const { parent, name } = parentAndName(rel(c));
  const dir = await resolvePath(c.env, p.rootId, parent);
  if (!dir || dir.kind !== 'dir') return c.body(null, 409);
  if (await childByName(c.env, dir.id, name)) return c.body(null, 405);
  await mkdir(c.env, dir.id, name);
  return c.body(null, 201);
});

dav.delete('/*', requireScope('write'), async (c) => {
  const node = await nodeAt(c, rel(c));
  if (!node) return c.body(null, 404);
  if (node.id === c.get('principal').rootId) return c.body(null, 403);
  await trashNode(c.env, node.id);
  return c.body(null, 204);
});

async function moveOrCopy(c: C, copy: boolean) {
  const p = c.get('principal');
  const src = await nodeAt(c, rel(c));
  if (!src) return c.body(null, 404);
  const { parent, name } = parentAndName(destPath(c));
  const dir = await resolvePath(c.env, p.rootId, parent);
  if (!dir || dir.kind !== 'dir') return c.body(null, 409);
  const overwrite = (c.req.header('Overwrite') ?? 'T').toUpperCase() !== 'F';
  const clash = await childByName(c.env, dir.id, name);
  if (clash && !overwrite) return c.body(null, 412);
  if (copy) {
    if (clash) await trashNode(c.env, clash.id);
    await copyTree(c.env, src, dir.id, name);
  } else {
    await moveNode(c.env, src.id, dir.id, name, overwrite);
  }
  return c.body(null, clash ? 204 : 201);
}

dav.on('MOVE', '/*', requireScope('write'), (c) => moveOrCopy(c, false));
dav.on('COPY', '/*', requireScope('write'), (c) => moveOrCopy(c, true));

// 假锁: Windows / Finder 写文件前一定会 LOCK, 不支持就拒绝写入
dav.on('LOCK', '/*', requireScope('write'), (c) => {
  const token = `opaquelocktoken:${newId(24)}`;
  return c.body(
    `<?xml version="1.0" encoding="utf-8"?>\n<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>infinity</D:depth><D:timeout>Second-3600</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`,
    200,
    { 'Content-Type': 'application/xml; charset=utf-8', 'Lock-Token': `<${token}>` },
);
});
dav.on('UNLOCK', '/*', requireScope('write'), (c) => c.body(null, 204));

