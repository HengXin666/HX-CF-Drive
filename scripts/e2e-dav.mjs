// WebDAV 外部接入 (#50) 前后对比: 对一个本地 Worker 跑同一组场景, 输出 markdown 表格
//   BASE=http://127.0.0.1:8792 ADMIN=test-admin RCLONE=/path/to/rclone node scripts/e2e-dav.mjs
// 本地配合 wrangler dev + scripts/mock-tg.mjs; .dev.vars 开 D1_METER=1 时另出一张 D1 行数表
// 本地没有 CF 的 100 MB 请求体上限, 所以 150 MB 直接 PUT 在本地能过, 线上会 413 (见表格注释)
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.env.BASE ?? 'http://127.0.0.1:8792';
const ADMIN = process.env.ADMIN ?? 'test-admin';
const CHANNEL = process.env.CHANNEL ?? '-1001234567890';
const RCLONE = process.env.RCLONE ?? 'rclone';
const SIZE = Number(process.env.SIZE_MB ?? 150) * 1024 * 1024;
const P = `/e2edav-${Date.now()}`;
const AUTH = { Authorization: 'Basic ' + Buffer.from(`me:${ADMIN}`).toString('base64') };
const MTIME = Date.UTC(2020, 0, 2, 3, 4, 5); // 源文件 mtime: 2020-01-02 03:04:05 UTC
const rows = [];
const meter = [];
const add = (k, scene, result, detail) => rows.push(`| ${k} | ${scene} | ${result} | ${String(detail).replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`);
const d1 = (label, r) => { const v = r.headers.get('X-D1-Rows'); if (v) meter.push(`| ${label} | ${v} |`); };
const dav = (p, init = {}) => fetch(BASE + p, { ...init, headers: { ...AUTH, ...(init.headers ?? {}) } });
const short = (s, n = 140) => (s.length > n ? s.slice(0, n) + '…' : s);

await fetch(`${BASE}/api/v1/admin/maintenance`, { method: 'POST', headers: { Authorization: `Bearer ${ADMIN}` } });
await fetch(`${BASE}/api/v1/admin/channels`, { method: 'POST', headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: CHANNEL }) });
await dav(`/dav${P}`, { method: 'MKCOL' });

// (a) 不带 Content-Length 的 PUT (Transfer-Encoding: chunked, Finder 的做法)
{
  const body = crypto.randomBytes(300 * 1024);
  const stream = new ReadableStream({ start(c) { c.enqueue(body.subarray(0, 1000)); c.enqueue(body.subarray(1000)); c.close(); } });
  const r = await dav(`/dav${P}/chunked.bin`, { method: 'PUT', body: stream, duplex: 'half' });
  const txt = await r.text();
  const back = r.ok ? Buffer.from(await (await dav(`/dav${P}/chunked.bin`)).arrayBuffer()) : null;
  add('a', 'PUT 300 KB, Transfer-Encoding: chunked', r.ok && back?.equals(body) ? `✅ ${r.status}` : `❌ ${r.status}`, r.ok ? (back?.equals(body) ? '读回内容一致' : '读回不一致') : short(txt));
}

// (b) PROPFIND Depth: infinity
{
  const r = await dav(`/dav${P}/`, { method: 'PROPFIND', headers: { Depth: 'infinity' } });
  const txt = await r.text();
  add('b', 'PROPFIND Depth: infinity', r.status === 403 && txt.includes('propfind-finite-depth') ? `✅ ${r.status}` : `❌ ${r.status}`, r.status === 207 ? `207, 实际只列了一层 (${(txt.match(/<D:response>/g) ?? []).length} 项), 客户端会误以为拿到了整棵树` : short(txt.replace(/<\?xml[^>]*>\s*/, '')));
}

// (c) PUT 带 X-OC-Mtime, PROPFIND 读回
{
  const want = new Date(MTIME).toUTCString();
  const r = await dav(`/dav${P}/mtime.txt`, { method: 'PUT', body: 'hello', headers: { 'Content-Length': '5', 'X-OC-Mtime': String(MTIME / 1000) } });
  d1('PUT 5 B (带 X-OC-Mtime)', r);
  const acc = r.headers.get('X-OC-MTime');
  const pf = await dav(`/dav${P}/mtime.txt`, { method: 'PROPFIND', headers: { Depth: '0' } });
  const got = /<D:getlastmodified>([^<]+)</.exec(await pf.text())?.[1];
  add('c', 'PUT 带 X-OC-Mtime: 1577934245, PROPFIND 读回 getlastmodified', got === want ? '✅' : '❌', `读回 ${got} (源 ${want}); 响应头 X-OC-MTime: ${acc ?? '无'}`);
}

