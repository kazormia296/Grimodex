// @vitest-environment happy-dom
import { expect, it } from "vitest";
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore sql.js/dist/sql-asm.js has no dedicated type declarations
import initSqlJs from "sql.js/dist/sql-asm.js";
import { readEvents } from "../../electron/shared/readDomain/core/chronicleReaders";
import { createCoreReadDb } from "../../electron/shared/readDomain/core/readDb";
import { createBrowserMock, type PersistentBrowserMock } from "./browser-mock";

async function rows(
  mock: PersistentBrowserMock,
  sql: string,
  params: unknown[] = [],
) {
  return (
    await mock.invoke<{ rows: Record<string, unknown>[] }>("db_execute", {
      sql,
      params,
      method: "all",
    })
  ).rows;
}

async function expectNativeTablesAbsent(mock: PersistentBrowserMock) {
  expect(
    await rows(
      mock,
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
        'narrative_author_orders', 'narrative_codex_context_texts', 'narrative_codex_context_clear_marks'
      )`,
    ),
  ).toEqual([]);
}

it("migrates_event_date_origin_without_creating_native_tables", async () => {
  const fresh = await createBrowserMock();
  const SQL = await initSqlJs();
  const old = new SQL.Database(fresh.exportDatabase());
  let databaseBytes: Uint8Array;
  try {
    await expectNativeTablesAbsent(fresh);
    old.run("DROP TABLE IF EXISTS narrative_author_orders");
    old.run("ALTER TABLE events DROP COLUMN date_origin");
    old.run(
      "INSERT INTO events (id, project_id, title) VALUES ('old', 'default-project', 'existing')",
    );
    databaseBytes = old.export();
  } finally {
    fresh.close();
    old.close();
  }

  const migrated = await createBrowserMock({ databaseBytes });
  try {
    await expectNativeTablesAbsent(migrated);
    const db = createCoreReadDb(async (sql, params) => ({
      rows: (await rows(migrated, sql, params)).map((row) =>
        Object.values(row),
      ),
    }));
    const event = (await readEvents(db, "default-project")).find(
      (row) => row.id === "old",
    );
    expect(event?.title).toBe("existing");
    expect(event).not.toHaveProperty("dateOrigin");
    expect(
      await rows(migrated, "SELECT date_origin FROM events WHERE id = 'old'"),
    ).toEqual([{ date_origin: null }]);
  } finally {
    migrated.close();
  }
});
