#!/usr/bin/env node
// HX-CF-Drive 命令行: 无依赖, Node 18+。环境变量 HXD_BASE, HXD_TOKEN
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';

const BASE = (process.env.HXD_BASE ?? '').replace(/\/$/, '');
const TOKEN = process.env.HXD_TOKEN ?? '';
// CF 默认会对部分 UA (curl, node) 弹人机验证, 带上自定义 UA 避开
const H = { Authorization: `Bearer ${TOKEN}`, "User-Agent": "hxd/1" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 带 429/503 退避的请求
async function req(method, path, body, raw, rawType) {
  for (let tries = 0; ; tries++) {
    const r = await fetch(BASE + path, {
      method,
      headers: raw ? { ...H, ...(rawType ? { 'Content-Type': rawType } : {}) } : { ...H, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
      duplex: raw ? 'half' : undefined,
    });
    if ((r.status === 429 || r.status === 503) && tries < 8) {
      await sleep(Number(r.headers.get('Retry-After') || 2 ** tries) * 1000);
      continue;
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${r.status} ${j.error ?? ''}`);
    return j;
  }
}

async function sha256(file) {
  const h = createHash('sha256');
  for await (const c of createReadStream(file)) h.update(c);
  return h.digest('hex');
}

async function put(file, dir = '/') {
  const size = statSync(file).size;
  const init = await req('POST', '/api/v1/uploads', { path: dir, name: basename(file), size, sha256: size ? await sha256(file) : undefined });
  if (init.done) return { ...init, instant: true };
  const fh = await open(file, 'r');
  const receipts = new Array(init.chunkCount);
  // 多于 256 片时, 每凑满一组 (按 256 对齐) 就换成聚合回执, commit 不用一次验几千个签名
  const PART = 256, groups = Math.ceil(init.chunkCount / PART), folds = [];
  const tryFold = async (g) => {
    if (groups <= 1 || folds[g]) return;
    const rs = receipts.slice(g * PART, Math.min((g + 1) * PART, init.chunkCount));
    if (rs.length !== Math.min(PART, init.chunkCount - g * PART) || rs.some((r) => !r)) return;
    folds[g] = 'pending';
    folds[g] = (await req('POST', '/api/v1/uploads/fold', { ticket: init.ticket, receipts: rs })).fold;
    for (let i = g * PART; i < g * PART + rs.length; i++) receipts[i] = undefined;
  };
  const todo = [...Array(init.chunkCount).keys()];
  const worker = async () => {
    for (let i = todo.shift(); i !== undefined; i = todo.shift()) {
      const len = Math.min(init.chunkSize, size - i * init.chunkSize);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, i * init.chunkSize);
      receipts[i] = (await req('PUT', `/api/v1/uploads/chunk?i=${i}&ticket=${encodeURIComponent(init.ticket)}`, undefined, buf)).receipt;
      process.stderr.write(`chunk ${i + 1}/${init.chunkCount}\n`);
      await tryFold(Math.floor(i / PART));
    }
  };
  await Promise.all([worker(), worker()]);
  await fh.close();
  return req('POST', '/api/v1/uploads/commit', { ticket: init.ticket, receipts: receipts.filter(Boolean), folds: folds.filter(Boolean) });
}

// ---------- 缩略图与预览图 (#42): 有 ffmpeg 就生成, 没有静默跳过, 任何失败都不影响上传 ----------
const IMAGE_EXT = /^\.(jpe?g|png|webp|bmp|tiff?|heic|heif|avif)$/i;
const VIDEO_EXT = /^\.(mp4|m4v|mov|mkv|webm|avi|wmv|flv|ts)$/i;
const PREVIEW_MIN = 8 * 1024 * 1024;
const DERIVED_MAX = 2 * 1024 * 1024;

const hasFfmpeg = () => spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

/** 视频时长 (秒), 从 ffmpeg -i 的输出里取 */
function duration(file) {
  const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(spawnSync('ffmpeg', ['-hide_banner', '-i', file], { encoding: 'utf8' }).stderr ?? '');
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
}

/** 缩到长边 edge 以内 (不放大) 截一帧; 先出 WebP, ffmpeg 没编 libwebp 时退回 JPEG。返回 [文件, 类型] 或 null */
function frame(file, edge, q, dir, tag, seek) {
  const vf = `scale=w='min(${edge},iw)':h='min(${edge},ih)':force_original_aspect_ratio=decrease`;
  const pre = seek ? ['-ss', String(seek)] : [];
  for (const [ext, type, codec] of [['webp', 'image/webp', ['-c:v', 'libwebp', '-quality', String(q)]], ['jpg', 'image/jpeg', ['-q:v', '3']]]) {
    const out = join(dir, `${tag}.${ext}`);
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...pre, '-i', file, '-frames:v', '1', '-vf', vf, ...codec, out], { stdio: 'ignore' });
    if (r.status === 0 && statSync(out, { throwIfNoEntry: false })?.size) return [out, type];
  }
  return null;
}

async function derive(file, node) {
  const ext = extname(file);
  const image = IMAGE_EXT.test(ext);
  if (process.env.HXD_THUMBS === '0' || !node?.id || (!image && !VIDEO_EXT.test(ext)) || !hasFfmpeg()) return [];
  const dir = mkdtempSync(join(tmpdir(), 'hxd-'));
  const done = [];
  try {
    const jobs = image
      ? [['thumb', 320, 80, 0], ...(statSync(file).size > PREVIEW_MIN ? [['preview', 2560, 82, 0]] : [])]
      : [['thumb', 320, 80, duration(file) * 0.1]];
    for (const [v, edge, q, seek] of jobs) {
      let got = frame(file, edge, q, dir, v, seek);
      // 预览图超过上限时降质量再试一次 (同网页端)
      if (got && v === 'preview' && statSync(got[0]).size > DERIVED_MAX) got = frame(file, edge, 60, dir, v, seek);
      if (!got || statSync(got[0]).size > DERIVED_MAX) continue;
      await req('POST', `/api/v1/files/${encodeURIComponent(node.id)}/derived?v=${v}`, undefined, readFileSync(got[0]), got[1]);
      done.push(v);
    }
  } catch (e) {
    process.stderr.write(`缩略图跳过: ${e.message}\n`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return done;
}

async function putWithDerived(file, dir) {
  const r = await put(file, dir);
  const derived = await derive(file, r.node);
  return derived.length ? { ...r, derived } : r;
}

async function get(path, out) {
  const { node } = await req('GET', `/api/v1/fs/stat?path=${encodeURIComponent(path)}`);
  const ws = createWriteStream(out ?? node.name);
  let pos = 0;
  while (pos < node.size) {
    const r = await fetch(`${BASE}/api/v1/files/${node.id}/content`, { headers: { ...H, Range: `bytes=${pos}-` } });
    if (r.status !== 200 && r.status !== 206) throw new Error(`download ${r.status}`);
    const m = /bytes (\d+)-(\d+)\//.exec(r.headers.get('Content-Range') ?? '');
    for await (const c of r.body) ws.write(c);
    pos = m ? Number(m[2]) + 1 : node.size;
  }
  await new Promise((r) => ws.end(r));
  return { saved: out ?? node.name, size: node.size };
}

const [cmd, a, b, c] = process.argv.slice(2);
const enc = encodeURIComponent;
const run = {
  ls: () => req('GET', `/api/v1/fs/list?path=${enc(a ?? '/')}`),
  stat: () => req('GET', `/api/v1/fs/stat?path=${enc(a)}`),
  mkdir: () => req('POST', '/api/v1/fs/mkdir', { path: a }),
  mv: () => req('POST', '/api/v1/fs/move', { path: a, toPath: b, name: c }),
  rm: () => req('POST', '/api/v1/fs/delete', { path: a }),
  search: () => req('GET', `/api/v1/fs/search?q=${enc(a)}`),
  link: () => req('POST', '/api/v1/fs/link', { path: a, expiresIn: Number(b ?? 0) }),
  share: () => req('POST', '/api/v1/shares', { path: a, password: b || undefined, expiresIn: c ? Number(c) * 86400 : undefined }),
  put: () => putWithDerived(a, b),
  get: () => get(a, b),
};

if (!BASE || !TOKEN || !run[cmd]) {
  console.error('用法: HXD_BASE=... HXD_TOKEN=... node hxd.mjs <ls|stat|mkdir|mv|rm|search|link|share|put|get> ...');
  process.exit(2);
}
run[cmd]().then((r) => console.log(JSON.stringify(r, null, 2)), (e) => { console.error(e.message); process.exit(1); });
