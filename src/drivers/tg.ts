/**
 * Telegram Bot API 驱动
 * - 上传: sendDocument, 请求体流式拼成 multipart, Worker 不缓冲, 不复制字节; JS 迭代次数和网络快慢无关 (#25)
 * - 下载: getFile (≤20MB) 拿 file_path, 再从 /file/bot<token>/<path> 拉取
 * - file_path 和 Bot 冷却状态放在 isolate 内存里; file_path 另在 Cache API 里留一份给别的 isolate (只用于每个响应的第一片, 见 serve.ts)
 * - file_id 只对上传它的 Bot 有效; Bot 失效时用 forwardMessage 让别的 Bot 重新拿 file_id
 */
import type { Env } from '../env';
import { BodyError } from '../lib/bytes';
import { lengthStream, rtFetch, rtUuid, warming } from '../lib/rt';
import { HttpError, now } from '../lib/util';

let API = 'https://api.telegram.org';

/** 测试或自建 Bot API Server 时可以覆盖 (环境变量 TG_API_BASE)  */
export function setTgApiBase(base?: string) {
  if (base) API = base.replace(/\/$/, '');
}

export class TgRateLimit extends Error {
  constructor(public retryAfterSec: number, msg: string) { super(msg); }
}
export class TgFatal extends Error {}

export interface BotRow {
  id: string;
  token: string;
  username: string | null;
  status: 'active' | 'dead';
}

interface TgResp<T> { ok: boolean; result?: T; description?: string; error_code?: number; parameters?: { retry_after?: number } }

async function parseTg<T>(res: Response, method: string): Promise<T> {
  let data: TgResp<T>;
  try {
    data = (await res.json()) as TgResp<T>;
  } catch {
    throw new Error(`telegram ${method} http ${res.status}`);
  }
  if (data.ok) return data.result as T;
  const code = data.error_code ?? res.status;
  if (code === 429) throw new TgRateLimit(data.parameters?.retry_after ?? 30, data.description ?? 'Too Many Requests');
  if (code === 401 || code === 403) throw new TgFatal(`${code} ${data.description}`);
  throw new Error(`telegram ${method} ${code} ${data.description}`);
}

export async function tgCall<T>(token: string, method: string, body?: Record<string, unknown>): Promise<T> {
  const init: RequestInit = { method: 'POST' };
  if (body) {
    init.body = JSON.stringify(body);
    init.headers = { 'Content-Type': 'application/json' };
  }
  return parseTg<T>(await rtFetch(`${API}/bot${token}/${method}`, init), method);
}

// ---------- Bot 池 ----------

let botCache: { at: number; bots: BotRow[] } | null = null;
/** botId -> 冷却到期时间。只在内存里, 不写 D1 */
const cooldown = new Map<string, number>();

export function invalidateBotCache() { botCache = null; }

// ---------- Bot token 加密存放 (review #25) ----------
// D1 里的 token 用 AES-GCM 加密 (密钥由 SIGNING_KEY 经 HKDF 派生), 导出 / 备份 / D1 泄露时拿不到能用的 token。
// 格式 enc1:<base64url(12 字节 iv + 密文)>; 没有前缀的是旧的明文, 维护任务会把它们加密 (sealPlainTokens)。
// SIGNING_KEY 换了就解不开: 这时按 Bot id 退回用 BOT_TOKENS 里的 token, 都没有就当失效的 Bot
const ENC = 'enc1:';
let tokenKey: { secret: string; key: Promise<CryptoKey> } | null = null;

function keyFor(secret: string): Promise<CryptoKey> {
  if (tokenKey?.secret !== secret) {
    const te = new TextEncoder();
    tokenKey = {
      secret,
      key: crypto.subtle.importKey('raw', te.encode(secret), 'HKDF', false, ['deriveKey']).then((base) => crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: te.encode('hx-cf-drive'), info: te.encode('bot-token-v1') },
        base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
      )),
    };
  }
  return tokenKey.key;
}

const toB64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

