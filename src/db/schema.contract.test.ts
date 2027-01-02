import { describe, expect, it } from "vitest";
import { getTableColumns } from "drizzle-orm";
import {
  getTableConfig,
  type SQLiteColumn,
  type SQLiteTable,
} from "drizzle-orm/sqlite-core";
import { createBrowserMock } from "@/lib/browser-mock";
import * as schema from "./schema";
import contract from "./generated/schema-contract.json";

type SchemaForeignKey = {
  id: number;
  sequence: number;
  table: string;
  from: string;
  to: string | null;
  onDelete: string;
  onUpdate: string;
};

type SchemaContract = {
  schemaVersion: number;
  tables: Record<
    string,
    {
      columns: Record<
        string,
        {
          declaredType: string;
          notNull: boolean;
          default: string | null;
          primaryKey: number;
        }
      >;
      foreignKeys: SchemaForeignKey[];
      uniqueConstraints: { columns: string[] }[];
    }
  >;
  indexes: Record<
    string,
    {
      table: string;
      unique: boolean;
      partial: boolean;
      columns: { column: string | null }[];
      createSql: string;
    }
  >;
  triggers: Record<string, string>;
};

const RUST_ONLY_TABLES = new Set([
  "agent_run_interactions",
  "agent_runs",
  "session_work_plans",
  "session_work_tasks",
  "session_work_task_links",
  "narrative_structure_health_findings",
  "narrative_structure_health_changes",
  "narrative_author_orders",
  "narrative_codex_context_texts",
  "narrative_codex_context_clear_marks",
  "codex_state_changes",
  "codex_state_captures",
  "trash_link_snapshots",
  "trash_pending_links",
  "trash_restored_ids",
  "plot_thread_plans",
  "chronicle_date_migration_events",
  "fts_meta",
  "codex_fts",
  "codex_fts_dirty",
  "codex_fts_en",
  "snippets_fts",
  "snippets_fts_en",
  "chat_messages_fts",
  "chat_messages_fts_en",
  "tree_nodes_fts",
  "tree_nodes_fts_en",
  "post_effect_annotations_fts",
  "post_effect_annotations_fts_en",
  "nir1_chat_input_captures",
  "nir1_chat_input_submission_keys",
  "identity_correction_applications",
  "identity_correction_rule_revisions",
  "identity_lineage_mappings",
  "identity_lineage_operations",
  "identity_lineage_reference_assignments",
  // SDEF/1 MD5: the project Scene Scope default is Native-owned; the renderer
  // reads and writes it only through typed commands, never through Drizzle.
  "narrative_scope_project_defaults",
  // MP-7 stores Mastra memory behind the main-only typed writer added in 7b.
  "mastra_message_parts",
  "mastra_thread_metadata",
  "mastra_resources",
  "mastra_observational_memory",
  "mastra_memory_vectors",
  "mastra_memory_vector_indexes",
  // DB stage 1 (DR-DBC-3): Native-owned commit sequence and lineage. The
  // grimodex_clock_* triggers write the clock table, so they are excluded from
  // the browser trigger comparison through the same table-name match.
  "grimodex_write_clock",
  "grimodex_db_lineage",
]);

// FTS and Native-owned authority tables remain Rust-only physical storage.
// BrowserMock creates every canonical table read by the audit exporter, even
// when browser writers do not currently populate it, so an empty export remains queryable.
const BROWSER_UNAVAILABLE_TABLES = new Set([...RUST_ONLY_TABLES]);

const RUST_ONLY_COLUMNS: Record<string, Set<string>> = {
  change_events: new Set(["scene_ref"]),
  projects: new Set(["is_sample"]),
  // CB-1: Scene 本文の宣言は Native の宣言 writer だけが書く。renderer の
  // Drizzle には載せず、generic SQL からは table 保護で拒否する。
  narrative_scene_scope_bindings: new Set([
    "body_declaration_json",
    "body_declaration_token",
  ]),
};

