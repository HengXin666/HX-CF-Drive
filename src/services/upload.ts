/**
 * 无状态分片上传: init → chunk × N → commit
 * - init: 校验 + 秒传判断, 返回签名的上传凭证。D1 只读不写
 * - chunk: 请求体流式转发给 TG, 返回签名的分片回执。带令牌时 D1 零读写; 只凭票据时查令牌是否还在 (isolate 内缓存 60 秒)
 * - fold (可选, 大文件): 每凑满一组 PART_SIZE 片, 把回执换成一个签名的聚合回执, 分摊 commit 的验签 CPU
 * - commit: 验签回执和聚合回执, 一次批量写入 blob + node (约 4 行, 含索引); 超过 PART_SIZE 片时清单拆进 blob_parts
 * 上传进度由客户端保存回执来记录, 断点续传只需重传缺的分片。
 */
import type { Env, Principal } from '../env';
import { chunkSizeOf } from '../env';
import {
  activeChannels, type ChunkBody, coolDown, markDead, pickBot, pickChannel, sendChunkStream, TgFatal, TgRateLimit, usableBots,
} from '../drivers/tg';
import { tokenAlive } from '../lib/auth';
import { BodyError, bodyHttpError, ByteReader, pumpBytes } from '../lib/bytes';
import { WarmStop } from '../lib/rt';
import { openJson, sealJson } from '../lib/sign';
import { assertAccess, childByName, getNode, type NodeRow, trashNode } from '../lib/tree';
import { cleanMime, HttpError, newId, now, validName } from '../lib/util';

/** 分片清单中的一项 */
export interface ChunkRef { c: string; m: number; b: string; f: string; s: number }

/** 上传凭证 (签名后交给客户端)  */
export interface Ticket {
  u: string; p: string; n: string; z: number; t: string; h: string | null; o: 0 | 1;
  /** 到期时间 (毫秒, #22 TTL), 没设时省略 */
  e?: number;
  /** 客户端声明的修改时间 (毫秒, #50 WebDAV), 没有时省略 */
  m?: number;
  /** 客户端声明的 SHA1 (#50 WebDAV OC-Checksum), 没有时省略 */
  s1?: string;
  id: string; k: number; c: string; x: number;
}

interface Receipt extends ChunkRef { id: string; i: number }

/** 聚合回执: 第 g 组 (分片 [g*PART_SIZE, ...)) 的清单 JSON 文本, 验签后不用解析 */
interface Fold { id: string; g: number; r: string }

/** 分段大小: 一组/一段 256 片 (约 4.75 GiB), 每段清单约 36 KB */
export const PART_SIZE = 256;

export function partCountOf(chunkCount: number): number {
  return Math.ceil(chunkCount / PART_SIZE);
}

export interface InitInput {
  parentId: string;
  /** 调用方已解析并校验过权限的父目录, 传了就省两次查询 */
  parent?: NodeRow;
  name: string;
  size: number;
  mime?: string;
  sha256?: string;
  overwrite?: boolean;
  /** 到期时间 (毫秒, #22 TTL) */
  expiresAt?: number | null;
  /** 客户端声明的修改时间 (毫秒, #50 WebDAV) */
  mtime?: number | null;
  /** 客户端声明的 SHA1 (#50 WebDAV OC-Checksum), 只存不校验 */
  sha1?: string | null;
}

export type InitResult =
  | { done: true; node: NodeRow }
  | { done: false; ticket: string; chunkSize: number; chunkCount: number };

export const TICKET = 'up';
export const RECEIPT = 'rc';
const FOLD = 'fd';

export function chunkCountOf(size: number, chunkSize: number): number {
  return Math.max(1, Math.ceil(size / chunkSize));
}

export function expectedChunkSize(size: number, chunkSize: number, idx: number): number {
  const n = chunkCountOf(size, chunkSize);
  return idx < n - 1 ? chunkSize : size - chunkSize * (n - 1);
}

export async function initUpload(env: Env, p: Principal, inp: InitInput): Promise<InitResult> {
  const r = await prepareUpload(env, p, inp);
  if (r.done) return r;
  return { done: false, ticket: await sealJson(env.SIGNING_KEY, TICKET, r.t), chunkSize: r.t.k, chunkCount: r.chunkCount };
}

/** 进程内一次性上传用: 不签票据 (同一个请求里签了马上又验, 白花 HMAC + JSON + base64, 冷 isolate 上每样都要首次编译, #25) */
type Prepared = { done: true; node: NodeRow } | { done: false; t: Ticket; chunkCount: number; existed: boolean };

