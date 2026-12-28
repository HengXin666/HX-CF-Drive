// 预览按什么方式打开一个文件: 先看扩展名里的文本类, 再看 MIME, 最后用服务端同一套分类 (src/lib/category.ts) 兜底
// 很多上传没有准确的 MIME (.json .md .ts 常是 octet-stream, .ts 还会被当成 video/mp2t), 所以文本类以扩展名为准
import { categoryOf } from '../../../src/lib/category';
import type { Node } from './api';

export type Kind = 'image' | 'video' | 'audio' | 'pdf' | 'markdown' | 'code' | 'text' | 'other';

const MARKDOWN = ['md', 'markdown', 'mdx'];
const CODE = [
  'json', 'jsonc', 'json5', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts', 'vue', 'svelte',
  'py', 'go', 'rs', 'java', 'kt', 'kts', 'scala', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'rb', 'php', 'swift', 'dart', 'lua', 'r', 'pl', 'zig',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'sql', 'graphql', 'proto',
  'xml', 'html', 'htm', 'css', 'scss', 'less',
  'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'properties', 'env', 'gradle', 'tf', 'hcl', 'nix', 'diff', 'patch',
];
const TEXT = ['txt', 'log', 'csv', 'tsv', 'vtt', 'srt', 'ass', 'ssa', 'nfo', 'lrc', 'rst', 'adoc', 'tex'];
/** 没有扩展名但一看名字就是文本 */
const TEXT_NAMES = ['dockerfile', 'makefile', 'license', 'readme', 'changelog', '.gitignore', '.dockerignore', '.editorconfig', '.npmrc', '.env'];
const TEXT_MIME = /^(text\/|application\/(json|xml|javascript|x-sh|x-yaml|yaml|toml|sql|x-httpd-php))/;

export const extOf = (name: string) => (name.lastIndexOf('.') > 0 ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '');

/** 文本预览只取前面这么多字节 */
export const TEXT_LIMIT = 256 * 1024;

export function kindOf(n: Pick<Node, 'kind' | 'mime' | 'name' | 'size'>): Kind {
  if (n.kind === 'dir') return 'other';
  const e = extOf(n.name);
  const m = (n.mime ?? '').toLowerCase();
  if (MARKDOWN.includes(e)) return 'markdown';
  // .ts: TypeScript 和 MPEG-TS 同名; 浏览器上传时常给 video/mp2t, 小文件按代码看
  if (e === 'ts' && (!m.startsWith('video/') || n.size < 1024 * 1024)) return 'code';
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (m === 'application/pdf' || e === 'pdf') return 'pdf';
  if (CODE.includes(e)) return 'code';
  if (TEXT.includes(e) || TEXT_NAMES.includes(n.name.toLowerCase())) return 'text';
  if (TEXT_MIME.test(m)) return 'text';
  const c = categoryOf(n.kind, n.mime, n.name);
  return c === 'image' || c === 'video' || c === 'audio' ? c : 'other';
}

/** 能在弹窗里看的 (画廊里左右切换的范围) */
export const previewable = (n: Node) => n.kind === 'file' && kindOf(n) !== 'other';

/** 类型的读法, 文件信息卡片里用 */
export function typeLabel(n: Pick<Node, 'mime' | 'name'>): string {
  const e = extOf(n.name);
  return [e ? e.toUpperCase() : '', n.mime ?? ''].filter(Boolean).join(' · ') || '未知类型';
}
