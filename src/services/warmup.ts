/**
 * 启动预热 (#25)。
 *
 * Workers 的请求散落在很多新 isolate 上, 每个新 isolate 的第一个请求都要付一次 "代码第一次执行" 的 CPU:
 * V8 懒编译每个函数, 建内联缓存, 初始化 Hono 的 Context / 中间件, 以及我们自己的上传 / 下载路径。
 * 实测热 isolate 上 POST /upload 1~2 ms, 新 isolate 上 7~15 ms, 多出来的几乎全是这部分。
 *
 * 每请求的 cpuTime 只算处理器里花的 CPU; 全局作用域 (模块加载) 另有 1 秒的启动上限, isolate 也常在 TLS 握手时提前启动。
 * 所以模块加载时用假数据把热路径各走一遍, 把这部分编译挪到启动阶段。
 *
 * 全局作用域的限制 (wrangler dev 实测): 不许发请求, 取随机数, 建 TransformStream / FixedLengthStream,
 * 也不许建带 body 的 Request / Response。所以:
 * - 请求用下面的 fakeRequest (只有 Hono 和我们用到的字段, body 是 JS 的 ReadableStream, 这个允许);
 * - 走到建管道 (lib/rt.ts lengthStream) 或建响应时就停, 抛错被这里吞掉。函数在第一次被调用时整体编译,
 *   所以停下之前经过的函数都已编译好, 剩下没热的只是最后一小段。
 *
 * 安全:
 * - 不碰外部世界: D1 是下面的假库, TG / 随机数 / HMAC 经 lib/rt.ts 换成假的 (AsyncLocalStorage 作用域,
 *   只跟着预热自己的调用链, 真实请求永远拿到原生实现)。
 * - 假数据的 id 带下划线, 真实 id 是 base62, 不会撞进节点 / 清单缓存; Bot 和频道列表在预热时不写缓存。
 * - 各组请求互相独立, 失败只是少热一段; 预热里的错误不打日志 (index.ts onError, mcp.ts)。
 */
import type { Env } from '../env';
import { inWarmup } from '../lib/rt';
import { sealJson } from '../lib/sign';
import { RECEIPT, TICKET } from './upload';
import { parseMultipart } from './multipart';

type App = { fetch(req: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> };

const W = '__warm__';
const T = 1_700_000_000_000;
const ROOT = { id: 'root', parent_id: null, name: '', kind: 'dir', size: 0, mime: null, blob_id: null, created_at: T, updated_at: T, deleted_at: null, expires_at: null };
const FILE = { ...ROOT, id: `${W}f`, parent_id: 'root', name: 'w.bin', kind: 'file', size: 2, mime: 'application/octet-stream', blob_id: `${W}b` };
const BOT = { id: W, token: `${W}:x`, username: 'w', status: 'active' };
const REF = (i: number) => ({ c: W, m: i + 1, b: W, f: `${W}${i}`, s: 1 });
const MANIFEST = JSON.stringify([REF(0), REF(1)]);

/** 只认热路径会发的几类查询, 其余一律 "没有" */
function fakeDb(): D1Database {
  const answer = (sql: string, args: unknown[], mode: 'first' | 'all' | 'run'): unknown => {
    if (mode === 'run') return { success: true, results: [], meta: { changes: 1, rows_read: 0, rows_written: 0 } };
    let rows: unknown[] = [];
    if (sql.includes('FROM bots')) rows = [BOT];
    else if (sql.includes('FROM channels')) rows = [{ id: W }];
    else if (sql.includes('RECURSIVE walk')) rows = [{ depth: 0, ...ROOT }];
    else if (sql.includes('RECURSIVE up')) rows = args[0] === FILE.id ? [{ depth: 0, ...FILE }, { depth: 1, ...ROOT }] : [];
    else if (sql.startsWith('SELECT * FROM nodes WHERE id') && args[0] === 'root') rows = [ROOT];
    else if (sql.includes('FROM blobs WHERE id')) rows = [{ size: 2, chunk_size: 1, manifest: MANIFEST }];
    else if (sql.includes('FROM nodes WHERE parent_id') && !sql.includes('name = ?')) rows = [FILE];
    return mode === 'first' ? (rows[0] ?? null) : { success: true, results: rows, meta: {} };
  };
  const stmt = (sql: string, args: unknown[] = []): D1PreparedStatement => ({
    bind: (...a: unknown[]) => stmt(sql, a),
    first: async (col?: string) => {
      const r = answer(sql, args, 'first') as Record<string, unknown> | null;
      return col && r ? r[col] : r;
    },
    all: async () => answer(sql, args, 'all'),
    run: async () => answer(sql, args, 'run'),
    raw: async () => [],
  }) as unknown as D1PreparedStatement;
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (list: D1PreparedStatement[]) => list.map(() => answer('', [], 'run')),
    exec: async () => ({ count: 0, duration: 0 }),
  } as unknown as D1Database;
}

