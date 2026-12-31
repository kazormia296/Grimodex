import { db } from "@/db/client";
import {
  projectSnapshots,
  projectSnapshotEntries,
  projectSnapshotAux,
  treeNodes,
  codexEntries,
  snippets,
} from "@/db/schema";
import { eq, desc, sql, inArray } from "drizzle-orm";
import {
  invokeTypedWriter,
  writeRevision,
  type EntityType,
  type RevisionWriteScope,
} from "./api";
import { captureWorkspaceWriteScope } from "@/features/concurrency/mutationAuthority";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { scheduleImeExportRefresh } from "@/features/ime/scheduler";
import { getRecorderSessionId } from "@/features/timelapse/recorder";
import { runTreeTopologyMutation } from "@/application/tree/treeTopologyMutationRegistry";
import { runTimelapseBodyReplacement } from "@/features/timelapse/bodyWriteMode";
import {
  emptySkipReport,
  fullRestoreScopeSet,
  parseAuxPayload,
  type AuxScope,
  type RawRow,
  type RestoreScope,
  type SkipReport,
} from "./projectSnapshotScopes";
import {
  applyNativeProjectSnapshotRestore,
  createNativeProjectSnapshot,
  loadNativeProjectSnapshotRestoreContext,
  type ProjectSnapshotRestoreContext,
  type RestoreLossNotice,
  type SnapshotInsertPlan,
  type SnapshotRestoreTable,
} from "./projectSnapshotNative";

export interface ProjectSnapshotMeta {
  id: string;
  name: string;
  description: string | null;
  entryCount: number;
  createdAt: string;
  isStructural: boolean;
}

export type RestoreFormat = "structural" | "legacy";

export interface RestoreResult {
  restoredCount: number;
  safetySnapshotId: string;
  format: RestoreFormat;
  skipped: SkipReport;
  dropped: RestoreLossNotice[];
  noOp: boolean;
}

export async function previewProjectSnapshotRestoreLoss(
  snapshotId: string,
  scopes: ReadonlySet<RestoreScope>,
): Promise<{
  structural: boolean;
  lossNotices: RestoreLossNotice[];
  /** `null` when Native did not say (an older build). */
  approvalLossCount: number | null;
}> {
  const context = await loadNativeProjectSnapshotRestoreContext(
    getCurrentProjectId(),
    snapshotId,
    scopes,
  );
  return {
    structural: context.structural,
    lossNotices: context.lossNotices ?? [],
    approvalLossCount:
      typeof context.approvalLossCount === "number"
        ? context.approvalLossCount
        : null,
  };
}

/**
 * Build a typed restore-plan insert. SQL generation and execution stay in the
 * shared Rust snapshot domain; renderer only computes dependency-safe rows.
 */
function buildInsert(
  table: SnapshotRestoreTable,
  row: RawRow,
  mode: "insert" | "replace" = "insert",
): SnapshotInsertPlan {
  return { table, row, mode };
}

// ── createProjectSnapshot ──────────────────────────────────────────

/**
 * Get the latest revision ID for an entity, or create one if content differs.
 *
 * `revision_create` answers `created: false` with the latest version's id when
 * the content is identical, so no re-read is needed (DR-DA2B-R3). A workspace
 * change ends the snapshot: its rows were read from the previous workspace. A
 * typed refusal (`REVISION_WRITE_REFUSED:`, e.g. the entity was deleted while
 * the snapshot was captured entity by entity) ends it the same way: a row
 * without its body version would restore the entity with an empty body
 * (`"{}"`), while the legacy statements always gave it one. The user creates
 * the snapshot again; the versions written before stay (harmless, prunable)
 * and no snapshot row is written (D-11 difference, DR-DA2-58 (e)).
 */
async function getOrCreateRevisionId(
  scope: RevisionWriteScope,
  entityType: EntityType,
  entityId: string,
  content: string,
): Promise<string | null> {
  const written = await writeRevision(scope, "revision_create", {
    entityType,
    entityId,
    content,
    snapshotType: "manual",
  });
  if (!scope.isCurrent()) {
    throw new Error(
      "workspace changed while the project snapshot was captured",
    );
  }
  if (!written) {
    throw new Error(
      "an entity changed while the project snapshot was captured",
    );
  }
  return written.id;
}

/**
 * Create a named project snapshot capturing the current state of every scope
 * (structural metadata + body content via content_versions pointer +
 * ancillary tables as aux JSON). The snapshot header row and every body row
 * (tree_nodes / codex / snippets / entries / aux) are written by the typed
 * native snapshot repository in one transaction, so a mid-write failure rolls
 * back the whole snapshot instead of leaving an incomplete restore candidate.
 * Body content is materialised into content_versions *before* the batch (via
 * getOrCreateRevisionId); those pointer rows are the only non-transactional
 * part, and any partial-failure leftovers there are harmless and prunable.
 * Restore *is* transactional too.
 */
