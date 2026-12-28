/**
 * WebDAV 分块上传 (#50): Nextcloud chunking v2 的子集, 让 rclone (vendor=nextcloud) 绕过 CF 单请求 100 MB 上限。
 * 挂在 /remote.php/dav/uploads/:user, user 随意, 认证同 /dav (Basic, 密码 = 令牌)。
 * - MKCOL <id>         建会话: 不写 D1 (会话就是 upload_parts 里这个 id 的行)
 * - PUT <id>/<块名>    一块原生直通 TG 成为一片, 回执写 upload_parts 1 行。块名: rclone 的 <起>-<止> (偏移), 或 v2 的 1..10000
 * - PROPFIND <id>      列出已收到的块 (续传用)
 * - MOVE <id>/.file    Destination 指向 /remote.php/dav/files/<user>/... 或 /dav/...: 读出全部回执, 校验连续与块大小一致, 写 blob + node
 * - DELETE <id>        放弃: 删行, TG 里的片交给孤儿清扫
 * 回执超过 24 小时作废 (孤儿清扫只删 25 小时前的消息, 留 1 小时余量), 维护任务删残留行。
 */
import { Hono, type Context } from 'hono';
import type { AppEnv, Env } from '../env';
import { chunkSizeOf } from '../env';
import { pickChannel } from '../drivers/tg';
import { requireScope } from '../lib/auth';
import { resolvePath } from '../lib/tree';
import { HttpError, now } from '../lib/util';
import { PART_TTL } from '../services/sweep';
import { chunkChannel, type ChunkRef, commitChunkRefs, prepareUpload, sendPiece } from '../services/upload';
import { esc, ocMtime, ocSha1 } from './davXml';

export const davChunk = new Hono<AppEnv>();
type C = Context<AppEnv>;

const MAX_PARTS = 10_000;
const UP = /^\/remote\.php\/dav\/uploads\/[^/]+/;
const FILES = /^\/remote\.php\/dav\/files\/[^/]+/;

/** 请求路径 → [会话 id, 块名?] */
function segs(c: C): string[] {
  const rest = new URL(c.req.url).pathname.replace(UP, '');
  let out: string[];
  try { out = rest.split('/').filter(Boolean).map((s) => decodeURIComponent(s)); } catch { throw new HttpError(400, 'bad upload path'); }
  if (!out.length || out.length > 2 || !/^[\w.-]{1,128}$/.test(out[0]) || out[0].startsWith('.')) throw new HttpError(400, 'bad upload id');
  return out;
}

const hint = (max: number) => `chunk must be 1..${max} bytes and all chunks but the last the same size; set --webdav-nextcloud-chunk-size 19Mi or smaller (rclone)`;

davChunk.options('/*', (c) => c.body(null, 200, { DAV: '1, 2', Allow: 'OPTIONS, MKCOL, PUT, PROPFIND, MOVE, DELETE' }));
davChunk.use('/*', requireScope('write'));

davChunk.on('MKCOL', '/*', (c) => {
  if (segs(c).length !== 1) return c.body(null, 409);
  return c.body(null, 201);
});

davChunk.delete('/*', async (c) => {
  const [id, part] = segs(c);
  if (part) return c.body(null, 405);
  await c.env.DB.prepare('DELETE FROM upload_parts WHERE owner = ? AND upload_id = ?').bind(c.get('principal').id, id).run();
  return c.body(null, 204);
});

/** 块名 → 主键 idx, 偏移 off (序号式为 null), 频道轮转用的序号 */
function parsePart(name: string, len: number): { idx: number; off: number | null; seq: number } {
  const r = /^(\d{1,15})-(\d{1,15})$/.exec(name);
  if (r) {
    const off = Number(r[1]);
    if (Number(r[2]) - off + 1 !== len) throw new HttpError(400, `chunk ${name} must be ${Number(r[2]) - off + 1} bytes, got ${len}`);
    return { idx: off, off, seq: Math.floor(off / len) };
  }
  if (/^\d{1,5}$/.test(name) && Number(name) >= 1 && Number(name) <= MAX_PARTS) return { idx: Number(name), off: null, seq: Number(name) };
  throw new HttpError(400, 'chunk name must be <offset>-<end> or 1..10000');
}

