import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { getTableColumns, getTableName } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import {
  changeEvents,
  codexEntries,
  codexTypes,
  projects,
  projectSettings,
} from "@/db/schema";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import "@/application/composition/runtimeStoreComposition";
import { useCodexStore } from "@/features/codex/codexStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

/**
 * 実の SQLite（in-memory）を使う codex の試験の fixture。
 *
 * 境界の差し替えは `window.grimodex.invoke` だけ。db_execute は実の SQL を実行し、
 * codex_update は版を照合する fixture で代える。native の規則（送られた欄だけを SET し、
 * 版が一致した時だけ version を 1 進める）は src-tauri/crates/grimodex-db/src/agent_writes.rs
 * の patch_codex_entry と同じ。feed は回さない。別の書込みは externalWrite で行だけを進める。
 */

// node:sqlite は happy-dom の試験では静的 import できないので、組み込みとして取り出す
// （ReadingsBackfillSection.partialSave.test.tsx と同じ）。
const sqlite = process.getBuiltinModule("node:sqlite");

export const FIXTURE_TIMESTAMP = "2026-01-01T00:00:00.000Z";

type ColumnMap = Record<string, { name: string }>;

const columnsOf = (table: SQLiteTable): ColumnMap => getTableColumns(table);

// wire の欄名 → drizzle の欄名（native の payload の欄）。
const WIRE_TO_FIELD = {
  typeSlug: "type",
  name: "name",
  summary: "summary",
  content: "content",
  aliases: "aliases",
  excludedAliases: "excludedAliases",
  readings: "readings",
  tagsCache: "tagsCache",
  parentId: "parentId",
  contextMode: "contextMode",
  icon: "icon",
  childrenBudget: "childrenBudget",
  notes: "notes",
} as const;

function createTable(db: DatabaseSync, table: SQLiteTable): void {
  db.exec(
    `CREATE TABLE ${getTableName(table)} (${Object.values(
      getTableColumns(table),
    )
      .map((col) => `"${col.name}"`)
      .join(",")})`,
  );
}

