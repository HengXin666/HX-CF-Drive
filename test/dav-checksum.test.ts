import { describe, expect, it } from 'vitest';
import { setup, sqlite } from './davHarness';
import { ocSha1 } from '../src/routes/davXml';

const SHA1 = 'c22b5f9178342609428d6f51b2c5af4c0bde6a42'; // sha1("hi")
const SHA256 = '8f434346648f6b96df89dda901c5176b10a6d83961dd3c1ac88b59b2dc327aa4';
// rclone vendor=nextcloud 列目录时发的请求体
const RCLONE = `<?xml version="1.0"?>
<d:propfind  xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">
 <d:prop><d:displayname /><d:getlastmodified /><d:getcontentlength /><d:resourcetype /><oc:checksums /><oc:permissions /></d:prop>
</d:propfind>`;
const FINDER = `<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:getlastmodified/><D:getcontentlength/><D:resourcetype/></D:prop></D:propfind>`;

describe('OC-Checksum 解析', () => {
  it('取 SHA1, 别的忽略', () => {
    expect(ocSha1(`SHA1:${SHA1}`)).toBe(SHA1);
    expect(ocSha1(`MD5:49f68a5c8493ec2c0bf489821c21fc3b SHA1:${SHA1.toUpperCase()}`)).toBe(SHA1);
    expect(ocSha1('MD5:49f68a5c8493ec2c0bf489821c21fc3b')).toBeNull();
    expect(ocSha1(undefined)).toBeNull();
  });
});

describe.skipIf(!sqlite)('PROPFIND oc:checksums', () => {
  async function seeded() {
    const s = setup();
    await s.req('/dav/a.txt', { method: 'PUT', body: 'hi', headers: { 'content-length': '2', 'oc-checksum': `SHA1:${SHA1}` } });
    await s.req('/dav/b.txt', { method: 'PUT', body: 'yo', headers: { 'content-length': '2' } });
    await s.req('/dav/e.txt', { method: 'PUT', body: '', headers: { 'content-length': '0' } });
    await s.req('/dav/sub', { method: 'MKCOL' });
    const blob = (s.row("SELECT blob_id FROM nodes WHERE name = 'a.txt'") as { blob_id: string }).blob_id;
    s.db.prepare('UPDATE blobs SET sha256 = ? WHERE id = ?').run(SHA256, blob);
    return s;
  }
  const entry = (xml: string, name: string) => xml.split('<D:response>').find((x) => x.includes(`<D:displayname>${name}</D:displayname>`))!;

  it('rclone 点名要 checksums: 有 SHA1 / SHA256 的文件带上, 没有的不带, 目录不带', async () => {
    const { req } = await seeded();
    const xml = await (await req('/dav/', { method: 'PROPFIND', body: RCLONE, headers: { depth: '1' } })).text();
    expect(xml).toMatch(/xmlns:oc="http:\/\/owncloud.org\/ns"/);
    expect(entry(xml, 'a.txt')).toMatch(`<oc:checksums><oc:checksum>SHA1:${SHA1} SHA256:${SHA256}</oc:checksum></oc:checksums>`);
    expect(entry(xml, 'b.txt')).not.toMatch(/checksum/);
    expect(entry(xml, 'sub')).not.toMatch(/checksum/);
    expect(entry(xml, 'e.txt')).toMatch(/SHA1:da39a3ee5e6b4b0d3255bfef95601890afd80709/);
  });
  it('allprop (空请求体) 也带; Depth 0 单个文件也带', async () => {
    const { req } = await seeded();
    expect(entry(await (await req('/dav/', { method: 'PROPFIND', headers: { depth: '1' } })).text(), 'a.txt')).toMatch(/SHA1:/);
    expect(await (await req('/dav/a.txt', { method: 'PROPFIND', body: RCLONE, headers: { depth: '0' } })).text()).toMatch(`SHA1:${SHA1}`);
  });
  it('Finder 这类没要 checksums 的请求: 不 JOIN, 不带', async () => {
    const { req } = await seeded();
    expect(await (await req('/dav/', { method: 'PROPFIND', body: FINDER, headers: { depth: '1' } })).text()).not.toMatch(/checksum>/);
  });
  it('PATCH X-Recalculate-Hash: 有存就回 OC-Checksum, 没有 204 不带', async () => {
    const { req } = await seeded();
    const a = await req('/dav/a.txt', { method: 'PATCH', headers: { 'x-recalculate-hash': 'sha1' } });
    expect(a.status).toBe(204);
    expect(a.headers.get('OC-Checksum')).toBe(`SHA1:${SHA1}`);
    const b = await req('/dav/b.txt', { method: 'PATCH', headers: { 'x-recalculate-hash': 'sha1' } });
    expect(b.status).toBe(204);
    expect(b.headers.get('OC-Checksum')).toBeNull();
    expect((await req('/dav/nope', { method: 'PATCH', headers: { 'x-recalculate-hash': 'sha1' } })).status).toBe(404);
  });
});
