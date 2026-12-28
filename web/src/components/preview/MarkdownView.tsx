// Markdown 视图: 渲染 / 源码两种看法, 默认渲染
import { useEffect, useState } from 'react';
import type { Node } from '../../lib/api';
import { ToggleGroup, ToggleGroupItem } from '../../ui';
import { markdown } from './markdown';
import { TextLoading, TextView, TruncNote, useText } from './TextView';

// 没有 typography 插件, 用任意选择器给常见元素排版; 颜色只用令牌
const PROSE = [
  'max-h-[66vh] overflow-auto rounded-lg border bg-background px-6 py-5 text-sm leading-7',
  '[&_h1]:mt-2 [&_h1]:mb-4 [&_h1]:border-b [&_h1]:pb-2 [&_h1]:text-2xl [&_h1]:font-semibold',
  '[&_h2]:mt-6 [&_h2]:mb-3 [&_h2]:border-b [&_h2]:pb-1.5 [&_h2]:text-xl [&_h2]:font-semibold',
  '[&_h3]:mt-5 [&_h3]:mb-2 [&_h3]:text-base [&_h3]:font-semibold [&_h4]:mt-4 [&_h4]:font-semibold',
  '[&_p]:my-3 [&_ul]:my-3 [&_ul]:list-disc [&_ul]:pl-6 [&_ol]:my-3 [&_ol]:list-decimal [&_ol]:pl-6 [&_li]:my-1',
  '[&_a]:text-brand [&_a]:underline-offset-2 hover:[&_a]:underline [&_hr]:my-6 [&_img]:max-w-full [&_img]:rounded',
  '[&_blockquote]:my-3 [&_blockquote]:border-l-4 [&_blockquote]:pl-4 [&_blockquote]:text-muted-foreground',
  '[&_code]:rounded [&_code]:bg-muted [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.85em]',
  '[&_pre]:my-3 [&_pre]:overflow-auto [&_pre]:leading-relaxed [&_pre]:rounded-lg [&_pre]:bg-muted [&_pre]:p-4 [&_pre_code]:bg-transparent [&_pre_code]:p-0',
  '[&_table]:my-3 [&_table]:w-full [&_table]:border-collapse [&_th]:border [&_th]:bg-muted/60 [&_th]:px-3 [&_th]:py-1.5 [&_th]:text-left [&_td]:border [&_td]:px-3 [&_td]:py-1.5',
].join(' ');

export function MarkdownView({ node, url }: { node: Node; url: string }) {
  const [mode, setMode] = useState<'view' | 'source'>('view');
  const s = useText(url, node.size);
  const [html, setHtml] = useState<string | null>(null);
  const [err, setErr] = useState<string>();
  const text = s && 'text' in s ? s.text : null;
  useEffect(() => {
    if (text === null) return;
    let dead = false;
    markdown().then((render) => { if (!dead) setHtml(render(text)); }, (e: Error) => setErr(e.message));
    return () => { dead = true; };
  }, [text]);
  const tabs = (
    <ToggleGroup type="single" size="sm" variant="outline" value={mode} onValueChange={(v) => v && setMode(v as 'view' | 'source')} aria-label="显示方式">
      <ToggleGroupItem value="view">渲染</ToggleGroupItem>
      <ToggleGroupItem value="source">源码</ToggleGroupItem>
    </ToggleGroup>
  );
  if (mode === 'source') return <div className="flex flex-col gap-2"><div>{tabs}</div><TextView node={node} url={url} /></div>;
  if (!s || 'error' in s || html === null) return <TextLoading error={(s && 'error' in s ? s.error : undefined) ?? err} />;
  return (
    <div className="flex flex-col gap-2">
      <div>{tabs}</div>
      {s.truncated && <TruncNote node={node} />}
      {/* 已经过 DOMPurify 清洗 */}
      <article className={PROSE} dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  );
}
