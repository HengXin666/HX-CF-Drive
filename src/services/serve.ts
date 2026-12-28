/**
 * 读取文件: HEAD, Range, TG 分片流式拼接
 * - 分片清单一行 JSON (大文件按 256 片分段存 blob_parts, 按 Range 只读用到的段), 缓存在 isolate 内存里: 热文件 D1 零读
 * - 单次响应能拼多少片由子请求预算动态决定 (冷分片 2 次: getFile + 下载; 热分片 1 次)
 * - 字节由 FixedLengthStream 原生搬运, JS 不碰数据
 */
import type { Env } from '../env';
import { num } from '../env';
import { allBots, type BotRow, cachedPath, fetchChunkRange, markDead, primePath, rebindFileId, storePath, TgFatal, usableBots } from '../drivers/tg';
import { clampRange, mapToChunks, parseRange, type ByteRange } from '../lib/range';
import type { NodeRow } from '../lib/tree';
import { lengthStream } from '../lib/rt';
import { HttpError, now } from '../lib/util';
import { type ChunkRef, PART_SIZE } from './upload';

/**
 * 用户上传的内容和网页前端同源, 不加限制时上传一个 html / svg 就能读走 localStorage 里的令牌。
 * sandbox 让文档落到唯一 origin, 脚本不能执行也读不到本站存储; 图片, 视频, 音频照常内联显示。
 */
const CSP_CONTENT = "sandbox; default-src 'none'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'unsafe-inline'; font-src 'self' data:";
const CSP_PDF = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; object-src 'self'";
/**
 * 浏览器新标签页直接打开视频/音频时, 内置播放器把这个响应当文档加载 (<video src=同一 URL>)。
 * 带 sandbox 会让文档落到不透明 origin, media-src 'self' 匹配不上, 一直黑屏 (与 PDF 同类问题)。
 * 去掉 sandbox, 其余限制保留; Content-Type 是媒体且带 nosniff, 不会被当成 HTML 执行。
 */
const CSP_MEDIA = "default-src 'none'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'unsafe-inline'; font-src 'self' data:";
export const SAFE_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': CSP_CONTENT,
  'Referrer-Policy': 'no-referrer',
};

export interface ServeOptions {
  /** 是否允许边缘缓存 (永久签名直链的小文件, 需绑定自定义域名才生效)  */
  edgeCache?: boolean;
  /** attachment 下载而不是 inline 预览 */
  download?: boolean;
  /** 覆盖默认的 Cache-Control (带了当前版本号 ?v= 时由路由给出长缓存) */
  cacheControl?: string;
  waitUntil?: (p: Promise<unknown>) => void;
}

/**
 * parts = 0: 清单整行在 blobs.manifest, refs 一次读全。
 * parts > 0: 清单分段在 blob_parts, refs 是稀疏数组, loaded 记录已读入的段, 用 ensureParts 按需补读。
 */
export interface BlobInfo { id: string; size: number; chunkSize: number; parts: number; refs: ChunkRef[]; loaded: Set<number> }

/** 解析 blobs.manifest: 数组是整份清单, {"parts":N} 是分段清单 */
export function parseManifest(raw: string): { parts: number; refs: ChunkRef[] } {
  const v = JSON.parse(raw) as ChunkRef[] | { parts: number };
  return Array.isArray(v) ? { parts: 0, refs: v } : { parts: v.parts, refs: [] };
}

const blobCache = new Map<string, { at: number; b: BlobInfo }>();
const BLOB_TTL = 30 * 60_000;
const SMALL = 25 * 1024 * 1024;

export async function loadBlob(env: Env, id: string): Promise<BlobInfo> {
  const hit = blobCache.get(id);
  if (hit && now() - hit.at < BLOB_TTL) return hit.b;
  const row = await env.DB.prepare('SELECT size, chunk_size, manifest FROM blobs WHERE id = ?')
    .bind(id)
    .first<{ size: number; chunk_size: number; manifest: string }>();
  if (!row) throw new HttpError(404, 'content missing');
  const m = parseManifest(row.manifest);
  const b: BlobInfo = { id, size: row.size, chunkSize: row.chunk_size, parts: m.parts, refs: m.refs, loaded: new Set() };
  if (blobCache.size > 5000) blobCache.clear();
  blobCache.set(id, { at: now(), b });
  return b;
}

export function forgetBlob(id: string) { blobCache.delete(id); }

