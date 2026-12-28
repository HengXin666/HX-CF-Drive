// Nextcloud 分块上传 (#50): rclone vendor=nextcloud 的请求序列, 块大小用 8 字节代替 10 MiB
import { describe, expect, it } from 'vitest';
import { setup, sqlite } from './davHarness';
import { checkParts } from '../src/routes/davChunk';
import { runMaintenance } from '../src/services/maintenance';

const U = '/remote.php/dav/uploads/me/rclone-chunked-upload-abc';
const F = '/remote.php/dav/files/me';
const name = (a: number, b: number) => `${String(a).padStart(15, '0')}-${String(b).padStart(15, '0')}`;
const enc = new TextEncoder();
const T = 1620284889;

async function rcloneUpload(req: ReturnType<typeof setup>['req'], data: Uint8Array, k: number, dest: string, extra: Record<string, string> = {}) {
  expect((await req(U + '/', { method: 'DELETE' })).status).toBe(204);
  expect((await req(U + '/', { method: 'MKCOL' })).status).toBe(201);
  for (let off = 0; off < data.length; off += k) {
    const part = data.subarray(off, Math.min(off + k, data.length));
    const r = await req(`${U}/${name(off, off + part.length - 1)}`, { method: 'PUT', body: part, headers: { 'content-length': String(part.length), 'content-type': 'application/x-www-form-urlencoded' } });
    expect(r.status).toBe(201);
  }
  return req(`${U}/.file`, { method: 'MOVE', headers: { destination: `http://localhost${F}${dest}`, ...extra } });
}

describe('checkParts', () => {
  const row = (idx: number, off: number | null, size: number) => ({ idx, off, size, ref: '{}', created_at: 0 });
  it('偏移式: 连续, 最后一块可小; 缺块 / 大小不一 / 超过上限 400', () => {
    expect(checkParts([row(0, 0, 8), row(8, 8, 8), row(16, 16, 3)], 8)).toEqual({ k: 8, total: 19 });
    expect(() => checkParts([row(0, 0, 8), row(16, 16, 3)], 8)).toThrow(/missing chunk before offset 16/);
    expect(() => checkParts([row(0, 0, 8), row(8, 8, 4), row(12, 12, 8)], 8)).toThrow(/webdav-nextcloud-chunk-size/);
    expect(() => checkParts([row(0, 0, 8), row(8, 8, 9)], 8)).toThrow(/webdav-nextcloud-chunk-size/);
  });
  it('序号式: 连续; 混用 400', () => {
    expect(checkParts([row(1, null, 4), row(2, null, 4), row(3, null, 1)], 8)).toEqual({ k: 4, total: 9 });
    expect(() => checkParts([row(1, null, 4), row(3, null, 4)], 8)).toThrow(/missing chunk before 3/);
    expect(() => checkParts([row(0, 0, 4), row(2, null, 4)], 8)).toThrow(/mixed/);
  });
});

