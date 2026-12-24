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
const relation = (
  id: string,
  fromCodexId: string,
  toCodexId: string,
): RelationPathRow => ({
  id,
  fromCodexId,
  toCodexId,
  directionality: "directed",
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
    expect(
      searchConnections(
        input([relation("ab", "a", "x"), relation("xd", "x", "d")]),
      ),
    ).toMatchObject({
      kind: "list",
      paths: [{ entryIds: ["a", "x", "d"] }],
    });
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
    expect(
      searchConnections({
        ...input(manyPaths),
        entries: [
          ...entries,
          ...intermediates.map((id) => ({ id, projectId: "project-1" })),
        ],
      }).kind,
    ).toBe("cutoff_paths");

    const search = vi
      .spyOn(relationPaths, "findRelationPaths")
      .mockReturnValue({
        kind: "searched",
        paths: [],
        pathLimitReached: false,
        expansionLimitReached: true,
      });
    expect(searchConnections(input([]))).toEqual({ kind: "cutoff_expansions" });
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
      }).kind,
    ).toBe("cutoff_paths");
    const search = vi
      .spyOn(relationPaths, "findRelationPaths")
      .mockReturnValue({
        kind: "searched",
        paths: [],
        pathLimitReached: false,
        expansionLimitReached: true,
      });
    expect(searchConnections(input([]))).toEqual({ kind: "cutoff_expansions" });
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
});
