// 上传与大文件下载。
// - 上传进度 (凭证 + 回执 + 聚合回执) 存 localStorage, 24 小时内重选同一文件自动续传, 只补传缺的分片
// - 大文件每凑满一组 256 片就 fold 成一个聚合回执, commit 时不用一次验几千个签名 (#12)
// - 大文件下载 (File System Access) 每段自动重试, 中断后进度存 IndexedDB, 再点下载接着写 (#13)
import { api, ApiError, auth, type Node } from './api';
import { sha256File } from './sha256';
import { addSpeedSample, chunkLen, speedFromSamples, uploadRatio, type SpeedSample } from './progress';
import { chunkUrlAt, pickChunkHost } from './chunkurl';
import { demoDownload } from '../demo/media';

export interface Progress { phase: 'queued' | 'hash' | 'upload' | 'done' | 'error'; ratio: number; note?: string; bps?: number }

interface State {
  ticket: string; chunkSize: number; chunkCount: number; receipts: Record<number, string>; folds?: Record<number, string>;
  /** 服务端返回的分片地址列表 (主域 + CHUNK_ORIGINS 的额外子域), 旧状态没有时用同源相对地址 */
  chunkUrls?: string[];
}

/** 和服务端 PART_SIZE 一致 */
const PART = 256;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface UploadOpts { name?: string; overwrite?: boolean; /** 多少秒后自动删除 (#22 TTL) */ expiresIn?: number }

/**
 * 小于这个大小的文件走一次性上传 POST /upload: 1 个请求 (分片流程是 init + chunk + commit 3 个), 也不用先算哈希。
 * 代价是这些小文件没有秒传 (不登记 sha256), 重复上传会再占一份 TG 空间 (都 < 1 MB, 可以接受)。
 * c530f98 曾为压 CPU 改成全走分片 (3 个请求); 启动预热后 POST /upload 线上 CPU p99 约 10 ms (#25), 改回 1 个请求省 Workers 请求额度。
 */
export const SINGLE_MAX = 1024 * 1024;

/** 一次性上传小文件; TG 限流时服务端回 429, 按 Retry-After 重试 (请求体是 Blob, 可以重发) */
async function uploadSmall(file: File, dir: string, name: string, overwrite: boolean, onProgress: (p: Progress) => void, expiresIn?: number): Promise<Node> {
  onProgress({ phase: 'upload', ratio: 0 });
  const q = new URLSearchParams({ path: dir, name, ...(overwrite ? { overwrite: '1' } : {}), ...(expiresIn ? { expiresIn: String(expiresIn) } : {}) });
  for (let tries = 0; ; tries++) {
    const r = await fetch(`/api/v1/upload?${q}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${auth.get()}`, ...(file.type ? { 'Content-Type': file.type } : {}) },
      body: file,
    }).catch(() => null);
    const j = r ? ((await r.json().catch(() => ({}))) as { data?: { node: Node }; error?: string }) : {};
    if (r?.ok && j.data) { onProgress({ phase: 'done', ratio: 1 }); return j.data.node; }
    const status = r?.status ?? 0;
    // 409 同名, 4xx 参数错误: 重试没用, 交给队列显示
    if ((status >= 400 && status < 500 && status !== 429 && status !== 408) || tries >= 8) throw new ApiError(status, j.error ?? `HTTP ${status}`);
    await sleep(Number(r?.headers.get('Retry-After') || 2 ** Math.min(tries, 5)) * 1000);
  }
}

interface ChunkResp { status: number; retryAfter: string | null; text: string; receipt?: string }

/** 分片 XHR 无进展超时 (毫秒): 既没有上传进度字节变化、也没有响应, 就中止并按 status 0 走现有重试 */
const STALL_MS = 45_000;

/**
 * PUT 一个分片。用 XHR 而不是 fetch: 只有 XHR 的 upload.onprogress 能拿到这一片已发出的字节数,
 * 进度条才能按字节走 (fetch 只能等整片 19 MiB 完成才更新)。请求本身和原来完全一样: 同一个接口、同样的字节, 服务端零改动。
 */
