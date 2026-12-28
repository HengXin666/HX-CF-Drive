// 派生件 (#42): 挂缩略图 / 预览图, ?v=thumb|preview 读取, 复制与彻底删除时的引用计数
// 用 node:sqlite 跑真实迁移当 D1, 假 TG 只记下发出的文件内容
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { invalidateBotCache, invalidateChannelCache } from '../src/drivers/tg';
import { signLink } from '../src/lib/sign';
import { HttpError } from '../src/lib/util';
import { api } from '../src/routes/api';
import { pub } from '../src/routes/public';
import { purgeNodes } from '../src/services/purge';
import { DERIVED_MAX } from '../src/services/derived';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;
let sqlite: { DatabaseSync: new (p: string) => Db } | null = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
try { sqlite = (globalThis as any).process?.getBuiltinModule?.('node:sqlite') ?? null; } catch { /* Node < 22 没有 */ }
// 测试的 tsconfig 不带 node 类型, fs 也从 getBuiltinModule 取
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const nodeFs: { readdirSync(p: string): string[]; readFileSync(p: string, enc: 'utf8'): string } = (globalThis as any).process.getBuiltinModule('node:fs');

/** node:sqlite 包成 D1 的样子: prepare/bind/first/all/run, batch 是一个事务 */
function d1(db: Db) {
  const norm = (a: unknown[]) => a.map((x) => (x === undefined ? null : x));
  const stmt = (sql: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...norm(args)) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...norm(args)) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...norm(args)).changes) } }),
    sync: () => ({ meta: { changes: Number(db.prepare(sql).run(...norm(args)).changes) } }),
  });
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (list: ReturnType<typeof stmt>[]) => {
      db.exec('BEGIN');
      try { const out = list.map((s) => s.sync()); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}

/** 假 TG: sendDocument 存下 multipart 里的文件字节, getFile / file 下载读回 */
const tgFiles = new Map<string, Uint8Array>();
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

const KEY = 'sk';
const ADMIN = { authorization: 'Bearer adm' };
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as never;

function setup() {
  const db = new sqlite!.DatabaseSync(':memory:');
  for (const f of nodeFs.readdirSync('migrations').filter((x) => x.endsWith('.sql')).sort()) db.exec(nodeFs.readFileSync(`migrations/${f}`, 'utf8'));
  db.exec("INSERT INTO bots (id, token, created_at) VALUES ('1', '1:tok', 0); INSERT INTO channels (id, title, created_at) VALUES ('-100', 'c', 0)");
  // 一个已有的大图: 主 blob 单片, 内容 "ORIGINAL"
  tgFiles.set('MAIN', new TextEncoder().encode('ORIGINAL'));
  db.exec(`INSERT INTO blobs (id, size, sha256, chunk_size, manifest, ref_count, created_at) VALUES ('B0', 8, NULL, 19922944, '[{"c":"-100","m":999,"b":"1","f":"MAIN","s":8}]', 1, 0);
           INSERT INTO nodes (id, parent_id, name, kind, size, mime, blob_id, created_at, updated_at) VALUES ('N1', 'root', 'big.jpg', 'file', 8, 'image/jpeg', 'B0', 0, 0)`);
  const app = new Hono();
  app.onError((e, c) => c.json({ error: e.message }, (e instanceof HttpError ? e.status : 500) as 400));
  app.route('/api/v1', api);
  app.route('/', pub);
  const env = { SIGNING_KEY: KEY, ADMIN_TOKEN: 'adm', CHUNK_SIZE: '19922944', DB: d1(db) };
  const req = (path: string, init: RequestInit = {}) => app.request(path, init, env, ctx);
  const put = (v: string, body: string | Uint8Array, type = 'image/webp', id = 'N1') =>
    req(`/api/v1/files/${id}/derived?v=${v}`, { method: 'POST', body: body as BodyInit, headers: { ...ADMIN, 'content-type': type, 'content-length': String(body.length) } });
  const row = (sql: string, ...a: unknown[]) => db.prepare(sql).get(...a);
  return { db, env, req, put, row };
}

describe.skipIf(!sqlite)('派生件 (#42)', () => {
  beforeEach(() => { invalidateBotCache(); invalidateChannelCache(); });

  it('没有派生件: 节点不带 thumb / preview, ?v=thumb 回 404, 不带 v 仍是原图', async () => {
    const { req } = setup();
    const st = await (await req('/api/v1/fs/stat?id=N1', { headers: ADMIN })).json() as { node: Record<string, unknown> };
    expect('thumb' in st.node || 'preview' in st.node).toBe(false);
    expect((await req('/api/v1/files/N1/content?v=thumb', { headers: ADMIN })).status).toBe(404);
    expect((await req('/api/v1/files/N1/content?v=preview', { headers: ADMIN })).status).toBe(404);
    expect(await (await req('/api/v1/files/N1/content', { headers: ADMIN })).text()).toBe('ORIGINAL');
  });

  it('挂缩略图: 单片发 TG, 节点带 thumb, 内容 / 类型 / 缓存正确', async () => {
    const { put, req, row } = setup();
    const r = await put('thumb', 'THUMBWEBP');
    expect(r.status).toBe(200);
    const { node } = await r.json() as { node: { thumb?: boolean; preview?: boolean } };
    expect(node.thumb).toBe(true);
    expect(node.preview).toBeUndefined();
    const n = row('SELECT thumb_blob FROM nodes WHERE id = ?', 'N1');
    expect(n.thumb_blob).toMatch(/^dw/);
    expect(row('SELECT ref_count, size FROM blobs WHERE id = ?', n.thumb_blob)).toEqual({ ref_count: 1, size: 9 });
    const got = await req('/api/v1/files/N1/content?v=thumb', { headers: ADMIN });
    expect(got.status).toBe(200);
    expect(got.headers.get('content-type')).toBe('image/webp');
    expect(got.headers.get('cache-control')).toBe('private, max-age=604800');
    expect(await got.text()).toBe('THUMBWEBP');
    // 原图不受影响
    expect(await (await req('/api/v1/files/N1/content', { headers: ADMIN })).text()).toBe('ORIGINAL');
  });

  it('JPEG 预览图按 JPEG 返回; 签名直链 /f 用原来的签名就能读 ?v=preview, 坏签名 403', async () => {
    const { put, req } = setup();
    expect((await put('preview', 'PREVIEWJPG', 'image/jpeg')).status).toBe(200);
    const exp = Math.floor(Date.now() / 1000) + 600;
    const q = await signLink(KEY, 'N1', exp, 'admin');
    const ok = await req(`/f/N1/big.jpg?${q}&v=preview`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('image/jpeg');
    expect(await ok.text()).toBe('PREVIEWJPG');
    expect((await req(`/f/N1/big.jpg?${q}&v=thumb`)).status).toBe(404);
    expect(await (await req(`/f/N1/big.jpg?${q}`)).text()).toBe('ORIGINAL');
    expect((await req(`/f/N1/big.jpg?${q.replace(/s=[^&]+/, 's=bad')}&v=preview`)).status).toBe(403);
  });

  it('替换: 旧派生件引用归零, 交给现有清理删 TG 消息', async () => {
    const { put, row } = setup();
    await put('thumb', 'OLD');
    const old = row('SELECT thumb_blob FROM nodes WHERE id = ?', 'N1').thumb_blob;
    await put('thumb', 'NEW');
    const cur = row('SELECT thumb_blob FROM nodes WHERE id = ?', 'N1').thumb_blob;
    expect(cur).not.toBe(old);
    expect(row('SELECT ref_count FROM blobs WHERE id = ?', old).ref_count).toBe(0);
    expect(row('SELECT ref_count FROM blobs WHERE id = ?', cur).ref_count).toBe(1);
  });

  it('参数校验: v 不对 400, 类型不对 415, 超过 2 MiB 413, 目录 400', async () => {
    const { put } = setup();
    expect((await put('big', 'x')).status).toBe(400);
    expect((await put('thumb', 'x', 'image/png')).status).toBe(415);
    expect((await put('thumb', new Uint8Array(DERIVED_MAX + 1))).status).toBe(413);
    expect((await put('thumb', 'x', 'image/webp', 'root')).status).toBe(400);
  });

  it('复制带上派生件并加引用; 彻底删除时主 blob 和派生件都减引用', async () => {
    const { put, req, row, env, db } = setup();
    await put('thumb', 'T');
    await put('preview', 'P');
    const { thumb_blob: t, preview_blob: p } = row('SELECT thumb_blob, preview_blob FROM nodes WHERE id = ?', 'N1');
    const cp = await req('/api/v1/fs/copy', { method: 'POST', headers: { ...ADMIN, 'content-type': 'application/json' }, body: JSON.stringify({ id: 'N1', toPath: '/', name: 'copy.jpg' }) });
    const { node } = await cp.json() as { node: { id: string } };
    expect(row('SELECT thumb_blob, preview_blob FROM nodes WHERE id = ?', node.id)).toEqual({ thumb_blob: t, preview_blob: p });
    const refs = () => [t, p, 'B0'].map((id) => row('SELECT ref_count FROM blobs WHERE id = ?', id).ref_count);
    expect(refs()).toEqual([2, 2, 2]);
    // 两个都进回收站并已超期
    db.exec("UPDATE nodes SET deleted_at = 1 WHERE id IN ('N1', '" + node.id + "')");
    expect(await purgeNodes(env as never, 10)).toBe(2);
    expect(refs()).toEqual([0, 0, 0]);
  });

  it('节点缓存早于别的 isolate 挂上派生件: 404 前按主键再查, 能读到', async () => {
    const { req, db } = setup();
    await req('/api/v1/files/N1/content', { headers: ADMIN }); // 节点进了 60 秒缓存, 还没有 thumb
    tgFiles.set('T2', new TextEncoder().encode('LATE'));
    db.exec(`INSERT INTO blobs (id, size, sha256, chunk_size, manifest, ref_count, created_at) VALUES ('dwLATE', 4, NULL, 19922944, '[{"c":"-100","m":998,"b":"1","f":"T2","s":4}]', 1, 0);
             UPDATE nodes SET thumb_blob = 'dwLATE' WHERE id = 'N1'`);
    const r = await req('/api/v1/files/N1/content?v=thumb', { headers: ADMIN });
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('LATE');
  });

  it('节点已进回收站: 不能再挂 (404)', async () => {
    const { put, db } = setup();
    db.exec("UPDATE nodes SET deleted_at = 5 WHERE id = 'N1'");
    expect((await put('thumb', 'x')).status).toBe(404);
  });
});