export async function prepareUpload(env: Env, p: Principal, inp: InitInput): Promise<Prepared> {
  if (!validName(inp.name)) throw new HttpError(400, 'invalid name');
  if (!Number.isInteger(inp.size) || inp.size < 0) throw new HttpError(400, 'invalid size');
  const parent = inp.parent ?? (await getNode(env, inp.parentId));
  if (!parent || parent.kind !== 'dir') throw new HttpError(404, 'parent not found');
  if (!inp.parent) await assertAccess(env, p, parent.id);
  const existing = await childByName(env, parent.id, inp.name);
  if (existing && (existing.kind === 'dir' || !inp.overwrite)) throw new HttpError(409, 'target exists');

  const mime = cleanMime(inp.mime, inp.name);
  const sha = inp.sha256 && /^[0-9a-f]{64}$/i.test(inp.sha256) ? inp.sha256.toLowerCase(): null;

  // 秒传: 同哈希同大小的 blob 已存在就直接引用 (走唯一索引, 读 1 行)
  // 空文件: 所有空文件共用一个清单为空的 blob, 不发 TG
  if (inp.size === 0) {
    await env.DB.prepare("INSERT OR IGNORE INTO blobs (id, size, sha256, chunk_size, manifest, ref_count, created_at) VALUES ('empty', 0, NULL, 0, '[]', 0, ?)").bind(now()).run();
    return { done: true, node: await linkNode(env, parent.id, inp.name, 0, mime, 'empty', existing, inp.expiresAt, inp.mtime) };
  }

  // 秒传按上传者隔离 (哈希由客户端声明, 服务端不重算): 只认自己登记的 blob 和管理员登记的 blob,
  // 别的令牌声明一个假哈希最多污染它自己的空间, 见 #8 与 v0.3.1 评审
  if (sha) {
    const blob = await findDedup(env, p, sha, inp.size);
    if (blob) {
      const node = await linkNode(env, parent.id, inp.name, inp.size, mime, blob, existing, inp.expiresAt, inp.mtime);
      return { done: true, node };
    }
  }

  const channels = await activeChannels(env);
  if (!channels.length || !(await usableBots(env)).length) throw new HttpError(503, 'no usable bot or channel', { 'Retry-After': '60' });
  const chunkSize = chunkSizeOf(env);
  const blobId = newId(20);
  const t: Ticket = {
    u: p.id, p: parent.id, n: inp.name, z: inp.size, t: mime, h: sha, o: inp.overwrite ? 1 : 0,
    id: blobId, k: chunkSize, c: pickChannel(channels, blobId), x: Math.floor(now() / 1000) + 24 * 3600,
    ...(inp.expiresAt ? { e: inp.expiresAt } : {}),
    ...(inp.mtime ? { m: inp.mtime } : {}),
    ...(inp.sha1 && /^[0-9a-f]{40}$/i.test(inp.sha1) ? { s1: inp.sha1.toLowerCase() } : {}),
  };
  return { done: false, t, chunkCount: chunkCountOf(inp.size, chunkSize), existed: !!existing };
}

/**
 * 找可秒传的 blob。ref_count > 0: 引用归零的 blob 可能正在被清理, 不能再挂上。
 * 自己登记的直接用; 管理员登记的, 受限令牌还要求它在自己根目录下有引用 (否则等于知道哈希就能读别人的文件)。
 */
async function findDedup(env: Env, p: Principal, sha: string, size: number): Promise<string | null> {
  const rows = (await env.DB.prepare(
    "SELECT id, owner FROM blobs WHERE sha256 = ?1 AND size = ?2 AND ref_count > 0 AND owner IN (?3, 'admin')",
  ).bind(sha, size, p.id).all<{ id: string; owner: string }>()).results;
  const own = rows.find((r) => r.owner === p.id);
  if (own) return own.id;
  const adm = rows.find((r) => r.owner === 'admin');
  if (!adm) return null;
  if (p.rootId === 'root' || (await blobVisible(env, p.rootId, adm.id))) return adm.id;
  return null;
}

/** 秒传时可见子树的上限: 超过按不可见处理, 走正常上传 */
const VISIBLE_SCAN_LIMIT = 5000;

/**
 * blob 是否已被 rootId 子树内未删除的节点引用。
 * 向下递归只走未删除的子项 (命中 idx_nodes_parent_name 部分索引), 最多 VISIBLE_SCAN_LIMIT 行。
 */