davChunk.put('/*', async (c) => {
  const [id, part] = segs(c);
  if (!part) return c.body(null, 405);
  const len = Number(c.req.header('Content-Length') ?? NaN);
  if (!Number.isFinite(len)) throw new HttpError(411, 'Content-Length required');
  const max = chunkSizeOf(c.env);
  if (len < 1 || len > max) throw new HttpError(400, hint(max));
  const { idx, off, seq } = parsePart(part, len);
  const owner = c.get('principal').id;
  const key = `${owner}:${id}`;
  const body = c.req.raw.body ?? new ReadableStream({ start: (ctl) => ctl.close() });
  const ref = await sendPiece(c.env, (chs) => chunkChannel(chs, pickChannel(chs, key), seq), `${key}:${idx}`, `${id.slice(0, 48)}.${String(seq).padStart(5, '0')}.bin`, body, len);
  // 重传同一块: 覆盖旧回执, 旧的那片成了孤儿, 由清扫删掉
  await c.env.DB.prepare('INSERT OR REPLACE INTO upload_parts (owner, upload_id, idx, off, size, ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(owner, id, idx, off, len, JSON.stringify(ref), now()).run();
  return c.body(null, 201);
});

interface PartRow { idx: number; off: number | null; size: number; ref: string; created_at: number }

async function readParts(env: Env, owner: string, id: string): Promise<PartRow[]> {
  return (await env.DB.prepare('SELECT idx, off, size, ref, created_at FROM upload_parts WHERE owner = ? AND upload_id = ? ORDER BY idx')
    .bind(owner, id).all<PartRow>()).results;
}

davChunk.on('PROPFIND', '/*', async (c) => {
  const [id, part] = segs(c);
  if (part) return c.body(null, 404);
  const rows = await readParts(c.env, c.get('principal').id, id);
  const base = new URL(c.req.url).pathname.replace(/\/+$/, '');
  const items = rows.map((r) => {
    const name = r.off === null ? String(r.idx) : `${String(r.off).padStart(15, '0')}-${String(r.off + r.size - 1).padStart(15, '0')}`;
    return `<D:response><D:href>${esc(`${base}/${name}`)}</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>${r.size}</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  });
  const self = `<D:response><D:href>${esc(base + '/')}</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  return c.body(`<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">${self}${c.req.header('Depth') === '0' ? '' : items.join('')}</D:multistatus>`, 207, {
    'Content-Type': 'application/xml; charset=utf-8',
  });
});

/** 校验块齐全且大小一致, 返回 [块大小, 总大小] */
export function checkParts(rows: PartRow[], max: number): { k: number; total: number } {
  if (rows.length > MAX_PARTS) throw new HttpError(400, `at most ${MAX_PARTS} chunks`);
  const ranged = rows[0].off !== null;
  if (rows.some((r) => (r.off !== null) !== ranged)) throw new HttpError(400, 'mixed chunk naming');
  let total = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (ranged ? r.off !== total : i > 0 && r.idx !== rows[i - 1].idx + 1) throw new HttpError(400, `missing chunk before ${ranged ? `offset ${r.off}` : r.idx}`);
    total += r.size;
  }
  const k = rows[0].size;
  if (rows.some((r, i) => (i < rows.length - 1 ? r.size !== k : r.size > k)) || k > max) throw new HttpError(400, hint(max));
  return { k, total };
}

/** Destination → 相对令牌根的路径; 只认本服务的 /remote.php/dav/files/<user> 与 /dav */
function destRel(c: C): string {
  const d = c.req.header('Destination');
  if (!d) throw new HttpError(400, 'Destination header required');
  const p = new URL(d, c.req.url).pathname;
  const m = FILES.exec(p)?.[0] ?? (p === '/dav' || p.startsWith('/dav/') ? '/dav' : null);
  if (!m) throw new HttpError(502, 'Destination outside /dav');
  return decodeURIComponent(p.slice(m.length) || '/');
}

davChunk.on('MOVE', '/*', async (c) => {
  const [id, part] = segs(c);
  if (part !== '.file') return c.body(null, 405);
  const p = c.get('principal');
  const segsDest = destRel(c).split('/').filter(Boolean);
  const name = segsDest.pop();
  if (!name) return c.body(null, 409);
  const rows = await readParts(c.env, p.id, id);
  if (!rows.length) throw new HttpError(404, 'upload not found');
  const drop = () => c.env.DB.prepare('DELETE FROM upload_parts WHERE owner = ? AND upload_id = ?').bind(p.id, id).run();
  if (rows.some((r) => r.created_at < now() - PART_TTL)) { await drop(); throw new HttpError(400, 'upload session expired (24h), start again'); }
  const { k, total } = checkParts(rows, chunkSizeOf(c.env));
  const want = c.req.header('OC-Total-Length');
  if (want !== undefined && Number(want) !== total) throw new HttpError(400, `OC-Total-Length ${want} != received ${total}`);
  const dir = await resolvePath(c.env, p.rootId, '/' + segsDest.join('/'));
  if (!dir || dir.kind !== 'dir') return c.body(null, 409);
  const mtime = ocMtime(c.req.header('X-OC-Mtime'));
  const init = await prepareUpload(c.env, p, {
    parentId: dir.id, parent: dir, name, size: total, overwrite: true, mtime, sha1: ocSha1(c.req.header('OC-Checksum')),
  });
  if (init.done) { await drop(); return c.body(null, 201); }
  const t = { ...init.t, k };
  const node = await commitChunkRefs(c.env, t, rows.map((r) => JSON.parse(r.ref) as ChunkRef));
  await drop();
  return c.body(null, init.existed ? 204 : 201, {
    ETag: `"${node.blob_id}"`, 'OC-ETag': `"${node.blob_id}"`, ...(mtime !== null ? { 'X-OC-MTime': 'accepted' } : {}),
  });
});
