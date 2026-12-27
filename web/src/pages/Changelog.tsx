// 更新记录 (#45): 按版本倒序, 每个版本分 新功能 / 改进 / 修复; 当前版本和这个浏览器没看过的版本有标记。
// 数据是同一次构建发布的 /changelog.json, 由 scripts/changelog.mjs 从提交历史生成。#/changelog/<版本> 直接定位到那一版
import { useEffect, useState } from 'react';
import { Icon } from '../components/Icon';
import { Meta, Page } from '../components/Shell';
import type { IconName } from '../icons';
import { BUILD, type Changelog as Log, type Kind, loadChangelog, markSeen, newer, type Release, seenVersion } from '../lib/version';
import { Alert, AlertDescription, AlertTitle, Badge, Button, Card, cn, Skeleton } from '../ui';

const SECTIONS: { kind: Kind; label: string; icon: IconName }[] = [
  { kind: 'feat', label: '新功能', icon: 'sparkles' },
  { kind: 'improve', label: '改进', icon: 'zap' },
  { kind: 'fix', label: '修复', icon: 'wrench' },
];

const day = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const stamp = (iso: string) => (iso ? `${day(iso)} ${new Date(iso).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })}` : '');

function ReleaseCard({ r, repo, isNew, focused }: { r: Release; repo?: string; isNew: boolean; focused: boolean }) {
  const current = r.version === BUILD.version;
  return (
    <Card id={`v${r.version}`} className={cn('scroll-mt-4 gap-3 p-4 md:grid md:grid-cols-[10rem_1fr] md:gap-6 md:p-5', focused && 'ring-2 ring-brand')}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 md:flex-col md:items-start">
        <h2 className="font-mono text-sm font-semibold">v{r.version}</h2>
        <span className="flex items-center gap-2 text-xs tabular-nums text-muted-foreground max-md:ml-auto max-md:order-last">
          {day(r.date)}
          {repo && (
            <a className="font-mono hover:text-foreground" href={`${repo}/commit/${r.commit}`} target="_blank" rel="noreferrer">{r.commit.slice(0, 7)}</a>
          )}
        </span>
        {(current || isNew) && (
          <span className="flex gap-1.5">
            {current && <Badge variant="secondary">当前版本</Badge>}
            {isNew && <Badge variant="outline" dot="info">新</Badge>}
          </span>
        )}
      </div>
      <div className="grid content-start gap-3">
      {r.items.length === 0 && <p className="text-sm text-muted-foreground">内部维护, 没有可见的变化。</p>}
      {SECTIONS.map(({ kind, label, icon }) => {
        const items = r.items.filter((i) => i.kind === kind);
        if (!items.length) return null;
        return (
          <section key={kind} className="grid gap-1.5">
            <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground"><Icon name={icon} className="size-3.5" />{label}</h3>
            <ul className="grid gap-1.5">
              {items.map((i) => (
                <li key={i.sha} className="flex gap-2.5 text-sm leading-relaxed">
                  <span className="mt-[0.6rem] size-1 shrink-0 rounded-full bg-muted-foreground/50" />
                  <span className="min-w-0">
                    {i.area && <Badge variant="outline" className="mr-1.5 font-normal">{i.area}</Badge>}
                    {i.text}
                    {repo && i.refs.map((n) => (
                      <a key={n} className="ml-1.5 font-mono text-xs text-muted-foreground hover:text-foreground" href={`${repo}/issues/${n}`} target="_blank" rel="noreferrer">#{n}</a>
                    ))}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      </div>
    </Card>
  );
}

/** focus: 路由里带的版本号; onSeen: 打开即算看过, 让侧栏的点消失 */
export function Changelog({ focus, onSeen }: { focus?: string; onSeen: () => void }) {
  const [prev] = useState(seenVersion);
  const [log, setLog] = useState<Log | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    setError(null);
    loadChangelog().then(setLog, (e: Error) => setError(e.message));
  };
  useEffect(load, []);
  useEffect(() => { markSeen(); onSeen(); }, [onSeen]);
  useEffect(() => {
    if (log && focus) document.getElementById(`v${focus}`)?.scrollIntoView({ block: 'start' });
  }, [log, focus]);

  const repo = log?.current.repo ?? BUILD.repo;
  // 第一次打开时只把当前版本标成新的, 不把整段历史都标上
  const isNew = (v: string) => (prev ? newer(v, prev) : v === BUILD.version);

  return (
    <Page
      eyebrow={<span>管理 / <span className="text-foreground">changelog</span></span>}
      icon="history"
      title="更新记录"
      meta={(
        <>
          <Meta icon="tag">v{BUILD.version}</Meta>
          {BUILD.commit && (
            <Meta icon="commit">
              {repo ? <a className="font-mono hover:text-foreground" href={`${repo}/commit/${BUILD.commit}`} target="_blank" rel="noreferrer">{BUILD.commit.slice(0, 7)}</a> : <span className="font-mono">{BUILD.commit.slice(0, 7)}</span>}
            </Meta>
          )}
          {BUILD.builtAt && <Meta icon="clock"><span className="hidden sm:inline">构建于 </span>{stamp(BUILD.builtAt)}</Meta>}
        </>
      )}
    >
      <p className="-mt-2 text-xs text-muted-foreground">每次合入 main 都会自动部署, 这里的记录随之更新。</p>
      {error && (
        <Alert variant="destructive">
          <Icon name="warn" />
          <AlertTitle>{error}</AlertTitle>
          <AlertDescription><Button size="xs" variant="outline" onClick={load}><Icon name="refresh" />重试</Button></AlertDescription>
        </Alert>
      )}
      {!log && !error && [0, 1, 2].map((k) => <Skeleton key={k} className="h-28 w-full rounded-xl" />)}
      {log?.releases.map((r) => <ReleaseCard key={r.version} r={r} repo={repo} isNew={isNew(r.version)} focused={r.version === focus} />)}
    </Page>
  );
}
