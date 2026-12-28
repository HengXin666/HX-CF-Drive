/** WebDAV 的 XML 拼装与解析 (不引 XML 库, 只认客户端实际发的几种写法) */
import type { NodeRow } from '../lib/tree';
import { splitPath } from '../lib/util';

export function esc(s: string) {
  return s.replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[m]!));
}

export function hrefOf(prefix: string, path: string, isDir: boolean) {
  const enc = splitPath(path).map(encodeURIComponent).join('/');
  return `${prefix}/${enc}${isDir && enc ? '/' : ''}`;
}

/** 显示给客户端的修改时间: 客户端声明过的 mtime 优先 */
export const lastModified = (n: NodeRow) => n.mtime ?? n.updated_at;

/** 文件内容的校验和 (blobs.sha256 / blobs.sha1), 列目录时随节点一起 JOIN 出来 */
export interface Sums { sha256?: string | null; sha1?: string | null }

/** 空文件共用的 blob 'empty' 没有存哈希, 直接给常量 */
export const EMPTY_SUMS: Sums = { sha1: 'da39a3ee5e6b4b0d3255bfef95601890afd80709', sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' };

/** ownCloud 风格: 一个 oc:checksum 里空格分隔多种 (rclone 认 SHA1 / MD5, 其他忽略) */
export function checksumXml(n: NodeRow, sums?: Sums): string {
  if (n.kind !== 'file' || !sums) return '';
  const s = n.blob_id === 'empty' ? EMPTY_SUMS : sums;
  const list = [s.sha1 ? `SHA1:${s.sha1}` : '', s.sha256 ? `SHA256:${s.sha256}` : ''].filter(Boolean);
  return list.length ? `<oc:checksums><oc:checksum>${list.join(' ')}</oc:checksum></oc:checksums>` : '';
}

/** OC-Checksum 请求头里的 SHA1 (rclone 上传时带 "SHA1:<hex>") */
export function ocSha1(v: string | undefined): string | null {
  return /(?:^|\s)sha1:([0-9a-f]{40})(?:\s|$)/i.exec(v ?? '')?.[1].toLowerCase() ?? null;
}

export function propXml(n: NodeRow, href: string, sums?: Sums) {
  const isDir = n.kind === 'dir';
  return `<D:response><D:href>${esc(href)}</D:href><D:propstat><D:prop>
<D:displayname>${esc(n.name || '/')}</D:displayname>
<D:resourcetype>${isDir ? '<D:collection/>' : ''}</D:resourcetype>
${isDir ? '' : `<D:getcontentlength>${n.size}</D:getcontentlength><D:getcontenttype>${esc(n.mime ?? 'application/octet-stream')}</D:getcontenttype><D:getetag>"${n.blob_id}"</D:getetag>`}
<D:getlastmodified>${new Date(lastModified(n)).toUTCString()}</D:getlastmodified>${checksumXml(n, sums)}
<D:creationdate>${new Date(n.created_at).toISOString()}</D:creationdate>
<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>
</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
}

/** 合理的 mtime 范围 (毫秒): 1970 之后到 9999 年 */
const MTIME_MAX = 253402300799000;

/** X-OC-Mtime: Unix 秒 (可带小数), 返回毫秒; 不合法为 null */
export function ocMtime(v: string | undefined): number | null {
  if (!v || !/^\d+(\.\d+)?$/.test(v.trim())) return null;
  const ms = Math.round(Number(v) * 1000);
  return ms > 0 && ms <= MTIME_MAX ? ms : null;
}

/**
 * PROPPATCH 请求体里的修改时间, 返回毫秒; 没有为 null。只看 <set> 里的:
 * - Windows: <Z:Win32LastModifiedTime>Wed, 20 Dec 2023 08:00:00 GMT</...>
 * - Finder / 通用: <D:getlastmodified>RFC 1123 日期</...>
 * - rclone / ownCloud: <lastmodified xmlns="DAV:">Unix 秒</lastmodified>
 */
export function proppatchMtime(body: string): number | null {
  const set = /<(?:[\w-]+:)?set\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?set>/i.exec(body)?.[1] ?? '';
  for (const tag of ['Win32LastModifiedTime', 'getlastmodified', 'lastmodified']) {
    const m = new RegExp(`<(?:[\\w-]+:)?${tag}\\b[^>]*>([^<]*)<`, 'i').exec(set);
    if (!m) continue;
    const v = m[1].trim();
    const ms = /^\d+$/.test(v) ? Number(v) * 1000 : Date.parse(v);
    if (Number.isFinite(ms) && ms > 0 && ms <= MTIME_MAX) return ms;
  }
  return null;
}
