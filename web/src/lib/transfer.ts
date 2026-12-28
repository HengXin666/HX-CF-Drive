// 上传与大文件下载的薄入口: 实现 (分片, 哈希, 续传) 在 transferImpl.ts, 第一次上传或下载大文件时才加载, 不进首屏。
// - 上传进度 (凭证 + 回执 + 聚合回执) 存 localStorage, 24 小时内重选同一文件自动续传, 只补传缺的分片
// - 大文件每凑满一组 256 片就 fold 成一个聚合回执, commit 时不用一次验几千个签名 (#12)
// - 大文件下载 (File System Access) 每段自动重试, 中断后进度存 IndexedDB, 再点下载接着写 (#13)
import type { Node } from './api';
import type { SavePicker } from './transferImpl';

export interface Progress { phase: 'queued' | 'hash' | 'upload' | 'done' | 'error'; ratio: number; note?: string }

export interface UploadOpts { name?: string; overwrite?: boolean; /** 多少秒后自动删除 (#22 TTL) */ expiresIn?: number }

/** 并行下载每段大小, 对齐服务端默认分片 19 MiB */
export const SEG = 19922944;

const impl = () => import('./transferImpl');
/** 空闲时预取实现, 第一次上传不用等下载 */
export const preloadTransfer = () => void impl().catch(() => {});

/** 上传一个文件, 返回服务端建好的节点; 实现见 transferImpl.ts */
export async function uploadFile(file: File, dir: string, onProgress: (p: Progress) => void, opts: UploadOpts = {}, concurrency = 4): Promise<Node | null> {
  return (await impl()).uploadFile(file, dir, onProgress, opts, concurrency);
}

/**
 * 下载。超过 3 片 (约 57 MiB) 且支持 File System Access 时走并行分段 (要选保存位置, 实现按需加载);
 * 小文件交给浏览器普通下载, 服务端一个响应拼完 (#25)
 */
export async function download(url: string, name: string, size: number, onProgress: (r: number) => void): Promise<void> {
  if (__DEMO__) return (await import('../demo/media')).demoDownload(url, name);
  const picker = (window as unknown as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
  if (!picker || size <= 3 * SEG) {
    const a = document.createElement('a');
    a.href = url + (url.includes('?') ? '&' : '?') + 'download=1';
    a.download = name;
    a.click();
    return;
  }
  return (await impl()).downloadParallel(url, name, size, onProgress, picker);
}
