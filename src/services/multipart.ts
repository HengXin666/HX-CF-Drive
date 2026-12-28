/** multipart/form-data 上传 (表单, 图床工具), 从 upload.ts 拆出 (#50 前已超 500 行) */
import type { Env, Principal } from '../env';
import { chunkSizeOf } from '../env';
import { activeChannels, pickBot, sendChunkStream, usableBots } from '../drivers/tg';
import { BodyError, bodyHttpError, ByteReader } from '../lib/bytes';
import type { NodeRow } from '../lib/tree';
import { HttpError } from '../lib/util';
import { chunkChannel, commitChunkRefs, failSend, type InitInput, prepareUpload } from './upload';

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
  return commitChunkRefs(env, t, [{ c: chat, m: r.messageId, b: bot.id, f: r.fileId, s: r.fileSize }]);
}
