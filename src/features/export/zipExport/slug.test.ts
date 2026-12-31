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
    const used = new Set(["dir/key.marks.json", "dir/key-3.md"]);
    const stems = reservePaths(
      used,
      ["dir/Key", "dir/Key-2"],
      [".md", ".marks.json"],
    );
    expect(stems).toEqual(["dir/Key-4", "dir/Key-2"]);
    expect(used).toEqual(
      new Set([
        "dir/key.marks.json",
        "dir/key-3.md",
        "dir/key-2.md",
        "dir/key-2.marks.json",
        "dir/key-4.md",
        "dir/key-4.marks.json",
      ]),
    );
  });

  it("大文字小文字や Unicode の合成形だけが違う名前にも連番を付ける", () => {
    expect(resolveSlugs(["Key", "key", "KEY"])).toEqual([
      "Key",
      "key-2",
      "KEY-3",
    ]);
    expect(resolveSlugs(["caf\u00e9", "cafe\u0301"])).toEqual([
      "caf\u00e9",
      "cafe\u0301-2",
    ]);
    expect(resolveSlugs(["Key", "Key", "Key-2", "key-3"])).toEqual([
      "Key",
      "Key-4",
      "Key-2",
      "key-3",
    ]);
  });

  it("zero-pads indices", () => {
    expect(padIndex(1)).toBe("01");
    expect(padIndex(12)).toBe("12");
  });
});