/** 分段清单: 读入覆盖分片 [fromIdx, toIdx] 的段 (已读过的跳过), 一次查询 */
export async function ensureParts(env: Env, b: BlobInfo, fromIdx: number, toIdx: number): Promise<void> {
  if (!b.parts) return;
  const lo = Math.max(0, Math.floor(fromIdx / PART_SIZE));
  const hi = Math.min(b.parts - 1, Math.floor(toIdx / PART_SIZE));
  let need = false;
  for (let g = lo; g <= hi; g++) if (!b.loaded.has(g)) need = true;
  if (!need) return;
  const rows = (await env.DB.prepare('SELECT idx, refs FROM blob_parts WHERE blob_id = ? AND idx BETWEEN ? AND ?')
    .bind(b.id, lo, hi).all<{ idx: number; refs: string }>()).results;
  for (const r of rows) {
    const refs = JSON.parse(r.refs) as ChunkRef[];
    for (let i = 0; i < refs.length; i++) b.refs[r.idx * PART_SIZE + i] = refs[i];
    b.loaded.add(r.idx);
  }
}

/**
 * 在子请求预算内, 从 r.start 起最多能拼到哪个字节。
 * 返回截断后的区间; end 小于原区间说明需要客户端继续用 Range 拉后面的
 */
export function fitBudget(r: ByteRange, chunkSize: number, budget: number, isWarm: (idx: number) => boolean): ByteRange {
  let left = budget;
  let end = r.start - 1;
  for (const sl of mapToChunks(r, chunkSize)) {
    const cost = isWarm(sl.idx) ? 1 : 2;
    if (cost > left) break;
    left -= cost;
    end = sl.idx * chunkSize + sl.to;
  }
  if (end < r.start) throw new HttpError(503, 'subrequest budget too small');
  return { start: r.start, end };
}

/** 客户端带回的版本号就是当前内容: ETag 是 blob id (内容寻址), 同一个 v 的内容永远不变 */
export const IMMUTABLE = 'private, max-age=31536000, immutable';

/**
 * If-None-Match 比较: 支持多值 ("a", "b") 和 *, 忽略 W/ 前缀。
 * CF 压缩 text/json/svg 时会把强 ETag 改成 W/"...", 浏览器回传弱 ETag, 严格相等永远对不上 (#23)
 */
export function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header.split(',').some((t) => {
    const v = t.trim();
    return v === '*' || v.replace(/^W\//, '') === etag;
  });
}

