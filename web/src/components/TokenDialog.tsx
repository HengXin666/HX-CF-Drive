// 令牌弹框 (#46): 新建后和列表每行的「怎么用」共用。上面是令牌本身 (遮住 / 显示 / 复制), 下面是怎么用。
// 能再次查看的令牌随时可关; 只显示一次的 (没配 TOKEN_ENC_KEY) 沿用 #43 的规矩, 只能点「我已保存」关闭。
import { useEffect, useRef, useState } from 'react';
import { Alert, AlertDescription, AlertTitle, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Field, Input } from '../ui';
import { Icon, IconButton } from './Icon';
import { copyWithToast, MASK, TokenUsage } from './TokenUsage';

export interface TokenDialogRequest {
  name: string;
  root: string;
  scopes: string;
  /** 刚建好时的明文 */
  created?: string;
  /** 能再次查看时取明文; 旧令牌 / 没配密钥时没有 */
  reveal?: () => Promise<string>;
}

export function TokenDialog({ req, onClose }: { req: TokenDialogRequest | null; onClose: () => void }) {
  const [shown, setShown] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { setShown(req?.created ?? null); }, [req]);

  const once = !!req?.created && !req.reveal;
  const legacy = !!req && !req.created && !req.reveal;
  const guard = (e: Event) => { if (once) e.preventDefault(); };
  const toggle = async () => {
    if (shown) { setShown(null); return; }
    if (!req?.reveal) return;
    setBusy(true);
    try { setShown(await req.reveal()); } catch { /* reveal 里已提示 */ } finally { setBusy(false); }
  };
  const value = shown ?? (req?.reveal ? MASK : '');

  return (
    <Dialog open={!!req} onOpenChange={(o) => !o && !once && onClose()}>
      <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-xl" showCloseButton={!once} onInteractOutside={guard} onEscapeKeyDown={guard}
        onOpenAutoFocus={(e) => { if (!req?.created) e.preventDefault(); }}>
        <DialogHeader>
          <DialogTitle>{req?.created ? `令牌「${req.name}」已创建` : `令牌「${req?.name ?? ''}」`}</DialogTitle>
          <DialogDescription>权限 {req?.scopes || '无'} · 根目录 {req?.root}</DialogDescription>
        </DialogHeader>
        {once && (
          <Alert variant="warning">
            <Icon name="key" />
            <AlertTitle>只显示这一次</AlertTitle>
            <AlertDescription>部署没有配置 TOKEN_ENC_KEY, 服务端只保存哈希, 关闭后无法再查看。请先复制并存好。</AlertDescription>
          </Alert>
        )}
        {legacy && (
          <Alert>
            <Icon name="lock" />
            <AlertTitle>旧令牌，无法再次查看</AlertTitle>
            <AlertDescription>它建于可再次查看功能之前, 服务端只存了哈希。下面示例里的令牌请换成你保存的那份; 找不到就删掉重建。</AlertDescription>
          </Alert>
        )}
        {!legacy && (
          <Field label="令牌" description={req?.reveal ? '之后也能在后台令牌列表里再次查看, 每次查看都会记录。' : undefined}>
            <div className="flex gap-2">
              <Input ref={input} readOnly value={value} aria-label="令牌" className="font-mono text-xs" onFocus={(e) => shown && e.currentTarget.select()} />
              {req?.reveal && !req.created && <IconButton name={shown ? 'eyeOff' : 'eye'} label={busy ? '读取中…' : shown ? '隐藏' : '显示'} onClick={() => void toggle()} />}
              <Button type="button" variant="outline" onClick={() => void copyWithToast(shown ?? req!.reveal!())}><Icon name="copy" />复制</Button>
            </div>
          </Field>
        )}
        {req && <TokenUsage root={req.root} shown={shown} token={shown ? undefined : req.reveal} />}
        <DialogFooter>
          <Button type="button" onClick={onClose}>{once ? '我已保存' : '关闭'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
