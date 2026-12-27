// 令牌「怎么用」(#46): 地址, 请求头, 列根目录的 curl, Hako 配置, 接口文档链接; 每段一个复制按钮。
// 屏幕上的令牌可以是遮住的, 复制时才通过 token() 取明文 (再次查看会记审计), 所以复制出来的命令能直接用。
// 拿不到明文的旧令牌, 示例里放占位符, 由用户换成自己保存的那份。
import { useState } from 'react';
import { copyText } from '../lib/clipboard';
import { Button, cn, toast } from '../ui';
import { Icon } from './Icon';

export const MASK = `hxd_${'•'.repeat(16)}`;
const PLACEHOLDER = '<你的令牌>';

/** 复制: 支持先请求再写剪贴板; 失败时给出能操作的提示 */
export async function copyWithToast(text: string | Promise<string>, ok = '已复制') {
  try {
    if (await copyText(text)) toast.success(ok);
    else toast.error('浏览器不允许写剪贴板, 请手动选中复制');
  } catch (e) {
    toast.error((e as Error).message);
  }
}

function Block({ label, hint, shown, copy }: { label: string; hint?: string; shown: string; copy: () => string | Promise<string> }) {
  return (
    <div className="grid gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium">{label}</span>
        <Button type="button" size="xs" variant="ghost" className="text-muted-foreground" onClick={() => void copyWithToast(copy())}>
          <Icon name="copy" />复制
        </Button>
      </div>
      <pre className="overflow-x-auto whitespace-pre rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs leading-relaxed">{shown}</pre>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

export interface UsageProps {
  /** 令牌的根目录 (展示用); 接口里的路径都相对它 */
  root: string;
  /** 已经在屏幕上的明文 (刚建好 / 已点显示); 没有时屏幕上遮住 */
  shown?: string | null;
  /** 取明文 (再次查看接口); 旧令牌没有 */
  token?: () => Promise<string>;
  /** 收起成一个可展开的小节 */
  collapsible?: boolean;
}

export function TokenUsage({ root, shown, token, collapsible }: UsageProps) {
  const [open, setOpen] = useState(!collapsible);
  const base = location.origin;
  const display = shown ?? (token ? MASK : PLACEHOLDER);
  // 复制时: 有明文用明文, 能取就去取, 都没有 (旧令牌) 用占位符
  const fill = (f: (t: string) => string) => (): string | Promise<string> => (shown ? f(shown) : token ? token().then(f) : f(PLACEHOLDER));
  const header = (t: string) => `Authorization: Bearer ${t}`;
  const curl = (t: string) => `curl -H "Authorization: Bearer ${t}" \\\n  "${base}/api/v1/fs/list?path=/"`;
  const hakoJson = (t: string) => JSON.stringify({ base, token: t, root: '/' });
  const hako = (t: string) => `mkdir -p ~/.config/hako\n(umask 077; cat > ~/.config/hako/cfdrive.json <<'EOF'\n${hakoJson(t)}\nEOF\n)\nchmod 600 ~/.config/hako/cfdrive.json`;

  return (
    <section className="grid gap-3">
      {collapsible ? (
        <button type="button" className="flex items-center gap-1.5 text-left text-sm font-semibold" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <Icon name="terminal" className="size-4 text-muted-foreground" />怎么用
          <Icon name="chevron" className={cn('size-3.5 text-muted-foreground transition-transform motion-reduce:transition-none', open && 'rotate-90')} />
        </button>
      ) : (
        <h3 className="flex items-center gap-1.5 text-sm font-semibold"><Icon name="terminal" className="size-4 text-muted-foreground" />怎么用</h3>
      )}
      {open && (
        <div className="grid gap-3">
          <Block label="接口地址" shown={base} copy={() => base} />
          <Block label="请求头" hint="每个请求都带上它; WebDAV 用 Basic 认证, 用户名随意, 密码填令牌。" shown={header(display)} copy={fill(header)} />
          <Block
            label="试一下: 列出根目录"
            hint={`路径都相对令牌的根目录${root === '/' ? '' : ` ${root}`}, 所以 path=/ 就是它本身。`}
            shown={curl(display)}
            copy={fill(curl)}
          />
          <Block label="Hako 配置 (~/.config/hako/cfdrive.json, 权限 600)" shown={hako(display)} copy={fill(hako)} />
          <a href="#/docs" className="inline-flex w-fit items-center gap-1 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
            <Icon name="docs" className="size-3.5" />完整接口文档
          </a>
        </div>
      )}
    </section>
  );
}