export async function serveNode(env: Env, node: NodeRow, req: Request, opt: ServeOptions = {}): Promise<Response> {
  if (node.kind !== 'file' || !node.blob_id) throw new HttpError(400, 'not a file');
  // 到期的文件 (#22 TTL): 维护任务移进回收站之前也不能再读
  if (node.expires_at && node.expires_at < Date.now()) throw new HttpError(410, 'expired');
  const etag = `"${node.blob_id}"`;
  const base: Record<string, string> = {
    'Content-Type': node.mime ?? 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    ETag: etag,
    'Last-Modified': new Date(node.mtime ?? node.updated_at).toUTCString(),
    'Content-Disposition': `${opt.download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(node.name)}`,
    'Cache-Control': opt.cacheControl ?? (opt.edgeCache ? 'public, max-age=86400' : 'private, max-age=0'),
    ...SAFE_HEADERS,
  };
  // PDF 内置查看器在 CSP sandbox 下无法打开, 只给它去掉 sandbox (PDF 里的脚本本身就跑在查看器沙箱里, 碰不到本站)
  if (node.mime?.startsWith('application/pdf')) base['Content-Security-Policy'] = CSP_PDF;
  // 音视频在新标签页用浏览器内置播放器打开时同理: 去掉 sandbox, 保留其余 CSP 限制
  else if (node.mime?.startsWith('video/') || node.mime?.startsWith('audio/')) base['Content-Security-Policy'] = CSP_MEDIA;
  // 304 与 HEAD 都不需要读 blob
  if (etagMatches(req.headers.get('If-None-Match'), etag)) return new Response(null, { status: 304, headers: base });
  // 空文件: 不碰 blob 和 TG, Range 一律忽略
  if (node.size === 0) return new Response(req.method === 'HEAD' ? null : '', { status: 200, headers: { ...base, 'Content-Length': '0' } });

  let range: ByteRange | null;
  // If-Range 和当前 ETag 不一致: 内容变了, 忽略 Range 返回整个文件 (断点续传的客户端据此从头开始)
  const ifRange = req.headers.get('If-Range');
  const rangeHeader = ifRange && ifRange !== etag ? null : req.headers.get('Range');
  try {
    range = parseRange(rangeHeader, node.size);
  } catch {
    return new Response(null, { status: 416, headers: { ...base, 'Content-Range': `bytes */${node.size}` } });
  }

  const useCache = opt.edgeCache && env.EDGE_CACHE === '1' && !range && node.size <= SMALL && req.method === 'GET';
  const cacheKey = new Request(new URL(`/__cache/${node.blob_id}`, req.url).toString());
  let budget = num(env.SUBREQ_BUDGET, 48);
  if (useCache) {
    budget -= 2;
    const hit = await caches.default.match(cacheKey);
    if (hit) return new Response(hit.body, { status: 200, headers: { ...base, 'Content-Length': String(node.size), 'X-Cache': 'HIT' } });
  }

  if (req.method === 'HEAD' && !range) {
    return new Response(null, { status: 200, headers: { ...base, 'Content-Length': String(node.size) } });
  }

  // 清单和 Bot 列表互不依赖, 冷 isolate 时并行查, 少一个串行的 D1 往返 (HEAD 用不到 Bot 列表, 不查)
  const [blob, bots] = await Promise.all([loadBlob(env, node.blob_id), req.method === 'HEAD' ? null : allBots(env)]);
  // 浏览器里的 <video> / <audio> 发的开放式 Range (bytes=N-) 只回到所在分片的末尾: 单片的响应直接把 TG 的响应体交出去 (见下面),
  // 字节不经过本 isolate, CPU 和片大小无关; 播放器拿到 206 会从 Content-Range 的末尾接着要 (#25)。
  // 只认 Sec-Fetch-Dest 是 video / audio 的: curl -C、wget -c、浏览器下载续传拿到比要的短的 206 会把残缺文件当成完整的
  const openEnded = !!range && !!rangeHeader && /^bytes=\d+-\s*$/.test(rangeHeader.trim());
  const media = /^(video|audio)$/.test(req.headers.get('Sec-Fetch-Dest') ?? '');
  const want = !range ? { start: 0, end: blob.size - 1 } : openEnded && media ? clampRange(range, blob.chunkSize, 1) : range;
  // 分段清单: 一次响应最多拼 budget 片, 只读这些片所在的段
  const firstIdx = Math.floor(want.start / blob.chunkSize);
  await ensureParts(env, blob, firstIdx, Math.min(firstIdx + budget, Math.floor(want.end / blob.chunkSize)));
  // 第一片在本 isolate 是冷的: 先查 Cache API 里别的 isolate 留下的 file_path (1 个子请求); 没有就在 getFile 后写回 (再 1 个)
  let putFirst = false;
  const first = blob.refs[firstIdx];
  if (env.PATH_CACHE !== '0' && req.method === 'GET' && first && !cachedPath(first.b, first.f) && bots?.some((b) => b.id === first.b && b.status !== 'dead')) {
    budget--;
    if (!(await primePath(new URL(req.url).origin, first.b, first.f))) { budget--; putFirst = true; }
  }
  const r = fitBudget(want, blob.chunkSize, budget, (i) => !!cachedPath(blob.refs[i].b, blob.refs[i].f));
  // 没带 Range 但一次拼不完 (Free 计划冷读约 24 片 ≈ 456 MiB): 照样回 200 和完整的 Content-Length, 拼到预算为止就断开连接。
  // 以前回 206 前面一段, 没要 Range 的客户端 (curl, wget) 会把它当成完整文件静默存下; 现在是明确的 "传输中断",
  // wget / aria2 会自动带 Range 续传, curl 用 -C - 续传 (review #25)
  const short = !range && r.end !== want.end;
  const status = range ? 206 : 200;
  const headers: Record<string, string> = { ...base, 'Content-Length': String(short ? blob.size : r.end - r.start + 1) };
  if (status === 206) headers['Content-Range'] = `bytes ${r.start}-${r.end}/${blob.size}`;
  if (req.method === 'HEAD') return new Response(null, { status, headers });

  const origin = new URL(req.url).origin;
  const onFirstPath = putFirst ? (path: string) => {
    const p = storePath(origin, first.b, first.f, path);
    opt.waitUntil ? opt.waitUntil(p) : p.catch(() => {});
  } : undefined;
  const all = bots ?? (await allBots(env));
  const slices = mapToChunks(r, blob.chunkSize);
  if (slices.length === 1 && !useCache && !short) {
    // 只涉及一片: 直接返回 TG 的响应体。workerd 对 "把 fetch 的响应体原样返回" 走原生直通, 字节不进 JS,
    // 处理器返回后也不再占本请求的 CPU; 以前经 FixedLengthStream + pipeTo 中转, 19 MiB 一片约多 2 ms (#25 线上实测)
    const s = slices[0];
    return new Response(await openChunk(env, all, blob, s.idx, s.from, s.to, onFirstPath), { status, headers });
  }
  const body = await tgStream(env, blob, r, all, opt.waitUntil, onFirstPath, short ? blob.size : undefined);
  if (useCache && status === 200) {
    const [a, b] = body.tee();
    const put = caches.default.put(cacheKey, new Response(b, { headers: { ...headers, 'Cache-Control': 'public, max-age=86400' } }));
    opt.waitUntil ? opt.waitUntil(put): put.catch(() => {});
    return new Response(a, { status, headers: { ...headers, 'X-Cache': 'MISS' } });
  }
  return new Response(body, { status, headers });
}

