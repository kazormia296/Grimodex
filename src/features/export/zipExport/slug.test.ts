import { describe, it, expect } from "vitest";
import { slugifyTitle, resolveSlugs, reservePaths, padIndex } from "./slug";

describe("slug", () => {
  it("preserves Japanese characters", () => {
    expect(slugifyTitle("第一章")).toBe("第一章");
  });

  it("replaces Windows-forbidden characters", () => {
    expect(slugifyTitle('scene: "test"')).toBe("scene_ _test_");
  });

  it("appends suffix for reserved names", () => {
    expect(slugifyTitle("CON")).toBe("CON_");
  });

  it("resolves duplicate slugs with numeric suffix", () => {
    expect(resolveSlugs(["Scene", "Scene", "Scene"])).toEqual([
      "Scene",
      "Scene-2",
      "Scene-3",
    ]);
  });

  it("付随ファイルだけの衝突でも同じ組の全パスをまとめて予約する", () => {
    const used = new Set(["dir/Key.marks.json", "dir/Key-3.md"]);
    const stems = reservePaths(
      used,
      ["dir/Key", "dir/Key-2"],
      [".md", ".marks.json"],
    );
    expect(stems).toEqual(["dir/Key-4", "dir/Key-2"]);
    expect(used).toEqual(
      new Set([
        "dir/Key.marks.json",
        "dir/Key-3.md",
        "dir/Key-2.md",
        "dir/Key-2.marks.json",
        "dir/Key-4.md",
        "dir/Key-4.marks.json",
      ]),
    );
  });

  it("zero-pads indices", () => {
    expect(padIndex(1)).toBe("01");
    expect(padIndex(12)).toBe("12");
  });
});