export async function blobVisible(env: Env, rootId: string, blobId: string): Promise<boolean> {
  const r = await env.DB.prepare(
    `WITH RECURSIVE sub(id, blob_id) AS (
       SELECT id, blob_id FROM nodes WHERE id = ?1 AND deleted_at IS NULL
       UNION ALL
       SELECT n.id, n.blob_id FROM nodes n JOIN sub ON n.parent_id = sub.id WHERE n.deleted_at IS NULL
       LIMIT ${VISIBLE_SCAN_LIMIT}
     ) SELECT COUNT(*) AS total, SUM(blob_id = ?2) AS hit FROM sub`,
  ).bind(rootId, blobId).first<{ total: number; hit: number | null }>();
  if (!r || r.total >= VISIBLE_SCAN_LIMIT) return false;
  return (r.hit ?? 0) > 0;
}

export async function openTicket(env: Env, p: Principal, sealed: string): Promise<Ticket> {
  const t = await verifyTicket(env, sealed);
  if (t.u !== p.id) throw new HttpError(403, 'ticket belongs to another token');
  return t;
}

async function verifyTicket(env: Env, sealed: string): Promise<Ticket> {
  const t = await openJson<Ticket>(env.SIGNING_KEY, TICKET, sealed);
  if (!t || t.x < now() / 1000) throw new HttpError(400, 'bad or expired upload ticket');
  return t;
}

/**
 * 只凭票据传分片 (不带 Authorization): 票据本身是 HMAC 签过的 24 小时凭证, 只能往这一个上传里写字节,
 * 不能 commit (commit 仍要令牌)。签发它的令牌被吊销或过期后立即作废 (tokenAlive 60 秒缓存)。
 * 给手机这类不该持有 Drive 令牌的客户端直传用, 见 docs/INTEGRATION.md。
 */
export async function openTicketBare(env: Env, sealed: string): Promise<Ticket> {
  const t = await verifyTicket(env, sealed);
  if (!(await tokenAlive(env, t.u))) throw new HttpError(403, 'ticket token revoked');
  return t;
}

/**
 * 上传一个分片, 只尝试一次: 遇到 TG 限流直接回 429 + Retry-After, 由客户端重试 (下次会换 Bot)。
 * 不在 Worker 里等待或缓冲, 请求体流式直通 TG。
 * 请求体那一侧的失败 (客户端断开, 比声明的短) 回 400, 不冷却 Bot: 以前一律冷却 30 秒,
 * 单 Bot 部署上一个慢链路客户端断线就让所有上传 429 半分钟 (#25)
 */
export async function putChunk(env: Env, t: Ticket, idx: number, body: ChunkBody, len: number): Promise<string> {
  return sealJson(env.SIGNING_KEY, RECEIPT, await sendChunk(env, t, idx, body, len));
}

/**
 * 第 idx 片发到哪个频道: 从票据里的频道 (第 0 片) 起在活跃频道里轮转。
 * TG 限制 Bot 每个群/频道每分钟约 20 条, 以前整个文件只进一个频道, 大文件并发上传卡在这 20 片/分 (约 380 MiB/分);
 * 轮转后 N 个频道就是 N 倍。清单本来就按片记频道 (ChunkRef.c), 读取 / 删除 / 清扫都不用改 (#25)。
 * 票据里的频道已不再活跃 (改成只读等) 时整份文件仍用它, 和以前一样。
 */
export function chunkChannel(channels: string[], first: string, idx: number): string {
  const p = channels.indexOf(first);
  return p < 0 ? first : channels[(p + idx) % channels.length];
}

/** 发一片, 返回未签名的回执 (进程内直接用, 对外由 putChunk 签名) */
export async function sendChunk(env: Env, t: Ticket, idx: number, body: ChunkBody, len: number): Promise<Receipt> {
  const count = chunkCountOf(t.z, t.k);
  if (!Number.isInteger(idx) || idx < 0 || idx >= count) throw new HttpError(400, 'chunk index out of range');
  const want = expectedChunkSize(t.z, t.k, idx);
  if (len !== want) throw new HttpError(400, `chunk ${idx} must be ${want} bytes, got ${len}`);
  const ref = await sendPiece(env, (chs) => chunkChannel(chs, t.c, idx), `${t.id}:${idx}`, `${t.id}.${String(idx).padStart(5, '0')}.bin`, body, want);
  return { id: t.id, i: idx, ...ref };
}

