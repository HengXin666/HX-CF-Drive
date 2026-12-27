import { describe, expect, it } from "vitest";
import { buildInfo } from "../src/lib/build";

const assets = (body: unknown, status = 200) => {
  let calls = 0;
  const f = { fetch: async () => { calls++; return new Response(typeof body === "string" ? body : JSON.stringify(body), { status }); } } as unknown as Fetcher;
  return { env: { ASSETS: f }, calls: () => calls };
};

describe("GET /api/v1/version 读构建写入的 /version.json (#45)", () => {
  it("读出版本并按绑定缓存", async () => {
    const a = assets({ version: "0.9.0", commit: "abc", date: "2026-12-27", builtAt: "t", repo: "https://github.com/x/y", secret: "不该带出去" });
    expect(await buildInfo(a.env)).toEqual({ version: "0.9.0", commit: "abc", date: "2026-12-27", builtAt: "t", repo: "https://github.com/x/y" });
    await buildInfo(a.env);
    expect(a.calls()).toBe(1);
  });
  it("没构建网页 (404) 或内容不对时返回 0.0.0, 且不缓存失败", async () => {
    const a = assets("not found", 404);
    expect((await buildInfo(a.env)).version).toBe("0.0.0");
    await buildInfo(a.env);
    expect(a.calls()).toBe(2);
    expect((await buildInfo(assets({ nope: 1 }).env)).version).toBe("0.0.0");
  });
});
