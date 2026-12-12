// @vitest-environment happy-dom
import { sql } from "drizzle-orm";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { db } from "@/db/client";
import contract from "@/db/generated/schema-contract.json";
import { createBrowserMock } from "@/lib/browser-mock";
import { invoke } from "@/lib/tauri";
import { buildArchive } from "./buildArchive";
import golden from "./buildArchive.sessionTasks.golden.json";
import { DEFAULT_ZIP_EXPORT_SETTINGS } from "./types";

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(),
}));

let browser: Awaited<ReturnType<typeof createBrowserMock>>;
const input = { projectId: "p", settings: DEFAULT_ZIP_EXPORT_SETTINGS };
const tables = ["session_work_plans", "session_work_tasks", "session_work_task_links"] as const;
const run = (sql: string, params: unknown[] = []) =>
  browser.invoke("db_execute", { sql, params, method: "run" });

async function files(options = input): Promise<Record<string, string>> {
  const zip = unzipSync(await buildArchive(options));
  return Object.fromEntries(Object.entries(zip).map(([path, bytes]) => [path, strFromU8(bytes)]));
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  browser = await createBrowserMock({ allowProtectedWriterTestFixtures: true });
  vi.mocked(invoke).mockImplementation(browser.invoke);
  for (const table of tables) await run(contract.tables[table].createSql);
  await run(contract.indexes.idx_session_work_plans_scope.createSql);
  const time = "2026-01-01 00:00:00";
  await run("INSERT INTO projects (id, title, created_at) VALUES ('p', 'Project', ?)", [time]);
  await run("DELETE FROM map_boards WHERE project_id = 'p'");
  await run("INSERT INTO tree_nodes (id, project_id, node_type, title) VALUES ('s', 'p', 'scene', 'Scene')");
  await run(`INSERT INTO chat_sessions (id, project_id, node_id, created_at, updated_at)
             VALUES ('a', 'p', 's', ?, ?), ('b', 'p', NULL, ?, ?)`, [time, time, time, time]);
  await run(`INSERT INTO chat_messages (id, session_id, role, content, metadata, created_at)
             VALUES ('m', 'a', 'user', 'Message', '{"tool_calls":[{"params":{"x":1}}]}', ?)`, [time]);
  await run("INSERT INTO codex_entries (id, project_id, type, name) VALUES ('c', 'p', 'character', 'Pin')");
  await run("INSERT INTO chat_session_pinned_codex (id, session_id, codex_entry_id) VALUES ('pin', 'a', 'c')");
});

afterEach(() => {
  vi.mocked(invoke).mockReset();
  browser.close();
  vi.useRealTimers();
});

it("returns raw Drizzle rows as arrays in SELECT order", async () => {
  expect(await db.all(sql`SELECT title, id FROM projects WHERE id = ${input.projectId}`))
    .toStrictEqual([["Project", "p"]]);
});

it("keeps every file of a project without task plans byte-identical", async () => {
  expect(await files()).toStrictEqual(golden);
});
