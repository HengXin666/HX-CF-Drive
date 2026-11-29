import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { activeChannels, allBots, invalidateBotCache, invalidateChannelCache } from '../src/drivers/tg';
import { inWarmup, lengthStream, rtFetch, warming, WarmStop } from '../src/lib/rt';
import { newId } from '../src/lib/util';
import { api } from '../src/routes/api';
import { chunkChannel, uploadStream } from '../src/services/upload';
import { warmup } from '../src/services/warmup';
import { HttpError } from '../src/lib/util';

/** 记下 batch 的假 D1; bots / channels 各一行 */
function fakeDb(bot = '42') {
  const batches: { sql: string; args: unknown[] }[][] = [];
  const stmt = (sql: string, args: unknown[] = []) => ({
    sql, args,
    bind: (...a: unknown[]) => stmt(sql, a),
    first: async () => null,
    all: async () => ({ results: sql.includes('FROM bots') ? [{ id: bot, token: `${bot}:t`, username: null, status: 'active' }] : sql.includes('FROM channels') ? [{ id: '-100real' }] : [] }),
    run: async () => ({ meta: { changes: 1 } }),
  });
  return { batches, DB: { prepare: (sql: string) => stmt(sql), batch: async (s: { sql: string; args: unknown[] }[]) => { batches.push(s); return []; } } };
}

function app() {
  const a = new Hono();
  a.onError((e, c) => {
    if (warming()) throw e;
    return c.json({ error: e.message }, (e instanceof HttpError ? e.status : 500) as 400);
  });
  a.get('/api/health', (c) => c.json({ ok: true }));
  a.route('/api/v1', api);
  return a;
}

afterEach(() => { vi.unstubAllGlobals(); invalidateBotCache(); invalidateChannelCache(); });

describe('启动预热 (#25)', () => {
  it('每个预热请求要么走完, 要么只停在全局作用域做不了的地方 (建管道)', async () => {
    const r = (await warmup(app())).flat();
    expect(r.length).toBeGreaterThan(8);
    for (const x of r) {
      if (typeof x === 'string') expect(x).toMatch(/warmup stops before streams/);
      else expect(x).toBeLessThan(500);
    }
    expect(r).toContain('warmup stops before streams');
  });

  it('不碰外部: 预热里 fetch 走假的, 不调全局 fetch', async () => {
    const real = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', real);
    await warmup(app());
    expect(real).not.toHaveBeenCalled();
  });

  it('假数据不漏到真实请求: Bot / 频道缓存, fetch, 随机数都回到原生', async () => {
    await warmup(app());
    const { DB } = fakeDb('777');
    const env = { DB } as never;
    expect((await allBots(env)).map((b) => b.id)).toEqual(['777']);
    expect(await activeChannels(env)).toEqual(['-100real']);
    expect(warming()).toBe(false);
    expect(newId()).not.toBe(newId());
    const real = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', real);
    await rtFetch('https://x.invalid/');
    expect(real).toHaveBeenCalledOnce();
  });

  it('预热作用域只跟着自己的调用链', async () => {
    let inside = false;
    const p = inWarmup({ fetch: async () => new Response(null) }, async () => { await Promise.resolve(); inside = warming(); });
    expect(warming()).toBe(false);
    await p;
    expect(inside).toBe(true);
    expect(() => inWarmup({ fetch: async () => new Response(null) }, () => lengthStream(1))).toThrow(WarmStop);
    expect(lengthStream(3).native).toBe(false);
  });
});

describe('一次性上传在进程内不签票据 / 回执 (#25)', () => {
  const run = async (size: number, chunk: number, asStream: boolean) => {
    const { DB, batches } = fakeDb();
    let n = 0;
    const sent: number[] = [];
    vi.stubGlobal('fetch', async (_u: string, init: RequestInit & { body: ReadableStream<Uint8Array> }) => {
      const buf = new Uint8Array(await new Response(init.body).arrayBuffer());
      sent.push(buf.length);
      n++;
      return Response.json({ ok: true, result: { message_id: 100 + n, document: { file_id: `F${n}` } } });
    });
    const env = { DB, SIGNING_KEY: 'k', CHUNK_SIZE: String(chunk) } as never;
    const p = { id: 'admin', scopes: new Set(['write']), rootId: 'root' };
    const parent = { id: 'root', parent_id: null, name: '', kind: 'dir', size: 0, mime: null, blob_id: null, created_at: 0, updated_at: 0, deleted_at: null } as const;
    const bytes = new Uint8Array(size).fill(9);
    const body = asStream ? new Response(bytes).body! : new Response(bytes).body!;
    const node = await uploadStream(env, p, { parentId: 'root', parent, name: 'a.bin', size }, body);
    const blob = batches[0].find((s) => s.sql.startsWith('INSERT INTO blobs'))!;
    return { node, manifest: JSON.parse(String(blob.args[4])), sent };
  };
  it('单片: 清单 1 项, 字节数对', async () => {
    const r = await run(5, 19 * 1024 * 1024, true);
    expect(r.manifest).toEqual([{ c: '-100real', m: 101, b: '42', f: 'F1', s: 5 }]);
    expect(r.node.size).toBe(5);
  });
  it('多片: 清单按顺序, 每片大小对', async () => {
    const r = await run(5, 2, true);
    expect(r.manifest.map((x: { m: number; s: number }) => [x.m, x.s])).toEqual([[101, 2], [102, 2], [103, 1]]);
  });
});

describe("大文件的分片轮转到多个频道 (#25)", () => {
  it("从票据频道起轮转, 第 0 片不变; 票据频道不再活跃时整份用它", () => {
    const ch = ["a", "b", "c"];
    expect([0, 1, 2, 3, 4].map((i) => chunkChannel(ch, "b", i))).toEqual(["b", "c", "a", "b", "c"]);
    expect(chunkChannel(ch, "x", 5)).toBe("x");
    expect(chunkChannel(["a"], "a", 7)).toBe("a");
  });
});

describe("一次性上传原始 body 限一片 (#25)", () => {
  it("超过 CHUNK_SIZE 回 413, 不建目录不读 body", async () => {
    const { DB, batches } = fakeDb();
    const env = { DB, SIGNING_KEY: "k", ADMIN_TOKEN: "adm", CHUNK_SIZE: "10" };
    const r = await app().request("/api/v1/upload?name=a.bin&path=/x/y", { method: "POST", body: "x".repeat(11), headers: { authorization: "Bearer adm", "content-type": "application/octet-stream", "content-length": "11" } }, env);
    expect(r.status).toBe(413);
    expect(((await r.json()) as { error: string }).error).toMatch(/chunked upload/);
    expect(batches.length).toBe(0);
  });
});
