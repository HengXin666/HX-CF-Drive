// 演示的缩略图 / 预览图 (#42): 数据块存取与引用计数, 同服务端 nodes.thumb_blob / preview_blob
import { putData, sha256Hex, state } from './db';

/** 存一个数据块 (按 sha256 去重), 返回 id */
export async function storeBlob(data: Blob, mime?: string): Promise<string> {
  const id = await sha256Hex(data);
  if (!state().blobs[id]) {
    await putData(id, data);
    state().blobs[id] = { id, size: data.size, refs: 0, ...(mime ? { mime } : {}) };
  }
  return id;
}

/** 节点指向新的派生件: 新的加引用, 旧的减引用 */
export function attachBlob(n: { thumbBlobId?: string | null; previewBlobId?: string | null }, v: 'thumb' | 'preview', id: string) {
  const key = v === 'thumb' ? 'thumbBlobId' : 'previewBlobId';
  const old = n[key];
  state().blobs[id].refs++;
  if (old && state().blobs[old]) state().blobs[old].refs--;
  n[key] = id;
}