function putChunk(url: string, body: Blob, onSent: (loaded: number) => void): Promise<ChunkResp> {
  // 演示模式只拦截了 window.fetch (web/src/demo/index.tsx), XHR 走不到模拟接口; 演示没有字节级进度, 退回 fetch 即可
  if (__DEMO__) return putChunkDemo(url, body);
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (r: ChunkResp) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(r);
    };
    // 每次收到上传进度就重置看门狗; 没有进展超过 STALL_MS 就中止, 交给调用方重试
    const arm = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        xhr.abort();
        finish({ status: 0, retryAfter: null, text: '' });
      }, STALL_MS);
    };
    xhr.open('PUT', url);
    xhr.setRequestHeader('Authorization', `Bearer ${auth.get()}`);
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      arm();
      onSent(e.loaded);
    };
    xhr.onload = () => {
      let receipt: string | undefined;
      try { receipt = (JSON.parse(xhr.responseText) as { receipt?: string }).receipt; } catch { /* 非 JSON 按失败文本处理 */ }
      finish({ status: xhr.status, retryAfter: xhr.getResponseHeader('Retry-After'), text: xhr.responseText, receipt });
    };
    xhr.onerror = () => finish({ status: 0, retryAfter: null, text: '' });
    xhr.onabort = () => finish({ status: 0, retryAfter: null, text: '' });
    arm();
    xhr.send(body);
  });
}

/** 演示模式用的分片上传 (同原来的 fetch 写法) */
async function putChunkDemo(url: string, body: Blob): Promise<ChunkResp> {
  const r = await fetch(url, {
    method: 'PUT', headers: { Authorization: `Bearer ${auth.get()}` }, body,
  }).catch(() => null);
  if (!r) return { status: 0, retryAfter: null, text: '' };
  const text = await r.text().catch(() => '');
  let receipt: string | undefined;
  try { receipt = (JSON.parse(text) as { receipt?: string }).receipt; } catch { /* 非 JSON 按失败文本处理 */ }
  return { status: r.status, retryAfter: r.headers.get('Retry-After'), text, receipt };
}

/**
 * 上传一个文件, 返回服务端建好的节点 (调用方直接插进列表, 不用重新列目录)。
 * 分片默认 4 路并发: 线上 100 MiB 实测 1 / 2 / 4 / 6 路约 92 / 160 / 256 / 345 Mbit/s (#25, Actions 机房),
 * 各片分散到多个 Bot 和频道, 不会撞单频道 20 条/分的限流
 */