/** 加密一个 token 存进 D1; 没有 SIGNING_KEY (测试) 时原样 */
export async function sealToken(env: Env, token: string): Promise<string> {
  if (!env.SIGNING_KEY || token.startsWith(ENC)) return token;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await keyFor(env.SIGNING_KEY), new TextEncoder().encode(token)));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv); out.set(ct, 12);
  return ENC + toB64u(out);
}

/** D1 里存的 token → 能用的 token; 解不开时退回 BOT_TOKENS 里同 id 的, 都没有返回 null */
export async function openToken(env: Env, stored: string, id: string): Promise<string | null> {
  if (!stored.startsWith(ENC)) return stored;
  try {
    const raw = fromB64u(stored.slice(ENC.length));
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12) }, await keyFor(env.SIGNING_KEY), raw.subarray(12));
    return new TextDecoder().decode(pt);
  } catch {
    return (env.BOT_TOKENS ?? '').split(',').map((s) => s.trim()).find((t) => t.split(':')[0] === id) ?? null;
  }
}

/** 查出来的行解密 token; 解不开的当失效的 Bot (token 置空, 不会被选来发送) */
export async function decodeBots(env: Env, rows: BotRow[]): Promise<BotRow[]> {
  return Promise.all(rows.map(async (b) => {
    const token = await openToken(env, b.token, b.id);
    return token === null ? { ...b, token: '', status: 'dead' as const } : token === b.token ? b : { ...b, token };
  }));
}

/** 把还是明文的 token 加密 (维护时调用; 全部加密过后只有一次空查询) */
export async function sealPlainTokens(env: Env): Promise<number> {
  if (!env.SIGNING_KEY) return 0;
  const rows = (await env.DB.prepare("SELECT id, token FROM bots WHERE token NOT LIKE 'enc1:%'").all<{ id: string; token: string }>()).results;
  for (const r of rows) await env.DB.prepare('UPDATE bots SET token = ? WHERE id = ?').bind(await sealToken(env, r.token), r.id).run();
  if (rows.length) invalidateBotCache();
  return rows.length;
}

/** 所有 Bot (含失效的, 下载时也可能需要)。isolate 内缓存 5 分钟 */
export async function allBots(env: Env): Promise<BotRow[]> {
  if (botCache && now() - botCache.at < 300_000) return botCache.bots;
  const r = await env.DB.prepare('SELECT id, token, username, status FROM bots').all<BotRow>();
  const bots = await decodeBots(env, r.results);
  // 预热用的假 Bot 不能留在缓存里 (见 lib/rt.ts)
  if (warming()) return bots;
  botCache = { at: now(), bots };
  return bots;
}

export async function usableBots(env: Env): Promise<BotRow[]> {
  const t = now();
  return (await allBots(env)).filter((b) => b.status === 'active' && (cooldown.get(b.id) ?? 0) <= t);
}

export function coolDown(botId: string, ms: number) {
  cooldown.set(botId, now() + ms);
}

/** 按 key 稳定地选一个可用 Bot, 把发送均匀打散到多个 Bot */
export function pickBot(bots: BotRow[], key: string): BotRow {
  return bots[hash(key) % bots.length];
}

export async function markDead(env: Env, botId: string, err: string) {
  await env.DB.prepare("UPDATE bots SET status = 'dead', last_error = ? WHERE id = ?").bind(err.slice(0, 300), botId).run();
  invalidateBotCache();
}

/** 把 BOT_TOKENS 环境变量里的 Bot 写进 D1 (幂等, INSERT OR IGNORE 已存在时不算写行)  */
export async function seedBotsFromEnv(env: Env): Promise<number> {
  const list = (env.BOT_TOKENS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length) return 0;
  const known = new Set((await allBots(env)).map((b) => b.id));
  let added = 0;
  for (const token of list) {
    const id = token.split(':')[0];
    if (known.has(id)) continue;
    await env.DB.prepare('INSERT OR IGNORE INTO bots (id, token, created_at) VALUES (?, ?, ?)').bind(id, await sealToken(env, token), now()).run();
    added++;
  }
  if (added) invalidateBotCache();
  await fillUsernames(env);
  return added;
}

