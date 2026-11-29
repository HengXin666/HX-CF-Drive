/**
 * URL 远程上传 (#22 P2-9): Worker 去 fetch 远程地址, 按分片大小流式切开写进 TG, 内容不落地、不缓冲。
 *
 * 有界设计 (CF 免费计划: 每请求 50 个子请求, CPU 10 ms):
 * - 一次请求只写 1 片, 而且远程的响应体正好是这一片, 原生 pipeTo 直通 TG, 字节不进 JS (#25 review:
 *   以前一次写 3 片要在 JS 里按块切, 约 1.2 ms/MB, 57 MiB 约 70 ms)。
 * - 文件超过 1 片时第一次请求丢掉整文件的响应, 改用 Range 只拉第 1 片, 返回 { done: false, ticket, receipts, next };
 *   客户端用 POST /uploads/fetch 带 Range 一片片续拉, 最后照常 /uploads/commit。无服务端状态, 中断后从 next 接着来。
 * - 远程不支持 Range 时只能一次拉完, 超过 1 片返回 413。
 * - 没有 Content-Length 的响应 (chunked) 先读进内存, 最多 1 片 (19 MiB), 这种要在 JS 里过一遍字节。
 * D1: 和普通上传相同 (init 只读, commit 约 4 行写), 续传的请求 D1 零读写。
 */
import type { Env, Principal } from '../env';
import { chunkSizeOf } from '../env';
import { type NodeRow } from '../lib/tree';
import { HttpError } from '../lib/util';
import {
  chunkCountOf, commitUpload, expectedChunkSize, initUpload, type InitInput, openTicket, putChunk, type Ticket,
} from './upload';
import { BodyError, ByteReader, pumpBytes } from '../lib/bytes';

/** 一次请求写几片: 1 片时远程响应体原样直通 TG (见文件头) */
export const FETCH_CHUNKS = 1;
const UA = 'HX-CF-Drive/0.4 (+https://github.com/HengXin666/HX-CF-Drive)';

