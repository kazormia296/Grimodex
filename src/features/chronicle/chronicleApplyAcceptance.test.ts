import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { getTableColumns } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkReadSql } from "@/../electron/shared/mastraRead/sql";
import { MAIN_READ_TABLE_SET } from "@/../electron/shared/mastraRead/tables";
import { readEvents } from "@/../electron/shared/readDomain/core/chronicleReaders";
import { createCoreReadDb } from "@/../electron/shared/readDomain/core/readDb";
import { events } from "@/../electron/shared/readDomain/db/schema";
import { findTwoPlacesConflicts, twoPlacesEventIds } from "./twoPlaces";

const projectId = "chronicle-apply";
let dir: string;
let sqlite: DatabaseSync;
let rows: Awaited<ReturnType<typeof readEvents>>;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "chronicle-apply-"));
  const path = join(dir, "fixture.db");
  const fixture = readFileSync(
    "src-tauri/crates/grimodex-db/tests/support/nir1-multi-window-cold.db.gz",
  );
  writeFileSync(path, gunzipSync(fixture));
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  sqlite = new DatabaseSync(path);
  sqlite
    .prepare("INSERT INTO projects (id, title) VALUES (?, 'Project')")
    .run(projectId);
  sqlite.exec(`ALTER TABLE events ADD COLUMN author_reveal_scene_id TEXT
    REFERENCES tree_nodes(id) ON DELETE SET NULL;
  ALTER TABLE events ADD COLUMN date_origin TEXT
    CHECK (date_origin IS NULL OR date_origin = 'app-provisional')`);
  const columns = sqlite.prepare("PRAGMA table_info(events)").all();
  expect(new Set(columns.map((c) => c.name))).toEqual(
    new Set(Object.values(getTableColumns(events)).map((c) => c.name)),
  );

  const entry = sqlite.prepare(`INSERT INTO codex_entries
    (id, project_id, type, name, version, created_at, updated_at)
    VALUES (?, ?, ?, ?, 0, 't', 't')`);
  entry.run("person-1", projectId, "character", "Person");
  entry.run("person-2", projectId, "character", "Other");
  entry.run("place-1", projectId, "location", "Port");
  entry.run("place-2", projectId, "location", "Park");

  const event = sqlite.prepare(`INSERT INTO events
    (id, project_id, ordinal, primary_codex_id, location_codex_id, start_time, end_time,
     start_granularity, end_granularity, precision, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 15, 16, 'day', 'day', ?, 't', 't')`);
  // 最初の二件は Rust の apply_commit_records_event_fields_and_dependencies と同じ値。
  event.run("event-a", projectId, "a0", "person-1", "place-1", "exact");
  event.run("event-b", projectId, "a1", "person-1", "place-2", "exact");
  event.run("unassigned-a", projectId, "a2", null, "place-1", "exact");
  event.run("unassigned-b", projectId, "a3", null, "place-2", "exact");
  event.run("unknown-a", projectId, "a4", "person-1", "place-1", "unknown");
  event.run("unknown-b", projectId, "a5", "person-1", "place-2", "unknown");
  event.run("same-place-a", projectId, "a6", "person-2", "place-1", "exact");
  event.run("same-place-b", projectId, "a7", "person-2", "place-1", "exact");

  const db = createCoreReadDb(async (sql, params, method) => {
    const checked = checkReadSql(sql, MAIN_READ_TABLE_SET);
    if (!checked.ok) throw new Error(`refused: ${checked.code}`);
    if (method !== "all" && method !== "values") {
      throw new Error(`method ${method}`);
    }
    const result = sqlite.prepare(sql).all(...(params as SQLInputValue[]));
    return { rows: result.map((row) => Object.values(row)) };
  });
  rows = await readEvents(db, projectId);
});

afterAll(() => {
  sqlite?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("取り込んだ出来事の人物と場所", () => {
  it("同じ人物が同じ日に別の場所にいる二件を ID 順で示す", () => {
    // 逆順で渡して、製品側の ID 順の並べ替えを確かめる。
    const conflicts = findTwoPlacesConflicts({
      events: rows.slice(0, 2).reverse(),
    });
    expect(conflicts).toEqual([
      {
        eventA: "event-a",
        eventB: "event-b",
        codexId: "person-1",
        locationA: "place-1",
        locationB: "place-2",
      },
    ]);
    expect(twoPlacesEventIds(conflicts)).toEqual(
      new Set(["event-a", "event-b"]),
    );
  });

  it("人物が未指定、日付の精度が不明、場所が同じ場合は矛盾に含めない", () => {
    expect(rows).toHaveLength(8);
    const conflicts = findTwoPlacesConflicts({ events: rows });
    expect(conflicts).toMatchObject([{ eventA: "event-a", eventB: "event-b" }]);
  });
});
