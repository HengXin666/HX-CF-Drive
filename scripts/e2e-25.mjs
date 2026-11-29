// #25 端到端: multipart 不用 formData (表单 ≤ 1 MiB) + URL 远程上传按块读。BASE=http://127.0.0.1:8795 node scripts/e2e-25.mjs
// 本地配合 wrangler dev + scripts/mock-tg.mjs; 也可以对生产跑 (BASE=... ADMIN=... UA=...), 结束时删除测试目录
// URL 远程上传需要 Worker 能访问到本脚本起的 HTTP 服务 (REMOTE=http://127.0.0.1:8796, 默认本地); 对生产跑时设 REMOTE=0 跳过
import crypto from 'node:crypto';
import http from 'node:http';

const BASE = process.env.BASE ?? 'http://127.0.0.1:8795';
const H = { Authorization: `Bearer ${process.env.ADMIN ?? 'test-admin'}`, 'User-Agent': process.env.UA ?? 'hx-cf-drive-ci/1' };
const P = `/e2e25-${Date.now()}`;
let pass = 0;
const ok = (cond, msg) => { if (!cond) { console.error('✗', msg); process.exit(1); } pass++; console.log('✓', msg); };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const rnd = (n) => crypto.randomBytes(n);
const MB = 1024 * 1024;