/** 把恰好 len 字节发成一条 TG 消息, 返回清单项。chanOf 从活跃频道里选这一片的频道 (WebDAV 分块上传也用) */
export async function sendPiece(
  env: Env, chanOf: (channels: string[]) => string, botKey: string, filename: string, body: ChunkBody, len: number,
): Promise<ChunkRef> {
  const bots = await usableBots(env);
  if (!bots.length) throw new HttpError(429, 'all bots cooling down', { 'Retry-After': '30' });
  const bot = pickBot(bots, botKey);
  const chs = await activeChannels(env);
  if (!chs.length) throw new HttpError(503, 'no usable bot or channel', { 'Retry-After': '60' });
  const chat = chanOf(chs);
  try {
    const r = await sendChunkStream(bot, chat, body, len, filename);
    return { c: chat, m: r.messageId, b: bot.id, f: r.fileId, s: len };
  } catch (e) {
    return failSend(env, bots, bot, e);
  }
}

/** 发送失败: 分清是客户端 (400) / TG 限流 (429, 冷却这个 Bot) / Bot 被撤销 (503) / 其他 (502) */
async function failSend(env: Env, bots: { id: string }[], bot: { id: string }, e: unknown): Promise<never> {
  if (e instanceof WarmStop) throw e;
    if (e instanceof BodyError) throw bodyHttpError(e);
    if (e instanceof TgRateLimit) {
      coolDown(bot.id, Math.ceil(e.retryAfterSec * 1200));
      const others = bots.length > 1 ? 1 : e.retryAfterSec;
      throw new HttpError(429, 'telegram rate limited', { 'Retry-After': String(others) });
    }
    if (e instanceof TgFatal) {
      await markDead(env, bot.id, e.message);
      throw new HttpError(503, 'bot revoked, retry', { 'Retry-After': '1' });
    }
    coolDown(bot.id, 30_000);
    // 上游原始错误只记日志
    console.error('telegram upload failed', bot.id, e);
  throw new HttpError(502, 'telegram upload failed, retry', { 'Retry-After': '5' });
}

/**
 * 把一组回执折叠成聚合回执 (#12)。必须是完整的一组: 第 g 组的全部分片, 最后一组可以不足 PART_SIZE。
 * 每次只验一组 (最多 256 次 HMAC), 把 commit 的 CPU 摊到上传过程中。
 */
export async function foldReceipts(env: Env, t: Ticket, receipts: string[]): Promise<string> {
  const count = chunkCountOf(t.z, t.k);
  if (!Array.isArray(receipts) || !receipts.length || receipts.length > PART_SIZE) throw new HttpError(400, 'fold needs 1..256 receipts');
  let g = -1;
  const refs: (ChunkRef | undefined)[] = [];
  for (const s of receipts) {
    const r = await openJson<Receipt>(env.SIGNING_KEY, RECEIPT, s);
    if (!r || r.id !== t.id || r.i < 0 || r.i >= count) throw new HttpError(400, 'bad receipt');
    const rg = Math.floor(r.i / PART_SIZE);
    if (g === -1) g = rg;
    if (rg !== g) throw new HttpError(400, 'receipts span more than one group');
    refs[r.i - g * PART_SIZE] = { c: r.c, m: r.m, b: r.b, f: r.f, s: r.s };
  }
  const size = Math.min(PART_SIZE, count - g * PART_SIZE);
  const missing: number[] = [];
  for (let i = 0; i < size && missing.length < 50; i++) if (!refs[i]) missing.push(g * PART_SIZE + i);
  if (missing.length) throw new HttpError(400, `missing chunks: ${missing.join(',')}`);
  const f: Fold = { id: t.id, g, r: JSON.stringify(refs.slice(0, size)) };
  return sealJson(env.SIGNING_KEY, FOLD, f);
}

/**
 * 验签回执和聚合回执, 写入 blob + node。回执不全时返回缺失的分片号。
 * 聚合回执只验一次 HMAC, 不解析里面的清单; 零散回执按组拼成清单文本。
 */
