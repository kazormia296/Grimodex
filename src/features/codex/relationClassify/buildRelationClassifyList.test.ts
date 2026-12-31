import { describe, expect, it } from "vitest";
import {
  buildRelationClassifyList,
  type RelationClassifyInput,
  UnreadableAliasesError,
} from "./buildRelationClassifyList";

type Relation = RelationClassifyInput["relations"][number];

function entry(
  id: string,
  contextMode = "mentioned",
  name = id,
  aliases: string | null = null,
) {
  return { id, name, aliases, contextMode };
}
function relation(
  id: string,
  label: string | null,
  fields: Partial<Relation> = {},
): Relation {
  return {
    id,
    label,
    fromCodexId: "left",
    toCodexId: "right",
    version: 7,
    category: null,
    relationType: "custom",
    ...fields,
  };
}
const open = [entry("left", "always"), entry("right")];
function list(
  relations: Relation[],
  options: Partial<RelationClassifyInput> = {},
) {
  return buildRelationClassifyList({
    entries: open,
    phases: [],
    relations,
    ...options,
  });
}

describe("関係の分類候補", () => {
  it.each(["hidden", "suppress", "unknown"])(
    "基本か一時期でも %s なら両方の一覧から外す",
    (mode) => {
      for (const phaseOnly of [true, false]) {
        const result = list(
          [
            relation("r", "同級生"),
            relation("s", "同級生", {
              fromCodexId: "right",
              toCodexId: "left",
            }),
            relation("t", "同僚", { category: "職場" }),
          ],
          {
            entries: [
              entry("left"),
              entry("right", phaseOnly ? "always" : mode),
            ],
            phases: [null, phaseOnly ? mode : "always", "mentioned"].map(
              (contextModeOverride) => ({
                entryId: "right",
                contextModeOverride,
              }),
            ),
          },
        );
        expect(result.relationNames).toEqual([]);
        expect(result.existingCategories).toEqual([]);
        expect(result.allExistingCategories).toEqual([]);
        expect(result.targets.size).toBe(0);
        expect(result.excluded.closedOnly).toBe(1);
        expect(result.excludedCategories.closedOnly).toBe(1);
      }
    },
  );

  it("項目が見つからない場合は閉じ、時期の指定が null なら基本設定を使う", () => {
    const result = list(
      [
        relation("r", "師弟"),
        relation("s", "先輩", { fromCodexId: "missing" }),
        relation("t", "親子", { toCodexId: "missing", category: "家族" }),
      ],
      { phases: [{ entryId: "left", contextModeOverride: null }] },
    );
    expect(result.relationNames).toEqual(["師弟"]);
    expect(result.existingCategories).toEqual([]);
    expect([...result.targets]).toEqual([
      ["師弟", [{ id: "r", baseVersion: 7 }]],
    ]);
    expect(result.excluded.closedOnly).toBe(1);
    expect(result.excludedCategories.closedOnly).toBe(1);
  });

  it("同じ名前で公開された未分類の関係だけを対象にし、作者の分類も名前でまとめる", () => {
    const closed = { fromCodexId: "private" };
    const human = { category: "家族", categorySource: "human" };
    const result = list(
      [
        relation("a", "親子", closed),
        relation("b", " 親子 ", { version: 12 }),
        relation("c", "兄弟", human),
        relation("d", "兄弟", closed),
        relation("e", "姉妹", { ...closed, category: " 家族 " }),
        relation("f", "姉妹", { category: "友人" }),
      ],
      { entries: [...open, entry("private", "suppress")] },
    );
    expect(result.relationNames).toEqual(["親子"]);
    expect([...result.targets]).toEqual([
      ["親子", [{ id: "b", baseVersion: 12 }]],
    ]);
    expect(result.excluded.closedOnly).toBe(1);
    expect(result.existingCategories).toEqual(["友人", "家族"]);
    expect(result.excludedCategories.closedOnly).toBe(0);
  });

  it.each(["broken", "[null,7,{}]", "{}"])(
    "非公開の別名を読めないときだけ中断する (%#)",
    (aliases) => {
      const attempt = (mode: string) =>
        list([relation("r", "親子")], {
          entries: [...open, entry("x", mode, "別", aliases)],
        });
      expect(() => attempt("hidden")).toThrow(UnreadableAliasesError);
      expect(attempt("mentioned").relationNames).toEqual(["親子"]);
    },
  );

  it("空白の別名は空とし、不可視文字を除いてから合成した名前も除外する", () => {
    const result = list(
      [
        relation("r", "é"),
        relation("s", "\u3164"),
        relation("c", "別", { category: "\u3164" }),
      ],
      {
        entries: [...open, entry("x", "hidden", "e\u200b\u0301", "  ")],
      },
    );
    expect(result.relationNames).toEqual([]);
    expect(result.excluded.closedName).toBe(1);
    expect(result.excluded.invalidCharacters).toBe(1);
    expect(result.excludedCategories.invalidCharacters).toBe(1);
  });

  it("関係のない非公開項目も含め、名前と別名の照合は表記を整えた全体で行う", () => {
    const secret = {
      ...entry(
        "x",
        "hidden",
        "  A\n \tB ",
        JSON.stringify([
          "ゼ\u200bロ",
          "空\u3164白",
          "印\ufe0f",
          "E\u0301",
          "a\ud800c",
          "   ",
        ]),
      ),
      excludedAliases: JSON.stringify(["対象"]),
    };
    const labels = ["a b", "ゼロ", "空白", "印", "é", "AC"];
    const result = list(
      [
        ...labels.flatMap((label, i) => [
          relation("r" + i, label),
          relation("s" + i, "別", { category: label }),
        ]),
        relation("part", "印の母"),
        relation("wide", "Ａ Ｂ"),
        relation("alias", "対象"),
        relation("private", "印", { toCodexId: "missing" }),
        relation("p", "Phase"),
        relation("q", "phase", { category: "PHASE" }),
      ],
      {
        entries: [...open, secret, entry("y", "mentioned", "phase", "[]")],
        phases: [{ entryId: "y", contextModeOverride: "hidden" }],
      },
    );
    expect(result.relationNames).toEqual(["印の母", "対象", "Ａ Ｂ"]);
    expect(result.allExistingCategories).toEqual([]);
    expect(result.excluded.closedName).toBe(7);
    expect(result.excludedCategories.closedName).toBe(7);
    expect(result.closedNameKeys.size).toBe(7);
    expect(result.closedNameKeys.has("")).toBe(false);
  });

  it("不正な文字は元の表記単位で数え、空の表示名には種類を使う", () => {
    const invalid = [
      "\nA",
      "A\t",
      "A\u2028B",
      "A\u2029",
      "A\u200b",
      "A\ud800",
      "\u200b",
      "\ufeffA",
      "X".repeat(81) + "\n",
    ];
    const rows = invalid.flatMap((label, i) => [
      relation("r" + i, label, { relationType: "friend" }),
      relation("s" + i, label),
      relation("t" + i, null, { category: label }),
    ]);
    const result = list([
      ...rows,
      relation("a", "　 ", { relationType: "friend" }),
      relation("b", null, { relationType: "family" }),
      relation("c", null),
      relation("d", "  "),
      relation("e", " か\u3099 "),
      relation("f", "が"),
      relation("g", null, { category: "  " }),
      relation("h", null, { category: " が " }),
      relation("i", null, { category: "か\u3099" }),
    ]);
    expect(result.relationNames).toEqual(["family", "friend", "が"]);
    expect(result.targets.get("が")?.map((row) => row.id)).toEqual(["e", "f"]);
    expect(result.unnamedRelations).toBe(2);
    expect(result.existingCategories).toEqual(["が"]);
    expect(result.excluded).toEqual({
      invalidCharacters: invalid.length,
      tooLong: 0,
      closedOnly: 0,
      closedName: 0,
    });
    expect(result.excludedCategories.invalidCharacters).toBe(
      invalid.length + 1,
    );
  });

  it("文字数はコードポイントで測り、長すぎる名前を短縮しない", () => {
    const label = "𠮷".repeat(80);
    const category = "𠮷".repeat(40);
    const result = list([
      relation("a", " " + label),
      relation("b", label + "字"),
      relation("c", label + "字"),
      relation("d", " " + label + "字"),
      relation("e", "別", { category }),
      relation("f", "別", { category: category + "字" }),
      relation("g", "別", { category: "A" }),
      relation("h", "別", { category: "a" }),
    ]);
    expect(result.relationNames).toEqual([label]);
    expect(result.existingCategories).toEqual(["A", "a", category]);
    expect(result.excluded.tooLong).toBe(2);
    expect(result.excludedCategories.tooLong).toBe(1);
  });

  it("コードポイント順で名前と対象を並べ、関係名と分類の上限を別々に適用する", () => {
    const rows = Array.from({ length: 99 }, (_, i) =>
      relation("r" + i, "名" + i),
    );
    const categories = Array.from({ length: 19 }, (_, i) =>
      relation("c" + i, null, { category: "分類" + i }),
    );
    const edges = ["𠮷", "\ue000"].flatMap((id) => [
      relation("name" + id, id),
      relation(id, "名0"),
      relation("category" + id, null, { category: id }),
    ]);
    const all = [...edges, ...categories, ...rows];
    const result = list(all);
    expect(result.relationNames).toHaveLength(100);
    expect(result.relationNames.at(-1)).toBe("\ue000");
    expect(result.deferred).toBe(1);
    expect(result.targets.has("𠮷")).toBe(false);
    expect(result.targets.get("名0")?.map((row) => row.id)).toEqual([
      "r0",
      "\ue000",
      "𠮷",
    ]);
    expect(result.existingCategories).toHaveLength(20);
    expect(result.existingCategories.at(-1)).toBe("\ue000");
    expect(result.allExistingCategories).toEqual([
      ...result.existingCategories,
      "𠮷",
    ]);
    expect(result.excludedCategories.overLimit).toBe(1);
    const reversed = list(all.reverse(), { entries: [...open].reverse() });
    expect(reversed).toEqual(result);
    expect([...reversed.targets]).toEqual([...result.targets]);
  });

  it("未送信の50種類を先に選び、同名の対象は500件を超えても保持する", () => {
    const names = Array.from({ length: 150 }, (_, i) =>
      String(i).padStart(3, "0"),
    );
    const rows = names.map((name) => relation(name, name));
    rows.push(
      ...Array.from({ length: 500 }, (_, i) => relation("extra" + i, "000")),
    );
    const first = list(rows);
    expect(first.targets.get("000")).toHaveLength(501);
    expect(first.relationNames).toEqual(names.slice(0, 100));
    const next = list(rows, { triedNames: new Set(first.relationNames) });
    expect(next.relationNames).toEqual([
      ...names.slice(100),
      ...names.slice(0, 50),
    ]);
    expect(next.deferred).toBe(50);
  });
});