/** 假的 Telegram: getFile 一类 JSON 调用, 和下载文件 (响应体是 JS 的 ReadableStream, 全局作用域允许) */
async function fakeTg(input: string): Promise<Response> {
  if (input.includes('/file/bot')) {
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array([1])); c.close(); } });
    return { ok: true, status: 206, headers: new Headers({ 'Content-Length': '1' }), body } as unknown as Response;
  }
  const result = input.includes('/getFile') ? { file_path: 'documents/w.bin' } : true;
  return { ok: true, status: 200, headers: new Headers(), json: async () => ({ ok: true, result }) } as unknown as Response;
}

/**
 * 全局作用域里能用的 "请求": Hono 和我们的代码只用到这些字段。body 每次取都是一个新的 JS ReadableStream
 * (全局作用域允许建 ReadableStream, 不允许建带 body 的 Request)
 */
function fakeRequest(path: string, method = 'GET', headers: Record<string, string> = {}, body?: Uint8Array | string): Request {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  const h = new Headers(headers);
  if (bytes && !h.has('Content-Length')) h.set('Content-Length', String(bytes.length));
  const text = () => new TextDecoder().decode(bytes ?? new Uint8Array(0));
  return {
    url: `https://warmup.invalid${path}`,
    method,
    headers: h,
    get body() {
      return bytes ? new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes); c.close(); } }) : null;
    },
    bodyUsed: false,
    json: async () => JSON.parse(text()),
    text: async () => text(),
    arrayBuffer: async () => (bytes ?? new Uint8Array(0)).slice().buffer,
    clone() { return fakeRequest(path, method, headers, body); },
  } as unknown as Request;
}

function warmEnv(): Env {
  return {
    DB: fakeDb(),
    ASSETS: { fetch: async () => new Response(null) } as unknown as Fetcher,
    ADMIN_TOKEN: W,
    SIGNING_KEY: W,
    CHUNK_SIZE: '1',
    SUBREQ_BUDGET: '48',
    SEARCH_PER_MIN: '6',
    TRASH_DAYS: '7',
    // 不碰 Cache API (全局作用域里不能用, 而且会写进真实缓存)
    EDGE_CACHE: '0',
    PATH_CACHE: '0',
  };
}

const AUTH = { Authorization: `Bearer ${W}` };

