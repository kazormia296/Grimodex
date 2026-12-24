/**
 * impact-review: Codex エントリの現在状態を CodexSnapshot へ取り出す。
 * base（name・aliases・summary・content・includeInContext な detail）に加えて、各 Phase の
 * override（summary・content・detail）も 1 つの snapshot に載せる。Phase が支配する時点
 * （場面）は解決しない。AI に渡さない設定の判定は run 側の門が行う：Phase の
 * contextModeOverride が current-mention を満たさないものは restrictedPhaseIds に入れ、
 * base の contextMode とともに返す（DR-MP4-44）。
 */

import { db } from "@/db/client";
import { summaryForAi } from "@/../electron/shared/summaryReadSafety";
import {
  summaryPlain,
  summaryPlainOrNull,
} from "@/../electron/shared/summaryDocument";
import {
  codexEntries,
  codexDetailValues,
  codexDetailDefinitions,
  codexEntryPhases,
  codexPhaseDetailOverrides,
} from "@/db/schema";
import { and, eq, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/sqlite-core";
import { extractPlainText } from "@/features/codex/prosemirrorTextExtractor";
import { detailValueToPlainText } from "@/features/codex/detailCleanup";
import { parseAliases } from "@/features/codex/codexMatcher";
import type { CodexSnapshot, CodexSnapshotDetail, PhaseSnapshot } from "./diff";
import { canIncludeResolvedCodexContext } from "@/features/codex/context/codexVisibilityPolicy";
import type { SqliteSourceRevisionGuard } from "@/features/post-effect/types";

export interface CodexSnapshotResult {
  snapshot: CodexSnapshot;
  includedDetailNames: ReadonlySet<string>;
  foreignDetailNames: ReadonlySet<string>;
  otherKindDetailNames: ReadonlySet<string>;
  summaryUnreadable: boolean;
  unreadablePhaseSummaryIds: ReadonlySet<string>;
  projectId: string;
  entryType: string;
  entryName: string;
  sourceRevision: SqliteSourceRevisionGuard;
  /** base の contextMode。run の門が current-mention を満たすかを判定する（欠落を公開として補わない）。 */
  contextMode: string;
  /** Any explicit phase visibility restriction makes phase diff AI payloads unsafe. */
  hasRestrictedPhases: boolean;
}

type SnapshotRowKind = "entry" | "detail" | "phase" | "phase-detail";
const nullText = sql<string | null>`NULL`;
const missingFieldType = nullText.as("detail_field_type");

function parseIncludedDetailNames(json: string | null): Set<string> {
  try {
    const names: unknown = JSON.parse(json ?? "[]");
    return Array.isArray(names) &&
      names.every((name) => typeof name === "string")
      ? new Set(names)
      : new Set();
  } catch {
    return new Set();
  }
}

function rowKind(kind: SnapshotRowKind) {
  return sql<SnapshotRowKind>`${kind}`;
}

/** エントリ 1 件の base 状態スナップショットを構築。存在しなければ null。 */
export async function buildCodexSnapshot(
  entryId: string,
): Promise<CodexSnapshotResult | null> {
  // sqlite-proxy executes each awaited Drizzle query as a separate IPC call.
  // UNION ALL keeps entry/details/phases in one SQLite statement (one coherent
  // visibility view) without a details x phase-overrides Cartesian product.
  const entryQuery = db
    .select({
      kind: rowKind("entry"),
      projectId: sql<string | null>`${codexEntries.projectId}`,
      entryType: sql<string | null>`${codexEntries.type}`,
      entryName: sql<string | null>`${codexEntries.name}`,
      aliases: sql<string | null>`${codexEntries.aliases}`,
      summary: sql<string | null>`${codexEntries.summary}`,
      content: sql<string | null>`${codexEntries.content}`,
      contextMode: sql<string | null>`${codexEntries.contextMode}`,
      // The in-database write clock (DR-DBC-5): lineage and the global
      // sequence, read through the connection-local TEMP view that Native
      // opens to renderer SQL as the clock's only read path.
      sourceLineage: sql<
        string | null
      >`(SELECT lineage FROM grimodex_clock_read)`,
      sourceSeq: sql<
        string | null
      >`(SELECT CAST(seq AS TEXT) FROM grimodex_clock_read)`,
      detailId: nullText,
      detailName: nullText,
      detailValue: nullText,
      phaseId: nullText,
      phaseLabel: nullText,
      phaseSummary: nullText,
      phaseContent: nullText,
      phaseContextMode: nullText,
      phaseDetailId: nullText,
      phaseDetailName: nullText,
      phaseDetailValue: nullText,
      fieldType: missingFieldType,
      // 値の有無とは独立に、項目の作品と種類で欄名を決める。
      includedDetailNames: sql<string | null>`(
        SELECT json_group_array(d.name) FROM ${codexDetailDefinitions} d
        WHERE d.project_id = codex_entries.project_id
          AND d.type_slug = codex_entries.type AND d.include_in_context = 1
      )`.as("included_detail_names"),
      // 値の行がある定義のうち、項目の作品か種類が違う物の欄名。
      foreignDetailNames: sql<string | null>`(
        SELECT json_group_array(d.name) FROM ${codexDetailDefinitions} d
        WHERE (d.project_id <> codex_entries.project_id OR d.type_slug <> codex_entries.type)
          AND (
            d.id IN (SELECT v.definition_id FROM ${codexDetailValues} v WHERE v.entry_id = codex_entries.id)
            OR d.id IN (
              SELECT o.definition_id FROM ${codexPhaseDetailOverrides} o
              INNER JOIN ${codexEntryPhases} p ON p.id = o.phase_id
              WHERE p.entry_id = codex_entries.id
            )
          )
      )`.as("foreign_detail_names"),
      // 同じ作品の別の種類にある欄名（値の有無を問わない）。今は無い時期の欄の比較にだけ使う。
      otherKindDetailNames: sql<string | null>`(
        SELECT json_group_array(d.name) FROM ${codexDetailDefinitions} d
        WHERE d.project_id = codex_entries.project_id
          AND d.type_slug <> codex_entries.type
      )`.as("other_kind_detail_names"),
    })
    .from(codexEntries)
    .where(eq(codexEntries.id, entryId));

  const detailQuery = db
    .select({
      kind: rowKind("detail"),
      projectId: nullText,
      entryType: nullText,
      entryName: nullText,
      aliases: nullText,
      summary: nullText,
      content: nullText,
      contextMode: nullText,
      sourceLineage: nullText,
      sourceSeq: nullText,
      detailId: sql<string | null>`${codexDetailDefinitions.id}`,
      detailName: sql<string | null>`${codexDetailDefinitions.name}`,
      detailValue: sql<string | null>`${codexDetailValues.value}`,
      phaseId: nullText,
      phaseLabel: nullText,
      phaseSummary: nullText,
      phaseContent: nullText,
      phaseContextMode: nullText,
      phaseDetailId: nullText,
      phaseDetailName: nullText,
      phaseDetailValue: nullText,
      fieldType: sql<string | null>`${codexDetailDefinitions.fieldType}`,
      includedDetailNames: nullText,
      foreignDetailNames: nullText,
      otherKindDetailNames: nullText,
    })
    .from(codexDetailValues)
    .innerJoin(codexEntries, eq(codexDetailValues.entryId, codexEntries.id))
    .innerJoin(
      codexDetailDefinitions,
      and(
        eq(codexDetailValues.definitionId, codexDetailDefinitions.id),
        eq(codexDetailDefinitions.projectId, codexEntries.projectId),
        eq(codexDetailDefinitions.typeSlug, codexEntries.type),
        eq(codexDetailDefinitions.includeInContext, 1),
      ),
    )
    .where(eq(codexDetailValues.entryId, entryId));

  const phaseQuery = db
    .select({
      kind: rowKind("phase"),
      projectId: nullText,
      entryType: nullText,
      entryName: nullText,
      aliases: nullText,
      summary: nullText,
      content: nullText,
      contextMode: nullText,
      sourceLineage: nullText,
      sourceSeq: nullText,
      detailId: nullText,
      detailName: nullText,
      detailValue: nullText,
      phaseId: sql<string | null>`${codexEntryPhases.id}`,
      phaseLabel: sql<string | null>`${codexEntryPhases.label}`,
      phaseSummary: sql<string | null>`${codexEntryPhases.summaryOverride}`,
      phaseContent: sql<string | null>`${codexEntryPhases.contentOverride}`,
      phaseContextMode: sql<
        string | null
      >`${codexEntryPhases.contextModeOverride}`,
      phaseDetailId: nullText,
      phaseDetailName: nullText,
      phaseDetailValue: nullText,
      fieldType: missingFieldType,
      includedDetailNames: nullText,
      foreignDetailNames: nullText,
      otherKindDetailNames: nullText,
    })
    .from(codexEntryPhases)
    .where(eq(codexEntryPhases.entryId, entryId));

  const phaseDetailQuery = db
    .select({
      kind: rowKind("phase-detail"),
      projectId: nullText,
      entryType: nullText,
      entryName: nullText,
      aliases: nullText,
      summary: nullText,
      content: nullText,
      contextMode: nullText,
      sourceLineage: nullText,
      sourceSeq: nullText,
      detailId: nullText,
      detailName: nullText,
      detailValue: nullText,
      phaseId: sql<string | null>`${codexEntryPhases.id}`,
      phaseLabel: nullText,
      phaseSummary: nullText,
      phaseContent: nullText,
      phaseContextMode: nullText,
      phaseDetailId: sql<string | null>`${codexDetailDefinitions.id}`,
      phaseDetailName: sql<string | null>`${codexDetailDefinitions.name}`,
      phaseDetailValue: sql<string | null>`${codexPhaseDetailOverrides.value}`,
      fieldType: sql<string | null>`${codexDetailDefinitions.fieldType}`,
      includedDetailNames: nullText,
      foreignDetailNames: nullText,
      otherKindDetailNames: nullText,
    })
    .from(codexPhaseDetailOverrides)
    .innerJoin(
      codexEntryPhases,
      eq(codexPhaseDetailOverrides.phaseId, codexEntryPhases.id),
    )
    .innerJoin(codexEntries, eq(codexEntryPhases.entryId, codexEntries.id))
    .innerJoin(
      codexDetailDefinitions,
      and(
        eq(codexPhaseDetailOverrides.definitionId, codexDetailDefinitions.id),
        eq(codexDetailDefinitions.projectId, codexEntries.projectId),
        eq(codexDetailDefinitions.typeSlug, codexEntries.type),
        eq(codexDetailDefinitions.includeInContext, 1),
      ),
    )
    .where(eq(codexEntryPhases.entryId, entryId));

  const rows = await unionAll(
    entryQuery,
    detailQuery,
    phaseQuery,
    phaseDetailQuery,
  );
  const entry = rows.find((row) => row.kind === "entry");
  if (
    !entry ||
    entry.projectId === null ||
    entry.entryType === null ||
    entry.entryName === null ||
    entry.content === null ||
    entry.contextMode === null ||
    entry.sourceLineage === null ||
    entry.sourceSeq === null
  ) {
    return null;
  }

  const details = rows.flatMap((row) => {
    if (
      row.kind !== "detail" ||
      row.detailId === null ||
      row.detailName === null
    ) {
      return [];
    }
    const value = detailValueToPlainText(row.detailValue);
    return value.trim() === ""
      ? []
      : [
          {
            name: row.detailName,
            value,
            fieldType: row.fieldType ?? undefined,
          },
        ];
  });

  const phaseRows = new Map<
    string,
    {
      label: string;
      summary: string | null;
      content: string | null;
      contextMode: string | null;
      details: CodexSnapshotDetail[];
    }
  >();
  // 平文化で空になり snapshot.phases に残らない段階も、旧値の送信判定に使う。
  const unreadablePhaseSummaryIds = new Set<string>();
  for (const row of rows) {
    if (row.kind === "phase" && row.phaseId !== null) {
      if (summaryForAi(row.phaseSummary).unreadable) {
        unreadablePhaseSummaryIds.add(row.phaseId);
      }
      phaseRows.set(row.phaseId, {
        label: row.phaseLabel ?? "",
        summary: row.phaseSummary,
        content: row.phaseContent,
        contextMode: row.phaseContextMode,
        details: [],
      });
    }
  }
  for (const row of rows) {
    if (
      row.kind !== "phase-detail" ||
      row.phaseId === null ||
      row.phaseDetailId === null ||
      row.phaseDetailName === null
    ) {
      continue;
    }
    const phase = phaseRows.get(row.phaseId);
    if (!phase) continue;
    const value = detailValueToPlainText(row.phaseDetailValue);
    if (value.trim() !== "") {
      phase.details.push({
        name: row.phaseDetailName,
        value,
        fieldType: row.fieldType ?? undefined,
      });
    }
  }

  const allPhaseIds = [...phaseRows.keys()];
  const restrictedPhaseIds = [...phaseRows]
    .filter(
      ([, phase]) =>
        phase.contextMode !== null &&
        !canIncludeResolvedCodexContext(phase.contextMode, "current-mention"),
    )
    .map(([phaseId]) => phaseId);
  const phases: PhaseSnapshot[] = [...phaseRows].flatMap(([phaseId, phase]) => {
    const summary = summaryPlainOrNull(phase.summary ?? null);
    const contentPlain =
      phase.content !== null ? extractPlainText(phase.content) : null;
    const hasOverride =
      (summary !== null && summary.trim() !== "") ||
      (contentPlain !== null && contentPlain.trim() !== "") ||
      phase.details.length > 0;
    return hasOverride
      ? [
          {
            phaseId,
            label: phase.label,
            summary,
            contentPlain,
            details: phase.details,
          },
        ]
      : [];
  });

  const snapshot: CodexSnapshot = {
    name: entry.entryName,
    aliases: parseAliases(entry.aliases),
    summary: summaryPlain(entry.summary ?? ""),
    contentPlain: extractPlainText(entry.content),
    details,
    phases,
    visibilityProvenanceVersion: 1,
    allPhaseIds,
    restrictedPhaseIds,
  };

  return {
    snapshot,
    includedDetailNames: parseIncludedDetailNames(entry.includedDetailNames),
    foreignDetailNames: parseIncludedDetailNames(entry.foreignDetailNames),
    otherKindDetailNames: parseIncludedDetailNames(entry.otherKindDetailNames),
    summaryUnreadable: summaryForAi(entry.summary).unreadable,
    unreadablePhaseSummaryIds,
    projectId: entry.projectId,
    entryType: entry.entryType,
    entryName: entry.entryName,
    sourceRevision: {
      kind: "sqlite_write_clock_v1",
      expected_lineage: entry.sourceLineage,
      expected_seq: entry.sourceSeq,
    },
    contextMode: entry.contextMode,
    hasRestrictedPhases: restrictedPhaseIds.length > 0,
  };
}