export async function createProjectSnapshot(params: {
  name: string;
  description?: string;
}): Promise<{ id: string; entryCount: number }> {
  return createProjectSnapshotForProject(params, getCurrentProjectId());
}

async function createProjectSnapshotForProject(
  params: { name: string; description?: string },
  projectId: string,
): Promise<{ id: string; entryCount: number }> {
  const { name, description } = params;
  const revisionScope = captureWorkspaceWriteScope(projectId);
  const snapshotId = crypto.randomUUID();
  const now = new Date().toISOString();

  // Capture tree_nodes (scenes / notes / folders).
  // Folders have empty content; getOrCreateRevisionId is skipped for them.
  const nodes = await db
    .select()
    .from(treeNodes)
    .where(eq(treeNodes.projectId, projectId));

  const treeNodeRows: RawRow[] = [];
  const versionIds: string[] = [];
  for (const node of nodes) {
    const isContentEntity =
      node.nodeType === "scene" || node.nodeType === "note";
    let bodyVersionId: string | null = null;
    if (isContentEntity && node.content && node.content !== "{}") {
      bodyVersionId = await getOrCreateRevisionId(
        revisionScope,
        node.nodeType as EntityType,
        node.id,
        node.content,
      );
      if (bodyVersionId) versionIds.push(bodyVersionId);
    }
    treeNodeRows.push({
      snapshot_id: snapshotId,
      node_id: node.id,
      parent_id: node.parentId ?? null,
      node_type: node.nodeType,
      title: node.title,
      synopsis: node.synopsis ?? null,
      intent: node.intent ?? null,
      sort_order: node.sortOrder,
      story_time_order: node.storyTimeOrder ?? null,
      story_time_label: node.storyTimeLabel ?? null,
      pov_character_id: node.povCharacterId ?? null,
      location_id: node.locationId ?? null,
      // Chronicle（作中暦日付）: events と同じ日付モデルをシーンにも保存。
      chronicle_start_time: node.chronicleStartTime ?? null,
      chronicle_start_minute: node.chronicleStartMinute ?? null,
      chronicle_start_granularity: node.chronicleStartGranularity ?? "none",
      chronicle_end_time: node.chronicleEndTime ?? null,
      chronicle_end_minute: node.chronicleEndMinute ?? null,
      chronicle_end_granularity: node.chronicleEndGranularity ?? "none",
      chronicle_precision: node.chroniclePrecision ?? "exact",
      status: node.status ?? null,
      body_version_id: bodyVersionId,
      unplaced_beats_doc: node.unplacedBeatsDoc,
      char_count: node.charCount,
      created_at: node.createdAt,
      updated_at: node.updatedAt,
    });
  }

  // Capture codex_entries
  const codexRows = await db
    .select()
    .from(codexEntries)
    .where(eq(codexEntries.projectId, projectId));

  const codexSnapRows: RawRow[] = [];
  for (const entry of codexRows) {
    let bodyVersionId: string | null = null;
    if (entry.content && entry.content !== "{}") {
      bodyVersionId = await getOrCreateRevisionId(
        revisionScope,
        "codex_entry",
        entry.id,
        entry.content,
      );
      if (bodyVersionId) versionIds.push(bodyVersionId);
    }
    codexSnapRows.push({
      snapshot_id: snapshotId,
      entry_id: entry.id,
      type: entry.type,
      name: entry.name,
      parent_id: entry.parentId ?? null,
      aliases: entry.aliases ?? null,
      excluded_aliases: entry.excludedAliases ?? null,
      summary: entry.summary ?? null,
      icon: entry.icon ?? null,
      context_mode: entry.contextMode,
      children_budget: entry.childrenBudget,
      notes: entry.notes ?? null,
      body_version_id: bodyVersionId,
      created_at: entry.createdAt,
      updated_at: entry.updatedAt,
    });
  }

  // Capture snippets
  const snippetRows = await db
    .select()
    .from(snippets)
    .where(eq(snippets.projectId, projectId));

  const snippetSnapRows: RawRow[] = [];
  for (const snippet of snippetRows) {
    let bodyVersionId: string | null = null;
    if (snippet.content && snippet.content !== "{}") {
      bodyVersionId = await getOrCreateRevisionId(
        revisionScope,
        "snippet",
        snippet.id,
        snippet.content,
      );
      if (bodyVersionId) versionIds.push(bodyVersionId);
    }
    snippetSnapRows.push({
      snapshot_id: snapshotId,
      snippet_id: snippet.id,
      title: snippet.title,
      scene_id: snippet.sceneId ?? null,
      source_chat_message_id: snippet.sourceChatMessageId ?? null,
      body_version_id: bodyVersionId,
      created_at: snippet.createdAt,
      updated_at: snippet.updatedAt,
    });
  }

  await createNativeProjectSnapshot({
    projectId,
    snapshotId,
    name,
    description: description ?? null,
    createdAt: now,
    treeRows: treeNodeRows,
    codexRows: codexSnapRows,
    snippetRows: snippetSnapRows,
    versionIds,
  });
  return { id: snapshotId, entryCount: versionIds.length };
}

