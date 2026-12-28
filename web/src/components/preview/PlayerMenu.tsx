// 「外部播放器」下拉: 打开菜单时签一条 24 小时直链, 各播放器用自己的 scheme 打开, 也可以复制链接
import { useState } from 'react';
import { fs, type Node } from '../../lib/api';
import { copyText } from '../../lib/clipboard';
import { PLAYER_LINK_TTL, PLAYERS, playerHref } from '../../lib/players';
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, toast } from '../../ui';
import { Icon } from '../Icon';

const links = new Map<string, { url: string; until: number }>();
/** 按 (节点, 版本) 缓存到过期前 1 小时 */
async function longLink(n: Node): Promise<string> {
  const k = `${n.id}:${n.version ?? n.updatedAt}`;
  const hit = links.get(k);
  if (hit && hit.until > Date.now()) return hit.url;
  const { url } = await fs.link(n.id, PLAYER_LINK_TTL);
  links.set(k, { url, until: Date.now() + (PLAYER_LINK_TTL - 3600) * 1000 });
  return url;
}

export function PlayerMenu({ node, label = '外部播放器' }: { node: Node; label?: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const onOpen = (o: boolean) => {
    if (o && !url) longLink(node).then(setUrl, (e: Error) => toast.error(e.message));
  };
  return (
    <DropdownMenu onOpenChange={onOpen}>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="outline" aria-label={label}><Icon name="play" /><span className="hidden sm:inline">{label}</span></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-52">
        {PLAYERS.map((p) => (
          <DropdownMenuItem key={p.id} asChild disabled={!url}>
            <a href={url ? playerHref(p, url) : undefined}>
              <span className="flex-1">{p.name}</span>
              <span className="text-xs text-muted-foreground">{p.hint}</span>
            </a>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={!url} onSelect={() => url && void copyText(url).then((ok) => (ok ? toast.success('已复制 24 小时直链') : toast.error('复制失败')))}>
          <Icon name="copy" /> 复制链接
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
