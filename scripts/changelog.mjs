// 版本号与更新记录: 都从 main 的 first-parent 提交历史推出, 不手改 (#45)。
// 每次合入 main 就是一次发布 (deploy.yml 自动部署), squash 后的 PR 标题就是更新记录里的一行。
//
// 版本规则 (SemVer, 0.x 阶段):
//   feat → minor +1;  fix / perf → patch +1;  feat! 或正文有 BREAKING CHANGE → 0.x 时 minor +1, 1.x 起 major +1
//   docs / ci / test / chore / build / refactor / style 不升版本, 也不进更新记录
//   提交正文写一行 `Release-As: 1.0.0` 可直接定版本 (沿用 release-please 的写法)
// changelog/notes.json 只放人工改写: releases 是历史锚点 (治理之前的提交按批次定版本), items 改写或隐藏某条 (null = 隐藏)。
// 最后一个锚点之前只认锚点, 之后按上面的规则自动升。
//
// 用法: node scripts/changelog.mjs --out <目录>   写 version.json 与 changelog.json
//       node scripts/changelog.mjs --md           打印 Markdown
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const CONVENTIONAL = /^(?<type>[A-Za-z]+)(?:\((?<scope>[^()\s][^()]*)\))?(?<breaking>!)?: (?<subject>\S.*)$/;
const LEGACY_VERSION = /^v\d+(?:\.\d+)*:\s*/;
const TRAILING_REF = /\s*\((?:review\s+)?#(\d+)\)\s*$/;
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

/** 面向用户的三类; 其余类型不进更新记录 */
const KIND = { feat: 'feat', perf: 'improve', fix: 'fix' };

/** scope → 界面上的模块标签; 没列的 scope 不显示标签 */
const AREA = {
  web: '网页', admin: '后台', upload: '上传', serve: '下载', fetch: '远程上传', share: '分享', api: '接口', auth: '令牌', scope: '令牌',
  security: '安全', tg: 'Telegram', mcp: 'MCP', dav: 'WebDAV', tree: '目录', sweep: '维护', warmup: '性能',
};

/** git log 原始输出 → 提交列表 (最旧在前) */
export function parseLog(raw) {
  return raw.split('\x1e').map((r) => r.replace(/^\n/, '')).filter(Boolean).map((r) => {
    const [sha, date, subject, body = ''] = r.split('\x1f');
    return { sha, date, subject, body };
  });
}

/** 提交标题 → { type, scope, breaking, text, refs } */
export function parseSubject(subject, body = '') {
  let text = subject.trim();
  const refs = [];
  for (let m; (m = TRAILING_REF.exec(text));) {
    refs.unshift(Number(m[1]));
    text = text.slice(0, m.index);
  }
  const m = CONVENTIONAL.exec(text);
  if (!m?.groups) return { type: null, scope: null, breaking: false, text: text.replace(LEGACY_VERSION, ''), refs };
  const g = m.groups;
  return {
    type: g.type.toLowerCase(),
    scope: g.scope ?? null,
    breaking: !!g.breaking || /^BREAKING[ -]CHANGE:/m.test(body),
    text: g.subject.replace(LEGACY_VERSION, ''),
    refs,
  };
}

function parseVersion(v, where) {
  const m = SEMVER.exec(v ?? '');
  if (!m) throw new Error(`${where}: 版本号必须是 x.y.z, 收到 ${JSON.stringify(v)}`);
  return m.slice(1).map(Number);
}

const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** 按提交类型升版本; 不升返回 null */
export function bump(version, { type, breaking }) {
  const [x, y, z] = version;
  if (breaking && ['feat', 'fix', 'perf'].includes(type ?? '')) return x > 0 ? [x + 1, 0, 0] : [0, y + 1, 0];
  if (type === 'feat') return [x, y + 1, 0];
  if (type === 'fix' || type === 'perf') return [x, y, z + 1];
  return null;
}

const releaseAs = (body) => /^Release-As:\s*(\S+)\s*$/im.exec(body)?.[1] ?? null;

/** notes 的键是提交 sha 前缀 (至少 7 位); 一个键必须正好匹配一个提交 */
function lookup(table, commits, what) {
  const out = new Map();
  for (const [key, val] of Object.entries(table ?? {})) {
    if (key.startsWith('$')) continue;
    const hit = commits.filter((c) => c.sha.startsWith(key));
    if (key.length < 7 || hit.length !== 1) throw new Error(`changelog/notes.json ${what}.${key}: 匹配到 ${hit.length} 个提交 (键至少 7 位且要唯一)`);
    out.set(hit[0].sha, val);
  }
  return out;
}

function toItem(c, p, note) {
  if (note === null) return null;
  const o = typeof note === 'string' ? { text: note } : note ?? {};
  const kind = o.kind ?? (p.type === null ? 'improve' : KIND[p.type]) ?? (o.text ? 'improve' : null);
  if (!kind) return null;
  const area = o.area ?? (p.scope ? AREA[p.scope] : undefined);
  return { kind, text: o.text ?? p.text, ...(area ? { area } : {}), refs: p.refs, sha: c.sha.slice(0, 7) };
}

/**
 * 提交 (最旧在前) + 人工改写 → 发布列表 (最新在前) 与当前版本。
 * 不升版本的提交里面向用户的条目攒到下一次发布; 当前版本是最后一次发布的版本, commit 是最新提交。
 */
export function buildChangelog(commits, notes = {}, meta = {}) {
  const anchors = lookup(notes.releases, commits, 'releases');
  const rewrites = lookup(notes.items, commits, 'items');
  const lastAnchor = commits.reduce((at, c, i) => (anchors.has(c.sha) ? i : at), -1);
  let version = [0, 0, 0];
  let pending = [];
  const releases = [];
  commits.forEach((c, i) => {
    const p = parseSubject(c.subject, c.body);
    const item = toItem(c, p, rewrites.get(c.sha));
    if (item) pending.push(item);
    const fixed = releaseAs(c.body) ?? anchors.get(c.sha);
    const next = fixed ? parseVersion(fixed, c.sha.slice(0, 7)) : i > lastAnchor ? bump(version, p) : null;
    if (!next) return;
    if (releases.length && cmp(next, version) <= 0) throw new Error(`${c.sha.slice(0, 7)}: 版本 ${next.join('.')} 不大于上一个 ${version.join('.')}`);
    version = next;
    releases.push({ version: version.join('.'), date: c.date, commit: c.sha, items: pending });
    pending = [];
  });
  const head = commits.at(-1);
  const current = {
    version: releases.length ? version.join('.') : '0.0.0',
    commit: head?.sha ?? '',
    date: head?.date ?? '',
    builtAt: meta.builtAt ?? new Date().toISOString(),
    ...(meta.repo ? { repo: meta.repo } : {}),
  };
  return { current, releases: releases.reverse() };
}

const LABEL = { feat: '新功能', improve: '改进', fix: '修复' };

export function toMarkdown({ current, releases }) {
  const ref = (n) => (current.repo ? `[#${n}](${current.repo}/issues/${n})` : `#${n}`);
  const lines = ['# 更新记录', '', '由 `node scripts/changelog.mjs --md` 从提交历史生成。', ''];
  for (const r of releases) {
    lines.push(`## v${r.version} · ${r.date.slice(0, 10)}`, '');
    for (const k of ['feat', 'improve', 'fix']) {
      const items = r.items.filter((x) => x.kind === k);
      if (!items.length) continue;
      lines.push(`### ${LABEL[k]}`, '');
      for (const x of items) lines.push(`- ${x.area ? `**${x.area}** ` : ''}${x.text}${x.refs.length ? ` (${x.refs.map(ref).join(', ')})` : ''}`);
      lines.push('');
    }
  }
  return lines.join('\n');
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 });
}

