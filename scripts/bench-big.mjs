// 线上大文件实测 (#25): 100 MiB 分片上传 (并发 1/2/4/6 路) + 下载 (单连接顺序续拉 / 按片并行 Range) + 一次性上传 95 MB。
// 看 "多 Bot + 多频道" 的集群在并行时能把速度提到多少, 以及每请求 CPU。结束时彻底删除测试目录 /bigbench-<时间>。
// 推荐在 Actions 上跑: gh workflow run bench.yml -f big=true (见 docs/BENCHMARK.md); 本地:
//   BASE=https://... ADMIN=... node scripts/bench-big.mjs > bench-big.json
// 用 curl 发请求 (CF Bot Fight Mode 会拦 Node fetch 的 TLS 指纹), 耗时取 curl 的 time_total。
// 每个阶段从整分钟开始 (BENCH_FAST=1 不等), 记下覆盖的分钟, 供 cfstats.mjs 取 CPU。
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = process.env.BASE;
const UA = process.env.UA ?? 'hx-cf-drive-ci/1';
const AUTH = `Authorization: Bearer ${process.env.ADMIN}`;
const MB = 1024 * 1024;
const SIZE = Number(process.env.BIG_MB ?? 100) * MB;
const CONCS = (process.env.BIG_CONCS ?? '1,2,4,6').split(',').map(Number);
const DL_CONCS = (process.env.BIG_DL_CONCS ?? '2,4,6').split(',').map(Number);
const P = `/bigbench-${new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-')}`;
const TMP = mkdtempSync(join(tmpdir(), 'bigbench-'));
process.on('exit', () => rmSync(TMP, { recursive: true, force: true }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mbit = (bytes, ms) => +((bytes * 8) / 1e6 / (ms / 1000)).toFixed(1);
let seq = 0;

/** curl 一次; body 是文件路径 (大文件不进内存), out 为 null 时丢弃响应体 */
function curl(method, url, { headers = [], bodyFile, out = 'text', range } = {}) {
  const id = ++seq;
  const of = out === 'text' ? join(TMP, `o${id}`) : out ?? '/dev/null';
  const args = ['-sS', '--noproxy', '*', '-A', UA, '-H', AUTH, '-X', method, '-o', of, '-w', '%{http_code} %{time_total} %{size_download}'];
  for (const h of headers) args.push('-H', h);
  if (range) args.push('-r', range);
  if (bodyFile) args.push('--data-binary', `@${bodyFile}`);
  args.push(url);
  return new Promise((ok, no) => execFile('curl', args, { maxBuffer: 1 << 20 }, (e, so) => {
    if (e) return no(e);
    const [code, secs, size] = String(so).trim().split(' ');
    let text = '';
    if (out === 'text') { text = readFileSync(of, 'utf8'); rmSync(of, { force: true }); }
    ok({ status: Number(code), ms: Number(secs) * 1000, size: Number(size), text });
  }));
}
const json = async (method, path, body) => {
  let bf;
  if (body) { bf = join(TMP, `j${++seq}`); writeFileSync(bf, JSON.stringify(body)); }
  const r = await curl(method, BASE + '/api/v1' + path, { headers: ['Content-Type: application/json'], bodyFile: bf });
  if (bf) rmSync(bf, { force: true });
  let j; try { j = JSON.parse(r.text); } catch { j = r.text; }
  return { ...r, json: j };
};

const phases = [];
async function phase(key, label, fn) {
  if (!process.env.BENCH_FAST) await sleep(60000 - (Date.now() % 60000) + 500);
  const t0 = Date.now();
  const r = await fn();
  const t1 = Date.now();
  const minutes = [];
  for (let m = Math.floor((t0 - 500) / 60000) * 60000; m <= t1; m += 60000) minutes.push(new Date(m).toISOString().slice(0, 16) + ':00Z');
  const p = { key, label, minute: minutes[0], minutes, ...r };
  phases.push(p);
  console.error(`${label}: ${JSON.stringify(r)}`);
  return p;
}

/** 写一个 SIZE 字节的随机文件, 返回路径和 sha256 */
function makeFile(name, size) {
  const f = join(TMP, name);
  const buf = crypto.randomBytes(size);
  writeFileSync(f, buf);
  return { f, buf, sha: crypto.createHash('sha256').update(buf).digest('hex') };
}

async function chunkUpload(name, conc) {
  const { buf, sha } = makeFile(name, SIZE);
  const t0 = performance.now();
  const init = await json('POST', '/uploads', { path: P, name, size: SIZE, sha256: sha });
  if (init.status !== 200) throw new Error(`init ${init.status} ${init.text.slice(0, 200)}`);
  const { ticket, chunkSize, chunkCount } = init.json;
  const files = Array.from({ length: chunkCount }, (_, i) => {
    const f = join(TMP, `${name}.${i}`);
    writeFileSync(f, buf.subarray(i * chunkSize, Math.min(SIZE, (i + 1) * chunkSize)));
    return f;
  });
  const receipts = new Array(chunkCount);
  const chunkMs = [];
  let next = 0, retries = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= chunkCount) return;
      for (let k = 0; ; k++) {
        const r = await curl('PUT', `${BASE}/api/v1/uploads/chunk?i=${i}&ticket=${encodeURIComponent(ticket)}`, { headers: ['Content-Type: application/octet-stream'], bodyFile: files[i] });
        if (r.status === 200) { receipts[i] = JSON.parse(r.text).receipt; chunkMs.push(Math.round(r.ms)); break; }
        retries++;
        if (k >= 8) throw new Error(`chunk ${i} ${r.status} ${r.text.slice(0, 200)}`);
        await sleep(3000 * (k + 1));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(conc, chunkCount) }, worker));
  const cm = await json('POST', '/uploads/commit', { ticket, receipts });
  if (cm.status !== 200) throw new Error(`commit ${cm.status} ${cm.text.slice(0, 200)}`);
  const ms = performance.now() - t0;
  for (const f of files) rmSync(f, { force: true });
  return { node: cm.json.node, sha, res: { conc, size: SIZE, chunks: chunkCount, requests: chunkCount + 2, ms: Math.round(ms), mbps: mbit(SIZE, ms), chunk_ms: chunkMs.sort((a, b) => a - b), retries } };
}