// browser mock は時刻と一部 UUID を呼び出し側から決定論的に注入する。
// production default の省略を許す列はここへ明示し、暗黙の default 欠落は失敗させる。
const BROWSER_DEFAULT_OMISSIONS = new Set([
  "chat_messages.created_at",
  "chat_session_pinned_codex.created_at",
  "chat_sessions.created_at",
  "chat_sessions.updated_at",
  "chat_summaries.created_at",
  "codex_detail_definitions.created_at",
  "codex_entries.created_at",
  "codex_entries.updated_at",
  "codex_entry_phases.created_at",
  "codex_entry_phases.updated_at",
  "codex_quick_pins.created_at",
  "codex_relations.created_at",
  "codex_relations.updated_at",
  "codex_tags.created_at",
  "codex_types.created_at",
  "content_versions.id",
  "content_versions.created_at",
  "generation_logs.created_at",
  "impact_review_baselines.reviewed_at",
  "labels.created_at",
  "map_ai_branches.created_at",
  "map_ai_branches.updated_at",
  "map_boards.created_at",
  "map_boards.updated_at",
  "map_edges.created_at",
  "map_edges.updated_at",
  "map_frames.created_at",
  "map_frames.updated_at",
  "map_node_positions.created_at",
  "map_node_positions.updated_at",
  "map_stickies.created_at",
  "map_stickies.updated_at",
  "project_snapshots.id",
  "project_snapshots.created_at",
  "projects.created_at",
  "projects.updated_at",
  "snippets.created_at",
  "snippets.updated_at",
  "tree_nodes.created_at",
  "tree_nodes.updated_at",
]);

function collectDrizzleTables(): Record<string, SQLiteTable> {
  const tables: Record<string, SQLiteTable> = {};
  for (const value of Object.values(schema) as unknown[]) {
    if (!value || typeof value !== "object") continue;
    try {
      const table = value as SQLiteTable;
      const config = getTableConfig(table);
      if (config.name && config.columns.length > 0) {
        tables[config.name] = table;
      }
    } catch {
      // schema.ts also exports enum arrays and type-only helpers.
    }
  }
  return tables;
}

function normalizeType(value: string): string {
  return value.split(/\s+/).join(" ").toUpperCase();
}

function normalizeDefault(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value !== "string") {
    throw new Error(
      `unsupported Drizzle default: ${Object.prototype.toString.call(value)}`,
    );
  }
  const trimmed = value.trim();
  if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
    return String(Number(trimmed));
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function normalizeForeignKeyAction(value: string | undefined): string {
  return (value ?? "no action").toUpperCase();
}

function matchesPhysicalForeignKey(
  physicalForeignKeys: SchemaForeignKey[],
  expected: {
    table: string;
    columns: { from: string; to: string }[];
    onDelete: string;
    onUpdate: string;
  },
): boolean {
  const groups = new Map<number, SchemaForeignKey[]>();
  for (const foreignKey of physicalForeignKeys) {
    const group = groups.get(foreignKey.id) ?? [];
    group.push(foreignKey);
    groups.set(foreignKey.id, group);
  }

  return [...groups.values()].some((group) => {
    const ordered = [...group].sort(
      (left, right) => left.sequence - right.sequence,
    );
    return (
      ordered.length === expected.columns.length &&
      ordered.every((candidate, index) => {
        const expectedColumn = expected.columns[index];
        return (
          candidate.sequence === index &&
          candidate.table === expected.table &&
          candidate.from === expectedColumn.from &&
          candidate.to === expectedColumn.to &&
          candidate.onDelete === expected.onDelete &&
          candidate.onUpdate === expected.onUpdate
        );
      })
    );
  });
}

function browserDefaultMatches(
  browserDefault: unknown,
  expectedDefault: string | null,
  allowMissingDefault = false,
): boolean {
  if (browserDefault === null || browserDefault === undefined) {
    return expectedDefault === null || allowMissingDefault;
  }
  return browserDefault === expectedDefault;
}

function queryRows(result: unknown): Record<string, unknown>[] {
  if (!result || typeof result !== "object" || !("rows" in result)) {
    throw new Error("browser mock query did not return rows");
  }
  const rows = (result as { rows: unknown }).rows;
  if (!Array.isArray(rows))
    throw new Error("browser mock rows are not an array");
  return rows as Record<string, unknown>[];
}

