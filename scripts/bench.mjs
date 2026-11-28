// 线上轻量实测: 每类操作独占一个整分钟, 便于按分钟从 CF GraphQL 取 CPU 和 D1 行数
// 推荐在 GitHub Actions 里跑 (没有本地代理): gh workflow run bench.yml (见 docs/BENCHMARK.md)
// 本地跑: env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy \
//   BASE=https://... ADMIN=... node scripts/bench.mjs > bench-client.json
// 总量约 260 次请求, 上传约 90MB 到 TG, 不到 Free 日额度的 1%。结束时彻底删除测试目录 /bench-<日期>
import crypto from 'node:crypto';

for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
  if (process.env[k]) { console.error(`! 检测到 ${k}, 已忽略 (Node fetch 默认不走代理; 结果里记为 proxy_env)`); }
}
const BASE = process.env.BASE;
const UA = process.env.UA ?? 'hx-cf-drive-ci/1';
const H = { Authorization: `Bearer ${process.env.ADMIN}`, 'User-Agent': UA };
const P = `/bench-${new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-')}`;
const phases = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const MB = 1024 * 1024;

let retries = 0;
// TG 限流 (单频道约 20 条/分) 时服务端回 429, 客户端退避重试
async function call(method, path, body, headers = {}) {
  for (let k = 0; ; k++) {
    try { return await call1(method, path, body, headers); } catch (e) {
      if (!String(e.message).includes(' 429 ') || k >= 6) throw e;
      retries++;
      await sleep(5000 * (k + 1));
    }
  }
}
async function call1(method, path, body, headers = {}) {
  const isJson = body && !(body instanceof Uint8Array) && !(body instanceof FormData);
  const t = performance.now();
  const r = await fetch(path.startsWith('http') ? path : BASE + path, {
    method,
    headers: { ...H, ...(isJson ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: isJson ? JSON.stringify(body) : body,
  });
  const buf = Buffer.from(await r.arrayBuffer());
  const ms = performance.now() - t;
  if (r.status >= 400) throw new Error(`${method} ${path} ${r.status} ${buf.toString().slice(0, 200)}`);
  let json;
  try { json = JSON.parse(buf.toString()); } catch {}
  const sent = body instanceof Uint8Array ? body.length : body instanceof FormData ? [...body.values()].reduce((s, v) => s + (v.size ?? 0), 0) : 0;
  return { ms, bytes: buf.length, sent, json };
}

// 等到下一个整分钟再开始, 每阶段独占一分钟
async function phase(key, label, n, fn) {
  const now = Date.now();
  await sleep(60000 - (now % 60000) + 500);
  const start = new Date(Date.now() - 500).toISOString();
  const ms = [];
  let bytes = 0, sent = 0, total = 0;
  for (let i = 0; i < n; i++) {
    const r = await fn(i);
    for (const x of [r].flat()) { ms.push(x.ms); bytes += x.bytes ?? 0; sent += x.sent ?? 0; total += x.ms; }
  }
  ms.sort((a, b) => a - b);
  const q = (p) => Math.round(ms[Math.min(ms.length - 1, Math.floor(p * ms.length))]);
  // 吞吐 = 这一阶段收 (或发) 的字节 / 所有请求耗时之和, 含 init / commit 等开销 (端到端)
  const mbps = (b) => +(b / MB / (total / 1000)).toFixed(2);
  phases.push({ key, label, minute: start.slice(0, 16) + ':00Z', requests: ms.length, p50: q(0.5), p90: q(0.9), bytes, sent, total_ms: Math.round(total),
    down_mbps: mbps(bytes), up_mbps: mbps(sent) });
  console.error(`${label}: ${ms.length} req, p50 ${q(0.5)}ms, ↓${mbps(bytes)} ↑${mbps(sent)} MB/s`);
}

// 原始网络基线 (不经过本服务): 同一台机器直连 Cloudflare 测速节点和 Telegram 的下载 / 上传速度,
// 用来把 "网络本身多快" 和 "本服务多快" 分开。失败只记录, 不影响主流程
async function baseline() {
  const out = {};
  const timed = async (name, url, init, n = 2) => {
    try {
      let bytes = 0, sent = 0, ms = 0;
      for (let i = 0; i < n; i++) {
        const t = performance.now();
        const r = await fetch(url, { ...init, headers: { 'User-Agent': UA, ...(init?.headers ?? {}) } });
        const b = Buffer.from(await r.arrayBuffer());
        if (r.status >= 400) throw new Error(`HTTP ${r.status}`);
        ms += performance.now() - t; bytes += b.length; sent += init?.body?.length ?? 0;
      }
      out[name] = { requests: n, bytes, sent, total_ms: Math.round(ms), mbps: +(((sent || bytes) / MB) / (ms / 1000)).toFixed(2) };
    } catch (e) { out[name] = { error: String(e.message ?? e) }; }
    console.error(`基线 ${name}: ${JSON.stringify(out[name])}`);
  };
  await timed('cf_down', 'https://speed.cloudflare.com/__down?bytes=26214400');
  await timed('cf_up', 'https://speed.cloudflare.com/__up', { method: 'POST', body: crypto.randomBytes(10 * MB) });
  // Telegram 自己的下载服务器 (Telegram Desktop 安装包, 只取前 10 MB)
  await timed('tg_down', 'https://telegram.org/dl/desktop/linux', { headers: { Range: `bytes=0-${10 * MB - 1}` }, redirect: 'follow' });
  return out;
}

const started = new Date().toISOString();
const net = await baseline();

// 准备: 一个 50 项目录 + 一张 300KB 图片 (不计入阶段)
// 空文件共用 'empty' blob, 不占 TG 消息
for (let i = 0; i < 50; i++) await call('POST', '/api/v1/uploads', { path: `${P}/many`, name: `f${i}.txt`, size: 0 });
const img = crypto.randomBytes(300 * 1024);

await phase('stat', '按路径 stat', 30, () => call('GET', `/api/v1/fs/stat?path=${P}/many/f1.txt`));
await phase('list', '列目录 (50 项)', 30, () => call('GET', `/api/v1/fs/list?path=${P}/many`));
await phase('upload_small', '一次性上传 300KB', 10, (i) => {
  const fd = new FormData();
  fd.append('file', new Blob([crypto.randomBytes(300 * 1024)], { type: 'image/png' }), `a${i}.png`);
  return call('POST', `/api/v1/upload?path=${P}/img`, fd);
});
let big;
await phase('upload_chunk', '分片上传 40MB (init+3 片+commit)', 2, async (k) => {
  const data = crypto.randomBytes(40 * MB);
  const out = [];
  const init = await call('POST', '/api/v1/uploads', { path: `${P}/files`, name: `big${k}.bin`, size: data.length, sha256: sha(data) });
  out.push(init);
  const { ticket, chunkSize, chunkCount } = init.json;
  const receipts = [];
  for (let i = 0; i < chunkCount; i++) {
    const r = await call('PUT', `/api/v1/uploads/chunk?i=${i}&ticket=${encodeURIComponent(ticket)}`, data.subarray(i * chunkSize, (i + 1) * chunkSize));
    receipts.push(r.json.receipt);
    out.push(r);
  }
  const done = await call('POST', '/api/v1/uploads/commit', { ticket, receipts });
  out.push(done);
  big = done.json.node.id;
  return out;
});
await phase('download', '完整下载 40MB', 4, () => call('GET', `/api/v1/files/${big}/content`));
await phase('range', 'Range 读 1KB', 30, () => call('GET', `/api/v1/files/${big}/content`, null, { Range: 'bytes=0-1023' }));
const fd = new FormData();
fd.append('file', new Blob([img], { type: 'image/png' }), 'link.png');
const link = new URL((await call('POST', `/api/v1/upload?path=${P}/img`, fd)).json.url);
await phase('link', '签名直链 /f 300KB', 30, () => call('GET', link.pathname + link.search, null, { Authorization: '' }));
await phase('search', '模糊搜索', 5, () => call('GET', '/api/v1/fs/search?q=f1'));

// 清理: 移进回收站后立即彻底删除 (TG 消息由删除流程 / 维护回收)
const root = (await call('GET', `/api/v1/fs/stat?path=${P}`)).json.node.id;
await call('POST', '/api/v1/fs/delete', { id: root });
const purge = (await call('POST', '/api/v1/fs/purge', { id: root })).json;
console.log(JSON.stringify({ base: BASE, prefix: P, started, runner: process.env.RUNNER ?? 'local', proxy_env: ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'].some((k) => process.env[k] || process.env[k.toLowerCase()]),
  retries, baseline: net, purge, phases }, null, 2));
