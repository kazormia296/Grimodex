// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore sql.js/dist/sql-asm.js has no dedicated type declarations
import initSqlJs from "sql.js/dist/sql-asm.js";
import { createBrowserMock, type PersistentBrowserMock } from "./browser-mock";

describe("BrowserMock scene_ref migration", () => {
  let mock: PersistentBrowserMock | undefined;
  afterEach(() => mock?.close());

  it("adds the missing final column and canonical trigger idempotently", async () => {
    const canonical = await createBrowserMock();
    const SQL = await initSqlJs();
    const old = new SQL.Database(canonical.exportDatabase());
    canonical.close();
    old.run(
      "INSERT INTO change_events (project_id, scene_id, domain, op_type, payload, session_id, sequence, timestamp, prev_hash, hash) VALUES ('default-project', NULL, 'editor', 'step', '{}', 'old', 1, 1, '0', 'old')",
    );
    old.run("DROP TRIGGER change_events_scene_ref_capture");
    old.run("ALTER TABLE change_events DROP COLUMN scene_ref");
    const oldBytes = old.export();
    old.close();

    let dirtyEvents = 0;
    mock = await createBrowserMock({
      databaseBytes: oldBytes,
      allowProtectedWriterTestFixtures: true,
      onDatabaseDirty: () => {
        dirtyEvents += 1;
      },
    });
    const execute = async (sql: string) =>
      mock!.invoke<{ rows: Record<string, unknown>[] }>("db_execute", {
        sql,
        params: [],
        method: "all",
      });
    expect(
      (await execute("PRAGMA table_info(change_events)")).rows.at(-1)?.name,
    ).toBe("scene_ref");
    expect(
      (
        await execute(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'change_events_scene_ref_capture'",
        )
      ).rows,
    ).toHaveLength(1);
    expect(
      (await execute("SELECT scene_ref FROM change_events WHERE sequence = 1"))
        .rows,
    ).toEqual([{ scene_ref: null }]);
    expect(dirtyEvents).toBeGreaterThanOrEqual(2);

    await execute(
      "INSERT INTO tree_nodes (id, project_id, node_type) VALUES ('gone', 'default-project', 'scene')",
    );
    await execute(
      "INSERT INTO change_events (project_id, scene_id, domain, op_type, payload, session_id, sequence, timestamp, prev_hash, hash) VALUES ('default-project', 'gone', 'editor', 'step', '{}', 's', 2, 2, '0', 'h')",
    );
    await execute("DELETE FROM tree_nodes WHERE id = 'gone'");
    expect(
      (
        await execute(
          "SELECT scene_id, scene_ref FROM change_events WHERE sequence = 2",
        )
      ).rows,
    ).toEqual([{ scene_id: null, scene_ref: "gone" }]);

    const migratedBytes = mock.exportDatabase();
    mock.close();
    dirtyEvents = 0;
    mock = await createBrowserMock({
      databaseBytes: migratedBytes,
      allowProtectedWriterTestFixtures: true,
      onDatabaseDirty: () => {
        dirtyEvents += 1;
      },
    });
    expect(
      (await execute("PRAGMA table_info(change_events)")).rows.at(-1)?.name,
    ).toBe("scene_ref");
    expect(
      (
        await execute(
          "SELECT scene_id, scene_ref FROM change_events WHERE sequence = 2",
        )
      ).rows,
    ).toEqual([{ scene_id: null, scene_ref: "gone" }]);
    expect(dirtyEvents).toBe(0);
  });
});
