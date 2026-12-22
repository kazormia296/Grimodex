import { describe, expect, it, vi } from "vitest";
import {
  prepareRelationPathSend,
  type RelationPathSendInput,
} from "./codexRelationPathSend.js";
import {
  findRelationPaths,
  type RelationPathRow,
} from "./codexRelationPaths.js";

const entryNames = new Map([
  ["a", "アキ"],
  ["h", "ヒナ"],
  ["s", "ソラ"],
  ["z", "ゼン"],
]);

function row(
  id: string,
  fromCodexId: string,
  toCodexId: string,
  forwardLabel: string,
  inverseLabel: string | null = null,
  directionality: RelationPathRow["directionality"] = "directed",
) {
  return {
    id,
    fromCodexId,
    toCodexId,
    forwardLabel,
    inverseLabel,
    directionality,
  };
}

const relations = [
  row("1", "a", "z", "知人"),
  row("2", "a", "h", "同僚"),
  row("3", "h", "z", "隣人"),
  row("4", "s", "a", "師匠", "弟子"),
  row("5", "s", "a", "友人", null, "symmetric"),
  row("6", "s", "z", "案内役"),
  row("7", "s", "a", "保護者"),
];

function pathsFor(rows: RelationPathRow[], startId = "a", endId = "z") {
  const search = findRelationPaths({
    relations: rows,
    allowedEntryIds: new Set(entryNames.keys()),
    startId,
    endId,
    direction: "ignore",
    maxHops: 2,
    maxPaths: 10,
    maxExpansions: 100,
  });
  if (search.kind !== "searched") throw new Error(search.kind);
  return search.paths;
}
const [directPath, hiddenPath, suppressedPath] = pathsFor(relations);

const decisions: RelationPathSendInput["currentDecisions"] = new Map([
  ["a", "allowed"],
  ["h", "hidden"],
  ["s", "suppress"],
  ["z", "allowed"],
]);
const input: RelationPathSendInput = {
  path: directPath,
  entryNames,
  relationDisplays: new Map(
    relations.map((relation) => [relation.id, relation]),
  ),
  shown: null,
  currentDecisions: decisions,
};
const shown = { decisions, text: "アキ — 知人（順向き）→ ゼン" };

function singleRelationText(
  relation: ReturnType<typeof row>,
  startId = "a",
  endId = "s",
) {
  const result = prepareRelationPathSend({
    ...input,
    path: pathsFor([relation], startId, endId)[0],
    relationDisplays: new Map([[relation.id, relation]]),
  });
  if (result.kind !== "ok") throw new Error(result.kind);
  return result.text;
}

