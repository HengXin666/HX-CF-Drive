import { describe, expect, it } from 'vitest';
import { chunkedBody, setup, sqlite, tgFiles } from './davHarness';

const enc = new TextEncoder();

describe.skipIf(!sqlite)('WebDAV PUT 不带 Content-Length', () => {
  it('一片以内: 原生读入后照常上传, 内容一致', async () => {
    const { req, row } = setup(64);
    const r = await req('/dav/a.txt', { method: 'PUT', body: chunkedBody(enc.encode('hello chunked')) });
    expect(r.status).toBe(201);
    const n = row("SELECT size, blob_id FROM nodes WHERE name = 'a.txt'") as { size: number; blob_id: string };
    expect(n.size).toBe(13);
    const m = JSON.parse((row('SELECT manifest FROM blobs WHERE id = ?', n.blob_id) as { manifest: string }).manifest);
    expect(new TextDecoder().decode(tgFiles.get(m[0].f))).toBe('hello chunked');
    const got = await req('/dav/a.txt');
    expect(await got.text()).toBe('hello chunked');
  });
  it('超过一片: 413, 提示改用分块上传', async () => {
    const { req } = setup(8);
    const r = await req('/dav/b.bin', { method: 'PUT', body: chunkedBody(new Uint8Array(9)) });
    expect(r.status).toBe(413);
    expect(await r.text()).toMatch(/chunked upload/);
  });
  it('X-Expected-Entity-Length 已超: 不读请求体直接 413', async () => {
    const { req } = setup(8);
    const r = await req('/dav/c.bin', { method: 'PUT', body: chunkedBody(new Uint8Array(4)), headers: { 'x-expected-entity-length': '100' } });
    expect(r.status).toBe(413);
  });
});