// (d)(e)(f) rclone
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2edav-'));
const src = path.join(tmp, 'big.bin');
{
  const fd = fs.openSync(src, 'w');
  const block = crypto.randomBytes(8 * 1024 * 1024);
  for (let w = 0; w < SIZE; w += block.length) fs.writeSync(fd, block, 0, Math.min(block.length, SIZE - w));
  fs.closeSync(fd);
  fs.utimesSync(src, MTIME / 1000, MTIME / 1000);
}
const obscured = spawnSync(RCLONE, ['obscure', ADMIN], { encoding: 'utf8' }).stdout.trim();
function rclone(vendor, url, args) {
  const env = { ...process.env, TZ: 'UTC', RCLONE_WEBDAV_URL: url, RCLONE_WEBDAV_VENDOR: vendor, RCLONE_WEBDAV_USER: 'me', RCLONE_WEBDAV_PASS: obscured, RCLONE_CONFIG: '/dev/null' };
  const t0 = Date.now();
  const r = spawnSync(RCLONE, [...args, '--retries', '1', '--low-level-retries', '2', '--webdav-nextcloud-chunk-size', '19Mi'], { env, encoding: 'utf8', maxBuffer: 64 << 20 });
  const err = (r.stderr ?? '').split('\n').filter((l) => /ERROR|NOTICE|Failed|differences|hashes|matching/i.test(l)).map((l) => l.replace(/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d /, '')).slice(-3).join(' / ');
  return { code: r.status, out: (r.stdout ?? '').trim(), err, sec: ((Date.now() - t0) / 1000).toFixed(1) };
}
const MB = `${SIZE / 1024 / 1024} MB`;
const NC = `${BASE}/remote.php/dav/files/me`;
const dNc = rclone('nextcloud', NC, ['copyto', src, `:webdav:${P}/nc.bin`]);
add('d', `rclone vendor=nextcloud copyto ${MB} (url=/remote.php/dav/files/me, 19Mi 分块)`, dNc.code === 0 ? '✅' : `❌ exit ${dNc.code}`, dNc.code === 0 ? `${dNc.sec}s, 每块 ≤ 19 MiB, 不受 CF 100 MB 上限影响` : short(dNc.err, 220));
const dDav = rclone('other', `${BASE}/dav`, ['copyto', src, `:webdav:${P}/other.bin`]);
add('d\'', `rclone vendor=other copyto ${MB} (url=/dav, 一个 PUT)`, dDav.code === 0 ? '⚠️ 本地通过' : `❌ exit ${dDav.code}`, `${dDav.code === 0 ? `${dDav.sec}s` : short(dDav.err, 160)}; 线上一个请求体 > 100 MB 会被 CF 413 (developers.cloudflare.com/workers/platform/limits/#request-limits)`);