export function checkUrl(raw: unknown): URL {
  let u: URL;
  try { u = new URL(String(raw ?? '')); } catch { throw new HttpError(400, 'bad url'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new HttpError(400, 'only http(s) urls');
  if (u.username || u.password) throw new HttpError(400, 'credentials in url not allowed');
  return u;
}

/** 文件名: 显式给的 > Content-Disposition > URL 最后一段 > download */
export function nameFrom(u: URL, cd: string | null, given?: string): string {
  if (given?.trim()) return given.trim();
  const m = cd && (/filename\*\s*=\s*UTF-8''([^;]+)/i.exec(cd) ?? /filename\s*=\s*"?([^";]+)"?/i.exec(cd));
  let n = '';
  try { n = decodeURIComponent(m ? m[1] : u.pathname.split('/').pop() ?? ''); } catch { n = m ? m[1] : ''; }
  n = n.replace(/[\\/\x00-\x1f]/g, '_').trim().slice(0, 200);
  return n && n !== '.' && n !== '..' ? n : 'download';
}

async function remote(u: URL, range?: string): Promise<Response> {
  const r = await fetch(u.toString(), { headers: { 'User-Agent': UA, 'Accept-Encoding': 'identity', ...(range ? { Range: range } : {}) }, redirect: 'follow' });
  if (!r.ok) { await r.body?.cancel().catch(() => {}); throw new HttpError(502, `remote responded ${r.status}`); }
  return r;
}

/**
 * 把 body 里的 [from, to) 片依次写进 TG, 返回回执。和 /upload 同一套 (#25):
 * - 只写 1 片且 body 正好是这一片 (bodyLen 相符): 原生 pipeTo 直通 TG, JS 不碰字节;
 * - 否则按 1 MiB 块读 (ByteReader + pumpBytes), JS 迭代次数 = 字节数 / 1 MiB, 和远程把数据切得多碎无关。
 * 远程那一侧断开或比声明的短 (putChunk 回 400) 改成 502: 是远程的问题, 不是客户端请求错了。
 */
async function pump(env: Env, t: Ticket, body: ReadableStream<Uint8Array>, bodyLen: number, from: number, to: number): Promise<string[]> {
  const out: string[] = [];
  let src: ByteReader | null = null;
  try {
    if (to - from === 1 && bodyLen === expectedChunkSize(t.z, t.k, from)) {
      out.push(await putChunk(env, t, from, body, bodyLen));
      return out;
    }
    src = new ByteReader(body);
    for (let i = from; i < to; i++) {
      const len = expectedChunkSize(t.z, t.k, i);
      const r = src;
      out.push(await putChunk(env, t, i, (w) => pumpBytes(r, len, w), len));
    }
    return out;
  } catch (e) {
    if (e instanceof HttpError && e.status === 400) throw new HttpError(502, `remote: ${e.message}`);
    throw e;
  } finally {
    // 只拉了前几片时剩下的不要了
    await (src ? src.cancel() : body.cancel()).catch(() => {});
  }
}

export type FetchResult =
  | { done: true; node: NodeRow }
  | { done: false; ticket: string; chunkSize: number; chunkCount: number; receipts: string[]; next: number };

/** 第一次请求: 拉远程, 能一次写完就直接 commit, 否则写前 FETCH_CHUNKS 片并返回票据 */
export async function fetchStart(env: Env, p: Principal, url: URL, inp: Omit<InitInput, 'size' | 'name'> & { name?: string }): Promise<FetchResult> {
  const r = await remote(url);
  const k = chunkSizeOf(env);
  const name = nameFrom(url, r.headers.get('Content-Disposition'), inp.name);
  const mime = inp.mime ?? r.headers.get('Content-Type') ?? undefined;
  let size = Number(r.headers.get('Content-Length'));
  let body: ReadableStream<Uint8Array> = r.body ?? new ReadableStream({ start: (c) => c.close() });
  if (!r.headers.has('Content-Length') || !Number.isFinite(size) || r.headers.has('Content-Encoding')) {
    // 长度未知 (chunked 或压缩传输): 读进内存, 最多 1 片
    const buf = await readCapped(body, k);
    size = buf.length;
    body = new Response(buf).body!;
  }
  const ranges = /bytes/i.test(r.headers.get('Accept-Ranges') ?? '');
  const count = chunkCountOf(size, k);
  if (count > FETCH_CHUNKS && !ranges) {
    await body.cancel().catch(() => {});
    throw new HttpError(413, `remote does not support Range; url upload without Range is limited to ${FETCH_CHUNKS * k} bytes`);
  }
  const init = await initUpload(env, p, { ...inp, name, size, mime });
  if (init.done) { await body.cancel().catch(() => {}); return { done: true, node: init.node }; }
  const t = await openTicket(env, p, init.ticket);
  if (count <= FETCH_CHUNKS) {
    const receipts = await pump(env, t, body, size, 0, count);
    return { done: true, node: await commitUpload(env, t, receipts) };
  }
  // 超过 1 片: 整文件的响应不要了, 用 Range 只拉第 1 片, 响应体正好一片, 原生直通 (多 1 个子请求, 省下几十 ms CPU)
  await body.cancel().catch(() => {});
  const first = await fetchMore(env, p, init.ticket, url, 0);
  return { done: false, ticket: init.ticket, chunkSize: init.chunkSize, chunkCount: count, receipts: first.receipts, next: first.next ?? count };
}

/** 续传: 用 Range 拉 [from, from + FETCH_CHUNKS) 片 */
export async function fetchMore(env: Env, p: Principal, sealed: string, url: URL, from: number): Promise<{ receipts: string[]; next: number | null }> {
  const t = await openTicket(env, p, sealed);
  const count = chunkCountOf(t.z, t.k);
  if (!Number.isInteger(from) || from < 0 || from >= count) throw new HttpError(400, 'from out of range');
  const to = Math.min(count, from + FETCH_CHUNKS);
  const start = from * t.k;
  const end = Math.min(t.z, to * t.k) - 1;
  const r = await remote(url, `bytes=${start}-${end}`);
  const cr = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(r.headers.get('Content-Range') ?? '');
  if (r.status !== 206 || !cr || Number(cr[1]) !== start || (cr[3] !== '*' && Number(cr[3]) !== t.z)) {
    await r.body?.cancel().catch(() => {});
    throw new HttpError(502, 'remote ignored Range or changed size');
  }
  const receipts = await pump(env, t, r.body!, Number(r.headers.get('Content-Length') ?? -1), from, to);
  return { receipts, next: to < count ? to : null };
}

/** 长度未知的远程内容读进内存, 最多 max 字节: 一次 readAtLeast 读满 (原生攒字节, 不逐包进 JS, #25) */
export async function readCapped(s: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array> {
  const br = new ByteReader(s);
  let buf: Uint8Array;
  try {
    buf = await br.read(max + 1);
  } catch (e) {
    await br.cancel();
    if (e instanceof BodyError) throw new HttpError(502, 'remote body interrupted');
    throw e;
  }
  if (buf.length > max) { await br.cancel(); throw new HttpError(413, `remote has no Content-Length; limited to ${max} bytes`); }
  br.release();
  return buf;
}
