// 上传设置 (#22) 与图片压缩的薄入口: 压缩实现在 compressImpl.ts, 第一次压缩时才加载, 不进首屏
export interface CompressPrefs {
  on: boolean;
  /** 转成 WebP; 关掉时保持原格式 (PNG 只缩放, JPEG / WebP 按质量重新编码) */
  webp: boolean;
  /** 0.4 ~ 1 */
  quality: number;
  /** 最长边像素, 0 为不缩放 */
  maxEdge: number;
  /** 上传后多少秒自动删除 (#22 TTL), 0 为不删除。不只对图片, 对所有上传生效 */
  ttl: number;
  /** 上传后生成缩略图 (#42), 关掉后列表和预览也不用已有的缩略图 / 预览图, 和以前完全一样 */
  thumbs: boolean;
  /** 大于这么多 MB 的图片再生成预览图 (#42), 0 为不生成 */
  previewMB: number;
}

const KEY = 'hxd_upload_img';
export const DEFAULT_PREFS: CompressPrefs = { on: false, webp: true, quality: 0.85, maxEdge: 0, ttl: 0, thumbs: true, previewMB: 8 };

// 列表每个单元格都会读开关, 解析结果留在内存, 保存时更新
let cached: CompressPrefs | null = null;
export function getPrefs(): CompressPrefs {
  if (cached) return cached;
  try { cached = { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }; } catch { cached = DEFAULT_PREFS; }
  return cached!;
}
export const setPrefs = (p: CompressPrefs) => { cached = p; localStorage.setItem(KEY, JSON.stringify(p)); };

/** 返回处理后的文件; 不处理时返回 null (调用方用原文件)。实现见 compressImpl.ts */
export async function compressImage(file: File, p: CompressPrefs): Promise<File | null> {
  if (!p.on) return null;
  return (await import('./compressImpl')).compressImage(file, p);
}