// (e) lsl 的时间是否等于源文件 mtime; nextcloud 没传上去时看 /dav 那份
const srcTime = new Date(MTIME).toISOString().replace('T', ' ').replace('Z', '').replace(/\.(\d+)/, (_, f) => '.' + f.padEnd(9, '0'));
const pick = dNc.code === 0 ? { vendor: 'nextcloud', url: NC, name: 'nc.bin' } : { vendor: 'other', url: `${BASE}/dav`, name: 'other.bin' };
{
  const l = rclone(pick.vendor, pick.url, ['lsl', `:webdav:${P}/`, '--include', pick.name]);
  const line = l.out.split('\n').find((x) => x.endsWith(pick.name)) ?? '';
  const t = line.trim().split(/\s+/).slice(1, 3).join(' ');
  add('e', `rclone lsl (${pick.vendor}) 的时间 = 源 mtime`, t === srcTime ? '✅' : '❌', `lsl: ${t || l.err || '(无)'}; 源: ${srcTime}`);
}
// (f) rclone check: 大小 + 哈希
{
  // check 按名字配对: 远端名字不同, 先在本地放一个同名硬链接
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'e2edav-c-'));
  fs.linkSync(src, path.join(dir2, pick.name));
  const c2 = rclone(pick.vendor, pick.url, ['check', dir2, `:webdav:${P}/`, '--include', pick.name]);
  const hashed = !/hashes could not be checked|No common hash|size only/i.test(c2.err);
  add('f', `rclone check (${pick.vendor}) 大小 + 哈希`, c2.code === 0 ? (hashed ? '✅ 大小 + SHA1' : '⚠️ 只比了大小') : `❌ exit ${c2.code}`, c2.err || c2.out || '(无输出)');
  // SHA1 是上传时客户端自己声明的, 只证明元数据一致; 再按内容抽样比对 (跨块边界的 Range)。
  // 不整份下载: 本地 workerd 连 mock-tg 下载大文件会耗尽文件描述符 (Too many open files, 和本改动无关)
  const local = fs.readFileSync(src);
  const K = 19 * 1024 * 1024;
  const spots = [0, K - 512 * 1024, 4 * K + 123, SIZE - 1024 * 1024];
  const bad = [];
  for (const off of spots) {
    const r = spawnSync(RCLONE, ['cat', `:webdav:${P}/${pick.name}`, '--offset', String(off), '--count', String(1024 * 1024)], {
      env: { ...process.env, RCLONE_WEBDAV_URL: pick.url, RCLONE_WEBDAV_VENDOR: pick.vendor, RCLONE_WEBDAV_USER: 'me', RCLONE_WEBDAV_PASS: obscured, RCLONE_CONFIG: '/dev/null' }, maxBuffer: 8 << 20,
    });
    if (!Buffer.from(r.stdout ?? []).equals(local.subarray(off, off + 1024 * 1024))) bad.push(off);
  }
  add('f\'', `rclone cat --offset 抽样比对内容 (${pick.vendor}, 4 段 x 1 MiB, 含跨块边界)`, bad.length ? `❌ ${bad.length} 段不一致` : '✅', bad.length ? `偏移 ${bad.join(', ')}` : `偏移 ${spots.join(', ')} 全部一致`);
  fs.rmSync(dir2, { recursive: true, force: true });
}

// D1 行数 (D1_METER=1 时): 一次 nextcloud 分块上传的每一步, 以及带 checksums 的 PROPFIND
{
  const U = `/remote.php/dav/uploads/me/e2e-meter-${Date.now()}`;
  // 基线没有这个路由 (落到静态资源, 本地偶尔直接断开连接), 失败就跳过
  const r0 = await dav(U, { method: 'MKCOL' }).catch(() => null);
  if (r0?.status === 201) {
    d1('分块 MKCOL', r0);
    const part = crypto.randomBytes(1024 * 1024);
    for (let i = 0; i < 3; i++) {
      const n = `${String(i * part.length).padStart(15, '0')}-${String((i + 1) * part.length - 1).padStart(15, '0')}`;
      const r = await dav(`${U}/${n}`, { method: 'PUT', body: part, headers: { 'Content-Length': String(part.length) } });
      d1(`分块 PUT 第 ${i + 1} 块 (1 MiB)`, r);
    }
    const mv = await dav(`${U}/.file`, { method: 'MOVE', headers: { Destination: `${BASE}/remote.php/dav/files/me${P}/meter.bin`, 'X-OC-Mtime': String(MTIME / 1000) } });
    d1(`分块 MOVE .file (3 块, 新文件, 状态 ${mv.status})`, mv);
  }
  const body = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><d:getlastmodified/><d:getcontentlength/><d:resourcetype/><oc:checksums/></d:prop></d:propfind>';
  const n = (await (await dav(`/dav${P}/`, { method: 'PROPFIND', headers: { Depth: '1' } })).text()).match(/<D:response>/g)?.length ?? 0;
  d1(`PROPFIND Depth 1 带 oc:checksums (${n - 1} 个子项)`, await dav(`/dav${P}/`, { method: 'PROPFIND', body, headers: { Depth: '1', 'Content-Type': 'application/xml' } }));
  d1(`PROPFIND Depth 1 Finder 式 (不要 checksums, ${n - 1} 个子项)`, await dav(`/dav${P}/`, { method: 'PROPFIND', body: '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:getlastmodified/></D:prop></D:propfind>', headers: { Depth: '1' } }));
  d1('PROPFIND Depth 0 单个文件带 oc:checksums', await dav(`/dav${P}/mtime.txt`, { method: 'PROPFIND', body, headers: { Depth: '0' } }));
}
fs.rmSync(tmp, { recursive: true, force: true });

console.log(`| # | 场景 | 结果 | 详情 |\n| --- | --- | --- | --- |\n${rows.join('\n')}`);
if (meter.length) console.log(`\n| 请求 | D1 (查询 / 行读 / 行写) |\n| --- | --- |\n${meter.join('\n')}`);
