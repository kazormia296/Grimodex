import { describe, it, expect } from "vitest";
import {
  createCodexMatcher,
  findMentionedEntries,
  parseAliases,
  type CodexMatchTarget,
} from "./codexMatcher";

describe("createCodexMatcher", () => {
  it("returns empty array for empty text", () => {
    const entries: CodexMatchTarget[] = [
      { id: "codex-1", name: "太郎", type: "character" },
    ];
    const matcher = createCodexMatcher(entries);
    expect(matcher("")).toEqual([]);
  });

  it("returns empty array for empty entries", () => {
    const matcher = createCodexMatcher([]);
    expect(matcher("太郎は走った")).toEqual([]);
  });

  it("finds a single CJK entry in text", () => {
    const entries: CodexMatchTarget[] = [
      { id: "codex-1", name: "太郎", type: "character" },
    ];
    const matcher = createCodexMatcher(entries);
    const matches = matcher("太郎は走った");
    expect(matches).toEqual([
      {
        entryId: "codex-1",
        entryName: "太郎",
        entryType: "character",
        from: 0,
        to: 2,
      },
    ]);
  });

  it("finds multiple occurrences of the same entry", () => {
    const entries: CodexMatchTarget[] = [
      { id: "codex-1", name: "太郎", type: "character" },
    ];
    const matcher = createCodexMatcher(entries);
    const matches = matcher("太郎と花子が会い、太郎は笑った");
    expect(matches).toHaveLength(2);
    expect(matches[0].from).toBe(0);
    expect(matches[0].to).toBe(2);
    expect(matches[1].from).toBe(9);
    expect(matches[1].to).toBe(11);
  });

  it("finds multiple different entries", () => {
    const entries: CodexMatchTarget[] = [
      { id: "codex-1", name: "太郎", type: "character" },
      { id: "codex-2", name: "花子", type: "character" },
    ];
    const matcher = createCodexMatcher(entries);
    const matches = matcher("太郎と花子が会った");
    expect(matches).toHaveLength(2);
    expect(matches[0]).toMatchObject({ entryId: "codex-1", from: 0, to: 2 });
    expect(matches[1]).toMatchObject({ entryId: "codex-2", from: 3, to: 5 });
  });

  it("prefers longer name when names overlap", () => {
    const entries: CodexMatchTarget[] = [
      { id: "codex-1", name: "太郎", type: "character" },
      { id: "codex-2", name: "山田太郎", type: "character" },
    ];
    const matcher = createCodexMatcher(entries);
    const matches = matcher("山田太郎が来た");
    // Should match "山田太郎" (longer), not "太郎" inside it
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      entryId: "codex-2",
      entryName: "山田太郎",
      from: 0,
      to: 4,
    });
  });

  it("matches shorter name when longer name is not present", () => {
    const entries: CodexMatchTarget[] = [
      { id: "codex-1", name: "太郎", type: "character" },
      { id: "codex-2", name: "山田太郎", type: "character" },
    ];
    const matcher = createCodexMatcher(entries);
    const matches = matcher("太郎が来た");
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ entryId: "codex-1", entryName: "太郎" });
  });

  it("uses word boundary for Latin names", () => {
    const entries: CodexMatchTarget[] = [
      { id: "codex-1", name: "Alice", type: "character" },
    ];
    const matcher = createCodexMatcher(entries);

    // Should match standalone "Alice"
    expect(matcher("Alice went home")).toHaveLength(1);
    expect(matcher("Alice went home")[0]).toMatchObject({ from: 0, to: 5 });

    // Should NOT match "Alice" inside "Malice"
    expect(matcher("Malice is evil")).toHaveLength(0);
  });

  it("handles entry names with regex special characters", () => {
    const entries: CodexMatchTarget[] = [
      { id: "codex-1", name: "C.C.", type: "character" },
    ];
    const matcher = createCodexMatcher(entries);
    const matches = matcher("C.C.は微笑んだ");
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ entryId: "codex-1", from: 0, to: 4 });
  });

  it("is case-insensitive for Latin names", () => {
    const entries: CodexMatchTarget[] = [
      { id: "codex-1", name: "Alice", type: "character" },
    ];
    const matcher = createCodexMatcher(entries);
    const matches = matcher("alice went home");
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ entryId: "codex-1", from: 0, to: 5 });
  });

  it("handles mixed CJK and Latin in same text", () => {
    const entries: CodexMatchTarget[] = [
      { id: "codex-1", name: "太郎", type: "character" },
      { id: "codex-2", name: "Alice", type: "character" },
    ];
    const matcher = createCodexMatcher(entries);
    const matches = matcher("太郎とAliceが会った");
    expect(matches).toHaveLength(2);
    expect(matches[0]).toMatchObject({ entryId: "codex-1", entryName: "太郎" });
    expect(matches[1]).toMatchObject({
      entryId: "codex-2",
      entryName: "Alice",
    });
  });

  it("handles location and item types", () => {
    const entries: CodexMatchTarget[] = [
      { id: "codex-1", name: "魔法の森", type: "location" },
      { id: "codex-2", name: "炎の剣", type: "item" },
    ];
    const matcher = createCodexMatcher(entries);
    const matches = matcher("太郎は魔法の森で炎の剣を見つけた");
    expect(matches).toHaveLength(2);
    expect(matches[0]).toMatchObject({
      entryId: "codex-1",
      entryType: "location",
      entryName: "魔法の森",
    });
    expect(matches[1]).toMatchObject({
      entryId: "codex-2",
      entryType: "item",
      entryName: "炎の剣",
    });
  });

  it("returns matches sorted by position", () => {
    const entries: CodexMatchTarget[] = [
      { id: "codex-2", name: "花子", type: "character" },
      { id: "codex-1", name: "太郎", type: "character" },
    ];
    const matcher = createCodexMatcher(entries);
    const matches = matcher("太郎と花子");
    expect(matches[0].entryId).toBe("codex-1"); // 太郎 appears first
    expect(matches[1].entryId).toBe("codex-2"); // 花子 appears second
  });
});