/** 预热请求, 按组: 组内按顺序, 组与组并行 */
export async function warmRequests(env: Env): Promise<(() => Request)[][]> {
  const b = 'warmBoundary';
  const form = `--${b}\r\nContent-Disposition: form-data; name="file"; filename="w.bin"\r\nContent-Type: application/octet-stream\r\n\r\nx\r\n--${b}--\r\n`;
  const json = (path: string, body: unknown, method = 'POST') => () => fakeRequest(path, method, { ...AUTH, 'Content-Type': 'application/json' }, JSON.stringify(body));
  // 分片上传的票据和回执 (预热时 HMAC 是假的, 只在这里自洽)
  const t = { u: 'admin', p: 'root', n: 'w.bin', z: 2, t: 'application/octet-stream', h: null, o: 1, id: `${W}u`, k: 1, c: W, x: 4_000_000_000 };
  const ticket = await sealJson(env.SIGNING_KEY, TICKET, t);
  const receipts = await Promise.all([0, 1].map((i) => sealJson(env.SIGNING_KEY, RECEIPT, { id: t.id, i, ...REF(i) })));
  const one = new Uint8Array([7]);
  return [
    [() => fakeRequest('/api/health'), () => fakeRequest('/api/v1/fs/stat?path=/', 'GET', AUTH), () => fakeRequest('/api/v1/fs/list?path=/', 'GET', AUTH)],
    [() => fakeRequest('/api/v1/upload?name=w.bin', 'POST', { ...AUTH, 'Content-Type': 'application/octet-stream' }, one)],
    [() => fakeRequest('/api/v1/upload', 'POST', { ...AUTH, 'Content-Type': `multipart/form-data; boundary=${b}` }, form)],
    [json('/api/v1/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'upload', arguments: { dir: '/', name: 'w.bin', base64: 'eA==' } } })],
    [json('/api/v1/uploads', { path: '/', name: 'w.bin', size: 2 })],
    [() => fakeRequest(`/api/v1/uploads/chunk?i=0&ticket=${encodeURIComponent(ticket)}`, 'PUT', { ...AUTH, 'Content-Type': 'application/octet-stream' }, one)],
    [json('/api/v1/uploads/commit', { ticket, receipts })],
    [() => fakeRequest(`/api/v1/files/${FILE.id}/content`, 'GET', AUTH)],
    [() => fakeRequest(`/api/v1/files/${FILE.id}/content`, 'GET', { ...AUTH, Range: 'bytes=1-1' })],
    [() => fakeRequest(`/f/${FILE.id}/w.bin?e=0&s=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`)],
    [() => fakeRequest('/dav/w.bin', 'PUT', AUTH, one)],
  ];
}

const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;

/**
 * multipart 找分隔线的循环 (Boyer-Moore-Horspool) 在大表单上要跑几万次, 新 isolate 里它还在解释执行:
 * 预热的小表单只让它编译, 不够让 V8 把这个循环优化掉。启动时用一个 512 KiB 的表单把它跑热 (纯 JS, 全局作用域允许)。
 * 线上 300 KB multipart 冷 isolate p99 约 10.5 ms, 是唯一还会超过 10 ms 的常规接口 (#25)
 */
function warmMultipart(): void {
  const b = 'warmBoundary0123456789';
  const head = new TextEncoder().encode(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="w.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const tail = new TextEncoder().encode(`\r\n--${b}--\r\n`);
  const size = 512 * 1024;
  const body = new Uint8Array(head.length + size + tail.length);
  body.set(head);
  for (let i = 0; i < size; i++) body[head.length + i] = (i * 131 + 7) & 255;
  body.set(tail, head.length + size);
  for (let k = 0; k < 3; k++) parseMultipart(body, b);
}

/** 跑一遍预热。返回每个请求的状态码, 抛错的返回错误信息 (测试用: 应该只停在全局作用域做不了的事上) */
export function warmup(app: App): Promise<(number | string)[][]> {
  try { warmMultipart(); } catch { /* 只是少热一段 */ }
  const env = warmEnv();
  return inWarmup({ fetch: fakeTg }, async () => Promise.all((await warmRequests(env)).map(async (group) => {
    const out: (number | string)[] = [];
    for (const mk of group) {
      try {
        const res = await app.fetch(mk(), env, ctx);
        out.push(res.status);
      } catch (e) {
        out.push(String((e as Error)?.message ?? e).slice(0, 80));
      }
    }
    return out;
  })));
}