// ── listProjectSnapshots ───────────────────────────────────────────

export async function listProjectSnapshots(): Promise<ProjectSnapshotMeta[]> {
  const PROJECT_ID = getCurrentProjectId();
  const snaps = await db
    .select()
    .from(projectSnapshots)
    .where(eq(projectSnapshots.projectId, PROJECT_ID))
    .orderBy(desc(projectSnapshots.createdAt));

  if (snaps.length === 0) return [];
  const snapshotIds = snaps.map((s) => s.id);

  // 旧実装はスナップショット毎に COUNT を 2 本発行し 2N 回 IPC していた。
  // GROUP BY で 1 本ずつ（計 2 本）に集約し N+1 を解消する。
  const entryCounts = await db
    .select({
      snapshotId: projectSnapshotEntries.snapshotId,
      count: sql<number>`count(*)`,
    })
    .from(projectSnapshotEntries)
    .where(inArray(projectSnapshotEntries.snapshotId, snapshotIds))
    .groupBy(projectSnapshotEntries.snapshotId);
  const entryCountById = new Map(
    entryCounts.map((r) => [r.snapshotId, Number(r.count)]),
  );

  // Structural snapshots always write at least one row to
  // project_snapshot_aux (every aux scope, even empty ones). Legacy
  // snapshots never touch aux. A codex-only or snippet-only project
  // would have zero project_snapshot_tree_nodes rows but still be
  // structural — so checking aux instead of tree_nodes is correct.
  const auxCounts = await db
    .select({
      snapshotId: projectSnapshotAux.snapshotId,
      count: sql<number>`count(*)`,
    })
    .from(projectSnapshotAux)
    .where(inArray(projectSnapshotAux.snapshotId, snapshotIds))
    .groupBy(projectSnapshotAux.snapshotId);
  const auxCountById = new Map(
    auxCounts.map((r) => [r.snapshotId, Number(r.count)]),
  );

  return snaps.map((snap) => ({
    id: snap.id,
    name: snap.name,
    description: snap.description,
    entryCount: entryCountById.get(snap.id) ?? 0,
    createdAt: snap.createdAt,
    isStructural: (auxCountById.get(snap.id) ?? 0) > 0,
  }));
}

// ── deleteProjectSnapshot (unchanged behaviour) ────────────────────

/**
 * The legacy DELETE's CASCADE reaches the read-open snapshot child tables, so
 * the generic statement is refused while restricted; `project_snapshot_delete`
 * (M, DR-DA2-51) deletes the same rows through the same foreign keys and keeps
 * every `content_versions` row. An id that is not the current project's
 * deletes nothing.
 */
export async function deleteProjectSnapshot(snapshotId: string): Promise<void> {
  await invokeTypedWriter("project_snapshot_delete", {
    payload: { projectId: getCurrentProjectId(), snapshotId },
  });
}

// ── restoreProjectSnapshot ─────────────────────────────────────────

export interface RestoreOptions {
  scopes?: ReadonlySet<RestoreScope>;
  /** Reuse this operation id only when retrying the exact same restore. */
  requestId?: string;
}

interface RestoreAuthority {
  requestId: string;
  sessionId: string;
}

