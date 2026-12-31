import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { codexEntries } from "@/db/schema";
import { createBrowserMock } from "@/lib/browser-mock";
import { deriveColumns } from "@/features/matrix/lib/deriveColumns";
import { buildCsvString } from "@/features/matrix/lib/exportCsv";
import { setEntryTags } from "./tagApi";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@/lib/tauri", () => ({ invoke }));
vi.mock("@/lib/shell", () => ({ isElectron: () => true }));

const projectId = "default-project";
let browser: Awaited<ReturnType<typeof createBrowserMock>>;

describe("Matrix のタグ列と CSV 出力", () => {
  beforeEach(async () => {
    browser = await createBrowserMock({
      allowProtectedWriterTestFixtures: true,
    });
    invoke.mockImplementation((cmd, args) => browser.invoke(cmd, args));
    await db.run(`INSERT INTO codex_entries (id, project_id, type, name, aliases) VALUES
      ('a','default-project','lore','正常',NULL), ('b','default-project','lore','別項目','[]')`);
  });

  afterEach(() => {
    browser.close();
    invoke.mockReset();
  });

  it("タグ列の SQL NULL と JSON null で subplot の一覧を止めない", async () => {
    const onInvalidTags = vi.fn();
    const read = async () =>
      deriveColumns(
        await db.select().from(codexEntries),
        "subplot",
        [],
        false,
        { onInvalidTags },
      );
    expect(await read()).toEqual([]);
    expect(onInvalidTags).not.toHaveBeenCalled();
    await db
      .update(codexEntries)
      .set({ tagsCache: "null" })
      .where(eq(codexEntries.id, "b"));
    expect(await read()).toEqual([]);
    expect(onInvalidTags).toHaveBeenCalledTimes(1);
  });

  it.each(["codex-all", "subplot"] as const)(
    "%s で保存したタグが一覧と CSV 列に表示される",
    async (mode) => {
      await db.run(
        "INSERT INTO codex_tags (id, project_id, name) VALUES ('t','default-project','subplot')",
      );
      await setEntryTags("a", ["t"], { projectId });
      await db
        .update(codexEntries)
        .set({ tagsCache: "null" })
        .where(eq(codexEntries.id, "b"));
      const rows = await db
        .select()
        .from(codexEntries)
        .where(eq(codexEntries.projectId, projectId));
      const tagged = rows.find((entry) => entry.id === "a")!;
      expect(JSON.parse(tagged.tagsCache!)).toEqual([
        { name: "subplot", color: null },
      ]);
      const cols = deriveColumns(
        rows,
        mode,
        mode === "subplot" ? [] : ["subplot"],
        false,
      );
      expect(cols.map((col) => col.key)).toEqual(["a"]);
      expect(buildCsvString([], cols, new Map())).toBe(
        "scene_id,scene_title,正常",
      );
    },
  );
});

it("タグ配列内の有効な名前だけを使い、非配列と壊れた JSON は除外する", () => {
  const entries = [
    '["main",null,{"name":1},{"name":"hero","color":"red"}]',
    '"main hero"',
    '{"name":"main"}',
    "[",
  ].map((tagsCache, i) => ({
    id: String(i),
    name: "項目",
    type: "lore",
    tagsCache,
  }));
  const onInvalidTags = vi.fn();
  const cols = deriveColumns(entries, "codex-all", ["main", "hero"], false, {
    onInvalidTags,
  });
  expect(cols.map((col) => col.key)).toEqual(["0"]);
  expect(onInvalidTags).toHaveBeenCalledTimes(4);
});