function repoUrl(cwd) {
  if (process.env.GITHUB_REPOSITORY) return `${process.env.GITHUB_SERVER_URL ?? 'https://github.com'}/${process.env.GITHUB_REPOSITORY}`;
  try {
    const u = git(cwd, 'remote', 'get-url', 'origin').trim();
    const m = /github\.com[:/](.+?)(?:\.git)?$/.exec(u);
    return m ? `https://github.com/${m[1]}` : undefined;
  } catch {
    return undefined;
  }
}

/** 读仓库历史生成; 不在 git 仓库里 (源码包) 时版本是 0.0.0, 浅克隆在 CI 里直接失败 (否则版本会算错) */
export function generate(cwd = fileURLToPath(new URL('..', import.meta.url))) {
  let raw = '';
  let shallow = false;
  try {
    shallow = git(cwd, 'rev-parse', '--is-shallow-repository').trim() === 'true';
    raw = git(cwd, 'log', '--first-parent', '--reverse', '--format=%H%x1f%cI%x1f%s%x1f%b%x1e', 'HEAD');
  } catch (e) {
    if (process.env.CI) throw e;
    console.warn('changelog: 不是 git 仓库, 版本记为 0.0.0');
  }
  if (shallow) {
    const msg = '浅克隆拿不到完整历史, 版本号会算错: actions/checkout 要设 fetch-depth: 0';
    if (process.env.CI) throw new Error(msg);
    console.warn(`changelog: ${msg}`);
  }
  const notes = JSON.parse(readFileSync(new URL('../changelog/notes.json', import.meta.url), 'utf8'));
  return buildChangelog(parseLog(raw), notes, { repo: repoUrl(cwd) });
}

export function writeOut(dir, log = generate()) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/version.json`, JSON.stringify(log.current));
  writeFileSync(`${dir}/changelog.json`, JSON.stringify(log));
  return log;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const log = generate();
  if (args.includes('--md')) process.stdout.write(toMarkdown(log));
  else if (args.includes('--out')) writeOut(args[args.indexOf('--out') + 1], log);
  else console.log(`v${log.current.version} ${log.current.commit.slice(0, 7)} (${log.releases.length} 个版本)`);
}
