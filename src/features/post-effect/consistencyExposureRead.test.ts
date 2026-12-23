import { describe, expect, it, vi } from "vitest";
import { readExposureInputs } from "./consistencyExposureRead";

const client = vi.hoisted(() => vi.fn());
vi.mock("@/db/client", async () => {
  const { createCoreReadDb } =
    await import("@/../electron/shared/readDomain/core/readDb");
  return { db: createCoreReadDb(client) };
});

function prepare(projectRows: string[][], reverse = false) {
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
    .mockResolvedValueOnce({ rows: projectRows });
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

  it("作品の行がない場合は失敗する", async () => {
    prepare([]);
    await expect(readExposureInputs("p")).rejects.toThrow("Project not found");
  });
});
