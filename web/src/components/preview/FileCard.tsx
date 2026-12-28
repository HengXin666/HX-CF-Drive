// 不能在浏览器里看的文件: 图标, 名称, 大小, 类型和下载按钮 (不再塞进 iframe 触发下载)
import { fileIcon } from '../../icons';
import { fmtSize, fmtTime, type Node } from '../../lib/api';
import { typeLabel } from '../../lib/kind';
import { Button } from '../../ui';
import { Icon } from '../Icon';

export function FileCard({ node, note, onDownload }: { node: Node; note?: string; onDownload: (n: Node) => void }) {
  const fi = fileIcon(node.kind, node.mime, node.name);
  return (
    <div className="grid min-h-[40vh] place-items-center rounded-lg border border-dashed bg-muted/30 p-8">
      <div className="flex max-w-md flex-col items-center gap-3 text-center">
        <span className="grid size-16 place-items-center rounded-2xl border bg-background"><Icon as={fi.icon} className={`size-8 ${fi.tone}`} /></span>
        <p className="break-all font-medium">{node.name}</p>
        <dl className="grid grid-cols-[auto_auto] gap-x-3 gap-y-1 text-sm text-muted-foreground">
          <dt>大小</dt><dd className="text-left tabular-nums text-foreground">{fmtSize(node.size)}</dd>
          <dt>类型</dt><dd className="text-left font-mono text-xs leading-5 text-foreground">{typeLabel(node)}</dd>
          <dt>修改</dt><dd className="text-left tabular-nums text-foreground">{fmtTime(node.updatedAt)}</dd>
        </dl>
        <p className="text-sm text-muted-foreground">{note ?? '这种类型不能在浏览器里预览'}</p>
        <Button onClick={() => onDownload(node)}><Icon name="download" /> 下载</Button>
      </div>
    </div>
  );
}