export async function commitUpload(env: Env, t: Ticket, receipts: string[], folds: string[] = []): Promise<NodeRow> {
  const count = chunkCountOf(t.z, t.k);
  const parts = partCountOf(count);
  const texts: (string | undefined)[] = new Array(parts);
  for (const s of folds) {
    const f = await openJson<Fold>(env.SIGNING_KEY, FOLD, s);
    if (!f || f.id !== t.id || !Number.isInteger(f.g) || f.g < 0 || f.g >= parts) throw new HttpError(400, 'bad fold');
    texts[f.g] = f.r;
  }
  const loose = new Map<number, (ChunkRef | undefined)[]>();
  for (const s of receipts) {
    const r = await openJson<Receipt>(env.SIGNING_KEY, RECEIPT, s);
    if (!r || r.id !== t.id || r.i < 0 || r.i >= count) throw new HttpError(400, 'bad receipt');
    const g = Math.floor(r.i / PART_SIZE);
    if (texts[g] !== undefined) continue; // 这一组已经折叠过
    let l = loose.get(g);
    if (!l) loose.set(g, (l = []));
    l[r.i - g * PART_SIZE] = { c: r.c, m: r.m, b: r.b, f: r.f, s: r.s };
  }
  const missing: number[] = [];
  for (let g = 0; g < parts && missing.length < 50; g++) {
    if (texts[g] !== undefined) continue;
    const l = loose.get(g) ?? [];
    const size = Math.min(PART_SIZE, count - g * PART_SIZE);
    for (let i = 0; i < size && missing.length < 50; i++) if (!l[i]) missing.push(g * PART_SIZE + i);
    if (!missing.length) texts[g] = JSON.stringify(l.slice(0, size));
  }
  if (missing.length) throw new HttpError(400, `missing chunks: ${missing.join(',')}`);
  return writeCommit(env, t, texts as string[]);
}

/** 进程内一次性上传: 回执是自己刚拿到的, 不用验签, 按顺序直接拼清单 */
function commitRefs(env: Env, t: Ticket, rcs: Receipt[]): Promise<NodeRow> {
  return commitChunkRefs(env, t, rcs.map((r) => ({ c: r.c, m: r.m, b: r.b, f: r.f, s: r.s })));
}

/** 按顺序排好的清单直接落库: 清单来自服务端自己 (进程内回执, WebDAV 分块上传的 upload_parts), 不用验签 */
export function commitChunkRefs(env: Env, t: Ticket, refs: ChunkRef[]): Promise<NodeRow> {
  const texts: string[] = [];
  for (let g = 0; g * PART_SIZE < refs.length; g++) texts.push(JSON.stringify(refs.slice(g * PART_SIZE, (g + 1) * PART_SIZE)));
  return writeCommit(env, t, texts);
}

/** 写入 blob (+ 分段) + node。texts[g] 是第 g 段的清单 JSON 文本 */
async function writeCommit(env: Env, t: Ticket, texts: string[]): Promise<NodeRow> {
  const parts = texts.length;
  const existing = await childByName(env, t.p, t.n);
  if (existing && (existing.kind === 'dir' || !t.o)) throw new HttpError(409, 'target exists');
  if (existing) await trashNode(env, existing.id);

  // ≤ 1 段: 清单一行, 和以前一样; 多段: blobs.manifest 只存段数, 每段一行进 blob_parts
  const manifest = parts === 1 ? texts[0] : JSON.stringify({ parts });
  const partStmts = parts === 1 ? [] : texts.map((txt, g) =>
    env.DB.prepare('INSERT INTO blob_parts (blob_id, idx, refs) VALUES (?, ?, ?)').bind(t.id, g, txt));
  const id = newId();
  const ts = now();
  const nodeStmt = env.DB.prepare(
    `INSERT INTO nodes (id, parent_id, name, kind, size, mime, blob_id, created_at, updated_at, expires_at, mtime) VALUES (?, ?, ?, 'file', ?, ?, ?, ?, ?, ?, ?)`,
).bind(id, t.p, t.n, t.z, t.t, t.id, ts, ts, t.e ?? null, t.m ?? null);
  const blobSql = 'INSERT INTO blobs (id, size, sha256, chunk_size, manifest, ref_count, created_at, owner, sha1) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)';
  const owner = t.h ? t.u : null;
  try {
    await env.DB.batch([env.DB.prepare(blobSql).bind(t.id, t.z, t.h, t.k, manifest, ts, owner, t.s1 ?? null), ...partStmts, nodeStmt]);
  } catch (e) {
    // 同一张凭证提交两次: blob 主键已存在
    if (/blobs\.id/i.test(String(e))) throw new HttpError(409, 'upload already committed');
    // 同一上传者并发上传了同一内容, 撞了哈希唯一索引: 放弃哈希, 照样可用
    if (!t.h || !/UNIQUE/i.test(String(e))) throw e;
    await env.DB.batch([env.DB.prepare(blobSql).bind(t.id, t.z, null, t.k, manifest, ts, null, t.s1 ?? null), ...partStmts, nodeStmt]);
  }
  return { id, parent_id: t.p, name: t.n, kind: 'file', size: t.z, mime: t.t, blob_id: t.id, created_at: ts, updated_at: ts, deleted_at: null, expires_at: t.e ?? null, mtime: t.m ?? null };
}

