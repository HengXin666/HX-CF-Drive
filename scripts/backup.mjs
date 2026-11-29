// D1 元数据备份上传 (#25 review P1): 把 wrangler d1 export 的 .sql.gz.enc (已加密) 作为普通文件存进网盘 /.hx-backup, 只留最近 KEEP 份。
// 由 .github/workflows/backup.yml 调用; 本地: BASE=... ADMIN=... FILE=d1.sql.gz node scripts/backup.mjs
// 文件进了 TG 频道且被 D1 引用, 不会被孤儿清扫删掉; D1 整个丢了时, 用 Actions 产物或 BACKUP_CHAT_ID 那份恢复 (见 docs/DEPLOY.md)。
// 用 curl 发请求 (CF Bot Fight Mode 会拦 Node fetch 的 TLS 指纹)。
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';

const { BASE, ADMIN, FILE } = process.env;
const DIR = process.env.DIR ?? '/.hx-backup';
const KEEP = Number(process.env.KEEP ?? 30);
if (!BASE || !ADMIN || !FILE) { console.error('需要 BASE ADMIN FILE'); process.exit(2); }
const TMP = mkdtempSync(join(tmpdir(), 'hxbak-'));
process.on('exit', () => rmSync(TMP, { recursive: true, force: true }));
let seq = 0;

function curl(method, url, { json, bodyFile, headers = [] } = {}) {
  const out = join(TMP, `o${++seq}`);
  const args = ['-sS', '--noproxy', '*', '--retry', '3', '-A', 'hx-cf-drive-ci/1', '-H', `Authorization: Bearer ${ADMIN}`, '-X', method, '-o', out, '-w', '%{http_code}'];
  for (const h of headers) args.push('-H', h);
  if (json !== undefined) { const f = join(TMP, `j${seq}`); writeFileSync(f, JSON.stringify(json)); args.push('-H', 'Content-Type: application/json', '--data-binary', `@${f}`); }
  if (bodyFile) args.push('-H', 'Content-Type: application/octet-stream', '--data-binary', `@${bodyFile}`);
  args.push(BASE + '/api/v1' + url);
  return new Promise((ok, no) => execFile('curl', args, (e, so) => {
    if (e) return no(e);
    const text = readFileSync(out, 'utf8');
    let body; try { body = JSON.parse(text); } catch { body = text; }
    const status = Number(so);
    if (status >= 400) return no(new Error(`${method} ${url} ${status} ${text.slice(0, 200)}`));
    ok(body);
  }));
}

const buf = readFileSync(FILE);
const name = basename(FILE);
const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
const init = await curl('POST', '/uploads', { json: { path: DIR, name, size: buf.length, sha256, overwrite: true } });
let node = init.node;
if (!init.done) {
  const receipts = [];
  for (let i = 0; i < init.chunkCount; i++) {
    const f = join(TMP, `c${i}`);
    writeFileSync(f, buf.subarray(i * init.chunkSize, Math.min(buf.length, (i + 1) * init.chunkSize)));
    for (let k = 0; ; k++) {
      try { receipts.push((await curl('PUT', `/uploads/chunk?i=${i}&ticket=${encodeURIComponent(init.ticket)}`, { bodyFile: f })).receipt); break; } catch (e) {
        if (k >= 5) throw e;
        await new Promise((r) => setTimeout(r, 5000 * (k + 1)));
      }
    }
  }
  node = (await curl('POST', '/uploads/commit', { json: { ticket: init.ticket, receipts } })).node;
}

// 只留最近 KEEP 份 (文件名带时间, 按名字排序即按时间), 多的移进回收站 (7 天后由维护任务彻底删除)
const list = await curl('GET', `/fs/list?path=${encodeURIComponent(DIR)}`);
const files = list.children.filter((c) => c.kind === 'file' && /^d1-.*\.sql\.gz(\.enc)?$/.test(c.name)).sort((a, b) => a.name.localeCompare(b.name));
const old = files.slice(0, Math.max(0, files.length - KEEP));
for (const f of old) await curl('POST', '/fs/delete', { json: { id: f.id } });
console.log(JSON.stringify({ uploaded: { id: node.id, name, size: buf.length, sha256 }, kept: files.length - old.length, removed: old.map((f) => f.name) }));