function assertBrowserTableSubset(
  browserRows: Record<string, unknown>[],
  schemaContract: SchemaContract,
): void {
  for (const row of browserRows) {
    const tableName = String(row.name);
    const physical = schemaContract.tables[tableName];
    expect(
      physical,
      `browser table ${tableName} must exist in Rust contract`,
    ).toBeDefined();

    const columns = row.columns;
    if (!Array.isArray(columns)) {
      throw new Error(`browser table ${tableName} has no introspected columns`);
    }
    for (const column of columns) {
      const columnName = String(column.name);
      const expected = physical.columns[columnName];
      expect(
        expected,
        `browser column ${tableName}.${columnName} must exist in Rust contract`,
      ).toBeDefined();
      expect(normalizeType(String(column.type))).toBe(expected.declaredType);
      expect(Boolean(Number(column.notnull)) || Number(column.pk) > 0).toBe(
        expected.notNull || expected.primaryKey > 0,
      );
      const defaultKey = `${tableName}.${columnName}`;
      expect
        .soft(
          browserDefaultMatches(
            column.dflt_value,
            expected.default,
            BROWSER_DEFAULT_OMISSIONS.has(defaultKey),
          ),
          `browser DEFAULT drift on ${defaultKey}`,
        )
        .toBe(true);
      expect(Number(column.pk)).toBe(expected.primaryKey);
    }
  }
}

describe("schema contract comparison helpers", () => {
  it("normalizes SQLite boolean defaults", () => {
    expect(normalizeDefault(false)).toBe("0");
    expect(normalizeDefault(true)).toBe("1");
  });

  it("fails closed for unsupported Drizzle defaults", () => {
    expect(() => normalizeDefault({})).toThrow("unsupported Drizzle default");
  });

  it("does not accept separate single-column FKs as one composite FK", () => {
    const splitForeignKeys: SchemaForeignKey[] = [
      {
        id: 0,
        sequence: 0,
        table: "codex_types",
        from: "project_id",
        to: "project_id",
        onDelete: "RESTRICT",
        onUpdate: "CASCADE",
      },
      {
        id: 1,
        sequence: 0,
        table: "codex_types",
        from: "type",
        to: "slug",
        onDelete: "RESTRICT",
        onUpdate: "CASCADE",
      },
    ];

    expect(
      matchesPhysicalForeignKey(splitForeignKeys, {
        table: "codex_types",
        columns: [
          { from: "project_id", to: "project_id" },
          { from: "type", to: "slug" },
        ],
        onDelete: "RESTRICT",
        onUpdate: "CASCADE",
      }),
    ).toBe(false);
  });

  it("rejects a missing browser default unless explicitly allowed", () => {
    expect(browserDefaultMatches(null, "0")).toBe(false);
    expect(browserDefaultMatches(null, "0", true)).toBe(true);
  });
});