/** 从环境变量导入的 Bot 只有 id, 补上用户名 (后台显示用)。每次最多补 10 个, 失败的下次再试 */
export async function fillUsernames(env: Env): Promise<number> {
  const missing = (await allBots(env)).filter((b) => !b.username && b.status === 'active').slice(0, 10);
  let n = 0;
  for (const b of missing) {
    try {
      const me = await tgCall<{ username: string }>(b.token, 'getMe');
      await env.DB.prepare('UPDATE bots SET username = ? WHERE id = ?').bind(me.username, b.id).run();
      n++;
    } catch { /* 下次维护再试 */ }
  }
  if (n) invalidateBotCache();
  return n;
}

// ---------- 频道 ----------

let chanCache: { at: number; ids: string[] } | null = null;

export function invalidateChannelCache() { chanCache = null; }

export async function activeChannels(env: Env): Promise<string[]> {
  if (chanCache && now() - chanCache.at < 300_000) return chanCache.ids;
  const r = await env.DB.prepare("SELECT id FROM channels WHERE status = 'active' ORDER BY created_at").all<{ id: string }>();
  if (warming()) return r.results.map((x) => x.id);
  chanCache = { at: now(), ids: r.results.map((x) => x.id) };
  return chanCache.ids;
}

export function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}

/** 按 blobId 哈希选频道, 把写入均匀打散 */
export function pickChannel(channels: string[], blobId: string): string {
  return channels[hash(blobId) % channels.length];
}

// ---------- 上传 ----------

interface TgMessage { message_id: number; document?: { file_id: string; file_size?: number } }

/** 构造 multipart 的头尾。中间的文件内容由调用方以流的形式接上 */
export function multipartFrame(boundary: string, fields: Record<string, string>, filename: string) {
  let head = '';
  for (const [k, v] of Object.entries(fields)) {
    head += `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  }
  head += `--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
  const enc = new TextEncoder();
  return { head: enc.encode(head), tail: enc.encode(`\r\n--${boundary}--\r\n`) };
}

/**
 * 把客户端的 multipart 表单原样转给 TG (upload.ts uploadFormPass): 用客户端的分隔线, 我们的字段和 document 头之后
 * 先写 lead (已经读出来的那点文件开头), 再原生接上客户端剩下的字节 (文件其余部分 + 它自己的结尾分隔线), 不再加结尾
 */
export interface FormPass { boundary: string; lead: Uint8Array }

/**
 * 分片内容: 恰好 size 字节的流 (原生 pipeTo, JS 不碰字节), 或往 writer 里写恰好 size 字节的函数 (按块写, 见 lib/bytes)
 */
export type ChunkBody = ReadableStream<Uint8Array> | ((w: WritableStreamDefaultWriter<Uint8Array>) => Promise<void>);

/**
 * 流式发送一个分片。body 必须恰好 size 字节。
 * workerd 下用 FixedLengthStream: 字节由运行时原生搬运, 并自动带 Content-Length。
 * 请求体那一侧先出错 (客户端断开, 比声明的短) 时抛 BodyError, 调用方据此回 400 而不是冷却 Bot (#25)
 */
export async function sendChunkStream(bot: BotRow, channelId: string, body: ChunkBody, size: number, filename: string, form?: FormPass) {
  const boundary = form?.boundary ?? `hxd${rtUuid().replace(/-/g, '')}`;
  const { head, tail } = multipartFrame(boundary, {
    chat_id: channelId,
    disable_notification: 'true',
    // 用 document 发送, 禁止 Telegram 识别成媒体再压缩
    disable_content_type_detection: 'true',
  }, filename);
  const lead = form?.lead;
  const total = head.length + (lead?.length ?? 0) + size + (form ? 0 : tail.length);
  const { stream: { readable, writable }, native } = lengthStream(total);
  // 谁先失败: 请求体那一侧 (body) 还是 TG 那一侧 (tg)
  const st: { first: 'body' | 'tg' | null; bodyErr: unknown } = { first: null, bodyErr: null };
  const pump = (async () => {
    let w = writable.getWriter();
    try {
      await w.write(head);
      if (lead?.length) await w.write(lead);
      if (typeof body === 'function') {
        await body(w);
      } else {
        w.releaseLock();
        await body.pipeTo(writable, { preventClose: true });
        w = writable.getWriter();
      }
      if (!form) await w.write(tail);
      await w.close();
    } catch (e) {
      st.first ??= 'body';
      st.bodyErr = e ?? new Error('body failed');
      await w.abort(e).catch(() => {});
    }
  })();
  let res: Response;
  try {
    res = await rtFetch(`${API}/bot${bot.token}/sendDocument`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, ...(native ? {} : { 'Content-Length': String(total) }) },
      body: readable,
      // node 测试环境需要 duplex
      ...({ duplex: 'half' } as object),
    });
  } catch (e) {
    st.first ??= 'tg';
    await pump;
    if (st.first === 'body' || st.bodyErr instanceof BodyError) throw asBodyError(st.bodyErr);
    throw e;
  }
  await pump;
  let msg: TgMessage;
  try {
    msg = await parseTg<TgMessage>(res, 'sendDocument');
  } catch (e) {
    // TG 先拒绝 (限流等) 时请求体写入也会跟着失败, 以 TG 的错误为准; 只有请求体先失败才算客户端的
    if (st.first === 'body') throw asBodyError(st.bodyErr);
    throw e;
  }
  if (!msg.document?.file_id) throw new Error('telegram returned no document');
  return { messageId: msg.message_id, fileId: msg.document.file_id, fileSize: msg.document.file_size };
}

