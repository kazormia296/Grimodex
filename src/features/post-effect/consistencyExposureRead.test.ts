import { describe, expect, it, vi } from "vitest";
import {
  listChangedEntryIds,
  readExposureInputs,
} from "./consistencyExposureRead";

const client = vi.hoisted(() => vi.fn());
vi.mock("@/db/client", async () => {
  const { createCoreReadDb } =
    await import("@/../electron/shared/readDomain/core/readDb");
  return { db: createCoreReadDb(client) };
});

function prepare(projectRows: string[][], reverse = false, included = true) {
  const phases = [
    ["a", "e", "s1", "", null, null, "always", "", "", 0],
    ["b", "e", "s2", "", null, null, null, "", "", 0],
  ];
  const tree = [
    ["s1", null, "scene", "a", null, null, reverse ? "別の題" : "題"],
    ["s2", "f", "scene", "b", "1", null, "題"],
  ];
  client
    .mockReset()
    .mockResolvedValueOnce({ rows: [["e", "mentioned"]] })
    .mockResolvedValueOnce({ rows: reverse ? phases.reverse() : phases })
    .mockResolvedValueOnce({ rows: reverse ? tree.reverse() : tree })
    .mockResolvedValueOnce({ rows: projectRows })
    .mockResolvedValueOnce({ rows: included ? [["d"]] : [] })
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [["e", "d"]] });
}

describe("readExposureInputs", () => {
  it("作品の項目と Phase、木、解決モードを読み、題名と取得順には依存しない", async () => {
    prepare([["story"]], true);
    const result = await readExposureInputs("p");
    expect(client.mock.calls[0][0]).toContain(
      'select "id", "context_mode" from "codex_entries" where "codex_entries"."project_id" = ?',
    );
    expect(client.mock.calls.map(([, params]) => params)).toEqual([
      ["p"],
      ["e"],
      ["p"],
      ["p", 1],
      ["p", 1],
      ["p"],
      ["p"],
    ]);
    expect(result.entries.get("e")).toEqual({
      contextMode: "mentioned",
      phases: [
        { id: "a", anchorNodeId: "s1", contextModeOverride: "always" },
        { id: "b", anchorNodeId: "s2", contextModeOverride: null },
      ],
    });
    expect(result.tree).toEqual([
      ["s1", null, "scene", "a", null, null],
      ["s2", "f", "scene", "b", "1", null],
    ]);
    expect(result.resolutionMode).toBe("story");
    prepare([["story"]]);
    expect(await readExposureInputs("p")).toEqual(result);
  });

  it("Phase の上書きだけに値がある詳細欄を項目に結ぶ", async () => {
    prepare([["story"]]);
    const base = await readExposureInputs("p");
    expect(client.mock.calls[4][0]).toContain('"include_in_context" = ?');
    expect(client.mock.calls[5][0]).toContain(
      '"codex_detail_values"."value" is not null',
    );
    expect(client.mock.calls[6][0]).toContain(
      '"codex_phase_detail_overrides"."value" is not null',
    );
    expect(client.mock.calls[6][0]).toContain('join "codex_entry_phases"');
    prepare([["story"]], false, false);
    const now = await readExposureInputs("p");
    expect(listChangedEntryIds(base, now, new Set(["e"]))).toEqual({
      changedIds: new Set(["e"]),
      excludedCount: 1,
    });
  });

  it.each([
    "codex_detail_definitions",
    "codex_detail_values",
    "codex_phase_detail_overrides",
  ])("%s の読みの失敗を返す", async (table) => {
    client.mockReset().mockImplementation(async (sql: string) => {
      if (sql.includes(table)) throw new Error("detail read");
      return { rows: sql.includes('from "projects"') ? [["reading"]] : [] };
    });
    await expect(readExposureInputs("p")).rejects.toMatchObject({
      cause: new Error("detail read"),
    });
  });

  it("作品の行がない場合は失敗する", async () => {
    prepare([]);
    await expect(readExposureInputs("p")).rejects.toThrow("Project not found");
  });
});