describe("schema contract", () => {
  it("uses Native parent-delete triggers and RESTRICT capture references", () => {
    const schemaContract: SchemaContract = contract;
    const captures = schemaContract.tables.nir1_chat_input_captures;
    expect(captures.foreignKeys).toHaveLength(4);
    for (const [from, table] of [
      ["project_id", "projects"],
      ["chat_session_id", "chat_sessions"],
      ["message_id", "chat_messages"],
      ["message_version_id", "nir1_generation_message_versions"],
    ]) {
      expect(
        captures.foreignKeys.find((foreignKey) => foreignKey.from === from),
      ).toMatchObject({ from, table, to: "id", onDelete: "RESTRICT" });
    }

    const compactSql = (sql: string) => sql.replace(/\s+/g, "").toLowerCase();
    for (const [name, parent, key] of [
      ["nir1_chat_input_capture_project_delete", "projects", "project_id"],
      [
        "nir1_chat_input_capture_session_delete",
        "chat_sessions",
        "chat_session_id",
      ],
      ["nir1_chat_input_capture_message_delete", "chat_messages", "message_id"],
    ]) {
      expect(compactSql(schemaContract.triggers[name]!)).toBe(
        compactSql(
          `CREATE TRIGGER ${name} BEFORE DELETE ON ${parent} BEGIN DELETE FROM nir1_chat_input_captures WHERE ${key} = OLD.id; END`,
        ),
      );
    }

    for (const table of ["codex_entries", "snippets"]) {
      expect(
        schemaContract.tables[table]!.foreignKeys.find(
          (foreignKey) => foreignKey.from === "source_chat_message_id",
        ),
      ).toMatchObject({
        from: "source_chat_message_id",
        table: "chat_messages",
        to: "id",
        onDelete: "RESTRICT",
      });
    }
    expect(
      compactSql(
        schemaContract.triggers.chat_message_source_provenance_delete!,
      ),
    ).toBe(
      compactSql(
        "CREATE TRIGGER chat_message_source_provenance_delete BEFORE DELETE ON chat_messages BEGIN UPDATE codex_entries SET source_chat_message_id = NULL WHERE source_chat_message_id = OLD.id; UPDATE snippets SET source_chat_message_id = NULL WHERE source_chat_message_id = OLD.id; END",
      ),
    );
  });

  it("keeps every Drizzle table and renderer column inside the Rust physical schema", () => {
    const schemaContract: SchemaContract = contract;
    const drizzleTables = collectDrizzleTables();
    const drizzleTableNames = Object.keys(drizzleTables).sort();
    const contractTableNames = Object.keys(schemaContract.tables).sort();
    const rustOnlyTableNames = contractTableNames.filter((name) =>
      RUST_ONLY_TABLES.has(name),
    );

    expect(rustOnlyTableNames).toEqual([...RUST_ONLY_TABLES].sort());
    expect(
      contractTableNames.filter(
        (name) => name === "plot_thread_plans" || !RUST_ONLY_TABLES.has(name),
      ),
    ).toEqual(drizzleTableNames);

    for (const [tableName, table] of Object.entries(drizzleTables)) {
      const physical = schemaContract.tables[tableName];
      expect(physical).toBeDefined();
      const tableConfig = getTableConfig(table);
      const drizzleColumns = getTableColumns(table);
      const drizzleColumnNames = Object.values(drizzleColumns).map(
        (column) => column.name,
      );

      for (const column of Object.values(drizzleColumns)) {
        const physicalColumn = physical.columns[column.name];
        expect(
          physicalColumn,
          `Drizzle column ${tableName}.${column.name} must exist in Rust contract`,
        ).toBeDefined();
        expect(
          physicalColumn.notNull || physicalColumn.primaryKey > 0,
          `${tableName}.${column.name} NOT NULL drift`,
        ).toBe(column.notNull);
        expect(
          normalizeType((column as SQLiteColumn).getSQLType()),
          `${tableName}.${column.name} type drift`,
        ).toBe(physicalColumn.declaredType);
        if (column.default !== undefined) {
          const drizzleDefault = normalizeDefault(column.default);
          if (drizzleDefault === undefined) {
            expect(
              physicalColumn.default,
              `${tableName}.${column.name} must retain a database default`,
            ).not.toBeNull();
          } else {
            expect(
              normalizeDefault(physicalColumn.default),
              `${tableName}.${column.name} DEFAULT drift`,
            ).toBe(drizzleDefault);
          }
        }
        if (column.primary) {
          expect(physicalColumn.primaryKey).toBeGreaterThan(0);
        }
      }

      for (const foreignKey of tableConfig.foreignKeys) {
        const reference = foreignKey.reference();
        const foreignTable = getTableConfig(reference.foreignTable).name;
        expect(reference.columns).toHaveLength(reference.foreignColumns.length);
        expect(
          matchesPhysicalForeignKey(physical.foreignKeys, {
            table: foreignTable,
            columns: reference.columns.map((localColumn, index) => ({
              from: localColumn.name,
              to: reference.foreignColumns[index].name,
            })),
            onDelete: normalizeForeignKeyAction(foreignKey.onDelete),
            onUpdate: normalizeForeignKeyAction(foreignKey.onUpdate),
          }),
          `${tableName} FK drift`,
        ).toBe(true);
      }

      const declaredPrimaryKeyColumns = tableConfig.primaryKeys.flatMap(
        (primaryKey) => primaryKey.columns.map((column) => column.name),
      );
      if (declaredPrimaryKeyColumns.length > 0) {
        const physicalPrimaryKeyColumns = Object.entries(physical.columns)
          .filter(([, column]) => column.primaryKey > 0)
          .sort(([, left], [, right]) => left.primaryKey - right.primaryKey)
          .map(([columnName]) => columnName);
        expect(physicalPrimaryKeyColumns).toEqual(declaredPrimaryKeyColumns);
      }

      for (const index of tableConfig.indexes) {
        const physicalIndex = schemaContract.indexes[index.config.name];
        const declaredColumns = index.config.columns.map((column) =>
          "name" in column ? column.name : null,
        );
        if (!physicalIndex) {
          expect(
            index.config.unique,
            `unmatched Drizzle index ${index.config.name} must be unique`,
          ).toBe(true);
          expect(
            physical.uniqueConstraints.some(
              (constraint) =>
                constraint.columns.length === declaredColumns.length &&
                constraint.columns.every(
                  (column, index) => column === declaredColumns[index],
                ),
            ),
            `Drizzle unique index ${index.config.name} must match a Rust UNIQUE constraint`,
          ).toBe(true);
        } else {
          expect(physicalIndex.table).toBe(tableName);
          expect(physicalIndex.unique).toBe(index.config.unique);
          expect(physicalIndex.columns.map((column) => column.column)).toEqual(
            declaredColumns,
          );
        }
      }

      const allowedRustOnlyColumns = RUST_ONLY_COLUMNS[tableName] ?? new Set();
      const unexpectedPhysicalColumns = Object.keys(physical.columns).filter(
        (columnName) =>
          !drizzleColumnNames.includes(columnName) &&
          !allowedRustOnlyColumns.has(columnName),
      );
      expect(unexpectedPhysicalColumns).toEqual([]);
    }
  });

  it("keeps every renderer table available in the browser database", async () => {
    const schemaContract: SchemaContract = contract;
    const browser = await createBrowserMock();
    const tableRows = queryRows(
      await browser.invoke("db_execute", {
        sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        params: [],
        method: "all",
      }),
    );
    const tableNames = tableRows.map((row) => String(row.name)).sort();
    expect(tableNames).toEqual(
      Object.keys(schemaContract.tables)
        .filter((name) => !BROWSER_UNAVAILABLE_TABLES.has(name))
        .sort(),
    );

    for (const row of tableRows) {
      const tableName = String(row.name);
      const columns = queryRows(
        await browser.invoke("db_execute", {
          sql: 'SELECT cid, name, type, "notnull", dflt_value, pk FROM pragma_table_info(?) ORDER BY cid',
          params: [tableName],
          method: "all",
        }),
      );
      (row as { columns: Record<string, unknown>[] }).columns = columns;
    }

    assertBrowserTableSubset(tableRows, schemaContract);

    const indexRows = queryRows(
      await browser.invoke("db_execute", {
        sql: "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
        params: [],
        method: "all",
      }),
    );
    expect(indexRows).toEqual(
      Object.entries(schemaContract.indexes)
        .filter(([, index]) => !BROWSER_UNAVAILABLE_TABLES.has(index.table))
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, index]) => ({
          name,
          tbl_name: index.table,
          sql: index.createSql,
        })),
    );

    const triggerRows = queryRows(
      await browser.invoke("db_execute", {
        sql: "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name",
        params: [],
        method: "all",
      }),
    );
    expect(triggerRows).toEqual(
      Object.entries(schemaContract.triggers)
        .filter(([, createSql]) =>
          [...BROWSER_UNAVAILABLE_TABLES].every(
            (tableName) =>
              !new RegExp(
                `\\b${tableName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
                "u",
              ).test(createSql),
          ),
        )
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, sql]) => ({ name, sql })),
    );
  });
});
