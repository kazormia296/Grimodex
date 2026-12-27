// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createBrowserMock, type PersistentBrowserMock } from "./browser-mock";

const projectId = "phase-project";
const sessionId = "phase-session";
const snapshotId = "phase-snapshot";
const phaseId = "phase";
const entryId = "owner";
type Row = Record<string, unknown>;

describe("browser mock: phase versions after project restore", () => {
  let mock: PersistentBrowserMock;

  async function sql(statement: string, method = "all"): Promise<Row[]> {
    const result = await mock.invoke<{ rows: Row[] }>("db_execute", {
      sql: statement,
      params: [],
      method,
    });
    return result.rows;
  }

  function write(operation: string, fields: Row, command = "codex_mutate") {
    const requestId = crypto.randomUUID();
    // 再生では画面と同じく undoJournalId キーを補わない。
    const forward = fields.origin !== "undo" && fields.origin !== "redo";
    return mock.invoke<{ version: number; maintenanceTransactionId: string }>(
      command,
      {
        payload: {
          operation,
          projectId,
          sessionId,
          phaseId,
          requestId,
          eventUid: requestId,
          ...(forward
            ? {
                origin: "human",
                originalTransactionId: null,
                undoJournalId: null,
              }
            : {}),
          ...fields,
        },
      },
    );
  }

  function mutate(operation: string, fields: Row) {
    return write(
      operation,
      { origin: "ai-apply", ...fields },
      "agent_codex_mutate",
    );
  }

  function update(baseVersion: number) {
    return mutate("phase.update", {
      baseVersion,
      label: `Edit ${baseVersion}`,
    });
  }

  async function version() {
    const [row] = await sql(
      "SELECT version FROM codex_entry_phases WHERE id = 'phase'",
    );
    return row.version;
  }

  beforeEach(async () => {
    mock = await createBrowserMock({ allowProtectedWriterTestFixtures: true });
    await sql(
      `INSERT INTO projects (id, title) VALUES ('${projectId}', 'Project')`,
      "run",
    );
    await sql(
      `INSERT INTO codex_entries (id, project_id, type, name)
       VALUES ('${entryId}', '${projectId}', 'character', 'Owner')`,
      "run",
    );
    await mutate("phase.create", { entryId, label: "First", version: 1 });
  });

  afterEach(() => mock.close());

  async function snapshot() {
    const codexRows = await sql(
      `SELECT '${snapshotId}' AS snapshot_id, id AS entry_id, type, name, parent_id,
              aliases, excluded_aliases, summary, icon, context_mode, children_budget,
              notes, NULL AS body_version_id, created_at, updated_at
       FROM codex_entries WHERE project_id = '${projectId}'`,
    );
    await mock.invoke("project_snapshot_create", {
      payload: {
        projectId,
        snapshotId,
        name: "Snapshot",
        createdAt: "2026-08-23T00:00:00Z",
        treeRows: [],
        codexRows,
        snippetRows: [],
        versionIds: [],
      },
    });
  }

  async function restore() {
    expect(
      await sql(
        `SELECT event_id FROM narrative_change_object_heads
       WHERE project_id = '${projectId}' AND json_extract(object_identity, '$.kind') = 'codex-phase'
         AND json_extract(object_identity, '$.phaseId') = '${phaseId}'`,
      ),
    ).toHaveLength(1);
    const scopes = ["codex"];
    const { auxRows } = await mock.invoke<{
      auxRows: { scope: string; payloadJson: string }[];
    }>("project_snapshot_restore_context", { projectId, snapshotId, scopes });
    const [row] = await sql(
      `SELECT entry_id AS id, '${projectId}' AS project_id, type, name, parent_id,
              aliases, excluded_aliases, summary, icon, context_mode, children_budget,
              notes, '{}' AS content, NULL AS tags_cache, NULL AS source_chat_message_id,
              created_at, updated_at FROM project_snapshot_codex_entries
       WHERE snapshot_id = '${snapshotId}'`,
    );
    const inserts = [{ table: "codex_entries", mode: "insert", row }];
    for (const { scope, payloadJson } of auxRows) {
      const { rows } = JSON.parse(payloadJson) as { rows: Row[] };
      const mode = scope === "codex_types" ? "replace" : "insert";
      for (const row of rows) inserts.push({ table: scope, mode, row });
    }
    const result = await mock.invoke<{ noOp: boolean }>(
      "project_snapshot_apply_restore",
      {
        payload: {
          requestId: crypto.randomUUID(),
          projectId,
          snapshotId,
          sessionId,
          scopes,
          inserts,
        },
      },
    );
    return result.noOp;
  }

  async function receipt(
    operation: string,
    fields: Row,
    expectedVersion: number,
  ) {
    const result = await write(operation, fields);
    expect(result.version).toBe(expectedVersion);
    expect(result.maintenanceTransactionId).toEqual(expect.any(String));
    const rows = await sql(
      `SELECT t.id, t.cause_kind, t.original_transaction_id, t.undo_journal_id,
              c.domain, c.entity_id, c.op_type
         FROM narrative_change_transactions t JOIN change_events c
           ON c.project_id = t.project_id AND c.event_uid = t.source_change_event_uid
        WHERE t.project_id = '${projectId}' ORDER BY t.source_change_event_sequence DESC LIMIT 1`,
    );
    expect(rows[0]).toMatchObject({
      id: result.maintenanceTransactionId,
      cause_kind: fields.origin ?? "forward",
      original_transaction_id: fields.originalTransactionId ?? null,
      ...(fields.origin ? { undo_journal_id: null } : {}),
      domain: "codex",
      entity_id: fields.phaseId ?? phaseId,
      op_type: operation,
    });
    return result.maintenanceTransactionId;
  }

  it("作成の Undo・Redo は元の作成を指し、版と受領を返す", async () => {
    const create = { phaseId: "new", entryId, version: 0 };
    const originalTransactionId = await receipt("phase.create", create, 0);
    await receipt(
      "phase.delete",
      {
        phaseId: "new",
        expectedVersion: 0,
        origin: "undo",
        originalTransactionId,
      },
      0,
    );
    await receipt(
      "phase.create",
      {
        ...create,
        version: 10,
        origin: "redo",
        originalTransactionId,
      },
      10,
    );
  });

  it("概要更新の Undo・Redo は元の更新を指し、版と受領を返し、日誌を増やさない", async () => {
    const originalTransactionId = await receipt(
      "phase.update",
      {
        baseVersion: 1,
        summaryOverride: "After",
      },
      2,
    );
    await receipt(
      "phase.update",
      {
        baseVersion: 2,
        summaryOverride: null,
        origin: "undo",
        originalTransactionId,
      },
      3,
    );
    await receipt(
      "phase.update",
      {
        baseVersion: 3,
        summaryOverride: "After",
        origin: "redo",
        originalTransactionId,
      },
      4,
    );
    expect(await sql("SELECT id FROM undo_journal")).toHaveLength(1);
    expect(await version()).toBe(4);
  });

  it("削除の Undo・Redo は元の削除を指し、版と受領を返す", async () => {
    const originalTransactionId = await receipt(
      "phase.delete",
      { expectedVersion: 1 },
      0,
    );
    await receipt(
      "phase.create",
      {
        entryId,
        version: 10,
        origin: "undo",
        originalTransactionId,
      },
      10,
    );
    await receipt(
      "phase.delete",
      {
        expectedVersion: 10,
        origin: "redo",
        originalTransactionId,
      },
      0,
    );
  });

  it("再生の作り直しは直近の削除版を超える指定だけを受ける", async () => {
    const deleted = await write("phase.delete", { expectedVersion: 1 });
    const undo = {
      entryId,
      origin: "undo",
      originalTransactionId: deleted.maintenanceTransactionId,
    };
    await write("phase.create", { ...undo, version: 10 });
    await write("phase.delete", { expectedVersion: 10 });
    for (const next of [9, 10, undefined, "11"]) {
      await expect(
        write("phase.create", { ...undo, version: next }),
      ).rejects.toThrow("version conflict");
    }
    await write("phase.create", { ...undo, version: 11 });
    expect(await version()).toBe(11);
    await expect(
      write("phase.create", { ...undo, version: 12 }),
    ).rejects.toThrow("version conflict");
  });

  it("作成の概要は空文字と null を区別する", async () => {
    await write("phase.create", {
      entryId,
      phaseId: "empty",
      summaryOverride: "",
    });
    await write("phase.create", {
      entryId,
      phaseId: "inherit",
      summaryOverride: null,
    });
    expect(
      await sql(
        "SELECT summary_override FROM codex_entry_phases WHERE id != 'phase' ORDER BY id",
      ),
    ).toEqual([{ summary_override: "" }, { summary_override: null }]);
  });

  it("元の操作・段階・概要の変更経路が合わない再生を拒む", async () => {
    const renamed = await write("phase.update", {
      baseVersion: 1,
      label: "New",
    });
    const originalTransactionId = renamed.maintenanceTransactionId;
    const undo = { origin: "undo", originalTransactionId };
    await expect(
      write("phase.delete", { ...undo, expectedVersion: 2 }),
    ).rejects.toThrow("forward phase operation");
    await expect(
      write("phase.update", { ...undo, baseVersion: 2, summaryOverride: null }),
    ).rejects.toThrow("/summaryOverride");
    await write("phase.create", { entryId, phaseId: "other" });
    await expect(
      write("phase.update", {
        ...undo,
        phaseId: "other",
        baseVersion: 0,
        label: "First",
      }),
    ).rejects.toThrow("same project entity");
    await expect(
      write("phase.update", { origin: "undo", baseVersion: 2, label: "First" }),
    ).rejects.toThrow("originalTransactionId");
    expect(await version()).toBe(2);
  });

  it("再生元の取引は通常更新には使えず、再送時も差し替えられない", async () => {
    const forward = await write("phase.update", {
      baseVersion: 1,
      label: "New",
    });
    const originalTransactionId = forward.maintenanceTransactionId;
    const patch = { baseVersion: 2, label: "First", originalTransactionId };
    await expect(write("phase.update", patch)).rejects.toThrow(
      "originalTransactionId",
    );
    const undo = { ...patch, origin: "undo", requestId: crypto.randomUUID() };
    const result = await write("phase.update", undo);
    await expect(
      write("phase.update", { ...undo, undoJournalId: "temporary" }),
    ).resolves.toEqual(result);
    await expect(
      write("phase.update", { ...undo, originalTransactionId: "other" }),
    ).rejects.toThrow("CODEX_MUTATION_REQUEST_CONFLICT");
  });

  it("再生元より新しい復元があれば版の照合より先に拒む", async () => {
    await snapshot();
    const forward = await write("phase.update", {
      baseVersion: 1,
      label: "New",
    });
    expect(await restore()).toBe(false);
    await expect(
      write("phase.update", {
        baseVersion: 2,
        label: "First",
        origin: "undo",
        originalTransactionId: forward.maintenanceTransactionId,
      }),
    ).rejects.toThrow("REPLAY_SUPERSEDED_BY_RESTORE");
  });

  it("agent は再生と片方だけの来歴を拒む", async () => {
    const forward = await write("phase.update", {
      baseVersion: 1,
      label: "New",
    });
    const originalTransactionId = forward.maintenanceTransactionId;
    const [journal] = await sql("SELECT id FROM undo_journal");
    const undoJournalId = journal.id;
    for (const fields of [
      { origin: "undo", originalTransactionId },
      { origin: "redo", originalTransactionId, undoJournalId },
      { originalTransactionId },
      { undoJournalId },
    ]) {
      await expect(
        mutate("phase.update", { ...fields, baseVersion: 2, label: "First" }),
      ).rejects.toThrow("agent_codex_mutate");
    }
    expect(await version()).toBe(2);
  });

  it("再作成が返す版で直後の保存ができる", async () => {
    await update(1);
    await update(2);
    await mutate("phase.delete", { expectedVersion: 3 });
    const reply = await mutate("phase.create", { entryId, version: 2 });
    const written = await version();
    expect(written).toBeGreaterThan(3);
    expect(reply).toMatchObject({ version: written });
    await update(Number(written));
    expect(await version()).toBe(Number(written) + 1);
  });

  it("restore_advances_phase_version_past_recorded_history", async () => {
    await update(1);
    expect(await version()).toBe(2);
    await snapshot();
    for (let base = 2; base < 5; base++) await update(base);
    expect(await version()).toBe(5);
    expect(await restore()).toBe(false);
    expect(await version()).toBe(6);
    await expect(update(2)).rejects.toThrow("phase version conflict");
    await expect(
      mutate("phase.delete", { expectedVersion: 2 }),
    ).rejects.toThrow("phase 'phase' version conflict");
  });

  async function restoreWithUnchangedPhase() {
    await snapshot();
    await sql(
      "UPDATE codex_entry_phases SET version = 4 WHERE id = 'phase'",
      "run",
    );
    await mutate("phase.create", { entryId, phaseId: "other", label: "Other" });
    expect(await restore()).toBe(false);
  }

  it("restore_keeps_phase_version_when_row_is_unchanged", async () => {
    await restoreWithUnchangedPhase();
    expect(await version()).toBe(4);
  });

  it("repeated_restore_of_same_snapshot_is_a_no_op", async () => {
    await restoreWithUnchangedPhase();
    const first = await version();
    expect(await restore()).toBe(true);
    expect(await version()).toBe(first);
    expect(first).toBe(4);
  });

  it("restore_of_deleted_phase_does_not_reuse_recorded_versions", async () => {
    await snapshot();
    await update(1);
    await update(2);
    await mutate("phase.delete", { expectedVersion: 3 });
    await sql(
      `UPDATE narrative_change_events SET before_version = 50
       WHERE project_id = '${projectId}' AND mutation_kind = 'delete'
         AND before_version = 3 AND after_version IS NULL`,
      "run",
    );
    expect(await restore()).toBe(false);
    expect(await version()).toBe(51);
  });
});