describe("aliases support", () => {
  it("matches an alias in addition to the entry name", () => {
    const entries: CodexMatchTarget[] = [
      {
        id: "codex-1",
        name: "エララ",
        type: "character",
        aliases: ["the apprentice", "見習い"],
      },
    ];
    const matcher = createCodexMatcher(entries);
    expect(matcher("エララが来た")).toHaveLength(1);
    expect(matcher("見習いが来た")[0]).toMatchObject({ entryId: "codex-1" });
    expect(matcher("the apprentice arrived")[0]).toMatchObject({
      entryId: "codex-1",
    });
  });

  it("reports the matched alias text in entryName field", () => {
    const entries: CodexMatchTarget[] = [
      {
        id: "codex-1",
        name: "エララ",
        type: "character",
        aliases: ["見習い"],
      },
    ];
    const matcher = createCodexMatcher(entries);
    const matches = matcher("見習いが走った");
    expect(matches[0].entryName).toBe("エララ");
    expect(matches[0].from).toBe(0);
    expect(matches[0].to).toBe(3);
  });
});

describe("excluded aliases (exclusion patterns)", () => {
  it("excludes matches covered by an exclusion pattern", () => {
    const entries: CodexMatchTarget[] = [
      {
        id: "codex-1",
        name: "青",
        type: "character",
        excludedAliases: ["青い", "青の", "青く"],
      },
    ];
    const matcher = createCodexMatcher(entries);
    // "青い" covers "青" at pos 0 → excluded
    expect(matcher("青い空を見上げた")).toHaveLength(0);
  });

  it("keeps match not covered by exclusion pattern", () => {
    const entries: CodexMatchTarget[] = [
      {
        id: "codex-1",
        name: "青",
        type: "character",
        excludedAliases: ["青い", "青の", "青く"],
      },
    ];
    const matcher = createCodexMatcher(entries);
    // "青は振り返った" — "青は" is not an exclusion pattern
    const matches = matcher("青は振り返った");
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ entryId: "codex-1", from: 0, to: 1 });
  });

  it("only applies exclusions to the same entry", () => {
    const entries: CodexMatchTarget[] = [
      {
        id: "codex-1",
        name: "青",
        type: "character",
        excludedAliases: ["青い"],
      },
      { id: "codex-2", name: "空", type: "location", excludedAliases: [] },
    ];
    const matcher = createCodexMatcher(entries);
    // "青い空" — "青" excluded by "青い", but "空" is not
    const matches = matcher("青い空");
    expect(matches).toHaveLength(1);
    expect(matches[0].entryId).toBe("codex-2");
  });

  it("ignores an empty-string excluded alias without hanging", () => {
    // 空文字の excludedAlias（非UI writer/import/壊れた JSON で混入しうる）は
    // new RegExp("", "gi") の zero-width match で無限ループを起こしていた。
    // このテストがタイムアウトせず完了することが回帰ガード。
    const entries: CodexMatchTarget[] = [
      {
        id: "codex-1",
        name: "青",
        type: "character",
        excludedAliases: ["", "青い"],
      },
    ];
    const matcher = createCodexMatcher(entries);
    // 空文字除外は無視され、"青は" は "青い" に覆われないので "青" が残る
    const matches = matcher("青は振り返った");
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ entryId: "codex-1", from: 0, to: 1 });
  });
});

