import { getTableColumns } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import contractJson from "./generated/schema-contract.json";
import {
  narrativeChangeCursors,
  narrativeChangeEvents,
  narrativeChangeObjectHeads,
  narrativeChangeSets,
  narrativeChangeTransactions,
} from "./schema";

describe("narrative maintenance Change Feed schema (SCHEMA 22)", () => {
  it("models project-scoped canonical correlation and mutation semantics", () => {
    const transactions = getTableColumns(narrativeChangeTransactions);
    const events = getTableColumns(narrativeChangeEvents);
    expect(transactions.projectId).toBeDefined();
    expect(transactions.requestId).toBeDefined();
    expect(transactions.sourceChangeEventUid).toBeDefined();
    expect(transactions.sourceChangeEventSequence).toBeDefined();
    expect(transactions.causeKind).toBeDefined();
    expect(transactions.origin).toBeDefined();
    expect(transactions.undoJournalId).toBeDefined();
    expect(events.canonicalChangeEventUid).toBeDefined();
    expect(events.canonicalSequence).toBeDefined();
    expect(events.eventOrdinal).toBeDefined();
    expect(events.mutationKind).toBeDefined();
    const heads = getTableColumns(narrativeChangeObjectHeads);
    expect(heads.objectIdentity).toBeDefined();
    expect(heads.afterDigest).toBeDefined();
    expect(heads.eventId).toBeDefined();
  });

  it("models project-scoped cursors and deterministic coalesced sets", () => {
    expect(getTableColumns(narrativeChangeCursors).projectId).toBeDefined();
    expect(
      getTableColumns(narrativeChangeCursors).acknowledgedThroughSequence,
    ).toBeDefined();
    expect(getTableColumns(narrativeChangeSets).projectId).toBeDefined();
    expect(
      getTableColumns(narrativeChangeSets).throughSequenceInclusive,
    ).toBeDefined();
  });

  it("is emitted by the SCHEMA 22 Native migration contract", () => {
    // SCHEMA 23 added reservation columns to narrative_change_cursors. SCHEMA 41
    // removes stale project epoch-marker heads without changing the
    // narrative_change_* table/index definitions, SCHEMA 42 only indexes
    // narrative_proposal_decisions, and SCHEMA 43 only adds two nullable
    // narrative_scene_scope_bindings declaration columns, SCHEMA 44 only
    // adds the narrative_scope_project_defaults table, SCHEMA 45 has no DDL
    // (a Freshness dead-letter reservation release), and SCHEMA 46 only adds
    // the Native-owned commit sequence/lineage tables and their grimodex_clock_*
    // triggers. SCHEMA 47 adds the closed Mastra memory tables and their
    // cascade edges. SCHEMA 48 adds the closed immutable ERM tables
    // (DR-M3-39). SCHEMA 49 adds the closed chronicle_date_migration_events
    // table (CED/1 I5, DR-CED-22). SCHEMA 50 adds the closed AgentRun tables
    // and their cascade edges (DR-A3-1). SCHEMA 51 ties private Mastra steps
    // to their Run, project and session. SCHEMA 52 adds SessionTasks storage.
    // SCHEMA 53 extends the identity rule CHECKs (DR-M3-50).
    // Keep this exact guard so each bump revisits the assertions below.
    // SCHEMA 55 は Codex の自前 FTS と dirty 表を追加する。
    // SCHEMA 56 は Native 専用の状態履歴と写しを追加する。
    // SCHEMA 57 は Native 専用の Codex 文脈の文と消去の印を追加する。
    // SCHEMA 58 は出来事の日付の由来と、時間軸が未確定の組を追加する。
    // SCHEMA 59 は Native 専用のゴミ箱の紐づけの表を追加する。
    // SCHEMA 60 は Native 専用のプロットの予定表を追加する。
    // SCHEMA 61 は場面と出来事の結びに種類を追加する。
    // SCHEMA 62 は関係に分類と付けた主体を追加する。
    expect(contractJson.schemaVersion).toBe(62);
    expect(
      contractJson.tables.narrative_change_transactions.columns
        .source_change_event_uid,
    ).toBeDefined();
    expect(
      contractJson.tables.narrative_change_transactions.columns.origin,
    ).toMatchObject({
      declaredType: "TEXT",
      notNull: true,
      default: null,
    });
    expect(
      contractJson.tables.narrative_change_transactions.columns.undo_journal_id,
    ).toMatchObject({
      declaredType: "TEXT",
      notNull: false,
      default: null,
    });
    expect(
      contractJson.tables.narrative_change_transactions.createSql,
    ).toContain(
      "CHECK(origin IN ('human','ai-apply','import','undo','redo','restore','migration'))",
    );
    expect(
      contractJson.tables.narrative_change_events.columns.mutation_kind,
    ).toBeDefined();
    expect(contractJson.tables.narrative_change_cursors).toBeDefined();
    expect(contractJson.tables.narrative_change_sets).toBeDefined();
    expect(contractJson.tables.narrative_change_object_heads).toBeDefined();
    expect(
      contractJson.indexes.idx_narrative_change_object_heads_project_sequence,
    ).toBeDefined();
  });
});
