import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import * as relationPaths from "../../../../electron/shared/codexRelationPaths";
import { SEARCH_LIMITS, searchConnections } from "./searchConnections";
import type { RelationPathRow } from "../../../../electron/shared/codexRelationPaths";

const entries = ["a", "b", "c", "d", "x"].map((id) => ({
  id,
  projectId: "project-1",
}));
type TestRelation = RelationPathRow & {
  label?: string | null;
  inverseLabel?: string | null;
};
const relation = (
  id: string,
  fromCodexId: string,
  toCodexId: string,
  label?: string | null,
): TestRelation => ({
  id,
  fromCodexId,
  toCodexId,
  directionality: "directed",
  label,
});
const input = (
  relations: readonly RelationPathRow[],
  startId = "a",
  endId = "d",
) => ({ relations, entries, projectId: "project-1", startId, endId });

describe("searchConnections", () => {
  it("上限は AI の道具と同じ値", () => {
    const source = readFileSync(
      "electron/shared/codexRelationPathTool.ts",
      "utf8",
    );
    expect(source).toContain("maxHops: 6, maxPaths: 20, maxExpansions: 10_000");
    expect(SEARCH_LIMITS).toEqual({
      maxHops: 6,
      maxPaths: 20,
      maxExpansions: 10_000,
    });
  });

  it("除外の項目を通る道も返す", () => {
    const hiddenEntries = entries.map((entry) =>
      entry.id === "x" ? { ...entry, contextMode: "hidden" } : entry,
    );
    expect(
      searchConnections({
        ...input([relation("ab", "a", "x"), relation("xd", "x", "d")]),
        entries: hiddenEntries,
      }),
    ).toMatchObject({
      kind: "list",
      paths: [{ entryIds: ["a", "x", "d"] }],
    });
  });

  it("逆向きの関係もたどる", () => {
    expect(
      searchConnections(
        input([relation("ba", "b", "a"), relation("db", "d", "b")]),
      ),
    ).toMatchObject({
      kind: "list",
      paths: [{ entryIds: ["a", "b", "d"] }],
    });
  });

  it("別作品の項目と一覧にない端を含む関係を使わない", () => {
    const scopedEntries = [...entries, { id: "other", projectId: "project-2" }];
    expect(
      searchConnections({
        ...input([
          relation("a-other", "a", "other"),
          relation("other-d", "other", "d"),
          relation("a-missing", "a", "missing"),
          relation("missing-d", "missing", "d"),
        ]),
        entries: scopedEntries,
      }),
    ).toEqual({ kind: "not_connected" });
  });

  it("つながっていないと、間の項目が多すぎるを分ける", () => {
    expect(
      searchConnections(
        input([
          relation("ab", "a", "b"),
          relation("bc", "b", "c"),
          relation("cd", "c", "d"),
        ]),
      ),
    ).toMatchObject({ kind: "list" });
    const longRelations = Array.from({ length: 7 }, (_, index) =>
      relation(`r${index}`, `n${index}`, `n${index + 1}`),
    );
    const longEntries = [
      ...entries,
      ...Array.from({ length: 8 }, (_, i) => ({
        id: `n${i}`,
        projectId: "project-1",
      })),
    ];
    expect(
      searchConnections({
        relations: longRelations,
        entries: longEntries,
        projectId: "project-1",
        startId: "n0",
        endId: "n7",
      }),
    ).toEqual({ kind: "no_path_within_limit", maxHops: 6 });
    expect(searchConnections(input([]))).toEqual({ kind: "not_connected" });
  });

  it("20 件で止まる時と調べる量で止まる時を分ける", () => {
    const intermediates = Array.from({ length: 21 }, (_, i) => `m${i}`);
    const manyPaths = intermediates.flatMap((id, i) => [
      relation(`p${i}-1`, "a", id),
      relation(`p${i}-2`, id, "d"),
    ]);
    const cutoff = searchConnections({
      ...input(manyPaths),
      entries: [
        ...entries,
        ...intermediates.map((id) => ({ id, projectId: "project-1" })),
      ],
    });
    expect(cutoff.kind).toBe("cutoff_paths");
    expect(cutoff.kind === "cutoff_paths" ? cutoff.paths : []).toHaveLength(20);

    const search = vi
      .spyOn(relationPaths, "findRelationPaths")
      .mockReturnValue({
        kind: "searched",
        paths: [],
        pathLimitReached: false,
        expansionLimitReached: true,
      });
    expect(searchConnections(input([]))).toMatchObject({
      kind: "cutoff_expansions",
      paths: [],
    });
    search.mockRestore();
  });

  it("この module を使うのは connections の中だけ", () => {
    const files = execFileSync("git", ["ls-files", "src", "electron"], {
      encoding: "utf8",
    })
      .split("\n")
      .filter((file) => /\.tsx?$/.test(file));
    const imports = files.flatMap((file) => {
      const source = readFileSync(file, "utf8");
      return source.includes("searchConnections") ? [file] : [];
    });
    expect(
      imports.every((file) =>
        file.startsWith("src/features/codex/connections/"),
      ),
    ).toBe(true);
  }, 30_000);

  it("6 種類の結果をそれぞれ固定する", () => {
    expect(searchConnections(input([], "missing", "d"))).toEqual({
      kind: "endpoint_unavailable",
    });
    const intermediates = Array.from({ length: 21 }, (_, i) => `m${i}`);
    const manyPaths = intermediates.flatMap((id, i) => [
      relation(`p${i}-1`, "a", id),
      relation(`p${i}-2`, id, "d"),
    ]);
    expect(
      searchConnections({
        ...input(manyPaths),
        entries: [
          ...entries,
          ...intermediates.map((id) => ({ id, projectId: "project-1" })),
        ],
      }),
    ).toMatchObject({ kind: "cutoff_paths", paths: expect.any(Array) });
    const search = vi
      .spyOn(relationPaths, "findRelationPaths")
      .mockReturnValue({
        kind: "searched",
        paths: [],
        pathLimitReached: false,
        expansionLimitReached: true,
      });
    expect(searchConnections(input([]))).toMatchObject({
      kind: "cutoff_expansions",
      paths: [],
    });
    search.mockRestore();
    expect(searchConnections(input([relation("ad", "a", "d")])).kind).toBe(
      "list",
    );
    const longRelations = Array.from({ length: 7 }, (_, index) =>
      relation(`r${index}`, `n${index}`, `n${index + 1}`),
    );
    expect(
      searchConnections({
        relations: longRelations,
        entries: Array.from({ length: 8 }, (_, i) => ({
          id: `n${i}`,
          projectId: "project-1",
        })),
        projectId: "project-1",
        startId: "n0",
        endId: "n7",
      }),
    ).toEqual({ kind: "no_path_within_limit", maxHops: 6 });
    expect(searchConnections(input([]))).toEqual({ kind: "not_connected" });
  });

  it("種類で、関係名が合う道でも途中の項目が落ちる", () => {
    const rels = [
      relation("ab", "a", "b", "wanted"),
      relation("bd", "b", "d", "wanted"),
    ];
    expect(
      searchConnections({
        ...input(rels),
        entries: entries.map((entry) =>
          entry.id === "b" ? { ...entry, type: "location" } : entry,
        ),
        filter: { names: ["wanted"], kinds: ["character"] },
      }),
    ).toEqual({ kind: "filter_zero" });
  });

  it("向きの片方だけを選ぶと反対向きの登録は通らない", () => {
    const reverseOnlyRoute = [
      relation("ba", "b", "a"),
      relation("db", "d", "b"),
    ];
    expect(
      searchConnections({
        ...input(reverseOnlyRoute),
        filter: { directions: ["forward"] },
      }),
    ).toEqual({ kind: "filter_zero" });
    const forwardOnlyRoute = [
      relation("ab", "a", "b"),
      relation("bd", "b", "d"),
    ];
    expect(
      searchConnections({
        ...input(forwardOnlyRoute),
        filter: { directions: ["reverse"] },
      }),
    ).toEqual({ kind: "filter_zero" });
  });

  it("逆向きと向きなしを選んでも対称の矢印は絞り込み無しと同じ", () => {
    const symmetric: TestRelation = {
      ...relation("ad", "a", "d"),
      directionality: "symmetric",
    };
    const relationShape = (result: ReturnType<typeof searchConnections>) =>
      result.kind === "list" ? result.paths : result;
    expect(relationShape(searchConnections(input([symmetric])))).toEqual(
      relationShape(
        searchConnections({
          ...input([symmetric]),
          filter: { directions: ["reverse", "symmetric"] },
        }),
      ),
    );
  });

  it("逆向きだけを選んでも矢印の向きは登録のまま", () => {
    const result = searchConnections({
      ...input([
        relation("ba", "b", "a", "mentor"),
        relation("db", "d", "b", "mentor"),
      ]),
      filter: { directions: ["reverse"] },
    });
    expect(result).toMatchObject({
      kind: "list",
      paths: [
        {
          entryIds: ["a", "b", "d"],
          hops: [
            { relations: [{ relationId: "ba", reversed: true }] },
            { relations: [{ relationId: "db", reversed: true }] },
          ],
        },
      ],
    });
  });

  it("分類名と分類なしを区別し、複数の分類を選べる", () => {
    const relations = [
      { ...relation("ad", "a", "d"), category: "未分類" },
      { ...relation("ab", "a", "b"), category: null },
      { ...relation("bd", "b", "d"), category: null },
      { ...relation("ac", "a", "c"), category: "同僚" },
      { ...relation("cd", "c", "d"), category: "友人" },
    ];
    const search = (categories: (string | null)[]) =>
      searchConnections({ ...input(relations), filter: { categories } });
    expect(search(["未分類"])).toMatchObject({
      kind: "list",
      paths: [{ entryIds: ["a", "d"] }],
    });
    expect(search([null])).toMatchObject({
      kind: "list",
      paths: [{ entryIds: ["a", "b", "d"] }],
    });
    expect(search(["同僚"])).toEqual({ kind: "filter_zero" });
    expect(search(["同僚", "友人"])).toMatchObject({
      kind: "list",
      paths: [{ entryIds: ["a", "c", "d"] }],
    });
    expect(search([])).toEqual(searchConnections(input(relations)));
  });

  it("記録あり・記録なし・両方で絞り込む", () => {
    const relations = [
      relation("ad", "a", "d"),
      relation("ac", "a", "c"),
      relation("cd", "c", "d"),
    ];
    const evidenceRelationIds = new Set(["ad"]);
    expect(
      searchConnections({
        ...input(relations),
        filter: { evidenceRelationIds, evidence: ["recorded"] },
      }),
    ).toMatchObject({ kind: "list", paths: [{ entryIds: ["a", "d"] }] });
    expect(
      searchConnections({
        ...input(relations),
        filter: { evidenceRelationIds, evidence: ["unrecorded"] },
      }),
    ).toMatchObject({ kind: "list", paths: [{ entryIds: ["a", "c", "d"] }] });
    expect(
      searchConnections({
        ...input(relations),
        filter: { evidenceRelationIds, evidence: ["recorded", "unrecorded"] },
      }),
    ).toMatchObject({ kind: "list" });
    expect(
      searchConnections({
        ...input([relation("ad", "a", "d")]),
        filter: { evidenceRelationIds: new Set(), evidence: ["recorded"] },
      }),
    ).toEqual({ kind: "filter_zero" });
  });

  it("前後の空白のある名前は空白を除いて照合する", () => {
    expect(
      searchConnections({
        ...input([relation("ad", "a", "d", "  mentor  ")]),
        filter: { names: ["mentor"] },
      }),
    ).toMatchObject({ kind: "list" });
  });

  it("絞り込みで 0 件は、絞り込まないと道がある時だけ", () => {
    expect(
      searchConnections({
        ...input([
          relation("ab", "a", "b", "no"),
          relation("bd", "b", "d", "no"),
        ]),
        filter: { names: ["yes"] },
      }),
    ).toEqual({ kind: "filter_zero" });
    expect(
      searchConnections({ ...input([]), filter: { names: ["yes"] } }),
    ).toEqual({ kind: "not_connected" });
  });

  it("絞り込み探索で上限に達し、未絞り込み探索が 0 本でも cutoff を返す", () => {
    const search = vi.spyOn(relationPaths, "findRelationPaths");
    search
      .mockReturnValueOnce({
        kind: "searched",
        paths: [],
        pathLimitReached: false,
        expansionLimitReached: false,
      })
      .mockReturnValueOnce({
        kind: "searched",
        paths: [],
        pathLimitReached: false,
        expansionLimitReached: true,
      });
    expect(
      searchConnections({
        ...input([relation("ad", "a", "d", "other")]),
        filter: { names: ["wanted"] },
      }),
    ).toMatchObject({ kind: "cutoff_expansions", paths: [] });
    search.mockRestore();
  });

  it("絞り込み中でも、つながりの有無は絞り込まない関係で確かめる", () => {
    const chain = Array.from({ length: 3 }, (_, index) =>
      relation(`r${index}`, `n${index}`, `n${index + 1}`, "ok"),
    );
    expect(
      searchConnections({
        relations: chain,
        entries: Array.from({ length: 4 }, (_, i) => ({
          id: `n${i}`,
          projectId: "project-1",
        })),
        projectId: "project-1",
        startId: "n0",
        endId: "n3",
        filter: { names: ["no"] },
      }),
    ).toEqual({ kind: "filter_zero" });
    const tooLong = Array.from({ length: 7 }, (_, index) =>
      relation(`long-${index}`, `n${index}`, `n${index + 1}`, "ok"),
    );
    expect(
      searchConnections({
        relations: tooLong,
        entries: Array.from({ length: 8 }, (_, i) => ({
          id: `n${i}`,
          projectId: "project-1",
        })),
        projectId: "project-1",
        startId: "n0",
        endId: "n7",
        filter: { names: ["no"] },
      }),
    ).toEqual({ kind: "no_path_within_limit", maxHops: SEARCH_LIMITS.maxHops });
  });

  it("6 段の道は出し、7 段は上限超過にする", () => {
    const relations = Array.from({ length: 7 }, (_, index) =>
      relation(`r${index}`, `n${index}`, `n${index + 1}`),
    );
    const chainEntries = Array.from({ length: 8 }, (_, i) => ({
      id: `n${i}`,
      projectId: "project-1",
    }));
    expect(
      searchConnections({
        relations: relations.slice(0, 6),
        entries: chainEntries.slice(0, 7),
        projectId: "project-1",
        startId: "n0",
        endId: "n6",
      }),
    ).toMatchObject({
      kind: "list",
      paths: [{ entryIds: ["n0", "n1", "n2", "n3", "n4", "n5", "n6"] }],
    });
    expect(
      searchConnections({
        relations,
        entries: chainEntries,
        projectId: "project-1",
        startId: "n0",
        endId: "n7",
      }),
    ).toEqual({ kind: "no_path_within_limit", maxHops: 6 });
  });
});
