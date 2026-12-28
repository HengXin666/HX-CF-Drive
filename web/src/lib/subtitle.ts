// 外挂字幕: 在同目录找同名字幕 (a.mp4 -> a.vtt, a.zh.srt, a.ass), srt / ass 转成 WebVTT 给 <track> 用
import type { Node } from './api';
import { extOf } from './kind';

export const SUB_EXT = ['vtt', 'srt', 'ass', 'ssa'];
export interface Sidecar { node: Node; label: string; lang: string }

const LANG: Record<string, string> = { zh: '中文', chs: '简体中文', sc: '简体中文', cht: '繁體中文', tc: '繁體中文', en: 'English', eng: 'English', ja: '日本語', jp: '日本語', ko: '한국어' };
const stem = (name: string) => (name.lastIndexOf('.') > 0 ? name.slice(0, name.lastIndexOf('.')) : name);

/** 同目录里属于这个视频的字幕, vtt 在前, 同类按名字排 */
export function sidecars(video: Node, siblings: Node[]): Sidecar[] {
  const base = stem(video.name);
  return siblings
    .filter((n) => n.kind === 'file' && SUB_EXT.includes(extOf(n.name)) && (stem(n.name) === base || n.name.startsWith(base + '.')))
    .map((n) => {
      // a.zh.srt -> zh; a.srt -> 空
      const mid = stem(n.name).slice(base.length).replace(/^\./, '');
      const lang = mid.split('.')[0].toLowerCase();
      return { node: n, lang: lang.slice(0, 8), label: LANG[lang] ?? (mid || '默认') };
    })
    .sort((a, b) => Number(extOf(b.node.name) === 'vtt') - Number(extOf(a.node.name) === 'vtt') || a.node.name.localeCompare(b.node.name));
}

/** SRT: 时间里的逗号换成点, 其余 (序号行, <i> 标签) VTT 都认 */
export function srtToVtt(s: string): string {
  const body = s.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/(\d{1,2}:\d\d:\d\d),(\d{1,3})/g, '$1.$2');
  return `WEBVTT\n\n${body.trim()}\n`;
}

/** ASS 时间 0:00:01.23 -> 00:00:01.230 */
const assTime = (t: string) => {
  const [h, m, rest] = t.trim().split(':');
  const [sec, cs = '0'] = rest.split('.');
  return `${h.padStart(2, '0')}:${m.padStart(2, '0')}:${sec.padStart(2, '0')}.${cs.padEnd(3, '0').slice(0, 3)}`;
};

/** ASS / SSA: 只取 [Events] 里 Dialogue 的起止时间和文本, 去掉 {\...} 样式, \N 换行 */
export function assToVtt(s: string): string {
  const lines = s.replace(/^\uFEFF/, '').split(/\r?\n/);
  let fmt: string[] = [];
  let inEvents = false;
  const cues: string[] = [];
  for (const l of lines) {
    if (/^\[.*\]$/.test(l.trim())) { inEvents = l.trim().toLowerCase() === '[events]'; continue; }
    if (!inEvents) continue;
    if (/^format:/i.test(l)) { fmt = l.slice(7).split(',').map((x) => x.trim().toLowerCase()); continue; }
    if (!/^dialogue:/i.test(l) || !fmt.length) continue;
    const parts = l.slice(l.indexOf(':') + 1).split(',');
    // Text 是最后一列, 里面可能有逗号
    const text = parts.slice(fmt.length - 1).join(',');
    const get = (k: string) => parts[fmt.indexOf(k)] ?? '';
    const clean = text.replace(/\{[^}]*\}/g, '').replace(/\\N/gi, '\n').replace(/\\h/g, ' ').trim();
    if (clean) cues.push(`${assTime(get('start'))} --> ${assTime(get('end'))}\n${clean}`);
  }
  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}

export function toVtt(text: string, ext: string): string {
  if (ext === 'srt') return srtToVtt(text);
  if (ext === 'ass' || ext === 'ssa') return assToVtt(text);
  return text.replace(/^\uFEFF/, '');
}
