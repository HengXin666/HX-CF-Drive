import { afterEach, describe, expect, it, vi } from 'vitest';
import { invalidateBotCache, invalidateChannelCache } from '../src/drivers/tg';
import { uploadFormPass } from '../src/services/multipart';

function fakeDb() {
  const batches: { sql: string; args: unknown[] }[][] = [];
  const stmt = (sql: string, args: unknown[] = []) => ({
    sql, args,
    bind: (...a: unknown[]) => stmt(sql, a),
    first: async () => null,
    all: async () => ({ results: sql.includes('FROM bots') ? [{ id: '42', token: '42:t', username: null, status: 'active' }] : sql.includes('FROM channels') ? [{ id: '-100c' }] : [] }),
    run: async () => ({ meta: { changes: 1 } }),
  });
  return { batches, DB: { prepare: (sql: string) => stmt(sql), batch: async (s: { sql: string; args: unknown[] }[]) => { batches.push(s); return []; } } };
}

afterEach(() => { vi.unstubAllGlobals(); invalidateBotCache(); invalidateChannelCache(); });

describe('multipart 原样直通 TG (review #25)', () => {
  it('转给 TG 的是合法表单: 我们的字段 + document = 客户端的第一个文件; 大小取 TG 回的', async () => {
    const data = new Uint8Array(100 * 1024).map((_, i) => (i * 7) & 255);
    const fd = new FormData();
    fd.append('note', 'hello');
    fd.append('file', new Blob([data], { type: 'image/png' }), 'a.png');
    const req = new Request('http://x/', { method: 'POST', body: fd });
    const ct = req.headers.get('content-type')!;
    const body = new Uint8Array(await req.arrayBuffer());
    let got: { chat: string | null; doc: Uint8Array; notify: string | null } | null = null;
    vi.stubGlobal('fetch', async (_u: string, init: RequestInit & { body: ReadableStream<Uint8Array> }) => {
      const f = await new Request('http://tg/', { method: 'POST', headers: init.headers as HeadersInit, body: init.body, duplex: 'half' } as RequestInit).formData();
      const doc = f.get('document') as unknown as File;
      got = { chat: f.get('chat_id') as string, doc: new Uint8Array(await doc.arrayBuffer()), notify: f.get('disable_notification') as string };
      return Response.json({ ok: true, result: { message_id: 7, document: { file_id: 'F', file_size: doc.size } } });
    });
    const { DB, batches } = fakeDb();
    const env = { DB, SIGNING_KEY: 'k', CHUNK_SIZE: String(19 * 1024 * 1024) } as never;
    const p = { id: 'admin', scopes: new Set(['write']), rootId: 'root' };
    const parent = { id: 'root', parent_id: null, name: '', kind: 'dir', size: 0, mime: null, blob_id: null, created_at: 0, updated_at: 0, deleted_at: null } as const;
    const node = await uploadFormPass(env, p, { parentId: 'root', parent, rename: (n) => `x-${n}` }, new Response(body).body!, ct, body.length);
    expect(got!.chat).toBe('-100c');
    expect(got!.notify).toBe('true');
    expect(got!.doc).toEqual(data);
    expect(node.size).toBe(data.length);
    expect(node.name).toBe('x-a.png');
    expect(node.mime).toBe('image/png');
    const blob = batches[0].find((s) => s.sql.startsWith('INSERT INTO blobs'))!;
    expect(JSON.parse(String(blob.args[4]))).toEqual([{ c: '-100c', m: 7, b: '42', f: 'F', s: data.length }]);
  });
  it('没有文件字段 400', async () => {
    const fd = new FormData();
    fd.append('note', 'x'.repeat(70 * 1024));
    const req = new Request('http://x/', { method: 'POST', body: fd });
    const body = new Uint8Array(await req.arrayBuffer());
    const { DB } = fakeDb();
    const env = { DB, SIGNING_KEY: 'k' } as never;
    const p = { id: 'admin', scopes: new Set(['write']), rootId: 'root' };
    await expect(uploadFormPass(env, p, { parentId: 'root' }, new Response(body).body!, req.headers.get('content-type')!, body.length)).rejects.toThrow(/field before the file is too large|no file/);
  });
});
