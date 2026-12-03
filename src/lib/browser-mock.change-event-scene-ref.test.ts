// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";

import { createBrowserMock, type PersistentBrowserMock } from "./browser-mock";

// HSR/1 T1: the capture trigger of the generated schema also runs on sql.js.
describe("change_events scene reference on sql.js", () => {
  let mock: PersistentBrowserMock | undefined;

  afterEach(() => mock?.close());

  it("keeps the id of a deleted scene in scene_ref", async () => {
    const db = await createBrowserMock({
      allowProtectedWriterTestFixtures: true,
    });
    mock = db;
    const execute = (sql: string, method: "run" | "all" = "run") =>
      db.invoke<{ rows: Record<string, unknown>[] }>("db_execute", {
        sql,
        params: [],
        method,
      });

    await execute(
      "INSERT INTO tree_nodes (id, project_id, node_type) VALUES ('s1', 'default-project', 'scene')",
    );
    await execute(
      `INSERT INTO change_events (project_id, scene_id, domain, op_type, payload,
         session_id, sequence, timestamp, prev_hash, hash, event_uid)
       VALUES ('default-project', 's1', 'editor', 'step', '{}', 'session', 1, 1, '0', 'h', 'e1')`,
    );
    await execute("DELETE FROM tree_nodes WHERE id = 's1'");

    const { rows } = await execute(
      "SELECT scene_id, scene_ref FROM change_events WHERE event_uid = 'e1'",
      "all",
    );
    expect(rows).toEqual([{ scene_id: null, scene_ref: "s1" }]);
  });
});