const asBodyError = (e: unknown) => (e instanceof BodyError ? e : new BodyError(String(e)));

// ---------- 下载 ----------

/** file_path 内存缓存 (官方保证至少 1 小时有效, 这里用 50 分钟)  */
const pathCache = new Map<string, { path: string; at: number }>();
const PATH_TTL = 50 * 60_000;

export function cachedPath(botId: string, fileId: string): string | null {
  const hit = pathCache.get(`${botId}:${fileId}`);
  return hit && now() - hit.at < PATH_TTL ? hit.path : null;
}

function rememberPath(botId: string, fileId: string, path: string, at = now()) {
  if (pathCache.size > 20_000) pathCache.clear();
  pathCache.set(`${botId}:${fileId}`, { path, at });
}

/** onFresh: 这次是真的调了 getFile (不是内存命中) 时回调, 调用方可以把它写进 Cache API */
export async function filePath(bot: BotRow, fileId: string, onFresh?: (path: string) => void): Promise<string> {
  const hit = cachedPath(bot.id, fileId);
  if (hit) return hit;
  const f = await tgCall<{ file_path?: string }>(bot.token, 'getFile', { file_id: fileId });
  if (!f.file_path) throw new Error('telegram getFile returned no path');
  rememberPath(bot.id, fileId, f.file_path);
  onFresh?.(f.file_path);
  return f.file_path;
}

// ---------- file_path 的跨 isolate 缓存 (#23) ----------
// isolate 常被回收, 同一个热门文件在新 isolate 里每片都要重新 getFile (多 1 个子请求, 吃 Bot 限流, 首字节慢一个 TG 往返)。
// Cache API 按机房共享, 但每次 match / put 都和 fetch 共用每请求 50 个子请求的额度, 并不比 getFile 便宜,
// 所以只用在每个响应的第一片上: 命中省一次 TG 往返 (首字节更快), 未命中多花 2 个子请求 (match + put)。
const PATH_CACHE_SEC = 50 * 60;
const pathKey = (origin: string, botId: string, fileId: string) => `${origin}/__tgpath/${botId}/${encodeURIComponent(fileId)}`;
const hasCacheApi = () => typeof caches !== 'undefined' && !!(caches as unknown as { default?: Cache }).default;

/** 从 Cache API 取 file_path, 命中就放进内存缓存。返回是否命中 */
export async function primePath(origin: string, botId: string, fileId: string): Promise<boolean> {
  if (!hasCacheApi()) return false;
  const r = await caches.default.match(pathKey(origin, botId, fileId)).catch(() => undefined);
  if (!r) return false;
  const path = await r.text();
  if (!path) return false;
  // Cache API 不告诉剩余寿命, 按 "刚写入" 算会超过 file_path 的有效期; 保守地只在内存里留 10 分钟
  rememberPath(botId, fileId, path, now() - PATH_TTL + 10 * 60_000);
  return true;
}