async function tgStream(
  env: Env, blob: BlobInfo, r: ByteRange, bots: BotRow[], waitUntil?: (p: Promise<unknown>) => void, onFirstPath?: (path: string) => void,
  /** 声明的总长度比 r 长 (拼不完的 200): 拼完 r 后中断, 不正常结束 */
  total?: number,
): Promise<ReadableStream<Uint8Array>> {
  const slices = mapToChunks(r, blob.chunkSize);
  const { readable, writable } = lengthStream(total ?? r.end - r.start + 1).stream;
  // 预取下一片: 当前片在往外送时, 下一片的 getFile 与连接已经建好, 片与片之间不再串行等一个 TG 往返。
  // 同时最多 2 个 TG 连接 (Workers 允许 6 个), 子请求总数不变
  const open = (i: number) => {
    const sl = slices[i];
    const p = openChunk(env, bots, blob, sl.idx, sl.from, sl.to, i === 0 ? onFirstPath : undefined);
    p.catch(() => {}); // 失败在轮到它时再抛, 避免未处理的拒绝
    return p;
  };
  const pump = (async () => {
    let next = slices.length ? open(0) : null;
    try {
      for (let i = 0; i < slices.length; i++) {
        const src = await next!;
        next = i + 1 < slices.length ? open(i + 1) : null;
        await src.pipeTo(writable, { preventClose: true });
      }
      // 拼不完的 200: 已经送出预算内的部分, 以中断结束, 客户端会看到传输不完整 (而不是一个短了的 "完整" 文件)
      if (total !== undefined && total > r.end - r.start + 1) throw new Error('subrequest budget reached, resume with Range');
      await writable.close();
    } catch (e) {
      // 客户端断开或某片失败: 取消已经打开的下一片, 不白白下载
      if (next) next.then((s) => s.cancel()).catch(() => {});
      await writable.abort(e).catch(() => {});
    }
  })();
  waitUntil?.(pump);
  return readable;
}

/** 打开一个分片; 上传它的 Bot 失效时换 Bot 重新绑定 file_id 并更新清单 */
async function openChunk(env: Env, bots: BotRow[], blob: BlobInfo, idx: number, from: number, to: number, onFresh?: (path: string) => void) {
  const ch = blob.refs[idx];
  if (!ch) { console.error('chunk missing in manifest', idx); throw new HttpError(500, 'internal error'); }
  const owner = bots.find((b) => b.id === ch.b);
  if (owner && owner.status !== 'dead') {
    try {
      return await fetchChunkRange(owner, ch.f, from, to, ch.s, onFresh);
    } catch (e) {
      if (!(e instanceof TgFatal) && !/401|403|Unauthorized|Forbidden/i.test(String(e))) throw e;
      await markDead(env, owner.id, String(e));
    }
  }
  for (const alt of await usableBots(env)) {
    if (alt.id === ch.b) continue;
    try {
      const fid = await rebindFileId(alt, ch.c, ch.m);
      blob.refs[idx] = { ...ch, b: alt.id, f: fid };
      // 整个清单是一行 (或分段时只写所在的那一段), 换绑只写 1 行
      if (blob.parts) {
        const g = Math.floor(idx / PART_SIZE);
        const seg = blob.refs.slice(g * PART_SIZE, Math.min((g + 1) * PART_SIZE, blob.refs.length));
        await env.DB.prepare('UPDATE blob_parts SET refs = ? WHERE blob_id = ? AND idx = ?').bind(JSON.stringify(seg), blob.id, g).run();
      } else {
        await env.DB.prepare('UPDATE blobs SET manifest = ? WHERE id = ?').bind(JSON.stringify(blob.refs), blob.id).run();
      }
      return await fetchChunkRange(alt, fid, from, to, ch.s);
    } catch {
      /* 试下一个 */
    }
  }
  throw new HttpError(502, `chunk ${idx} unreachable: no bot can read it`);
}