/** Build the dependency-safe insert plan; Rust owns wipe + transaction SQL. */
async function restoreStructural(
  projectId: string,
  snapshotId: string,
  scopes: ReadonlySet<RestoreScope>,
  context: ProjectSnapshotRestoreContext,
  authority: RestoreAuthority,
): Promise<{
  restoredCount: number;
  skipped: SkipReport;
  canonicalSequence: number;
  dropped: RestoreLossNotice[];
  noOp: boolean;
}> {
  const skipped = emptySkipReport();
  const inserts: SnapshotInsertPlan[] = [];

  // Live table set: snapshots may carry data for aux tables that don't
  // exist in this DB instance (e.g. browser-mock omits some). Filter any
  // insert whose target table isn't present.
  const liveTables = new Set(context.liveTables);
  function pushStmt(insert: SnapshotInsertPlan): void {
    if (!liveTables.has(insert.table)) return;
    inserts.push(insert);
  }

  const { treeRows, codexRows, snippetRows } = context;
  const auxByScope = new Map<AuxScope, RawRow[]>();
  for (const r of context.auxRows) {
    const scope = r.scope as AuxScope;
    auxByScope.set(scope, parseAuxPayload(r.payloadJson).rows);
  }

  const contentById = new Map(
    context.contentRows.map((row) => [row.id, row.content]),
  );

  // Live codex_entry ids that exist now — used when codex scope is not
  // selected to decide whether `pov_character_id` / `location_id` on
  // restored tree_nodes can keep their value or must be NULLed.
  const liveCodexIds = new Set(context.liveCodexIds);
  const liveCodexPhaseIds = new Set(context.liveCodexPhaseIds);

  // Live tree_node ids — used when body scope is not selected to decide
  // whether cross-scope FKs to tree_nodes can keep their value.
  const liveTreeNodeIds = new Set(context.liveTreeNodeIds);
  const liveSnippetIds = new Set(context.liveSnippetIds);
  const liveEventIds = new Set(context.liveEventIds);

  // Live codex_tag ids — used by snippet_entry_tags / codex_entry_tags when
  // codex scope is not selected (the codex_tags row may have been removed
  // post-snapshot).
  const liveCodexTagIds = new Set(context.liveCodexTagIds);

  let restoredCount = 0;

  // codex
  if (scopes.has("codex")) {
    for (const row of auxByScope.get("codex_types") ?? []) {
      // built-in trigger may have already created some types; INSERT OR
      // REPLACE so we end up with the snapshot's exact set including
      // any user-customised colour/icon.
      pushStmt(buildInsert("codex_types", row, "replace"));
    }
    for (const row of codexRows) {
      const content = row.body_version_id
        ? (contentById.get(String(row.body_version_id)) ?? "{}")
        : "{}";
      const fallbackNow = new Date().toISOString();
      pushStmt(
        buildInsert("codex_entries", {
          id: row.entry_id as string,
          project_id: projectId,
          parent_id: (row.parent_id as string | null) ?? null,
          type: row.type as string,
          name: row.name as string,
          aliases: (row.aliases as string | null) ?? null,
          excluded_aliases: (row.excluded_aliases as string | null) ?? null,
          summary: (row.summary as string | null) ?? null,
          content,
          icon: (row.icon as string | null) ?? null,
          tags_cache: null,
          context_mode: row.context_mode as string,
          children_budget: row.children_budget as string,
          source_chat_message_id: null,
          notes: (row.notes as string | null) ?? null,
          created_at: (row.created_at as string | null) ?? fallbackNow,
          updated_at: (row.updated_at as string | null) ?? fallbackNow,
        }),
      );
      restoredCount++;
    }
    for (const row of auxByScope.get("codex_tags") ?? []) {
      pushStmt(buildInsert("codex_tags", row));
    }
    for (const row of auxByScope.get("codex_detail_definitions") ?? []) {
      pushStmt(buildInsert("codex_detail_definitions", row));
    }
    for (const row of auxByScope.get("codex_detail_semantic_bindings") ?? []) {
      pushStmt(buildInsert("codex_detail_semantic_bindings", row));
    }
    for (const row of auxByScope.get("codex_entry_tags") ?? []) {
      pushStmt(buildInsert("codex_entry_tags", row));
    }
    for (const row of auxByScope.get("codex_detail_values") ?? []) {
      pushStmt(buildInsert("codex_detail_values", row));
    }
    for (const row of auxByScope.get("codex_entry_phases") ?? []) {
      pushStmt(buildInsert("codex_entry_phases", row));
    }
    for (const row of auxByScope.get("codex_phase_detail_overrides") ?? []) {
      pushStmt(buildInsert("codex_phase_detail_overrides", row));
    }
    for (const row of auxByScope.get("codex_quick_pins") ?? []) {
      pushStmt(buildInsert("codex_quick_pins", row));
    }
    for (const row of auxByScope.get("codex_dismissed_relations") ?? []) {
      pushStmt(buildInsert("codex_dismissed_relations", row));
    }
    for (const row of auxByScope.get("codex_relations") ?? []) {
      pushStmt(buildInsert("codex_relations", row));
    }
  }

  // body (tree_nodes + body-owned aux scopes)
  if (scopes.has("body")) {
    for (const row of treeRows) {
      const content = row.body_version_id
        ? (contentById.get(String(row.body_version_id)) ?? "{}")
        : "{}";
      // pov/location: if codex scope not selected and the codex entry no
      // longer exists in the live DB, NULL out the FK.
      const povId = (row.pov_character_id as string | null) ?? null;
      const locId = (row.location_id as string | null) ?? null;
      const safePov =
        scopes.has("codex") || povId === null || liveCodexIds.has(povId)
          ? povId
          : null;
      const safeLoc =
        scopes.has("codex") || locId === null || liveCodexIds.has(locId)
          ? locId
          : null;
      const fallbackNow = new Date().toISOString();
      pushStmt(
        buildInsert("tree_nodes", {
          id: row.node_id as string,
          project_id: projectId,
          parent_id: (row.parent_id as string | null) ?? null,
          node_type: row.node_type as string,
          title: row.title as string,
          synopsis: (row.synopsis as string | null) ?? null,
          intent: (row.intent as string | null) ?? null,
          sort_order: row.sort_order as string,
          story_time_order: (row.story_time_order as string | null) ?? null,
          story_time_label: (row.story_time_label as string | null) ?? null,
          pov_character_id: safePov,
          location_id: safeLoc,
          // Chronicle（作中暦日付）— 復元でシーン日付が消えないこと。
          // granularity / precision は NOT NULL のため coalesce で既定値を満たす。
          chronicle_start_time:
            (row.chronicle_start_time as number | null) ?? null,
          chronicle_start_minute:
            (row.chronicle_start_minute as number | null) ?? null,
          chronicle_start_granularity:
            (row.chronicle_start_granularity as string | null) ?? "none",
          chronicle_end_time: (row.chronicle_end_time as number | null) ?? null,
          chronicle_end_minute:
            (row.chronicle_end_minute as number | null) ?? null,
          chronicle_end_granularity:
            (row.chronicle_end_granularity as string | null) ?? "none",
          chronicle_precision:
            (row.chronicle_precision as string | null) ?? "exact",
          status: (row.status as string | null) ?? null,
          content,
          unplaced_beats_doc: (row.unplaced_beats_doc as string | null) ?? "[]",
          char_count: (row.char_count as number | null) ?? 0,
          unplaced_beat_preview: null,
          placed_beat_preview: null,
          created_at: (row.created_at as string | null) ?? fallbackNow,
          updated_at: (row.updated_at as string | null) ?? fallbackNow,
        }),
      );
      restoredCount++;
    }
    // body-owned aux (each may FK to codex; filter when codex is excluded)
    for (const row of auxByScope.get("authorship_spans") ?? []) {
      pushStmt(buildInsert("authorship_spans", row));
    }
    for (const row of auxByScope.get("post_effect_annotations") ?? []) {
      // run_id refs post_effect_runs (not in any scope, may be NULL). All
      // other FKs are scene_id (CASCADE, nullable) — body scope itself.
      pushStmt(buildInsert("post_effect_annotations", row));
    }
    for (const row of auxByScope.get("post_effect_annotation_relations") ??
      []) {
      pushStmt(buildInsert("post_effect_annotation_relations", row));
    }
    for (const row of auxByScope.get("scene_codex_pins") ?? []) {
      if (
        !scopes.has("codex") &&
        typeof row.entry_id === "string" &&
        !liveCodexIds.has(row.entry_id)
      ) {
        skipped.sceneCodexPins++;
        continue;
      }
      pushStmt(buildInsert("scene_codex_pins", row));
    }
    for (const row of auxByScope.get("scene_codex_mentions") ?? []) {
      if (
        !scopes.has("codex") &&
        typeof row.codex_entry_id === "string" &&
        !liveCodexIds.has(row.codex_entry_id)
      ) {
        skipped.sceneCodexMentions++;
        continue;
      }
      pushStmt(buildInsert("scene_codex_mentions", row));
    }
    for (const row of auxByScope.get("scene_beat_pov_cache") ?? []) {
      if (
        !scopes.has("codex") &&
        typeof row.pov_character_id === "string" &&
        !liveCodexIds.has(row.pov_character_id)
      ) {
        skipped.sceneBeatPovCache++;
        continue;
      }
      pushStmt(buildInsert("scene_beat_pov_cache", row));
    }
    // plot threads → scene-links → branches (parent-first; markers/branches FK
    // tree_nodes which are inserted above + threads inserted just here, so the
    // order satisfies FKs even without deferral). Threads were wiped above.
    for (const row of auxByScope.get("plot_threads") ?? []) {
      pushStmt(buildInsert("plot_threads", row));
    }
    for (const row of auxByScope.get("plot_thread_scene_links") ?? []) {
      pushStmt(buildInsert("plot_thread_scene_links", row));
    }
    for (const row of auxByScope.get("plot_thread_plans") ?? []) {
      pushStmt(buildInsert("plot_thread_plans", row, "replace"));
    }
    for (const row of auxByScope.get("plot_thread_branches") ?? []) {
      pushStmt(buildInsert("plot_thread_branches", row));
    }
    // Chronicle (作中年表): events → scene_events / event_participants /
    // event_relations → project_calendar. events is parent-first; its children
    // FK events (and tree_nodes / codex_entries), all inserted above or here.
    // events were wiped above. primary_codex_id / location_codex_id are
    // nullable FKs: when codex is excluded and the referenced entry is gone,
    // NULL them rather than dropping the event.
    for (const row of auxByScope.get("events") ?? []) {
      let primaryCodexId = (row.primary_codex_id as string | null) ?? null;
      let locationCodexId = (row.location_codex_id as string | null) ?? null;
      if (
        !scopes.has("codex") &&
        typeof primaryCodexId === "string" &&
        !liveCodexIds.has(primaryCodexId)
      ) {
        primaryCodexId = null;
        skipped.eventCodexRefCleared++;
      }
      if (
        !scopes.has("codex") &&
        typeof locationCodexId === "string" &&
        !liveCodexIds.has(locationCodexId)
      ) {
        locationCodexId = null;
        skipped.eventCodexRefCleared++;
      }
      // reveal_scene_id は tree_nodes(scene) を参照する FK。body 未選択かつ参照先
      // シーンが復元ツリーに無いと COMMIT 時 FK 失敗で復元全体が巻き戻る。codex/
      // payoffSceneId と同流儀で null 化（effectiveRevealSceneId が自動導出へ戻る）。
      let revealSceneId = (row.reveal_scene_id as string | null) ?? null;
      if (
        !scopes.has("body") &&
        typeof revealSceneId === "string" &&
        !liveTreeNodeIds.has(revealSceneId)
      ) {
        revealSceneId = null;
        skipped.eventRevealSceneCleared++;
      }
      // 作者の開示場面も、旧欄と同じ規則（参照先が復元ツリーに無ければ null 化し、同じ損失として数える）。
      // 元の行にキーが無い（作者の欄の追加より前に作った構造付きスナップショット）時は、キーを足さない。
      // 足すと、保存された行との照合（行全体の一致）が外れて復元全体が拒まれる。
      const hasAuthorKey = Object.hasOwn(row, "author_reveal_scene_id");
      let authorRevealSceneId = hasAuthorKey
        ? ((row.author_reveal_scene_id as string | null) ?? null)
        : undefined;
      if (
        !scopes.has("body") &&
        typeof authorRevealSceneId === "string" &&
        !liveTreeNodeIds.has(authorRevealSceneId)
      ) {
        authorRevealSceneId = null;
        skipped.eventRevealSceneCleared++;
      }
      pushStmt(
        buildInsert("events", {
          ...row,
          primary_codex_id: primaryCodexId,
          location_codex_id: locationCodexId,
          reveal_scene_id: revealSceneId,
          ...(hasAuthorKey
            ? { author_reveal_scene_id: authorRevealSceneId }
            : {}),
        }),
      );
    }
    for (const row of auxByScope.get("scene_events") ?? []) {
      pushStmt(
        buildInsert("scene_events", {
          ...row,
          // A structural restore is a new physical association incarnation.
          // Never revive the captured token: an older journal could otherwise
          // mistake the restored row for the association it originally owned.
          incarnation_token: crypto.randomUUID(),
        }),
      );
    }
    for (const row of auxByScope.get("event_participants") ?? []) {
      // codex_entry_id is NOT NULL FK. Codex unselected and entry missing → skip.
      if (
        !scopes.has("codex") &&
        typeof row.codex_entry_id === "string" &&
        !liveCodexIds.has(row.codex_entry_id)
      ) {
        skipped.eventParticipants++;
        continue;
      }
      pushStmt(buildInsert("event_participants", row));
    }
    for (const row of auxByScope.get("event_relations") ?? []) {
      pushStmt(buildInsert("event_relations", row));
    }
    for (const row of auxByScope.get("project_calendar") ?? []) {
      // The restore backend replaces this placeholder with a generation
      // derived from trusted live/snapshot DB state. Snapshot versions are
      // history, not valid write tokens for the restored Calendar.
      pushStmt(buildInsert("project_calendar", { ...row, version: 0 }));
    }
  }

  // snippet
  if (scopes.has("snippet")) {
    for (const row of snippetRows) {
      const content = row.body_version_id
        ? (contentById.get(String(row.body_version_id)) ?? "{}")
        : "{}";
      const sceneId = (row.scene_id as string | null) ?? null;
      const safeScene =
        scopes.has("body") || sceneId === null || liveTreeNodeIds.has(sceneId)
          ? sceneId
          : null;
      const fallbackNow = new Date().toISOString();
      pushStmt(
        buildInsert("snippets", {
          id: row.snippet_id as string,
          project_id: projectId,
          title: row.title as string,
          scene_id: safeScene,
          source_chat_message_id:
            (row.source_chat_message_id as string | null) ?? null,
          content,
          // Same columns as the Native canonical plan (project_snapshots.rs,
          // canonical_core_rows): Native rejects any other shape with
          // "does not match the owned snapshot". The snapshot keeps neither
          // the tags cache nor the usage counters.
          tags_cache: null,
          content_source: null,
          usage_count: 0,
          version: 0,
          created_at: (row.created_at as string | null) ?? fallbackNow,
          updated_at: (row.updated_at as string | null) ?? fallbackNow,
        }),
      );
      restoredCount++;
    }
    for (const row of auxByScope.get("snippet_entry_tags") ?? []) {
      // FK to codex_tags. If codex scope unselected and tag missing live, skip.
      if (
        !scopes.has("codex") &&
        typeof row.tag_id === "string" &&
        !liveCodexTagIds.has(row.tag_id)
      ) {
        continue; // not tracked individually in SkipReport
      }
      pushStmt(buildInsert("snippet_entry_tags", row));
    }
  }

  // labels
  if (scopes.has("labels")) {
    for (const row of auxByScope.get("labels") ?? []) {
      pushStmt(buildInsert("labels", row));
    }
    if (scopes.has("body")) {
      for (const row of auxByScope.get("tree_node_labels") ?? []) {
        pushStmt(buildInsert("tree_node_labels", row));
      }
    } else {
      const treeLabels = auxByScope.get("tree_node_labels") ?? [];
      // Restore rows whose node_id still exists in the live DB
      for (const row of treeLabels) {
        if (
          typeof row.node_id === "string" &&
          liveTreeNodeIds.has(row.node_id)
        ) {
          pushStmt(buildInsert("tree_node_labels", row));
        } else {
          skipped.treeNodeLabels++;
        }
      }
    }
  }

  // foreshadow
  if (scopes.has("foreshadow")) {
    const restoredSetupIds = new Set<string>();
    const restoredPayoffIds = new Set<string>();
    for (const row of auxByScope.get("foreshadows") ?? []) {
      let payoffSceneId = (row.payoff_scene_id as string | null) ?? null;
      if (
        !scopes.has("body") &&
        typeof payoffSceneId === "string" &&
        !liveTreeNodeIds.has(payoffSceneId)
      ) {
        payoffSceneId = null;
        skipped.foreshadowPayoffSceneCleared++;
      }
      pushStmt(
        buildInsert("foreshadows", { ...row, payoff_scene_id: payoffSceneId }),
      );
    }
    for (const row of auxByScope.get("foreshadow_setups") ?? []) {
      // scene_id is NOT NULL FK. Body unselected and scene missing → skip.
      if (
        !scopes.has("body") &&
        typeof row.scene_id === "string" &&
        !liveTreeNodeIds.has(row.scene_id)
      ) {
        skipped.foreshadowSetups++;
        continue;
      }
      pushStmt(buildInsert("foreshadow_setups", row));
      if (typeof row.id === "string") restoredSetupIds.add(row.id);
    }
    for (const row of auxByScope.get("foreshadow_payoffs") ?? []) {
      if (
        !scopes.has("body") &&
        typeof row.scene_id === "string" &&
        !liveTreeNodeIds.has(row.scene_id)
      ) {
        skipped.foreshadowPayoffs++;
        continue;
      }
      pushStmt(buildInsert("foreshadow_payoffs", row));
      if (typeof row.id === "string") restoredPayoffIds.add(row.id);
    }
    for (const row of auxByScope.get("foreshadow_setup_payoff_links") ?? []) {
      if (
        typeof row.setup_id !== "string" ||
        typeof row.payoff_id !== "string" ||
        !restoredSetupIds.has(row.setup_id) ||
        !restoredPayoffIds.has(row.payoff_id)
      ) {
        continue;
      }
      pushStmt(buildInsert("foreshadow_setup_payoff_links", row));
    }
    for (const row of auxByScope.get("foreshadow_codex_links") ?? []) {
      // codex_entry_id is NOT NULL FK. Codex unselected and missing → skip.
      if (
        !scopes.has("codex") &&
        typeof row.codex_entry_id === "string" &&
        !liveCodexIds.has(row.codex_entry_id)
      ) {
        skipped.foreshadowCodexLinks++;
        continue;
      }
      pushStmt(buildInsert("foreshadow_codex_links", row));
    }
  }

  // map
  if (scopes.has("map")) {
    for (const row of auxByScope.get("map_boards") ?? []) {
      pushStmt(buildInsert("map_boards", row));
    }
    for (const row of auxByScope.get("map_ai_branches") ?? []) {
      pushStmt(buildInsert("map_ai_branches", row));
    }
    for (const row of auxByScope.get("map_stickies") ?? []) {
      pushStmt(buildInsert("map_stickies", row));
    }
    for (const row of auxByScope.get("editor_stickies") ?? []) {
      const treeNodeId = (row.tree_node_id as string | null) ?? null;
      const codexEntryId = (row.codex_entry_id as string | null) ?? null;
      const phaseId = (row.phase_id as string | null) ?? null;
      const snippetId = (row.snippet_id as string | null) ?? null;
      const eventId = (row.chronicle_event_id as string | null) ?? null;
      const ownerUnavailable =
        (!scopes.has("body") &&
          treeNodeId !== null &&
          !liveTreeNodeIds.has(treeNodeId)) ||
        (!scopes.has("codex") &&
          codexEntryId !== null &&
          !liveCodexIds.has(codexEntryId)) ||
        (!scopes.has("codex") &&
          phaseId !== null &&
          !liveCodexPhaseIds.has(phaseId)) ||
        (!scopes.has("snippet") &&
          snippetId !== null &&
          !liveSnippetIds.has(snippetId)) ||
        (!scopes.has("body") && eventId !== null && !liveEventIds.has(eventId));
      if (ownerUnavailable) {
        skipped.editorStickies++;
        continue;
      }
      pushStmt(buildInsert("editor_stickies", row));
    }
    for (const row of auxByScope.get("map_frames") ?? []) {
      pushStmt(buildInsert("map_frames", row));
    }
    // A card is sent as the snapshot has it. The references of a card are never
    // cleared here: a card names exactly one thing (a CHECK), so a card whose
    // scene, Codex entry or Snippet is gone cannot be NULLed. Native decides
    // what falls away, after it has checked this plan against its own
    // (restore_missing_parents.rs, DR-SRX-27); a plan that already left it out
    // would not match.
    for (const row of auxByScope.get("map_node_positions") ?? []) {
      pushStmt(buildInsert("map_node_positions", row));
    }
    for (const row of auxByScope.get("map_edges") ?? []) {
      pushStmt(buildInsert("map_edges", row));
    }
  }

  // lint
  if (scopes.has("lint")) {
    for (const row of auxByScope.get("lint_term_dictionary") ?? []) {
      pushStmt(buildInsert("lint_term_dictionary", row));
    }
    if (scopes.has("body")) {
      for (const row of auxByScope.get("lint_ignored_diagnostics") ?? []) {
        pushStmt(buildInsert("lint_ignored_diagnostics", row));
      }
    } else {
      const ign = auxByScope.get("lint_ignored_diagnostics") ?? [];
      for (const row of ign) {
        if (
          typeof row.scene_id === "string" &&
          liveTreeNodeIds.has(row.scene_id)
        ) {
          pushStmt(buildInsert("lint_ignored_diagnostics", row));
        } else {
          skipped.lintIgnoredDiagnostics++;
        }
      }
    }
  }

  const applyResult = await applyNativeProjectSnapshotRestore({
    requestId: authority.requestId,
    sessionId: authority.sessionId,
    projectId,
    snapshotId,
    scopes: [...scopes],
    inserts,
  });
  return {
    restoredCount,
    skipped,
    canonicalSequence: applyResult.canonicalSequence,
    dropped: applyResult.dropped ?? [],
    noOp: applyResult.noOp ?? false,
  };
}