export function storePath(origin: string, botId: string, fileId: string, path: string): Promise<void> {
  if (!hasCacheApi()) return Promise.resolve();
  return caches.default.put(pathKey(origin, botId, fileId), new Response(path, { headers: { 'Cache-Control': `max-age=${PATH_CACHE_SEC}` } })).catch(() => {});
}

/** 拉取分片的 [from, to] 字节 (闭区间)。返回可读流 */
export async function fetchChunkRange(bot: BotRow, fileId: string, from: number, to: number, fullSize: number, onFresh?: (path: string) => void): Promise<ReadableStream<Uint8Array>> {
  const path = await filePath(bot, fileId, onFresh);
  const whole = from === 0 && to === fullSize - 1;
  const res = await rtFetch(`${API}/file/bot${bot.token}/${path}`, whole ? {} : { headers: { Range: `bytes=${from}-${to}` } });
  if (res.status === 401 || res.status === 403) throw new TgFatal(`file fetch ${res.status}`);
  if (!res.ok || !res.body) {
    console.error('telegram file fetch', res.status);
    throw new HttpError(502, 'telegram file fetch failed');
  }
  if (whole || res.status === 206) return res.body;
  // 服务端不支持 Range 时手动裁剪
  return res.body.pipeThrough(sliceStream(from, to - from + 1));
}

/** 跳过 skip 字节, 只输出 take 字节。只切视图, 不复制 */
export function sliceStream(skip: number, take: number): TransformStream<Uint8Array, Uint8Array> {
  let pos = 0;
  const end = skip + take;
  return new TransformStream({
    transform(chunk, ctl) {
      const s = Math.max(skip - pos, 0);
      const e = Math.min(end - pos, chunk.length);
      if (e > s) ctl.enqueue(chunk.subarray(s, e));
      pos += chunk.length;
      if (pos >= end) ctl.terminate();
    },
  });
}

export async function deleteMessage(bot: BotRow, channelId: string, messageId: number): Promise<void> {
  try {
    await tgCall(bot.token, 'deleteMessage', { chat_id: channelId, message_id: messageId });
  } catch (e) {
    // 消息已不存在也算成功
    if (!(e instanceof Error) || !/message to delete not found|MESSAGE_ID_INVALID/i.test(e.message)) throw e;
  }
}

/** deleteMessages 单次上限 */
export const DELETE_BATCH = 100;

/**
 * 批量删除消息 (一次最多 100 条, 1 个子请求)。不存在的消息 TG 会跳过。
 * 限流和 401 (令牌失效) 原样抛出; 其他失败 (超过 48 小时不能删, 无删除权限等) 返回 false, 由调用方当作已处理。
 */
export async function deleteMessages(bot: BotRow, channelId: string, ids: number[]): Promise<boolean> {
  if (!ids.length) return true;
  try {
    await tgCall(bot.token, 'deleteMessages', { chat_id: channelId, message_ids: ids });
    return true;
  } catch (e) {
    if (e instanceof TgRateLimit || (e instanceof TgFatal && e.message.startsWith('401'))) throw e;
    return false;
  }
}

/**
 * Bot 失效后, 用另一个 Bot 把原消息转发到同一频道, 拿到它自己的 file_id, 再删掉转发出来的消息。
 * 要求新 Bot 也是该频道管理员。
 */
export async function rebindFileId(newBot: BotRow, channelId: string, messageId: number): Promise<string> {
  const fwd = await tgCall<TgMessage>(newBot.token, 'forwardMessage', {
    chat_id: channelId, from_chat_id: channelId, message_id: messageId, disable_notification: true,
  });
  if (!fwd.document?.file_id) throw new Error('forwarded message has no document');
  await deleteMessage(newBot, channelId, fwd.message_id).catch(() => {});
  return fwd.document.file_id;
}