describe("prepareRelationPathSend", () => {
  it("アキからソラへ逆にたどるとき、裏の弟子と表の弟子を向きで区別する", () => {
    const inverse = singleRelationText(row("1", "s", "a", "師匠", "弟子"));
    const forward = singleRelationText(row("1", "s", "a", "弟子"));
    expect(inverse).toBe("アキ — 弟子（順向き）→ ソラ");
    expect(forward).toBe("アキ — 弟子（逆向き）→ ソラ");
    expect(inverse).not.toBe(forward);
  });

  it("保存の向きでは裏の名前があっても表の名前を順向きで使う", () => {
    expect(singleRelationText(row("1", "a", "s", "師匠", "弟子"))).toBe(
      "アキ — 師匠（順向き）→ ソラ",
    );
  });

  it("対称ならどちら向きでも表の名前を使う", () => {
    const relation = row("1", "s", "a", "友人", "親友", "symmetric");
    expect(singleRelationText(relation)).toBe("アキ — 友人（対称）→ ソラ");
    expect(singleRelationText(relation, "s", "a")).toBe(
      "ソラ — 友人（対称）→ アキ",
    );
  });

  it.each(["", " \t　"])("裏の名前が %j なら表の名前で補う", (inverse) => {
    expect(singleRelationText(row("1", "s", "a", "師匠", inverse))).toBe(
      "アキ — 師匠（逆向き）→ ソラ",
    );
  });

  it("項目名と関係名の空白・改行・制御文字をまとめ、段ごとに一行にする", () => {
    const result = prepareRelationPathSend({
      ...input,
      path: suppressedPath,
      entryNames: new Map(entryNames).set("s", "　ソ\r\n \t\u0000ラ "),
      relationDisplays: new Map(input.relationDisplays)
        .set("4", row("4", "s", "a", "師匠", " 弟\n\u007f子　"))
        .set("6", row("6", "s", "z", "\t案内\u0085  役\r")),
    });
    if (result.kind !== "ok") throw new Error(result.kind);
    const lines = result.text.split("\n");
    expect(lines).toHaveLength(suppressedPath.hops.length);
    expect(lines).toEqual([
      "アキ — 弟 子（順向き）、友人（対称）、保護者（逆向き）→ ソ ラ",
      "ソ ラ — 案内 役（順向き）→ ゼン",
    ]);
  });

  it("同じ盤面で hidden の道を拒み、suppress の道と通常の道を組み立てる", () => {
    expect(
      prepareRelationPathSend({ ...input, path: hiddenPath }),
    ).toStrictEqual({
      kind: "blocked",
      reason: "hidden_entry",
    });
    expect(
      prepareRelationPathSend({ ...input, path: suppressedPath }),
    ).toStrictEqual({
      kind: "ok",
      text: "アキ — 弟子（順向き）、友人（対称）、保護者（逆向き）→ ソラ\nソラ — 案内役（順向き）→ ゼン",
      entryIds: ["a", "s", "z"],
    });
    expect(prepareRelationPathSend(input)).toStrictEqual({
      kind: "ok",
      text: "アキ — 知人（順向き）→ ゼン",
      entryIds: ["a", "z"],
    });
  });

  it("見せた文と判定が同じなら ok を返す", () => {
    const preview = prepareRelationPathSend(input);
    if (preview.kind !== "ok") throw new Error(preview.kind);
    expect(
      prepareRelationPathSend({
        ...input,
        shown: { decisions, text: preview.text },
      }),
    ).toStrictEqual(preview);
  });

  it("見せた後に項目名を変えると changed を返す", () => {
    expect(
      prepareRelationPathSend({
        ...input,
        shown,
        entryNames: new Map(entryNames).set("z", "ゼロ"),
      }),
    ).toStrictEqual({ kind: "changed" });
  });

  it("見せた後に関係名を変えると changed を返す", () => {
    expect(
      prepareRelationPathSend({
        ...input,
        shown,
        relationDisplays: new Map([["1", row("1", "a", "z", "友人")]]),
      }),
    ).toStrictEqual({ kind: "changed" });
  });

  it("見せた後に平行する関係を追加すると changed を返し、削除しても送らない", () => {
    const added = row("8", "a", "z", "同僚");
    const updated = {
      ...input,
      path: pathsFor([...relations, added])[0],
      relationDisplays: new Map(input.relationDisplays).set(added.id, added),
    };
    expect(prepareRelationPathSend({ ...updated, shown })).toStrictEqual({
      kind: "changed",
    });
    const preview = prepareRelationPathSend(updated);
    if (preview.kind !== "ok") throw new Error(preview.kind);
    expect(
      prepareRelationPathSend({
        ...input,
        shown: { decisions, text: preview.text },
      }).kind,
    ).not.toBe("ok");
  });

  it("見せた後に hidden になった道は changed を返す", () => {
    expect(
      prepareRelationPathSend({
        ...input,
        shown,
        currentDecisions: new Map(decisions).set("z", "hidden"),
      }),
    ).toStrictEqual({ kind: "changed" });
  });

  it("見せ直しても hidden の道は blocked を返す", () => {
    const currentDecisions = new Map(decisions).set("z", "hidden");
    expect(
      prepareRelationPathSend({
        ...input,
        shown: { ...shown, decisions: currentDecisions },
        currentDecisions,
      }),
    ).toStrictEqual({ kind: "blocked", reason: "hidden_entry" });
  });

  it("道の上の判定が suppress に変わった時も changed を返す", () => {
    expect(
      prepareRelationPathSend({
        ...input,
        shown,
        currentDecisions: new Map(decisions).set("z", "suppress"),
      }),
    ).toStrictEqual({ kind: "changed" });
  });

  it("同じ入力では同じ文を返し、道の外の判定変更は影響しない", () => {
    const selected = { ...input, path: suppressedPath };
    const result = prepareRelationPathSend(selected);
    if (result.kind !== "ok") throw new Error(result.kind);
    expect(prepareRelationPathSend(selected)).toStrictEqual(result);
    expect(
      prepareRelationPathSend({
        ...selected,
        shown: { decisions, text: result.text },
        currentDecisions: new Map(decisions).set("h", "allowed"),
      }),
    ).toStrictEqual(result);
  });

  it("道の途中の項目の名前が無いと組み立てない", () => {
    const names = new Map(entryNames);
    names.delete("s");
    expect(
      prepareRelationPathSend({
        ...input,
        path: suppressedPath,
        entryNames: names,
      }),
    ).toStrictEqual({ kind: "blocked", reason: "missing_entry_name" });
  });

  it("道の全項目の判定が済むまで項目名を引かない", () => {
    const names = new Map(entryNames);
    const getName = vi.spyOn(names, "get");
    const incomplete = new Map(decisions);
    incomplete.delete("z");
    expect(
      prepareRelationPathSend({
        ...input,
        path: suppressedPath,
        entryNames: names,
        currentDecisions: incomplete,
      }),
    ).toStrictEqual({ kind: "blocked", reason: "missing_decision" });
    expect(getName).not.toHaveBeenCalled();
  });

  it("見せた時と現在の判定の欠けは、判定の変化より優先する", () => {
    const incomplete = new Map(decisions).set("a", "hidden");
    incomplete.delete("z");
    const missing = { kind: "blocked", reason: "missing_decision" };
    expect(
      prepareRelationPathSend({
        ...input,
        shown: { ...shown, decisions: incomplete },
      }),
    ).toStrictEqual(missing);
    expect(
      prepareRelationPathSend({
        ...input,
        shown,
        currentDecisions: incomplete,
      }),
    ).toStrictEqual(missing);
  });

  it("整形後に項目名が空なら組み立てない", () => {
    expect(
      prepareRelationPathSend({
        ...input,
        entryNames: new Map(entryNames).set("a", " \u0000\n"),
      }),
    ).toStrictEqual({ kind: "blocked", reason: "missing_entry_name" });
  });

  it.each(["", "\t\u0001　"])("関係名が %j なら組み立てない", (label) => {
    expect(
      prepareRelationPathSend({
        ...input,
        relationDisplays: new Map([["1", row("1", "a", "z", label)]]),
      }),
    ).toStrictEqual({ kind: "blocked", reason: "missing_relation_display" });
  });

  it("平行する関係の表示が一つでも欠けると組み立てない", () => {
    const relationDisplays = new Map(input.relationDisplays);
    relationDisplays.delete("5");
    expect(
      prepareRelationPathSend({
        ...input,
        path: suppressedPath,
        relationDisplays,
      }),
    ).toStrictEqual({ kind: "blocked", reason: "missing_relation_display" });
  });

  const [hop] = directPath.hops;
  it.each([
    ["段の始点だけが違う", { ...directPath, hops: [{ ...hop, fromId: "s" }] }],
    ["段の終点だけが違う", { ...directPath, hops: [{ ...hop, toId: "s" }] }],
    ["段がない", { entryIds: ["a"], hops: [] }],
    ["項目数が合わない", { ...directPath, entryIds: ["a", "z", "s"] }],
    ["段の関係がない", { ...directPath, hops: [{ ...hop, relations: [] }] }],
  ] as const)("%s ときは invalid_path を返す", (_, path) => {
    expect(prepareRelationPathSend({ ...input, path })).toStrictEqual({
      kind: "blocked",
      reason: "invalid_path",
    });
  });

  it("段が判定済みの項目列と一致しない道は組み立てない", () => {
    const path = { ...hiddenPath, entryIds: suppressedPath.entryIds };
    expect(prepareRelationPathSend({ ...input, path })).toStrictEqual({
      kind: "blocked",
      reason: "invalid_path",
    });
  });
});