function insertRow(
  db: DatabaseSync,
  table: SQLiteTable,
  values: Record<string, SQLInputValue>,
): void {
  const cols = columnsOf(table);
  const keys = Object.keys(values);
  db.prepare(
    `INSERT INTO ${getTableName(table)} (${keys.map((key) => `"${cols[key].name}"`).join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
  ).run(...keys.map((key) => values[key]));
}

export type CodexUpdateLogEntry = {
  id: string;
  base: number;
  ok: boolean;
  sent: Record<string, unknown>;
};

/** 試験用の codex の DB を作り、window.grimodex を差し替える。 */
export function createCodexSqliteFixture(projectId: string) {
  const db: DatabaseSync = new sqlite.DatabaseSync(":memory:");
  for (const table of [
    changeEvents,
    codexEntries,
    codexTypes,
    projects,
    projectSettings,
  ] as const) {
    createTable(db, table);
  }
  insertRow(db, projects, {
    id: projectId,
    title: "Current work",
    createdAt: FIXTURE_TIMESTAMP,
    updatedAt: FIXTURE_TIMESTAMP,
  });
  insertRow(db, codexTypes, {
    id: "character",
    slug: "character",
    label: "character",
    color: "#444444",
    sortOrder: 0,
    projectId,
    createdAt: FIXTURE_TIMESTAMP,
  });

  const log: CodexUpdateLogEntry[] = [];
  let failRead = false;
  let writeAfterRead: {
    id: string;
    fields: Record<string, SQLInputValue>;
  } | null = null;

  /** 別の窓・MCP 相当の書込み。DB の行だけを進め（版 +1）、画面の一覧には届けない。 */
  function externalWrite(id: string, fields: Record<string, SQLInputValue>) {
    const cols = columnsOf(codexEntries);
    const keys = Object.keys(fields);
    db.prepare(
      `UPDATE ${getTableName(codexEntries)} SET ${[
        ...keys.map((key) => `"${cols[key].name}"=?`),
        "version=version+1",
      ].join(",")} WHERE id=? AND project_id=?`,
    ).run(...keys.map((key) => fields[key]), id, projectId);
  }

  function codexUpdate(payload: Record<string, unknown>) {
    const cols = columnsOf(codexEntries);
    const sets: string[] = [];
    const values: SQLInputValue[] = [];
    const sent: Record<string, unknown> = {};
    for (const [wire, field] of Object.entries(WIRE_TO_FIELD)) {
      if (!Object.hasOwn(payload, wire)) continue;
      sets.push(`"${cols[field].name}"=?`);
      values.push(payload[wire] as SQLInputValue);
      sent[field] = payload[wire];
    }
    const result = db
      .prepare(
        `UPDATE ${getTableName(codexEntries)} SET ${[...sets, "version=version+1"].join(",")} WHERE id=? AND project_id=? AND version=?`,
      )
      .run(
        ...values,
        payload.entryId as SQLInputValue,
        payload.projectId as SQLInputValue,
        payload.baseVersion as SQLInputValue,
      );
    const written = result.changes === 1;
    log.push({
      id: String(payload.entryId),
      base: payload.baseVersion as number,
      ok: written,
      sent,
    });
    if (!written) {
      const actual = db
        .prepare(
          `SELECT version FROM ${getTableName(codexEntries)} WHERE id = ? AND project_id = ?`,
        )
        .get(
          payload.entryId as SQLInputValue,
          payload.projectId as SQLInputValue,
        )?.version;
      return {
        ok: false,
        error: `Codex entry '${payload.entryId}' version conflict: expected ${payload.baseVersion} but database has ${actual}`,
      };
    }
    // 同じ session の行。外の書込みの feed はこの行を運ばない。
    db.prepare(
      "INSERT INTO change_events(sequence, event_uid, project_id, session_id, domain, op_type, entity_type, entity_id, payload) VALUES (?, ?, ?, ?, 'codex', 'entry.update', 'codex_entry', ?, ?)",
    ).run(
      log.length,
      payload.eventUid as string,
      payload.projectId as string,
      payload.sessionId as string,
      payload.entryId as string,
      JSON.stringify(payload.canonicalPayload ?? sent),
    );
    return {
      ok: true,
      value: {
        entityId: payload.entryId,
        version: Number(payload.baseVersion) + 1,
        changeEventUid: payload.eventUid,
        maintenanceTransactionId: "transaction",
        undoJournalId: "journal",
      },
    };
  }

  const invoke = async (
    command: string,
    args?: {
      sql?: string;
      params?: SQLInputValue[];
      payload?: Record<string, unknown>;
    },
  ) => {
    if (command === "db_execute") {
      const sql = args?.sql ?? "";
      if (
        failRead &&
        /^\s*select\b/i.test(sql) &&
        /\bcodex_entries\b/.test(sql)
      ) {
        failRead = false;
        throw new Error("codex_entries の読み出しの失敗（試験）");
      }
      try {
        const statement = db.prepare(sql);
        const params = args?.params ?? [];
        if (statement.columns().length) {
          const rows = statement.all(...params);
          // 読み出しの直後に 1 回だけ別の書込みを差し込む（読み直しと保存の間の書込みを模す）。
          if (
            writeAfterRead &&
            /^\s*select\b/i.test(sql) &&
            /\bcodex_entries\b/.test(sql)
          ) {
            const next = writeAfterRead;
            writeAfterRead = null;
            externalWrite(next.id, next.fields);
          }
          return { ok: true, value: { rows } };
        }
        statement.run(...params);
      } catch (error) {
        if (!String(error).includes("no such table")) throw error;
      }
      return { ok: true, value: { rows: [] } };
    }
    if (
      [
        "codex_match_text",
        "editor_sticky_list",
        "extract_codex_candidates",
      ].includes(command)
    )
      return { ok: true, value: [] };
    if (command === "narrative_extraction_capture_workspace_binding")
      return { ok: true, value: { authorityInstanceId: "codex-fixture" } };
    if (command === "timelapse_append_batch")
      return { ok: true, value: { tailSequence: 0 } };
    if (command === "get_global_settings")
      return { ok: true, value: { recentWorkspaces: [] } };
    if (command === "codex_update") return codexUpdate(args!.payload!);
    return { ok: true, value: null };
  };

  return {
    db,
    log,
    /** 項目を 1 件、版 1 で入れる。 */
    seedEntry(values: {
      id: string;
      name: string;
      aliases?: string;
      excludedAliases?: string;
    }) {
      insertRow(db, codexEntries, {
        id: values.id,
        projectId,
        type: "character",
        name: values.name,
        content: "{}",
        summary: "",
        notes: "",
        aliases: values.aliases ?? "[]",
        excludedAliases: values.excludedAliases ?? "[]",
        readings: "{}",
        tagsCache: "[]",
        contextMode: "always",
        version: 1,
        createdAt: FIXTURE_TIMESTAMP,
        updatedAt: FIXTURE_TIMESTAMP,
      });
    },
    externalWrite,
    /** 次に codex_entries を読み出す時だけ失敗させる（読み直しの失敗を模す）。 */
    failNextRead() {
      failRead = true;
    },
    /** 行を消す（別の窓での削除を模す）。画面の一覧は変えない。 */
    removeEntry(id: string) {
      db.prepare(
        `DELETE FROM ${getTableName(codexEntries)} WHERE id = ? AND project_id = ?`,
      ).run(id, projectId);
    },
    /** 次に codex_entries を読み出した直後に、別の書込み（版 +1）を 1 回だけ差し込む。 */
    writeAfterNextRead(id: string, fields: Record<string, SQLInputValue>) {
      writeAfterRead = { id, fields };
    },
    /** DB の行を読む（版と、読んだ欄）。 */
    row(id: string) {
      return db
        .prepare(
          `SELECT * FROM ${getTableName(codexEntries)} WHERE id = ? AND project_id = ?`,
        )
        .get(id, projectId) as
        | {
            version: number;
            name: string;
            aliases: string;
            excluded_aliases: string;
          }
        | undefined;
    },
    install() {
      Object.defineProperty(window, "grimodex", {
        configurable: true,
        value: {
          shell: "electron",
          emit: async () => {},
          listen: () => () => {},
          invoke,
        },
      });
    },
    uninstall() {
      Reflect.deleteProperty(window, "grimodex");
    },
    close() {
      db.close();
    },
  };
}

export type CodexSqliteFixture = ReturnType<typeof createCodexSqliteFixture>;

/** 試験の前に、現在の作品と store を fixture の作品へ合わせる。 */
export function resetCodexStoresFor(projectId: string): void {
  publishCurrentProjectId(projectId);
  useProjectStore.setState({ currentProjectId: projectId });
  useWorkspaceStore.setState({
    activeWorkspacePath: "/codex-fixture.gdx",
    workspaceOpenRevision: 1,
  });
  setCurrentWorkspaceIdentity({
    path: "/codex-fixture.gdx",
    openRevision: 1,
  });
  useGlobalHistoryStore.getState().clear();
  useCodexStore.setState({ entries: [], selectedEntry: null });
}