export async function uploadFile(file: File, dir: string, onProgress: (p: Progress) => void, opts: UploadOpts = {}, concurrency = 4): Promise<Node | null> {
  const name = opts.name ?? file.name;
  const key = `hxd_up:${dir}:${name}:${file.size}:${file.lastModified}`;
  let state = JSON.parse(localStorage.getItem(key) ?? 'null') as State | null;
  if (!state && file.size > 0 && file.size < SINGLE_MAX) return uploadSmall(file, dir, name, !!opts.overwrite, onProgress, opts.expiresIn);
  if (!state) {
    // 先进入 hash 阶段 (≤256 MiB 的 crypto.subtle 算完才回调一次, 队列据此显示不确定进度条)
    onProgress({ phase: 'hash', ratio: 0 });
    const sha256 = file.size ? await sha256File(file, (r) => onProgress({ phase: 'hash', ratio: r })) : undefined;
    const init = await api<{ done: boolean; ticket: string; chunkSize: number; chunkCount: number; node?: Node; chunkUrls?: string[] }>('POST', '/uploads', {
      path: dir, name, size: file.size, mime: file.type || undefined, sha256, overwrite: !!opts.overwrite, expiresIn: opts.expiresIn,
    });
    if (init.done) { onProgress({ phase: 'done', ratio: 1, note: file.size ? '秒传' : undefined }); return init.node ?? null; }
    state = { ticket: init.ticket, chunkSize: init.chunkSize, chunkCount: init.chunkCount, receipts: {}, chunkUrls: init.chunkUrls };
    localStorage.setItem(key, JSON.stringify(state));
  }
  const st = state;
  st.folds ??= {};
  const folds = st.folds;
  const groups = Math.ceil(st.chunkCount / PART);
  const groupSize = (g: number) => Math.min(PART, st.chunkCount - g * PART);
  const has = (i: number) => !!st.receipts[i] || !!folds[Math.floor(i / PART)];
  // 一组回执齐了就折叠 (只在多于一组时), 折叠后丢掉零散回执, localStorage 也更小
  const tryFold = async (g: number) => {
    if (groups <= 1 || folds[g]) return;
    const rs: string[] = [];
    for (let i = g * PART; i < g * PART + groupSize(g); i++) {
      if (!st.receipts[i]) return;
      rs.push(st.receipts[i]);
    }
    const r = await api<{ fold: string }>('POST', '/uploads/fold', { ticket: st.ticket, receipts: rs });
    folds[g] = r.fold;
    for (let i = g * PART; i < g * PART + groupSize(g); i++) delete st.receipts[i];
    localStorage.setItem(key, JSON.stringify(st));
  };
  const todo: number[] = [];
  for (let i = 0; i < st.chunkCount; i++) if (!has(i)) todo.push(i);
  // 已完成的字节数: 总大小减去还没传的分片 (续传时已折叠的组也算已完成)
  let doneBytes = file.size - todo.reduce((s, i) => s + chunkLen(i, file.size, st.chunkSize, st.chunkCount), 0);
  const inflight = new Map<number, number>(); // 片号 → 本次尝试已发出的字节
  const hostCount = st.chunkUrls && st.chunkUrls.length ? st.chunkUrls.length : 1;
  const hostEma: (number | undefined)[] = new Array(hostCount).fill(undefined); // 域名 → 分片耗时 (ms, 指数平滑)
  const hostInflight: number[] = new Array(hostCount).fill(0); // 域名 → 在途分片数
  let speedSamples: SpeedSample[] = [];
  let lastEmit = 0;
  let failed = false;
  // 429 自动降并发 (最低 1): 少撞 TG 限流, 也少发重试请求
  let limit = Math.max(1, concurrency);
  let activeWorkers = 0;
  // 进度 = (已完成字节 + 在途已发出字节) / 总字节。节流到 200ms 一次, 免得 onprogress 的高频事件反复 patch 队列
  const emitProgress = (force = false, note?: string) => {
    if (failed) return;
    const t = performance.now();
    if (!force && t - lastEmit < 200) return;
    lastEmit = t;
    let sent = 0;
    for (const n of inflight.values()) sent += n;
    speedSamples = addSpeedSample(speedSamples, t, doneBytes + sent);
    const bps = speedFromSamples(speedSamples);
    const p: Progress = { phase: 'upload', ratio: uploadRatio(doneBytes, sent, file.size) };
    if (bps !== undefined) p.bps = bps;
    if (note) p.note = note;
    onProgress(p);
  };
  emitProgress(true);
  // 并发不宜大: TG 单频道约 20 条/分, 超了服务端回 429, 这里按 Retry-After 等
  const worker = async () => {
    activeWorkers++;
    try {
      while (!failed) {
        if (activeWorkers > limit) break; // 429 降并发后, 多出来的 worker 退出, 不再领新片
        const i = todo.shift();
        if (i === undefined) break;
        const body = file.slice(i * st.chunkSize, (i + 1) * st.chunkSize);
        const len = chunkLen(i, file.size, st.chunkSize, st.chunkCount);
        const host = pickChunkHost(i, hostEma, hostInflight);
        hostInflight[host]++;
        try {
          for (let tries = 0; ; tries++) {
            const tryHost = (host + tries) % hostCount; // 重试换一个域名, 不在同一个坏连接上死磕
            const attemptStart = performance.now();
            inflight.set(i, 0);
            const r = await putChunk(chunkUrlAt(st.chunkUrls, i, st.ticket, tryHost), body, (loaded) => {
              inflight.set(i, Math.min(loaded, len));
              emitProgress();
            });
            if (r.status >= 200 && r.status < 300 && r.receipt) {
              const dt = performance.now() - attemptStart;
              const prev = hostEma[tryHost];
              hostEma[tryHost] = prev === undefined ? dt : prev * 0.7 + dt * 0.3;
              st.receipts[i] = r.receipt;
              break;
            }
            const permanent = r.status === 400 || r.status === 403 || (r.status >= 200 && r.status < 300);
            if (permanent || tries >= 8) throw new Error(`分片 ${i} 失败: ${r.status} ${r.text}`);
            if (r.status === 429) limit = Math.max(1, limit - 1);
            const ra = Number(r.retryAfter);
            const wait = Number.isFinite(ra) && ra > 0 ? ra : 2 ** Math.min(tries, 5);
            inflight.delete(i);
            // 等待期间没有字节在传: 把原因、等待秒数和第几次重试显示出来, 不要看起来像卡死
            emitProgress(true, `${r.status === 429 ? 'TG 限流' : r.status === 0 ? '网络中断' : `HTTP ${r.status}`}，${wait}s 后重试 (${tries + 1}/8)`);
            await sleep(wait * 1000);
          }
        } catch (e) {
          failed = true; // 一个分片彻底失败后, 其他 worker 不再领新片
          throw e;
        } finally {
          hostInflight[host]--;
        }
        inflight.delete(i);
        doneBytes += len;
        localStorage.setItem(key, JSON.stringify(st));
        emitProgress(true);
        await tryFold(Math.floor(i / PART));
      }
    } finally {
      activeWorkers--;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, st.chunkCount) }, worker));
  // 续传时可能有组已经传完但还没折叠 (上次在 fold 前中断)
  for (let g = 0; g < groups; g++) await tryFold(g);
  onProgress({ phase: 'upload', ratio: 1, note: '提交中…' });
  const res = await api<{ node: Node }>('POST', '/uploads/commit', { ticket: st.ticket, receipts: Object.values(st.receipts), folds: Object.values(folds) });
  localStorage.removeItem(key);
  onProgress({ phase: 'done', ratio: 1 });
  return res.node;
}

