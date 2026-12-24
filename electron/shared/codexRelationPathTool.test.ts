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

function entries(ids: string[]) {
  return {
    allowedEntryIds: new Set(ids),
    names: new Map(ids.map((id) => [id, `名前 ${id}`])),
  };
}

const hiddenIds = Array.from({ length: 11 }, (_, i) => `hidden-${i}`);
const suppressIds = Array.from({ length: 11 }, (_, i) => `suppress-${i}`);
const excludedIds = [...hiddenIds, ...suppressIds];
const board: RelationPathToolInput = {
  args: { startId: "s", endId: "t" },
  relations: [row("s", "visible"), row("visible", "t"), row("s", "t")],
  ...entries(["s", "t", "visible", "another"]),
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
    const result = runRelationPathTool({
      ...board,
      relations: [row("s", "visible"), row("another", "t")],
    });
    expect(result).toStrictEqual({ kind: "no_path", maxHops: 6 });
    expect(result).not.toEqual({ kind: "not_found" });
  });

  it.each([hiddenIds[0], suppressIds[0]])(
    "除外した %s を通る道しかない場合は、最初からない盤面と同じ no_path を返す",
    (id) => {
      const result = runRelationPathTool({
        ...board,
        names: new Map([...board.names, [id, id]]),
        relations: [row("s", id), row(id, "t")],
      });
      expect(result).toStrictEqual({ kind: "no_path", maxHops: 6 });
      expect(result).toStrictEqual(
        runRelationPathTool({ ...board, relations: [] }),
      );
    },
  );

  it("向きを無視して 6 段なら paths、7 段なら no_path_within_limit を返す", () => {
    const ids = ["s", "1", "2", "3", "4", "5", "6", "7"];
    const input = {
      relations: ids
        .slice(1)
        .map((id, i) => (i % 2 === 0 ? row(id, ids[i]) : row(ids[i], id))),
      ...entries(ids),
    };
    const search = (endId: string) =>
      runRelationPathTool({ ...input, args: { startId: "s", endId } });
    expect(search("6")).toMatchObject({
      kind: "paths",
      maxHops: 6,
      paths: [{ entryIds: ids.slice(0, 7) }],
    });
    expect(search("7")).toStrictEqual({
      kind: "no_path_within_limit",
      maxHops: 6,
    });
  });

  it("直通の道を返し、展開が 10,000 回を超える時だけ打ち切りを示す", () => {
    // 直通で 1 回、始点にしか戻れない枝で各 1 回展開する。
    const leaves = Array.from({ length: 10_000 }, (_, i) => `leaf-${i}`);
    const input = { args: board.args, ...entries(["s", "t", ...leaves]) };
    const relations = [row("s", "t"), ...leaves.map((id) => row("s", id))];
    const full = runRelationPathTool({
      ...input,
      relations: relations.slice(0, -1),
    });
    expect(full).toMatchObject({
      kind: "paths",
      entryIds: ["s", "t"],
      pathLimitReached: false,
      expansionLimitReached: false,
    });
    expect(runRelationPathTool({ ...input, relations })).toStrictEqual({
      ...full,
      expansionLimitReached: true,
    });
  });

  it("hidden と suppress の道を除き、除外項目のない盤面と結果全体が一致する", () => {
    const result = runRelationPathTool(boardWithExcluded);
    expect(result).toStrictEqual(runRelationPathTool(board));
    if (result.kind !== "paths") throw new Error(result.kind);
    expect(result.paths.map(({ hops }) => hops.length)).toStrictEqual([1, 2]);
    expect(result.entryIds).toStrictEqual(["s", "t", "visible"]);
    expect(hiddenIds.some((id) => result.entryIds.includes(id))).toBe(false);
    expect(suppressIds.some((id) => result.entryIds.includes(id))).toBe(false);

    const control = runRelationPathTool({
      ...boardWithExcluded,
      allowedEntryIds: new Set(boardWithExcluded.names.keys()),
    });
    if (control.kind !== "paths") throw new Error(control.kind);
    expect(control.paths).toHaveLength(20);
    expect(control.pathLimitReached).toBe(true);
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

  it("各段は項目名・表裏の関係名・向きだけを返す", () => {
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
      maxHops: 6,
      paths: [
        {
          entryIds: ["s", "t"],
          hops: [
            {
              fromName: "名前 s",
              toName: "名前 t",
              relations: [
                {
                  label: "表の名前",
                  inverseLabel: "裏の名前",
                  direction: "forward",
                },
                {
                  label: "表の名前",
                  inverseLabel: "裏の名前",
                  direction: "reverse",
                },
              ],
            },
          ],
        },
      ],
      entryIds: ["s", "t"],
      pathLimitReached: false,
      expansionLimitReached: false,
    });
  });

  it("裏の名前がない有向の関係も逆にたどると表の名前を残す", () => {
    const result = runRelationPathTool({
      ...board,
      relations: [{ ...row("t", "s"), inverseLabel: null }],
    });
    if (result.kind !== "paths") throw new Error(result.kind);
    expect(result.paths[0].hops[0].relations).toStrictEqual([
      { label: "表の名前", inverseLabel: null, direction: "reverse" },
    ]);
  });

  it.each([row("s", "t"), row("t", "s")])(
    "対称の関係は保存の向きが $id でも symmetric を返す",
    (relation) => {
      const result = runRelationPathTool({
        ...board,
        relations: [{ ...relation, directionality: "symmetric" }],
      });
      if (result.kind !== "paths") throw new Error(result.kind);
      expect(result.paths[0].hops[0].relations).toStrictEqual([
        { label: "表の名前", inverseLabel: "裏の名前", direction: "symmetric" },
      ]);
    },
  );

  it("同名の 2 項目を通っても道ごとの ID 列が両端を含む段の順に対応する", () => {
    const names = new Map(board.names);
    names.set("visible", "同名");
    names.set("another", "同名");
    const result = runRelationPathTool({
      ...board,
      names,
      relations: [
        row("s", "t"),
        row("s", "visible"),
        row("visible", "another"),
        row("another", "t"),
      ],
    });
    if (result.kind !== "paths") throw new Error(result.kind);
    expect(result.paths.map(({ entryIds }) => entryIds)).toStrictEqual([
      ["s", "t"],
      ["s", "visible", "another", "t"],
    ]);
    expect(result.entryIds).toStrictEqual(["s", "t", "visible", "another"]);
    for (const { entryIds, hops } of result.paths) {
      expect(hops).toHaveLength(entryIds.length - 1);
      hops.forEach((hop, i) => {
        expect(hop.fromName).toBe(names.get(entryIds[i]));
        expect(hop.toName).toBe(names.get(entryIds[i + 1]));
      });
    }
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

  it("前後に空白のある ID は空白を取り除かずに照合する", () => {
    const args = { startId: " s ", endId: "t" };
    expect(runRelationPathTool({ ...board, args })).toStrictEqual({
      kind: "not_found",
    });
    const ids = [args.startId, args.endId];
    expect(
      runRelationPathTool({
        args,
        relations: [row(args.startId, args.endId)],
        ...entries(ids),
      }),
    ).toMatchObject({ kind: "paths", entryIds: ids });
  });

  it("見えている始点と終点が同じなら no_path を返す", () => {
    expect(
      runRelationPathTool({ ...board, args: { startId: "s", endId: "s" } }),
    ).toStrictEqual({ kind: "no_path", maxHops: 6 });
  });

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
      result.paths.map(({ hops }) => hops.map((hop) => hop.toName)),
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