/**
 * Restore a project snapshot. Saves a safety snapshot first so the user can
 * always undo. New (structural) snapshots restore tree structure + content
 * + ancillary tables through one Native aggregate. Legacy content-only
 * snapshots are read-only until they gain the same atomic authority.
 *
 * `options.scopes` selects which scopes to restore (default: all). For
 * Legacy snapshots are listed and retained, but restore fails closed before
 * creating a safety snapshot or dispatching any domain write.
 */
export async function restoreProjectSnapshot(
  snapshotId: string,
  snapshotName: string,
  options: RestoreOptions = {},
): Promise<RestoreResult> {
  const projectId = getCurrentProjectId();
  // Capture the authority tuple before the first await. Every dispatch made
  // by this operation (including an exact retry supplied via options) uses
  // one immutable request/session identity.
  const authority: RestoreAuthority = {
    requestId: options.requestId ?? crypto.randomUUID(),
    sessionId: getRecorderSessionId(),
  };
  return runTimelapseBodyReplacement(
    { projectId },
    {
      commit: () =>
        runTreeTopologyMutation(() =>
          restoreProjectSnapshotWithAuthority(
            snapshotId,
            snapshotName,
            options,
            authority,
            projectId,
          ),
        ),
      project: async (result) => result,
    },
  );
}

