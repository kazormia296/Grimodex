import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "sql.js";
import { getCurrentProjectId } from "@/features/project/projectStore";
import {
  loadAllProposedProse,
  loadLatestProposedProse,
  loadProposedProseById,
} from "./prose";

vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: vi.fn(() => "p1"),
}));

let sqlite: Database;
vi.mock("@/db/client", async () => {
  const { drizzle } = await import("drizzle-orm/sqlite-proxy");
  const schema = await import("@/db/schema");
  const db = drizzle(
    async (sql, params, method) => {
      const rows = sqlite.exec(sql, params)[0]?.values ?? [];
      return { rows: method === "get" ? (rows[0] ?? []) : rows };
    },
    { schema },
  );
  return { db };
});

const scope = { projectId: "p1", sceneId: "s1" };

beforeEach(async () => {
  const initSqlJs = (await import("sql.js/dist/sql-asm.js")).default;
  const SQL = await initSqlJs();
  sqlite = new SQL.Database();
  sqlite.run(`
    CREATE TABLE prose_staging (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      scene_id TEXT NOT NULL REFERENCES tree_nodes(id) ON DELETE CASCADE,
      proposed_content TEXT NOT NULL,
      base_version INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed','accepted','discarded')),
      source_surface TEXT NOT NULL,
      source_session_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO prose_staging
      (id, project_id, scene_id, proposed_content, base_version, status, source_surface, created_at)
    VALUES
      ('older', 'p1', 's1', '{"mode":"insert","text":"first"}', 4, 'proposed', 'mcp', '2026-01-01'),
      ('newer', 'p1', 's1', 'second', 5, 'proposed', 'mcp', '2026-01-02'),
      ('other-project', 'p2', 's1', 'a', 1, 'proposed', 'mcp', '2026-01-03'),
      ('other-scene', 'p1', 's2', 'b', 1, 'proposed', 'mcp', '2026-01-03'),
      ('accepted', 'p1', 's1', 'c', 1, 'accepted', 'mcp', '2026-01-03'),
      ('discarded', 'p1', 's1', 'd', 1, 'discarded', 'mcp', '2026-01-03');
  `);
});

afterEach(() => sqlite.close());

describe("loadProposedProseById", () => {
  it("現在の作品を読まず、同じ場面の最新でない指定行を返す", async () => {
    vi.mocked(getCurrentProjectId).mockClear();
    await expect(loadProposedProseById("older", scope)).resolves.toMatchObject({
      stagingId: "older",
      sceneId: "s1",
      mode: "insert",
      text: "first",
      baseVersion: 4,
    });
    expect(getCurrentProjectId).not.toHaveBeenCalled();
  });

  it.each(["other-project", "other-scene", "accepted", "discarded", "missing"])(
    "%s はほかの提案で代用せず null を返す",
    async (id) => {
      await expect(loadProposedProseById(id, scope)).resolves.toBeNull();
    },
  );

  it("読み取りの失敗は null にせず reject する", async () => {
    sqlite.run("DROP TABLE prose_staging");
    await expect(loadProposedProseById("older", scope)).rejects.toThrow(
      /prose_staging/,
    );
  });
});

it.each([
  ["mcp", "session-1"],
  ["in-app-agent", "session-2"],
  ["mcp", null],
  ["", ""],
  ["unknown-surface", " session-3 "],
])(
  "3 つの取得口が出所 (%s, %s) をそのまま返す",
  async (sourceSurface, sourceSessionId) => {
    sqlite.run(
      `INSERT INTO prose_staging
      (id, project_id, scene_id, proposed_content, base_version, source_surface, source_session_id, created_at)
     VALUES ('target', 'p1', 's1', 'third', 6, ?, ?, '2026-01-04')`,
      [sourceSurface, sourceSessionId],
    );
    const expected = { stagingId: "target", sourceSurface, sourceSessionId };
    expect
      .soft(await loadLatestProposedProse(scope.sceneId))
      .toMatchObject(expected);
    expect
      .soft(await loadAllProposedProse(scope.projectId))
      .toContainEqual(expect.objectContaining(expected));
    expect(await loadProposedProseById("target", scope)).toMatchObject(
      expected,
    );
  },
);