/** 秒传或复制时: 新建节点并给 blob 加引用 */
async function linkNode(env: Env, parentId: string, name: string, size: number, mime: string, blobId: string, existing: NodeRow | null, expiresAt?: number | null, mtime?: number | null): Promise<NodeRow> {
  if (existing) await trashNode(env, existing.id);
  const t = now();
  const id = newId();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO nodes (id, parent_id, name, kind, size, mime, blob_id, created_at, updated_at, expires_at, mtime) VALUES (?, ?, ?, 'file', ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, parentId, name, size, mime, blobId, t, t, expiresAt ?? null, mtime ?? null),
    env.DB.prepare('UPDATE blobs SET ref_count = ref_count + 1 WHERE id = ?').bind(blobId),
  ]);
  return { id, parent_id: parentId, name, kind: 'file', size, mime, blob_id: blobId, created_at: t, updated_at: t, deleted_at: null, expires_at: expiresAt ?? null, mtime: mtime ?? null };
}

/**
 * 服务端一次性上传 (表单, 原始 body, WebDAV PUT)。
 * 只有 1 片时请求体原生直通 TG (JS 不碰字节); 多片时按 1 MiB 块读, 每片写够字节数就换下一片 (#25)。
 * 限流时无法重放已消费的流, 直接把 429 返回给客户端。
 */
export async function uploadStream(
  env: Env, p: Principal, inp: InitInput, stream: ReadableStream<Uint8Array> | ByteReader,
): Promise<NodeRow> {
  const init = await prepareUpload(env, p, inp);
  if (init.done) {
    if (stream instanceof ByteReader) stream.release();
    else await stream.cancel().catch(() => {});
    return init.node;
  }
  // 票据和回执都留在进程内, 不签名也不验签 (#25)
  const t = init.t;
  const receipts: Receipt[] = [];
  if (init.chunkCount === 1 && !(stream instanceof ByteReader)) {
    receipts.push(await sendChunk(env, t, 0, stream, t.z));
  } else {
    const src = stream instanceof ByteReader ? stream : new ByteReader(stream);
    for (let i = 0; i < init.chunkCount; i++) {
      const len = expectedChunkSize(t.z, t.k, i);
      receipts.push(await sendChunk(env, t, i, (w) => pumpBytes(src, len, w), len));
    }
    if (!(stream instanceof ByteReader)) src.release();
  }
  return commitRefs(env, t, receipts);
}

// ---------- multipart/form-data, 不用 formData() (#25) ----------
// formData() 把整个请求体读进内存再解析, CPU 随文件大小线性涨 (实测 4 MiB 132 ms, 12 MiB 139 ms)。
// 这里整个表单一次读进内存 (readAtLeast, 1 次 JS 迭代), 用 indexOf (下面) 找分隔线, 支持多个文件。
// 表单限制在 MULTIPART_MAX 以内: 找分隔线要在 JS 里扫一遍字节, 冷 isolate 上 6 MiB 就要 25~41 ms,
// 超过 Free 计划每请求 10 ms。更大的文件用原始 body (?name=, curl --data-binary) 或分片上传, 它们 JS 不碰字节。

export const MULTIPART_MAX = 1024 * 1024;
export const MULTIPART_TOO_LARGE = `multipart/form-data is limited to one chunk (19 MiB; ${MULTIPART_MAX} bytes without Content-Length); use chunked upload (/api/v1/uploads) for larger files`;

export interface FormFile { name: string; type: string; size: number; data: ByteReader }

const enc = new TextEncoder();
const dec = new TextDecoder();

export function multipartBoundary(ct: string): string {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(ct);
  const b = m?.[1] ?? m?.[2];
  if (!b || b.length > 200) throw new HttpError(400, 'bad multipart boundary');
  return b;
}

/**
 * 在字节里找 needle (分隔线), Boyer-Moore-Horspool: 每次看窗口最后一个字节, 不匹配就按表跳过,
 * 随机数据平均一次跳过约 needle 长度 (curl / 浏览器 / PicGo 的分隔线 40~54 字节), 12 MiB 约 30 万次循环。
 * 不用 nodejs_compat 的 Buffer.indexOf (JS polyfill, 新 isolate 首次使用要初始化), 也不逐个首字节候选比较 (#25)
 */
