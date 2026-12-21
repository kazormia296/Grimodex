import { describe, expect, it } from "vitest";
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

const search = findRelationPaths({
  relations,
  allowedEntryIds: new Set(entryNames.keys()),
  startId: "a",
  endId: "z",
  direction: "ignore",
  maxHops: 2,
  maxPaths: 10,
  maxExpansions: 100,
});
if (search.kind !== "searched") throw new Error(search.kind);
const [directPath, hiddenPath, suppressedPath] = search.paths;

const decisions: RelationPathSendInput["shownDecisions"] = new Map([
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
  shownDecisions: decisions,
  currentDecisions: decisions,
};

describe("prepareRelationPathSend", () => {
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
      text: "アキ — 弟子（逆向き）、友人（対称）、保護者（逆向き）→ ソラ\nソラ — 案内役（順向き）→ ゼン",
      entryIds: ["a", "s", "z"],
    });
    expect(prepareRelationPathSend(input)).toStrictEqual({
      kind: "ok",
      text: "アキ — 知人（順向き）→ ゼン",
      entryIds: ["a", "z"],
    });
  });

  it("見せた後に hidden になった道は changed を返す", () => {
    expect(
      prepareRelationPathSend({
        ...input,
        currentDecisions: new Map(decisions).set("z", "hidden"),
      }),
    ).toStrictEqual({ kind: "changed" });
  });

  it("見せ直しても hidden の道は blocked を返す", () => {
    const currentDecisions = new Map(decisions).set("z", "hidden");
    expect(
      prepareRelationPathSend({
        ...input,
        shownDecisions: currentDecisions,
        currentDecisions,
      }),
    ).toStrictEqual({ kind: "blocked", reason: "hidden_entry" });
  });

  it("道の上の判定が suppress に変わった時も changed を返す", () => {
    expect(
      prepareRelationPathSend({
        ...input,
        currentDecisions: new Map(decisions).set("z", "suppress"),
      }),
    ).toStrictEqual({ kind: "changed" });
  });

  it("同じ入力では同じ文を返し、道の外の判定変更は影響しない", () => {
    const selected = { ...input, path: suppressedPath };
    const result = prepareRelationPathSend(selected);
    expect(prepareRelationPathSend(selected)).toStrictEqual(result);
    expect(
      prepareRelationPathSend({
        ...selected,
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

  it.each(["shownDecisions", "currentDecisions"] as const)(
    "%s に道の項目の判定が無いと組み立てない",
    (key) => {
      const incomplete = new Map(decisions);
      incomplete.delete("z");
      expect(
        prepareRelationPathSend({ ...input, [key]: incomplete }),
      ).toStrictEqual({ kind: "blocked", reason: "missing_decision" });
    },
  );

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

  it("段が判定済みの項目列と一致しない道は組み立てない", () => {
    const path = { ...hiddenPath, entryIds: suppressedPath.entryIds };
    expect(prepareRelationPathSend({ ...input, path })).toStrictEqual({
      kind: "blocked",
      reason: "invalid_path",
    });
  });
});
