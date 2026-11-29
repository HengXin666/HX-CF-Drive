// D1 的替身 (node:sqlite)。花在 sqlite 里的 CPU 记进 meter.dbUs, 测量时扣掉 (线上 D1 不在 Worker 里)
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
export const meter = { dbUs: 0 };
const cpu = () => { const u = process.cpuUsage(); return u.user + u.system; };
export function makeD1(migDir) {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync(migDir).sort()) db.exec(readFileSync(`${migDir}/${f}`, 'utf8'));
  const conv = (v) => (typeof v === 'boolean' ? (v ? 1 : 0) : v === undefined ? null : v);
  function stmt(sql, args = []) {
    const s = {
      bind: (...a) => stmt(sql, a.map(conv)),
      _exec(mode) {
        const t = cpu();
        try {
          const p = db.prepare(sql);
          if (mode === 'all') { const rows = p.all(...args); return { results: rows, success: true, meta: {} }; }
          if (mode === 'first') return p.get(...args) ?? null;
          if (/^\s*(select|with)/i.test(sql) && !/insert|update|delete/i.test(sql)) { const rows = p.all(...args); return { results: rows, success: true, meta: {} }; }
          const r = p.run(...args); return { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
        } finally { meter.dbUs += cpu() - t; }
      },
      all: async () => s._exec('all'),
      first: async (col) => { const r = s._exec('first'); return col && r ? r[col] : r; },
      run: async () => s._exec('run'),
      raw: async () => s._exec('all').results.map((r) => Object.values(r)),
    };
    return s;
  }
  return {
    raw: db,
    prepare: (sql) => stmt(sql),
    batch: async (list) => { const t = cpu(); db.exec('BEGIN'); try { const out = list.map((s) => s._exec('run')); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; } finally { /* nested times counted inside */ } },
    exec: async (sql) => { db.exec(sql); return {}; },
  };
}
