// 文本 / 代码视图: 只取前 256 KB; JSON 完整时格式化; 可切换自动换行, 一键复制
import { useEffect, useState } from 'react';
import { fmtSize, type Node } from '../../lib/api';
import { copyText } from '../../lib/clipboard';
import { extOf, TEXT_LIMIT } from '../../lib/kind';
import { Button, cn, toast } from '../../ui';
import { Icon } from '../Icon';

/** 取文本的前 limit 字节; truncated: 文件比取到的长 */
export function useText(url: string, size: number, limit = TEXT_LIMIT) {
  const [s, setS] = useState<{ text: string; truncated: boolean } | { error: string } | null>(null);
  useEffect(() => {
    let dead = false;
    setS(null);
    fetch(url, { headers: { Range: `bytes=0-${limit - 1}` } })
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        // 服务端不认 Range 时会回整个文件, 这里也只留前 limit 字节
        const buf = await r.arrayBuffer();
        const text = new TextDecoder('utf-8').decode(buf.byteLength > limit ? buf.slice(0, limit) : buf);
        if (!dead) setS({ text, truncated: size > limit });
      })
      .catch((e: Error) => { if (!dead) setS({ error: e.message }); });
    return () => { dead = true; };
  }, [url, size, limit]);
  return s;
}

export function TextLoading({ error }: { error?: string }) {
  return (
    <div className="grid h-[40vh] place-items-center text-sm text-muted-foreground">
      {error ? <span className="text-destructive">读取失败: {error}</span>
        : <span className="flex items-center gap-2"><Icon name="spinner" className="size-5 animate-spin" />加载中…</span>}
    </div>
  );
}

/** 截断提示放在内容上方, 不让人误以为文件就这么长 */
export function TruncNote({ node }: { node: Node }) {
  return <p className="text-xs text-muted-foreground">文件 {fmtSize(node.size)}, 只显示前 {fmtSize(TEXT_LIMIT)}, 完整内容请下载</p>;
}

function pretty(text: string, ext: string, whole: boolean): string {
  if (!whole || !['json', 'json5', 'jsonc'].includes(ext)) return text;
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
}

export function TextView({ node, url }: { node: Node; url: string }) {
  const s = useText(url, node.size);
  const [wrap, setWrap] = useState(() => localStorage.getItem('hxd_wrap') !== '0');
  if (!s || 'error' in s) return <TextLoading error={s && 'error' in s ? s.error : undefined} />;
  const ext = extOf(node.name);
  const text = pretty(s.text, ext, !s.truncated);
  const lines = text.split('\n').length;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="rounded border px-1.5 py-0.5 font-mono uppercase">{ext || 'text'}</span>
        <span className="tabular-nums">{lines} 行</span>
        <span className="flex-1" />
        <Button size="sm" variant="ghost" aria-pressed={wrap} onClick={() => { localStorage.setItem('hxd_wrap', wrap ? '0' : '1'); setWrap(!wrap); }}>
          <Icon name={wrap ? 'check' : 'list'} /> 自动换行
        </Button>
        <Button size="sm" variant="ghost" onClick={() => void copyText(text).then((ok) => (ok ? toast.success('已复制') : toast.error('复制失败')))}>
          <Icon name="copy" /> 复制
        </Button>
      </div>
      {s.truncated && <TruncNote node={node} />}
      <pre className={cn('max-h-[66vh] overflow-auto rounded-lg border bg-muted/40 p-4 font-mono text-[12.5px] leading-relaxed', wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre')}>{text}</pre>
    </div>
  );
}
