/**
 * 派生件 (#42): 客户端生成的缩略图 (长边 320) 与大图预览图 (长边 2560)
 * - 挂上: 请求体单片原生直通 TG (JS 不碰字节), 一个 batch 建 blob, 改节点列, 给被替换的旧派生件减引用
 * - 读取: 节点那一行带着派生 blob id, 只多读派生 blob 一行 (isolate 内缓存); 没有派生件回 404, 客户端回落原图
 * Worker 里不做任何图片处理
 */
import type { Env } from '../env';
import { chunkSizeOf } from '../env';
import { activeChannels, pickChannel, usableBots } from '../drivers/tg';
import { forgetNode, type NodeRow } from '../lib/tree';
import { HttpError, newId, now } from '../lib/util';
import { loadBlob, serveNode, type ServeOptions } from './serve';
import { sendChunk, type Ticket } from './upload';

export type Variant = 'thumb' | 'preview';

/** 派生件上限: 320px 缩略图通常几十 KB, 2560px 预览图几百 KB */
export const DERIVED_MAX = 2 * 1024 * 1024;

/** 派生件内容不变 (换一张就是新 blob, ETag 跟着变), 浏览器缓存 7 天, 过期后凭 ETag 304 */
export const DERIVED_CACHE = 'private, max-age=604800';

const COL: Record<Variant, 'thumb_blob' | 'preview_blob'> = { thumb: 'thumb_blob', preview: 'preview_blob' };

/** ?v= 的取值: thumb / preview 是派生件, 其他 (内容版本号或不给) 返回 null */
export function variantOf(v: string | undefined | null): Variant | null {
  return v === 'thumb' || v === 'preview' ? v : null;
}

/** blob id 前缀标明格式: dj = JPEG, dw = WebP */
export const derivedMime = (blobId: string) => (blobId.startsWith('dj') ? 'image/jpeg' : 'image/webp');

/** 给文件挂上 (或替换) 一个派生件, 返回更新后的节点 */
export async function putDerived(
  env: Env, node: NodeRow, v: Variant, body: ReadableStream<Uint8Array>, len: number, contentType: string, owner: string,
): Promise<NodeRow> {
  if (node.kind !== 'file' || !node.blob_id) throw new HttpError(400, 'not a file');
  const mime = contentType.split(';')[0].trim().toLowerCase();
  if (mime !== 'image/webp' && mime !== 'image/jpeg') throw new HttpError(415, 'derived image must be image/webp or image/jpeg');
  if (!Number.isFinite(len)) throw new HttpError(411, 'Content-Length required');
  if (len > DERIVED_MAX) throw new HttpError(413, `derived image is limited to ${DERIVED_MAX} bytes`);
  if (len <= 0) throw new HttpError(400, 'empty body');
  const channels = await activeChannels(env);
  if (!channels.length || !(await usableBots(env)).length) throw new HttpError(503, 'no usable bot or channel', { 'Retry-After': '60' });

  const id = (mime === 'image/jpeg' ? 'dj' : 'dw') + newId(18);
  const t: Ticket = {
    u: owner, p: node.parent_id ?? 'root', n: node.name, z: len, t: mime, h: null, o: 0,
    id, k: chunkSizeOf(env), c: pickChannel(channels, id), x: 0,
  };
  const rc = await sendChunk(env, t, 0, body, len);
  const manifest = JSON.stringify([{ c: rc.c, m: rc.m, b: rc.b, f: rc.f, s: rc.s }]);
  const col = COL[v];
  // 同一个事务: 旧派生件减引用 -> 建新 blob (节点已不在时引用为 0, 交给清理) -> 节点指向新 blob
  await env.DB.batch([
    env.DB.prepare(`UPDATE blobs SET ref_count = ref_count - 1 WHERE id = (SELECT ${col} FROM nodes WHERE id = ?1 AND deleted_at IS NULL)`).bind(node.id),
    env.DB.prepare(
      `INSERT INTO blobs (id, size, sha256, chunk_size, manifest, ref_count, created_at, owner)
       VALUES (?1, ?2, NULL, ?3, ?4, (SELECT COUNT(*) FROM nodes WHERE id = ?5 AND deleted_at IS NULL), ?6, NULL)`,
    ).bind(id, len, t.k, manifest, node.id, now()),
    env.DB.prepare(`UPDATE nodes SET ${col} = ?1 WHERE id = ?2 AND deleted_at IS NULL`).bind(id, node.id),
  ]);
  forgetNode(node.id);
  return { ...node, [col]: id };
}

/** 读派生件; 没有时 404 */
export async function serveVariant(env: Env, node: NodeRow, v: Variant, req: Request, opt: ServeOptions = {}): Promise<Response> {
  if (node.kind !== 'file') throw new HttpError(400, 'not a file');
  let id = node[COL[v]];
  // 节点缓存 (60 秒) 可能是别的 isolate 刚挂上派生件之前读的: 没有时按主键再查这一列 (1 行), 查到就作废缓存
  if (!id) {
    const r = await env.DB.prepare(`SELECT ${COL[v]} AS b FROM nodes WHERE id = ? AND deleted_at IS NULL`).bind(node.id).first<{ b: string | null }>();
    if (!r?.b) throw new HttpError(404, `no ${v}`);
    id = r.b;
    forgetNode(node.id);
  }
  const b = await loadBlob(env, id);
  const mime = derivedMime(id);
  const name = `${node.name}.${v}.${mime === 'image/jpeg' ? 'jpg' : 'webp'}`;
  return serveNode(env, { ...node, blob_id: id, size: b.size, mime, name }, req, opt);
}