async function restoreProjectSnapshotWithAuthority(
  snapshotId: string,
  snapshotName: string,
  options: RestoreOptions,
  authority: RestoreAuthority,
  projectId: string,
): Promise<RestoreResult> {
  const scopes = options.scopes
    ? new Set<RestoreScope>(options.scopes)
    : fullRestoreScopeSet();

  // 1. Load the project-scoped restore context through the typed native
  // repository. The backend rejects snapshots owned by another project.
  const context = await loadNativeProjectSnapshotRestoreContext(
    projectId,
    snapshotId,
    scopes,
  );

  if (!context.structural) {
    throw new Error(
      "PROJECT_SNAPSHOT_LEGACY_RESTORE_REQUIRES_NATIVE_AGGREGATE",
    );
  }

  // 2. Safety snapshot (always full). The ISO timestamp suffix keeps the
  // name unique per UNIQUE(project_id, name). This happens only after the
  // target has proven eligible for the atomic Native restore path.
  const safety = await createProjectSnapshotForProject(
    {
      name: `Before restore to '${snapshotName}' (${new Date().toISOString()})`,
    },
    projectId,
  );

  const { restoredCount, skipped, dropped, noOp } = await restoreStructural(
    projectId,
    snapshotId,
    scopes,
    context,
    authority,
  );
  if (scopes.has("codex")) {
    scheduleImeExportRefresh(projectId);
  }
  return {
    restoredCount,
    safetySnapshotId: safety.id,
    format: "structural",
    skipped,
    dropped,
    noOp,
  };
}
