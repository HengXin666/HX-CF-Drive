/**
 * 元数据导出 / 导入 (#22 P2-14)。D1 是唯一不可再生的数据 (TG 里只有分片, 没有目录树), 这里让后台不用 wrangler 也能备份恢复。
 *
 * 有界设计 (免费计划每次调用 50 条查询、CPU 10 ms):
 * - 导出按表分页: GET /admin/export?table=&after=&limit= 每页最多 EXPORT_PAGE 行, 按主键游标翻页 (不用 OFFSET, 读行 = 返回行数)。
 *   前端把所有表的所有页拼成一个 JSON 文件下载。
 * - 导入按批: POST /admin/import { table, rows } 每批最多 IMPORT_BATCH 行, 一条 INSERT OR REPLACE ... SELECT FROM json_each(?) 写完 (1 次查询)。
 *   列名只认白名单, 不拼接用户给的列名。
 * 备份里包含 Bot Token 和令牌哈希, 只有 admin scope 能导出 / 导入。
 */
import type { Env } from '../env';
import { HttpError } from '../lib/util';

/** 表 → 主键列 (游标) 和全部列 (白名单)。顺序就是导入顺序 */
export const TABLES: Record<string, { key: string[]; cols: string[] }> = {
  nodes: { key: ['id'], cols: ['id', 'parent_id', 'name', 'kind', 'size', 'mime', 'blob_id', 'created_at', 'updated_at', 'deleted_at', 'expires_at', 'thumb_blob', 'preview_blob', 'mtime'] },
  blobs: { key: ['id'], cols: ['id', 'size', 'sha256', 'chunk_size', 'manifest', 'ref_count', 'created_at', 'owner', 'sha1'] },
  blob_parts: { key: ['blob_id', 'idx'], cols: ['blob_id', 'idx', 'refs'] },
  shares: { key: ['id'], cols: ['id', 'node_id', 'password_hash', 'expires_at', 'created_at', 'token_id', 'fails', 'locked_until', 'disabled', 'remark', 'max_downloads', 'downloads'] },
  tokens: { key: ['id'], cols: ['id', 'name', 'token_hash', 'scopes', 'root_id', 'expires_at', 'created_at', 'token_enc', 'reveal_count', 'revealed_at'] },
  channels: { key: ['id'], cols: ['id', 'title', 'status', 'created_at', 'sweep'] },
  bots: { key: ['id'], cols: ['id', 'token', 'username', 'status', 'last_error', 'created_at'] },
  stars: { key: ['owner', 'node_id'], cols: ['owner', 'node_id', 'created_at'] },
  counters: { key: ['name'], cols: ['name', 'n'] },
};
export const EXPORT_PAGE = 2000;
export const IMPORT_BATCH = 1000;

function table(name: string) {
  const t = TABLES[name];
  if (!t) throw new HttpError(400, `unknown table (one of ${Object.keys(TABLES).join(', ')})`);
  return t;
}

/** 一页: rows + next (下一页游标, JSON 数组; null 表示到底了) */
export async function exportPage(env: Env, name: string, after: unknown[] | null, limit: number) {
  const t = table(name);
  const n = Math.min(Math.max(1, limit || EXPORT_PAGE), EXPORT_PAGE);
  const keys = t.key.join(', ');
  const where = after ? `WHERE (${keys}) > (${t.key.map(() => '?').join(', ')})` : '';
  if (after && after.length !== t.key.length) throw new HttpError(400, 'bad cursor');
  const rows = (await env.DB.prepare(`SELECT ${t.cols.join(', ')} FROM ${name} ${where} ORDER BY ${keys} LIMIT ?`)
    .bind(...(after ?? []), n + 1).all<Record<string, unknown>>()).results;
  const more = rows.length > n;
  if (more) rows.pop();
  return { table: name, rows, next: more ? t.key.map((k) => rows[rows.length - 1][k]) : null };
}

/** 一批导入 (覆盖同主键的行)。返回写入行数 */
export async function importRows(env: Env, name: string, rows: unknown): Promise<number> {
  const t = table(name);
  if (!Array.isArray(rows)) throw new HttpError(400, 'rows must be an array');
  if (rows.length > IMPORT_BATCH) throw new HttpError(413, `at most ${IMPORT_BATCH} rows per request`);
  if (!rows.length) return 0;
  for (const r of rows) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw new HttpError(400, 'each row must be an object');
    for (const k of t.key) if ((r as Record<string, unknown>)[k] === undefined || (r as Record<string, unknown>)[k] === null) throw new HttpError(400, `row missing key ${k}`);
  }
  // 只导入备份里出现过的列 (旧版本备份缺的新列用表默认值)
  const present = t.cols.filter((c) => rows.some((r) => c in (r as object)));
  const sel = present.map((c) => `json_extract(value, '$.${c}')`).join(', ');
  const r = await env.DB.prepare(`INSERT OR REPLACE INTO ${name} (${present.join(', ')}) SELECT ${sel} FROM json_each(?)`).bind(JSON.stringify(rows)).run();
  return r.meta.changes ?? rows.length;
}