describe("CJK boundary checking", () => {
  it("matches 2+ kanji name even when preceded by kanji (left boundary exception)", () => {
    const entries: CodexMatchTarget[] = [
      { id: "codex-1", name: "太郎", type: "character" },
    ];
    const matcher = createCodexMatcher(entries);
    // "山田太郎" — 2文字以上の漢字パターンは左境界の漢字-漢字を許可する。
    // 不一致にしたい場合はExcludedAliasでユーザーが明示的に除外する。
    expect(matcher("山田太郎")).toHaveLength(1);
    // Standalone 太郎 should also match
    expect(matcher("太郎が来た")).toHaveLength(1);
  });

  it("matches katakana name followed by hiragana (valid boundary)", () => {
    const entries: CodexMatchTarget[] = [
      { id: "codex-1", name: "エララ", type: "character" },
    ];
    const matcher = createCodexMatcher(entries);
    expect(matcher("エララが走った")).toHaveLength(1);
  });

  it("does not match katakana name followed by katakana", () => {
    const entries: CodexMatchTarget[] = [
      { id: "codex-1", name: "エラ", type: "character" },
    ];
    const matcher = createCodexMatcher(entries);
    // "エラーが" — エラ + ー(katakana) → invalid boundary
    expect(matcher("エラーが出た")).toHaveLength(0);
    // But standalone エラ should match
    expect(matcher("エラが来た")).toHaveLength(1);
  });
});

describe("findMentionedEntries", () => {
  it("returns unique entries mentioned in text", () => {
    const entries: CodexMatchTarget[] = [
      { id: "codex-1", name: "太郎", type: "character" },
      { id: "codex-2", name: "花子", type: "character" },
      { id: "codex-3", name: "次郎", type: "character" },
    ];
    const mentioned = findMentionedEntries(
      "太郎と花子が会い、太郎は笑った",
      entries,
    );
    expect(mentioned).toHaveLength(2);
    expect(mentioned.map((e) => e.id).sort()).toEqual(["codex-1", "codex-2"]);
  });

  it("returns empty array when no entries match", () => {
    const entries: CodexMatchTarget[] = [
      { id: "codex-1", name: "太郎", type: "character" },
    ];
    expect(findMentionedEntries("誰もいない", entries)).toEqual([]);
  });

  it("returns empty array for empty text", () => {
    const entries: CodexMatchTarget[] = [
      { id: "codex-1", name: "太郎", type: "character" },
    ];
    expect(findMentionedEntries("", entries)).toEqual([]);
  });
});

describe("parseAliases", () => {
  it("文字列の要素だけを返す（数値・真偽値・null・オブジェクトは落とす）", () => {
    expect(parseAliases('["別名",1,true,null,{"a":1},"守り"]')).toEqual([
      "別名",
      "守り",
    ]);
    expect(parseAliases(["別名", 1 as unknown as string])).toEqual(["別名"]);
  });

  it("配列でない列・壊れた列・空は空の配列", () => {
    expect(parseAliases('{"x":true}')).toEqual([]);
    expect(parseAliases("[")).toEqual([]);
    expect(parseAliases("")).toEqual([]);
    expect(parseAliases(null)).toEqual([]);
  });

  it("文字だけの列は、そのまま同じ内容を返す", () => {
    expect(parseAliases('["灯台守","守り人"]')).toEqual(["灯台守", "守り人"]);
  });
});

describe("createCodexMatcher with non-string alias values", () => {
  const mixed: CodexMatchTarget = {
    id: "mixed",
    name: "霞",
    type: "character",
    aliases: '["別名",1]',
    excludedAliases: '["除外",2]',
  };

  it("例外にならず、文字の別名だけに当たる", () => {
    const match = createCodexMatcher([mixed]);
    const text = "別名がある。除外は別。";
    const found = match(text);
    expect(found.map((m) => text.slice(m.from, m.to))).toEqual(["別名"]);
  });

  it("数字「1」には当たらない", () => {
    const match = createCodexMatcher([mixed]);
    expect(match("1番目の章、2回目、霞は1人")).toHaveLength(1);
    expect(match("1番目の章、2回目")).toEqual([]);
  });

  it("文字だけの列の結果は、これまでと同じ", () => {
    const clean: CodexMatchTarget = {
      id: "clean",
      name: "霞",
      type: "character",
      aliases: '["別名","守り"]',
      excludedAliases: '["除外"]',
    };
    const match = createCodexMatcher([clean]);
    expect(
      match("別名と守りと除外と霞").map((m) =>
        "別名と守りと除外と霞".slice(m.from, m.to),
      ),
    ).toEqual(["別名", "守り", "霞"]);
  });
});

describe("createCodexMatcher exclusion with a mixed exclusion column", () => {
  it("文字の除外は、混じる列でも長い別名の一部を除く", () => {
    const target: CodexMatchTarget = {
      id: "m",
      name: "別名",
      type: "character",
      aliases: '["別名簿"]',
      excludedAliases: '["別名簿",2]',
    };
    const text = "別名簿を見る別名";
    const found = createCodexMatcher([target])(text);
    expect(found.map((m) => text.slice(m.from, m.to))).toEqual(["別名"]);
  });
});

describe("createCodexMatcher with an unreadable exclusion column", () => {
  it("除外の列が壊れていれば、別名を使わず名前だけで照合する", () => {
    const target: CodexMatchTarget = {
      id: "m",
      name: "霞",
      type: "character",
      aliases: '["別名"]',
      excludedAliases: "[",
    };
    const text = "霞と別名";
    const found = createCodexMatcher([target])(text);
    expect(found.map((m) => text.slice(m.from, m.to))).toEqual(["霞"]);
  });
});
