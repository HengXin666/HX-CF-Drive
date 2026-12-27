import { describe, expect, it } from "vitest";
import { buildChangelog, type Commit, generate, parseLog } from "../scripts/changelog.mjs";

let n = 0;
const c = (subject: string, body = ""): Commit => ({ sha: (++n).toString(16).padStart(7, "0") + "f".repeat(33), date: `2026-12-${String(n).padStart(2, "0")}T10:00:00+08:00`, subject, body });
const versions = (commits: Commit[], nt = {}) => buildChangelog(commits, nt, { builtAt: "x" }).releases.map((r) => r.version);

describe("版本号与更新记录 (#45)", () => {
  it("feat 升 minor, fix / perf 升 patch, 其他类型不升也不进记录", () => {
    const log = buildChangelog([c("feat: 初版"), c("fix(web): 修好按钮 (#3)"), c("docs: 文档"), c("perf(upload): 更快"), c("feat(admin): 新页面 (#4) (#5)")], {}, { builtAt: "x" });
    expect(log.releases.map((r) => r.version)).toEqual(["0.2.0", "0.1.2", "0.1.1", "0.1.0"]);
    expect(log.current.version).toBe("0.2.0");
    expect(log.releases[0].items).toEqual([{ kind: "feat", text: "新页面", area: "后台", refs: [4, 5], sha: expect.any(String) }]);
    // docs 不单独发布, 也不出现在下一版的条目里
    expect(log.releases[1].items.map((i) => i.text)).toEqual(["更快"]);
  });

  it("破坏性改动: 0.x 升 minor, 1.x 起升 major; Release-As 直接定版本", () => {
    expect(versions([c("feat: a"), c("fix!: b")])).toEqual(["0.2.0", "0.1.0"]);
    expect(versions([c("feat: a"), c("feat: 正式版", "Release-As: 1.0.0"), c("fix: c", "BREAKING CHANGE: 去掉旧接口")])).toEqual(["2.0.0", "1.0.0", "0.1.0"]);
  });

  it("历史锚点之前只认锚点, 中间的条目归到下一个锚点; 之后自动升", () => {
    const cs = [c("feat: 初版"), c("perf: 更快"), c("新增接口"), c("v0.3: 大更新"), c("fix: 修")];
    const log = buildChangelog(cs, { releases: { [cs[0].sha.slice(0, 7)]: "0.1.0", [cs[3].sha]: "0.3.0" } }, { builtAt: "x" });
    expect(log.releases.map((r) => r.version)).toEqual(["0.3.1", "0.3.0", "0.1.0"]);
    expect(log.releases[1].items.map((i) => [i.kind, i.text])).toEqual([["improve", "更快"], ["improve", "新增接口"], ["improve", "大更新"]]);
  });

  it("改写与隐藏; 不升的版本号或对不上的 sha 直接报错", () => {
    const cs = [c("feat: 初版"), c("fix(tg): 内部细节"), c("ci: 自动备份")];
    const log = buildChangelog(cs, { items: { [cs[1].sha]: null, [cs[2].sha]: { text: "每天自动备份", kind: "feat" } } }, { builtAt: "x" });
    expect(log.releases.map((r) => [r.version, r.items.map((i) => i.text)])).toEqual([["0.1.1", []], ["0.1.0", ["初版"]]]);
    // 隐藏的提交照样升版本; ci 的改写条目攒着, 等下一次发布
    expect(() => buildChangelog(cs, { items: { abc: "x" } })).toThrow(/至少 7 位/);
    expect(() => buildChangelog([c("feat: a"), c("fix: b", "Release-As: 0.0.9")])).toThrow(/不大于/);
  });

  it("本仓库的历史能生成: notes.json 的每个键都对得上提交, 版本号递增", () => {
    const log = generate();
    expect(log.current.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(log.releases.at(-1)?.version).toBe("0.1.0");
    expect(log.releases.every((r) => r.items.every((i) => i.text.length > 0))).toBe(true);
  });

  it("parseLog 读 git log 的分隔格式", () => {
    expect(parseLog("a\x1f2026-01-01\x1ffeat: x\x1fbody\n\x1e\nb\x1f2026-01-02\x1ffix: y\x1f\x1e")).toEqual([
      { sha: "a", date: "2026-01-01", subject: "feat: x", body: "body\n" },
      { sha: "b", date: "2026-01-02", subject: "fix: y", body: "" },
    ]);
  });
});
