// 预览弹窗外壳: 标题栏, 画廊 (← / → 与两侧按钮, Esc 关闭), 按类型交给各个视图
import { type KeyboardEvent, useState } from 'react';
import { fmtSize, type Node } from '../lib/api';
import { kindOf } from '../lib/kind';
import { Button, cn, Dialog, DialogContent, DialogHeader, DialogTitle } from '../ui';
import { Icon } from './Icon';
import { useDemoSrc } from '../demo/media';
import type { PreviewTarget } from './preview/usePreview';
import { ZoomImage } from './preview/ZoomImage';
import { TextView } from './preview/TextView';
import { MarkdownView } from './preview/MarkdownView';
import { FileCard } from './preview/FileCard';
import { MediaView } from './preview/MediaView';
import { PlayerMenu } from './preview/PlayerMenu';

export type { PreviewTarget };

/** 键盘切换时不抢输入框和媒体控件自己的方向键 */
const ownsArrows = (el: EventTarget) => (el as HTMLElement).closest?.('input, textarea, select, video, audio, [role=menu], [role=slider], [role=radio]');

export function Preview({ target, pos, siblings, onNav, onClose, onDownload, onOriginal }: {
  target: PreviewTarget | null; pos?: { index: number; total: number }; siblings?: Node[]; onNav?: (d: number) => void;
  onClose: () => void; onDownload: (n: Node) => void; onOriginal?: (n: Node) => void;
}) {
  const kind = target ? kindOf(target.node) : 'other';
  // 浏览器解不了的图片 (HEIC, TIFF 等) 改显示文件卡片
  const [broken, setBroken] = useState('');
  // 图片来自缓存时是 blob URL, 直接用; 空串表示还在取
  const url = target?.url || undefined;
  const local = !!url?.startsWith('blob:');
  // 演示模式: 直链只存在于浏览器内的拦截层, 媒体元素先换成 blob URL
  const media = kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'pdf';
  const demo = __DEMO__ ? useDemoSrc(local || !media ? undefined : url) : undefined;
  const src = local ? url : __DEMO__ ? demo : url;
  const multi = !!pos && pos.total > 1 && pos.index >= 0 && !!onNav;
  const onKey = (e: KeyboardEvent) => {
    if (!multi || e.altKey || e.ctrlKey || e.metaKey || ownsArrows(e.target)) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      onNav!(e.key === 'ArrowLeft' ? -1 : 1);
    }
  };
  const side = 'absolute top-1/2 z-10 size-10 -translate-y-1/2 rounded-full bg-background/80 shadow-sm backdrop-blur';
  return (
    <Dialog open={!!target} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="w-[min(92vw,1000px)] max-w-none sm:max-w-none" onKeyDown={onKey}
        // 打开时焦点放在弹窗本身, 不落到第一个按钮上 (方向键照样能切换)
        onOpenAutoFocus={(e) => { e.preventDefault(); (e.currentTarget as HTMLElement).focus(); }}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-3 pr-8">
            <span className="min-w-0 flex-1 truncate">{target?.node.name}</span>
            {multi && (
              <span className="flex items-center font-mono text-xs font-normal tabular-nums text-muted-foreground">
                <Button size="icon-sm" variant="ghost" aria-label="上一个 (←)" title="上一个 (←)" onClick={() => onNav!(-1)}><Icon name="prev" /></Button>
                <span aria-label={`第 ${pos.index + 1} 个, 共 ${pos.total} 个`}>{pos.index + 1} / {pos.total}</span>
                <Button size="icon-sm" variant="ghost" aria-label="下一个 (→)" title="下一个 (→)" onClick={() => onNav!(1)}><Icon name="chevron" /></Button>
              </span>
            )}
            <span className="font-mono text-xs font-normal text-muted-foreground">{target && fmtSize(target.node.size)}</span>
            {target?.reduced && onOriginal && (
              <Button size="sm" variant="outline" title="当前是预览图, 点击加载原图" disabled={target.loading} onClick={() => onOriginal(target.node)}>
                <Icon name={target.loading ? 'spinner' : 'image'} className={target.loading ? 'animate-spin' : undefined} /> 原图
              </Button>
            )}
            {target && (kind === 'video' || kind === 'audio') && <PlayerMenu key={target.node.id} node={target.node} />}
            {target && (
              <Button size="sm" variant="outline" onClick={() => onDownload(target.node)}>
                <Icon name="download" /> 下载
              </Button>
            )}
          </DialogTitle>
        </DialogHeader>
        <div className="relative">
          {/* 图片两侧再放一对大按钮; 文本和视频不盖住内容, 用标题栏里的 */}
          {multi && kind === 'image' && (
            <>
              <Button size="icon" variant="outline" tabIndex={-1} aria-hidden title="上一个 (←)" className={cn(side, 'left-2')} onClick={() => onNav!(-1)}><Icon name="prev" /></Button>
              <Button size="icon" variant="outline" tabIndex={-1} aria-hidden title="下一个 (→)" className={cn(side, 'right-2')} onClick={() => onNav!(1)}><Icon name="chevron" /></Button>
            </>
          )}
          {target && (kind === 'other' ? (
            <FileCard node={target.node} onDownload={onDownload} />
          ) : kind === 'image' && broken === target.node.id ? (
            <FileCard node={target.node} note="浏览器无法显示这张图片, 下载后用本地应用打开" onDownload={onDownload} />
          ) : !url || (kind !== 'code' && kind !== 'text' && kind !== 'markdown' && !src) ? (
            <div className="grid h-[40vh] place-items-center text-sm text-muted-foreground"><span className="flex items-center gap-2"><Icon name="spinner" className="size-5 animate-spin" />{target.reduced ? '加载预览图…' : '加载中…'}</span></div>
          ) : kind === 'image' ? (
            <ZoomImage src={src!} alt={target.node.name} onSwipe={multi ? onNav : undefined} onError={() => setBroken(target.node.id)} />
          ) : kind === 'video' ? (
            <MediaView key={url} node={target.node} src={src!} video siblings={siblings} />
          ) : kind === 'audio' ? (
            <MediaView key={url} node={target.node} src={src!} video={false} />
          ) : kind === 'markdown' ? (
            <MarkdownView key={url} node={target.node} url={url} />
          ) : kind === 'code' || kind === 'text' ? (
            <TextView key={url} node={target.node} url={url} />
          ) : (
            <iframe src={src} title={target.node.name} className="h-[72vh] w-full rounded-lg border" />
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
