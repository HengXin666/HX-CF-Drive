// WebDAV 测试用: node:sqlite 跑真实迁移当 D1, 假 TG 存下发出的文件字节 (同 derived.test.ts 的做法)
import { afterAll } from 'vitest';
import { Hono } from 'hono';
import { invalidateBotCache, invalidateChannelCache } from '../src/drivers/tg';
import { HttpError } from '../src/lib/util';
import { mountDav } from '../src/routes/dav';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;
export let sqlite: { DatabaseSync: new (p: string) => Db } | null = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
try { sqlite = (globalThis as any).process?.getBuiltinModule?.('node:sqlite') ?? null; } catch { /* Node < 22 没有 */ }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const nodeFs: { readdirSync(p: string): string[]; readFileSync(p: string, enc: 'utf8'): string } = (globalThis as any).process.getBuiltinModule('node:fs');

/** node:sqlite 包成 D1 的样子, batch 是一个事务 */
function d1(db: Db) {
  const norm = (a: unknown[]) => a.map((x) => (x === undefined ? null : x));
  const stmt = (sql: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...norm(args)) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...norm(args)) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...norm(args)).changes) } }),
    sync: () => ({ results: [], meta: { changes: Number(db.prepare(sql).run(...norm(args)).changes) } }),
  });
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (list: ReturnType<typeof stmt>[]) => {
      db.exec('BEGIN');
      try { const out = list.map((s) => s.sync()); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}

export const tgFiles = new Map<string, Uint8Array>();
let msgSeq = 1;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { headers: { 'Content-Type': 'application/json' } });
  if (url.endsWith('/sendDocument')) {
    const raw = new Uint8Array(await new Response(init!.body as BodyInit).arrayBuffer());
    const text = new TextDecoder('latin1').decode(raw);
    const boundary = /boundary=(\S+)/.exec(String((init!.headers as Record<string, string>)['Content-Type']))![1];
    const start = text.indexOf('\r\n\r\n', text.indexOf('filename=')) + 4;
    const end = text.lastIndexOf(`\r\n--${boundary}--`);
    const id = `F${msgSeq}`;
    tgFiles.set(id, raw.slice(start, end));
    return ok({ message_id: msgSeq++, document: { file_id: id, file_size: end - start } });
  }
  if (url.includes('/getFile')) return ok({ file_path: `p/${JSON.parse(String(init!.body)).file_id}` });
  const f = /\/file\/bot[^/]+\/p\/(\w+)$/.exec(url);
  if (f) return new Response(tgFiles.get(f[1]) as BodyInit);
  throw new Error(`unexpected fetch ${url}`);
}) as typeof fetch;
afterAll(() => { globalThis.fetch = realFetch; });

export const AUTH = { authorization: 'Basic ' + btoa('me:adm') };
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as never;

export function setup(chunkSize = 64) {
  invalidateBotCache();
  invalidateChannelCache();
  const db = new sqlite!.DatabaseSync(':memory:');
  for (const f of nodeFs.readdirSync('migrations').filter((x) => x.endsWith('.sql')).sort()) db.exec(nodeFs.readFileSync(`migrations/${f}`, 'utf8'));
  db.exec("INSERT INTO bots (id, token, created_at) VALUES ('1', '1:tok', 0); INSERT INTO channels (id, title, created_at) VALUES ('-100', 'c', 0)");
  const app = new Hono();
  app.onError((e, c) => c.json({ error: e.message }, (e instanceof HttpError ? e.status : 500) as 400, e instanceof HttpError ? e.headers : undefined));
  mountDav(app as never);
  const env = { SIGNING_KEY: 'sk', ADMIN_TOKEN: 'adm', CHUNK_SIZE: String(chunkSize), DB: d1(db) };
  /** 默认带 Basic 认证; body 是流时自动加 duplex */
  const req = (path: string, init: { method?: string; body?: BodyInit | ReadableStream<Uint8Array> | null; headers?: Record<string, string> } = {}) =>
    app.request(path, { ...init, duplex: 'half', headers: { ...AUTH, ...(init.headers ?? {}) } } as RequestInit, env, ctx);
  const row = (sql: string, ...a: unknown[]) => db.prepare(sql).get(...a);
  const rows = (sql: string, ...a: unknown[]) => db.prepare(sql).all(...a);
  return { db, env, req, row, rows };
}

/** 不带 Content-Length 的请求体 (Transfer-Encoding: chunked) */
export function chunkedBody(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } });
}