const shiftCache = new WeakMap<Uint8Array, Int32Array>();
export function indexOf(hay: Uint8Array, needle: Uint8Array, from = 0): number {
  const m = needle.length;
  let shift = shiftCache.get(needle);
  if (!shift) {
    shift = new Int32Array(256).fill(m);
    for (let k = 0; k < m - 1; k++) shift[needle[k]] = m - 1 - k;
    shiftCache.set(needle, shift);
  }
  const lastB = needle[m - 1];
  const end = hay.length - m;
  for (let i = from; i <= end; i += shift[hay[i + m - 1]]) {
    if (hay[i + m - 1] !== lastB) continue;
    let k = m - 2;
    while (k >= 0 && hay[i + k] === needle[k]) k--;
    if (k < 0) return i;
  }
  return -1;
}

/** 解析一个字段的头 (Content-Disposition, Content-Type) */
function partHeaders(raw: string): { field: string; filename: string | null; type: string } {
  const cd = /content-disposition:([^\r\n]*)/i.exec(raw)?.[1] ?? '';
  const fn = /filename\*=UTF-8''([^;\r\n]+)/i.exec(cd) ?? /filename="([^"]*)"/i.exec(cd) ?? /filename=([^;\s]+)/i.exec(cd);
  let filename: string | null = null;
  if (fn) { try { filename = /filename\*/i.test(fn[0]) ? decodeURIComponent(fn[1]) : fn[1]; } catch { filename = fn[1]; } }
  return {
    field: /name="([^"]*)"/i.exec(cd.replace(/filename[^;]*/gi, ''))?.[1] ?? '',
    filename,
    type: /content-type:\s*([^\r\n]*)/i.exec(raw)?.[1].trim() ?? '',
  };
}

/** 整个表单在内存里: 按分隔线切出所有文件 (视图, 不复制) */
export function parseMultipart(body: Uint8Array, boundary: string): { name: string; type: string; data: Uint8Array }[] {
  const delim = enc.encode(`--${boundary}`);
  const crlf2 = enc.encode('\r\n\r\n');
  const next = enc.encode(`\r\n--${boundary}`);
  const out: { name: string; type: string; data: Uint8Array }[] = [];
  let pos = indexOf(body, delim);
  if (pos < 0) throw new HttpError(400, 'bad multipart body');
  for (;;) {
    pos += delim.length;
    if (body[pos] === 45 && body[pos + 1] === 45) break; // "--": 结尾
    const he = indexOf(body, crlf2, pos);
    if (he < 0) throw new HttpError(400, 'bad multipart body');
    const h = partHeaders(dec.decode(body.subarray(pos, he)));
    const start = he + 4;
    const end = indexOf(body, next, start);
    if (end < 0) throw new HttpError(400, 'bad multipart body');
    if (h.filename !== null) out.push({ name: h.filename, type: h.type, data: body.subarray(start, end) });
    pos = end + 2;
  }
  return out;
}

/**
 * 读出表单里的所有文件。len 是 Content-Length (没有时传 NaN: 最多读 MULTIPART_MAX + 1 字节, 超过就 413)。
 */
export async function openMultipart(stream: ReadableStream<Uint8Array>, ct: string, len: number): Promise<FormFile[]> {
  const boundary = multipartBoundary(ct);
  const known = Number.isFinite(len);
  if (known && len > MULTIPART_MAX) throw new HttpError(413, MULTIPART_TOO_LARGE);
  const br = new ByteReader(stream);
  let body: Uint8Array;
  try {
    body = await br.read(known ? len : MULTIPART_MAX + 1);
  } catch (e) {
    await br.cancel();
    if (e instanceof BodyError) throw bodyHttpError(e);
    throw e;
  }
  if (body.length > MULTIPART_MAX) { await br.cancel(); throw new HttpError(413, MULTIPART_TOO_LARGE); }
  br.release();
  if (known && body.length < len) throw new HttpError(400, 'body shorter than declared size');
  return parseMultipart(body, boundary).map((f) => ({ name: f.name, type: f.type, size: f.data.length, data: new ByteReader(null, f.data) }));
}

// ---------- multipart 原样直通 (review #25) ----------
// 300 KB 的表单走上面的解析时, 整个表单要读进 JS、找分隔线、再写回去, 新 isolate 上 p99 10~13 ms。
// 大于 FORM_PASS_MIN 的表单改成: 只读开头 (找到第一个文件字段的头), 把客户端的表单原样转给 TG ——
// 用它自己的分隔线, 换上我们的字段和 document 头, 后面的字节 (文件其余部分 + 它自己的结尾) 原生直通, 不进 JS。
// 文件大小用 TG 回的 file_size。代价: 这种表单只取第一个文件 (图床工具都是一次一个文件)。

