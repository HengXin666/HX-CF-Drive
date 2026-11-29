import { describe, expect, it } from "vitest";
import { decodeBots, openToken, sealToken } from "../src/drivers/tg";

describe("Bot token 加密存放 (review #25)", () => {
  const env = { SIGNING_KEY: "k1" } as never;
  it("加密后不含明文, 解回原样; 每次 iv 不同", async () => {
    const a = await sealToken(env, "123:ABC");
    const b = await sealToken(env, "123:ABC");
    expect(a.startsWith("enc1:")).toBe(true);
    expect(a).not.toContain("ABC");
    expect(a).not.toBe(b);
    expect(await openToken(env, a, "123")).toBe("123:ABC");
    expect(await sealToken(env, a)).toBe(a);
  });
  it("旧明文原样可用; SIGNING_KEY 换了退回 BOT_TOKENS, 都没有就当失效", async () => {
    expect(await openToken(env, "123:ABC", "123")).toBe("123:ABC");
    const sealed = await sealToken(env, "123:ABC");
    expect(await openToken({ SIGNING_KEY: "k2", BOT_TOKENS: "9:x, 123:NEW" } as never, sealed, "123")).toBe("123:NEW");
    const [b] = await decodeBots({ SIGNING_KEY: "k2" } as never, [{ id: "123", token: sealed, username: null, status: "active" }]);
    expect(b.status).toBe("dead");
    expect(b.token).toBe("");
  });
});