describe.skipIf(!sqlite)('Nextcloud 分块上传', () => {
  it('rclone 序列: 3 块 → MOVE 写 blob + node, 内容 / mtime / sha1 正确, 会话行清掉', async () => {
    const { req, row, rows } = setup(8);
    const data = enc.encode('0123456789abcdefXYZ'); // 19 字节, 8 + 8 + 3
    await req(`${F}/dir`, { method: 'MKCOL' });
    expect((rows('SELECT * FROM upload_parts') as unknown[]).length).toBe(0);
    const sha1 = 'a'.repeat(40);
    const r = await rcloneUpload(req, data, 8, '/dir/big.bin', { 'x-oc-mtime': String(T), 'oc-checksum': `SHA1:${sha1}` });
    expect(r.status).toBe(201);
    expect(r.headers.get('X-OC-MTime')).toBe('accepted');
    const n = row("SELECT size, mtime, blob_id FROM nodes WHERE name = 'big.bin'") as { size: number; mtime: number; blob_id: string };
    expect(n).toMatchObject({ size: 19, mtime: T * 1000 });
    const b = row('SELECT chunk_size, sha1, manifest FROM blobs WHERE id = ?', n.blob_id) as { chunk_size: number; sha1: string; manifest: string };
    expect(b.chunk_size).toBe(8);
    expect(b.sha1).toBe(sha1);
    expect(JSON.parse(b.manifest).map((x: { s: number }) => x.s)).toEqual([8, 8, 3]);
    expect((rows('SELECT * FROM upload_parts') as unknown[]).length).toBe(0);
    // 两种前缀读回同一个文件, 含跨块 Range
    expect(await (await req(`${F}/dir/big.bin`)).text()).toBe('0123456789abcdefXYZ');
    expect(await (await req('/dav/dir/big.bin', { headers: { range: 'bytes=6-17' } })).text()).toBe('6789abcdefXY');
    // 覆盖同名: 204
    expect((await rcloneUpload(req, enc.encode('short'), 8, '/dir/big.bin')).status).toBe(204);
    expect(await (await req(`${F}/dir/big.bin`)).text()).toBe('short');
  });
  it('/remote.php/dav/files/<user>: PROPFIND href 用同一前缀, 认证失败带 Basic 质询', async () => {
    const { req } = setup(8);
    await req(`${F}/a.txt`, { method: 'PUT', body: 'hi', headers: { 'content-length': '2' } });
    const xml = await (await req(`${F}/`, { method: 'PROPFIND', headers: { depth: '1' } })).text();
    expect(xml).toMatch('<D:href>/remote.php/dav/files/me/a.txt</D:href>');
    const bad = await req(`${F}/`, { method: 'PROPFIND', headers: { authorization: 'Basic ' + btoa('me:wrong') } });
    expect(bad.status).toBe(401);
    expect(bad.headers.get('WWW-Authenticate')).toMatch(/Basic/);
  });
  it('块超过一片 400 并提示 chunk-size; 偏移与长度不符 400; 缺块 MOVE 400; 无会话 404', async () => {
    const { req } = setup(8);
    const big = await req(`${U}/${name(0, 8)}`, { method: 'PUT', body: new Uint8Array(9), headers: { 'content-length': '9' } });
    expect(big.status).toBe(400);
    expect(await big.text()).toMatch(/--webdav-nextcloud-chunk-size 19Mi/);
    expect((await req(`${U}/${name(0, 9)}`, { method: 'PUT', body: new Uint8Array(8), headers: { 'content-length': '8' } })).status).toBe(400);
    await req(`${U}/${name(8, 15)}`, { method: 'PUT', body: new Uint8Array(8), headers: { 'content-length': '8' } });
    const mv = await req(`${U}/.file`, { method: 'MOVE', headers: { destination: `${F}/x.bin` } });
    expect(mv.status).toBe(400);
    expect(await mv.text()).toMatch(/missing chunk before offset 8/);
    expect((await req('/remote.php/dav/uploads/me/none/.file', { method: 'MOVE', headers: { destination: `${F}/x.bin` } })).status).toBe(404);
  });
  it('v2 序号式 + OC-Total-Length; 总长不符 400', async () => {
    const { req } = setup(8);
    const V = '/remote.php/dav/uploads/me/web-file-upload-1';
    await req(V, { method: 'MKCOL' });
    for (const [i, s] of [[1, 'abcd'], [2, 'efgh'], [3, 'ij']] as const) {
      expect((await req(`${V}/${i}`, { method: 'PUT', body: s, headers: { 'content-length': String(s.length) } })).status).toBe(201);
    }
    const listed = await (await req(V, { method: 'PROPFIND', headers: { depth: '1' } })).text();
    expect(listed.match(/<D:getcontentlength>/g)?.length).toBe(3);
    expect((await req(`${V}/.file`, { method: 'MOVE', headers: { destination: `/dav/v2.txt`, 'oc-total-length': '11' } })).status).toBe(400);
    expect((await req(`${V}/.file`, { method: 'MOVE', headers: { destination: `/dav/v2.txt`, 'oc-total-length': '10' } })).status).toBe(201);
    expect(await (await req('/dav/v2.txt')).text()).toBe('abcdefghij');
  });
  it('会话按令牌隔离; DELETE 放弃; 维护删掉超过 24 小时的行, 过期会话 MOVE 400', async () => {
    const { req, rows, db, env } = setup(8);
    await req(`${U}/${name(0, 3)}`, { method: 'PUT', body: 'abcd', headers: { 'content-length': '4' } });
    expect((rows('SELECT owner FROM upload_parts') as { owner: string }[]).map((r) => r.owner)).toEqual(['admin']);
    expect((await req(U, { method: 'DELETE' })).status).toBe(204);
    expect((rows('SELECT * FROM upload_parts') as unknown[]).length).toBe(0);
    await req(`${U}/${name(0, 3)}`, { method: 'PUT', body: 'abcd', headers: { 'content-length': '4' } });
    db.prepare('UPDATE upload_parts SET created_at = ?').run(Date.now() - 25 * 3600_000);
    const mv = await req(`${U}/.file`, { method: 'MOVE', headers: { destination: `${F}/old.bin` } });
    expect(mv.status).toBe(400);
    expect((rows('SELECT * FROM upload_parts') as unknown[]).length).toBe(0);
    await req(`${U}/${name(0, 3)}`, { method: 'PUT', body: 'abcd', headers: { 'content-length': '4' } });
    db.prepare('UPDATE upload_parts SET created_at = ?').run(Date.now() - 25 * 3600_000);
    const m = await runMaintenance({ ...env, ORPHAN_SWEEP: '0' } as never, { sweep: false });
    expect(m.staleParts).toBe(1);
  });
});
