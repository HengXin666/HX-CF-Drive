// 缩略图与预览图 (#42): 上传完成后在浏览器里生成, 再挂到节点上 (POST /files/:id/derived)。
// 图片: 都生成长边 320 的缩略图, 大于阈值的再生成长边 2560 的预览图; 视频: seek 到 10% 截一帧做缩略图。
// 动图, SVG, 浏览器解码不了的格式 (如 HEVC) 跳过; 任何失败只 console.warn, 不影响上传结果
import { auth, type Node } from './api';
import { getPrefs } from './compress';
import { isAnimated } from './compressImpl';

export const THUMB_EDGE = 320;
export const PREVIEW_EDGE = 2560;
const THUMB_Q = 0.8;
const PREVIEW_Q = 0.82;
/** 和服务端 DERIVED_MAX 一致 */
const DERIVED_MAX = 2 * 1024 * 1024;
const MB = 1024 * 1024;

export type Variant = 'thumb' | 'preview';
export interface Derived { thumb?: Blob; preview?: Blob }

const IMAGE = /^image\/(jpeg|png|webp|bmp|avif|heic|heif)$/;

/** 画到长边 edge 以内 (不放大), 先试 WebP, 浏览器编不了 WebP (会退回 PNG) 时改用 JPEG */
async function encode(src: CanvasImageSource, w: number, h: number, edge: number, q: number): Promise<Blob> {
  const s = Math.min(1, edge / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * s));
  const ch = Math.max(1, Math.round(h * s));
  const c = document.createElement('canvas');
  c.width = cw;
  c.height = ch;
  c.getContext('2d')!.drawImage(src, 0, 0, cw, ch);
  const out = (type: string) => new Promise<Blob | null>((res) => c.toBlob(res, type, q));
  const webp = await out('image/webp');
  if (webp?.type === 'image/webp') return webp;
  const jpeg = await out('image/jpeg');
  if (!jpeg) throw new Error('编码失败');
  return jpeg;
}

async function fromImage(file: Blob, previewMB: number): Promise<Derived> {
  if (!IMAGE.test(file.type) || (await isAnimated(file))) return {};
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  try {
    const out: Derived = { thumb: await encode(bmp, bmp.width, bmp.height, THUMB_EDGE, THUMB_Q) };
    if (previewMB > 0 && file.size > previewMB * MB) {
      let p = await encode(bmp, bmp.width, bmp.height, PREVIEW_EDGE, PREVIEW_Q);
      if (p.size > DERIVED_MAX) p = await encode(bmp, bmp.width, bmp.height, PREVIEW_EDGE, 0.6);
      if (p.size <= DERIVED_MAX) out.preview = p;
    }
    return out;
  } finally {
    bmp.close();
  }
}

/** 等一个媒体事件, 出错或超时就放弃 */
function once(v: HTMLVideoElement, ev: string, ms = 15_000): Promise<void> {
  return new Promise((ok, fail) => {
    const t = setTimeout(() => done(new Error(`${ev} 超时`)), ms);
    const onEv = () => done();
    const onErr = () => done(new Error('视频解码失败'));
    const done = (e?: Error) => {
      clearTimeout(t);
      v.removeEventListener(ev, onEv);
      v.removeEventListener('error', onErr);
      if (e) fail(e); else ok();
    };
    v.addEventListener(ev, onEv);
    v.addEventListener('error', onErr);
  });
}

async function fromVideo(file: Blob): Promise<Derived> {
  const v = document.createElement('video');
  const url = URL.createObjectURL(file);
  try {
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.src = url;
    await once(v, 'loadeddata');
    // 只有音轨或解码不了画面 (如 HEVC) 时宽高为 0
    if (!v.videoWidth || !v.videoHeight || !Number.isFinite(v.duration)) return {};
    v.currentTime = v.duration * 0.1;
    await once(v, 'seeked');
    return { thumb: await encode(v, v.videoWidth, v.videoHeight, THUMB_EDGE, THUMB_Q) };
  } finally {
    v.removeAttribute('src');
    v.load();
    URL.revokeObjectURL(url);
  }
}

/** 生成派生件; 不支持的类型返回空对象 */
export function makeDerived(file: Blob, previewMB: number): Promise<Derived> {
  if (file.type.startsWith('video/')) return fromVideo(file);
  if (file.type.startsWith('image/')) return fromImage(file, previewMB);
  return Promise.resolve({});
}

async function post(id: string, v: Variant, b: Blob): Promise<Node> {
  const r = await fetch(`/api/v1/files/${encodeURIComponent(id)}/derived?v=${v}`, {
    method: 'POST', headers: { Authorization: `Bearer ${auth.get()}`, 'Content-Type': b.type }, body: b,
  });
  const j = (await r.json().catch(() => ({}))) as { node?: Node; error?: string };
  if (!r.ok || !j.node) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j.node;
}

/**
 * 上传完成后调用: 按上传设置生成并挂上派生件, 返回更新后的节点。
 * 开关关闭, 类型不支持或任何一步失败都返回 null (失败只 console.warn)
 */
export async function attachDerived(file: Blob, node: Node): Promise<Node | null> {
  const prefs = getPrefs();
  if (!prefs.thumbs || node.kind !== 'file' || node.size === 0) return null;
  try {
    const d = await makeDerived(file, prefs.previewMB);
    let out: Node | null = null;
    if (d.thumb) out = await post(node.id, 'thumb', d.thumb);
    if (d.preview) out = await post(node.id, 'preview', d.preview);
    return out;
  } catch (e) {
    console.warn('生成缩略图失败', node.name, e);
    return null;
  }
}
