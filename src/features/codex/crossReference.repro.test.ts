import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { codexEntries } from "@/db/schema";
import { createBrowserMock } from "@/lib/browser-mock";
import { buildCrossReferenceReportForProject } from "./crossReference";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@/lib/tauri", () => ({ invoke }));
vi.mock("@/lib/shell", () => ({ isElectron: () => true }));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "default-project",
}));
vi.mock("./api", () => import("./codexMatchTargets"));
vi.mock("./mentionRescanQueue", () => ({}));
vi.mock("./bodyMentionIndexState", () => ({}));
vi.mock("@/features/tree/api", () => ({
  loadSceneContents: async () =>
    new Map([
      [
        "s",
        JSON.stringify({
          type: "doc",
          content: [
            { type: "paragraph", content: [{ type: "text", text: "正常" }] },
          ],
        }),
      ],
    ]),
}));

const projectId = "default-project";
let browser: Awaited<ReturnType<typeof createBrowserMock>>;

describe("Codex の参照一覧", () => {
  beforeEach(async () => {
    browser = await createBrowserMock({
      allowProtectedWriterTestFixtures: true,
    });
    invoke.mockImplementation((cmd, args) => {
      if (cmd === "codex_rebuild_matcher") return Promise.resolve("key");
      if (cmd === "codex_match_text")
        return Promise.resolve([{ entryId: "a", from: 0, to: 2 }]);
      return browser.invoke(cmd, args);
    });
    await db.run(`INSERT INTO codex_entries (id, project_id, type, name, aliases) VALUES
      ('a','default-project','lore','正常',NULL), ('b','default-project','lore','別項目','[]')`);
    await db.run(
      "INSERT INTO tree_nodes (id, project_id, node_type) VALUES ('s','default-project','scene')",
    );
  });
  afterEach(() => {
    browser.close();
    invoke.mockReset();
  });

  it("一件の除外別名の破損で別項目の参照一覧まで失わない", async () => {
    const read = () => buildCrossReferenceReportForProject(projectId);
    expect((await read())[0]?.entryId).toBe("a");
    await db
      .update(codexEntries)
      .set({ excludedAliases: "[" })
      .where(eq(codexEntries.id, "b"));
    const report = await read();
    expect(report[0]?.entryId).toBe("a");
    expect(report[1]).toMatchObject({ entryId: "b", unavailable: true });
  });

  it("文字列配列でない項目を照合に渡さず、未登場と未集計を区別する", async () => {
    await db
      .update(codexEntries)
      .set({ aliases: '["別名"]', excludedAliases: '["除外"]' })
      .where(eq(codexEntries.id, "a"));
    await db.run(`INSERT INTO codex_entries (id, project_id, name, aliases, excluded_aliases) VALUES
      ('c','default-project','項目C','["別名",1]',NULL),
      ('d','default-project','項目D',NULL,'null'),
      ('e','default-project','項目E',NULL,'["除外",false]')`);
    const report = await buildCrossReferenceReportForProject(projectId);
    expect(invoke).toHaveBeenCalledWith("codex_rebuild_matcher", {
      entries: [
        expect.objectContaining({
          id: "a",
          aliases: ["別名"],
          excludedAliases: ["除外"],
        }),
        expect.objectContaining({ id: "b", aliases: [], excludedAliases: [] }),
      ],
    });
    expect(report.find((row) => row.entryId === "a")?.scenes).toMatchObject([
      { sceneId: "s", count: 1 },
    ]);
    expect(report.find((row) => row.entryId === "b")?.scenes).toEqual([]);
    expect(
      report
        .filter((row) => row.unavailable)
        .map((row) => row.entryId)
        .sort(),
    ).toEqual(["c", "d", "e"]);
  });

  it("全項目を保留した場合は空の照合器を作らない", async () => {
    await db.update(codexEntries).set({ aliases: "[" });
    const report = await buildCrossReferenceReportForProject(projectId);
    expect(report).toHaveLength(2);
    expect(report.every((row) => row.unavailable)).toBe(true);
    expect(invoke).not.toHaveBeenCalledWith(
      "codex_rebuild_matcher",
      expect.anything(),
    );
    expect(invoke).not.toHaveBeenCalledWith(
      "codex_match_text",
      expect.anything(),
    );
  });
});