/** 单连接顺序续拉 (web 客户端的做法): bytes=pos- 直到拉满, 服务端每个响应按子请求预算拼若干片 */
async function downloadSeq(id, size, sha) {
  const out = join(TMP, 'dl-seq');
  let pos = 0, reqs = 0, ms = 0;
  const parts = [];
  while (pos < size) {
    const f = `${out}.${reqs}`;
    const r = await curl('GET', `${BASE}/api/v1/files/${id}/content`, { out: f, range: `${pos}-` });
    reqs++; ms += r.ms;
    if (r.status >= 300 || !r.size) throw new Error(`dl ${r.status}`);
    parts.push(readFileSync(f)); rmSync(f, { force: true });
    pos += r.size;
  }
  const ok = crypto.createHash('sha256').update(Buffer.concat(parts)).digest('hex') === sha;
  return { conc: 1, requests: reqs, ms: Math.round(ms), mbps: mbit(size, ms), ok };
}

/** 按 TG 分片边界切 Range, conc 路并行 (每片在不同 Bot / 不同 TG 连接上) */
async function downloadPar(id, size, chunk, conc, sha) {
  const n = Math.ceil(size / chunk);
  const parts = new Array(n);
  let next = 0;
  const t0 = performance.now();
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= n) return;
      const from = i * chunk, to = Math.min(size, from + chunk) - 1;
      const f = join(TMP, `dl-par-${conc}-${i}`);
      const r = await curl('GET', `${BASE}/api/v1/files/${id}/content`, { out: f, range: `${from}-${to}` });
      if (r.status !== 206 || r.size !== to - from + 1) throw new Error(`range ${i} ${r.status} ${r.size}`);
      parts[i] = readFileSync(f); rmSync(f, { force: true });
    }
  };
  await Promise.all(Array.from({ length: Math.min(conc, n) }, worker));
  const ms = performance.now() - t0;
  const ok = crypto.createHash('sha256').update(Buffer.concat(parts)).digest('hex') === sha;
  return { conc, requests: n, ms: Math.round(ms), mbps: mbit(size, ms), ok };
}

const started = new Date().toISOString();
try {
  for (const c of CONCS) {
    const p = await phase(`big_up_c${c}`, `分片上传 ${SIZE / MB} MiB, ${c} 路并发`, async () => {
      return (await chunkUpload(`up-c${c}.bin`, c)).res;
    });
    void p;
  }
  const chunk = Number(process.env.CHUNK ?? 19922944);
  // 每种下载方式各用一份新上传的文件 (不在计时内): 同一个文件下第二次时 file_path 已在 isolate / Cache API 里, TG 侧也更热, 不公平
  const fresh = async (tag) => { const u = await chunkUpload(`dl-${tag}.bin`, Math.max(...CONCS)); return { id: u.node.id, sha: u.sha }; };
  let f = await fresh('seq');
  await phase('big_dl_seq', `完整下载 ${SIZE / MB} MiB, 单连接顺序续拉`, () => downloadSeq(f.id, SIZE, f.sha));
  for (const c of DL_CONCS) {
    f = await fresh(`par${c}`);
    await phase(`big_dl_par${c}`, `完整下载 ${SIZE / MB} MiB, 按片 ${c} 路并行`, () => downloadPar(f.id, SIZE, chunk, c, f.sha));
  }
  if (!process.env.BIG_NO_RAW) {
    await phase('big_raw95', '一次性上传 95 MB (POST /upload 原始 body, 服务端一个请求写 5 片)', async () => {
      const size = 95 * 1000 * 1000;
      const { f, sha } = makeFile('raw95.bin', size);
      const r = await curl('POST', `${BASE}/api/v1/upload?path=${encodeURIComponent(P)}&name=raw95.bin`, { headers: ['Content-Type: application/octet-stream'], bodyFile: f });
      rmSync(f, { force: true });
      // 服务端在一个请求里按块切成 5 片: 下回来核对内容 (不计时)
      let ok = null;
      try { const id = JSON.parse(r.text).data.node.id; ok = (await downloadPar(id, size, Number(process.env.CHUNK ?? 19922944), 6, sha)).ok; } catch (e) { ok = String(e.message ?? e).slice(0, 80); }
      return { size, status: r.status, requests: 1, ms: Math.round(r.ms), mbps: mbit(size, r.ms), ok };
    });
  }
} catch (e) {
  console.error('! 出错:', e.message);
  phases.push({ key: 'error', label: String(e.message).slice(0, 300) });
} finally {
  // 清理放在单独的一分钟, 不混进最后一个阶段的 CF 统计
  if (!process.env.BENCH_FAST) await sleep(60000 - (Date.now() % 60000) + 500);
  const st = await json('GET', `/fs/stat?path=${encodeURIComponent(P)}`);
  let purge = null;
  if (st.json?.node?.id) {
    await json('POST', '/fs/delete', { id: st.json.node.id });
    purge = (await json('POST', '/fs/purge', { id: st.json.node.id })).json;
  }
  console.error('purge', JSON.stringify(purge));
  console.log(JSON.stringify({ base: BASE, prefix: P, started, runner: process.env.RUNNER ?? 'local', size: SIZE, phases, purge }, null, 2));
}