async function form(parts, q = '') {
  const fd = new FormData();
  for (const [k, v, name] of parts) { if (name) fd.append(k, new Blob([v]), name); else fd.append(k, v); }
  const r = await fetch(`${BASE}/api/v1/upload?path=${encodeURIComponent(P)}${q}`, { method: 'POST', headers: H, body: fd });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
async function content(id) {
  return Buffer.from(await (await fetch(`${BASE}/api/v1/files/${id}/content`, { headers: H })).arrayBuffer());
}
async function stat(path) {
  return (await fetch(`${BASE}/api/v1/fs/stat?path=${encodeURIComponent(path)}`, { headers: H })).status;
}

const a = rnd(1000), b = rnd(30 * 1024);
let r = await form([['note', 'x'], ['file', a, 'a.bin'], ['file', b, 'b.bin']]);
ok(r.status === 200 && r.body.files?.length === 2, `小表单 (≤ 64 KiB) 多个文件 (${r.status})`);
ok(sha(await content(r.body.files[0].node.id)) === sha(a) && sha(await content(r.body.files[1].node.id)) === sha(b), '小表单内容一致');

// 大于 64 KiB 的表单原样直通 TG (review #25): 文件前面的字段跳过, 内容和大小一致
for (const n of [300 * 1024, 5 * MB + 3]) {
  const big = rnd(n);
  r = await form([['note', 'x'], ['file', big, `pass-${n}.bin`]]);
  ok(r.status === 200 && r.body.data?.node?.size === n && sha(await content(r.body.data.node.id)) === sha(big), `大表单直通 ${n} 字节内容一致 (${r.status} ${r.body.error ?? ''})`);
}
// 大表单里有两个文件: 报错, 不静默只存第一个
r = await form([['file', rnd(100 * 1024), 'two-a.bin'], ['file', rnd(100 * 1024), 'two-b.bin']]);
ok(r.status === 400 && /exactly one file/.test(r.body.error ?? '') && (await stat(`${P}/two-a.bin`)) === 404, `大表单两个文件 400 (${r.status} ${r.body.error})`);
// 超过一片: 413, 不建目录不提交
const huge = rnd(20 * MB);
r = await form([['file', huge, 'huge.bin']]);
ok(r.status === 413 && (await stat(`${P}/huge.bin`)) === 404, `超过一片的表单 413 (${r.status} ${r.body.error})`);

const raw = rnd(5 * MB + 7);
const rr = await fetch(`${BASE}/api/v1/upload?path=${encodeURIComponent(P)}&name=raw.bin`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/octet-stream' }, body: raw });
const rj = await rr.json();
ok(rr.status === 200 && sha(await content(rj.data.node.id)) === sha(raw), '原始 body 5 MiB 内容一致');

// URL 远程上传 (fetchurl): 1 片原生直通 / 长度未知读进内存 / 大文件每次 Range 拉 1 片直通
const REMOTE = process.env.REMOTE ?? 'http://127.0.0.1:8796';
if (REMOTE !== '0') {
  const blobs = { a: rnd(2 * MB + 5), c: rnd(60 * MB + 11) };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const buf = blobs[u.pathname.slice(1, 2)];
    if (!buf) { res.writeHead(404); return res.end(); }
    if (u.pathname.endsWith('/chunked')) { res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); for (let o = 0; o < buf.length; o += 7777) res.write(buf.subarray(o, o + 7777)); return res.end(); }
    const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '');
    if (m) {
      const s = Number(m[1]), e = Math.min(Number(m[2]), buf.length - 1);
      res.writeHead(206, { 'Content-Length': e - s + 1, 'Content-Range': `bytes ${s}-${e}/${buf.length}`, 'Accept-Ranges': 'bytes' });
      return res.end(buf.subarray(s, e + 1));
    }
    res.writeHead(200, { 'Content-Length': buf.length, 'Accept-Ranges': 'bytes', 'Content-Type': 'application/octet-stream' });
    res.end(buf);
  });
  const port = Number(new URL(REMOTE).port);
  await new Promise((ok_) => srv.listen(port, '127.0.0.1', ok_));
  const jf = async (path, body) => { const r = await fetch(BASE + path, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  let f = await jf('/api/v1/fs/fetch', { url: `${REMOTE}/a.bin`, path: P, name: 'url-a.bin' });
  ok(f.status === 200 && f.body.done && sha(await content(f.body.node.id)) === sha(blobs.a), `URL 上传 1 片 (原生直通) 内容一致 (${f.status} ${f.body.error ?? ''})`);
  f = await jf('/api/v1/fs/fetch', { url: `${REMOTE}/a/chunked`, path: P, name: 'url-a-chunked.bin' });
  ok(f.status === 200 && f.body.done && sha(await content(f.body.node.id)) === sha(blobs.a), `URL 上传无 Content-Length 内容一致 (${f.status} ${f.body.error ?? ''})`);
  f = await jf('/api/v1/fs/fetch', { url: `${REMOTE}/c.bin`, path: P, name: 'url-c.bin' });
  ok(f.status === 200 && f.body.done === false && f.body.receipts?.length === 1 && f.body.next === 1, `URL 上传大文件先用 Range 写第 1 片 (${f.status} ${f.body.error ?? ''})`);
  const all = [...f.body.receipts];
  let next = f.body.next, rounds = 0;
  while (next !== null && rounds++ < 10) {
    const more = await jf('/api/v1/uploads/fetch', { ticket: f.body.ticket, url: `${REMOTE}/c.bin`, from: next });
    if (more.status !== 200 || more.body.receipts.length !== 1) { ok(false, `Range 续拉 ${next} (${more.status} ${more.body.error ?? ''})`); }
    all.push(...more.body.receipts); next = more.body.next;
  }
  ok(next === null && all.length === 4, 'Range 每次续拉 1 片, 共 4 片');
  const cm = await jf('/api/v1/uploads/commit', { ticket: f.body.ticket, receipts: all });
  ok(cm.status === 200 && sha(await content(cm.body.node.id)) === sha(blobs.c), 'URL 上传 4 片内容一致');
  srv.close();
}

const root = await (await fetch(`${BASE}/api/v1/fs/stat?path=${encodeURIComponent(P)}`, { headers: H })).json();
await fetch(`${BASE}/api/v1/fs/delete`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: root.node.id }) });
await fetch(`${BASE}/api/v1/fs/purge`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: root.node.id }) });
console.log(`\n全部通过: ${pass} 项`);
