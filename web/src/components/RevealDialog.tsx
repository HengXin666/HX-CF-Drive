// 展示刚生成的令牌或链接 (#43): 只读输入框 + 复制按钮。复制在按钮点击里直接发起, 不跟在创建请求后面。
// once: 服务端只存哈希, 关掉就再也看不到; 这时不给点外部 / Esc / 右上角关闭, 只能点「我已保存」。
import { useRef } from 'react';
import { copyText } from '../lib/clipboard';
import { Alert, AlertDescription, AlertTitle, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Field, Input, toast } from '../ui';
import { Icon } from './Icon';

export interface RevealRequest { title: string; label: string; value: string; description?: string; once?: boolean }

export function RevealDialog({ req, onClose }: { req: RevealRequest | null; onClose: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const once = !!req?.once;
  const copy = async () => {
    if (!req) return;
    if (await copyText(req.value)) {
      toast.success('已复制');
      return;
    }
    input.current?.focus();
    input.current?.select();
    toast.error('浏览器不允许写剪贴板, 已选中, 请按 Ctrl+C 复制');
  };
  const guard = (e: Event) => { if (once) e.preventDefault(); };

  return (
    <Dialog open={!!req} onOpenChange={(o) => !o && !once && onClose()}>
      <DialogContent className="sm:max-w-lg" showCloseButton={!once} onInteractOutside={guard} onEscapeKeyDown={guard}>
        <DialogHeader>
          <DialogTitle>{req?.title}</DialogTitle>
          {req?.description && <DialogDescription>{req.description}</DialogDescription>}
        </DialogHeader>
        {once && (
          <Alert variant="warning">
            <Icon name="key" />
            <AlertTitle>只显示这一次</AlertTitle>
            <AlertDescription>服务端只保存哈希, 关闭后无法再查看。请先复制并存好, 丢了只能删掉重建。</AlertDescription>
          </Alert>
        )}
        <Field label={req?.label ?? ''}>
          <div className="flex gap-2">
            <Input ref={input} readOnly value={req?.value ?? ''} aria-label={req?.label} className="font-mono text-xs"
              onFocus={(e) => e.currentTarget.select()} />
            <Button type="button" variant="outline" onClick={() => void copy()}><Icon name="copy" />复制</Button>
          </div>
        </Field>
        <DialogFooter>
          <Button type="button" onClick={onClose}>{once ? '我已保存' : '关闭'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
