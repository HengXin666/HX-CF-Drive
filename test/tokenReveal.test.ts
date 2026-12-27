import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { openApiToken, sealApiToken } from "../src/lib/tokenSeal";
import { HttpError } from "../src/lib/util";
import { api } from "../src/routes/api";

// 和 src/index.ts 一样把 HttpError 转成状态码
const app = new Hono();
app.onError((e, c) => (e instanceof HttpError ? c.json({ error: e.message }, e.status as 400) : c.json({ error: String(e) }, 500)));
app.route("/", api);

type Tok = { id: string; name: string; scopes: string; root_id: string; expires_at: null; created_at: number; token_enc: string | null; reveal_count: number; revealed_at: number | null };

/** 只认令牌相关几条 SQL 的假 D1 */
function fakeDb(rows: Tok[]) {
  const stmt = (sql: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => stmt(sql, a),
    first: async () => (sql.startsWith("SELECT name, token_enc FROM tokens") ? rows.find((r) => r.id === args[0]) ?? null : null),
    all: async () => ({ results: sql.includes("FROM tokens ORDER BY") ? rows.map(({ token_enc, ...r }) => ({ ...r, sealed: token_enc ? 1 : 0 })) : [] }),
    run: async () => {
      if (sql.startsWith("UPDATE tokens SET reveal_count")) {
        const r = rows.find((x) => x.id === args[1])!;
        r.reveal_count++;
        r.revealed_at = args[0] as number;
      }
      return { meta: {} };
    },
  });
  return { prepare: (sql: string) => stmt(sql) };
}

const row = (id: string, token_enc: string | null): Tok => ({ id, name: id, scopes: "read", root_id: "root", expires_at: null, created_at: 1, token_enc, reveal_count: 0, revealed_at: null });
const call = (env: object, method: string, path: string) => app.request(path, { method, headers: { Authorization: "Bearer adm" } }, { ADMIN_TOKEN: "adm", ...env });

describe("令牌加密存放 (#46)", () => {
  const env = { TOKEN_ENC_KEY: "k1" };
  it("加密后不含明文, 解回原样, 每次 iv 不同; 没配密钥不存", async () => {
    const a = await sealApiToken(env, "t1", "hxd_secret");
    const b = await sealApiToken(env, "t1", "hxd_secret");
    expect(a).toMatch(/^enc1:/);
    expect(a).not.toContain("secret");
    expect(a).not.toBe(b);
    expect(await openApiToken(env, "t1", a!)).toBe("hxd_secret");
    expect(await sealApiToken({}, "t1", "hxd_secret")).toBeNull();
  });
  it("密文绑在令牌 id 上; 换了密钥或没密钥都解不开", async () => {
    const a = (await sealApiToken(env, "t1", "hxd_secret"))!;
    expect(await openApiToken(env, "t2", a)).toBeNull();
    expect(await openApiToken({ TOKEN_ENC_KEY: "k2" }, "t1", a)).toBeNull();
    expect(await openApiToken({}, "t1", a)).toBeNull();
  });
});

describe("POST /admin/tokens/:id/reveal (#46)", () => {
  it("admin 能再次查看, 记审计, 不缓存; 列表标出能否查看", async () => {
    const rows = [row("new", await sealApiToken({ TOKEN_ENC_KEY: "k1" }, "new", "hxd_new")), row("old", null)];
    const env = { TOKEN_ENC_KEY: "k1", DB: fakeDb(rows) };
    const res = await call(env, "POST", "/admin/tokens/new/reveal");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "new", token: "hxd_new" });
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(rows[0].reveal_count).toBe(1);
    expect(rows[0].revealed_at).toBeGreaterThan(0);
    const list = await (await call(env, "GET", "/admin/tokens")).json() as { items: { id: string; reveal: string }[]; revealEnabled: boolean };
    expect(list.revealEnabled).toBe(true);
    expect(list.items.map((t) => [t.id, t.reveal])).toEqual([["new", "ok"], ["old", "legacy"]]);
    expect(JSON.stringify(list)).not.toContain("enc1:");
  });
  it("旧令牌 410, 没配密钥 503 (列表标 off), 换了密钥 409, 不存在 404, 不是 admin 401", async () => {
    const sealed = await sealApiToken({ TOKEN_ENC_KEY: "k1" }, "new", "hxd_new");
    const rows = [row("new", sealed), row("old", null)];
    expect((await call({ TOKEN_ENC_KEY: "k1", DB: fakeDb(rows) }, "POST", "/admin/tokens/old/reveal")).status).toBe(410);
    expect((await call({ DB: fakeDb(rows) }, "POST", "/admin/tokens/new/reveal")).status).toBe(503);
    const off = await (await call({ DB: fakeDb(rows) }, "GET", "/admin/tokens")).json() as { items: { reveal: string }[]; revealEnabled: boolean };
    expect(off.revealEnabled).toBe(false);
    expect(off.items[0].reveal).toBe("off");
    expect((await call({ TOKEN_ENC_KEY: "k2", DB: fakeDb(rows) }, "POST", "/admin/tokens/new/reveal")).status).toBe(409);
    expect((await call({ TOKEN_ENC_KEY: "k1", DB: fakeDb(rows) }, "POST", "/admin/tokens/nope/reveal")).status).toBe(404);
    const anon = await app.request("/admin/tokens/new/reveal", { method: "POST" }, { ADMIN_TOKEN: "adm", TOKEN_ENC_KEY: "k1", DB: fakeDb(rows) });
    expect(anon.status).toBe(401);
    expect(rows[0].reveal_count).toBe(0);
  });
  it("每分钟最多 10 次", async () => {
    const rows = [row("new", await sealApiToken({ TOKEN_ENC_KEY: "k1" }, "new", "hxd_new"))];
    const env = { TOKEN_ENC_KEY: "k1", DB: fakeDb(rows) };
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await call(env, "POST", "/admin/tokens/new/reveal")).status;
    expect(last).toBe(429);
  });
});
