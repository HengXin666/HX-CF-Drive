// #25 端到端: multipart 不用 formData 之后的行为。BASE=http://127.0.0.1:8795 node scripts/e2e-25.mjs
// 本地配合 wrangler dev + scripts/mock-tg.mjs; 也可以对生产跑 (BASE=... ADMIN=... UA=...), 结束时删除测试目录
import crypto from 'node:crypto';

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

const a = rnd(1000), b = rnd(300 * 1024);
let r = await form([['note', 'x'], ['file', a, 'a.bin'], ['file', b, 'b.bin']]);
ok(r.status === 200 && r.body.files?.length === 2, `小表单多个文件 (${r.status})`);
ok(sha(await content(r.body.files[0].node.id)) === sha(a) && sha(await content(r.body.files[1].node.id)) === sha(b), '小表单内容一致');

const big = rnd(5 * MB + 123);
r = await form([['note', 'x'], ['file', big, 'big.bin']]);
ok(r.status === 200 && r.body.data?.node?.size === big.length, `大表单单文件流式 (${r.status})`);
ok(sha(await content(r.body.data.node.id)) === sha(big), '大表单内容一致');

r = await form([['file', big, 'bad.bin'], ['after', 'x']]);
ok(r.status === 400, `大表单文件后还有字段 400 (${r.status} ${r.body.error})`);
ok((await stat(`${P}/bad.bin`)) === 404, '不合规的大表单没有提交');

const raw = rnd(5 * MB + 7);
const rr = await fetch(`${BASE}/api/v1/upload?path=${encodeURIComponent(P)}&name=raw.bin`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/octet-stream' }, body: raw });
const rj = await rr.json();
ok(rr.status === 200 && sha(await content(rj.data.node.id)) === sha(raw), '原始 body 5 MiB 内容一致');

const root = await (await fetch(`${BASE}/api/v1/fs/stat?path=${encodeURIComponent(P)}`, { headers: H })).json();
await fetch(`${BASE}/api/v1/fs/delete`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: root.node.id }) });
await fetch(`${BASE}/api/v1/fs/purge`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: root.node.id }) });
console.log(`\n全部通过: ${pass} 项`);
