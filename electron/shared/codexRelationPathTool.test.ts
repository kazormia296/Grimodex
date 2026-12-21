import { describe, expect, it } from "vitest";
import {
  runRelationPathTool,
  type RelationPathToolInput,
  type RelationPathToolRow,
} from "./codexRelationPathTool.js";

function row(fromCodexId: string, toCodexId: string): RelationPathToolRow {
  return {
    id: `${fromCodexId}-${toCodexId}`,
    fromCodexId,
    toCodexId,
    directionality: "directed",
    label: "表の名前",
    inverseLabel: "裏の名前",
  };
}

const visibleIds = ["s", "t", "visible", "another"];
const hiddenIds = Array.from({ length: 11 }, (_, i) => `hidden-${i}`);
const suppressIds = Array.from({ length: 11 }, (_, i) => `suppress-${i}`);
const excludedIds = [...hiddenIds, ...suppressIds];
const board: RelationPathToolInput = {
  args: { startId: "s", endId: "t" },
  relations: [row("s", "visible"), row("visible", "t"), row("s", "t")],
  allowedEntryIds: new Set(visibleIds),
  names: new Map(visibleIds.map((id) => [id, `名前 ${id}`])),
};

// 同じ段数で先に並ぶ許可外の道だけで、本数上限を超える盤面。
const boardWithExcluded: RelationPathToolInput = {
  ...board,
  relations: [
    ...board.relations,
    ...excludedIds.flatMap((id) => [row("s", id), row(id, "t")]),
  ],
  names: new Map([
    ...board.names,
    ...excludedIds.map((id) => [id, id] as const),
  ]),
};

describe("runRelationPathTool", () => {
  it.each(["missing", "other-project", hiddenIds[0], suppressIds[0]])(
    "許可外の %s がどちらの端でも not_found を返す",
    (id) => {
      const input = {
        ...boardWithExcluded,
        names: new Map([
          ...boardWithExcluded.names,
          ["other-project", "別作品"],
        ]),
      };
      for (const args of [
        { startId: id, endId: "t" },
        { startId: "s", endId: id },
      ]) {
        expect(runRelationPathTool({ ...input, args })).toStrictEqual({
          kind: "not_found",
        });
      }
    },
  );

  it("両端が見えていて道が無い場合は no_path を返す", () => {
    const result = runRelationPathTool({ ...board, relations: [] });
    expect(result).toStrictEqual({ kind: "no_path" });
    expect(result).not.toEqual({ kind: "not_found" });
  });

  it("hidden と suppress の道を除き、除外項目のない盤面と本数・長さが一致する", () => {
    const result = runRelationPathTool(boardWithExcluded);
    expect(result).toStrictEqual(runRelationPathTool(board));
    if (result.kind !== "paths") throw new Error(result.kind);
    expect(result.paths.map((hops) => hops.length)).toStrictEqual([1, 2]);
    expect(result.entryIds).toStrictEqual(["s", "t", "visible"]);
    expect(hiddenIds.some((id) => result.entryIds.includes(id))).toBe(false);
    expect(suppressIds.some((id) => result.entryIds.includes(id))).toBe(false);

    const control = runRelationPathTool({
      ...boardWithExcluded,
      allowedEntryIds: new Set(boardWithExcluded.names.keys()),
    });
    expect(control).toMatchObject({ kind: "paths", pathLimitReached: true });
  });

  it("名前の写しにない項目は端にも途中にも出さない", () => {
    const names = new Map(board.names);
    names.delete("visible");
    expect(runRelationPathTool({ ...board, names })).toStrictEqual(
      runRelationPathTool({ ...board, relations: [row("s", "t")] }),
    );
    names.delete("t");
    expect(runRelationPathTool({ ...board, names })).toStrictEqual({
      kind: "not_found",
    });
  });

  it("各段は項目名・向き別の関係名・向きだけを返す", () => {
    const forward = {
      ...row("s", "t"),
      id: "internal-a",
      source: "出所の本文",
      evidence: "根拠の本文",
    };
    const reverse = { ...row("t", "s"), id: "internal-b" };
    expect(
      runRelationPathTool({ ...board, relations: [reverse, forward] }),
    ).toStrictEqual({
      kind: "paths",
      paths: [
        [
          {
            fromName: "名前 s",
            toName: "名前 t",
            relations: [
              { label: "表の名前", reversed: false },
              { label: "裏の名前", reversed: true },
            ],
          },
        ],
      ],
      entryIds: ["s", "t"],
      pathLimitReached: false,
      expansionLimitReached: false,
    });
  });

  it.each([42, "", "  ", "x".repeat(257)])(
    "不正な ID (%j) がどちらの端でも invalid_args を返す",
    (id) => {
      for (const args of [
        { startId: id, endId: "t" },
        { startId: "s", endId: id },
      ]) {
        expect(runRelationPathTool({ ...board, args })).toStrictEqual({
          kind: "invalid_args",
        });
      }
    },
  );

  it("短い順、同じ段数では項目 ID 順で決定的に返す", () => {
    const relations = [
      ...board.relations,
      row("s", "another"),
      row("another", "t"),
    ];
    const input = { ...board, relations };
    const result = runRelationPathTool(input);
    if (result.kind !== "paths") throw new Error(result.kind);
    expect(
      result.paths.map((hops) => hops.map((hop) => hop.toName)),
    ).toStrictEqual([
      ["名前 t"],
      ["名前 another", "名前 t"],
      ["名前 visible", "名前 t"],
    ]);
    expect(runRelationPathTool(input)).toStrictEqual(result);
    expect(
      runRelationPathTool({ ...input, relations: [...relations].reverse() }),
    ).toStrictEqual(result);
  });
});
