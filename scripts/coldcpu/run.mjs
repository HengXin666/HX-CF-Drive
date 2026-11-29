// 一个新进程 = 一个新 isolate。用法: node run.mjs <bundle> <场景> [请求数]; PROF=<文件> 录第一个请求的 CPU profile, SHOWWARM=1 打印预热结果
import { makeD1, meter } from './d1shim.mjs';
const [, , bundle, scen, repsArg] = process.argv;
const reps = Number(repsArg ?? 3);
// warm node internals so we only measure app code (workerd has these native)
await crypto.subtle.digest('SHA-256', new Uint8Array(1)); new Request('https://x/', { method: 'POST', body: 'x' }); new Response('x').text(); new URL('https://x/?a=1'); new TextEncoder().encode('x'); JSON.parse('{"a":1}');
{ const k = await crypto.subtle.importKey('raw', new Uint8Array(8), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); await crypto.subtle.sign('HMAC', k, new Uint8Array(1)); }
const cpu = () => { const u = process.cpuUsage(); return u.user + u.system; };
const DB = makeD1(new URL('../../migrations', import.meta.url).pathname);
const now = Date.now();
DB.raw.exec(`INSERT INTO bots (id, token, username, status, created_at) VALUES ('111','111:abc','b','active',${now});
INSERT INTO channels (id, title, status, created_at) VALUES ('-1001','c','active',${now});`);
const tokenPlain = 'tok_user_123456';
const th = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(tokenPlain)))].map((b) => b.toString(16).padStart(2, '0')).join('');
DB.raw.exec(`INSERT INTO tokens (id, name, token_hash, scopes, root_id, created_at) VALUES ('t1','u','${th}','read,write','root',${now})`);
// a 3-chunk file for download
const CH = 1024;
const man = JSON.stringify([0, 1, 2].map((i) => ({ c: '-1001', m: 10 + i, b: '111', f: 'F' + i, s: CH })));
DB.raw.exec(`INSERT INTO blobs (id,size,sha256,chunk_size,manifest,ref_count,created_at) VALUES ('B3',${3 * CH},NULL,${CH},'${man}',1,${now});
INSERT INTO nodes (id,parent_id,name,kind,size,mime,blob_id,created_at,updated_at) VALUES ('N3','root','three.bin','file',${3 * CH},'application/octet-stream','B3',${now},${now});`);
let msgId = 100;
globalThis.fetch = async (input, init) => {
  const req = input instanceof Request ? input : new Request(input, init);
  const u = new URL(req.url);
  if (u.pathname.endsWith('/sendDocument')) {
    if (req.body) { const r = req.body.getReader(); for (;;) { const { done } = await r.read(); if (done) break; } }
    return new Response(JSON.stringify({ ok: true, result: { message_id: ++msgId, document: { file_id: 'FID' + msgId, file_size: 1 } } }), { headers: { 'content-type': 'application/json' } });
  }
  if (u.pathname.endsWith('/getFile')) return new Response(JSON.stringify({ ok: true, result: { file_path: 'documents/x.bin' } }));
  if (u.pathname.includes('/file/bot')) return new Response(new Uint8Array(CH), { status: 200, headers: { 'content-length': String(CH) } });
  return new Response(JSON.stringify({ ok: true, result: {} }));
};
const env = {
  DB, ASSETS: { fetch: () => new Response('') }, ADMIN_TOKEN: 'admintoken', SIGNING_KEY: 'signkey-0123456789',
  CHUNK_SIZE: scen === 'dl3' ? String(CH) : '19922944', SUBREQ_BUDGET: '48', SEARCH_PER_MIN: '6', TRASH_DAYS: '7', TG_API_BASE: 'https://tg.mock', PATH_CACHE: '0', ORPHAN_SWEEP: '1',
};
const ctx = { waitUntil() {}, passThroughOnException() {} };
const body1k = new Uint8Array(1024).fill(7);
const auth = (t) => ({ Authorization: `Bearer ${t}` });
let n = 0;
function mk() {
  n++;
  switch (scen) {
    case 'raw': return new Request(`https://h/api/v1/upload?path=/p&name=a${n}.bin`, { method: 'POST', headers: { ...auth('admintoken'), 'Content-Type': 'application/octet-stream', 'Content-Length': '1024' }, body: body1k, duplex: 'half' });
    case 'rawtok': return new Request(`https://h/api/v1/upload?path=/p&name=a${n}.bin`, { method: 'POST', headers: { ...auth(tokenPlain), 'Content-Type': 'application/octet-stream', 'Content-Length': '1024' }, body: body1k, duplex: 'half' });
    case 'multi': { const b = 'XyZboundary0123456789abcdef'; const pre = `--${b}\r\nContent-Disposition: form-data; name="file"; filename="m${n}.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`; const post = `\r\n--${b}--\r\n`; const data = new Uint8Array([...new TextEncoder().encode(pre), ...body1k, ...new TextEncoder().encode(post)]); return new Request('https://h/api/v1/upload?path=/p', { method: 'POST', headers: { ...auth('admintoken'), 'Content-Type': `multipart/form-data; boundary=${b}`, 'Content-Length': String(data.length) }, body: data, duplex: 'half' }); }
    case 'mcp': return new Request('https://h/api/v1/mcp', { method: 'POST', headers: { ...auth('admintoken'), 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'upload', arguments: { dir: '/p', name: `mc${n}.bin`, base64: Buffer.from(body1k).toString('base64') } } }) });
    case 'dl3': return new Request('https://h/api/v1/files/N3/content', { headers: auth('admintoken') });
    case 'range': return new Request('https://h/api/v1/files/N3/content', { headers: { ...auth('admintoken'), Range: 'bytes=0-99' } });
    case 'health': return new Request('https://h/api/health');
    case 'stat': return new Request('https://h/api/v1/fs/stat?path=/', { headers: auth('admintoken') });
    case 'chunkinit': return new Request('https://h/api/v1/uploads', { method: 'POST', headers: { ...auth('admintoken'), 'Content-Type': 'application/json' }, body: JSON.stringify({ path: '/p', name: `c${n}.bin`, size: 1024 }) });
  }
}
// warm the harness itself (mock fetch, D1 shim, node web streams) so the cold number is app code only
{
  const ts = new TransformStream(); const w = ts.writable.getWriter();
  const fp = fetch('https://tg.mock/bot1/sendDocument', { method: 'POST', body: ts.readable, duplex: 'half', headers: { 'Content-Type': 'multipart/form-data; boundary=x' } });
  await w.write(new Uint8Array(10)); await w.close(); await (await fp).json();
  const rs = new Request('https://x/', { method: 'POST', body: new Uint8Array(100), duplex: 'half' }).body;
  try { const br = rs.getReader({ mode: 'byob' }); await br.read(new Uint8Array(100)); br.releaseLock(); } catch {}
  const t2 = new TransformStream(); const p2 = new Request('https://x/', { method: 'POST', body: new Uint8Array(10), duplex: 'half' }).body.pipeTo(t2.writable, { preventClose: true }); const rd = t2.readable.getReader(); await rd.read(); await p2;
  await (await fetch('https://tg.mock/file/bot1/x')).arrayBuffer(); await (await fetch('https://tg.mock/bot1/getFile', { method: 'POST', body: '{}' })).json();
  await DB.prepare('SELECT 1 AS a').first(); await DB.prepare('SELECT 1 AS a').all(); await DB.batch([DB.prepare('UPDATE bots SET username = ? WHERE id = ?').bind('b', 'zz')]);
  new Response(JSON.stringify({ a: 1 }), { headers: { 'content-type': 'application/json' } }).headers.get('x');
  await new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(3)); c.close(); } })).arrayBuffer();
  btoa('abc'); atob('YWJj'); crypto.randomUUID(); crypto.getRandomValues(new Uint8Array(4));
}
if (process.env.NOWARM) globalThis.__HXD_NO_WARMUP__ = true;
// 模拟 workerd 全局作用域的限制: 预热期间不许建带 body 的 Request / Response, 不许建 TransformStream
const RealReq = Request, RealRes = Response, RealTS = TransformStream;
let gs = true;
const deny = () => { throw new Error('Disallowed operation called within global scope'); };
globalThis.Request = class extends RealReq { constructor(u, i) { if (gs && i?.body != null) deny(); super(u, i); } };
globalThis.Response = class extends RealRes { constructor(b, i) { if (gs && b != null) deny(); super(b, i); } static json(d, i) { if (gs) deny(); return RealRes.json(d, i); } };
globalThis.TransformStream = class extends RealTS { constructor(...a) { if (gs) deny(); super(...a); } };
const t0 = cpu();
const m = await import(bundle);
if (process.env.SHOWWARM) console.error(JSON.stringify(await globalThis.__HXD_WARMUP__)); else await globalThis.__HXD_WARMUP__;
gs = false; globalThis.Request = RealReq; globalThis.Response = RealRes; globalThis.TransformStream = RealTS;
const imp = cpu() - t0;
if (process.env.PRE) for (const u of process.env.PRE.split(',')) { const sv = scen; await (await m.default.fetch(new Request('https://h' + u, { headers: auth('admintoken') }), env, ctx)).arrayBuffer(); }
const out = [];
const PROF = process.env.PROF;
let sess;
if (PROF) { const { Session } = await import('node:inspector/promises'); sess = new Session(); sess.connect(); await sess.post('Profiler.enable'); await sess.post('Profiler.setSamplingInterval', { interval: 10 }); }
for (let i = 0; i < reps; i++) {
  const req = mk();
  if (PROF && i === 0) await sess.post('Profiler.start');
  meter.dbUs = 0;
  const a = cpu();
  const res = await m.default.fetch(req, env, ctx);
  const buf = await res.arrayBuffer();
  const d = cpu() - a - meter.dbUs;
  if (PROF && i === 0) { const { profile } = await sess.post('Profiler.stop'); (await import('node:fs')).writeFileSync(PROF, JSON.stringify(profile)); }
  if (res.status >= 300) console.error(scen, res.status, new TextDecoder().decode(buf).slice(0, 300));
  out.push((d / 1000).toFixed(2));
}
console.log(JSON.stringify({ scen, imp: +(imp / 1000).toFixed(1), reqs: out.map(Number) }));