interface Writable {
  write(data: BufferSource | Blob): Promise<void>;
  seek(pos: number): Promise<void>;
  close(): Promise<void>;
}
interface FileHandle {
  name: string;
  createWritable(o?: { keepExistingData?: boolean }): Promise<Writable>;
  getFile(): Promise<File>;
  queryPermission?(o: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission?(o: { mode: 'readwrite' }): Promise<PermissionState>;
}
type SavePicker = (o: { suggestedName: string }) => Promise<FileHandle>;

/** 未完成下载的进度: 文件句柄 + 已提交到磁盘的字节数 + ETag。存 IndexedDB (句柄可以结构化克隆, localStorage 存不了) */
interface Resume { handle: FileHandle; done: number; etag: string; size: number; at: number }

function idb(): Promise<IDBDatabase> {
  return new Promise((ok, fail) => {
    const r = indexedDB.open('hxd-download', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('resume');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
}
async function kv<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const db = await idb();
  return new Promise((ok, fail) => {
    const req = fn(db.transaction('resume', mode).objectStore('resume'));
    req.onsuccess = () => ok(req.result as T);
    req.onerror = () => fail(req.error);
  });
}
const getResume = (k: string) => kv<Resume | undefined>('readonly', (s) => s.get(k)).catch(() => undefined);
const putResume = (k: string, v: Resume) => kv('readwrite', (s) => s.put(v, k)).catch(() => {});
const delResume = (k: string) => kv('readwrite', (s) => s.delete(k)).catch(() => {});

/** 同一个文件的下载记录用直链路径做键 (去掉会过期的签名参数) */
function resumeKey(url: string): string {
  const u = new URL(url, location.href);
  return u.pathname;
}

const MAX_TRIES = 8;
/** 并行下载: 每段大小 (对齐服务端默认分片 19 MiB) 和同时进行的段数 */
const SEG = 19922944;
const PAR = 4;

/** 第一次在 2 GiB 时提交, 之后每次翻倍: 额外的磁盘拷贝总量不超过文件大小的约 2 倍 */
const FIRST_FLUSH = 2 * 1024 ** 3;

/**
 * 下载。服务端单次响应只拼得下有限个分片 (Free 计划冷读约 456 MB), 超出部分 206 截断。
 * 支持 File System Access API 时按分片对齐的 Range 并行拉 (4 段同时), 按顺序写入本地; 否则交给浏览器普通下载。
 * - 每段失败自动重试, 指数退避 (1, 2, 4 ... 30 秒, 最多 8 次)
 * - 写入按几何间隔提交到磁盘; 最终失败或中断时 close() 保留已写部分, 进度存 IndexedDB
 * - 再次下载同一文件: ETag 没变就 keepExistingData + seek 接着写, 变了就从头开始
 */
export async function download(url: string, name: string, size: number, onProgress: (r: number) => void): Promise<void> {
  if (__DEMO__) return demoDownload(url, name);
  const picker = (window as unknown as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
  // 超过 3 片 (约 57 MiB) 就走并行分段 (要选保存位置); 小文件交给浏览器普通下载, 服务端一个响应拼完 (#25)
  const big = size > 3 * SEG;
  if (!picker || !big) {
    const a = document.createElement('a');
    a.href = url + (url.includes('?') ? '&' : '?') + 'download=1';
    a.download = name;
    a.click();
    return;
  }
  const key = resumeKey(url);
  let resume = await getResume(key);
  let handle: FileHandle | null = null;
  let pos = 0;
  if (resume && resume.size === size && resume.done > 0 && resume.done < size) {
    const perm = (await resume.handle.queryPermission?.({ mode: 'readwrite' })) ?? 'granted';
    const ok = perm === 'granted' || (await resume.handle.requestPermission?.({ mode: 'readwrite' })) === 'granted';
    const onDisk = ok ? await resume.handle.getFile().then((f) => f.size).catch(() => -1) : -1;
    if (ok && onDisk >= resume.done) {
      handle = resume.handle;
      pos = resume.done;
    }
  }
  if (!handle) {
    resume = undefined;
    handle = await picker({ suggestedName: name });
  }
  const h = handle;
  let etag = resume?.etag ?? '';
  let out = await h.createWritable({ keepExistingData: pos > 0 });
  if (pos > 0) await out.seek(pos);
  let committed = pos;
  let nextFlush = Math.max(FIRST_FLUSH, committed * 2);
  const save = () => putResume(key, { handle: h, done: committed, etag, size, at: Date.now() });

  /** 提交已写部分到磁盘 (close 会把临时文件换成正式文件), 再接着打开继续写 */
  const flush = async () => {
    await out.close();
    committed = pos;
    await save();
    out = await h.createWritable({ keepExistingData: true });
    await out.seek(pos);
  };

  let lastTag = '';
  /** 拉 [from, from + SEG) 这一段, 失败按指数退避重试 */
  const segment = async (from: number): Promise<Uint8Array<ArrayBuffer>> => {
    const to = Math.min(size, from + SEG) - 1;
    for (let tries = 0; ; tries++) {
      try {
        const r = await fetch(url, { headers: { Range: `bytes=${from}-${to}`, ...(etag ? { 'If-Range': etag } : {}) } });
        if (r.status === 200 && (from > 0 || to < size - 1)) { await r.body?.cancel(); throw new Changed(); }
        if (r.status !== 206 && r.status !== 200) throw new HttpStatus(r.status);
        lastTag = r.headers.get('ETag') ?? '';
        const b = new Uint8Array(await r.arrayBuffer());
        if (b.length !== to - from + 1) throw new Error(`段长度不对 ${b.length}`);
        return b;
      } catch (e) {
        // 4xx (除 408/429) 重试也没用, 比如签名过期
        if (e instanceof Changed || (e instanceof HttpStatus && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429)) throw e;
        if (tries >= MAX_TRIES) throw e;
        await sleep(Math.min(30, 2 ** tries) * 1000);
      }
    }
  };

  try {
    // 并行按段拉 (#25): 文件的各个 TG 分片在不同 Bot / 不同 TG 连接上, 单连接顺序续拉时服务端一次只拉一片 (预取下一片),
    // 速度卡在单条 TG 连接上。这里同时开 PAR 个 Range 请求, 每段对齐一片, 按顺序写盘 (内存里最多 PAR 段)。
    // 第一段单独拉, 拿到 ETag 后后面的段都带 If-Range: 内容变了服务端回 200, 从头开始
    for (;;) {
      try {
        const window: Promise<Uint8Array<ArrayBuffer>>[] = [];
        let next = pos;
        const more = () => {
          while (window.length < (etag ? PAR : 1) && next < size) {
            const p = segment(next);
            p.catch(() => {}); // 轮到它时再抛, 前面一段失败时它的拒绝不算未处理
            window.push(p);
            next += SEG;
          }
        };
        more();
        while (window.length) {
          const b = await window.shift()!;
          if (!etag) { etag = lastTag; await save(); }
          await out.write(b);
          pos += b.length;
          onProgress(pos / size);
          if (pos >= nextFlush && pos < size) { await flush(); nextFlush = pos * 2; }
          more();
        }
        break;
      } catch (e) {
        if (!(e instanceof Changed)) throw e;
        // If-Range 不匹配: 文件内容变了, 从头开始
        await out.close();
        await delResume(key);
        pos = 0; committed = 0; nextFlush = FIRST_FLUSH;
        out = await h.createWritable({ keepExistingData: false });
        etag = '';
      }
    }
    await out.close();
    await delResume(key);
  } catch (e) {
    // 不 abort: close 保留已写部分, 下次点下载接着写
    // close 成功才算写到磁盘; 失败就只信上一次提交的位置
    if (await out.close().then(() => true, () => false)) committed = pos;
    await save();
    throw new Error(`${(e as Error).message}; 已下载 ${Math.floor((committed / size) * 100)}%, 再次下载同一文件会接着写`);
  }
}

/** 下载途中文件被覆盖 (If-Range 不匹配) */
class Changed extends Error {}

class HttpStatus extends Error {
  constructor(public status: number) { super(`下载失败 ${status}`); }
}
