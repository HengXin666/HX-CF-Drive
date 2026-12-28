import { describe, expect, it } from 'vitest';
import { setup, sqlite } from './davHarness';
import { ocMtime, proppatchMtime } from '../src/routes/davXml';
import { publicNode, type NodeRow } from '../src/lib/tree';

const T = Date.UTC(2021, 4, 6, 7, 8, 9); // 2021-05-06 07:08:09 UTC
const lastMod = async (res: Response, name: string) => {
  const xml = await res.text();
  const part = xml.split('<D:response>').find((x) => x.includes(`<D:displayname>${name}</D:displayname>`))!;
  return /<D:getlastmodified>([^<]+)</.exec(part)![1];
};

describe('mtime 解析', () => {
  it('X-OC-Mtime: 秒 (可带小数) → 毫秒, 非法为 null', () => {
    expect(ocMtime(String(T / 1000))).toBe(T);
    expect(ocMtime('1620284889.5')).toBe(1620284889500);
    expect(ocMtime('abc')).toBeNull();
    expect(ocMtime(undefined)).toBeNull();
    expect(ocMtime('0')).toBeNull();
  });
  it('PROPPATCH: Win32LastModifiedTime / getlastmodified / rclone 的 lastmodified 秒数; remove 里的不算', () => {
    const win = `<D:propertyupdate xmlns:D="DAV:" xmlns:Z="urn:schemas-microsoft-com:"><D:set><D:prop><Z:Win32CreationTime>Mon, 01 Jan 2001 00:00:00 GMT</Z:Win32CreationTime><Z:Win32LastModifiedTime>${new Date(T).toUTCString()}</Z:Win32LastModifiedTime></D:prop></D:set></D:propertyupdate>`;
    expect(proppatchMtime(win)).toBe(T);
    expect(proppatchMtime(`<d:propertyupdate xmlns:d="DAV:"><d:set><d:prop><d:getlastmodified>${new Date(T).toUTCString()}</d:getlastmodified></d:prop></d:set></d:propertyupdate>`)).toBe(T);
    expect(proppatchMtime(`<D:propertyupdate xmlns:D="DAV:">\n <D:set>\n  <D:prop>\n   <lastmodified xmlns="DAV:">${T / 1000}</lastmodified>\n  </D:prop>\n </D:set>\n</D:propertyupdate>`)).toBe(T);
    expect(proppatchMtime(`<D:propertyupdate xmlns:D="DAV:"><D:remove><D:prop><D:getlastmodified/></D:prop></D:remove></D:propertyupdate>`)).toBeNull();
    expect(proppatchMtime('')).toBeNull();
  });
  it('publicNode 只在有值时输出 mtime', () => {
    const n = { id: 'a', parent_id: 'root', name: 'x', kind: 'file', size: 1, mime: null, blob_id: 'b', created_at: 1, updated_at: 2, deleted_at: null } as NodeRow;
    expect('mtime' in publicNode(n)).toBe(false);
    expect('mtime' in publicNode({ ...n, mtime: null })).toBe(false);
    expect(publicNode({ ...n, mtime: T }).mtime).toBe(T);
  });
});

describe.skipIf(!sqlite)('WebDAV mtime', () => {
  it('PUT 带 X-OC-Mtime: 写入并回 accepted, PROPFIND 与 GET 读回源文件时间', async () => {
    const { req, row } = setup();
    const r = await req('/dav/a.txt', { method: 'PUT', body: 'hi', headers: { 'content-length': '2', 'x-oc-mtime': String(T / 1000) } });
    expect(r.status).toBe(201);
    expect(r.headers.get('X-OC-MTime')).toBe('accepted');
    expect((row("SELECT mtime FROM nodes WHERE name = 'a.txt'") as { mtime: number }).mtime).toBe(T);
    expect(await lastMod(await req('/dav/', { method: 'PROPFIND', headers: { depth: '1' } }), 'a.txt')).toBe(new Date(T).toUTCString());
    expect((await req('/dav/a.txt')).headers.get('Last-Modified')).toBe(new Date(T).toUTCString());
  });
  it('不带 X-OC-Mtime: 列为空, 不回 accepted, 时间退回 updated_at', async () => {
    const { req, row } = setup();
    const r = await req('/dav/b.txt', { method: 'PUT', body: 'hi', headers: { 'content-length': '2' } });
    expect(r.headers.get('X-OC-MTime')).toBeNull();
    const n = row("SELECT mtime, updated_at FROM nodes WHERE name = 'b.txt'") as { mtime: number | null; updated_at: number };
    expect(n.mtime).toBeNull();
    expect(await lastMod(await req('/dav/b.txt', { method: 'PROPFIND', headers: { depth: '0' } }), 'b.txt')).toBe(new Date(n.updated_at).toUTCString());
  });
  it('空文件也写 mtime', async () => {
    const { req, row } = setup();
    await req('/dav/e.txt', { method: 'PUT', body: '', headers: { 'content-length': '0', 'x-oc-mtime': String(T / 1000) } });
    expect((row("SELECT mtime FROM nodes WHERE name = 'e.txt'") as { mtime: number }).mtime).toBe(T);
  });
  it('PROPPATCH (rclone 写法) 只改 mtime, 207; COPY 带上 mtime; 不存在 404', async () => {
    const { req, row } = setup();
    await req('/dav/c.txt', { method: 'PUT', body: 'hi', headers: { 'content-length': '2' } });
    const before = row("SELECT name, size, updated_at FROM nodes WHERE name = 'c.txt'");
    const body = `<?xml version="1.0" encoding="utf-8" ?>\n<D:propertyupdate xmlns:D="DAV:">\n <D:set>\n  <D:prop>\n   <lastmodified xmlns="DAV:">${T / 1000}</lastmodified>\n  </D:prop>\n </D:set>\n</D:propertyupdate>\n`;
    const r = await req('/dav/c.txt', { method: 'PROPPATCH', body });
    expect(r.status).toBe(207);
    expect(await r.text()).toMatch(/HTTP\/1.1 200 OK/);
    expect(row("SELECT name, size, updated_at FROM nodes WHERE name = 'c.txt'")).toEqual(before);
    expect((row("SELECT mtime FROM nodes WHERE name = 'c.txt'") as { mtime: number }).mtime).toBe(T);
    expect((await req('/dav/c.txt', { method: 'COPY', headers: { destination: '/dav/d.txt' } })).status).toBe(201);
    expect((row("SELECT mtime FROM nodes WHERE name = 'd.txt'") as { mtime: number }).mtime).toBe(T);
    expect((await req('/dav/nope.txt', { method: 'PROPPATCH', body })).status).toBe(404);
  });
});