/** 小于等于它的表单还走上面的解析 (可以多个文件; 字节少, 解析便宜) */
export const FORM_PASS_MIN = 64 * 1024;
/** 只在开头这么多字节里找第一个文件字段的头 */
const FORM_HEAD_MAX = 16 * 1024;

export async function uploadFormPass(
  env: Env, p: Principal, inp: Omit<InitInput, 'name' | 'size' | 'mime'> & { rename?: (name: string) => string },
  stream: ReadableStream<Uint8Array>, ct: string, len: number,
): Promise<NodeRow> {
  const boundary = multipartBoundary(ct);
  const br = new ByteReader(stream);
  let head: Uint8Array;
  try {
    head = await br.read(Math.min(len, FORM_HEAD_MAX));
  } catch (e) {
    await br.cancel();
    if (e instanceof BodyError) throw bodyHttpError(e);
    throw e;
  }
  const fail = async (status: number, msg: string): Promise<never> => { await br.cancel(); throw new HttpError(status, msg); };
  if (head.length < Math.min(len, FORM_HEAD_MAX)) return fail(400, 'body shorter than declared size');
  const delim = enc.encode(`--${boundary}`);
  const crlf2 = enc.encode('\r\n\r\n');
  const next = enc.encode(`\r\n--${boundary}`);
  let pos = indexOf(head, delim);
  if (pos < 0) return fail(400, 'bad multipart body');
  let file: { name: string; type: string; start: number } | null = null;
  for (;;) {
    pos += delim.length;
    if (head[pos] === 45 && head[pos + 1] === 45) break; // "--": 结尾
    const he = indexOf(head, crlf2, pos);
    if (he < 0) return fail(400, `multipart part header not within the first ${FORM_HEAD_MAX} bytes`);
    const h = partHeaders(dec.decode(head.subarray(pos, he)));
    if (h.filename !== null) { file = { name: h.filename, type: h.type, start: he + 4 }; break; }
    // 文件前面的普通字段 (要在开头这段里结束)
    const end = indexOf(head, next, he + 4);
    if (end < 0) return fail(400, `multipart field before the file is too large`);
    pos = end + 2;
  }
  if (!file) return fail(400, 'no file');
  br.release();
  const lead = head.subarray(file.start);
  const restLen = len - head.length;
  // 文件大小的上限: 去掉最短的结尾 "\r\n--分隔线--"
  const max = lead.length + restLen - (boundary.length + 6);
  if (max > chunkSizeOf(env)) { await stream.cancel().catch(() => {}); throw new HttpError(413, MULTIPART_TOO_LARGE); }
  const name = inp.rename ? inp.rename(file.name) : file.name;
  const init = await prepareUpload(env, p, { ...inp, name, size: Math.max(1, max), mime: file.type || undefined });
  if (init.done) { await stream.cancel().catch(() => {}); return init.node; }
  const t = init.t;
  const bots = await usableBots(env);
  if (!bots.length) { await stream.cancel().catch(() => {}); throw new HttpError(429, 'all bots cooling down', { 'Retry-After': '30' }); }
  const bot = pickBot(bots, `${t.id}:0`);
  const chat = chunkChannel(await activeChannels(env), t.c, 0);
  let r: Awaited<ReturnType<typeof sendChunkStream>>;
  try {
    r = await sendChunkStream(bot, chat, stream, restLen, `${t.id}.00000.bin`, { boundary, lead });
  } catch (e) {
    return failSend(env, bots, bot, e);
  }
  // 没回大小, 或比表单里能装下的还大: 表单不对。文件后面还剩一截 (结尾分隔线之外还有别的字段或文件): 后面的已经跟着发给 TG 丢掉了,
  // 不能静默只存第一个, 报错让客户端改用小表单 / 原始 body。两种情况那条消息都留给孤儿清扫
  if (!r.fileSize || r.fileSize > max) throw new HttpError(400, 'bad multipart body');
  if (max - r.fileSize > 64) throw new HttpError(400, `multipart over ${FORM_PASS_MIN} bytes must contain exactly one file and nothing after it; send each file separately or as a raw body`);
  t.z = r.fileSize;
  return commitRefs(env, t, [{ id: t.id, i: 0, c: chat, m: r.messageId, b: bot.id, f: r.fileId, s: r.fileSize }]);
}
