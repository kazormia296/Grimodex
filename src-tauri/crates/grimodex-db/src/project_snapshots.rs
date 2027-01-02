//! Project snapshot persistence owned by the shared database layer.
//!
//! The renderer selects restore scopes and may propose dependency-safe rows,
//! but Native reconstructs the canonical plan from the owned snapshot and
//! trusted live references. Only an exact normalized plan is accepted, then
//! wipe, insert, audit, and Change Feed append commit in one transaction.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::Database;
use crate::change_events::AppendChangeEvent;
use crate::idempotency::{
    insert_idempotent_response, load_idempotent_response, payload_fingerprint, IdempotencyRequest,
};
use crate::migrate::{legacy_semantic_key_columns, LEGACY_DUPLICATE_TAG};
use crate::narrative_extraction::change_feed::{
    append_snapshot_restore_in_tx, narrative_snapshot_digest,
    AppendNarrativeChangeTransactionInput, NarrativeChangeCauseKind, NarrativeChangeEventInput,
    NarrativeChangeOrigin,
};
use crate::narrative_extraction::rotate_epoch_for_restore_in_tx;
use crate::narrative_extraction::{
    append_event_existence_decisions_in_tx, count_removed_event_proposals, EventExistenceChange,
    RemovedVia,
};

use crate::restore_version::{
    change_tail, next_restore_version, RestoreFloor, RestoreTable, JS_SAFE_INTEGER_MAX,
};

mod entity_settings;
mod restore_links;
mod restore_missing_parents;
#[cfg(test)]
mod restore_test_support;

pub use restore_links::LossNotice;

pub type RawRow = Map<String, Value>;

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RestoreScope {
    Body,
    Codex,
    Snippet,
    Map,
    Foreshadow,
    Labels,
    Lint,
}

impl RestoreScope {
    fn as_str(self) -> &'static str {
        match self {
            Self::Body => "body",
            Self::Codex => "codex",
            Self::Snippet => "snippet",
            Self::Map => "map",
            Self::Foreshadow => "foreshadow",
            Self::Labels => "labels",
            Self::Lint => "lint",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateProjectSnapshotPayload {
    pub project_id: String,
    pub snapshot_id: String,
    pub name: String,
    pub description: Option<String>,
    pub created_at: String,
    pub tree_rows: Vec<RawRow>,
    pub codex_rows: Vec<RawRow>,
    pub snippet_rows: Vec<RawRow>,
    pub version_ids: Vec<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SnapshotInsertMode {
    Insert,
    Replace,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SnapshotRestoreTable {
    CodexTypes,
    CodexEntries,
    CodexTags,
    CodexDetailDefinitions,
    CodexDetailSemanticBindings,
    CodexEntryTags,
    CodexDetailValues,
    CodexEntryPhases,
    CodexPhaseDetailOverrides,
    CodexQuickPins,
    CodexDismissedRelations,
    CodexRelations,
    TreeNodes,
    AuthorshipSpans,
    GenerationLogs,
    PostEffectAnnotations,
    PostEffectAnnotationRelations,
    SceneCodexPins,
    SceneCodexMentions,
    SceneBeatPovCache,
    PlotThreads,
    PlotThreadSceneLinks,
    PlotThreadPlans,
    PlotThreadBranches,
    Events,
    SceneEvents,
    EventParticipants,
    EventRelations,
    ProjectCalendar,
    Snippets,
    SnippetEntryTags,
    Labels,
    TreeNodeLabels,
    Foreshadows,
    ForeshadowSetups,
    ForeshadowPayoffs,
    ForeshadowSetupPayoffLinks,
    ForeshadowCodexLinks,
    MapBoards,
    MapAiBranches,
    MapStickies,
    EditorStickies,
    MapFrames,
    MapNodePositions,
    MapEdges,
    LintTermDictionary,
    LintIgnoredDiagnostics,
}

impl SnapshotRestoreTable {
    fn as_str(self) -> &'static str {
        match self {
            Self::CodexTypes => "codex_types",
            Self::CodexEntries => "codex_entries",
            Self::CodexTags => "codex_tags",
            Self::CodexDetailDefinitions => "codex_detail_definitions",
            Self::CodexDetailSemanticBindings => "codex_detail_semantic_bindings",
            Self::CodexEntryTags => "codex_entry_tags",
            Self::CodexDetailValues => "codex_detail_values",
            Self::CodexEntryPhases => "codex_entry_phases",
            Self::CodexPhaseDetailOverrides => "codex_phase_detail_overrides",
            Self::CodexQuickPins => "codex_quick_pins",
            Self::CodexDismissedRelations => "codex_dismissed_relations",
            Self::CodexRelations => "codex_relations",
            Self::TreeNodes => "tree_nodes",
            Self::AuthorshipSpans => "authorship_spans",
            Self::GenerationLogs => "generation_logs",
            Self::PostEffectAnnotations => "post_effect_annotations",
            Self::PostEffectAnnotationRelations => "post_effect_annotation_relations",
            Self::SceneCodexPins => "scene_codex_pins",
            Self::SceneCodexMentions => "scene_codex_mentions",
            Self::SceneBeatPovCache => "scene_beat_pov_cache",
            Self::PlotThreads => "plot_threads",
            Self::PlotThreadSceneLinks => "plot_thread_scene_links",
            Self::PlotThreadPlans => "plot_thread_plans",
            Self::PlotThreadBranches => "plot_thread_branches",
            Self::Events => "events",
            Self::SceneEvents => "scene_events",
            Self::EventParticipants => "event_participants",
            Self::EventRelations => "event_relations",
            Self::ProjectCalendar => "project_calendar",
            Self::Snippets => "snippets",
            Self::SnippetEntryTags => "snippet_entry_tags",
            Self::Labels => "labels",
            Self::TreeNodeLabels => "tree_node_labels",
            Self::Foreshadows => "foreshadows",
            Self::ForeshadowSetups => "foreshadow_setups",
            Self::ForeshadowPayoffs => "foreshadow_payoffs",
            Self::ForeshadowSetupPayoffLinks => "foreshadow_setup_payoff_links",
            Self::ForeshadowCodexLinks => "foreshadow_codex_links",
            Self::MapBoards => "map_boards",
            Self::MapAiBranches => "map_ai_branches",
            Self::MapStickies => "map_stickies",
            Self::EditorStickies => "editor_stickies",
            Self::MapFrames => "map_frames",
            Self::MapNodePositions => "map_node_positions",
            Self::MapEdges => "map_edges",
            Self::LintTermDictionary => "lint_term_dictionary",
            Self::LintIgnoredDiagnostics => "lint_ignored_diagnostics",
        }
    }

    fn owner(self) -> RestoreScope {
        match self {
            Self::CodexTypes
            | Self::CodexEntries
            | Self::CodexTags
            | Self::CodexDetailDefinitions
            | Self::CodexDetailSemanticBindings
            | Self::CodexEntryTags
            | Self::CodexDetailValues
            | Self::CodexEntryPhases
            | Self::CodexPhaseDetailOverrides
            | Self::CodexQuickPins
            | Self::CodexDismissedRelations
            | Self::CodexRelations => RestoreScope::Codex,
            Self::TreeNodes
            | Self::AuthorshipSpans
            | Self::GenerationLogs
            | Self::PostEffectAnnotations
            | Self::PostEffectAnnotationRelations
            | Self::SceneCodexPins
            | Self::SceneCodexMentions
            | Self::SceneBeatPovCache
            | Self::PlotThreads
            | Self::PlotThreadSceneLinks
            | Self::PlotThreadPlans
            | Self::PlotThreadBranches
            | Self::Events
            | Self::SceneEvents
            | Self::EventParticipants
            | Self::EventRelations
            | Self::ProjectCalendar => RestoreScope::Body,
            Self::Snippets | Self::SnippetEntryTags => RestoreScope::Snippet,
            Self::Labels | Self::TreeNodeLabels => RestoreScope::Labels,
            Self::Foreshadows
            | Self::ForeshadowSetups
            | Self::ForeshadowPayoffs
            | Self::ForeshadowSetupPayoffLinks
            | Self::ForeshadowCodexLinks => RestoreScope::Foreshadow,
            Self::MapBoards
            | Self::MapAiBranches
            | Self::MapStickies
            | Self::EditorStickies
            | Self::MapFrames
            | Self::MapNodePositions
            | Self::MapEdges => RestoreScope::Map,
            Self::LintTermDictionary | Self::LintIgnoredDiagnostics => RestoreScope::Lint,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotInsertPlan {
    pub table: SnapshotRestoreTable,
    pub row: RawRow,
    pub mode: SnapshotInsertMode,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyProjectSnapshotRestorePayload {
    pub request_id: String,
    pub session_id: String,
    pub project_id: String,
    pub snapshot_id: String,
    pub scopes: Vec<RestoreScope>,
    pub inserts: Vec<SnapshotInsertPlan>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyProjectSnapshotRestoreResult {
    pub canonical_sequence: i64,
    pub change_event_uid: Option<String>,
    pub maintenance_transaction_id: Option<String>,
    pub no_op: bool,
    /// Links of the scopes that were not selected whose target the restore
    /// removed, and rows of the snapshot the restore left out or cleared
    /// because the parent they name is gone, by kind (DR-SRX-10, DR-SRX-26).
    /// A result stored by an earlier version has none.
    #[serde(default)]
    pub dropped: Vec<LossNotice>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotAuxRow {
    pub scope: String,
    pub payload_json: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotContentRow {
    pub id: String,
    pub content: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSnapshotRestoreContext {
    pub structural: bool,
    pub live_tables: Vec<String>,
    pub tree_rows: Vec<RawRow>,
    pub codex_rows: Vec<RawRow>,
    pub snippet_rows: Vec<RawRow>,
    pub aux_rows: Vec<SnapshotAuxRow>,
    pub content_rows: Vec<SnapshotContentRow>,
    pub live_codex_ids: Vec<String>,
    pub live_codex_phase_ids: Vec<String>,
    pub live_tree_node_ids: Vec<String>,
    pub live_snippet_ids: Vec<String>,
    pub live_event_ids: Vec<String>,
    pub live_codex_tag_ids: Vec<String>,
    /// What a restore of the requested scopes could not give back (live links
    /// of the other scopes and snapshot rows whose parent is gone), counted
    /// before anything is written (DR-SRX-10, DR-SRX-26).
    pub loss_notices: Vec<LossNotice>,
    pub approval_loss_count: usize,
}

struct AuxSpec {
    scope: &'static str,
    owner: RestoreScope,
    table: &'static str,
    predicate: &'static str,
    binds: usize,
}

const AUX_SPECS: &[AuxSpec] = &[
    AuxSpec { scope: "codex_types", owner: RestoreScope::Codex, table: "codex_types", predicate: "project_id = ?", binds: 1 },
    AuxSpec { scope: "codex_tags", owner: RestoreScope::Codex, table: "codex_tags", predicate: "project_id = ?", binds: 1 },
    AuxSpec { scope: "codex_entry_tags", owner: RestoreScope::Codex, table: "codex_entry_tags", predicate: "entry_id IN (SELECT id FROM codex_entries WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "codex_detail_definitions", owner: RestoreScope::Codex, table: "codex_detail_definitions", predicate: "project_id = ?", binds: 1 },
    AuxSpec { scope: "codex_detail_semantic_bindings", owner: RestoreScope::Codex, table: "codex_detail_semantic_bindings", predicate: "project_id = ?", binds: 1 },
    AuxSpec { scope: "codex_detail_values", owner: RestoreScope::Codex, table: "codex_detail_values", predicate: "entry_id IN (SELECT id FROM codex_entries WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "codex_entry_phases", owner: RestoreScope::Codex, table: "codex_entry_phases", predicate: "entry_id IN (SELECT id FROM codex_entries WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "codex_phase_detail_overrides", owner: RestoreScope::Codex, table: "codex_phase_detail_overrides", predicate: "phase_id IN (SELECT id FROM codex_entry_phases WHERE entry_id IN (SELECT id FROM codex_entries WHERE project_id = ?))", binds: 1 },
    AuxSpec { scope: "codex_quick_pins", owner: RestoreScope::Codex, table: "codex_quick_pins", predicate: "entry_id IN (SELECT id FROM codex_entries WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "codex_dismissed_relations", owner: RestoreScope::Codex, table: "codex_dismissed_relations", predicate: "entry_id IN (SELECT id FROM codex_entries WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "codex_relations", owner: RestoreScope::Codex, table: "codex_relations", predicate: "project_id = ?", binds: 1 },
    AuxSpec { scope: "snippet_entry_tags", owner: RestoreScope::Snippet, table: "snippet_entry_tags", predicate: "snippet_id IN (SELECT id FROM snippets WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "labels", owner: RestoreScope::Labels, table: "labels", predicate: "project_id = ?", binds: 1 },
    AuxSpec { scope: "tree_node_labels", owner: RestoreScope::Labels, table: "tree_node_labels", predicate: "node_id IN (SELECT id FROM tree_nodes WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "foreshadows", owner: RestoreScope::Foreshadow, table: "foreshadows", predicate: "project_id = ?", binds: 1 },
    AuxSpec { scope: "foreshadow_setups", owner: RestoreScope::Foreshadow, table: "foreshadow_setups", predicate: "foreshadow_id IN (SELECT id FROM foreshadows WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "foreshadow_payoffs", owner: RestoreScope::Foreshadow, table: "foreshadow_payoffs", predicate: "foreshadow_id IN (SELECT id FROM foreshadows WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "foreshadow_setup_payoff_links", owner: RestoreScope::Foreshadow, table: "foreshadow_setup_payoff_links", predicate: "setup_id IN (SELECT id FROM foreshadow_setups WHERE foreshadow_id IN (SELECT id FROM foreshadows WHERE project_id = ?))", binds: 1 },
    AuxSpec { scope: "foreshadow_codex_links", owner: RestoreScope::Foreshadow, table: "foreshadow_codex_links", predicate: "foreshadow_id IN (SELECT id FROM foreshadows WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "map_boards", owner: RestoreScope::Map, table: "map_boards", predicate: "project_id = ?", binds: 1 },
    AuxSpec { scope: "map_ai_branches", owner: RestoreScope::Map, table: "map_ai_branches", predicate: "board_id IN (SELECT id FROM map_boards WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "map_stickies", owner: RestoreScope::Map, table: "map_stickies", predicate: "board_id IN (SELECT id FROM map_boards WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "editor_stickies", owner: RestoreScope::Map, table: "editor_stickies", predicate: "project_id = ?", binds: 1 },
    AuxSpec { scope: "map_node_positions", owner: RestoreScope::Map, table: "map_node_positions", predicate: "board_id IN (SELECT id FROM map_boards WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "map_edges", owner: RestoreScope::Map, table: "map_edges", predicate: "board_id IN (SELECT id FROM map_boards WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "map_frames", owner: RestoreScope::Map, table: "map_frames", predicate: "board_id IN (SELECT id FROM map_boards WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "lint_ignored_diagnostics", owner: RestoreScope::Lint, table: "lint_ignored_diagnostics", predicate: "scene_id IN (SELECT id FROM tree_nodes WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "lint_term_dictionary", owner: RestoreScope::Lint, table: "lint_term_dictionary", predicate: "project_id = ?", binds: 1 },
    AuxSpec { scope: "authorship_spans", owner: RestoreScope::Body, table: "authorship_spans", predicate: "(node_id IN (SELECT id FROM tree_nodes WHERE project_id = ?) OR codex_entry_id IN (SELECT id FROM codex_entries WHERE project_id = ?) OR snippet_id IN (SELECT id FROM snippets WHERE project_id = ?) OR detail_value_id IN (SELECT id FROM codex_detail_values WHERE entry_id IN (SELECT id FROM codex_entries WHERE project_id = ?)) OR sticky_id IN (SELECT id FROM map_stickies WHERE board_id IN (SELECT id FROM map_boards WHERE project_id = ?)))", binds: 5 },
    AuxSpec { scope: "generation_logs", owner: RestoreScope::Body, table: "generation_logs", predicate: "project_id = ?", binds: 1 },
    AuxSpec { scope: "post_effect_annotations", owner: RestoreScope::Body, table: "post_effect_annotations", predicate: "scene_id IN (SELECT id FROM tree_nodes WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "post_effect_annotation_relations", owner: RestoreScope::Body, table: "post_effect_annotation_relations", predicate: "annotation_a_id IN (SELECT id FROM post_effect_annotations WHERE scene_id IN (SELECT id FROM tree_nodes WHERE project_id = ?))", binds: 1 },
    AuxSpec { scope: "scene_codex_pins", owner: RestoreScope::Body, table: "scene_codex_pins", predicate: "scene_id IN (SELECT id FROM tree_nodes WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "scene_codex_mentions", owner: RestoreScope::Body, table: "scene_codex_mentions", predicate: "scene_id IN (SELECT id FROM tree_nodes WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "scene_beat_pov_cache", owner: RestoreScope::Body, table: "scene_beat_pov_cache", predicate: "scene_id IN (SELECT id FROM tree_nodes WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "plot_threads", owner: RestoreScope::Body, table: "plot_threads", predicate: "project_id = ?", binds: 1 },
    AuxSpec { scope: "plot_thread_scene_links", owner: RestoreScope::Body, table: "plot_thread_scene_links", predicate: "thread_id IN (SELECT id FROM plot_threads WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "plot_thread_plans", owner: RestoreScope::Body, table: "plot_thread_plans", predicate: "thread_id IN (SELECT id FROM plot_threads WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "plot_thread_branches", owner: RestoreScope::Body, table: "plot_thread_branches", predicate: "project_id = ?", binds: 1 },
    AuxSpec { scope: "events", owner: RestoreScope::Body, table: "events", predicate: "project_id = ?", binds: 1 },
    AuxSpec { scope: "event_relations", owner: RestoreScope::Body, table: "event_relations", predicate: "project_id = ?", binds: 1 },
    AuxSpec { scope: "scene_events", owner: RestoreScope::Body, table: "scene_events", predicate: "event_id IN (SELECT id FROM events WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "event_participants", owner: RestoreScope::Body, table: "event_participants", predicate: "event_id IN (SELECT id FROM events WHERE project_id = ?)", binds: 1 },
    AuxSpec { scope: "project_calendar", owner: RestoreScope::Body, table: "project_calendar", predicate: "project_id = ?", binds: 1 },
];

fn require_non_empty(value: &str, field: &str) -> anyhow::Result<()> {
    if value.is_empty() {
        anyhow::bail!("project snapshot {field} must not be empty");
    }
    Ok(())
}

fn table_exists(conn: &Connection, table: &str) -> anyhow::Result<bool> {
    Ok(conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
            params![table],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

fn ensure_project_exists(conn: &Connection, project_id: &str) -> anyhow::Result<()> {
    let exists = conn
        .query_row(
            "SELECT 1 FROM projects WHERE id = ?1",
            params![project_id],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if !exists {
        anyhow::bail!("project snapshot project '{project_id}' does not exist");
    }
    Ok(())
}

fn ensure_snapshot_owned(
    conn: &Connection,
    project_id: &str,
    snapshot_id: &str,
) -> anyhow::Result<()> {
    let exists = conn
        .query_row(
            "SELECT 1 FROM project_snapshots WHERE id = ?1 AND project_id = ?2",
            params![snapshot_id, project_id],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if !exists {
        anyhow::bail!("project snapshot '{snapshot_id}' is not owned by project '{project_id}'");
    }
    Ok(())
}

fn raw_value(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(number) => Value::Number(number.into()),
        ValueRef::Real(number) => serde_json::Number::from_f64(number)
            .map(Value::Number)
            .unwrap_or(Value::Null),
        ValueRef::Text(text) => Value::String(String::from_utf8_lossy(text).into_owned()),
        ValueRef::Blob(blob) => Value::String(format!("[blob {} bytes]", blob.len())),
    }
}

fn query_rows(conn: &Connection, sql: &str, params: &[SqlValue]) -> anyhow::Result<Vec<RawRow>> {
    let mut statement = conn.prepare(sql)?;
    let column_names: Vec<String> = statement
        .column_names()
        .map(|name| name.to_string())
        .collect();
    let rows = statement.query_map(params_from_iter(params.iter()), |row| {
        let mut result = RawRow::new();
        for (index, name) in column_names.iter().enumerate() {
            result.insert(name.clone(), raw_value(row.get_ref(index)?));
        }
        Ok(result)
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

fn query_strings(conn: &Connection, sql: &str, params: &[SqlValue]) -> anyhow::Result<Vec<String>> {
    let mut statement = conn.prepare(sql)?;
    let rows = statement.query_map(params_from_iter(params.iter()), |row| row.get(0))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

#[derive(Clone)]
struct SnapshotFeedObjectState {
    object_key: Value,
    rows: BTreeMap<String, Value>,
    canonical_snapshot: Value,
    version: Option<i64>,
    has_root_version: bool,
    change_kind: &'static str,
}

fn required_snapshot_row_id<'a>(
    row: &'a RawRow,
    field: &str,
    table: SnapshotRestoreTable,
) -> anyhow::Result<&'a str> {
    row.get(field)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            anyhow::anyhow!(
                "project snapshot Feed row '{}.{}' has no identity",
                table.as_str(),
                field
            )
        })
}

fn snapshot_component(component_kind: &str, id: &str) -> Value {
    json!({
        "kind": "component",
        "componentId": format!("{component_kind}:{id}"),
    })
}

fn snapshot_feed_object_keys(
    conn: &Connection,
    table: SnapshotRestoreTable,
    row: &RawRow,
) -> anyhow::Result<Vec<(Value, bool)>> {
    let one = |key: Value, root: bool| Ok(vec![(key, root)]);
    match table {
        SnapshotRestoreTable::TreeNodes => {
            let id = required_snapshot_row_id(row, "id", table)?;
            if row.get("node_type").and_then(Value::as_str) == Some("scene") {
                one(json!({ "kind": "scene", "sceneId": id }), true)
            } else {
                one(snapshot_component("tree-node", id), true)
            }
        }
        SnapshotRestoreTable::CodexEntries => one(
            json!({
                "kind": "codex-entry",
                "entryId": required_snapshot_row_id(row, "id", table)?,
            }),
            true,
        ),
        SnapshotRestoreTable::CodexRelations => one(
            json!({
                "kind": "codex-relation",
                "relationId": required_snapshot_row_id(row, "id", table)?,
            }),
            true,
        ),
        SnapshotRestoreTable::CodexEntryPhases => one(
            json!({
                "kind": "codex-phase",
                "phaseId": required_snapshot_row_id(row, "id", table)?,
            }),
            true,
        ),
        SnapshotRestoreTable::PlotThreads => one(
            json!({
                "kind": "plot-thread",
                "threadId": required_snapshot_row_id(row, "id", table)?,
            }),
            true,
        ),
        SnapshotRestoreTable::Events => one(
            json!({
                "kind": "chronicle-event",
                "eventId": required_snapshot_row_id(row, "id", table)?,
            }),
            true,
        ),
        SnapshotRestoreTable::ProjectCalendar => one(
            json!({
                "kind": "calendar",
                "calendarRef": required_snapshot_row_id(row, "project_id", table)?,
            }),
            true,
        ),
        SnapshotRestoreTable::Foreshadows => one(
            json!({
                "kind": "foreshadow",
                "foreshadowId": required_snapshot_row_id(row, "id", table)?,
            }),
            true,
        ),
        SnapshotRestoreTable::Snippets => one(
            snapshot_component("snippet", required_snapshot_row_id(row, "id", table)?),
            true,
        ),
        SnapshotRestoreTable::CodexTypes => one(
            snapshot_component("codex-type", required_snapshot_row_id(row, "id", table)?),
            true,
        ),
        SnapshotRestoreTable::CodexTags => one(
            snapshot_component("codex-tag", required_snapshot_row_id(row, "id", table)?),
            true,
        ),
        SnapshotRestoreTable::CodexDetailDefinitions => one(
            snapshot_component(
                "codex-detail-definition",
                required_snapshot_row_id(row, "id", table)?,
            ),
            true,
        ),
        SnapshotRestoreTable::CodexDetailSemanticBindings => one(
            snapshot_component(
                "codex_semantic_binding",
                required_snapshot_row_id(row, "id", table)?,
            ),
            true,
        ),
        SnapshotRestoreTable::CodexDetailValues => one(
            snapshot_component(
                "codex-detail-value",
                &format!(
                    "{}:{}",
                    required_snapshot_row_id(row, "entry_id", table)?,
                    required_snapshot_row_id(row, "definition_id", table)?,
                ),
            ),
            true,
        ),
        SnapshotRestoreTable::CodexEntryTags
        | SnapshotRestoreTable::CodexQuickPins
        | SnapshotRestoreTable::CodexDismissedRelations => one(
            json!({
                "kind": "codex-entry",
                "entryId": required_snapshot_row_id(row, "entry_id", table)?,
            }),
            false,
        ),
        SnapshotRestoreTable::CodexPhaseDetailOverrides => one(
            json!({
                "kind": "codex-phase",
                "phaseId": required_snapshot_row_id(row, "phase_id", table)?,
            }),
            false,
        ),
        SnapshotRestoreTable::SnippetEntryTags => one(
            snapshot_component(
                "snippet",
                required_snapshot_row_id(row, "snippet_id", table)?,
            ),
            false,
        ),
        SnapshotRestoreTable::Labels => one(
            snapshot_component("label", required_snapshot_row_id(row, "id", table)?),
            true,
        ),
        SnapshotRestoreTable::TreeNodeLabels => {
            let node_id = required_snapshot_row_id(row, "node_id", table)?;
            let node_type = conn
                .query_row(
                    "SELECT node_type FROM tree_nodes WHERE id = ?1",
                    params![node_id],
                    |row| row.get::<_, String>(0),
                )
                .optional()?;
            if node_type.as_deref() == Some("scene") {
                one(json!({ "kind": "scene", "sceneId": node_id }), false)
            } else {
                one(snapshot_component("tree-node", node_id), false)
            }
        }
        SnapshotRestoreTable::SceneCodexPins
        | SnapshotRestoreTable::SceneCodexMentions
        | SnapshotRestoreTable::SceneBeatPovCache
        | SnapshotRestoreTable::PostEffectAnnotations
        | SnapshotRestoreTable::LintIgnoredDiagnostics => {
            let field = match table {
                SnapshotRestoreTable::PostEffectAnnotations
                | SnapshotRestoreTable::LintIgnoredDiagnostics
                | SnapshotRestoreTable::SceneCodexPins
                | SnapshotRestoreTable::SceneCodexMentions
                | SnapshotRestoreTable::SceneBeatPovCache => "scene_id",
                _ => unreachable!(),
            };
            one(
                json!({
                    "kind": "scene",
                    "sceneId": required_snapshot_row_id(row, field, table)?,
                }),
                false,
            )
        }
        SnapshotRestoreTable::ForeshadowSetups
        | SnapshotRestoreTable::ForeshadowPayoffs
        | SnapshotRestoreTable::ForeshadowSetupPayoffLinks
        | SnapshotRestoreTable::ForeshadowCodexLinks => one(
            json!({
                "kind": "foreshadow",
                "foreshadowId": required_snapshot_row_id(row, "foreshadow_id", table)?,
            }),
            false,
        ),
        SnapshotRestoreTable::PlotThreadPlans => Ok(Vec::new()),
        SnapshotRestoreTable::PlotThreadSceneLinks => one(
            snapshot_component(
                "plot_thread_marker",
                required_snapshot_row_id(row, "id", table)?,
            ),
            true,
        ),
        SnapshotRestoreTable::PlotThreadBranches => one(
            snapshot_component(
                "plot_thread_branch",
                required_snapshot_row_id(row, "id", table)?,
            ),
            true,
        ),
        SnapshotRestoreTable::SceneEvents | SnapshotRestoreTable::EventParticipants => one(
            json!({
                "kind": "chronicle-event",
                "eventId": required_snapshot_row_id(row, "event_id", table)?,
            }),
            false,
        ),
        SnapshotRestoreTable::EventRelations => {
            let cause = required_snapshot_row_id(row, "cause_event_id", table)?;
            let effect = required_snapshot_row_id(row, "effect_event_id", table)?;
            let mut keys = vec![(
                json!({ "kind": "chronicle-event", "eventId": cause }),
                false,
            )];
            if effect != cause {
                keys.push((
                    json!({ "kind": "chronicle-event", "eventId": effect }),
                    false,
                ));
            }
            Ok(keys)
        }
        SnapshotRestoreTable::MapBoards => one(
            snapshot_component("map-board", required_snapshot_row_id(row, "id", table)?),
            true,
        ),
        SnapshotRestoreTable::MapAiBranches => one(
            snapshot_component("map-ai-branch", required_snapshot_row_id(row, "id", table)?),
            true,
        ),
        SnapshotRestoreTable::MapStickies => one(
            snapshot_component("map-sticky", required_snapshot_row_id(row, "id", table)?),
            true,
        ),
        SnapshotRestoreTable::EditorStickies => one(
            snapshot_component("editor-sticky", required_snapshot_row_id(row, "id", table)?),
            true,
        ),
        SnapshotRestoreTable::MapFrames => one(
            snapshot_component("map-frame", required_snapshot_row_id(row, "id", table)?),
            true,
        ),
        SnapshotRestoreTable::MapNodePositions => one(
            snapshot_component("map-position", required_snapshot_row_id(row, "id", table)?),
            true,
        ),
        SnapshotRestoreTable::MapEdges => one(
            snapshot_component("map-edge", required_snapshot_row_id(row, "id", table)?),
            true,
        ),
        SnapshotRestoreTable::LintTermDictionary => one(
            snapshot_component("lint-term", required_snapshot_row_id(row, "id", table)?),
            true,
        ),
        SnapshotRestoreTable::GenerationLogs => {
            if let Some(scene_id) = row.get("scene_node_id").and_then(Value::as_str) {
                one(json!({ "kind": "scene", "sceneId": scene_id }), false)
            } else {
                one(
                    snapshot_component(
                        "generation-log",
                        required_snapshot_row_id(row, "id", table)?,
                    ),
                    true,
                )
            }
        }
        SnapshotRestoreTable::PostEffectAnnotationRelations => one(
            snapshot_component(
                "post-effect-relation",
                required_snapshot_row_id(row, "id", table)?,
            ),
            true,
        ),
        SnapshotRestoreTable::AuthorshipSpans => {
            for (field, kind) in [
                ("node_id", "scene"),
                ("codex_entry_id", "codex-entry"),
                ("snippet_id", "snippet"),
                ("detail_value_id", "codex_detail_value"),
                ("sticky_id", "map-sticky"),
            ] {
                let Some(id) = row.get(field).and_then(Value::as_str) else {
                    continue;
                };
                return match kind {
                    "scene" => one(json!({ "kind": "scene", "sceneId": id }), false),
                    "codex-entry" => one(json!({ "kind": "codex-entry", "entryId": id }), false),
                    component => one(snapshot_component(component, id), false),
                };
            }
            one(
                snapshot_component(
                    "authorship-span",
                    required_snapshot_row_id(row, "id", table)?,
                ),
                true,
            )
        }
    }
}

fn snapshot_feed_change_kind(table: SnapshotRestoreTable) -> &'static str {
    match table {
        SnapshotRestoreTable::TreeNodes
        | SnapshotRestoreTable::AuthorshipSpans
        | SnapshotRestoreTable::GenerationLogs
        | SnapshotRestoreTable::PostEffectAnnotations => "content",
        SnapshotRestoreTable::ProjectCalendar => "calendar",
        SnapshotRestoreTable::LintTermDictionary | SnapshotRestoreTable::LintIgnoredDiagnostics => {
            "policy"
        }
        SnapshotRestoreTable::PlotThreadSceneLinks
        | SnapshotRestoreTable::PlotThreadBranches
        | SnapshotRestoreTable::SceneEvents
        | SnapshotRestoreTable::EventParticipants
        | SnapshotRestoreTable::EventRelations
        | SnapshotRestoreTable::CodexEntryTags
        | SnapshotRestoreTable::SnippetEntryTags
        | SnapshotRestoreTable::TreeNodeLabels
        | SnapshotRestoreTable::ForeshadowSetupPayoffLinks
        | SnapshotRestoreTable::ForeshadowCodexLinks
        | SnapshotRestoreTable::MapNodePositions
        | SnapshotRestoreTable::MapEdges => "association",
        _ => "metadata",
    }
}

fn merge_snapshot_change_kind(current: &'static str, incoming: &'static str) -> &'static str {
    let rank = |kind: &str| match kind {
        "content" => 4,
        "calendar" | "policy" => 3,
        "association" => 2,
        _ => 1,
    };
    if rank(incoming) > rank(current) {
        incoming
    } else {
        current
    }
}

fn snapshot_table_has_canonical_narrative_root(table: SnapshotRestoreTable) -> bool {
    !matches!(
        table,
        SnapshotRestoreTable::AuthorshipSpans
            | SnapshotRestoreTable::GenerationLogs
            | SnapshotRestoreTable::PostEffectAnnotations
            | SnapshotRestoreTable::PostEffectAnnotationRelations
            | SnapshotRestoreTable::LintIgnoredDiagnostics
            | SnapshotRestoreTable::LintTermDictionary
            | SnapshotRestoreTable::Labels
            | SnapshotRestoreTable::SceneCodexPins
            | SnapshotRestoreTable::SceneCodexMentions
            | SnapshotRestoreTable::SceneBeatPovCache
            | SnapshotRestoreTable::PlotThreadPlans
            | SnapshotRestoreTable::CodexQuickPins
            | SnapshotRestoreTable::CodexDismissedRelations
            | SnapshotRestoreTable::EditorStickies
    )
}

fn capture_snapshot_feed_state(
    conn: &Connection,
    project_id: &str,
    snapshot_id: &str,
    scopes: &HashSet<RestoreScope>,
) -> anyhow::Result<BTreeMap<String, SnapshotFeedObjectState>> {
    let mut tables = Vec::<(SnapshotRestoreTable, &'static str, usize)>::new();
    for (scope, table) in [
        (RestoreScope::Body, SnapshotRestoreTable::TreeNodes),
        (RestoreScope::Codex, SnapshotRestoreTable::CodexEntries),
        (RestoreScope::Snippet, SnapshotRestoreTable::Snippets),
    ] {
        if scopes.contains(&scope) {
            tables.push((table, "project_id = ?", 1));
        }
    }
    for spec in AUX_SPECS.iter().filter(|spec| scopes.contains(&spec.owner)) {
        let table: SnapshotRestoreTable =
            serde_json::from_value(Value::String(spec.scope.to_string()))?;
        tables.push((table, spec.predicate, spec.binds));
    }

    let mut state = BTreeMap::<String, SnapshotFeedObjectState>::new();
    for (table, predicate, binds) in tables {
        if !table_exists(conn, table.as_str())? {
            continue;
        }
        let sql = format!("SELECT * FROM \"{}\" WHERE {predicate}", table.as_str());
        let params = (0..binds)
            .map(|_| SqlValue::Text(project_id.to_string()))
            .collect::<Vec<_>>();
        let primary_keys = table_primary_key_columns(conn, table.as_str())?;
        let mut rows = query_rows(conn, &sql, &params)?;
        rows.sort_by_cached_key(|row| {
            row_primary_key(row, &primary_keys, table.as_str()).unwrap_or_default()
        });
        for row in rows {
            let primary_key = row_primary_key(&row, &primary_keys, table.as_str())?;
            let row_token = format!("{}:{primary_key}", table.as_str());
            let row_version = row.get("version").and_then(Value::as_i64);
            let object_keys = if snapshot_table_has_canonical_narrative_root(table) {
                snapshot_feed_object_keys(conn, table, &row)?
            } else {
                // Provenance/UI/derived tables are restored atomically but do
                // not share the owning Scene/Codex Narrative digest. Group
                // them under the snapshot scope's own typed component so the
                // restore remains audited without poisoning root continuity.
                vec![(
                    snapshot_component(
                        "project-snapshot",
                        &format!("{snapshot_id}:{}", table.owner().as_str()),
                    ),
                    false,
                )]
            };
            for (object_key, is_root) in object_keys {
                let object_token = serde_json::to_string(&object_key)?;
                let entry = state
                    .entry(object_token)
                    .or_insert_with(|| SnapshotFeedObjectState {
                        object_key: object_key.clone(),
                        rows: BTreeMap::new(),
                        canonical_snapshot: Value::Null,
                        version: None,
                        has_root_version: false,
                        change_kind: snapshot_feed_change_kind(table),
                    });
                entry.change_kind =
                    merge_snapshot_change_kind(entry.change_kind, snapshot_feed_change_kind(table));
                if (is_root || !entry.has_root_version) && row_version.is_some() {
                    entry.version = row_version;
                    entry.has_root_version = is_root;
                }
                entry
                    .rows
                    .insert(row_token.clone(), Value::Object(row.clone()));
            }
        }
    }
    for object in state.values_mut() {
        let is_snapshot_scope = object
            .object_key
            .get("componentId")
            .and_then(Value::as_str)
            .is_some_and(|id| id.starts_with("project-snapshot:"));
        object.canonical_snapshot = if is_snapshot_scope {
            json!({
                "objectKey": object.object_key,
                "rows": object.rows.iter().map(|(identity, row)| {
                    json!({ "identity": identity, "row": row })
                }).collect::<Vec<_>>(),
            })
        } else {
            crate::canonical_feed_snapshots::canonical_snapshot_for_object_key(
                conn,
                project_id,
                &object.object_key,
            )?
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "project snapshot Narrative root has no canonical state: {}",
                    object.object_key
                )
            })?
        };
        object.version = object
            .canonical_snapshot
            .get("version")
            .and_then(Value::as_i64)
            .or(object.version);
    }
    Ok(state)
}

fn build_snapshot_restore_feed_events(
    project_id: &str,
    before: &BTreeMap<String, SnapshotFeedObjectState>,
    after: &BTreeMap<String, SnapshotFeedObjectState>,
) -> anyhow::Result<Vec<NarrativeChangeEventInput>> {
    fn state_digest(state: &BTreeMap<String, SnapshotFeedObjectState>) -> anyhow::Result<String> {
        let value = Value::Object(
            state
                .iter()
                .map(|(token, object)| {
                    (
                        token.clone(),
                        json!({
                            "objectKey": object.object_key,
                            "rows": object.rows,
                            "canonicalSnapshot": object.canonical_snapshot,
                            "version": object.version,
                            "changeKind": object.change_kind,
                        }),
                    )
                })
                .collect(),
        );
        narrative_snapshot_digest(&value)
    }

    let before_digest = state_digest(before)?;
    let after_digest = state_digest(after)?;
    if before_digest == after_digest {
        return Ok(Vec::new());
    }

    // Restore replaces a scoped projection. It is a semantic epoch reset, not
    // an audit replay: one deterministic marker lets C2 rebuild dependencies
    // without flooding the Feed with one event per restored row.
    Ok(vec![NarrativeChangeEventInput {
        object_key: json!({ "kind": "project", "projectId": project_id }),
        change_kind: "schema".to_string(),
        mutation_kind: "update".to_string(),
        before_version: None,
        before_digest: Some(before_digest),
        after_version: None,
        after_digest: Some(after_digest),
        changed_paths: vec!["/".to_string()],
        text_impact: None,
        structural_impact: Some(json!({
            "event": "project-restored",
            "requiresFullRebuild": true,
        })),
    }])
}

fn sql_value(value: &Value, field: &str) -> anyhow::Result<SqlValue> {
    Ok(match value {
        Value::Null => SqlValue::Null,
        Value::String(value) => SqlValue::Text(value.clone()),
        Value::Number(value) => {
            if let Some(value) = value.as_i64() {
                SqlValue::Integer(value)
            } else if let Some(value) = value.as_f64() {
                SqlValue::Real(value)
            } else {
                anyhow::bail!("project snapshot row field '{field}' is outside SQLite range");
            }
        }
        Value::Bool(_) | Value::Array(_) | Value::Object(_) => {
            anyhow::bail!("project snapshot row field '{field}' is not a SQLite scalar");
        }
    })
}

fn table_columns(conn: &Connection, table: &str) -> anyhow::Result<HashSet<String>> {
    let sql = format!("PRAGMA table_info(\"{table}\")");
    let mut statement = conn.prepare(&sql)?;
    let columns = statement.query_map([], |row| row.get::<_, String>(1))?;
    Ok(columns.collect::<Result<HashSet<_>, _>>()?)
}

fn load_primary_key_columns(conn: &Connection, table: &str) -> anyhow::Result<Vec<String>> {
    let sql = format!("PRAGMA table_info(\"{table}\")");
    let mut statement = conn.prepare(&sql)?;
    let mut columns = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(1)?, row.get::<_, i64>(5)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    columns.retain(|(_, ordinal)| *ordinal > 0);
    columns.sort_by_key(|(_, ordinal)| *ordinal);
    Ok(columns.into_iter().map(|(name, _)| name).collect())
}

fn ensure_has_primary_key(table: &str, columns: &[String]) -> anyhow::Result<()> {
    anyhow::ensure!(
        !columns.is_empty(),
        "project snapshot restore table '{table}' has no primary key"
    );
    Ok(())
}

fn table_primary_key_columns(conn: &Connection, table: &str) -> anyhow::Result<Vec<String>> {
    let columns = load_primary_key_columns(conn, table)?;
    ensure_has_primary_key(table, &columns)?;
    Ok(columns)
}

/// What one restore needs to know about the shape of a table: whether it
/// exists, its column set and its primary-key columns. Each is read at most
/// once per table, on first use, and kept for the rest of that one restore.
///
/// The cache is made inside `apply_project_snapshot_restore` and handed down;
/// it is never global and never outlives the restore, because a restore does
/// no DDL, so the shape of a table cannot change inside it. Each accessor
/// fails exactly where, and in the words in which, the uncached function it
/// replaces fails (a table without a primary key is refused on every use, not
/// only the first).
#[derive(Default)]
struct RestoreTableCache {
    tables: HashMap<String, CachedTable>,
}

#[derive(Default)]
struct CachedTable {
    exists: Option<bool>,
    columns: Option<std::rc::Rc<HashSet<String>>>,
    primary_keys: Option<std::rc::Rc<Vec<String>>>,
}

impl RestoreTableCache {
    fn entry(&mut self, table: &str) -> &mut CachedTable {
        // `HashMap::entry` would allocate a `String` on every call, including every
        // hit. This is called once per restored row, so look up first and insert
        // (allocating) only on the first use of a table.
        if !self.tables.contains_key(table) {
            self.tables
                .insert(table.to_string(), CachedTable::default());
        }
        self.tables
            .get_mut(table)
            .expect("the entry was inserted just above")
    }

    fn exists(&mut self, conn: &Connection, table: &str) -> anyhow::Result<bool> {
        let entry = self.entry(table);
        if let Some(exists) = entry.exists {
            return Ok(exists);
        }
        let exists = table_exists(conn, table)?;
        entry.exists = Some(exists);
        Ok(exists)
    }

    fn columns(
        &mut self,
        conn: &Connection,
        table: &str,
    ) -> anyhow::Result<std::rc::Rc<HashSet<String>>> {
        let entry = self.entry(table);
        if let Some(columns) = &entry.columns {
            return Ok(columns.clone());
        }
        let columns = std::rc::Rc::new(table_columns(conn, table)?);
        entry.columns = Some(columns.clone());
        Ok(columns)
    }

    fn primary_key_columns(
        &mut self,
        conn: &Connection,
        table: &str,
    ) -> anyhow::Result<std::rc::Rc<Vec<String>>> {
        let entry = self.entry(table);
        if let Some(columns) = &entry.primary_keys {
            ensure_has_primary_key(table, columns)?;
            return Ok(columns.clone());
        }
        let columns = std::rc::Rc::new(load_primary_key_columns(conn, table)?);
        entry.primary_keys = Some(columns.clone());
        ensure_has_primary_key(table, &columns)?;
        Ok(columns)
    }
}

fn row_primary_key(row: &RawRow, columns: &[String], table: &str) -> anyhow::Result<String> {
    let values = columns
        .iter()
        .map(|column| {
            row.get(column).cloned().ok_or_else(|| {
                anyhow::anyhow!(
                    "project snapshot insert for '{table}' is missing primary key '{column}'"
                )
            })
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    Ok(serde_json::to_string(&values)?)
}

fn maybe_aux_snapshot_rows(
    conn: &Connection,
    snapshot_id: &str,
    scope: &str,
) -> anyhow::Result<Vec<RawRow>> {
    let payload_json = conn
        .query_row(
            "SELECT payload_json FROM project_snapshot_aux
              WHERE snapshot_id = ?1 AND scope = ?2",
            params![snapshot_id, scope],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let Some(payload_json) = payload_json else {
        return Ok(Vec::new());
    };
    let payload: Value = serde_json::from_str(&payload_json)?;
    payload
        .get("rows")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow::anyhow!("project snapshot '{scope}' payload has no rows"))?
        .iter()
        .map(|row| {
            row.as_object()
                .cloned()
                .ok_or_else(|| anyhow::anyhow!("project snapshot '{scope}' row is not an object"))
        })
        .collect()
}

fn snapshot_value(row: &RawRow, field: &str) -> Value {
    row.get(field).cloned().unwrap_or(Value::Null)
}

fn snapshot_value_or(row: &RawRow, field: &str, default: Value) -> Value {
    row.get(field)
        .filter(|value| !value.is_null())
        .cloned()
        .unwrap_or(default)
}

fn nullable_row_id(row: &RawRow, field: &str, table: &str) -> anyhow::Result<Option<String>> {
    match row.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if !value.is_empty() => Ok(Some(value.clone())),
        Some(Value::String(_)) => {
            anyhow::bail!("project snapshot '{table}' row has an empty reference '{field}'")
        }
        Some(_) => anyhow::bail!(
            "project snapshot '{table}' row reference '{field}' must be a string or null"
        ),
    }
}

fn live_id_set(conn: &Connection, sql: &str, project_id: &str) -> anyhow::Result<HashSet<String>> {
    Ok(
        query_strings(conn, sql, &[SqlValue::Text(project_id.to_string())])?
            .into_iter()
            .collect(),
    )
}

fn removed_event_ids<'a>(
    before: impl IntoIterator<Item = &'a String>,
    after: &HashSet<String>,
) -> Vec<String> {
    before
        .into_iter()
        .filter(|id| !after.contains(*id))
        .cloned()
        .collect()
}

fn record_restore_loss(dropped: &mut BTreeMap<&'static str, i64>, kind: &'static str) {
    *dropped.entry(kind).or_default() += 1;
}

fn filter_missing_parent_rows(
    rows: Vec<RawRow>,
    owner_selected: bool,
    field: &str,
    live_ids: &HashSet<String>,
    keep_null: bool,
    kind: &'static str,
    dropped: &mut BTreeMap<&'static str, i64>,
) -> Vec<RawRow> {
    rows.into_iter()
        .filter(|row| {
            let id = row.get(field).and_then(Value::as_str);
            let keep = owner_selected
                || match id {
                    Some(id) => live_ids.contains(id),
                    None => keep_null,
                };
            if !keep && id.is_some() {
                record_restore_loss(dropped, kind);
            }
            keep
        })
        .collect()
}

fn snapshot_content(conn: &Connection, row: &RawRow) -> anyhow::Result<Value> {
    let Some(version_id) = nullable_row_id(row, "body_version_id", "body")? else {
        return Ok(Value::String("{}".to_string()));
    };
    let content = conn
        .query_row(
            "SELECT content FROM content_versions WHERE id = ?1",
            params![version_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .unwrap_or_else(|| "{}".to_string());
    Ok(Value::String(content))
}

fn push_canonical_rows(
    conn: &Connection,
    inserts: &mut Vec<SnapshotInsertPlan>,
    table: SnapshotRestoreTable,
    mut rows: Vec<RawRow>,
    mode: SnapshotInsertMode,
) -> anyhow::Result<()> {
    if !table_exists(conn, table.as_str())? {
        return Ok(());
    }
    let primary_keys = table_primary_key_columns(conn, table.as_str())?;
    // 移行時の rowid 順に相当するのは、主キー順ではなく補助行の保存順。
    let keep_snapshot_order = legacy_semantic_key_columns(table.as_str()).is_some()
        && rows.iter().any(|row| !row.contains_key("semantic_key"));
    if !keep_snapshot_order {
        rows.sort_by_cached_key(|row| {
            row_primary_key(row, &primary_keys, table.as_str()).unwrap_or_default()
        });
    }
    for row in rows {
        inserts.push(SnapshotInsertPlan { table, row, mode });
    }
    Ok(())
}

fn canonical_core_rows(
    conn: &Connection,
    project_id: &str,
    snapshot_id: &str,
    scopes: &HashSet<RestoreScope>,
    live_codex_ids: &HashSet<String>,
    live_tree_node_ids: &HashSet<String>,
    dropped: &mut BTreeMap<&'static str, i64>,
) -> anyhow::Result<Vec<SnapshotInsertPlan>> {
    let mut inserts = Vec::new();
    let snapshot_param = [SqlValue::Text(snapshot_id.to_string())];

    if scopes.contains(&RestoreScope::Codex) {
        let rows = query_rows(
            conn,
            "SELECT * FROM project_snapshot_codex_entries
              WHERE snapshot_id = ?1 ORDER BY entry_id",
            &snapshot_param,
        )?
        .into_iter()
        .map(|row| {
            let content = snapshot_content(conn, &row)?;
            raw_row(json!({
                "id": snapshot_value(&row, "entry_id"),
                "project_id": project_id,
                "parent_id": snapshot_value(&row, "parent_id"),
                "type": snapshot_value(&row, "type"),
                "name": snapshot_value(&row, "name"),
                "aliases": snapshot_value(&row, "aliases"),
                "excluded_aliases": snapshot_value(&row, "excluded_aliases"),
                "summary": snapshot_value(&row, "summary"),
                "content": content,
                "icon": snapshot_value(&row, "icon"),
                "tags_cache": null,
                "context_mode": snapshot_value(&row, "context_mode"),
                "children_budget": snapshot_value(&row, "children_budget"),
                "source_chat_message_id": null,
                "notes": snapshot_value(&row, "notes"),
                "created_at": snapshot_value(&row, "created_at"),
                "updated_at": snapshot_value(&row, "updated_at")
            }))
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
        push_canonical_rows(
            conn,
            &mut inserts,
            SnapshotRestoreTable::CodexEntries,
            rows,
            SnapshotInsertMode::Insert,
        )?;
    }

    if scopes.contains(&RestoreScope::Body) {
        let rows = query_rows(
            conn,
            "SELECT * FROM project_snapshot_tree_nodes
              WHERE snapshot_id = ?1 ORDER BY node_id",
            &snapshot_param,
        )?
        .into_iter()
        .map(|row| {
            let content = snapshot_content(conn, &row)?;
            let pov_id = nullable_row_id(&row, "pov_character_id", "tree_nodes")?;
            let location_id = nullable_row_id(&row, "location_id", "tree_nodes")?;
            if pov_id.as_ref().is_some_and(|value| {
                !scopes.contains(&RestoreScope::Codex) && !live_codex_ids.contains(value)
            }) || location_id.as_ref().is_some_and(|value| {
                !scopes.contains(&RestoreScope::Codex) && !live_codex_ids.contains(value)
            }) {
                record_restore_loss(dropped, "scene_pov_or_location");
            }
            let safe_pov = if scopes.contains(&RestoreScope::Codex)
                || pov_id
                    .as_ref()
                    .is_none_or(|value| live_codex_ids.contains(value))
            {
                pov_id.map_or(Value::Null, Value::String)
            } else {
                Value::Null
            };
            let safe_location = if scopes.contains(&RestoreScope::Codex)
                || location_id
                    .as_ref()
                    .is_none_or(|value| live_codex_ids.contains(value))
            {
                location_id.map_or(Value::Null, Value::String)
            } else {
                Value::Null
            };
            raw_row(json!({
                "id": snapshot_value(&row, "node_id"),
                "project_id": project_id,
                "parent_id": snapshot_value(&row, "parent_id"),
                "node_type": snapshot_value(&row, "node_type"),
                "title": snapshot_value(&row, "title"),
                "synopsis": snapshot_value(&row, "synopsis"),
                "intent": snapshot_value(&row, "intent"),
                "sort_order": snapshot_value(&row, "sort_order"),
                "story_time_order": snapshot_value(&row, "story_time_order"),
                "story_time_label": snapshot_value(&row, "story_time_label"),
                "pov_character_id": safe_pov,
                "location_id": safe_location,
                "chronicle_start_time": snapshot_value(&row, "chronicle_start_time"),
                "chronicle_start_minute": snapshot_value(&row, "chronicle_start_minute"),
                "chronicle_start_granularity": snapshot_value_or(
                    &row,
                    "chronicle_start_granularity",
                    Value::String("none".to_string()),
                ),
                "chronicle_end_time": snapshot_value(&row, "chronicle_end_time"),
                "chronicle_end_minute": snapshot_value(&row, "chronicle_end_minute"),
                "chronicle_end_granularity": snapshot_value_or(
                    &row,
                    "chronicle_end_granularity",
                    Value::String("none".to_string()),
                ),
                "chronicle_precision": snapshot_value_or(
                    &row,
                    "chronicle_precision",
                    Value::String("exact".to_string()),
                ),
                "status": snapshot_value(&row, "status"),
                "content": content,
                "unplaced_beats_doc": snapshot_value_or(
                    &row,
                    "unplaced_beats_doc",
                    Value::String("[]".to_string()),
                ),
                "char_count": snapshot_value_or(&row, "char_count", Value::from(0)),
                "unplaced_beat_preview": null,
                "placed_beat_preview": null,
                "created_at": snapshot_value(&row, "created_at"),
                "updated_at": snapshot_value(&row, "updated_at")
            }))
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
        push_canonical_rows(
            conn,
            &mut inserts,
            SnapshotRestoreTable::TreeNodes,
            rows,
            SnapshotInsertMode::Insert,
        )?;
    }

    if scopes.contains(&RestoreScope::Snippet) {
        let rows = query_rows(
            conn,
            "SELECT * FROM project_snapshot_snippets
              WHERE snapshot_id = ?1 ORDER BY snippet_id",
            &snapshot_param,
        )?
        .into_iter()
        .map(|row| {
            let content = snapshot_content(conn, &row)?;
            let scene_id = nullable_row_id(&row, "scene_id", "snippets")?;
            if scene_id.as_ref().is_some_and(|value| {
                !scopes.contains(&RestoreScope::Body) && !live_tree_node_ids.contains(value)
            }) {
                record_restore_loss(dropped, "snippet_scene_link");
            }
            let safe_scene = if scopes.contains(&RestoreScope::Body)
                || scene_id
                    .as_ref()
                    .is_none_or(|value| live_tree_node_ids.contains(value))
            {
                scene_id.map_or(Value::Null, Value::String)
            } else {
                Value::Null
            };
            raw_row(json!({
                "id": snapshot_value(&row, "snippet_id"),
                "project_id": project_id,
                "title": snapshot_value(&row, "title"),
                "scene_id": safe_scene,
                "source_chat_message_id": snapshot_value(&row, "source_chat_message_id"),
                "content": content,
                "tags_cache": null,
                "content_source": null,
                "usage_count": 0,
                "version": 0,
                "created_at": snapshot_value(&row, "created_at"),
                "updated_at": snapshot_value(&row, "updated_at")
            }))
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
        push_canonical_rows(
            conn,
            &mut inserts,
            SnapshotRestoreTable::Snippets,
            rows,
            SnapshotInsertMode::Insert,
        )?;
    }

    Ok(inserts)
}

fn raw_row(value: Value) -> anyhow::Result<RawRow> {
    value
        .as_object()
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("canonical project snapshot row is not an object"))
}

fn take_aux_rows(aux_rows: &mut HashMap<String, Vec<RawRow>>, scope: &str) -> Vec<RawRow> {
    aux_rows.remove(scope).unwrap_or_default()
}

fn push_aux_scope(
    conn: &Connection,
    inserts: &mut Vec<SnapshotInsertPlan>,
    aux_rows: &mut HashMap<String, Vec<RawRow>>,
    scope: &str,
    mode: SnapshotInsertMode,
) -> anyhow::Result<()> {
    let table: SnapshotRestoreTable = serde_json::from_value(Value::String(scope.to_string()))
        .map_err(|_| {
            anyhow::anyhow!("project snapshot aux scope '{scope}' has no restore table")
        })?;
    push_canonical_rows(conn, inserts, table, take_aux_rows(aux_rows, scope), mode)
}

pub(crate) struct CanonicalRestorePlan {
    pub(crate) inserts: Vec<SnapshotInsertPlan>,
    pub(crate) dropped: BTreeMap<&'static str, i64>,
    // プロンプトを renderer から送り返さず、計画照合後に採取済みの行だけを使う。
    generation_logs: Vec<RawRow>,
}

pub(crate) fn build_canonical_restore_plan(
    conn: &Connection,
    project_id: &str,
    snapshot_id: &str,
    scopes: &HashSet<RestoreScope>,
) -> anyhow::Result<CanonicalRestorePlan> {
    let live_codex_ids = live_id_set(
        conn,
        "SELECT id FROM codex_entries WHERE project_id = ?1",
        project_id,
    )?;
    let live_codex_phase_ids = live_id_set(
        conn,
        "SELECT id FROM codex_entry_phases
          WHERE entry_id IN (SELECT id FROM codex_entries WHERE project_id = ?1)",
        project_id,
    )?;
    let live_tree_node_ids = live_id_set(
        conn,
        "SELECT id FROM tree_nodes WHERE project_id = ?1",
        project_id,
    )?;
    let live_snippet_ids = live_id_set(
        conn,
        "SELECT id FROM snippets WHERE project_id = ?1",
        project_id,
    )?;
    let live_event_ids = live_id_set(
        conn,
        "SELECT id FROM events WHERE project_id = ?1",
        project_id,
    )?;
    let live_codex_tag_ids = live_id_set(
        conn,
        "SELECT id FROM codex_tags WHERE project_id = ?1",
        project_id,
    )?;

    let mut dropped = BTreeMap::new();
    let mut aux_rows = HashMap::<String, Vec<RawRow>>::new();
    for spec in AUX_SPECS.iter().filter(|spec| scopes.contains(&spec.owner)) {
        aux_rows.insert(
            spec.scope.to_string(),
            maybe_aux_snapshot_rows(conn, snapshot_id, spec.scope)?,
        );
    }
    let mut core_rows = canonical_core_rows(
        conn,
        project_id,
        snapshot_id,
        scopes,
        &live_codex_ids,
        &live_tree_node_ids,
        &mut dropped,
    )?
    .into_iter()
    .fold(
        HashMap::<SnapshotRestoreTable, Vec<SnapshotInsertPlan>>::new(),
        |mut grouped, insert| {
            grouped.entry(insert.table).or_default().push(insert);
            grouped
        },
    );
    let mut inserts = Vec::new();

    if scopes.contains(&RestoreScope::Codex) {
        push_aux_scope(
            conn,
            &mut inserts,
            &mut aux_rows,
            "codex_types",
            SnapshotInsertMode::Replace,
        )?;
        inserts.extend(
            core_rows
                .remove(&SnapshotRestoreTable::CodexEntries)
                .unwrap_or_default(),
        );
        for scope in [
            "codex_tags",
            "codex_detail_definitions",
            "codex_detail_semantic_bindings",
            "codex_entry_tags",
            "codex_detail_values",
            "codex_entry_phases",
            "codex_phase_detail_overrides",
            "codex_quick_pins",
            "codex_dismissed_relations",
            "codex_relations",
        ] {
            push_aux_scope(
                conn,
                &mut inserts,
                &mut aux_rows,
                scope,
                SnapshotInsertMode::Insert,
            )?;
        }
    }

    if scopes.contains(&RestoreScope::Body) {
        inserts.extend(
            core_rows
                .remove(&SnapshotRestoreTable::TreeNodes)
                .unwrap_or_default(),
        );
        for scope in [
            "authorship_spans",
            "post_effect_annotations",
            "post_effect_annotation_relations",
        ] {
            push_aux_scope(
                conn,
                &mut inserts,
                &mut aux_rows,
                scope,
                SnapshotInsertMode::Insert,
            )?;
        }

        for (scope, reference_field) in [
            ("scene_codex_pins", "entry_id"),
            ("scene_codex_mentions", "codex_entry_id"),
            ("scene_beat_pov_cache", "pov_character_id"),
        ] {
            let kind = if scope == "scene_beat_pov_cache" {
                "scene_pov_or_location"
            } else {
                "scene_codex_links"
            };
            let rows = filter_missing_parent_rows(
                take_aux_rows(&mut aux_rows, scope),
                scopes.contains(&RestoreScope::Codex),
                reference_field,
                &live_codex_ids,
                true,
                kind,
                &mut dropped,
            );
            let table: SnapshotRestoreTable =
                serde_json::from_value(Value::String(scope.to_string()))?;
            push_canonical_rows(conn, &mut inserts, table, rows, SnapshotInsertMode::Insert)?;
        }
        for scope in [
            "plot_threads",
            "plot_thread_scene_links",
            "plot_thread_branches",
        ] {
            push_aux_scope(
                conn,
                &mut inserts,
                &mut aux_rows,
                scope,
                SnapshotInsertMode::Insert,
            )?;
        }

        push_aux_scope(
            conn,
            &mut inserts,
            &mut aux_rows,
            "plot_thread_plans",
            SnapshotInsertMode::Replace,
        )?;

        let event_rows = take_aux_rows(&mut aux_rows, "events")
            .into_iter()
            .map(|mut row| {
                let mut lost_reference = false;
                if !scopes.contains(&RestoreScope::Codex) {
                    for field in ["primary_codex_id", "location_codex_id"] {
                        if nullable_row_id(&row, field, "events")?
                            .as_ref()
                            .is_some_and(|value| !live_codex_ids.contains(value))
                        {
                            row.insert(field.to_string(), Value::Null);
                            lost_reference = true;
                        }
                    }
                }
                if lost_reference {
                    record_restore_loss(&mut dropped, "event_primary_or_location");
                }
                Ok(row)
            })
            .collect::<anyhow::Result<Vec<_>>>()?;
        push_canonical_rows(
            conn,
            &mut inserts,
            SnapshotRestoreTable::Events,
            event_rows,
            SnapshotInsertMode::Insert,
        )?;
        push_aux_scope(
            conn,
            &mut inserts,
            &mut aux_rows,
            "scene_events",
            SnapshotInsertMode::Insert,
        )?;
        let participant_rows = filter_missing_parent_rows(
            take_aux_rows(&mut aux_rows, "event_participants"),
            scopes.contains(&RestoreScope::Codex),
            "codex_entry_id",
            &live_codex_ids,
            true,
            "event_participants",
            &mut dropped,
        );
        push_canonical_rows(
            conn,
            &mut inserts,
            SnapshotRestoreTable::EventParticipants,
            participant_rows,
            SnapshotInsertMode::Insert,
        )?;
        for scope in ["event_relations", "project_calendar"] {
            push_aux_scope(
                conn,
                &mut inserts,
                &mut aux_rows,
                scope,
                SnapshotInsertMode::Insert,
            )?;
        }
    }

    if scopes.contains(&RestoreScope::Snippet) {
        inserts.extend(
            core_rows
                .remove(&SnapshotRestoreTable::Snippets)
                .unwrap_or_default(),
        );
        let rows = filter_missing_parent_rows(
            take_aux_rows(&mut aux_rows, "snippet_entry_tags"),
            scopes.contains(&RestoreScope::Codex),
            "tag_id",
            &live_codex_tag_ids,
            true,
            "snippet_tags",
            &mut dropped,
        );
        push_canonical_rows(
            conn,
            &mut inserts,
            SnapshotRestoreTable::SnippetEntryTags,
            rows,
            SnapshotInsertMode::Insert,
        )?;
    }

    if scopes.contains(&RestoreScope::Labels) {
        push_aux_scope(
            conn,
            &mut inserts,
            &mut aux_rows,
            "labels",
            SnapshotInsertMode::Insert,
        )?;
        let rows = filter_missing_parent_rows(
            take_aux_rows(&mut aux_rows, "tree_node_labels"),
            scopes.contains(&RestoreScope::Body),
            "node_id",
            &live_tree_node_ids,
            false,
            "scene_labels",
            &mut dropped,
        );
        push_canonical_rows(
            conn,
            &mut inserts,
            SnapshotRestoreTable::TreeNodeLabels,
            rows,
            SnapshotInsertMode::Insert,
        )?;
    }

    if scopes.contains(&RestoreScope::Foreshadow) {
        let rows = take_aux_rows(&mut aux_rows, "foreshadows")
            .into_iter()
            .map(|mut row| {
                let mut lost_reference = false;
                if !scopes.contains(&RestoreScope::Body)
                    && nullable_row_id(&row, "payoff_scene_id", "foreshadows")?
                        .as_ref()
                        .is_some_and(|value| !live_tree_node_ids.contains(value))
                {
                    row.insert("payoff_scene_id".to_string(), Value::Null);
                    lost_reference = true;
                }
                if lost_reference {
                    record_restore_loss(&mut dropped, "foreshadow_scene_links");
                }
                Ok(row)
            })
            .collect::<anyhow::Result<Vec<_>>>()?;
        push_canonical_rows(
            conn,
            &mut inserts,
            SnapshotRestoreTable::Foreshadows,
            rows,
            SnapshotInsertMode::Insert,
        )?;
        let setup_rows = filter_missing_parent_rows(
            take_aux_rows(&mut aux_rows, "foreshadow_setups"),
            scopes.contains(&RestoreScope::Body),
            "scene_id",
            &live_tree_node_ids,
            false,
            "foreshadow_scene_links",
            &mut dropped,
        );
        let restored_setup_ids = setup_rows
            .iter()
            .filter_map(|row| row.get("id").and_then(Value::as_str))
            .map(str::to_string)
            .collect::<HashSet<_>>();
        push_canonical_rows(
            conn,
            &mut inserts,
            SnapshotRestoreTable::ForeshadowSetups,
            setup_rows,
            SnapshotInsertMode::Insert,
        )?;
        let payoff_rows = filter_missing_parent_rows(
            take_aux_rows(&mut aux_rows, "foreshadow_payoffs"),
            scopes.contains(&RestoreScope::Body),
            "scene_id",
            &live_tree_node_ids,
            false,
            "foreshadow_scene_links",
            &mut dropped,
        );
        let restored_payoff_ids = payoff_rows
            .iter()
            .filter_map(|row| row.get("id").and_then(Value::as_str))
            .map(str::to_string)
            .collect::<HashSet<_>>();
        push_canonical_rows(
            conn,
            &mut inserts,
            SnapshotRestoreTable::ForeshadowPayoffs,
            payoff_rows,
            SnapshotInsertMode::Insert,
        )?;
        let link_rows = take_aux_rows(&mut aux_rows, "foreshadow_setup_payoff_links")
            .into_iter()
            .filter(|row| {
                let setup_missing = row
                    .get("setup_id")
                    .and_then(Value::as_str)
                    .is_some_and(|value| !restored_setup_ids.contains(value));
                let payoff_missing = row
                    .get("payoff_id")
                    .and_then(Value::as_str)
                    .is_some_and(|value| !restored_payoff_ids.contains(value));
                if setup_missing || payoff_missing {
                    record_restore_loss(&mut dropped, "foreshadow_scene_links");
                    return false;
                }
                true
            })
            .collect();
        push_canonical_rows(
            conn,
            &mut inserts,
            SnapshotRestoreTable::ForeshadowSetupPayoffLinks,
            link_rows,
            SnapshotInsertMode::Insert,
        )?;
        let codex_link_rows = filter_missing_parent_rows(
            take_aux_rows(&mut aux_rows, "foreshadow_codex_links"),
            scopes.contains(&RestoreScope::Codex),
            "codex_entry_id",
            &live_codex_ids,
            true,
            "foreshadow_codex_links",
            &mut dropped,
        );
        push_canonical_rows(
            conn,
            &mut inserts,
            SnapshotRestoreTable::ForeshadowCodexLinks,
            codex_link_rows,
            SnapshotInsertMode::Insert,
        )?;
    }

    if scopes.contains(&RestoreScope::Map) {
        for scope in ["map_boards", "map_ai_branches", "map_stickies"] {
            push_aux_scope(
                conn,
                &mut inserts,
                &mut aux_rows,
                scope,
                SnapshotInsertMode::Insert,
            )?;
        }
        let sticky_rows = take_aux_rows(&mut aux_rows, "editor_stickies")
            .into_iter()
            .filter(|row| {
                let owner_missing = [
                    (RestoreScope::Body, "tree_node_id", &live_tree_node_ids),
                    (RestoreScope::Codex, "codex_entry_id", &live_codex_ids),
                    (RestoreScope::Codex, "phase_id", &live_codex_phase_ids),
                    (RestoreScope::Snippet, "snippet_id", &live_snippet_ids),
                    (RestoreScope::Body, "chronicle_event_id", &live_event_ids),
                ]
                .into_iter()
                .any(|(owner, field, live_ids)| {
                    !scopes.contains(&owner)
                        && row
                            .get(field)
                            .and_then(Value::as_str)
                            .is_some_and(|value| !live_ids.contains(value))
                });
                if owner_missing {
                    record_restore_loss(&mut dropped, "editor_stickies");
                }
                !owner_missing
            })
            .collect();
        push_canonical_rows(
            conn,
            &mut inserts,
            SnapshotRestoreTable::EditorStickies,
            sticky_rows,
            SnapshotInsertMode::Insert,
        )?;
        push_aux_scope(
            conn,
            &mut inserts,
            &mut aux_rows,
            "map_frames",
            SnapshotInsertMode::Insert,
        )?;
        // A card is sent as the snapshot has it. A card whose scene, Codex
        // entry or Snippet is gone after the restore cannot be given a NULL
        // reference (a card names exactly one thing): the restore leaves it out
        // with the edges that name it, after this plan has been checked
        // (`restore_missing_parents`, DR-SRX-27).
        push_aux_scope(
            conn,
            &mut inserts,
            &mut aux_rows,
            "map_node_positions",
            SnapshotInsertMode::Insert,
        )?;
        push_aux_scope(
            conn,
            &mut inserts,
            &mut aux_rows,
            "map_edges",
            SnapshotInsertMode::Insert,
        )?;
    }

    if scopes.contains(&RestoreScope::Lint) {
        push_aux_scope(
            conn,
            &mut inserts,
            &mut aux_rows,
            "lint_term_dictionary",
            SnapshotInsertMode::Insert,
        )?;
        let rows = filter_missing_parent_rows(
            take_aux_rows(&mut aux_rows, "lint_ignored_diagnostics"),
            scopes.contains(&RestoreScope::Body),
            "scene_id",
            &live_tree_node_ids,
            false,
            "lint_ignores",
            &mut dropped,
        );
        push_canonical_rows(
            conn,
            &mut inserts,
            SnapshotRestoreTable::LintIgnoredDiagnostics,
            rows,
            SnapshotInsertMode::Insert,
        )?;
    }

    Ok(CanonicalRestorePlan {
        inserts,
        dropped,
        generation_logs: take_aux_rows(&mut aux_rows, "generation_logs"),
    })
}

/// 確認と適用で、Native が補う行と復元できない参照の数を揃える。
fn resolve_native_rows(
    conn: &Connection,
    shape: &restore_links::RestoreShape<'_>,
    inserts: &mut Vec<SnapshotInsertPlan>,
    generation_logs: Vec<RawRow>,
) -> anyhow::Result<Vec<LossNotice>> {
    let mut notices = entity_settings::resolve(
        conn,
        shape.project_id,
        shape.snapshot_id,
        shape.scopes,
        inserts,
    )?;
    if generation_logs.is_empty() {
        return Ok(notices);
    }

    // 版の中の親（シーン・ノート・フォルダ）。生成ログは、シーンにもノートにも付くので、
    // 種類を問わず本文の項目を親として認める。
    let parents: HashSet<&str> = inserts
        .iter()
        .filter(|insert| insert.table == SnapshotRestoreTable::TreeNodes)
        .filter_map(|insert| insert.row.get("id").and_then(Value::as_str))
        .collect();
    // 今ある行と ID・trace_id が衝突する物は入れられない（INSERT が復元全体を止めるため）。
    // この作品の場面付きの行は、本文の削除で一緒に消えるので、衝突の相手にしない。
    let mut collides = conn.prepare(
        "SELECT 1 FROM generation_logs
          WHERE (id = ?1 OR trace_id = ?2)
            AND NOT (project_id = ?3 AND scene_node_id IS NOT NULL)
          LIMIT 1",
    )?;
    let table = SnapshotRestoreTable::GenerationLogs;
    let mut rows = Vec::new();
    let mut dropped = 0;
    for row in generation_logs {
        let Some(scene_id) = nullable_row_id(&row, "scene_node_id", table.as_str())? else {
            continue;
        };
        validate_insert_project(shape.project_id, table, &row)?;
        let Some(id) = nullable_row_id(&row, "id", table.as_str())? else {
            dropped += 1;
            continue;
        };
        let trace_id = required_snapshot_row_id(&row, "trace_id", table)?;
        let taken = collides.exists(params![id, trace_id, shape.project_id])?;
        if !parents.contains(scene_id.as_str()) || taken {
            dropped += 1;
        } else {
            rows.push(row);
        }
    }
    push_canonical_rows(conn, inserts, table, rows, SnapshotInsertMode::Insert)?;
    if dropped > 0 {
        notices.push(LossNotice {
            kind: "scene_generation_links".into(),
            count: dropped,
        });
    }
    Ok(notices)
}

/// Keep JSON values equivalent across SQLite -> N-API -> JavaScript roundtrips.
///
/// SQLite REAL `0.0` can arrive at the Native boundary as a JavaScript integer
/// `0`. Only integral binary64 values in JavaScript's safe-integer range are
/// canonicalized; fractional values and larger values retain their original
/// representation so unsafe numeric coercion cannot make distinct rows equal.
fn normalize_restore_plan_value(value: &mut Value) {
    match value {
        Value::Number(number) if number.is_f64() => {
            if let Some(float) = number.as_f64() {
                if float.is_finite() && float.fract() == 0.0 && float.abs() <= JS_SAFE_INTEGER_MAX {
                    *number = serde_json::Number::from(float as i64);
                }
            }
        }
        Value::Array(values) => {
            for value in values {
                normalize_restore_plan_value(value);
            }
        }
        Value::Object(values) => {
            for value in values.values_mut() {
                normalize_restore_plan_value(value);
            }
        }
        _ => {}
    }
}

fn normalize_restore_plan_row(row: &mut RawRow) {
    for value in row.values_mut() {
        normalize_restore_plan_value(value);
    }
}

fn ensure_restore_plan_is_snapshot_derived(
    conn: &Connection,
    project_id: &str,
    snapshot_id: &str,
    scopes: &HashSet<RestoreScope>,
    inserts: &[SnapshotInsertPlan],
    cache: &mut RestoreTableCache,
) -> anyhow::Result<CanonicalRestorePlan> {
    let canonical = build_canonical_restore_plan(conn, project_id, snapshot_id, scopes)?;

    fn normalized_insert(
        conn: &Connection,
        cache: &mut RestoreTableCache,
        insert: &SnapshotInsertPlan,
    ) -> anyhow::Result<((SnapshotRestoreTable, String), Value)> {
        anyhow::ensure!(
            cache.exists(conn, insert.table.as_str())?,
            "project snapshot restore plan contains unavailable table '{}'",
            insert.table.as_str()
        );
        let primary_keys = cache.primary_key_columns(conn, insert.table.as_str())?;
        let mut row = insert.row.clone();
        match insert.table {
            SnapshotRestoreTable::SceneEvents => {
                row.insert(
                    "incarnation_token".to_string(),
                    Value::String("<native-generated>".to_string()),
                );
            }
            SnapshotRestoreTable::ProjectCalendar => {
                row.insert(
                    "version".to_string(),
                    Value::String("<native-generated>".to_string()),
                );
                row.insert(
                    "updated_at".to_string(),
                    Value::String("<native-generated>".to_string()),
                );
            }
            _ => {}
        }
        normalize_restore_plan_row(&mut row);
        let key = row_primary_key(&row, primary_keys.as_slice(), insert.table.as_str())?;
        Ok((
            (insert.table, key),
            json!({ "mode": insert.mode, "row": row }),
        ))
    }

    let mut expected = HashMap::<(SnapshotRestoreTable, String), Value>::new();
    for insert in &canonical.inserts {
        let (key, value) = normalized_insert(conn, cache, insert)?;
        anyhow::ensure!(
            expected.insert(key, value).is_none(),
            "owned project snapshot contains duplicate canonical rows"
        );
    }
    // 予定は確認画面に渡さず、照合後も Native の正本だけを復元に使う。
    expected.retain(|(table, _), _| *table != SnapshotRestoreTable::PlotThreadPlans);
    let mut incoming = HashMap::<(SnapshotRestoreTable, String), Value>::new();
    for insert in inserts {
        let (key, value) = normalized_insert(conn, cache, insert)?;
        anyhow::ensure!(
            incoming.insert(key, value).is_none(),
            "project snapshot restore plan contains a duplicate '{}' row",
            insert.table.as_str()
        );
    }

    let missing = expected
        .keys()
        .filter(|key| !incoming.contains_key(*key))
        .map(|(table, key)| format!("{}:{key}", table.as_str()))
        .collect::<Vec<_>>();
    anyhow::ensure!(
        missing.is_empty(),
        "project snapshot restore plan omits owned snapshot rows: {}",
        missing.join(", ")
    );
    let extra = incoming
        .keys()
        .filter(|key| !expected.contains_key(*key))
        .map(|(table, key)| format!("{}:{key}", table.as_str()))
        .collect::<Vec<_>>();
    anyhow::ensure!(
        extra.is_empty(),
        "project snapshot restore plan contains rows outside the owned snapshot: {}",
        extra.join(", ")
    );
    for (key, expected_value) in &expected {
        anyhow::ensure!(
            incoming.get(key) == Some(expected_value),
            "project snapshot restore row '{}:{}' does not match the owned snapshot",
            key.0.as_str(),
            key.1
        );
    }
    Ok(canonical)
}

/// The most rows of one table whose ownership is judged by a single query.
/// A bound on the size of the statement (each row binds its key columns), not
/// on time: a longer table is judged chunk after chunk.
const OWNERSHIP_CHECK_CHUNK_ROWS: usize = 200;

/// Why the ownership check of a chunk stopped before its end.
enum OwnershipStop {
    /// The row at `checked` is not in this project's chain of ownership.
    NotScoped,
    /// The row at `checked` has no usable key value (`is missing '<column>'`,
    /// or a value that is not a SQLite scalar).
    BadKey(anyhow::Error),
}

/// The outcome of judging the rows of one chunk. Rows `0..checked` are owned;
/// `stop` says why the row at `checked` is not, or is `None` when every row of
/// the chunk is owned.
struct OwnershipVerdict {
    checked: usize,
    stop: Option<OwnershipStop>,
}

/// The same question the single-row check asked of each row -- "is a row with
/// this primary key in this project's chain of ownership" -- asked once for a
/// chunk of consecutive rows of one table, answered with the position of the
/// first row for which it is no.
///
/// The key columns are compared as `"<table>"."<column>" = v.<key>` where `v`
/// lists the chunk's values as bound parameters. A bound parameter and a
/// column of such a list both carry no affinity, so the comparison applies
/// exactly the affinity, NULL and type rules that the earlier
/// `"<column>" = ?` did (the unit test `chunked_ownership_equals_per_row`
/// holds the two forms to the same answers on every storage class).
///
/// What is evaluated before a row's verdict is the same as before: the table
/// existing, its primary key, the ownership rule, then the key values of each
/// row in plan order. Whatever fails fails at the same row; rows before it are
/// returned as owned so the caller can finish them first.
fn judge_chunk_ownership(
    conn: &Connection,
    cache: &mut RestoreTableCache,
    project_id: &str,
    chunk: &[SnapshotInsertPlan],
) -> anyhow::Result<OwnershipVerdict> {
    let table_kind = chunk[0].table;
    // The caller cuts the chunks. One that is longer than the limit would put
    // more variables in the question than SQLite allows (and a restore of a
    // large table would fail), and one that mixes tables would be judged
    // against the first row's table: both are the caller's bug, not input.
    debug_assert!(
        chunk.len() <= OWNERSHIP_CHECK_CHUNK_ROWS
            && chunk.iter().all(|insert| insert.table == table_kind),
        "an ownership chunk is at most {OWNERSHIP_CHECK_CHUNK_ROWS} rows of one table"
    );
    let table = table_kind.as_str();
    if !cache.exists(conn, table)? {
        return Ok(OwnershipVerdict {
            checked: chunk.len(),
            stop: None,
        });
    }
    let primary_keys = cache.primary_key_columns(conn, table)?;
    let (predicate, project_binds) = match table_kind {
        SnapshotRestoreTable::TreeNodes
        | SnapshotRestoreTable::CodexEntries
        | SnapshotRestoreTable::Snippets => ("project_id = ?", 1),
        table => {
            let spec = AUX_SPECS
                .iter()
                .find(|spec| spec.table == table.as_str())
                .ok_or_else(|| {
                    anyhow::anyhow!("project snapshot table '{table:?}' has no ownership rule")
                })?;
            (spec.predicate, spec.binds)
        }
    };

    // Key values, row by row in plan order, up to the first row without a
    // usable key.
    let mut key_values = Vec::with_capacity(chunk.len() * primary_keys.len());
    let mut usable = 0;
    let mut bad_key = None;
    'rows: for insert in chunk {
        let mut row_values = Vec::with_capacity(primary_keys.len());
        for column in primary_keys.iter() {
            let value = match insert.row.get(column) {
                Some(value) => value,
                None => {
                    bad_key = Some(anyhow::anyhow!(
                        "project snapshot insert for '{table}' is missing '{column}'"
                    ));
                    break 'rows;
                }
            };
            match sql_value(value, column) {
                Ok(value) => row_values.push(value),
                Err(error) => {
                    bad_key = Some(error);
                    break 'rows;
                }
            }
        }
        key_values.extend(row_values);
        usable += 1;
    }

    let mut checked = usable;
    let mut stop = bad_key.map(OwnershipStop::BadKey);
    if usable > 0 {
        let first_unowned = first_unowned_row(
            conn,
            table,
            &primary_keys,
            predicate,
            project_binds,
            project_id,
            &key_values,
        )?;
        if let Some(index) = first_unowned {
            checked = index;
            stop = Some(OwnershipStop::NotScoped);
        }
    }
    Ok(OwnershipVerdict { checked, stop })
}

/// The position of the first row among `key_values` (the key columns of each
/// row, `primary_keys.len()` values per row, in row order) whose key is not in
/// `table` under the ownership `predicate`; `None` when all are.
fn first_unowned_row(
    conn: &Connection,
    table: &str,
    primary_keys: &[String],
    predicate: &str,
    project_binds: usize,
    project_id: &str,
    key_values: &[SqlValue],
) -> anyhow::Result<Option<usize>> {
    let key_count = primary_keys.len();
    let rows = key_values.len() / key_count;
    let value_columns = (0..key_count)
        .map(|index| format!("\"__rv_k{index}\""))
        .collect::<Vec<_>>();
    let list_columns = std::iter::once("\"__rv_i\"".to_string())
        .chain(value_columns.iter().cloned())
        .collect::<Vec<_>>()
        .join(", ");
    let row_placeholders = format!("({})", vec!["?"; key_count + 1].join(", "));
    let list_rows = vec![row_placeholders; rows].join(", ");
    let key_predicate = primary_keys
        .iter()
        .zip(&value_columns)
        .map(|(column, value_column)| {
            format!("\"{table}\".\"{column}\" = \"__rv_v\".{value_column}")
        })
        .collect::<Vec<_>>()
        .join(" AND ");
    let sql = format!(
        "WITH \"__rv_v\"({list_columns}) AS (VALUES {list_rows})
         SELECT MIN(\"__rv_v\".\"__rv_i\") FROM \"__rv_v\"
          WHERE NOT EXISTS(
              SELECT 1 FROM \"{table}\"
               WHERE {key_predicate} AND ({predicate})
          )"
    );
    let mut values = Vec::with_capacity(rows * (key_count + 1) + project_binds);
    for (index, row_values) in key_values.chunks(key_count).enumerate() {
        values.push(SqlValue::Integer(index as i64));
        values.extend(row_values.iter().cloned());
    }
    values.extend((0..project_binds).map(|_| SqlValue::Text(project_id.to_string())));
    let first_unowned: Option<i64> =
        conn.query_row(&sql, params_from_iter(values.iter()), |row| row.get(0))?;
    Ok(first_unowned.map(|index| index as usize))
}

fn insert_record(
    conn: &Connection,
    table: &str,
    row: &RawRow,
    replace: bool,
) -> anyhow::Result<()> {
    insert_record_cached(conn, &mut RestoreTableCache::default(), table, row, replace)
}

/// `insert_record` for a caller that inserts many rows in one restore and
/// shares the table shapes between them. The order of the refusals is the
/// same: an empty row, a table that does not exist (skipped), a column the
/// table does not have, a value that is not a SQLite scalar, then the insert.
fn insert_record_cached(
    conn: &Connection,
    cache: &mut RestoreTableCache,
    table: &str,
    row: &RawRow,
    replace: bool,
) -> anyhow::Result<()> {
    if row.is_empty() {
        anyhow::bail!("project snapshot insert for '{table}' must not be empty");
    }
    if !cache.exists(conn, table)? {
        return Ok(());
    }
    let actual_columns = cache.columns(conn, table)?;
    let mut columns: Vec<&String> = row.keys().collect();
    columns.sort_unstable();
    for column in &columns {
        if !actual_columns.contains(column.as_str()) {
            anyhow::bail!("project snapshot insert has invalid {table} column '{column}'");
        }
    }
    let values = columns
        .iter()
        .map(|column| sql_value(&row[*column], column))
        .collect::<anyhow::Result<Vec<_>>>()?;
    let column_sql = columns
        .iter()
        .map(|column| format!("\"{column}\""))
        .collect::<Vec<_>>()
        .join(", ");
    let placeholders = (1..=columns.len())
        .map(|index| format!("?{index}"))
        .collect::<Vec<_>>()
        .join(", ");
    let verb = if replace {
        "INSERT OR REPLACE"
    } else {
        "INSERT"
    };
    let sql = format!("{verb} INTO \"{table}\" ({column_sql}) VALUES ({placeholders})");
    conn.execute(&sql, params_from_iter(values.iter()))?;
    Ok(())
}

fn validate_snapshot_row(row: &RawRow, snapshot_id: &str, row_kind: &str) -> anyhow::Result<()> {
    if row.get("snapshot_id").and_then(Value::as_str) != Some(snapshot_id) {
        anyhow::bail!("project snapshot {row_kind} row has a foreign snapshot_id");
    }
    Ok(())
}

fn validate_snapshot_entity_row(
    conn: &Connection,
    project_id: &str,
    row: &RawRow,
    id_field: &str,
    entity_table: &str,
    entity_type: impl Fn(&RawRow) -> anyhow::Result<Option<&'static str>>,
) -> anyhow::Result<Option<String>> {
    let entity_id = row
        .get(id_field)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow::anyhow!("project snapshot row requires '{id_field}'"))?;
    let owned = conn
        .query_row(
            &format!("SELECT 1 FROM \"{entity_table}\" WHERE id = ?1 AND project_id = ?2"),
            params![entity_id, project_id],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    anyhow::ensure!(
        owned,
        "project snapshot {entity_table} row is not owned by project '{project_id}'"
    );

    let Some(version_id) = row.get("body_version_id").and_then(Value::as_str) else {
        anyhow::ensure!(
            row.get("body_version_id").is_none_or(Value::is_null),
            "project snapshot body_version_id must be a string or null"
        );
        return Ok(None);
    };
    let expected_entity_type = entity_type(row)?
        .ok_or_else(|| anyhow::anyhow!("project snapshot row cannot reference a body version"))?;
    let version_owned = conn
        .query_row(
            "SELECT 1 FROM content_versions
              WHERE id = ?1 AND entity_type = ?2 AND entity_id = ?3",
            params![version_id, expected_entity_type, entity_id],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    anyhow::ensure!(
        version_owned,
        "project snapshot body version is not owned by the captured project entity"
    );
    Ok(Some(version_id.to_string()))
}

pub fn create_project_snapshot(
    db: &Database,
    payload: CreateProjectSnapshotPayload,
) -> anyhow::Result<()> {
    require_non_empty(&payload.project_id, "projectId")?;
    require_non_empty(&payload.snapshot_id, "snapshotId")?;
    require_non_empty(&payload.name, "name")?;
    require_non_empty(&payload.created_at, "createdAt")?;
    for version_id in &payload.version_ids {
        require_non_empty(version_id, "versionIds[]")?;
    }
    for row in &payload.tree_rows {
        validate_snapshot_row(row, &payload.snapshot_id, "tree")?;
    }
    for row in &payload.codex_rows {
        validate_snapshot_row(row, &payload.snapshot_id, "codex")?;
    }
    for row in &payload.snippet_rows {
        validate_snapshot_row(row, &payload.snapshot_id, "snippet")?;
    }

    db.with_conn(|conn| {
        ensure_project_exists(conn, &payload.project_id)?;
        let transaction = conn.unchecked_transaction()?;
        let mut captured_version_ids = HashSet::new();
        for row in &payload.tree_rows {
            if let Some(version_id) = validate_snapshot_entity_row(
                &transaction,
                &payload.project_id,
                row,
                "node_id",
                "tree_nodes",
                |row| match row.get("node_type").and_then(Value::as_str) {
                    Some("scene") => Ok(Some("scene")),
                    Some("note") => Ok(Some("note")),
                    Some("folder") => Ok(None),
                    _ => anyhow::bail!("project snapshot tree row has an invalid node_type"),
                },
            )? {
                anyhow::ensure!(
                    captured_version_ids.insert(version_id),
                    "project snapshot body versions must be unique"
                );
            }
        }
        for row in &payload.codex_rows {
            if let Some(version_id) = validate_snapshot_entity_row(
                &transaction,
                &payload.project_id,
                row,
                "entry_id",
                "codex_entries",
                |_| Ok(Some("codex_entry")),
            )? {
                anyhow::ensure!(
                    captured_version_ids.insert(version_id),
                    "project snapshot body versions must be unique"
                );
            }
        }
        for row in &payload.snippet_rows {
            if let Some(version_id) = validate_snapshot_entity_row(
                &transaction,
                &payload.project_id,
                row,
                "snippet_id",
                "snippets",
                |_| Ok(Some("snippet")),
            )? {
                anyhow::ensure!(
                    captured_version_ids.insert(version_id),
                    "project snapshot body versions must be unique"
                );
            }
        }
        let requested_version_ids = payload.version_ids.iter().cloned().collect::<HashSet<_>>();
        anyhow::ensure!(
            requested_version_ids.len() == payload.version_ids.len()
                && requested_version_ids == captured_version_ids,
            "project snapshot versionIds must exactly match captured body versions"
        );
        transaction.execute(
            "INSERT INTO project_snapshots
                 (id, project_id, name, description, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                payload.snapshot_id,
                payload.project_id,
                payload.name,
                payload.description,
                payload.created_at
            ],
        )?;
        for row in &payload.tree_rows {
            insert_record(&transaction, "project_snapshot_tree_nodes", row, false)?;
        }
        for row in &payload.codex_rows {
            insert_record(&transaction, "project_snapshot_codex_entries", row, false)?;
        }
        for row in &payload.snippet_rows {
            insert_record(&transaction, "project_snapshot_snippets", row, false)?;
        }
        for version_id in &payload.version_ids {
            transaction.execute(
                "INSERT INTO project_snapshot_entries (snapshot_id, version_id)
                 VALUES (?1, ?2)",
                params![payload.snapshot_id, version_id],
            )?;
        }

        let entity_settings = entity_settings::capture(&transaction, &payload.project_id)?;
        transaction.execute(
            "INSERT INTO project_snapshot_aux (snapshot_id, scope, payload_json)
             VALUES (?1, 'entity_settings', ?2)",
            params![payload.snapshot_id, entity_settings.to_string()],
        )?;

        for spec in AUX_SPECS {
            let rows = if table_exists(&transaction, spec.table)? {
                let sql = format!("SELECT * FROM \"{}\" WHERE {}", spec.table, spec.predicate);
                let params = (0..spec.binds)
                    .map(|_| SqlValue::Text(payload.project_id.clone()))
                    .collect::<Vec<_>>();
                query_rows(&transaction, &sql, &params)?
            } else {
                Vec::new()
            };
            let payload_json = serde_json::json!({ "rows": rows }).to_string();
            transaction.execute(
                "INSERT INTO project_snapshot_aux (snapshot_id, scope, payload_json)
                 VALUES (?1, ?2, ?3)",
                params![payload.snapshot_id, spec.scope, payload_json],
            )?;
        }
        transaction.commit()?;
        Ok(())
    })
}

pub fn project_snapshot_restore_context(
    db: &Database,
    project_id: String,
    snapshot_id: String,
    scopes: Vec<RestoreScope>,
) -> anyhow::Result<ProjectSnapshotRestoreContext> {
    require_non_empty(&project_id, "projectId")?;
    require_non_empty(&snapshot_id, "snapshotId")?;
    let requested_scopes = scopes.into_iter().collect::<HashSet<_>>();

    db.with_conn(|conn| {
        ensure_snapshot_owned(conn, &project_id, &snapshot_id)?;
        let structural = conn.query_row(
            "SELECT EXISTS(
                 SELECT 1 FROM project_snapshot_aux WHERE snapshot_id = ?1
             )",
            params![snapshot_id],
            |row| row.get::<_, i64>(0),
        )? != 0;
        let live_tables = query_strings(
            conn,
            "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
            &[],
        )?;
        let snapshot_param = [SqlValue::Text(snapshot_id.clone())];
        let tree_rows = query_rows(
            conn,
            "SELECT * FROM project_snapshot_tree_nodes WHERE snapshot_id = ?1",
            &snapshot_param,
        )?;
        let codex_rows = query_rows(
            conn,
            "SELECT * FROM project_snapshot_codex_entries WHERE snapshot_id = ?1",
            &snapshot_param,
        )?;
        let snippet_rows = query_rows(
            conn,
            "SELECT * FROM project_snapshot_snippets WHERE snapshot_id = ?1",
            &snapshot_param,
        )?;
        let allowed_aux = AUX_SPECS
            .iter()
            .filter(|spec| requested_scopes.contains(&spec.owner))
            .map(|spec| spec.scope)
            .collect::<HashSet<_>>();
        let aux_rows = query_rows(
            conn,
            "SELECT scope, payload_json
               FROM project_snapshot_aux
              WHERE snapshot_id = ?1 AND scope <> 'plot_thread_plans'
              ORDER BY scope",
            &snapshot_param,
        )?
        .into_iter()
        .filter_map(|mut row| {
            let scope = row.remove("scope")?.as_str()?.to_string();
            if !allowed_aux.contains(scope.as_str()) {
                return None;
            }
            let payload_json = row.remove("payload_json")?.as_str()?.to_string();
            Some(SnapshotAuxRow {
                scope,
                payload_json,
            })
        })
        .collect();
        let content_rows = query_rows(
            conn,
            "SELECT id, content
               FROM content_versions
              WHERE id IN (
                    SELECT body_version_id
                      FROM project_snapshot_tree_nodes
                     WHERE snapshot_id = ?1 AND body_version_id IS NOT NULL
                    UNION
                    SELECT body_version_id
                      FROM project_snapshot_codex_entries
                     WHERE snapshot_id = ?1 AND body_version_id IS NOT NULL
                    UNION
                    SELECT body_version_id
                      FROM project_snapshot_snippets
                     WHERE snapshot_id = ?1 AND body_version_id IS NOT NULL
              )",
            &snapshot_param,
        )?
        .into_iter()
        .filter_map(|mut row| {
            Some(SnapshotContentRow {
                id: row.remove("id")?.as_str()?.to_string(),
                content: row.remove("content")?.as_str()?.to_string(),
            })
        })
        .collect();
        let project_param = [SqlValue::Text(project_id.clone())];
        let live_codex_ids = query_strings(
            conn,
            "SELECT id FROM codex_entries WHERE project_id = ?1",
            &project_param,
        )?;
        let live_codex_phase_ids = query_strings(
            conn,
            "SELECT id FROM codex_entry_phases WHERE entry_id IN (SELECT id FROM codex_entries WHERE project_id = ?1)",
            &project_param,
        )?;
        let live_tree_node_ids = query_strings(
            conn,
            "SELECT id FROM tree_nodes WHERE project_id = ?1",
            &project_param,
        )?;
        let live_snippet_ids = query_strings(
            conn,
            "SELECT id FROM snippets WHERE project_id = ?1",
            &project_param,
        )?;
        let live_event_ids = query_strings(
            conn,
            "SELECT id FROM events WHERE project_id = ?1",
            &project_param,
        )?;
        let live_codex_tag_ids = query_strings(
            conn,
            "SELECT id FROM codex_tags WHERE project_id = ?1",
            &project_param,
        )?;
        let mut approval_loss_count = 0;
        let loss_notices = if structural && !requested_scopes.is_empty() {
            let CanonicalRestorePlan {
                inserts,
                dropped,
                generation_logs,
            } = build_canonical_restore_plan(conn, &project_id, &snapshot_id, &requested_scopes)?;
            let plan = restore_links::reshape_authorship_inserts(
                conn,
                &snapshot_id,
                &requested_scopes,
                inserts,
            )?;
            let shape = restore_links::shape(conn, &project_id, &snapshot_id, &requested_scopes)?;
            if requested_scopes.contains(&RestoreScope::Body) && shape.events_aux {
                let snapshot_ids = plan
                    .iter()
                    .filter(|insert| insert.table == SnapshotRestoreTable::Events)
                    .map(|insert| {
                        nullable_row_id(&insert.row, "id", "events")?
                            .ok_or_else(|| anyhow::anyhow!("project snapshot event has no id"))
                    })
                    .collect::<anyhow::Result<HashSet<_>>>()?;
                let removed = removed_event_ids(&live_event_ids, &snapshot_ids);
                approval_loss_count = count_removed_event_proposals(conn, &project_id, &removed)?;
            }
            // 確認 146 の規則と、手書き filter の件数を同じ経路で集計する。
            let resolved =
                restore_missing_parents::resolve_with_dropped(conn, &shape, plan, dropped)?;
            let mut resolved_plan = resolved.plan;
            let native_notices =
                resolve_native_rows(conn, &shape, &mut resolved_plan, generation_logs)?;
            let mut notices =
                restore_links::count_losses(conn, &shape, &resolved_plan, &resolved.dropped)?;
            notices.extend(native_notices);
            notices
        } else {
            Vec::new()
        };
        Ok(ProjectSnapshotRestoreContext {
            structural,
            live_tables,
            tree_rows,
            codex_rows,
            snippet_rows,
            aux_rows,
            content_rows,
            live_codex_ids,
            live_codex_phase_ids,
            live_tree_node_ids,
            live_snippet_ids,
            live_event_ids,
            live_codex_tag_ids,
            loss_notices,
            approval_loss_count,
        })
    })
}

fn snapshot_has_aux(conn: &Connection, snapshot_id: &str, scope: &str) -> anyhow::Result<bool> {
    Ok(conn
        .query_row(
            "SELECT 1 FROM project_snapshot_aux
              WHERE snapshot_id = ?1 AND scope = ?2",
            params![snapshot_id, scope],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

fn calendar_version_from_snapshot(
    transaction: &Transaction<'_>,
    snapshot_id: &str,
    project_id: &str,
) -> anyhow::Result<Option<i64>> {
    let payload_json = transaction
        .query_row(
            "SELECT payload_json FROM project_snapshot_aux
              WHERE snapshot_id = ?1 AND scope = 'project_calendar'",
            params![snapshot_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let Some(payload_json) = payload_json else {
        return Ok(None);
    };
    let payload: Value = serde_json::from_str(&payload_json)?;
    let rows = payload
        .get("rows")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow::anyhow!("project_calendar snapshot payload has no rows"))?;
    let snapshot_row = rows
        .iter()
        .find(|row| row.get("project_id").and_then(Value::as_str) == Some(project_id))
        .ok_or_else(|| anyhow::anyhow!("project_calendar snapshot has no project row"))?;
    let Some(version) = snapshot_row.get("version") else {
        // Structural snapshots created before Calendar OCC did not include a
        // version. Treat that historical generation as zero, but never accept
        // a present malformed value.
        return Ok(Some(0));
    };
    let version = version
        .as_i64()
        .ok_or_else(|| anyhow::anyhow!("project_calendar snapshot version must be an integer"))?;
    if version < 0 {
        anyhow::bail!("project_calendar snapshot version must be non-negative");
    }
    Ok(Some(version))
}

fn next_calendar_restore_version(
    transaction: &Transaction<'_>,
    snapshot_id: &str,
    project_id: &str,
) -> anyhow::Result<i64> {
    let live_version = transaction
        .query_row(
            "SELECT version FROM project_calendar WHERE project_id = ?1",
            params![project_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()?;
    if live_version.is_some_and(|value| value < 0) {
        anyhow::bail!("live project_calendar version must be non-negative");
    }
    let snapshot_version = calendar_version_from_snapshot(transaction, snapshot_id, project_id)?;
    let baseline = live_version
        .into_iter()
        .chain(snapshot_version)
        .max()
        .unwrap_or(-1);
    baseline
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("project_calendar version overflow during restore"))
}

fn next_codex_phase_restore_versions<'a>(
    tx: &Transaction<'_>,
    project: &str,
    inserts: &'a [SnapshotInsertPlan],
    tail: i64,
) -> anyhow::Result<BTreeMap<&'a str, i64>> {
    use SnapshotRestoreTable::{CodexEntryPhases, CodexPhaseDetailOverrides};
    let mut versions = BTreeMap::new();
    let phases = inserts.iter().filter(|i| i.table == CodexEntryPhases);
    if phases.clone().next().is_none() {
        return Ok(versions);
    }
    anyhow::ensure!(tail >= 0, "negative change sequence during phase restore");

    // All phase columns except version have TEXT affinity, including both timestamps.
    let text = |row: &RawRow, column: &str| -> anyhow::Result<String> {
        match sql_value(row.get(column).unwrap_or(&Value::Null), column)? {
            SqlValue::Null => Ok(String::new()),
            SqlValue::Text(value) => Ok(value),
            number => Ok(tx.query_row("SELECT CAST(?1 AS TEXT)", [number], |row| row.get(0))?),
        }
    };
    let mut incoming = HashMap::<_, HashSet<_>>::new();
    for insert in inserts
        .iter()
        .filter(|i| i.table == CodexPhaseDetailOverrides)
    {
        let phase = required_snapshot_row_id(&insert.row, "phase_id", insert.table)?;
        incoming.entry(phase).or_default().insert((
            text(&insert.row, "definition_id")?,
            text(&insert.row, "value")?,
        ));
    }
    let mut columns = table_columns(tx, CodexEntryPhases.as_str())?;
    columns.remove("version");
    let mut phase = tx.prepare(
        "SELECT p.* FROM codex_entry_phases p JOIN codex_entries e ON e.id = p.entry_id
          WHERE p.id = ?1 AND e.project_id = ?2",
    )?;
    let mut details = tx.prepare(
        "SELECT definition_id, COALESCE(value, '') FROM codex_phase_detail_overrides WHERE phase_id = ?1",
    )?;
    for insert in phases {
        let id = required_snapshot_row_id(&insert.row, "id", insert.table)?;
        let captured = restore_row_version(&insert.row)?;
        let mut rows = phase.query([id, project])?;
        let live = rows.next()?;
        let current = live
            .map(|row| row.get::<_, i64>("version"))
            .transpose()?
            .unwrap_or(0);
        anyhow::ensure!(current >= 0, "negative live phase version during restore");
        let baseline = current.max(captured).max(tail);
        anyhow::ensure!(
            baseline <= JS_SAFE_INTEGER_MAX as i64,
            "restore version exceeds the safe integer range"
        );
        if let Some(row) = live {
            let mut same = true;
            for column in &columns {
                let value: Option<String> = row.get(column.as_str())?;
                if value.unwrap_or_default() != text(&insert.row, column)? {
                    same = false;
                    break;
                }
            }
            let overrides = details
                .query_map([id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })?
                .collect::<rusqlite::Result<HashSet<_>>>()?;
            if same && overrides == incoming.remove(id).unwrap_or_default() {
                versions.insert(id, current);
                continue;
            }
        }
        let head = RestoreTable::Phases.head_version(tx, project, id, None)?;
        anyhow::ensure!(head >= 0, "negative recorded phase version during restore");
        let version = next_restore_version(baseline.max(head))?;
        versions.insert(id, version);
    }
    Ok(versions)
}

const RESTORE_METADATA: [&str; 2] = ["version", "updated_at"];

fn same_restore_content(
    table: SnapshotRestoreTable,
    live: &RawRow,
    insert: &RawRow,
    assigned_order: Option<&str>,
) -> bool {
    // Compare the stored columns, including the defaults of columns not in the snapshot.
    live.iter().all(|(name, value)| {
        RESTORE_METADATA.contains(&name.as_str())
            // 初回は保存時の鍵、再復元時は重複解消済みの鍵でも同じ位置とみなす。
            || (table == SnapshotRestoreTable::TreeNodes
                && name == "sort_order"
                && assigned_order.is_some_and(|key| value == key))
            || match insert.get(name) {
                Some(next) => next == value,
                None if table == SnapshotRestoreTable::TreeNodes
                    && matches!(name.as_str(), "aliases" | "excluded_aliases") =>
                {
                    value == "[]"
                }
                None => value.is_null(),
            }
    })
}

/// The attribution rows of each scene, entry or snippet. Null columns are left
/// out so that a column absent from a snapshot row equals a stored NULL, and so
/// is the surrogate id, which every save assigns again.
type RestoreSpans = HashMap<String, Vec<String>>;

fn restore_spans<'a>(
    rows: impl Iterator<Item = &'a RawRow>,
    detail_owners: &HashMap<String, String>,
) -> anyhow::Result<RestoreSpans> {
    let mut spans = RestoreSpans::new();
    for row in rows {
        let text = |column: &str| row.get(column).and_then(Value::as_str);
        let Some(owner) = text("node_id")
            .or_else(|| text("codex_entry_id"))
            .or_else(|| text("snippet_id"))
            .or_else(|| text("detail_value_id").and_then(|id| detail_owners.get(id).map(String::as_str)))
        else {
            continue;
        };
        let stored = row
            .iter()
            .filter(|(name, value)| *name != "id" && !value.is_null())
            .collect::<BTreeMap<_, _>>();
        spans
            .entry(owner.to_owned())
            .or_default()
            .push(serde_json::to_string(&stored)?);
    }
    spans.values_mut().for_each(|rows| rows.sort_unstable());
    Ok(spans)
}

/// Attribution is part of a row's content: the live and the incoming spans.
fn live_and_incoming_spans(
    tx: &Transaction<'_>,
    project: &str,
    inserts: &[SnapshotInsertPlan],
) -> anyhow::Result<(RestoreSpans, RestoreSpans)> {
    let mut detail_owners = HashMap::new();
    let project_param = [SqlValue::Text(project.to_owned())];
    for row in query_rows(
        tx,
        "SELECT id, entry_id FROM codex_detail_values
          WHERE entry_id IN (SELECT id FROM codex_entries WHERE project_id = ?1)",
        &project_param,
    )? {
        if let (Some(id), Some(entry)) = (
            row.get("id").and_then(Value::as_str),
            row.get("entry_id").and_then(Value::as_str),
        ) {
            detail_owners.insert(id.to_owned(), entry.to_owned());
        }
    }
    let live = query_rows(
        tx,
        "SELECT * FROM authorship_spans
          WHERE node_id IN (SELECT id FROM tree_nodes WHERE project_id = ?1)
             OR codex_entry_id IN (SELECT id FROM codex_entries WHERE project_id = ?1)
             OR snippet_id IN (SELECT id FROM snippets WHERE project_id = ?1)
             OR detail_value_id IN (SELECT id FROM codex_detail_values WHERE entry_id IN
                    (SELECT id FROM codex_entries WHERE project_id = ?1))",
        &project_param,
    )?;
    let live = restore_spans(live.iter(), &detail_owners)?;
    for insert in inserts {
        if insert.table == SnapshotRestoreTable::CodexDetailValues {
            if let (Some(id), Some(entry)) = (
                insert.row.get("id").and_then(Value::as_str),
                insert.row.get("entry_id").and_then(Value::as_str),
            ) {
                detail_owners.insert(id.to_owned(), entry.to_owned());
            }
        }
    }
    let incoming = restore_spans(
        inserts
            .iter()
            .filter(|i| i.table == SnapshotRestoreTable::AuthorshipSpans)
            .map(|i| &i.row),
        &detail_owners,
    )?;
    Ok((live, incoming))
}

fn restore_row_version(row: &RawRow) -> anyhow::Result<i64> {
    match row.get("version") {
        None => Ok(0),
        Some(value) => value
            .as_i64()
            .filter(|v| *v >= 0)
            .ok_or_else(|| anyhow::anyhow!("restore version must be a non-negative integer")),
    }
}

struct DetachedRow {
    table: SnapshotRestoreTable,
    id: String,
    current: i64,
    version: i64,
    updated_at: String,
}

#[derive(Default)]
struct RestoreVersions<'a> {
    tree_orders: BTreeMap<String, String>,
    phases: BTreeMap<&'a str, i64>,
    scene_scopes: HashMap<&'a str, i64>,
    inserts: HashMap<(SnapshotRestoreTable, &'a str), (i64, String)>,
    detached: Vec<DetachedRow>,
}

fn detached_restore_rows(
    tx: &Transaction<'_>,
    shape: &restore_links::RestoreShape<'_>,
    inserts: &[SnapshotInsertPlan],
    table: SnapshotRestoreTable,
) -> anyhow::Result<HashMap<String, RawRow>> {
    let mut rows = HashMap::new();
    for link in shape
        .active_columns()
        .filter(|link| link.table == table.as_str())
    {
        let parent = link.parent.table();
        let surviving = inserts
            .iter()
            .filter(|i| i.table.as_str() == parent)
            .filter_map(|i| i.row.get("id")?.as_str())
            .collect::<HashSet<_>>();
        // Use the same project-owned parent ids as park, then exclude links it will reattach.
        let sql = format!(
            "SELECT * FROM {} WHERE project_id = ?1
                            AND {} IN (SELECT id FROM {parent} WHERE project_id = ?1)",
            table.as_str(),
            link.column
        );
        for row in query_rows(tx, &sql, &[SqlValue::Text(shape.project_id.to_owned())])? {
            let target = required_snapshot_row_id(&row, link.column, table)?;
            if !surviving.contains(target) {
                let id = required_snapshot_row_id(&row, "id", table)?;
                rows.insert(id.to_owned(), row);
            }
        }
    }
    Ok(rows)
}

fn prepare_restore_versions<'a>(
    tx: &Transaction<'_>,
    shape: &restore_links::RestoreShape<'_>,
    inserts: &'a [SnapshotInsertPlan],
) -> anyhow::Result<RestoreVersions<'a>> {
    use SnapshotRestoreTable::{CodexEntries, Snippets, TreeNodes};
    let project = shape.project_id;
    let tail = change_tail(tx, project)?;
    let mut versions = RestoreVersions {
        tree_orders: if shape.scopes.contains(&RestoreScope::Body) {
            assign_tree_orders(inserts)?
        } else {
            BTreeMap::new()
        },
        phases: next_codex_phase_restore_versions(tx, project, inserts, tail)?,
        ..RestoreVersions::default()
    };
    let (live_spans, incoming_spans) = live_and_incoming_spans(tx, project, inserts)?;
    // 場面の削除が範囲にも連鎖するので、新しい incarnation の版は先に決める。
    let scenes = inserts.iter().filter(|i| {
        i.table == TreeNodes && i.row.get("node_type").and_then(Value::as_str) == Some("scene")
    });
    if scenes.clone().next().is_some() {
        let floor = RestoreFloor::read(tx, project, RestoreTable::SceneScopes, tail)?;
        let current = if crate::restore_version::scene_binding_table_present(tx)? {
            tx.prepare(
                "SELECT scene_id, version FROM narrative_scene_scope_bindings
                  WHERE project_id = ?1 AND typeof(version) = 'integer'",
            )?
            .query_map([project], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))?
            .collect::<rusqlite::Result<HashMap<_, _>>>()?
        } else {
            HashMap::new()
        };
        for scene in scenes {
            let id = required_snapshot_row_id(&scene.row, "id", TreeNodes)?;
            // 削除された再作成直後の範囲の版は、場面の Feed に残っている。
            let previous = match current.get(id) {
                Some(&version) => version,
                None => RestoreTable::TreeNodes.head_version(tx, project, id, Some("scene"))?,
            };
            let version = floor.version(id, None, previous, 0, true)?;
            next_restore_version(version)?; // refresh でさらに一つ進む。
            versions.scene_scopes.insert(id, version);
        }
    }
    for (table, target) in [
        (TreeNodes, RestoreTable::TreeNodes),
        (CodexEntries, RestoreTable::CodexEntries),
        (Snippets, RestoreTable::Snippets),
    ] {
        let replacing = shape.scopes.contains(&table.owner());
        let targets = inserts.iter().filter(|i| i.table == table);
        let live = if replacing {
            if targets.clone().next().is_none() {
                continue;
            }
            let sql = format!("SELECT * FROM {} WHERE project_id = ?1", table.as_str());
            let mut live = HashMap::new();
            for row in query_rows(tx, &sql, &[SqlValue::Text(project.to_owned())])? {
                live.insert(required_snapshot_row_id(&row, "id", table)?.to_owned(), row);
            }
            live
        } else {
            let rows = detached_restore_rows(tx, shape, inserts, table)?;
            if rows.is_empty() {
                continue;
            }
            rows
        };
        let floor = RestoreFloor::read(tx, project, target, tail)?;
        let stamp = |id: &str,
                     row: &RawRow,
                     current: Option<&RawRow>,
                     changed: bool|
         -> anyhow::Result<(i64, String)> {
            let version = floor.version(
                id,
                row.get("node_type").and_then(Value::as_str),
                current.map(restore_row_version).transpose()?.unwrap_or(0),
                if replacing { restore_row_version(row)? } else { 0 },
                changed,
            )?;
            let base = current
                .unwrap_or(row)
                .get("updated_at")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::anyhow!("restore row has no updated_at"))?;
            let time = if changed {
                crate::domain_writes::strictly_later_updated_at(None, base)?
            } else {
                base.to_owned()
            };
            Ok((version, time))
        };
        if replacing {
            for insert in targets {
                let id = required_snapshot_row_id(&insert.row, "id", table)?;
                let current = live.get(id);
                let assigned_order = versions.tree_orders.get(id).map(String::as_str);
                let changed = current
                    .is_none_or(|r| !same_restore_content(table, r, &insert.row, assigned_order))
                    || live_spans.get(id) != incoming_spans.get(id);
                versions
                    .inserts
                    .insert((table, id), stamp(id, &insert.row, current, changed)?);
            }
        } else {
            for (id, row) in live {
                let (version, updated_at) = stamp(&id, &row, Some(&row), true)?;
                versions.detached.push(DetachedRow {
                    table,
                    id,
                    current: restore_row_version(&row)?,
                    version,
                    updated_at,
                });
            }
        }
    }
    Ok(versions)
}

// 予定の replace は SQLite の OR REPLACE ではない。他作品の同じ ID は更新せず拒否する。
fn restore_plot_plan(
    conn: &Connection,
    cache: &mut RestoreTableCache,
    shape: &restore_links::RestoreShape<'_>,
    row: &mut RawRow,
) -> anyhow::Result<()> {
    let table = SnapshotRestoreTable::PlotThreadPlans;
    let id = required_snapshot_row_id(row, "id", table)?.to_owned();
    if let Some(scene) = nullable_row_id(row, "after_node_id", table.as_str())? {
        if !conn
            .prepare_cached(
                "SELECT 1 FROM tree_nodes WHERE id=?1 AND project_id=?2 AND node_type='scene'",
            )?
            .exists(params![scene, shape.project_id])?
        {
            row.insert("after_node_id".into(), Value::Null);
        }
    }
    let window = crate::change_events::ParkWindow::for_snapshot(shape.snapshot_id);
    let mut current = query_rows(
        conn,
        "SELECT * FROM plot_thread_plans WHERE id=?",
        &[SqlValue::Text(id.clone())],
    )?;
    let captured = restore_row_version(row)?;
    let Some(mut parked) = current.pop() else {
        row.insert(
            "version".into(),
            Value::from(next_restore_version(captured)?),
        );
        return insert_record_cached(conn, cache, table.as_str(), row, false);
    };
    for field in ["thread_id", "after_node_id"] {
        if let Some(value) = nullable_row_id(&parked, field, table.as_str())? {
            let original = value
                .strip_prefix(&window.prefix)
                .ok_or_else(|| anyhow::anyhow!("plot plan was not parked for this project"))?;
            parked.insert(field.into(), Value::from(original));
        }
    }
    // 直前の復元で進んだ版だけなら、同じ内容を戻しても再度進めない。
    let version = restore_row_version(&parked)?;
    row.insert("version".into(), Value::from(version));
    if parked != *row || captured > version {
        row.insert(
            "version".into(),
            Value::from(next_restore_version(version.max(captured))?),
        );
    }
    let field = |key: &str| {
        sql_value(
            row.get(key)
                .ok_or_else(|| anyhow::anyhow!("missing plot plan {key}"))?,
            key,
        )
    };
    let updated = conn
        .prepare_cached(
            "UPDATE plot_thread_plans SET thread_id=?2, note=?3, phase_type=?4, after_node_id=?5,
         sort_order=?6, version=?7, created_at=?8, updated_at=?9 WHERE id=?1",
        )?
        .execute(params![
            id,
            field("thread_id")?,
            field("note")?,
            field("phase_type")?,
            field("after_node_id")?,
            field("sort_order")?,
            field("version")?,
            field("created_at")?,
            field("updated_at")?
        ])?;
    anyhow::ensure!(updated == 1, "missing parked plot plan");
    Ok(())
}

fn delete_for_project(
    transaction: &Transaction<'_>,
    table: &str,
    sql: &str,
    project_id: &str,
) -> anyhow::Result<()> {
    if table_exists(transaction, table)? {
        transaction.execute(sql, params![project_id])?;
    }
    Ok(())
}

fn validate_insert_project(
    project_id: &str,
    table: SnapshotRestoreTable,
    row: &RawRow,
) -> anyhow::Result<()> {
    if let Some(value) = row.get("project_id") {
        if value.as_str() != Some(project_id) {
            anyhow::bail!(
                "project snapshot insert for '{}' has a foreign project_id",
                table.as_str()
            );
        }
    }
    Ok(())
}

/// 列の無い古い形の関係は、復元で semantic_key が空のまま入り、次に開くまで空が残る。
/// 開き直しの移行（migrate_codex_relations_v7）と同じ式で、空か欠けの行だけを埋める。
/// 値のある行は変えず、同じ key の行も消さず、まとめない（移行と同じ扱い）。
/// project_id は復元先の作品のものを使う。
fn fill_codex_relation_semantic_keys(
    project_id: &str,
    inserts: &mut [SnapshotInsertPlan],
) -> anyhow::Result<()> {
    for insert in inserts
        .iter_mut()
        .filter(|insert| insert.table == SnapshotRestoreTable::CodexRelations)
    {
        let missing = match insert.row.get("semantic_key") {
            None | Some(Value::Null) => true,
            Some(Value::String(key)) => key.is_empty(),
            Some(_) => false,
        };
        if !missing {
            continue;
        }
        let row = &insert.row;
        let text = |column: &str| -> anyhow::Result<&str> {
            row.get(column)
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::anyhow!("invalid snapshot codex relation column '{column}'"))
        };
        let from_id = text("from_codex_id")?;
        let to_id = text("to_codex_id")?;
        let relation_type = text("relation_type")?;
        // 列の無い古い版のスナップショットは directionality を持たない。移行の既定値に揃える。
        let directionality = row
            .get("directionality")
            .and_then(Value::as_str)
            .unwrap_or("directed");
        let label = row.get("label").and_then(Value::as_str).unwrap_or("");
        let inverse_label = row.get("inverse_label").and_then(Value::as_str);
        let key = crate::codex_relation_keys::build_codex_relation_semantic_key(
            project_id,
            from_id,
            to_id,
            relation_type,
            directionality,
            label,
            inverse_label,
        );
        insert.row.insert("semantic_key".into(), Value::String(key));
    }
    Ok(())
}

fn fill_legacy_semantic_keys(inserts: &mut [SnapshotInsertPlan]) -> anyhow::Result<()> {
    for group in inserts.chunk_by_mut(|a, b| a.table == b.table) {
        let table = group[0].table;
        let Some(columns) = legacy_semantic_key_columns(table.as_str()) else {
            continue;
        };
        if group.iter().all(|i| i.row.contains_key("semantic_key")) {
            continue;
        }
        // キーを持つ行は、空文字や重複用の接尾辞も含めてそのまま戻す。
        let mut used = group
            .iter()
            .filter_map(|i| i.row.get("semantic_key")?.as_str().map(str::to_owned))
            .collect::<HashSet<_>>();
        for insert in group {
            let row = &mut insert.row;
            if row.contains_key("semantic_key") {
                continue;
            }
            let mut key = String::new();
            for (index, &column) in columns.iter().enumerate() {
                if index != 0 {
                    key.push('|');
                }
                match row.get(column) {
                    Some(Value::String(s)) => key.push_str(s),
                    Some(Value::Number(n)) if n.is_i64() => key.push_str(&n.to_string()),
                    _ => anyhow::bail!("invalid snapshot key column '{}.{column}'", table.as_str()),
                }
            }
            if !used.insert(key.clone()) {
                key.push_str(LEGACY_DUPLICATE_TAG);
                key.push_str(required_snapshot_row_id(row, "id", table)?);
            }
            row.insert("semantic_key".into(), Value::String(key));
        }
    }
    Ok(())
}

fn assign_tree_orders(inserts: &[SnapshotInsertPlan]) -> anyhow::Result<BTreeMap<String, String>> {
    // 再表示したときも兄弟と鍵が重ならないよう、アーカイブ済みの行も位置を確保する。
    // 同じ鍵は配列の先頭が保持する。正本の取得順（ORDER BY node_id）をここでも保つ。
    let targets = inserts
        .iter()
        .filter(|insert| insert.table == SnapshotRestoreTable::TreeNodes)
        .map(|insert| {
            let row = &insert.row;
            Ok(crate::domain_writes::TreeOrderTarget {
                id: required_snapshot_row_id(row, "id", insert.table)?,
                parent_id: row.get("parent_id").and_then(Value::as_str),
                sort_order: row
                    .get("sort_order")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow::anyhow!("restored tree row has no sort_order"))?,
            })
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    // Body 復元は挿入前に対象作品の tree_nodes を全削除するので、既存の兄弟は空として計画する。
    crate::domain_writes::adjusted_tree_orders(&targets, |_| Ok(HashSet::new()))
}

fn bodies_with_foreshadow_marks(
    conn: &Connection,
    project_id: &str,
) -> anyhow::Result<BTreeMap<String, String>> {
    let mut statement = conn.prepare(
        "SELECT id, content FROM tree_nodes
          WHERE project_id = ?1 AND instr(content, 'foreshadow') > 0",
    )?;
    let bodies = statement
        .query_map(params![project_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(bodies)
}

pub fn apply_project_snapshot_restore(
    db: &Database,
    payload: ApplyProjectSnapshotRestorePayload,
) -> anyhow::Result<ApplyProjectSnapshotRestoreResult> {
    require_non_empty(&payload.project_id, "projectId")?;
    require_non_empty(&payload.snapshot_id, "snapshotId")?;
    require_non_empty(&payload.request_id, "requestId")?;
    require_non_empty(&payload.session_id, "sessionId")?;
    let scopes = payload.scopes.iter().copied().collect::<HashSet<_>>();
    anyhow::ensure!(
        !scopes.is_empty(),
        "project snapshot restore requires at least one scope"
    );
    anyhow::ensure!(
        scopes.len() == payload.scopes.len(),
        "project snapshot restore scopes must be unique"
    );
    let mut fingerprint_scopes = scopes
        .iter()
        .copied()
        .map(RestoreScope::as_str)
        .collect::<Vec<_>>();
    fingerprint_scopes.sort_unstable();
    // Renderer-generated placeholders (for example scene association
    // incarnation tokens) may differ on an exact retry. The operation's
    // identity is the owned snapshot + selected scopes + captured authority;
    // the insert rows are validated against Native's canonical plan below.
    let request_hash = payload_fingerprint(
        "project_snapshot_restore",
        &json!({
            "projectId": payload.project_id,
            "snapshotId": payload.snapshot_id,
            "scopes": fingerprint_scopes,
        }),
    )?;
    let idempotency_request = IdempotencyRequest {
        domain: "project_snapshot_restore",
        request_id: Some(&payload.request_id),
        payload_hash: &request_hash,
        conflict_marker: "PROJECT_SNAPSHOT_RESTORE_IDEMPOTENCY_CONFLICT",
    };
    for insert in &payload.inserts {
        if !scopes.contains(&insert.table.owner()) {
            anyhow::bail!(
                "project snapshot insert for '{}' is outside the selected scopes",
                insert.table.as_str()
            );
        }
        if insert.table == SnapshotRestoreTable::PlotThreadPlans {
            anyhow::bail!("plot plans are restored by Native only");
        }
        if insert.mode == SnapshotInsertMode::Replace
            && insert.table != SnapshotRestoreTable::CodexTypes
        {
            anyhow::bail!("project snapshot replace mode is only valid for codex_types");
        }
        validate_insert_project(&payload.project_id, insert.table, &insert.row)?;
    }

    db.with_conn_mut(|conn| {
        let transaction = conn.unchecked_transaction()?;
        ensure_snapshot_owned(&transaction, &payload.project_id, &payload.snapshot_id)?;
        let structural = transaction.query_row(
            "SELECT EXISTS(
                 SELECT 1 FROM project_snapshot_aux WHERE snapshot_id = ?1
             )",
            params![payload.snapshot_id],
            |row| row.get::<_, i64>(0),
        )? != 0;
        if !structural {
            anyhow::bail!("legacy project snapshots cannot use structural restore");
        }
        let mut table_cache = RestoreTableCache::default();
        let CanonicalRestorePlan {
            inserts: canonical_inserts,
            dropped: plan_dropped,
            generation_logs,
        } = ensure_restore_plan_is_snapshot_derived(
            &transaction,
            &payload.project_id,
            &payload.snapshot_id,
            &scopes,
            &payload.inserts,
            &mut table_cache,
        )?;
        // The provenance of a document belongs to the scope that owns the
        // document (DR-SRX-7). The plan carries every row of the snapshot, the
        // restore inserts only those of the selected scopes' documents.
        let canonical_inserts = restore_links::reshape_authorship_inserts(
            &transaction,
            &payload.snapshot_id,
            &scopes,
            canonical_inserts,
        )?;
        if let Some(response) = load_idempotent_response(&transaction, &idempotency_request)? {
            let result = serde_json::from_value(response)?;
            transaction.commit()?;
            return Ok(result);
        }
        // A snapshot row whose parent is gone after the restore is given the
        // form it would have had if the parent had been deleted after it
        // (DR-SRX-26). This runs only here, after the renderer's plan has been
        // compared with the canonical one, so the renderer decides nothing.
        let link_shape = restore_links::shape(
            &transaction,
            &payload.project_id,
            &payload.snapshot_id,
            &scopes,
        )?;
        let restore_missing_parents::Resolved {
            plan: mut canonical_inserts,
            dropped: plan_dropped,
        } = restore_missing_parents::resolve_with_dropped(
            &transaction,
            &link_shape,
            canonical_inserts,
            plan_dropped,
        )?;
        fill_legacy_semantic_keys(&mut canonical_inserts)?;
        fill_codex_relation_semantic_keys(&payload.project_id, &mut canonical_inserts)?;
        let native_notices = resolve_native_rows(
            &transaction,
            &link_shape,
            &mut canonical_inserts,
            generation_logs,
        )?;
        if scopes.contains(&RestoreScope::Codex) {
            let target_entry_types = canonical_inserts
                .iter()
                .filter(|insert| insert.table == SnapshotRestoreTable::CodexEntries)
                .map(|insert| {
                    let entry_id = insert
                        .row
                        .get("id")
                        .and_then(Value::as_str)
                        .ok_or_else(|| anyhow::anyhow!("restored Codex row has no id"))?;
                    let entry_type = insert
                        .row
                        .get("type")
                        .and_then(Value::as_str)
                        .ok_or_else(|| anyhow::anyhow!("restored Codex row has no type"))?;
                    Ok((entry_id.to_owned(), entry_type.to_owned()))
                })
                .collect::<anyhow::Result<Vec<_>>>()?;
            crate::narrative_extraction::ensure_character_snapshot_restore_allowed_in_tx(
                &transaction,
                &payload.project_id,
                &target_entry_types,
            )?;
        }
        // Capture trusted live state before any parking, deletion, or insert.
        // The resulting Feed diff is therefore about the project-owned domain
        // objects that actually changed, rather than the restore scopes that
        // happened to be selected by the caller.
        let feed_before = capture_snapshot_feed_state(
            &transaction,
            &payload.project_id,
            &payload.snapshot_id,
            &scopes,
        )?;
        transaction.execute_batch("PRAGMA defer_foreign_keys = ON;")?;

        // A body restore is a new Calendar generation, not a resurrection of
        // the version captured in the snapshot. Derive the token from trusted
        // DB state before deleting the live row; never trust renderer input.
        let calendar_restore_version = if scopes.contains(&RestoreScope::Body)
            && canonical_inserts
                .iter()
                .any(|insert| insert.table == SnapshotRestoreTable::ProjectCalendar)
        {
            Some(next_calendar_restore_version(
                &transaction,
                &payload.snapshot_id,
                &payload.project_id,
            )?)
        } else {
            None
        };
        let calendar_restore_updated_at = if calendar_restore_version.is_some() {
            Some(transaction.query_row(
                "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
                [],
                |row| row.get::<_, String>(0),
            )?)
        } else {
            None
        };

        let mut versions = prepare_restore_versions(&transaction, &link_shape, &canonical_inserts)?;

        // Set aside, in place, every link of a scope this restore does not
        // replace to a row it deletes (DR-SRX-2). They come back, or fall away
        // as the foreign key would, once the snapshot's rows are in.
        let parked_links = restore_links::park(&transaction, &link_shape, &canonical_inserts)?;
        for row in versions.detached {
            let updated = transaction.prepare_cached(&format!(
                "UPDATE {} SET version = ?1, updated_at = ?2 WHERE id = ?3 AND project_id = ?4 AND version = ?5",
                row.table.as_str(),
            ))?.execute(params![row.version,row.updated_at,row.id,payload.project_id,row.current])?;
            anyhow::ensure!(updated == 1, "restore reference target changed");
        }

        // Foreshadows outside the selected scopes keep their rows. They follow
        // their marks into the restored bodies.
        let follow_marks =
            scopes.contains(&RestoreScope::Body) && !scopes.contains(&RestoreScope::Foreshadow);
        let marked_before = if follow_marks {
            bodies_with_foreshadow_marks(&transaction, &payload.project_id)?
        } else {
            BTreeMap::new()
        };
        let mut event_ids_before = None;
        if scopes.contains(&RestoreScope::Body) {
            delete_for_project(
                &transaction,
                "tree_nodes",
                "DELETE FROM tree_nodes WHERE project_id = ?1",
                &payload.project_id,
            )?;
            delete_for_project(
                &transaction,
                "plot_threads",
                "DELETE FROM plot_threads WHERE project_id = ?1",
                &payload.project_id,
            )?;
            if snapshot_has_aux(&transaction, &payload.snapshot_id, "events")? {
                event_ids_before = Some(live_id_set(
                    &transaction,
                    "SELECT id FROM events WHERE project_id = ?1",
                    &payload.project_id,
                )?);
                delete_for_project(
                    &transaction,
                    "events",
                    "DELETE FROM events WHERE project_id = ?1",
                    &payload.project_id,
                )?;
            }
            if snapshot_has_aux(&transaction, &payload.snapshot_id, "project_calendar")? {
                delete_for_project(
                    &transaction,
                    "project_calendar",
                    "DELETE FROM project_calendar WHERE project_id = ?1",
                    &payload.project_id,
                )?;
            }
        }
        if scopes.contains(&RestoreScope::Codex) {
            for (table, sql) in [
                (
                    "codex_entries",
                    "DELETE FROM codex_entries WHERE project_id = ?1",
                ),
                (
                    "codex_types",
                    "DELETE FROM codex_types WHERE project_id = ?1",
                ),
                ("codex_tags", "DELETE FROM codex_tags WHERE project_id = ?1"),
                (
                    "codex_detail_definitions",
                    "DELETE FROM codex_detail_definitions WHERE project_id = ?1",
                ),
            ] {
                delete_for_project(&transaction, table, sql, &payload.project_id)?;
            }
        }
        // 言及の行は本文の範囲が持ち、項目の行を消した時にも消える。
        if scopes.contains(&RestoreScope::Body) || scopes.contains(&RestoreScope::Codex) {
            grimodex_core::body_mention_index::renew_body_mention_generation_in_tx(
                &transaction,
                &payload.project_id,
            )?;
        }
        if scopes.contains(&RestoreScope::Snippet) {
            delete_for_project(
                &transaction,
                "snippets",
                "DELETE FROM snippets WHERE project_id = ?1",
                &payload.project_id,
            )?;
        }
        if scopes.contains(&RestoreScope::Map) {
            delete_for_project(
                &transaction,
                "map_boards",
                "DELETE FROM map_boards WHERE project_id = ?1",
                &payload.project_id,
            )?;
            delete_for_project(
                &transaction,
                "editor_stickies",
                "DELETE FROM editor_stickies WHERE project_id = ?1",
                &payload.project_id,
            )?;
        }
        if scopes.contains(&RestoreScope::Foreshadow) {
            delete_for_project(
                &transaction,
                "foreshadows",
                "DELETE FROM foreshadows WHERE project_id = ?1",
                &payload.project_id,
            )?;
        }
        if scopes.contains(&RestoreScope::Labels) {
            delete_for_project(
                &transaction,
                "labels",
                "DELETE FROM labels WHERE project_id = ?1",
                &payload.project_id,
            )?;
        }
        if scopes.contains(&RestoreScope::Lint) {
            delete_for_project(
                &transaction,
                "lint_ignored_diagnostics",
                "DELETE FROM lint_ignored_diagnostics
                  WHERE scene_id IN (
                      SELECT id FROM tree_nodes WHERE project_id = ?1
                  )",
                &payload.project_id,
            )?;
            delete_for_project(
                &transaction,
                "lint_term_dictionary",
                "DELETE FROM lint_term_dictionary WHERE project_id = ?1",
                &payload.project_id,
            )?;
        }

        let mut applied_inserts = Vec::with_capacity(canonical_inserts.len());
        let mut scene_scope_refresh_events = Vec::new();
        for insert in &canonical_inserts {
            let mut row = insert.row.clone();
            if insert.table == SnapshotRestoreTable::TreeNodes {
                let id = required_snapshot_row_id(&insert.row, "id", insert.table)?;
                if let Some(key) = versions.tree_orders.remove(id) {
                    row.insert("sort_order".into(), Value::String(key));
                }
            }
            if let Some((version, updated_at)) = insert.row.get("id").and_then(Value::as_str)
                .and_then(|id| versions.inserts.remove(&(insert.table, id)))
            {
                row.insert("version".to_string(), Value::from(version));
                row.insert("updated_at".to_string(), Value::from(updated_at));
            }
            if insert.table == SnapshotRestoreTable::CodexEntryPhases {
                let id = required_snapshot_row_id(&row, "id", insert.table)?;
                let version = versions.phases.get(id).ok_or_else(|| {
                    anyhow::anyhow!("codex_entry_phases restore version was not prepared")
                })?;
                row.insert("version".to_string(), Value::from(*version));
            }
            if insert.table == SnapshotRestoreTable::ProjectCalendar {
                let version = calendar_restore_version.ok_or_else(|| {
                    anyhow::anyhow!("project_calendar restore version was not prepared")
                })?;
                row.insert("version".to_string(), Value::from(version));
                let updated_at = calendar_restore_updated_at.as_ref().ok_or_else(|| {
                    anyhow::anyhow!("project_calendar restore timestamp was not prepared")
                })?;
                row.insert("updated_at".to_string(), Value::from(updated_at.clone()));
            }
            if insert.table == SnapshotRestoreTable::SceneEvents {
                // Structural restore creates a new physical association. Do
                // not trust or revive the captured incarnation token, because
                // a pre-restore journal could otherwise pass its stale CAS.
                row.insert(
                    "incarnation_token".to_string(),
                    Value::from(uuid::Uuid::new_v4().to_string()),
                );
            }
            if insert.table == SnapshotRestoreTable::PlotThreadPlans {
                restore_plot_plan(&transaction, &mut table_cache, &link_shape, &mut row)?;
            } else {
                insert_record_cached(
                    &transaction,
                    &mut table_cache,
                    insert.table.as_str(),
                    &row,
                    insert.mode == SnapshotInsertMode::Replace,
                )?;
            }
            applied_inserts.push(SnapshotInsertPlan {
                table: insert.table,
                row,
                mode: insert.mode,
            });
        }
        // Ownership is judged a chunk of consecutive rows of one table at a
        // time, and each row's scene binding follows the judgement of the
        // chunk it is in. The order of refusals is the per-row order: rows
        // before the first row that is not owned (or has no usable key) are
        // bound first, in plan order, and only then is that row refused. A
        // binding writes only the scene-scope tables, none of which is read by
        // an ownership rule, so judging the rest of a chunk before binding its
        // earlier rows cannot change a verdict.
        let mut chunk_start = 0;
        while chunk_start < applied_inserts.len() {
            let table = applied_inserts[chunk_start].table;
            let mut chunk_end = chunk_start + 1;
            while chunk_end < applied_inserts.len()
                && chunk_end - chunk_start < OWNERSHIP_CHECK_CHUNK_ROWS
                && applied_inserts[chunk_end].table == table
            {
                chunk_end += 1;
            }
            let chunk = &applied_inserts[chunk_start..chunk_end];
            let verdict =
                judge_chunk_ownership(&transaction, &mut table_cache, &payload.project_id, chunk)?;
            for insert in &chunk[..verdict.checked] {
                if insert.table == SnapshotRestoreTable::TreeNodes
                    && insert.row.get("node_type").and_then(Value::as_str) == Some("scene")
                {
                    let scene_id = insert
                        .row
                        .get("id")
                        .and_then(Value::as_str)
                        .ok_or_else(|| anyhow::anyhow!("restored scene row has no id"))?;
                    let updated_at = insert
                        .row
                        .get("updated_at")
                        .and_then(Value::as_str)
                        .ok_or_else(|| anyhow::anyhow!("restored scene row has no updated_at"))?;
                    let version = versions.scene_scopes.get(scene_id).ok_or_else(|| {
                        anyhow::anyhow!("scene scope restore version was not prepared")
                    })?;
                    crate::narrative_extraction::recreate_scene_scope_binding_in_tx(
                        &transaction,
                        &payload.project_id,
                        scene_id,
                        updated_at,
                        *version,
                    )?;
                    scene_scope_refresh_events.push(
                        crate::narrative_extraction::refresh_scene_scope_source_token_in_tx(
                            &transaction,
                            &payload.project_id,
                            scene_id,
                            updated_at,
                        )?,
                    );
                }
            }
            match verdict.stop {
                None => {}
                Some(OwnershipStop::NotScoped) => {
                    anyhow::bail!(
                        "project snapshot insert for '{}' is not scoped to project '{}'",
                        chunk[verdict.checked].table.as_str(),
                        payload.project_id
                    );
                }
                Some(OwnershipStop::BadKey(error)) => return Err(error),
            }
            chunk_start = chunk_end;
        }

        if let Some(before) = event_ids_before {
            let after = live_id_set(
                &transaction,
                "SELECT id FROM events WHERE project_id = ?1",
                &payload.project_id,
            )?;
            let removed = removed_event_ids(&before, &after);
            append_event_existence_decisions_in_tx(
                &transaction,
                &payload.project_id,
                EventExistenceChange::Removed {
                    event_ids: &removed,
                    via: RemovedVia::SnapshotRestore,
                },
            )?;
        }
        let link_dropped = restore_links::restore(&transaction, &link_shape, &parked_links)?;
        restore_links::ensure_nothing_left_parked(&transaction, &link_shape, &parked_links)?;
        if follow_marks {
            let marked_after = bodies_with_foreshadow_marks(&transaction, &payload.project_id)?;
            let now_ms = chrono::Utc::now().timestamp_millis();
            let mut realign = crate::scene_body::ForeshadowRealign::default();
            let scene_ids: BTreeSet<_> = marked_before.keys().chain(marked_after.keys()).collect();
            for scene_id in scene_ids {
                let body = |bodies: &BTreeMap<String, String>| {
                    bodies.get(scene_id).cloned().unwrap_or_default()
                };
                let (before, after) = (body(&marked_before), body(&marked_after));
                // An unchanged body adds nothing to the restore marker, so its
                // rows must not move without being announced.
                if before != after {
                    realign.scene(
                        &transaction,
                        &payload.project_id,
                        scene_id,
                        &before,
                        &after,
                        now_ms,
                    )?;
                }
            }
            // The restore marker starts a new epoch for every object.
            realign.finish(&transaction, &payload.project_id, now_ms)?;
        }
        let mut dropped = restore_links::merge_dropped(link_dropped.clone(), &plan_dropped);
        dropped.extend(native_notices);

        let feed_after = capture_snapshot_feed_state(
            &transaction,
            &payload.project_id,
            &payload.snapshot_id,
            &scopes,
        )?;

        let mut ordered_scopes = scopes.iter().copied().collect::<Vec<_>>();
        ordered_scopes.sort_by_key(|scope| scope.as_str());
        let mut feed_events =
            build_snapshot_restore_feed_events(&payload.project_id, &feed_before, &feed_after)?;
        feed_events.extend(scene_scope_refresh_events);
        // A restore of any scope removes the project's body declarations in
        // this transaction (CB-1). A Body scope already dropped the rows with
        // their Scenes (the binding is recreated, so a new incarnation); this
        // clears what remains. The clear's events join the restore's feed
        // transaction, but a net no-op restore must stay a no-op (no project
        // restore marker, no Epoch rotation) for a declaration alone, so the
        // events are dropped then and only the columns are cleared.
        let declaration_clear_events =
            crate::narrative_extraction::scene_body_declaration::clear_scene_body_declarations_in_tx(
                &transaction,
                &payload.project_id,
                crate::narrative_extraction::scene_body_declaration::SceneBodyDeclarationClearScope::Project,
            )?;
        if !feed_events.is_empty() {
            feed_events.extend(declaration_clear_events);
        }
        if feed_events.is_empty() {
            // A restore that let a link go is not a net no-op: a link only
            // falls away when the row it named is gone, and that changes a
            // Feed object. The two cannot disagree; if they ever do, stop
            // instead of reporting "nothing changed" over lost links
            // (DR-SRX-2, the second guard).
            //
            // Only the links of the other scopes are compared with the Feed.
            // A snapshot row left out or cleared because its parent is gone
            // (`plan_dropped`) says nothing about the live database: the
            // live row may already be in that form (the parent was deleted
            // after the snapshot), so the restore can be a net no-op and
            // still report it (DR-SRX-28).
            anyhow::ensure!(
                link_dropped.is_empty(),
                "project snapshot restore dropped links ({link_dropped:?}) but changed no Feed object"
            );
            // A net no-op must not manufacture a project restore marker merely
            // to satisfy the non-empty Feed transaction contract.
            // Persist the retry receipt at the current canonical tail instead.
            let canonical_sequence = transaction.query_row(
                "SELECT COALESCE(MAX(sequence), 0)
                   FROM change_events
                  WHERE project_id = ?1",
                params![payload.project_id],
                |row| row.get::<_, i64>(0),
            )?;
            let result = ApplyProjectSnapshotRestoreResult {
                canonical_sequence,
                change_event_uid: None,
                maintenance_transaction_id: None,
                no_op: true,
                dropped,
            };
            insert_idempotent_response(
                &transaction,
                &idempotency_request,
                &payload.project_id,
                &serde_json::to_value(&result)?,
            )?;
            if scopes.contains(&RestoreScope::Codex) {
                crate::codex_fts::flush_codex_fts_before_commit(&transaction);
            }
            transaction.commit()?;
            if scopes.contains(&RestoreScope::Codex) {
                db.check_same_surfaces_after_commit(conn, &payload.project_id);
            }
            return Ok(result);
        }
        let change_event_uid = uuid::Uuid::new_v4().to_string();
        let occurred_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let timestamp = chrono::Utc::now().timestamp_millis();
        let canonical_payload = json!({
            "snapshotId": payload.snapshot_id,
            "requestId": payload.request_id,
            "scopes": ordered_scopes.iter().map(|scope| scope.as_str()).collect::<Vec<_>>(),
        });
        let append = append_snapshot_restore_in_tx(
            &transaction,
            &payload.project_id,
            &payload.session_id,
            &AppendChangeEvent {
                event_uid: change_event_uid.clone(),
                scene_id: None,
                domain: "revision".to_string(),
                op_type: "project.snapshot.restore".to_string(),
                entity_type: Some("project_snapshot".to_string()),
                entity_id: Some(payload.snapshot_id.clone()),
                payload: canonical_payload.to_string(),
                timestamp,
            },
            &AppendNarrativeChangeTransactionInput {
                project_id: payload.project_id.clone(),
                request_id: payload.request_id.clone(),
                source_domain: "project.snapshot.restore".to_string(),
                source_change_event_uid: change_event_uid.clone(),
                cause_kind: NarrativeChangeCauseKind::Forward,
                origin: NarrativeChangeOrigin::Restore,
                original_transaction_id: None,
                commit_id: None,
                journal_id: None,
                undo_journal_id: None,
                application_ids: vec![],
                occurred_at,
                events: feed_events,
            },
        )?;
        let mut restored_body_targets = Vec::new();
        for insert in &applied_inserts {
            let target = match insert.table {
                SnapshotRestoreTable::TreeNodes
                    if insert.row.get("node_type").and_then(Value::as_str) == Some("scene") =>
                {
                    Some(crate::timelapse::TimelapseBodySnapshotTarget::scene(
                        insert
                            .row
                            .get("id")
                            .and_then(Value::as_str)
                            .ok_or_else(|| anyhow::anyhow!("restored scene row has no id"))?,
                    ))
                }
                SnapshotRestoreTable::CodexEntries => {
                    Some(crate::timelapse::TimelapseBodySnapshotTarget::codex(
                        insert
                            .row
                            .get("id")
                            .and_then(Value::as_str)
                            .ok_or_else(|| anyhow::anyhow!("restored Codex row has no id"))?,
                    ))
                }
                SnapshotRestoreTable::Snippets => {
                    Some(crate::timelapse::TimelapseBodySnapshotTarget::snippet(
                        insert
                            .row
                            .get("id")
                            .and_then(Value::as_str)
                            .ok_or_else(|| anyhow::anyhow!("restored Snippet row has no id"))?,
                    ))
                }
                _ => None,
            };
            restored_body_targets.extend(target);
        }
        crate::timelapse::append_timelapse_body_snapshots_in_tx(
            &transaction,
            &payload.project_id,
            append.canonical.tail_sequence,
            timestamp,
            &restored_body_targets,
        )?;
        // Gate C2 Lane A/N (`semantic_epoch.rs`/`restore_rebuild.rs`, wired
        // in C2-T1): a Restore is always the `"project-restored"` structural
        // impact `build_snapshot_restore_feed_events` above unconditionally
        // sets whenever `feed_events` is non-empty (the only way this line
        // is reached; a net no-op already returned earlier). Mint a new
        // Semantic Epoch in the same transaction as the Change Feed append,
        // so a rebuild after Restore sees the Dependency Edge graph as
        // reset from this exact point, not from whatever the prior Epoch
        // was tracking.
        rotate_epoch_for_restore_in_tx(
            &transaction,
            &payload.project_id,
            "project-restored",
            Some(&change_event_uid),
        )?;
        let result = ApplyProjectSnapshotRestoreResult {
            canonical_sequence: append.canonical.tail_sequence,
            change_event_uid: Some(change_event_uid),
            maintenance_transaction_id: Some(append.narrative.transaction_id),
            no_op: false,
            dropped,
        };
        insert_idempotent_response(
            &transaction,
            &idempotency_request,
            &payload.project_id,
            &serde_json::to_value(&result)?,
        )?;
        if scopes.contains(&RestoreScope::Codex) {
            crate::codex_fts::flush_codex_fts_before_commit(&transaction);
        }
        transaction.commit()?;
        if scopes.contains(&RestoreScope::Codex) {
            db.check_same_surfaces_after_commit(conn, &payload.project_id);
        }
        Ok(result)
    })
}

#[cfg(test)]
mod tests {
    use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
    use serde_json::json;

    use super::*;

    fn fixture() -> Database {
        let db = crate::test_support::current_schema_memory().expect("current-schema fixture");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title) VALUES ('p1', 'One'), ('p2', 'Two')",
                [],
            )?;
            conn.execute(
                "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
                 VALUES ('t1', 'p1', 'scene', 'One', 'a'),
                        ('t2', 'p2', 'scene', 'Two', 'a')",
                [],
            )?;
            for (project_id, scene_id) in [("p1", "t1"), ("p2", "t2")] {
                crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
                    conn,
                    project_id,
                    scene_id,
                    "2026-07-30T00:00:00.000Z",
                    crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
                )?;
            }
            conn.execute(
                "INSERT INTO labels (id, project_id, name, color)
                 VALUES ('l1', 'p1', 'One', '#111111'),
                        ('l2', 'p2', 'Two', '#222222')",
                [],
            )?;
            Ok(())
        })
        .expect("seed database");
        db
    }

    fn raw(value: Value) -> RawRow {
        value.as_object().expect("raw row").clone()
    }

    /// Gives the live rows of p1 the column values of `empty_snapshot`, so a
    /// restore differs from them only by what a test changes.
    fn align_with_empty_snapshot(db: &Database) {
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET status = NULL, created_at = '2026-07-30T00:00:00.000Z'
                  WHERE project_id = 'p1'",
                [],
            )?;
            Ok(())
        })
        .expect("align live rows");
    }

    fn edit_entity_settings(db: &Database, snapshot_id: &str, edit: impl FnOnce(&mut Value)) {
        db.with_conn(|conn| {
            let payload: String = conn.query_row(
                "SELECT payload_json FROM project_snapshot_aux
                  WHERE snapshot_id = ?1 AND scope = 'entity_settings'",
                [snapshot_id],
                |row| row.get(0),
            )?;
            let mut payload: Value = serde_json::from_str(&payload)?;
            edit(&mut payload);
            conn.execute(
                "UPDATE project_snapshot_aux SET payload_json = ?1
                  WHERE snapshot_id = ?2 AND scope = 'entity_settings'",
                params![payload.to_string(), snapshot_id],
            )?;
            Ok(())
        })
        .expect("edit entity settings");
    }

    fn resolve_settings(
        db: &Database,
        snapshot_id: &str,
        scope: RestoreScope,
        rows: Vec<(SnapshotRestoreTable, Value)>,
    ) -> (Vec<RawRow>, Vec<LossNotice>) {
        let mut inserts = rows
            .into_iter()
            .map(|(table, row)| SnapshotInsertPlan {
                table,
                row: raw(row),
                mode: SnapshotInsertMode::Insert,
            })
            .collect::<Vec<_>>();
        let notices = db
            .with_conn(|conn| {
                entity_settings::resolve(
                    conn,
                    "p1",
                    snapshot_id,
                    &HashSet::from([scope]),
                    &mut inserts,
                )
            })
            .expect("resolve entity settings");
        (
            inserts.into_iter().map(|insert| insert.row).collect(),
            notices,
        )
    }

    #[test]
    fn entity_settings_capture() {
        let db = fixture();
        seed_referenced_character(&db);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET context_mode = 'hidden', aliases = '[\"Alias\"]',
                        excluded_aliases = '[]', source_uri = 'file:///one.md', source_mtime = 12
                  WHERE id = 't1'",
                [],
            )?;
            conn.execute(
                "INSERT INTO chat_sessions (id, project_id) VALUES ('settings-session', 'p1')",
                [],
            )?;
            conn.execute(
                "INSERT INTO chat_messages (id, session_id, role, content)
                 VALUES ('settings-message', 'settings-session', 'user', 'body')",
                [],
            )?;
            conn.execute(
                "UPDATE codex_entries SET source_chat_message_id = 'settings-message' WHERE id = 'c1'",
                [],
            )?;
            conn.execute(
                "INSERT INTO snippets (id, project_id, title, content, content_source, usage_count, tags_cache)
                 VALUES ('sn1', 'p1', 'Snippet', '{}', 'ai', 3, '[\"tag\"]')",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        create_project_snapshot(&db, empty_snapshot("s-entity-settings")).unwrap();
        db.with_conn(|conn| {
            let payload: String = conn.query_row(
                "SELECT payload_json FROM project_snapshot_aux
                  WHERE snapshot_id = 's-entity-settings' AND scope = 'entity_settings'",
                [],
                |row| row.get(0),
            )?;
            let (tree, codex, snippets) = entity_settings::parse(&payload).expect("valid settings");
            assert_eq!(tree[0]["context_mode"], json!("hidden"));
            assert_eq!(tree[0]["source_uri"], json!("file:///one.md"));
            assert_eq!(codex.len(), 1);
            assert_eq!(
                codex[0]["source_chat_message_id"],
                json!("settings-message")
            );
            assert_eq!(snippets.len(), 1);
            assert_eq!(snippets[0]["content_source"], json!("ai"));
            assert_eq!(snippets[0]["usage_count"], json!(3));
            Ok(())
        })
        .unwrap();
        let context = project_snapshot_restore_context(
            &db,
            "p1".into(),
            "s-entity-settings".into(),
            vec![RestoreScope::Body],
        )
        .unwrap();
        assert!(context
            .aux_rows
            .iter()
            .all(|row| row.scope != "entity_settings"));
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO chat_sessions (id, project_id) VALUES ('foreign-settings-session', 'p2')",
                [],
            )?;
            conn.execute(
                "INSERT INTO chat_messages (id, session_id, role, content)
                 VALUES ('foreign-settings-message', 'foreign-settings-session', 'user', 'body')",
                [],
            )?;
            conn.execute(
                "UPDATE codex_entries SET source_chat_message_id = 'foreign-settings-message' WHERE id = 'c1'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        create_project_snapshot(&db, empty_snapshot("s-foreign-settings")).unwrap();
        db.with_conn(|conn| {
            let payload: String = conn.query_row(
                "SELECT payload_json FROM project_snapshot_aux
                  WHERE snapshot_id = 's-foreign-settings' AND scope = 'entity_settings'",
                [],
                |row| row.get(0),
            )?;
            let (_, codex, _) = entity_settings::parse(&payload).expect("valid settings");
            assert_eq!(codex[0]["source_chat_message_id"], Value::Null);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn entity_settings_without_capture() -> anyhow::Result<()> {
        let db = fixture();
        let mut snapshot = empty_snapshot("s-no-entity-settings");
        let mut note = snapshot.tree_rows[0].clone();
        note.insert("node_id".to_owned(), json!("note1"));
        note.insert("node_type".to_owned(), json!("note"));
        note.insert("title".to_owned(), json!("Note"));
        note.insert("sort_order".to_owned(), json!("b"));
        snapshot.tree_rows.push(note);
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
                 VALUES ('note1', 'p1', 'note', 'Note', 'b')",
                [],
            )?;
            Ok(())
        })?;
        create_project_snapshot(&db, snapshot)?;
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM project_snapshot_aux
                  WHERE snapshot_id = 's-no-entity-settings' AND scope = 'entity_settings'",
                [],
            )?;
            conn.execute("DELETE FROM tree_nodes WHERE id = 'note1'", [])?;
            Ok(())
        })?;
        let scopes = vec![RestoreScope::Body];
        let preview = project_snapshot_restore_context(
            &db,
            "p1".into(),
            "s-no-entity-settings".into(),
            scopes.clone(),
        )?;
        let result = apply_project_snapshot_restore(
            &db,
            canonical_restore_payload(
                &db,
                "restore-no-entity-settings",
                "s-no-entity-settings",
                scopes,
            ),
        )?;
        assert_eq!(result.dropped, preview.loss_notices);
        assert!(result.dropped.contains(&LossNotice {
            kind: "ai_setting_unverified".to_owned(),
            count: 1,
        }));
        db.with_conn(|conn| {
            let mode: String = conn.query_row(
                "SELECT context_mode FROM tree_nodes WHERE id = 'note1'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(mode, "hidden");
            Ok(())
        })?;
        Ok(())
    }

    #[test]
    fn entity_settings_counts_match_preview_and_apply() -> anyhow::Result<()> {
        // The restored tree holds one note and no scene, so the Feed carries
        // only what differs between the live note and the restored one.
        for (current, no_op) in [("mentioned", false), ("suppress", true)] {
            let db = fixture();
            let mut snapshot = empty_snapshot("s-tightened");
            let note = &mut snapshot.tree_rows[0];
            note.insert("node_id".to_owned(), json!("note1"));
            note.insert("node_type".to_owned(), json!("note"));
            db.with_conn(|conn| {
                conn.execute("DELETE FROM tree_nodes WHERE id = 't1'", [])?;
                conn.execute(
                    "INSERT INTO tree_nodes
                        (id, project_id, node_type, title, sort_order, context_mode)
                     VALUES ('note1', 'p1', 'note', 'One', 'a', 'suppress')",
                    [],
                )?;
                Ok(())
            })?;
            create_project_snapshot(&db, snapshot)?;
            align_with_empty_snapshot(&db);
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE tree_nodes SET context_mode = ?1 WHERE id = 'note1'",
                    [current],
                )?;
                Ok(())
            })?;
            let note_row = |db: &Database| {
                db.with_conn(|conn| {
                    Ok(conn.query_row(
                        "SELECT context_mode, version FROM tree_nodes WHERE id = 'note1'",
                        [],
                        |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
                    )?)
                })
            };
            let (_, version) = note_row(&db)?;
            let scopes = vec![RestoreScope::Body];
            let preview = project_snapshot_restore_context(
                &db,
                "p1".into(),
                "s-tightened".into(),
                scopes.clone(),
            )?;
            let result = apply_project_snapshot_restore(
                &db,
                canonical_restore_payload(&db, "restore-tightened", "s-tightened", scopes),
            )?;
            assert_eq!(result.dropped, preview.loss_notices);
            assert_eq!(
                result.dropped.contains(&LossNotice {
                    kind: "ai_setting_tightened".to_owned(),
                    count: 1,
                }),
                !no_op
            );
            assert_eq!(result.no_op, no_op, "{current}");
            assert_eq!(result.change_event_uid.is_none(), no_op);
            let (mode, restored_version) = note_row(&db)?;
            assert_eq!(mode, "suppress");
            assert_eq!(restored_version == version, no_op);
        }
        Ok(())
    }

    #[test]
    fn entity_settings_codex_settings_use_current_and_captured_values() -> anyhow::Result<()> {
        let db = fixture();
        seed_referenced_character(&db);
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO chat_sessions (id, project_id) VALUES ('codex-settings-session', 'p1')",
                [],
            )?;
            conn.execute(
                "INSERT INTO chat_messages (id, session_id, role, content)
                 VALUES ('codex-settings-message', 'codex-settings-session', 'user', 'body')",
                [],
            )?;
            conn.execute(
                "UPDATE codex_entries
                    SET aliases = '[\"captured\"]', excluded_aliases = '[]',
                        readings = 'captured-readings', tags_cache = 'captured-tags',
                        context_mode = 'suppress', source_chat_message_id = 'codex-settings-message'
                  WHERE id = 'c1'",
                [],
            )?;
            conn.execute(
                "INSERT INTO codex_entry_phases (id, entry_id, context_mode_override)
                 VALUES ('phase1', 'c1', 'suppress')",
                [],
            )?;
            Ok(())
        })?;
        create_project_snapshot(&db, empty_snapshot("s-codex-settings"))?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_entries
                    SET aliases = '[\"current\"]', excluded_aliases = '[\"nope\"]',
                        readings = 'current-readings', tags_cache = 'current-tags',
                        context_mode = 'always', source_chat_message_id = NULL
                  WHERE id = 'c1'",
                [],
            )?;
            conn.execute(
                "UPDATE codex_entry_phases SET context_mode_override = 'always' WHERE id = 'phase1'",
                [],
            )?;
            Ok(())
        })?;
        let mut inserts = vec![
            SnapshotInsertPlan {
                table: SnapshotRestoreTable::CodexEntries,
                row: raw(json!({
                    "id": "c1", "context_mode": "suppress", "aliases": "snapshot-aliases",
                    "excluded_aliases": "snapshot-excluded", "readings": "snapshot-readings",
                    "tags_cache": "snapshot-tags", "source_chat_message_id": "codex-settings-message"
                })),
                mode: SnapshotInsertMode::Insert,
            },
            SnapshotInsertPlan {
                table: SnapshotRestoreTable::CodexEntryPhases,
                row: raw(json!({
                    "id": "phase1", "entry_id": "c1", "context_mode_override": "suppress"
                })),
                mode: SnapshotInsertMode::Insert,
            },
        ];
        let notices = db.with_conn(|conn| {
            entity_settings::resolve(
                conn,
                "p1",
                "s-codex-settings",
                &HashSet::from([RestoreScope::Codex]),
                &mut inserts,
            )
        })?;
        assert_eq!(inserts[0].row["aliases"], json!("snapshot-aliases"));
        assert_eq!(
            inserts[0].row["excluded_aliases"],
            json!("snapshot-excluded")
        );
        assert_eq!(inserts[0].row["readings"], json!("captured-readings"));
        assert_eq!(inserts[0].row["tags_cache"], json!("captured-tags"));
        assert_eq!(inserts[0].row["source_chat_message_id"], Value::Null);
        assert_eq!(inserts[0].row["context_mode"], json!("suppress"));
        assert_eq!(inserts[1].row["context_mode_override"], json!("suppress"));
        assert_eq!(
            notices,
            vec![LossNotice {
                kind: "ai_setting_tightened".into(),
                count: 1
            }]
        );
        Ok(())
    }

    #[test]
    fn entity_settings_follow_selected_scopes() -> anyhow::Result<()> {
        let db = fixture();
        seed_referenced_character(&db);
        create_project_snapshot(&db, empty_snapshot("s-selected-settings"))?;
        let codex_row = |db: &Database| {
            db.with_conn(|conn| {
                query_rows(conn, "SELECT * FROM codex_entries WHERE id = 'c1'", &[])
            })
        };
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = 'c1'",
                [],
            )?;
            Ok(())
        })?;
        let before = codex_row(&db)?;
        apply_project_snapshot_restore(
            &db,
            canonical_restore_payload(
                &db,
                "restore-selected-settings",
                "s-selected-settings",
                vec![RestoreScope::Body],
            ),
        )?;
        db.with_conn(|conn| {
            let mode: String = conn.query_row(
                "SELECT context_mode FROM codex_entries WHERE id = 'c1'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(mode, "hidden");
            Ok(())
        })?;
        assert_eq!(codex_row(&db)?, before);
        Ok(())
    }

    #[test]
    fn entity_settings_source_uri_conflict_prefers_current_active_scene() -> anyhow::Result<()> {
        let db = fixture();
        register_root(&db, "r");
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes
                    SET source_uri = 'external-root://r/same.md', source_mtime = '1'
                  WHERE id = 't1'",
                [],
            )?;
            conn.execute(
                "INSERT INTO tree_nodes
                    (id, project_id, node_type, title, sort_order, source_uri, source_mtime)
                 VALUES ('t3', 'p1', 'scene', 'Two', 'b', 'external-root://r/same.md', '1')",
                [],
            )?;
            Ok(())
        })?;
        let mut snapshot = empty_snapshot("s-source-uri");
        let mut second = snapshot.tree_rows[0].clone();
        second.insert("node_id".to_owned(), json!("t3"));
        second.insert("title".to_owned(), json!("Two"));
        second.insert("sort_order".to_owned(), json!("b"));
        snapshot.tree_rows.push(second);
        create_project_snapshot(&db, snapshot)?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET archived_at = '2026-12-24T00:00:00Z' WHERE id = 't1'",
                [],
            )?;
            Ok(())
        })?;
        apply_project_snapshot_restore(
            &db,
            canonical_restore_payload(
                &db,
                "restore-source-uri",
                "s-source-uri",
                vec![RestoreScope::Body],
            ),
        )?;
        db.with_conn(|conn| {
            let rows = query_rows(
                conn,
                "SELECT id, source_uri, source_mtime, content FROM tree_nodes
                  WHERE project_id = 'p1' ORDER BY id",
                &[],
            )?;
            assert_eq!(rows[0]["id"], json!("t1"));
            assert_eq!(rows[0]["source_uri"], Value::Null);
            assert_eq!(rows[0]["source_mtime"], Value::Null);
            assert_eq!(rows[0]["content"], json!("{}"));
            assert_eq!(rows[1]["id"], json!("t3"));
            assert_eq!(rows[1]["source_uri"], json!("external-root://r/same.md"));
            Ok(())
        })?;
        let version: i64 = db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT version FROM tree_nodes WHERE id = 't1'",
                [],
                |row| row.get(0),
            )?)
        })?;
        let body = r#"{"type":"doc","content":[{"type":"paragraph"}]}"#;
        let payload = serde_json::from_value(json!({
            "sceneId": "t1", "projectId": "p1", "requestId": "save-detached",
            "sessionId": "test-session", "eventUid": "save-detached-event",
            "origin": "human", "includeSidecars": true, "baseVersion": version,
            "updatedAt": "2026-12-25T00:00:00.000Z", "contentJson": body,
            "charCount": 0, "unplacedBeatsDoc": "[]", "authorshipSpans": [],
            "foreshadowSetups": [], "foreshadowPayoffs": [], "foreshadowBaseVersions": {},
            "annotationAnchors": [], "beatMentions": [], "beatPovOverrides": [],
            "docContentSize": 2
        }))?;
        crate::scene_body::save_scene_body_bundle(&db, payload)?;
        db.with_conn(|conn| {
            let content: String = conn.query_row(
                "SELECT content FROM tree_nodes WHERE id = 't1'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(content, body);
            Ok(())
        })?;
        Ok(())
    }

    #[test]
    fn entity_settings_absent_rows_take_captured_values() -> anyhow::Result<()> {
        for mode in ["always", "mentioned", "suppress", "hidden"] {
            let db = fixture();
            seed_referenced_character(&db);
            register_root(&db, "r");
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE tree_nodes SET context_mode = ?1,
                            source_uri = 'external-root://r/captured.md'
                      WHERE id = 't1'",
                    [mode],
                )?;
                Ok(())
            })?;
            create_project_snapshot(&db, empty_snapshot("s-absent"))?;
            db.with_conn(|conn| {
                conn.execute("DELETE FROM tree_nodes WHERE id = 't1'", [])?;
                conn.execute("DELETE FROM codex_entries WHERE id = 'c1'", [])?;
                Ok(())
            })?;
            let (rows, notices) = resolve_settings(
                &db,
                "s-absent",
                RestoreScope::Body,
                vec![(
                    SnapshotRestoreTable::TreeNodes,
                    json!({"id": "t1", "node_type": "scene"}),
                )],
            );
            assert_eq!(rows[0]["context_mode"], json!(mode));
            assert_eq!(rows[0]["source_uri"], Value::Null);
            assert_eq!(notices, vec![detached_notice(1)], "{mode}");
            let (rows, notices) = resolve_settings(
                &db,
                "s-absent",
                RestoreScope::Codex,
                vec![(
                    SnapshotRestoreTable::CodexEntries,
                    json!({"id": "c1", "context_mode": mode}),
                )],
            );
            assert_eq!(rows[0]["context_mode"], json!(mode));
            assert!(notices.is_empty(), "{mode}");
        }
        Ok(())
    }

    #[test]
    fn entity_settings_live_source_uri_is_kept() -> anyhow::Result<()> {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes
                    SET source_uri = 'external-root://r/captured.md', source_mtime = '1'
                  WHERE id = 't1'",
                [],
            )?;
            Ok(())
        })?;
        create_project_snapshot(&db, empty_snapshot("s-live-uri"))?;
        register_root(&db, "r");
        for (uri, mtime) in [
            (Some("external-root://r/current.md"), Some("2")),
            (None, None),
        ] {
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE tree_nodes SET source_uri = ?1, source_mtime = ?2 WHERE id = 't1'",
                    params![uri, mtime],
                )?;
                Ok(())
            })?;
            let (rows, _) = resolve_settings(
                &db,
                "s-live-uri",
                RestoreScope::Body,
                vec![(
                    SnapshotRestoreTable::TreeNodes,
                    json!({"id": "t1", "node_type": "scene", "content": "{}"}),
                )],
            );
            assert_eq!(rows[0]["source_uri"], json!(uri));
            assert_eq!(rows[0]["source_mtime"], json!(mtime));
        }
        Ok(())
    }

    #[test]
    fn entity_settings_phase_counts() -> anyhow::Result<()> {
        let db = fixture();
        seed_referenced_character(&db);
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entry_phases (id, entry_id) VALUES ('phase1', 'c1')",
                [],
            )?;
            Ok(())
        })?;
        create_project_snapshot(&db, empty_snapshot("s-phase-counts"))?;
        for (current, captured, merged, counted) in [
            (None, Some("suppress"), Some("suppress"), 0),
            (None, Some("hidden"), Some("hidden"), 1),
            (Some("always"), Some("suppress"), Some("suppress"), 1),
            (Some("suppress"), Some("always"), Some("suppress"), 0),
            (Some("suppress"), None, Some("suppress"), 0),
        ] {
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE codex_entry_phases SET context_mode_override = ?1 WHERE id = 'phase1'",
                    params![current],
                )?;
                Ok(())
            })?;
            let (rows, notices) = resolve_settings(
                &db,
                "s-phase-counts",
                RestoreScope::Codex,
                vec![(
                    SnapshotRestoreTable::CodexEntryPhases,
                    json!({"id": "phase1", "entry_id": "c1", "context_mode_override": captured}),
                )],
            );
            assert_eq!(rows[0]["context_mode_override"], json!(merged));
            assert_eq!(notices.len(), counted, "{current:?} {captured:?}");
        }
        Ok(())
    }

    #[test]
    fn entity_settings_message_link_for_absent_entry() -> anyhow::Result<()> {
        let db = fixture();
        seed_referenced_character(&db);
        db.with_conn(|conn| {
            for (session, message, project) in [("s1", "m1", "p1"), ("s2", "m2", "p2")] {
                conn.execute(
                    "INSERT INTO chat_sessions (id, project_id) VALUES (?1, ?2)",
                    [session, project],
                )?;
                conn.execute(
                    "INSERT INTO chat_messages (id, session_id, role, content)
                     VALUES (?1, ?2, 'user', 'body')",
                    [message, session],
                )?;
            }
            conn.execute(
                "UPDATE codex_entries SET source_chat_message_id = 'm1' WHERE id = 'c1'",
                [],
            )?;
            Ok(())
        })?;
        create_project_snapshot(&db, empty_snapshot("s-message"))?;
        db.with_conn(|conn| {
            conn.execute("DELETE FROM codex_entries WHERE id = 'c1'", [])?;
            Ok(())
        })?;
        for (captured, expected) in [("m1", Some("m1")), ("m2", None), ("missing", None)] {
            edit_entity_settings(&db, "s-message", |payload| {
                payload["codexEntries"][0]["source_chat_message_id"] = json!(captured);
            });
            let (rows, _) = resolve_settings(
                &db,
                "s-message",
                RestoreScope::Codex,
                vec![(
                    SnapshotRestoreTable::CodexEntries,
                    json!({"id": "c1", "context_mode": "mentioned", "source_chat_message_id": null}),
                )],
            );
            assert_eq!(
                rows[0]["source_chat_message_id"],
                json!(expected),
                "{captured}"
            );
        }
        Ok(())
    }

    #[test]
    fn entity_settings_apply_with_values_outside_columns() -> anyhow::Result<()> {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO snippets (id, project_id, title, content_source, usage_count)
                 VALUES ('sn1', 'p1', 'Snippet', 'ai', 3)",
                [],
            )?;
            Ok(())
        })?;
        let mut snapshot = empty_snapshot("s-outside-columns");
        snapshot.snippet_rows = vec![raw(json!({
            "snapshot_id": "s-outside-columns", "snippet_id": "sn1", "title": "Snippet",
            "scene_id": null, "source_chat_message_id": null, "body_version_id": null,
            "created_at": "2026-07-30T00:00:00.000Z", "updated_at": "2026-07-30T00:00:00.000Z"
        }))];
        create_project_snapshot(&db, snapshot)?;
        edit_entity_settings(&db, "s-outside-columns", |payload| {
            payload["treeNodes"][0]["aliases"] = Value::Null;
            payload["treeNodes"][0]["excluded_aliases"] = Value::Null;
            payload["snippets"][0]["usage_count"] = Value::Null;
            payload["snippets"][0]["content_source"] = json!("robot");
        });
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET aliases = '[\"live\"]' WHERE id = 't1'",
                [],
            )?;
            conn.execute("DELETE FROM snippets WHERE id = 'sn1'", [])?;
            Ok(())
        })?;
        apply_project_snapshot_restore(
            &db,
            canonical_restore_payload(
                &db,
                "restore-outside-columns",
                "s-outside-columns",
                vec![RestoreScope::Body, RestoreScope::Snippet],
            ),
        )?;
        db.with_conn(|conn| {
            let node: (String, String) = conn.query_row(
                "SELECT aliases, excluded_aliases FROM tree_nodes WHERE id = 't1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(node, ("[\"live\"]".to_owned(), "[]".to_owned()));
            let snippet: (Option<String>, i64) = conn.query_row(
                "SELECT content_source, usage_count FROM snippets WHERE id = 'sn1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(snippet, (None, 0));
            Ok(())
        })?;
        Ok(())
    }

    const LINKED_BODY: &str = r#"{"type":"doc","content":[{"type":"paragraph"}]}"#;

    fn register_root(db: &Database, root_id: &str) {
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO project_settings (project_id, key, value)
                 VALUES ('p1', 'external.roots', ?1)",
                [json!([{"id": root_id, "path": "/mnt", "label": "M"}]).to_string()],
            )?;
            Ok(())
        })
        .expect("register external root");
    }

    fn detached_notice(count: i64) -> LossNotice {
        LossNotice {
            kind: "external_scene_detached".to_owned(),
            count,
        }
    }

    fn set_link(db: &Database, node_id: &str, uri: Option<&str>, archived_at: Option<&str>) {
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET source_uri = ?1, source_mtime = ?2, archived_at = ?3
                  WHERE id = ?4",
                params![uri, uri.map(|_| "1"), archived_at, node_id],
            )?;
            Ok(())
        })
        .expect("set link");
    }

    #[test]
    fn entity_settings_link_resolution_table() -> anyhow::Result<()> {
        const AT: &str = "2026-12-24T00:00:00Z";
        const OLD: &str = "external-root://r/old.md";
        const NOW: &str = "external-root://r/now.md";
        const BODY: &str = r#"{"type":"doc"}"#;
        // (live row: archived, body), captured archived, node type, kept link, counted
        type Live = Option<(Option<&'static str>, &'static str)>;
        type Case<'a> = (Live, Option<&'a str>, &'a str, Option<&'a str>, i64);
        const SPACED: &str = r#"{ "type": "doc" }"#;
        let cases: [Case; 15] = [
            (Some((None, BODY)), None, "scene", Some(NOW), 0),
            (Some((None, LINKED_BODY)), None, "scene", None, 1),
            (Some((Some(AT), BODY)), None, "scene", None, 1),
            (Some((Some(AT), BODY)), Some(AT), "scene", Some(NOW), 0),
            (Some((None, LINKED_BODY)), Some(AT), "scene", None, 1),
            (Some((None, BODY)), Some(AT), "scene", Some(NOW), 0),
            (
                Some((Some(AT), LINKED_BODY)),
                Some(AT),
                "scene",
                Some(NOW),
                0,
            ),
            (Some((None, SPACED)), None, "scene", Some(NOW), 0),
            (None, None, "scene", None, 1),
            (None, Some(AT), "scene", Some(OLD), 0),
            (Some((None, LINKED_BODY)), None, "folder", Some(NOW), 0),
            (Some((Some(AT), BODY)), None, "folder", None, 0),
            (Some((Some(AT), BODY)), Some(AT), "folder", Some(NOW), 0),
            (None, None, "folder", None, 0),
            (Some((None, BODY)), Some(AT), "folder", Some(NOW), 0),
        ];
        for (index, (live, captured_archived, node_type, kept, counted)) in
            cases.into_iter().enumerate()
        {
            let db = fixture();
            register_root(&db, "r");
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE tree_nodes SET node_type = ?1 WHERE id = 't1'",
                    [node_type],
                )?;
                Ok(())
            })?;
            set_link(&db, "t1", Some(OLD), captured_archived);
            let mut snapshot = empty_snapshot("s-link");
            snapshot.tree_rows[0].insert("node_type".to_owned(), json!(node_type));
            create_project_snapshot(&db, snapshot)?;
            match live {
                Some((archived_at, body)) => {
                    set_link(&db, "t1", Some(NOW), archived_at);
                    db.with_conn(|conn| {
                        conn.execute("UPDATE tree_nodes SET content = ?1 WHERE id = 't1'", [body])?;
                        Ok(())
                    })?;
                }
                None => db.with_conn(|conn| {
                    conn.execute("DELETE FROM tree_nodes WHERE id = 't1'", [])?;
                    Ok(())
                })?,
            }
            let mut inserts = vec![SnapshotInsertPlan {
                table: SnapshotRestoreTable::TreeNodes,
                row: raw(json!({"id": "t1", "node_type": node_type, "content": BODY})),
                mode: SnapshotInsertMode::Insert,
            }];
            let notices = db.with_conn(|conn| {
                entity_settings::resolve(
                    conn,
                    "p1",
                    "s-link",
                    &HashSet::from([RestoreScope::Body]),
                    &mut inserts,
                )
            })?;
            assert_eq!(inserts[0].row["source_uri"], json!(kept), "case {index}");
            // Only an active Scene whose body changes drops the captured mark.
            let drops_mark =
                node_type == "scene" && matches!(live, Some((None, body)) if body == LINKED_BODY);
            assert_eq!(
                inserts[0].row["archived_at"],
                json!(captured_archived.filter(|_| !drops_mark)),
                "case {index}"
            );
            assert_eq!(
                inserts[0].row["source_mtime"].is_null(),
                kept.is_none(),
                "case {index}"
            );
            let expected = (counted > 0).then(|| detached_notice(counted));
            assert_eq!(
                notices,
                expected.into_iter().collect::<Vec<_>>(),
                "case {index}"
            );
        }
        Ok(())
    }

    #[test]
    fn entity_settings_link_requires_registered_root() -> anyhow::Result<()> {
        for (uri, kept) in [
            ("external-root://r/a.md", true),
            ("external-root://other/a.md", false),
            ("external-root://r", false),
            ("file:///a.md", false),
        ] {
            let db = fixture();
            register_root(&db, "r");
            set_link(&db, "t1", Some(uri), None);
            create_project_snapshot(&db, empty_snapshot("s-root"))?;
            let (rows, _) = resolve_settings(
                &db,
                "s-root",
                RestoreScope::Body,
                vec![(
                    SnapshotRestoreTable::TreeNodes,
                    json!({"id": "t1", "node_type": "scene", "content": "{}"}),
                )],
            );
            assert_eq!(rows[0]["source_uri"], json!(kept.then_some(uri)), "{uri}");
            assert_eq!(rows[0]["source_mtime"].is_null(), !kept, "{uri}");
        }
        Ok(())
    }

    /// The confirmation and the result carry the same count of detached Scenes,
    /// a Folder alone carries none, and a detached row keeps its place.
    #[test]
    fn entity_settings_link_counts_match_preview_and_apply() -> anyhow::Result<()> {
        for (live_body, counted) in [(LINKED_BODY, 1), ("{}", 0)] {
            let db = fixture();
            register_root(&db, "r");
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
                     VALUES ('f1', 'p1', 'folder', 'Folder', 'b')",
                    [],
                )?;
                conn.execute(
                    "UPDATE tree_nodes SET parent_id = 'f1', sort_order = 'c' WHERE id = 't1'",
                    [],
                )?;
                Ok(())
            })?;
            set_link(&db, "f1", Some("external-root://r/dir"), None);
            set_link(&db, "t1", Some("external-root://r/dir/a.md"), None);
            let mut snapshot = empty_snapshot("s-count");
            let mut folder = snapshot.tree_rows[0].clone();
            folder.insert("node_id".to_owned(), json!("f1"));
            folder.insert("node_type".to_owned(), json!("folder"));
            folder.insert("sort_order".to_owned(), json!("b"));
            snapshot.tree_rows[0].insert("parent_id".to_owned(), json!("f1"));
            snapshot.tree_rows[0].insert("sort_order".to_owned(), json!("c"));
            snapshot.tree_rows.insert(0, folder);
            create_project_snapshot(&db, snapshot)?;
            set_link(
                &db,
                "f1",
                Some("external-root://r/dir"),
                Some("2026-12-24T00:00:00Z"),
            );
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE tree_nodes SET content = ?1 WHERE id = 't1'",
                    [live_body],
                )?;
                Ok(())
            })?;
            let scopes = vec![RestoreScope::Body];
            let preview = project_snapshot_restore_context(
                &db,
                "p1".into(),
                "s-count".into(),
                scopes.clone(),
            )?;
            let result = apply_project_snapshot_restore(
                &db,
                canonical_restore_payload(&db, "restore-count", "s-count", scopes),
            )?;
            assert_eq!(result.dropped, preview.loss_notices);
            let detached = result
                .dropped
                .iter()
                .filter(|notice| notice.kind == "external_scene_detached")
                .cloned()
                .collect::<Vec<_>>();
            let expected = (counted > 0).then(|| detached_notice(counted));
            assert_eq!(detached, expected.into_iter().collect::<Vec<_>>());
            db.with_conn(|conn| {
                let rows = query_rows(
                    conn,
                    "SELECT id, parent_id, sort_order, source_uri, archived_at
                       FROM tree_nodes WHERE project_id = 'p1' ORDER BY id",
                    &[],
                )?;
                assert_eq!(rows[0]["source_uri"], Value::Null);
                assert_eq!(rows[0]["archived_at"], Value::Null);
                assert_eq!(rows[1]["parent_id"], json!("f1"));
                assert_eq!(rows[1]["sort_order"], json!("c"));
                assert_eq!(rows[1]["source_uri"].is_null(), counted > 0);
                Ok(())
            })?;
        }
        Ok(())
    }

    /// A was linked to a.md and B to b.md when captured; then A was archived
    /// and B's file was renamed to a.md.
    #[test]
    fn entity_settings_link_follows_renamed_file() -> anyhow::Result<()> {
        let db = fixture();
        register_root(&db, "r");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
                 VALUES ('t3', 'p1', 'scene', 'Two', 'b')",
                [],
            )?;
            Ok(())
        })?;
        set_link(&db, "t1", Some("external-root://r/a.md"), None);
        set_link(&db, "t3", Some("external-root://r/b.md"), None);
        let mut snapshot = empty_snapshot("s-renamed");
        let mut second = snapshot.tree_rows[0].clone();
        second.insert("node_id".to_owned(), json!("t3"));
        second.insert("sort_order".to_owned(), json!("b"));
        snapshot.tree_rows.push(second);
        create_project_snapshot(&db, snapshot)?;
        set_link(
            &db,
            "t1",
            Some("external-root://r/a.md"),
            Some("2026-12-24T00:00:00Z"),
        );
        set_link(&db, "t3", Some("external-root://r/a.md"), None);
        apply_project_snapshot_restore(
            &db,
            canonical_restore_payload(
                &db,
                "restore-renamed",
                "s-renamed",
                vec![RestoreScope::Body],
            ),
        )?;
        db.with_conn(|conn| {
            let rows = query_rows(
                conn,
                "SELECT id, source_uri FROM tree_nodes WHERE project_id = 'p1' ORDER BY id",
                &[],
            )?;
            assert_eq!(rows[0]["source_uri"], Value::Null);
            assert_eq!(rows[1]["source_uri"], json!("external-root://r/a.md"));
            Ok(())
        })?;
        Ok(())
    }

    /// The captured row is archived, the live row is active and its body differs:
    /// the Scene loses the link and is restored as a plain active Scene. The
    /// root being registered does not matter.
    #[test]
    fn entity_settings_link_detached_active_scene_stays_listed() -> anyhow::Result<()> {
        for uri in ["external-root://r/a.md", "external-root://other/a.md"] {
            let db = fixture();
            register_root(&db, "r");
            set_link(&db, "t1", Some(uri), Some("2026-12-24T00:00:00Z"));
            create_project_snapshot(&db, empty_snapshot("s-listed"))?;
            set_link(&db, "t1", Some(uri), None);
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE tree_nodes SET content = ?1 WHERE id = 't1'",
                    [LINKED_BODY],
                )?;
                Ok(())
            })?;
            apply_project_snapshot_restore(
                &db,
                canonical_restore_payload(
                    &db,
                    "restore-listed",
                    "s-listed",
                    vec![RestoreScope::Body],
                ),
            )?;
            db.with_conn(|conn| {
                let rows = query_rows(
                    conn,
                    "SELECT content, source_uri, source_mtime, archived_at
                       FROM tree_nodes WHERE id = 't1'",
                    &[],
                )?;
                assert_eq!(rows[0]["content"], json!("{}"), "{uri}");
                assert_eq!(rows[0]["source_uri"], Value::Null, "{uri}");
                assert_eq!(rows[0]["source_mtime"], Value::Null, "{uri}");
                assert_eq!(rows[0]["archived_at"], Value::Null, "{uri}");
                Ok(())
            })?;
        }
        Ok(())
    }

    /// Archived Scenes and folders without a link remain archived after restore.
    #[test]
    fn entity_settings_link_archived_unlinked_rows_keep_archive_state() -> anyhow::Result<()> {
        const AT: &str = "2026-12-24T00:00:00Z";
        for node_type in ["scene", "folder"] {
            let db = fixture();
            register_root(&db, "r");
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE tree_nodes SET node_type = ?1 WHERE id = 't1'",
                    [node_type],
                )?;
                Ok(())
            })?;
            set_link(&db, "t1", None, Some(AT));
            let mut snapshot = empty_snapshot("s-archived-unlinked");
            snapshot.tree_rows[0].insert("node_type".to_owned(), json!(node_type));
            create_project_snapshot(&db, snapshot)?;
            set_link(&db, "t1", None, Some(AT));
            apply_project_snapshot_restore(
                &db,
                canonical_restore_payload(
                    &db,
                    "restore-archived-unlinked",
                    "s-archived-unlinked",
                    vec![RestoreScope::Body],
                ),
            )?;
            db.with_conn(|conn| {
                let rows = query_rows(
                    conn,
                    "SELECT source_uri, source_mtime, archived_at
                       FROM tree_nodes WHERE id = 't1'",
                    &[],
                )?;
                assert_eq!(rows[0]["source_uri"], Value::Null, "{node_type}");
                assert_eq!(rows[0]["source_mtime"], Value::Null, "{node_type}");
                assert_eq!(rows[0]["archived_at"], json!(AT), "{node_type}");
                Ok(())
            })?;
        }
        Ok(())
    }

    /// A Scene shown now with no link keeps its listing: the restore does not
    /// set the archive mark on it.
    #[test]
    fn entity_settings_link_unlinked_shown_scene_stays_listed() -> anyhow::Result<()> {
        const AT: &str = "2026-12-24T00:00:00Z";
        let db = fixture();
        register_root(&db, "r");
        set_link(&db, "t1", None, Some(AT));
        create_project_snapshot(&db, empty_snapshot("s-unlinked"))?;
        set_link(&db, "t1", None, None);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET content = ?1 WHERE id = 't1'",
                [LINKED_BODY],
            )?;
            Ok(())
        })?;
        apply_project_snapshot_restore(
            &db,
            canonical_restore_payload(
                &db,
                "restore-unlinked",
                "s-unlinked",
                vec![RestoreScope::Body],
            ),
        )?;
        db.with_conn(|conn| {
            let rows = query_rows(
                conn,
                "SELECT source_uri, archived_at FROM tree_nodes WHERE id = 't1'",
                &[],
            )?;
            assert_eq!(rows[0]["source_uri"], Value::Null);
            assert_eq!(rows[0]["archived_at"], Value::Null);
            Ok(())
        })?;
        Ok(())
    }

    /// A Scene or folder shown now under a root that is not registered, with the
    /// same body: the link goes, and the captured mark goes with it.
    #[test]
    fn entity_settings_link_unregistered_shown_row_stays_listed() -> anyhow::Result<()> {
        const AT: &str = "2026-12-24T00:00:00Z";
        const URI: &str = "external-root://other/a.md";
        for node_type in ["scene", "folder"] {
            let db = fixture();
            register_root(&db, "r");
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE tree_nodes SET node_type = ?1 WHERE id = 't1'",
                    [node_type],
                )?;
                Ok(())
            })?;
            set_link(&db, "t1", Some(URI), Some(AT));
            let mut snapshot = empty_snapshot("s-unregistered");
            snapshot.tree_rows[0].insert("node_type".to_owned(), json!(node_type));
            create_project_snapshot(&db, snapshot)?;
            set_link(&db, "t1", Some(URI), None);
            apply_project_snapshot_restore(
                &db,
                canonical_restore_payload(
                    &db,
                    "restore-unregistered",
                    "s-unregistered",
                    vec![RestoreScope::Body],
                ),
            )?;
            db.with_conn(|conn| {
                let rows = query_rows(
                    conn,
                    "SELECT source_uri, archived_at FROM tree_nodes WHERE id = 't1'",
                    &[],
                )?;
                assert_eq!(rows[0]["source_uri"], Value::Null, "{node_type}");
                assert_eq!(rows[0]["archived_at"], Value::Null, "{node_type}");
                Ok(())
            })?;
        }
        Ok(())
    }

    /// The rows that a later rescan of the folder starts from: a Scene that keeps
    /// its link is active, under the registered root, with the restored body, and
    /// a Scene restored without its link is active with no link to scan.
    #[test]
    fn entity_settings_link_restored_rows_are_active() -> anyhow::Result<()> {
        const KEPT: &str = "external-root://r/a.md";
        let db = fixture();
        register_root(&db, "r");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
                 VALUES ('t3', 'p1', 'scene', 'Two', 'b')",
                [],
            )?;
            Ok(())
        })?;
        set_link(&db, "t1", Some(KEPT), None);
        set_link(&db, "t3", Some("external-root://r/b.md"), None);
        let mut snapshot = empty_snapshot("s-active");
        let mut second = snapshot.tree_rows[0].clone();
        second.insert("node_id".to_owned(), json!("t3"));
        second.insert("sort_order".to_owned(), json!("b"));
        snapshot.tree_rows.push(second);
        create_project_snapshot(&db, snapshot)?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET content = ?1 WHERE id = 't3'",
                [LINKED_BODY],
            )?;
            Ok(())
        })?;
        apply_project_snapshot_restore(
            &db,
            canonical_restore_payload(&db, "restore-active", "s-active", vec![RestoreScope::Body]),
        )?;
        db.with_conn(|conn| {
            let rows = query_rows(
                conn,
                "SELECT id, content, source_uri, source_mtime, archived_at
                   FROM tree_nodes WHERE project_id = 'p1' ORDER BY id",
                &[],
            )?;
            for row in &rows {
                assert_eq!(row["content"], json!("{}"), "{}", row["id"]);
                assert_eq!(row["archived_at"], Value::Null, "{}", row["id"]);
            }
            assert_eq!(rows[0]["source_uri"], json!(KEPT));
            assert_eq!(rows[0]["source_mtime"], json!("1"));
            assert_eq!(rows[1]["source_uri"], Value::Null);
            assert_eq!(rows[1]["source_mtime"], Value::Null);
            Ok(())
        })?;
        Ok(())
    }

    /// Two live rows already share one file: the one that held it when captured
    /// keeps it, and the smaller id when that does not single one out.
    #[test]
    fn entity_settings_link_shared_by_live_rows() -> anyhow::Result<()> {
        const URI: &str = "external-root://r/a.md";
        for (first_captured, winner) in [("external-root://r/b.md", "t3"), (URI, "t1")] {
            let db = fixture();
            register_root(&db, "r");
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
                     VALUES ('t3', 'p1', 'scene', 'Two', 'b')",
                    [],
                )?;
                Ok(())
            })?;
            set_link(&db, "t1", Some(first_captured), None);
            set_link(&db, "t3", Some(URI), None);
            let mut snapshot = empty_snapshot("s-shared");
            let mut second = snapshot.tree_rows[0].clone();
            second.insert("node_id".to_owned(), json!("t3"));
            second.insert("sort_order".to_owned(), json!("b"));
            snapshot.tree_rows.push(second);
            create_project_snapshot(&db, snapshot)?;
            set_link(&db, "t1", Some(URI), None);
            let row = |id: &str| {
                (
                    SnapshotRestoreTable::TreeNodes,
                    json!({"id": id, "node_type": "scene", "content": "{}"}),
                )
            };
            let (rows, _) = resolve_settings(
                &db,
                "s-shared",
                RestoreScope::Body,
                vec![row("t3"), row("t1")],
            );
            let linked = rows
                .iter()
                .filter(|row| row["source_uri"] == json!(URI))
                .map(|row| row["id"].as_str().unwrap_or_default())
                .collect::<Vec<_>>();
            assert_eq!(linked, vec![winner], "{first_captured}");
        }
        Ok(())
    }

    /// Neither a captured value nor a missing one lowers the strength of the
    /// live setting, and an unreadable captured value reads as hidden.
    #[test]
    fn entity_settings_visibility_floor() -> anyhow::Result<()> {
        let db = fixture();
        seed_referenced_character(&db);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET node_type = 'note', context_mode = 'suppress'
                  WHERE id = 't1'",
                [],
            )?;
            conn.execute(
                "UPDATE codex_entries SET context_mode = 'suppress' WHERE id = 'c1'",
                [],
            )?;
            Ok(())
        })?;
        let mut snapshot = empty_snapshot("s-floor");
        snapshot.tree_rows[0].insert("node_type".to_owned(), json!("note"));
        create_project_snapshot(&db, snapshot)?;
        let note = |db: &Database| {
            resolve_settings(
                db,
                "s-floor",
                RestoreScope::Body,
                vec![(
                    SnapshotRestoreTable::TreeNodes,
                    json!({"id": "t1", "node_type": "note", "content": "{}"}),
                )],
            )
            .0[0]["context_mode"]
                .clone()
        };
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET context_mode = 'hidden' WHERE id = 't1'",
                [],
            )?;
            conn.execute(
                "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = 'c1'",
                [],
            )?;
            Ok(())
        })?;
        assert_eq!(note(&db), json!("hidden"), "live note is stronger");
        for captured in ["always", "mentioned", "suppress"] {
            let (rows, _) = resolve_settings(
                &db,
                "s-floor",
                RestoreScope::Codex,
                vec![(
                    SnapshotRestoreTable::CodexEntries,
                    json!({"id": "c1", "context_mode": captured}),
                )],
            );
            assert_eq!(rows[0]["context_mode"], json!("hidden"), "{captured}");
        }
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET context_mode = 'always' WHERE id = 't1'",
                [],
            )?;
            Ok(())
        })?;
        for captured in [Some(json!("future")), None] {
            edit_entity_settings(&db, "s-floor", |payload| {
                let row = payload["treeNodes"][0]
                    .as_object_mut()
                    .expect("tree record");
                match &captured {
                    Some(value) => row.insert("context_mode".to_owned(), value.clone()),
                    None => row.remove("context_mode"),
                };
            });
            assert_eq!(note(&db), json!("hidden"), "{captured:?}");
        }
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET context_mode = 'hidden' WHERE id = 't1'",
                [],
            )?;
            conn.execute(
                "DELETE FROM project_snapshot_aux
                  WHERE snapshot_id = 's-floor' AND scope = 'entity_settings'",
                [],
            )?;
            Ok(())
        })?;
        assert_eq!(note(&db), json!("hidden"), "snapshot without a record");
        let (rows, notices) = resolve_settings(
            &db,
            "s-floor",
            RestoreScope::Codex,
            vec![(
                SnapshotRestoreTable::CodexEntryPhases,
                json!({"id": "gone", "entry_id": "c1", "context_mode_override": "future"}),
            )],
        );
        assert_eq!(rows[0]["context_mode_override"], json!("hidden"));
        assert!(notices.is_empty());
        Ok(())
    }

    #[test]
    fn entity_settings_tags_follow_tag_rows() -> anyhow::Result<()> {
        let db = fixture();
        seed_referenced_character(&db);
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_tags (id, project_id, name, color)
                 VALUES ('live-tag', 'p1', 'Live', '#111111')",
                [],
            )?;
            conn.execute(
                "INSERT INTO snippets (id, project_id, title) VALUES ('sn1', 'p1', 'Snippet')",
                [],
            )?;
            Ok(())
        })?;
        create_project_snapshot(&db, empty_snapshot("s-tags"))?;
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM project_snapshot_aux
                  WHERE snapshot_id = 's-tags' AND scope = 'entity_settings'",
                [],
            )?;
            conn.execute(
                "UPDATE codex_entries SET tags_cache = '[{\"name\":\"Now\",\"color\":null}]'
                  WHERE id = 'c1'",
                [],
            )?;
            Ok(())
        })?;
        let entry = || {
            (
                SnapshotRestoreTable::CodexEntries,
                json!({"id": "c1", "context_mode": "mentioned"}),
            )
        };
        let names = |row: &RawRow| -> Vec<String> {
            serde_json::from_str::<Vec<Value>>(row["tags_cache"].as_str().unwrap_or("[]"))
                .expect("tags cache")
                .iter()
                .filter_map(|tag| tag["name"].as_str().map(str::to_owned))
                .collect()
        };
        let (rows, _) = resolve_settings(
            &db,
            "s-tags",
            RestoreScope::Codex,
            vec![
                (
                    SnapshotRestoreTable::CodexTags,
                    json!({"id": "b", "name": "Beta", "color": null}),
                ),
                (
                    SnapshotRestoreTable::CodexTags,
                    json!({"id": "a", "name": "Alpha", "color": "#222222"}),
                ),
                entry(),
                (
                    SnapshotRestoreTable::CodexEntryTags,
                    json!({"entry_id": "c1", "tag_id": "b"}),
                ),
                (
                    SnapshotRestoreTable::CodexEntryTags,
                    json!({"entry_id": "c1", "tag_id": "a"}),
                ),
            ],
        );
        assert_eq!(names(&rows[2]), ["Alpha", "Beta"]);
        let (rows, _) = resolve_settings(&db, "s-tags", RestoreScope::Codex, vec![entry()]);
        assert_eq!(rows[0]["tags_cache"], json!("[]"));
        // Without the Codex scope the tag rows themselves are the live ones.
        let (rows, _) = resolve_settings(
            &db,
            "s-tags",
            RestoreScope::Snippet,
            vec![
                (SnapshotRestoreTable::Snippets, json!({"id": "sn1"})),
                (
                    SnapshotRestoreTable::SnippetEntryTags,
                    json!({"snippet_id": "sn1", "tag_id": "live-tag"}),
                ),
            ],
        );
        assert_eq!(names(&rows[0]), ["Live"]);
        Ok(())
    }

    #[test]
    fn entity_settings_node_type_mismatch_is_rejected() -> anyhow::Result<()> {
        let db = fixture();
        create_project_snapshot(&db, empty_snapshot("s-node-type")).unwrap();
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET node_type = 'folder' WHERE id = 't1'",
                [],
            )?;
            Ok(())
        })?;
        let error = apply_project_snapshot_restore(
            &db,
            canonical_restore_payload(
                &db,
                "restore-node-type",
                "s-node-type",
                vec![RestoreScope::Body],
            ),
        )
        .expect_err("node type changes are refused");
        assert!(error.to_string().contains("type differs"));
        db.with_conn(|conn| {
            let node_type: String = conn.query_row(
                "SELECT node_type FROM tree_nodes WHERE id = 't1'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(node_type, "folder");
            Ok(())
        })?;
        Ok(())
    }

    #[test]
    fn restore_compares_every_column_except_version_and_update_time() {
        assert_eq!(RESTORE_METADATA, ["version", "updated_at"]);
        let db = fixture();
        db.with_conn(|conn| {
            for table in [
                SnapshotRestoreTable::TreeNodes,
                SnapshotRestoreTable::CodexEntries,
                SnapshotRestoreTable::Snippets,
            ] {
                for name in table_columns(conn, table.as_str())? {
                    let mut live = RawRow::new();
                    live.insert(name.clone(), json!("different"));
                    assert_eq!(
                        same_restore_content(table, &live, &RawRow::new(), None),
                        RESTORE_METADATA.contains(&name.as_str()),
                        "{table:?}.{name}"
                    );
                }
            }
            Ok(())
        })
        .unwrap();
        for invalid in [json!(-1), json!(0.5), json!(null), json!("0")] {
            assert!(restore_row_version(&raw(json!({"version":invalid}))).is_err());
        }
    }

    #[test]
    fn restore_plan_comparison_accepts_js_safe_integral_real_spelling() {
        let mut expected = json!({"sort_order": 0.0});
        let mut incoming = json!({"sort_order": 0});
        normalize_restore_plan_value(&mut expected);
        normalize_restore_plan_value(&mut incoming);
        assert_eq!(expected, incoming);
    }

    #[test]
    fn restore_plan_comparison_rejects_fractional_real_against_integer() {
        let mut expected = json!({"sort_order": 0.5});
        let mut incoming = json!({"sort_order": 0});
        normalize_restore_plan_value(&mut expected);
        normalize_restore_plan_value(&mut incoming);
        assert_ne!(expected, incoming);
    }

    #[test]
    fn restore_plan_comparison_rejects_unsafe_integral_real_against_integer() {
        let mut expected = json!({"sort_order": 9_007_199_254_740_994.0_f64});
        let mut incoming = json!({"sort_order": 9_007_199_254_740_994_i64});
        normalize_restore_plan_value(&mut expected);
        normalize_restore_plan_value(&mut incoming);
        assert_ne!(expected, incoming);
        assert!(expected["sort_order"].is_f64());
    }

    fn empty_snapshot(snapshot_id: &str) -> CreateProjectSnapshotPayload {
        CreateProjectSnapshotPayload {
            project_id: "p1".to_string(),
            snapshot_id: snapshot_id.to_string(),
            name: format!("Snapshot {snapshot_id}"),
            description: None,
            created_at: "2026-07-30T00:00:00.000Z".to_string(),
            tree_rows: vec![raw(json!({
                "snapshot_id": snapshot_id,
                "node_id": "t1",
                "parent_id": null,
                "node_type": "scene",
                "title": "One",
                "synopsis": null,
                "intent": null,
                "sort_order": "a",
                "story_time_order": null,
                "story_time_label": null,
                "pov_character_id": null,
                "location_id": null,
                "chronicle_start_time": null,
                "chronicle_start_minute": null,
                "chronicle_start_granularity": "none",
                "chronicle_end_time": null,
                "chronicle_end_minute": null,
                "chronicle_end_granularity": "none",
                "chronicle_precision": "exact",
                "status": null,
                "body_version_id": null,
                "unplaced_beats_doc": "[]",
                "char_count": 0,
                "created_at": "2026-07-30T00:00:00.000Z",
                "updated_at": "2026-07-30T00:00:00.000Z"
            }))],
            codex_rows: Vec::new(),
            snippet_rows: Vec::new(),
            version_ids: Vec::new(),
        }
    }

    fn canonical_restore_payload(
        db: &Database,
        request_id: &str,
        snapshot_id: &str,
        scopes: Vec<RestoreScope>,
    ) -> ApplyProjectSnapshotRestorePayload {
        let selected = scopes.iter().copied().collect::<HashSet<_>>();
        let inserts = db
            .with_conn(|conn| {
                build_canonical_restore_plan(conn, "p1", snapshot_id, &selected).map(|mut plan| {
                    plan.inserts
                        .retain(|i| i.table != SnapshotRestoreTable::PlotThreadPlans);
                    plan.inserts
                })
            })
            .expect("build canonical test restore plan");
        ApplyProjectSnapshotRestorePayload {
            request_id: request_id.to_string(),
            session_id: "test-session".to_string(),
            project_id: "p1".to_string(),
            snapshot_id: snapshot_id.to_string(),
            scopes,
            inserts,
        }
    }

    #[test]
    fn tree_order_restores_equal_keys_in_node_id_order() -> anyhow::Result<()> {
        let db = fixture();
        let mut snapshot = empty_snapshot("equal-keys");
        db.with_conn(|conn| {
            conn.execute_batch(
                "UPDATE tree_nodes SET sort_order = 'a1' WHERE id = 't1';
                 INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
                 VALUES ('t4', 'p1', 'scene', 'Four', 'a1'), ('t3', 'p1', 'scene', 'Three', 'a1')",
            )?;
            Ok(())
        })?;
        snapshot.tree_rows[0]["sort_order"] = json!("a1");
        for (id, title) in [("t4", "Four"), ("t3", "Three")] {
            let mut row = snapshot.tree_rows[0].clone();
            row["node_id"] = json!(id);
            row["title"] = json!(title);
            snapshot.tree_rows.push(row);
        }
        align_with_empty_snapshot(&db);
        create_project_snapshot(&db, snapshot)?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET sort_order = 'a9' WHERE id = 't4'",
                [],
            )?;
            Ok(())
        })?;
        let stamps = || {
            db.with_conn(|conn| {
                query_rows(
                    conn,
                    "SELECT id, version, updated_at FROM tree_nodes WHERE project_id = 'p1' ORDER BY id",
                    &[],
                )
            })
        };
        let before = stamps()?;
        let request =
            canonical_restore_payload(&db, "order", "equal-keys", vec![RestoreScope::Body]);
        let ids: Vec<_> = request
            .inserts
            .iter()
            .filter(|insert| insert.table == SnapshotRestoreTable::TreeNodes)
            .map(|insert| insert.row["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["t1", "t3", "t4"]);
        apply_project_snapshot_restore(&db, request)?;
        let after = stamps()?;
        // t3 は同じ鍵の解消だけ。t4 は復元で実際に位置が変わる。
        assert_eq!(after[..2], before[..2]);
        assert!(restore_row_version(&after[2])? > restore_row_version(&before[2])?);
        db.with_conn(|conn| {
            let key: String = conn.query_row(
                "SELECT sort_order FROM tree_nodes WHERE id = 't1'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(key, "a1");
            let order =
                crate::narrative_extraction::related_past_scene_ids(conn, "p1", "t4", "reading")?;
            assert_eq!(order, ["t1", "t3"]);
            Ok(())
        })?;
        let repeat =
            canonical_restore_payload(&db, "repeat", "equal-keys", vec![RestoreScope::Body]);
        apply_project_snapshot_restore(&db, repeat)?;
        assert_eq!(stamps()?, after);
        Ok(())
    }

    #[test]
    fn tree_order_reserves_the_key_of_an_archived_sibling() -> anyhow::Result<()> {
        let db = fixture();
        let mut snapshot = empty_snapshot("archived-order");
        set_link(&db, "t1", None, Some("2026-07-29T00:00:00Z"));
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
                 VALUES ('t3', 'p1', 'scene', 'Three', 'a')",
                [],
            )?;
            Ok(())
        })?;
        let mut live = snapshot.tree_rows[0].clone();
        live["node_id"] = json!("t3");
        live["title"] = json!("Three");
        snapshot.tree_rows.push(live);
        create_project_snapshot(&db, snapshot)?;
        let request =
            canonical_restore_payload(&db, "order", "archived-order", vec![RestoreScope::Body]);
        apply_project_snapshot_restore(&db, request)?;
        db.with_conn(|conn| {
            let rows = query_rows(
                conn,
                "SELECT id, archived_at, sort_order FROM tree_nodes WHERE project_id = 'p1' ORDER BY id",
                &[],
            )?;
            assert_eq!(rows.len(), 2);
            assert_eq!(rows[0]["id"], "t1");
            assert!(!rows[0]["archived_at"].is_null());
            assert_eq!(rows[0]["sort_order"], "a");
            assert!(rows[1]["archived_at"].is_null());
            assert_ne!(rows[1]["sort_order"], rows[0]["sort_order"]);
            Ok(())
        })
    }

    #[test]
    fn body_restore_starts_with_an_empty_project_tree() -> anyhow::Result<()> {
        let db = fixture();
        create_project_snapshot(&db, empty_snapshot("empty-tree"))?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO tree_nodes (id, project_id, node_type, sort_order, archived_at)
                 VALUES ('old', 'p1', 'folder', 'a1', '2026-07-29');
                 CREATE TEMP TABLE remaining (n INTEGER);
                 CREATE TEMP TRIGGER count_before_restore BEFORE INSERT ON tree_nodes
                 WHEN NEW.project_id = 'p1' BEGIN
                   INSERT INTO remaining SELECT COUNT(*) FROM tree_nodes WHERE project_id = 'p1';
                 END;",
            )?;
            Ok(())
        })?;
        let request =
            canonical_restore_payload(&db, "order", "empty-tree", vec![RestoreScope::Body]);
        apply_project_snapshot_restore(&db, request)?;
        db.with_conn(|conn| {
            let remaining: i64 = conn.query_row("SELECT n FROM remaining", [], |row| row.get(0))?;
            assert_eq!(remaining, 0);
            Ok(())
        })
    }

    #[test]
    fn body_restore_assigns_distinct_live_scene_positions() -> anyhow::Result<()> {
        let db = fixture();
        let mut snapshot = empty_snapshot("s-order");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
                 VALUES ('t3', 'p1', 'scene', 'Three', 'a')",
                [],
            )?;
            let mut archived = snapshot.tree_rows[0].clone();
            archived["node_id"] = json!("t3");
            archived["title"] = json!("Three");
            snapshot.tree_rows.push(archived);
            Ok(())
        })?;
        create_project_snapshot(&db, snapshot)?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET archived_at = '2026-07-29T00:00:00Z' WHERE id = 't3'",
                [],
            )?;
            Ok(())
        })?;
        let request = canonical_restore_payload(&db, "order", "s-order", vec![RestoreScope::Body]);
        apply_project_snapshot_restore(&db, request)?;
        db.with_conn(|conn| {
            let order =
                crate::narrative_extraction::related_past_scene_ids(conn, "p1", "t3", "reading")?;
            assert_eq!(order, ["t1"]);
            Ok(())
        })
    }

    #[test]
    fn session_work_survives_all_project_snapshot_restore_scopes() {
        use crate::session_work::{
            add_tasks, list_project_plans, main_record_task_link, LinkKind, LinkOutcome, NewTask,
            ToolEffect,
        };

        let db = fixture();
        create_project_snapshot(&db, empty_snapshot("s-session-work")).unwrap();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO chat_sessions(id, project_id) VALUES ('session-work', 'p1')",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        add_tasks(
            &db,
            "p1",
            "session-work",
            "plan",
            &[NewTask {
                task_id: "task",
                title: "Task created after the snapshot",
                criterion: Some("Keep the task"),
                expects_write: false,
            }],
        )
        .unwrap();
        for outcome in [LinkOutcome::Pending, LinkOutcome::Confirmed] {
            main_record_task_link(
                &db,
                "p1",
                "session-work",
                "task",
                LinkKind::ToolCall,
                "reference",
                Some(ToolEffect::Mutate),
                Some(outcome),
            )
            .unwrap();
        }
        let before = list_project_plans(&db, "p1").unwrap();
        assert_eq!(before[0].tasks[0].links.len(), 1);

        apply_project_snapshot_restore(
            &db,
            canonical_restore_payload(
                &db,
                "restore-session-work",
                "s-session-work",
                restore_test_support::ALL_SCOPES.to_vec(),
            ),
        )
        .unwrap();
        assert_eq!(list_project_plans(&db, "p1").unwrap(), before);
    }

    fn seed_referenced_character(db: &Database) {
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entries (id, project_id, type, name)
                 VALUES ('c1', 'p1', 'character', 'Character')",
                [],
            )?;
            crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
                conn,
                "p1",
                "t1",
                "2026-07-30T00:00:00.000Z",
                crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
            )?;
            conn.execute(
                "UPDATE narrative_scene_scope_bindings
                    SET compatibility_marker = 'explicit',
                        knowledge_holder_json = ?1
                  WHERE project_id = 'p1' AND scene_id = 't1'",
                [r#"{"kind":"character","ref":"c1"}"#],
            )?;
            Ok(())
        })
        .expect("seed referenced character scope");
    }

    #[test]
    fn codex_only_snapshot_restore_rejects_referenced_character_delete_or_type_change() {
        let db = fixture();
        seed_referenced_character(&db);

        let delete_snapshot = empty_snapshot("s-codex-delete");
        create_project_snapshot(&db, delete_snapshot).expect("create delete-shaped snapshot");
        let delete_error = apply_project_snapshot_restore(
            &db,
            canonical_restore_payload(
                &db,
                "restore-codex-delete",
                "s-codex-delete",
                vec![RestoreScope::Codex],
            ),
        )
        .expect_err("referenced character deletion must be rejected");
        assert!(delete_error
            .to_string()
            .contains("NEX_SCENE_SCOPE_CHARACTER_REFERENCED"));

        let mut type_snapshot = empty_snapshot("s-codex-type-change");
        type_snapshot.codex_rows = vec![raw(json!({
            "snapshot_id": "s-codex-type-change",
            "entry_id": "c1",
            "type": "location",
            "name": "Former Character",
            "parent_id": null,
            "aliases": null,
            "excluded_aliases": null,
            "summary": null,
            "icon": null,
            "context_mode": "mentioned",
            "children_budget": "compact",
            "notes": null,
            "body_version_id": null,
            "created_at": "2026-07-30T00:00:00.000Z",
            "updated_at": "2026-07-30T00:00:00.000Z"
        }))];
        create_project_snapshot(&db, type_snapshot).expect("create type-change snapshot");
        let type_error = apply_project_snapshot_restore(
            &db,
            canonical_restore_payload(
                &db,
                "restore-codex-type-change",
                "s-codex-type-change",
                vec![RestoreScope::Codex],
            ),
        )
        .expect_err("referenced character type change must be rejected");
        assert!(type_error
            .to_string()
            .contains("NEX_SCENE_SCOPE_CHARACTER_REFERENCED"));

        db.with_conn(|conn| {
            let entry_type: String = conn.query_row(
                "SELECT type FROM codex_entries WHERE id = 'c1' AND project_id = 'p1'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(entry_type, "character");
            let knowledge_holder: String = conn.query_row(
                "SELECT knowledge_holder_json
                   FROM narrative_scene_scope_bindings
                  WHERE project_id = 'p1' AND scene_id = 't1'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(knowledge_holder, r#"{"kind":"character","ref":"c1"}"#);
            Ok(())
        })
        .expect("verify rejected Codex-only restores are atomic");
    }

    #[test]
    fn codex_only_snapshot_restore_preserves_erm_ledgers() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO identity_correction_rule_revisions
                    (id, project_id, rule_id, revision_no, state, kind, scope_kind,
                     surface_text, entry_id, provenance_kind, provenance_ref, actor_id,
                     created_at, request_id)
                 VALUES ('rule-r1', 'p1', 'rule-1', 1, 'active', 'must-link-surface', 'any',
                         'Name', 'entry-1', 'manual', 'manual', 'author', 'now', 'rule-request');
                 INSERT INTO codex_entries (id, project_id, type, name)
                 VALUES ('entry-live', 'p1', 'character', 'Live');
                 INSERT INTO identity_lineage_operations
                    (id, project_id, op_kind, reason, actor_id, created_at, request_id,
                     applied_change_sequence)
                 VALUES ('op-1', 'p1', 'merge', 'reason', 'author', 'now', 'op-request', 1);
                 INSERT INTO identity_lineage_mappings
                    (operation_id, ordinal, source_entry_id, target_entry_id, source_disposition)
                 VALUES ('op-1', 0, 'entry-1', 'entry-2', 'retired');
                 INSERT INTO identity_lineage_reference_assignments
                    (operation_id, ordinal, reference_kind, reference_id, from_entry_id, to_entry_id)
                 VALUES ('op-1', 0, 'codex-entry', 'entry-1', 'entry-1', 'entry-2');
                 INSERT INTO narrative_extraction_runs
                    (id, project_id, surface_path_id, scope_json, spec_json, spec_digest, status, created_at)
                 VALUES ('run-erm', 'p1', 'surface', '{}', '{}', 'digest', 'completed', 'now');
                 INSERT INTO narrative_proposal_sets
                    (id, run_id, project_id, set_kind, status, summary_json, created_at, updated_at)
                 VALUES ('set-erm', 'run-erm', 'p1', 'test', 'draft', '{}', 'now', 'now');
                 INSERT INTO narrative_proposals
                    (id, proposal_set_id, proposal_key, kind, payload_json, created_at, updated_at)
                 VALUES ('proposal-erm', 'set-erm', 'key', 'test', '{}', 'now', 'now');
                 INSERT INTO narrative_proposal_revisions
                    (id, proposal_id, revision_number, payload_json, origin_kind, created_at, created_by)
                 VALUES ('proposal-r1', 'proposal-erm', 1, '{}', 'legacy-unbound', 'now', 'author');
                 INSERT INTO identity_correction_applications
                    (id, project_id, origin_proposal_revision_id, input_proposal_revision_id,
                     rule_revision_id, route, outcome, reason_code, reapply_batch_id, created_at)
                 VALUES ('application-1', 'p1', 'proposal-r1', 'proposal-r1', 'rule-r1',
                         'extraction', 'conflict', 'test', 'extraction-run-1', 'now');",
            )?;
            Ok(())
        })
        .expect("seed immutable ERM history");

        create_project_snapshot(&db, empty_snapshot("s-erm-partial"))
            .expect("create Codex partial-restore snapshot");
        apply_project_snapshot_restore(
            &db,
            canonical_restore_payload(
                &db,
                "restore-erm-codex",
                "s-erm-partial",
                vec![RestoreScope::Codex],
            ),
        )
        .expect("Codex restore must not be blocked by ERM history");

        db.with_conn(|conn| {
            for (table, id_column, id) in [
                ("identity_correction_rule_revisions", "id", "rule-r1"),
                ("identity_lineage_operations", "id", "op-1"),
                ("identity_lineage_mappings", "operation_id", "op-1"),
                (
                    "identity_lineage_reference_assignments",
                    "operation_id",
                    "op-1",
                ),
                ("identity_correction_applications", "id", "application-1"),
            ] {
                let count: i64 = conn.query_row(
                    &format!("SELECT count(*) FROM {table} WHERE {id_column} = ?1"),
                    [id],
                    |row| row.get(0),
                )?;
                assert_eq!(count, 1, "Codex restore changed {table}");
            }
            Ok(())
        })
        .expect("verify ERM history survived partial restore");
        db.with_conn(|conn| {
            let codex_count: i64 = conn.query_row(
                "SELECT count(*) FROM codex_entries WHERE id = 'entry-live'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(
                codex_count, 0,
                "Codex restore must replace its selected scope"
            );
            Ok(())
        })
        .expect("verify Codex scope was actually restored");
    }

    fn character_snapshot(snapshot_id: &str) -> CreateProjectSnapshotPayload {
        let mut snapshot = empty_snapshot(snapshot_id);
        snapshot.codex_rows = vec![raw(json!({
            "snapshot_id": snapshot_id,
            "entry_id": "c1",
            "type": "character",
            "name": "Character",
            "parent_id": null,
            "aliases": null,
            "excluded_aliases": null,
            "summary": null,
            "icon": null,
            "context_mode": "mentioned",
            "children_budget": "compact",
            "notes": null,
            "body_version_id": null,
            "created_at": "2026-07-30T00:00:00.000Z",
            "updated_at": "2026-07-30T00:00:00.000Z"
        }))];
        snapshot
    }

    #[test]
    fn codex_context_history_survives_scene_and_entry_restore() -> anyhow::Result<()> {
        use crate::narrative_extraction::codex_context::{
            clear_codex_context_for_entry, count_codex_context_items, tests::seed_record, Scope,
        };

        for entry in ["c1", "c2"] {
            let db = fixture();
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO codex_entries (id, project_id, name) VALUES ('c1', 'p1', 'Character')",
                    [],
                )?;
                Ok(())
            })?;
            create_project_snapshot(&db, character_snapshot("context"))?;
            db.with_conn(|conn| {
                conn.execute("UPDATE tree_nodes SET title = 'Edited' WHERE id = 't1'", [])?;
                conn.execute(
                    "UPDATE codex_entries SET id = ?1, name = 'Edited' WHERE id = 'c1'",
                    [entry],
                )?;
                Ok(())
            })?;
            clear_codex_context_for_entry(&db, "p1", entry)?;
            seed_record(&db, "p1", "context-history", entry)?;
            let history = || {
                db.with_conn(|conn| {
                    Ok((
                        query_rows(
                            conn,
                            "SELECT * FROM narrative_codex_context_texts ORDER BY field_name",
                            &[],
                        )?,
                        query_rows(
                            conn,
                            "SELECT * FROM narrative_codex_context_clear_marks",
                            &[],
                        )?,
                    ))
                })
            };
            let before = history()?;
            assert!(
                !before.0.is_empty() && before.0.iter().all(|row| row["field_text"].is_string())
            );
            assert_eq!(before.1.len(), 1);
            for scope in [RestoreScope::Body, RestoreScope::Codex] {
                apply_project_snapshot_restore(
                    &db,
                    canonical_restore_payload(&db, scope.as_str(), "context", vec![scope]),
                )?;
                assert_eq!(history()?, before);
                assert_eq!(
                    count_codex_context_items(&db, "p1", Scope::Entry(entry))?,
                    (1, 0)
                );
            }
            db.with_conn(|conn| {
                assert_eq!(
                    query_strings(conn, "SELECT title FROM tree_nodes WHERE id = 't1'", &[])?,
                    ["One"]
                );
                assert_eq!(
                    query_strings(
                        conn,
                        "SELECT id || ':' || name FROM codex_entries WHERE project_id = 'p1'",
                        &[],
                    )?,
                    ["c1:Character"]
                );
                Ok(())
            })?;
            if entry != "c1" {
                assert_eq!(
                    count_codex_context_items(&db, "p1", Scope::Entry("c1"))?,
                    (0, 0)
                );
            }
        }
        Ok(())
    }

    #[test]
    fn codex_snapshot_restore_rejects_missing_or_type_changed_current_principal_atomically() {
        let missing_db = fixture();
        seed_referenced_character(&missing_db);
        let missing_snapshot = character_snapshot("s-codex-missing-current");
        create_project_snapshot(&missing_db, missing_snapshot)
            .expect("create missing-current snapshot");
        missing_db
            .with_conn(|conn| {
                conn.execute(
                    "UPDATE narrative_scene_scope_bindings
                        SET knowledge_holder_json = ?1
                      WHERE project_id = 'p1' AND scene_id = 't1'",
                    [r#"{"kind":"character","ref":"missing-c1"}"#],
                )?;
                Ok(())
            })
            .expect("corrupt missing principal reference");
        let missing_before = missing_db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT knowledge_holder_json, version, source_token
                       FROM narrative_scene_scope_bindings
                      WHERE project_id = 'p1' AND scene_id = 't1'",
                    [],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, i64>(1)?,
                            row.get::<_, String>(2)?,
                        ))
                    },
                )?)
            })
            .expect("read missing-current corruption");
        let missing_error = apply_project_snapshot_restore(
            &missing_db,
            canonical_restore_payload(
                &missing_db,
                "restore-codex-missing-current",
                "s-codex-missing-current",
                vec![RestoreScope::Codex],
            ),
        )
        .expect_err("missing current principal must be rejected");
        assert!(missing_error
            .to_string()
            .contains("NEX_SCENE_SCOPE_CHARACTER_REFERENCED"));
        missing_db
            .with_conn(|conn| {
                let entry_type: String = conn.query_row(
                    "SELECT type FROM codex_entries WHERE id = 'c1' AND project_id = 'p1'",
                    [],
                    |row| row.get(0),
                )?;
                let binding: (String, i64, String) = conn.query_row(
                    "SELECT knowledge_holder_json, version, source_token
                       FROM narrative_scene_scope_bindings
                      WHERE project_id = 'p1' AND scene_id = 't1'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )?;
                assert_eq!(entry_type, "character");
                assert_eq!(binding, missing_before);
                Ok(())
            })
            .expect("missing-current restore stays atomic");

        let type_db = fixture();
        seed_referenced_character(&type_db);
        let type_snapshot = character_snapshot("s-codex-type-current");
        create_project_snapshot(&type_db, type_snapshot).expect("create type-current snapshot");
        type_db
            .with_conn(|conn| {
                conn.execute(
                    "UPDATE codex_entries SET type = 'location'
                      WHERE id = 'c1' AND project_id = 'p1'",
                    [],
                )?;
                Ok(())
            })
            .expect("corrupt current principal type");
        let type_before = type_db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT knowledge_holder_json, version, source_token
                       FROM narrative_scene_scope_bindings
                      WHERE project_id = 'p1' AND scene_id = 't1'",
                    [],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, i64>(1)?,
                            row.get::<_, String>(2)?,
                        ))
                    },
                )?)
            })
            .expect("read type-current corruption");
        let type_error = apply_project_snapshot_restore(
            &type_db,
            canonical_restore_payload(
                &type_db,
                "restore-codex-type-current",
                "s-codex-type-current",
                vec![RestoreScope::Codex],
            ),
        )
        .expect_err("type-changed current principal must be rejected");
        assert!(type_error
            .to_string()
            .contains("NEX_SCENE_SCOPE_CHARACTER_REFERENCED"));
        type_db
            .with_conn(|conn| {
                let entry_type: String = conn.query_row(
                    "SELECT type FROM codex_entries WHERE id = 'c1' AND project_id = 'p1'",
                    [],
                    |row| row.get(0),
                )?;
                let binding: (String, i64, String) = conn.query_row(
                    "SELECT knowledge_holder_json, version, source_token
                       FROM narrative_scene_scope_bindings
                      WHERE project_id = 'p1' AND scene_id = 't1'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )?;
                assert_eq!(entry_type, "location");
                assert_eq!(binding, type_before);
                Ok(())
            })
            .expect("type-current restore stays atomic");
    }

    const SNAPSHOT_SCENE_BODY: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"captured scene body"}]}]}"#;
    const SNAPSHOT_CODEX_BODY: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"captured codex body"}]}]}"#;
    const SNAPSHOT_SNIPPET_BODY: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"captured snippet body"}]}]}"#;
    const LIVE_SCENE_BODY: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"live scene body"}]}]}"#;
    const LIVE_CODEX_BODY: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"live codex body"}]}]}"#;
    const LIVE_SNIPPET_BODY: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"live snippet body"}]}]}"#;

    fn all_body_kinds_snapshot(snapshot_id: &str) -> CreateProjectSnapshotPayload {
        let mut snapshot = empty_snapshot(snapshot_id);
        snapshot.tree_rows[0].insert(
            "body_version_id".to_string(),
            Value::String("scene-snapshot-v1".to_string()),
        );
        snapshot.codex_rows = vec![raw(json!({
            "snapshot_id": snapshot_id,
            "entry_id": "c1",
            "type": "character",
            "name": "Captured Codex",
            "parent_id": null,
            "aliases": null,
            "excluded_aliases": null,
            "summary": null,
            "icon": null,
            "context_mode": "mentioned",
            "children_budget": "compact",
            "notes": null,
            "body_version_id": "codex-snapshot-v1",
            "created_at": "2026-07-30T00:00:00.000Z",
            "updated_at": "2026-07-30T00:00:00.000Z"
        }))];
        snapshot.snippet_rows = vec![raw(json!({
            "snapshot_id": snapshot_id,
            "snippet_id": "s1",
            "title": "Captured Snippet",
            "scene_id": "t1",
            "source_chat_message_id": null,
            "body_version_id": "snippet-snapshot-v1",
            "created_at": "2026-07-30T00:00:00.000Z",
            "updated_at": "2026-07-30T00:00:00.000Z"
        }))];
        snapshot.version_ids = vec![
            "scene-snapshot-v1".to_string(),
            "codex-snapshot-v1".to_string(),
            "snippet-snapshot-v1".to_string(),
        ];
        snapshot
    }

    fn seed_all_body_kinds_snapshot(db: &Database, snapshot_id: &str) {
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entries (id, project_id, type, name, content)
                 VALUES ('c1', 'p1', 'character', 'Captured Codex', ?1)",
                [SNAPSHOT_CODEX_BODY],
            )?;
            conn.execute(
                "INSERT INTO snippets (id, project_id, title, content, scene_id)
                 VALUES ('s1', 'p1', 'Captured Snippet', ?1, 't1')",
                [SNAPSHOT_SNIPPET_BODY],
            )?;
            conn.execute(
                "INSERT INTO content_versions
                    (id, entity_type, entity_id, content, version_number,
                     snapshot_type, created_at)
                 VALUES ('scene-snapshot-v1', 'scene', 't1', ?1, 1, 'manual',
                         '2026-07-30T00:00:00.000Z')",
                [SNAPSHOT_SCENE_BODY],
            )?;
            conn.execute(
                "INSERT INTO content_versions
                    (id, entity_type, entity_id, content, version_number,
                     snapshot_type, created_at)
                 VALUES ('codex-snapshot-v1', 'codex_entry', 'c1', ?1, 1, 'manual',
                         '2026-07-30T00:00:00.000Z')",
                [SNAPSHOT_CODEX_BODY],
            )?;
            conn.execute(
                "INSERT INTO content_versions
                    (id, entity_type, entity_id, content, version_number,
                     snapshot_type, created_at)
                 VALUES ('snippet-snapshot-v1', 'snippet', 's1', ?1, 1, 'manual',
                         '2026-07-30T00:00:00.000Z')",
                [SNAPSHOT_SNIPPET_BODY],
            )?;
            Ok(())
        })
        .expect("seed snapshot body entities and versions");

        create_project_snapshot(db, all_body_kinds_snapshot(snapshot_id))
            .expect("create all-body-kinds structural snapshot");

        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET content = ?1 WHERE id = 't1'",
                [LIVE_SCENE_BODY],
            )?;
            conn.execute(
                "UPDATE codex_entries SET content = ?1 WHERE id = 'c1'",
                [LIVE_CODEX_BODY],
            )?;
            conn.execute(
                "UPDATE snippets SET content = ?1 WHERE id = 's1'",
                [LIVE_SNIPPET_BODY],
            )?;
            Ok(())
        })
        .expect("mutate live body entities after snapshot");
    }

    #[test]
    fn create_captures_aux_rows_only_from_the_requested_project() {
        let db = fixture();
        create_project_snapshot(&db, empty_snapshot("s1")).expect("create snapshot");
        let context = project_snapshot_restore_context(
            &db,
            "p1".to_string(),
            "s1".to_string(),
            vec![RestoreScope::Labels],
        )
        .expect("restore context");
        let labels = context
            .aux_rows
            .iter()
            .find(|row| row.scope == "labels")
            .expect("labels aux row");
        let parsed: Value = serde_json::from_str(&labels.payload_json).expect("payload json");
        let ids = parsed["rows"]
            .as_array()
            .expect("rows")
            .iter()
            .filter_map(|row| row["id"].as_str())
            .collect::<Vec<_>>();
        assert_eq!(ids, vec!["l1"]);
    }

    fn raw_binding(db: &Database, scene_id: &str) -> (String, String, i64, String, String) {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT scene_incarnation_id, compatibility_marker, version,
                        source_token, knowledge_holder_json
                   FROM narrative_scene_scope_bindings WHERE scene_id = ?1",
                [scene_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                    ))
                },
            )?)
        })
        .expect("read raw binding")
    }

    fn tree_body_token(db: &Database, scene_id: &str) -> String {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT 'v' || version || '@' || updated_at FROM tree_nodes WHERE id = ?1",
                [scene_id],
                |row| row.get(0),
            )?)
        })
        .expect("read body Source token")
    }

    #[test]
    fn scene_beats_reject_same_version_snapshot_restore() {
        let db = fixture();
        create_project_snapshot(&db, empty_snapshot("s-beats")).unwrap();
        crate::tree_patch_expectations::tests::assert_replaced_scene_rejects_beats(
            &db,
            "t1",
            || {
                let restore = canonical_restore_payload(
                    &db,
                    "restore-beats",
                    "s-beats",
                    vec![RestoreScope::Body],
                );
                apply_project_snapshot_restore(&db, restore).unwrap();
            },
        );
    }

    /// X1-2 test 10 (binding side). A body restore replaces the Scene rows, so
    /// the restored Scene's binding is created again by Native: a new
    /// incarnation, the default (unapproved) A1, generation 1 and then 2 for the
    /// restore's own refresh. Nothing of the binding before the restore
    /// survives, so an earlier A1 approval or generation cannot match again.
    /// The edited Scene gets a new body Source token on restore.
    #[test]
    fn snapshot_body_restore_rebuilds_bindings() {
        let db = fixture();
        seed_referenced_character(&db);
        // Align the live Scene with the captured timestamp.
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET updated_at = '2026-07-30T00:00:00.000Z' WHERE id = 't1'",
                [],
            )?;
            Ok(())
        })
        .expect("align the live row with the snapshot row");
        let token_at_capture = tree_body_token(&db, "t1");
        let before = raw_binding(&db, "t1");
        assert_eq!(before.1, "explicit");
        assert!(before.4.contains("c1"));
        create_project_snapshot(&db, empty_snapshot("s-bindings")).expect("create snapshot");

        // The live Scene moves on: a body-version bump and a title edit.
        let (live_version, live_time): (i64, String) = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "UPDATE tree_nodes SET title = 'Edited', version = version + 1,
                        updated_at = '2026-08-01T00:00:00.000Z'
                  WHERE id = 't1' RETURNING version, updated_at",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?)
            })
            .expect("edit the live Scene");
        assert_ne!(tree_body_token(&db, "t1"), token_at_capture);

        let restore = canonical_restore_payload(
            &db,
            "restore-bindings",
            "s-bindings",
            vec![RestoreScope::Body],
        );
        apply_project_snapshot_restore(&db, restore).expect("restore body");

        let after = raw_binding(&db, "t1");
        assert_ne!(after.0, before.0, "a new Scene incarnation");
        assert_eq!(after.1, "unknown", "the default A1 marker");
        assert!(
            !after.4.contains("c1"),
            "no character holder survives: {}",
            after.4
        );
        assert!(after.2 > before.2, "the new binding advances its generation");
        assert_ne!(after.3, before.3, "a new v1 source token");
        let token = tree_body_token(&db, "t1");
        assert_ne!(token, token_at_capture);
        let (version, time) = token.split_once('@').unwrap();
        assert_eq!(version, format!("v{}", live_version + 1));
        assert!(
            chrono::DateTime::parse_from_rfc3339(time).unwrap()
                > chrono::DateTime::parse_from_rfc3339(&live_time).unwrap()
        );
        db.with_conn(|conn| {
            let epochs: i64 = conn.query_row(
                "SELECT COUNT(*) FROM narrative_semantic_epochs WHERE reason = 'restore'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(epochs, 1, "the restore rotates the semantic epoch");
            let scope_events: i64 = conn.query_row(
                "SELECT COUNT(*) FROM narrative_change_events event
                   JOIN narrative_change_transactions tx ON tx.id = event.transaction_id
                  WHERE tx.request_id = 'restore-bindings'
                    AND json_extract(event.object_key_json, '$.kind') = 'scene-scope'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(
                scope_events, 1,
                "one scene-scope event for the restored Scene"
            );
            Ok(())
        })
        .expect("verify the restore epoch and Feed");
    }

    #[test]
    fn legacy_codex_relation_restore_fills_keys_like_reopen_migration() -> anyhow::Result<()> {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO codex_entries (id, project_id, name) VALUES ('c1','p1','Character'), ('c2','p1','Peer'), ('c3','p1','Third');
                 INSERT INTO codex_relations
                    (id, project_id, from_codex_id, to_codex_id, label, directionality, inverse_label, semantic_key)
                 VALUES
                    ('r1','p1','c1','c2','友人','directed',NULL,'k-old'),
                    ('r2','p1','c2','c3','仲間','symmetric','仲間','k-old'),
                    ('r3','p1','c1','c3',NULL,'directed','師','k-old'),
                    ('r4','p1','c1','c2','友人','directed',NULL,'k-old');",
            )?;
            Ok(())
        })?;
        let mut snapshot = character_snapshot("old");
        for (entry, name) in [("c2", "Peer"), ("c3", "Third")] {
            let mut row = snapshot.codex_rows[0].clone();
            row.insert("entry_id".into(), json!(entry));
            row.insert("name".into(), json!(name));
            snapshot.codex_rows.push(row);
        }
        create_project_snapshot(&db, snapshot)?;
        db.with_conn(|conn| {
            let text: String = conn.query_row(
                "SELECT payload_json FROM project_snapshot_aux WHERE snapshot_id='old' AND scope='codex_relations'",
                [],
                |row| row.get(0),
            )?;
            let mut payload: Value = serde_json::from_str(&text)?;
            for row in payload["rows"].as_array_mut().expect("rows") {
                let object = row.as_object_mut().expect("row object");
                if object["id"] == json!("r3") {
                    object.insert("semantic_key".into(), json!("k-keep"));
                } else {
                    object.remove("semantic_key");
                }
                if object["id"] != json!("r2") {
                    // 列の無い古い版の形：directed の行は directionality を持たない。
                    object.remove("directionality");
                }
            }
            conn.execute(
                "UPDATE project_snapshot_aux SET payload_json = ?1 WHERE snapshot_id='old' AND scope='codex_relations'",
                [serde_json::to_string(&payload)?],
            )?;
            conn.execute("DELETE FROM codex_relations", [])?;
            Ok(())
        })?;
        let payload = canonical_restore_payload(&db, "old", "old", vec![RestoreScope::Codex]);
        apply_project_snapshot_restore(&db, payload)?;
        let restored = db.execute(
            "SELECT id, semantic_key FROM codex_relations ORDER BY id",
            &[],
            "all",
        )?;
        let keys_after_restore: Vec<(String, String)> = restored
            .iter()
            .map(|row| {
                (
                    row["id"].as_str().unwrap_or_default().to_owned(),
                    row["semantic_key"].as_str().unwrap_or_default().to_owned(),
                )
            })
            .collect();
        assert_eq!(keys_after_restore.len(), 4, "all four relations come back");
        assert_eq!(keys_after_restore[2], ("r3".to_owned(), "k-keep".to_owned()));
        assert!(keys_after_restore.iter().all(|(id, key)| id == "r3" || !key.is_empty()));
        assert_eq!(keys_after_restore[0].1, keys_after_restore[3].1, "duplicate pair keeps one key");
        db.with_conn(|conn| {
            conn.execute("UPDATE codex_relations SET semantic_key = '' WHERE id != 'r3'", [])?;
            Database::migrate_codex_relations_v7(conn)?;
            Ok(())
        })?;
        let reopened = db.execute(
            "SELECT id, semantic_key FROM codex_relations ORDER BY id",
            &[],
            "all",
        )?;
        let keys_after_reopen: Vec<(String, String)> = reopened
            .iter()
            .map(|row| {
                (
                    row["id"].as_str().unwrap_or_default().to_owned(),
                    row["semantic_key"].as_str().unwrap_or_default().to_owned(),
                )
            })
            .collect();
        assert_eq!(keys_after_restore, keys_after_reopen, "restore key equals the reopen migration key");
        Ok(())
    }

    #[test]
    fn codex_restore_preserves_relation_category_and_accepts_legacy_rows() -> anyhow::Result<()> {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO codex_entries (id, project_id, name) VALUES ('c1','p1','Character'), ('c2','p1','Peer');
                 INSERT INTO codex_relations
                    (id, project_id, from_codex_id, to_codex_id, label, category, category_source)
                 VALUES ('r','p1','c1','c2','Friends','友人','ai');",
            )?;
            Ok(())
        })?;
        for id in ["classified", "legacy"] {
            let mut snapshot = character_snapshot(id);
            let mut peer = snapshot.codex_rows[0].clone();
            peer.insert("entry_id".into(), json!("c2"));
            peer.insert("name".into(), json!("Peer"));
            snapshot.codex_rows.push(peer);
            create_project_snapshot(&db, snapshot)?;
        }
        db.with_conn(|conn| {
            assert_eq!(
                conn.execute(
                    "UPDATE project_snapshot_aux SET payload_json =
                     json_remove(payload_json, '$.rows[0].category', '$.rows[0].category_source')
                 WHERE snapshot_id='legacy' AND scope='codex_relations'
                   AND json_extract(payload_json, '$.rows[0].id')='r'",
                    [],
                )?,
                1
            );
            conn.execute(
                "UPDATE codex_relations SET category='仲間', category_source='human'",
                [],
            )?;
            Ok(())
        })?;
        for (id, name, source) in [
            ("classified", json!("友人"), json!("ai")),
            ("legacy", Value::Null, Value::Null),
        ] {
            let payload = canonical_restore_payload(&db, id, id, vec![RestoreScope::Codex]);
            apply_project_snapshot_restore(&db, payload)?;
            let rows = db.execute(
                "SELECT category, category_source FROM codex_relations WHERE id='r'",
                &[],
                "get",
            )?;
            assert_eq!(rows[0]["category"], name, "{id}");
            assert_eq!(rows[0]["category_source"], source, "{id}");
        }
        Ok(())
    }

    #[test]
    fn body_restore_fills_only_missing_marker_keys_after_plan_validation() -> anyhow::Result<()> {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO plot_threads (id, project_id, name, sort_order) VALUES ('t','p1','T','a')",
                [],
            )?;
            Ok(())
        })?;
        create_project_snapshot(&db, empty_snapshot("markers"))?;
        let aux = json!({"rows": [
            {"id":"z", "thread_id":"t", "node_id":"t1", "phase_type":"turn"},
            {"id":"a", "thread_id":"t", "node_id":"t1", "phase_type":"turn"},
            {"id":"b", "thread_id":"t", "node_id":"t1", "phase_type":"resolve", "semantic_key":""},
            {"id":"c", "thread_id":"t", "node_id":"t1", "phase_type":"develop", "semantic_key":"t|t1|develop#dup:c"}
        ]});
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE project_snapshot_aux SET payload_json=?
                 WHERE snapshot_id='markers' AND scope='plot_thread_scene_links'",
                [aux.to_string()],
            )?;
            Ok(())
        })?;
        let mut request =
            canonical_restore_payload(&db, "body", "markers", vec![RestoreScope::Body]);
        request.inserts.reverse(); // 呼び出し側の並び順で重複の先頭は変わらない。
        let mut forged = request.clone();
        let marker = forged
            .inserts
            .iter_mut()
            .find(|i| i.row.get("id").and_then(Value::as_str) == Some("z"))
            .expect("legacy marker");
        marker.row.insert("semantic_key".into(), json!("t|t1|turn"));
        assert!(apply_project_snapshot_restore(&db, forged)
            .unwrap_err()
            .to_string()
            .contains("does not match the owned snapshot"));
        apply_project_snapshot_restore(&db, request)?;
        db.with_conn(|conn| {
            assert_eq!(
                query_strings(
                    conn,
                    "SELECT semantic_key FROM plot_thread_scene_links ORDER BY id",
                    &[],
                )?,
                ["t|t1|turn#dup:a", "", "t|t1|develop#dup:c", "t|t1|turn"]
            );
            Ok(())
        })
    }

    #[test]
    fn missing_semantic_keys_of_branches_and_setups_follow_the_migration_columns(
    ) -> anyhow::Result<()> {
        let plan = |table: SnapshotRestoreTable, row: Value| SnapshotInsertPlan {
            table,
            row: row.as_object().expect("row").clone(),
            mode: SnapshotInsertMode::Insert,
        };
        let branch = |id: &str, kind: &str| {
            json!({"id": id, "from_thread_id": "t1", "to_thread_id": "t2",
                   "at_node_id": "n", "kind": kind})
        };
        let setup = |id: &str, from: i64| {
            json!({"id": id, "foreshadow_id": "f", "scene_id": "s",
                   "from_pos": from, "to_pos": 9})
        };
        let mut inserts = vec![
            plan(
                SnapshotRestoreTable::PlotThreadBranches,
                branch("z", "split"),
            ),
            plan(
                SnapshotRestoreTable::PlotThreadBranches,
                branch("a", "split"),
            ),
            plan(
                SnapshotRestoreTable::PlotThreadBranches,
                branch("b", "merge"),
            ),
            plan(SnapshotRestoreTable::ForeshadowSetups, setup("z", 3)),
            plan(SnapshotRestoreTable::ForeshadowSetups, setup("a", 3)),
            plan(SnapshotRestoreTable::ForeshadowSetups, setup("b", 4)),
        ];
        fill_legacy_semantic_keys(&mut inserts)?;
        let keys = inserts
            .iter()
            .map(|insert| insert.row["semantic_key"].as_str().expect("key"))
            .collect::<Vec<_>>();
        assert_eq!(
            keys,
            [
                "t1|t2|n|split",
                "t1|t2|n|split#dup:a",
                "t1|t2|n|merge",
                "f|s|3|9",
                "f|s|3|9#dup:a",
                "f|s|4|9",
            ]
        );
        Ok(())
    }

    #[test]
    fn body_restore_preserves_event_date_origin_and_accepts_legacy_rows() -> anyhow::Result<()> {
        let db = fixture();
        db.execute(
            "INSERT INTO events (id, project_id, start_time, start_granularity, precision, date_origin)
             VALUES ('e1', 'p1', 12, 'day', 'unknown', 'app-provisional')",
            &[],
            "run",
        )?;
        create_project_snapshot(&db, empty_snapshot("dated"))?;
        create_project_snapshot(&db, empty_snapshot("legacy"))?;
        db.with_conn(|conn| {
            assert_eq!(
                conn.execute(
                    "UPDATE project_snapshot_aux
                     SET payload_json = json_remove(payload_json, '$.rows[0].date_origin')
                     WHERE snapshot_id = 'legacy' AND scope = 'events'
                       AND json_extract(payload_json, '$.rows[0].date_origin') = 'app-provisional'",
                    [],
                )?,
                1
            );
            conn.execute("UPDATE events SET start_time = 20, date_origin = NULL", [])?;
            Ok(())
        })?;
        for (snapshot, origin) in [("dated", json!("app-provisional")), ("legacy", Value::Null)] {
            let payload =
                canonical_restore_payload(&db, snapshot, snapshot, vec![RestoreScope::Body]);
            apply_project_snapshot_restore(&db, payload)?;
            let rows = db.execute("SELECT * FROM events WHERE id = 'e1'", &[], "get")?;
            assert_eq!(rows[0]["date_origin"], origin, "{snapshot}");
            assert_eq!(rows[0]["start_time"], 12);
            assert_eq!(rows[0]["start_granularity"], "day");
            assert_eq!(rows[0]["precision"], "unknown");
        }
        Ok(())
    }

    #[test]
    fn author_orders_stay_outside_snapshots_and_survive_absent_endpoints() -> anyhow::Result<()> {
        let db = fixture();
        let mut earlier = empty_snapshot("earlier");
        earlier.tree_rows.clear();
        create_project_snapshot(&db, earlier)?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO events (id, project_id) VALUES ('e1', 'p1');
                 INSERT INTO narrative_author_orders
                    (order_id, project_id, before_kind, before_id, after_kind, after_id,
                     semantic_key, created_at)
                 VALUES ('order-only', 'p1', 'scene', 't1', 'event', 'e1', 'key-only', 'now');",
            )?;
            Ok(())
        })?;
        let orders = || db.execute("SELECT * FROM narrative_author_orders", &[], "all");
        let saved = orders()?;
        assert_eq!(saved.len(), 1);
        create_project_snapshot(&db, empty_snapshot("with-endpoints"))?;
        let aux = db.execute(
            "SELECT scope, payload_json FROM project_snapshot_aux WHERE snapshot_id = 'with-endpoints'",
            &[],
            "all",
        )?;
        let captured = serde_json::to_string(&aux)?;
        assert!(captured.contains("events"));
        for value in ["narrative_author_orders", "order-only", "key-only"] {
            assert!(!captured.contains(value), "{value}");
        }
        let payload =
            canonical_restore_payload(&db, "restore", "earlier", vec![RestoreScope::Body]);
        apply_project_snapshot_restore(&db, payload)?;
        assert_eq!(orders()?, saved);
        db.with_conn(|conn| {
            for table in ["events", "tree_nodes"] {
                assert!(!conn
                    .prepare(&format!("SELECT 1 FROM {table} WHERE project_id = 'p1'"))?
                    .exists([])?);
            }
            assert!(
                grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(conn)?
            );
            Ok(())
        })?;
        let mut later = empty_snapshot("later");
        later.tree_rows.clear();
        create_project_snapshot(&db, later)
    }

    fn private_plan_snapshot() -> anyhow::Result<Database> {
        // 場面の宣言を消すイベントが混ざらないよう、筋と予定だけの作品にする。
        let db = crate::test_support::current_schema_memory()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id) VALUES ('p1');
                 INSERT INTO plot_threads (id,project_id,name,sort_order) VALUES ('saved','p1','Saved','a');
                 INSERT INTO plot_thread_plans (id,thread_id,note,phase_type,sort_order)
                 VALUES ('private-id','saved','private-note','turn','private-order');",
            )?;
            Ok(())
        })?;
        let mut snapshot = empty_snapshot("private");
        snapshot.tree_rows.clear();
        create_project_snapshot(&db, snapshot)?;
        Ok(db)
    }

    #[test]
    fn plot_thread_plan_snapshot_aux_reads_do_not_publish_plans() -> anyhow::Result<()> {
        use crate::execute::SqlOrigin;
        let db = private_plan_snapshot()?;
        let sql = "SELECT payload_json, json_extract(payload_json, '$.rows[0].note') AS note
                   FROM main.project_snapshot_aux WHERE scope='plot_thread_plans'";
        for rows in [
            db.execute_renderer_profile_egress(sql, &[], "all")?,
            db.execute_renderer(sql, &[], "all")?,
            db.execute_untrusted(SqlOrigin::McpGeneric, sql, &[], "all")?,
        ] {
            assert!(!json!(rows).to_string().contains("private-"));
        }
        Ok(())
    }

    #[test]
    fn plot_thread_plan_snapshot_preview_omits_plans() -> anyhow::Result<()> {
        let db = private_plan_snapshot()?;
        let context = project_snapshot_restore_context(
            &db,
            "p1".into(),
            "private".into(),
            vec![RestoreScope::Body],
        )?;
        assert!(context.aux_rows.iter().any(|r| r.scope == "plot_threads"));
        assert!(!serde_json::to_string(&context)?.contains("private-"));
        Ok(())
    }

    #[test]
    fn plot_thread_plan_snapshot_native_restore_emits_only_project_marker() -> anyhow::Result<()> {
        let db = private_plan_snapshot()?;
        let unchanged =
            canonical_restore_payload(&db, "unchanged", "private", vec![RestoreScope::Body]);
        assert!(apply_project_snapshot_restore(&db, unchanged)?.no_op);
        db.with_conn(|conn| {
            conn.execute("DELETE FROM plot_thread_plans", [])?;
            Ok(())
        })?;
        let request =
            canonical_restore_payload(&db, "restore", "private", vec![RestoreScope::Body]);
        assert!(!apply_project_snapshot_restore(&db, request)?.no_op);
        assert_eq!(
            db.execute(
                "SELECT note, phase_type, sort_order FROM plot_thread_plans",
                &[],
                "all"
            )?,
            [raw(
                json!({"note":"private-note", "phase_type":"turn", "sort_order":"private-order"})
            )]
        );
        let events = db.execute("SELECT * FROM narrative_change_events", &[], "all")?;
        assert_eq!(events.len(), 1);
        let impact = events[0]["structural_impact_json"]
            .as_str()
            .expect("structural marker");
        assert_eq!(
            serde_json::from_str::<Value>(impact)?,
            json!({"event":"project-restored","requiresFullRebuild":true})
        );
        let canonical = db.execute("SELECT payload FROM change_events", &[], "all")?;
        assert_eq!(canonical.len(), 1);
        let serialized = json!([events, canonical]).to_string();
        for field in ["private-", "turn", "phase_type", "sort_order"] {
            assert!(!serialized.contains(field));
        }
        Ok(())
    }

    #[test]
    fn plot_thread_plan_restore_updates_parked_rows_and_keeps_later_additions() -> anyhow::Result<()>
    {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO plot_threads (id, project_id, name, sort_order)
                 VALUES ('saved', 'p1', 'Saved', 'a'), ('foreign', 'p2', 'Other', 'b');
                 INSERT INTO plot_thread_plans (id, thread_id, note, phase_type, sort_order, after_node_id)
                 VALUES ('a','saved','original','turn','a0','t1'), ('b','saved','deleted',NULL,'a1',NULL),
                        ('other','foreign','other',NULL,'a0',NULL);",
            )?;
            Ok(())
        })?;
        create_project_snapshot(&db, empty_snapshot("with-plans"))?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "UPDATE plot_thread_plans SET note='edited', phase_type=NULL, sort_order='z', version=4 WHERE id='a';
                 DELETE FROM plot_thread_plans WHERE id='b';
                 INSERT INTO plot_thread_plans (id,thread_id,note,sort_order) VALUES ('c','saved','later','a2');
                 CREATE TRIGGER keep_parked BEFORE INSERT ON plot_thread_plans WHEN NEW.id='a'
                 BEGIN SELECT RAISE(ABORT, 'replaced physical row'); END;",
            )?;
            Ok(())
        })?;
        let request =
            || canonical_restore_payload(&db, "restore", "with-plans", vec![RestoreScope::Body]);
        let payload = request();
        let mut missing = request();
        missing
            .inserts
            .retain(|i| i.table.as_str() != "plot_threads");
        assert!(apply_project_snapshot_restore(&db, missing)
            .unwrap_err()
            .to_string()
            .contains("omits owned snapshot rows"));
        let mut forged = request();
        forged.inserts.push(SnapshotInsertPlan {
            table: SnapshotRestoreTable::PlotThreadPlans,
            mode: SnapshotInsertMode::Replace,
            row: raw(json!({"id":"a", "note":"changed"})),
        });
        assert!(apply_project_snapshot_restore(&db, forged).is_err());
        assert!(!apply_project_snapshot_restore(&db, payload)?.no_op);
        assert_eq!(json!(db.execute(
            "SELECT id, note, phase_type, sort_order, after_node_id FROM plot_thread_plans ORDER BY id", &[], "all",
        )?), json!([
            {"id":"a","note":"original","phase_type":"turn","sort_order":"a0","after_node_id":"t1"},
            {"id":"b","note":"deleted","phase_type":null,"sort_order":"a1","after_node_id":null},
            {"id":"c","note":"later","phase_type":null,"sort_order":"a2","after_node_id":null},
            {"id":"other","note":"other","phase_type":null,"sort_order":"a0","after_node_id":null}
        ]));
        Ok(())
    }

    #[test]
    fn plot_thread_plan_restore_refuses_an_id_now_owned_by_another_project() -> anyhow::Result<()> {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO plot_threads (id, project_id, name, sort_order)
                 VALUES ('saved','p1','Saved','a'), ('foreign','p2','Other','b');
                 INSERT INTO plot_thread_plans (id,thread_id,sort_order) VALUES ('a','saved','a0');",
            )?;
            Ok(())
        })?;
        create_project_snapshot(&db, empty_snapshot("collision"))?;
        db.with_conn(|conn| {
            conn.execute("UPDATE plot_thread_plans SET thread_id='foreign'", [])?;
            Ok(())
        })?;
        let request = canonical_restore_payload(&db, "restore", "collision", vec![RestoreScope::Body]);
        assert!(apply_project_snapshot_restore(&db, request)
            .unwrap_err()
            .to_string()
            .contains("not parked for this project"));
        assert_eq!(
            db.execute("SELECT thread_id FROM plot_thread_plans", &[], "all")?,
            [raw(json!({"thread_id":"foreign"}))]
        );
        Ok(())
    }

    fn restore_with_plot_thread_plan(
        scope: RestoreScope,
        plan: Option<(&str, &str)>,
        expected_loss: Option<i64>,
    ) -> anyhow::Result<Vec<RawRow>> {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO plot_threads (id, project_id, name, sort_order)
                 VALUES ('saved', 'p1', 'Saved', 'a')",
                [],
            )?;
            Ok(())
        })?;
        create_project_snapshot(&db, empty_snapshot("before-plan"))?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "DELETE FROM project_snapshot_aux WHERE snapshot_id='before-plan' AND scope='plot_thread_plans';
                 INSERT INTO plot_threads (id, project_id, name, sort_order)
                 VALUES ('later', 'p1', 'Later', 'b');
                 INSERT INTO tree_nodes (id, project_id, node_type, sort_order)
                 VALUES ('later-scene', 'p1', 'scene', 'b');
                 UPDATE labels SET name = 'Changed' WHERE id = 'l1';",
            )?;
            if let Some((thread_id, after_node_id)) = plan {
                conn.execute(
                    "INSERT INTO plot_thread_plans (id, thread_id, after_node_id, note, sort_order)
                     VALUES ('plan', ?1, ?2, 'Note', 'a')",
                    [thread_id, after_node_id],
                )?;
            }
            Ok(())
        })?;
        let preview =
            project_snapshot_restore_context(&db, "p1".into(), "before-plan".into(), vec![scope])?;
        let payload = canonical_restore_payload(&db, "restore", "before-plan", vec![scope]);
        let restored = apply_project_snapshot_restore(&db, payload)?;
        assert!(!restored.no_op);
        assert_eq!(restored.dropped, preview.loss_notices);
        assert_eq!(
            restored
                .dropped
                .iter()
                .find(|notice| notice.kind == "plot_thread_plans")
                .map(|notice| notice.count),
            expected_loss
        );
        db.execute(
            "SELECT id, thread_id, after_node_id, note FROM plot_thread_plans",
            &[],
            "all",
        )
    }

    #[test]
    fn restore_links_keeps_plot_thread_plan_and_scene() -> anyhow::Result<()> {
        assert_eq!(
            restore_with_plot_thread_plan(RestoreScope::Body, Some(("saved", "t1")), None)?,
            [raw(json!({
                "id": "plan", "thread_id": "saved", "after_node_id": "t1", "note": "Note"
            }))]
        );
        Ok(())
    }

    #[test]
    fn restore_links_clears_plot_thread_plan_position_for_missing_scene() -> anyhow::Result<()> {
        assert_eq!(
            restore_with_plot_thread_plan(
                RestoreScope::Body,
                Some(("saved", "later-scene")),
                None,
            )?,
            [raw(json!({
                "id": "plan", "thread_id": "saved", "after_node_id": null, "note": "Note"
            }))]
        );
        Ok(())
    }

    #[test]
    fn restore_links_removes_plot_thread_plan_for_missing_thread() -> anyhow::Result<()> {
        let rows =
            restore_with_plot_thread_plan(RestoreScope::Body, Some(("later", "t1")), Some(1))?;
        assert!(rows.is_empty());
        Ok(())
    }

    #[test]
    fn restore_links_omits_plot_thread_plan_notice_without_plans() -> anyhow::Result<()> {
        assert!(restore_with_plot_thread_plan(RestoreScope::Body, None, None)?.is_empty());
        Ok(())
    }

    #[test]
    fn restore_links_leaves_plot_thread_plan_untouched_without_body() -> anyhow::Result<()> {
        assert_eq!(
            restore_with_plot_thread_plan(
                RestoreScope::Labels,
                Some(("later", "later-scene")),
                None,
            )?,
            [raw(json!({
                "id": "plan", "thread_id": "later", "after_node_id": "later-scene", "note": "Note"
            }))]
        );
        Ok(())
    }

    #[test]
    fn body_restore_clears_an_author_reveal_scene_missing_from_the_snapshot() -> anyhow::Result<()> {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO events (id, project_id, title, author_reveal_scene_id)
                 VALUES ('e1', 'p1', 'Event', 't1')",
                [],
            )?;
            Ok(())
        })?;
        // 出来事は DB から採取されるが、木の写しには参照先の t1 がない。
        let mut snapshot = empty_snapshot("s-author");
        snapshot.tree_rows.clear();
        create_project_snapshot(&db, snapshot)?;
        let scopes = vec![RestoreScope::Body];
        let preview =
            project_snapshot_restore_context(&db, "p1".into(), "s-author".into(), scopes.clone())?;
        let payload = canonical_restore_payload(&db, "restore-author", "s-author", scopes);
        let restored = apply_project_snapshot_restore(&db, payload)?;
        assert_eq!(restored.dropped, preview.loss_notices);
        assert!(restored.dropped.contains(&LossNotice {
            kind: "event_reveal_scene".into(),
            count: 1,
        }));
        db.with_conn(|conn| {
            let scene: Option<String> = conn.query_row(
                "SELECT author_reveal_scene_id FROM events WHERE id = 'e1'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(scene, None);
            assert!(!conn.prepare("PRAGMA foreign_key_check(events)")?.exists([])?);
            Ok(())
        })
    }

    #[test]
    fn body_restore_assigns_scene_event_a_fresh_incarnation() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO events
                    (id, project_id, title, ordinal, created_at, updated_at)
                 VALUES ('e1', 'p1', 'Event', 'a0', datetime('now'), datetime('now'));
                 INSERT INTO scene_events (scene_id, event_id, incarnation_token)
                 VALUES ('t1', 'e1', 'captured-incarnation');",
            )?;
            Ok(())
        })
        .expect("seed scene-event incarnation");
        create_project_snapshot(&db, empty_snapshot("s-scene-event"))
            .expect("create scene-event snapshot");

        let mut first = canonical_restore_payload(
            &db,
            "restore-scene-event",
            "s-scene-event",
            vec![RestoreScope::Body],
        );
        first
            .inserts
            .iter_mut()
            .find(|insert| insert.table == SnapshotRestoreTable::SceneEvents)
            .expect("scene-event insert")
            .row
            .insert(
                "incarnation_token".to_string(),
                Value::String("renderer-first-token".to_string()),
            );
        let mut retry = first.clone();
        retry.session_id = "snapshot-session-after-restart".to_string();
        retry
            .inserts
            .iter_mut()
            .find(|insert| insert.table == SnapshotRestoreTable::SceneEvents)
            .expect("scene-event retry insert")
            .row
            .insert(
                "incarnation_token".to_string(),
                Value::String("renderer-retry-token".to_string()),
            );
        let first_result =
            apply_project_snapshot_restore(&db, first).expect("restore scene-event snapshot");
        let retry_result =
            apply_project_snapshot_restore(&db, retry).expect("retry scene-event snapshot");
        assert_eq!(retry_result, first_result);

        db.with_conn(|conn| {
            let token: String = conn.query_row(
                "SELECT incarnation_token FROM scene_events
                  WHERE scene_id = 't1' AND event_id = 'e1'",
                [],
                |row| row.get(0),
            )?;
            assert!(!token.is_empty());
            assert_ne!(token, "captured-incarnation");
            assert_ne!(token, "renderer-first-token");
            assert_ne!(token, "renderer-retry-token");
            let feed_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM narrative_change_transactions
                  WHERE request_id = 'restore-scene-event'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(
                feed_count, 1,
                "retry must not append a second Feed transaction"
            );
            Ok(())
        })
        .expect("verify fresh scene-event incarnation");
    }

    #[test]
    fn body_restore_advances_calendar_generation_past_the_live_version() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO project_calendar
                    (project_id, days_per_year, season_boundaries, version)
                 VALUES ('p1', 400, '[]', 2)",
                [],
            )?;
            Ok(())
        })
        .expect("seed snapshot calendar");
        create_project_snapshot(&db, empty_snapshot("s-calendar"))
            .expect("create calendar snapshot");
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE project_calendar
                    SET days_per_year = 999, version = 8
                  WHERE project_id = 'p1'",
                [],
            )?;
            Ok(())
        })
        .expect("advance live calendar");

        let first_payload = canonical_restore_payload(
            &db,
            "restore-calendar-first",
            "s-calendar",
            vec![RestoreScope::Body],
        );
        let mut malformed_payload = first_payload.clone();
        malformed_payload.request_id = "restore-calendar-second".to_string();
        apply_project_snapshot_restore(&db, first_payload).expect("restore body calendar");

        db.with_conn(|conn| {
            let (days_per_year, version, updated_at): (i64, i64, String) = conn.query_row(
                "SELECT days_per_year, version, updated_at
                   FROM project_calendar
                  WHERE project_id = 'p1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
            assert_eq!(days_per_year, 400);
            assert_eq!(version, 9);
            assert_ne!(updated_at, "2000-01-01T00:00:00.000Z");
            let recorded: (String, String, Option<i64>, Option<i64>, String, String) = conn
                .query_row(
                    "SELECT object_key_json, mutation_kind, before_version,
                        after_version, before_digest, after_digest
                   FROM narrative_change_events
                  WHERE project_id = 'p1'
                    AND object_key_json LIKE '%\"kind\":\"project\"%'",
                    [],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                            row.get(5)?,
                        ))
                    },
                )?;
            assert_eq!(
                serde_json::from_str::<Value>(&recorded.0)?,
                json!({ "kind": "project", "projectId": "p1" })
            );
            assert_eq!(recorded.1, "update");
            assert_eq!((recorded.2, recorded.3), (None, None));
            assert_ne!(recorded.4, recorded.5);
            let structural: String = conn.query_row(
                "SELECT structural_impact_json
                   FROM narrative_change_events
                  WHERE project_id = 'p1'
                    AND object_key_json LIKE '%\"kind\":\"project\"%'",
                [],
                |row| row.get(0),
            )?;
            let structural: Value = serde_json::from_str(&structural)?;
            assert_eq!(structural["event"], "project-restored");
            assert_eq!(structural["requiresFullRebuild"], true);
            let stale_write = conn.execute(
                "UPDATE project_calendar
                    SET days_per_year = 401, version = version + 1
                  WHERE project_id = 'p1' AND version = 2",
                [],
            )?;
            assert_eq!(stale_write, 0);
            let stale_live_write = conn.execute(
                "UPDATE project_calendar
                    SET days_per_year = 402, version = version + 1
                  WHERE project_id = 'p1' AND version = 8",
                [],
            )?;
            assert_eq!(stale_live_write, 0);
            Ok(())
        })
        .expect("verify restored calendar generation");

        db.with_conn(|conn| {
            let payload_json: String = conn.query_row(
                "SELECT payload_json FROM project_snapshot_aux
                  WHERE snapshot_id = 's-calendar' AND scope = 'project_calendar'",
                [],
                |row| row.get(0),
            )?;
            let mut snapshot_payload: Value = serde_json::from_str(&payload_json)?;
            snapshot_payload["rows"][0]["version"] = json!("not-an-integer");
            conn.execute(
                "UPDATE project_snapshot_aux SET payload_json = ?1
                  WHERE snapshot_id = 's-calendar' AND scope = 'project_calendar'",
                params![snapshot_payload.to_string()],
            )?;
            Ok(())
        })
        .expect("corrupt snapshot calendar version");
        let malformed_restore = apply_project_snapshot_restore(&db, malformed_payload);
        assert!(malformed_restore.is_err());
        db.with_conn(|conn| {
            let (days_per_year, version): (i64, i64) = conn.query_row(
                "SELECT days_per_year, version FROM project_calendar WHERE project_id = 'p1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!((days_per_year, version), (400, 9));
            Ok(())
        })
        .expect("malformed restore leaves live calendar untouched");
    }

    #[test]
    fn body_restore_preserves_only_this_projects_live_map_reference() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO map_boards (id, project_id, title)
                 VALUES ('b1', 'p1', 'One'), ('b2', 'p2', 'Two')",
                [],
            )?;
            conn.execute(
                "INSERT INTO map_node_positions
                    (id, board_id, node_ref_type, tree_node_id, x, y)
                 VALUES ('m1', 'b1', 'scene', 't1', 1, 2),
                        ('m2', 'b2', 'scene', 't2', 3, 4)",
                [],
            )?;
            Ok(())
        })
        .expect("seed maps");
        create_project_snapshot(&db, empty_snapshot("s-map")).expect("create snapshot");

        apply_project_snapshot_restore(
            &db,
            canonical_restore_payload(&db, "restore-map-body", "s-map", vec![RestoreScope::Body]),
        )
        .expect("restore body");

        db.with_conn(|conn| {
            let project_one_ref: String = conn.query_row(
                "SELECT tree_node_id FROM map_node_positions WHERE id = 'm1'",
                [],
                |row| row.get(0),
            )?;
            let project_two_ref: String = conn.query_row(
                "SELECT tree_node_id FROM map_node_positions WHERE id = 'm2'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(project_one_ref, "t1");
            assert_eq!(project_two_ref, "t2");
            Ok(())
        })
        .expect("read map references");
    }

    #[test]
    fn restore_plan_cannot_rebind_a_snapshot_child_to_another_project() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO map_boards (id, project_id, title)
                 VALUES ('b1', 'p1', 'One'), ('b2', 'p2', 'Two')",
                [],
            )?;
            conn.execute(
                "INSERT INTO map_stickies (id, board_id, title)
                 VALUES ('sticky-1', 'b1', 'Owned')",
                [],
            )?;
            Ok(())
        })
        .expect("seed map child ownership");
        create_project_snapshot(&db, empty_snapshot("s-map-scope")).expect("capture map snapshot");

        let mut payload = canonical_restore_payload(
            &db,
            "restore-map-xproj",
            "s-map-scope",
            vec![RestoreScope::Map],
        );
        payload
            .inserts
            .iter_mut()
            .find(|insert| {
                insert.table == SnapshotRestoreTable::MapStickies
                    && insert.row.get("id").and_then(Value::as_str) == Some("sticky-1")
            })
            .expect("captured sticky plan")
            .row
            .insert("board_id".to_string(), Value::String("b2".to_string()));
        let error = apply_project_snapshot_restore(&db, payload)
            .expect_err("snapshot child must remain in the owned project");
        assert!(error
            .to_string()
            .contains("does not match the owned snapshot"));

        db.with_conn(|conn| {
            let board_id: String = conn.query_row(
                "SELECT board_id FROM map_stickies WHERE id = 'sticky-1'",
                [],
                |row| row.get(0),
            )?;
            let receipt_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM idempotency_requests
                  WHERE domain = 'project_snapshot_restore'
                    AND request_id = 'restore-map-xproj'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(board_id, "b1");
            assert_eq!(receipt_count, 0);
            Ok(())
        })
        .expect("verify cross-project plan rollback");
    }

    #[test]
    fn owner_scope_restore_preserves_editor_stickies_without_map_scope() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_types (id, project_id, slug, label)
                 VALUES ('type-review-character', 'p1', 'review-character', 'Review Character')",
                [],
            )?;
            conn.execute(
                "INSERT INTO codex_entries (id, project_id, type, name)
                 VALUES ('cx1', 'p1', 'review-character', 'Hero')",
                [],
            )?;
            conn.execute(
                "INSERT INTO codex_entry_phases (id, entry_id, label)
                 VALUES ('phase1', 'cx1', 'Older')",
                [],
            )?;
            conn.execute(
                "INSERT INTO snippets (id, project_id, title)
                 VALUES ('snippet1', 'p1', 'A note')",
                [],
            )?;
            conn.execute(
                "INSERT INTO events (id, project_id, title, ordinal, precision, kind)
                 VALUES ('event1', 'p1', 'Arrival', 'a0', 'exact', 'generic')",
                [],
            )?;
            conn.execute(
                "INSERT INTO editor_stickies
                    (id, project_id, document_key, tree_node_id)
                 VALUES ('sticky-tree', 'p1', 'tree: t1', 't1')",
                [],
            )?;
            conn.execute(
                "INSERT INTO editor_stickies
                    (id, project_id, document_key, codex_entry_id, phase_id)
                 VALUES ('sticky-codex', 'p1', 'codex: cx1', 'cx1', 'phase1')",
                [],
            )?;
            conn.execute(
                "INSERT INTO editor_stickies
                    (id, project_id, document_key, snippet_id)
                 VALUES ('sticky-snippet', 'p1', 'snippet: snippet1', 'snippet1')",
                [],
            )?;
            conn.execute(
                "INSERT INTO editor_stickies
                    (id, project_id, document_key, chronicle_event_id)
                 VALUES ('sticky-event', 'p1', 'chronicle-event: event1', 'event1')",
                [],
            )?;
            Ok(())
        })
        .expect("seed editor sticky owners");

        let mut snapshot = empty_snapshot("s-sticky-owners");
        snapshot.codex_rows.push(raw(json!({
            "snapshot_id": "s-sticky-owners",
            "entry_id": "cx1",
            "type": "review-character",
            "name": "Hero",
            "parent_id": null,
            "aliases": null,
            "excluded_aliases": null,
            "summary": null,
            "icon": null,
            "context_mode": "mentioned",
            "children_budget": "compact",
            "notes": null,
            "body_version_id": null,
            "created_at": "2026-07-30T00:00:00.000Z",
            "updated_at": "2026-07-30T00:00:00.000Z"
        })));
        snapshot.snippet_rows.push(raw(json!({
            "snapshot_id": "s-sticky-owners",
            "snippet_id": "snippet1",
            "title": "A note",
            "scene_id": null,
            "source_chat_message_id": null,
            "body_version_id": null,
            "created_at": "2026-07-30T00:00:00.000Z",
            "updated_at": "2026-07-30T00:00:00.000Z"
        })));
        create_project_snapshot(&db, snapshot).expect("create sticky owner snapshot");

        apply_project_snapshot_restore(
            &db,
            canonical_restore_payload(
                &db,
                "restore-sticky-body",
                "s-sticky-owners",
                vec![RestoreScope::Body],
            ),
        )
        .expect("restore body without map");

        apply_project_snapshot_restore(
            &db,
            canonical_restore_payload(
                &db,
                "restore-sticky-codex",
                "s-sticky-owners",
                vec![RestoreScope::Codex],
            ),
        )
        .expect("restore codex without map");

        apply_project_snapshot_restore(
            &db,
            canonical_restore_payload(
                &db,
                "restore-sticky-snippet",
                "s-sticky-owners",
                vec![RestoreScope::Snippet],
            ),
        )
        .expect("restore snippet without map");

        db.with_conn(|conn| {
            let ids = query_strings(
                conn,
                "SELECT id FROM editor_stickies WHERE project_id = 'p1' ORDER BY id",
                &[],
            )?;
            assert_eq!(
                ids,
                vec![
                    "sticky-codex".to_string(),
                    "sticky-event".to_string(),
                    "sticky-snippet".to_string(),
                    "sticky-tree".to_string(),
                ]
            );
            Ok(())
        })
        .expect("read restored editor stickies");
    }

    #[test]
    fn parked_editor_sticky_with_missing_owner_is_skipped() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO editor_stickies
                    (id, project_id, document_key, tree_node_id)
                 VALUES ('sticky-missing-owner', 'p1', 'tree: t1', 't1')",
                [],
            )?;
            Ok(())
        })
        .expect("seed editor sticky");
        let mut snapshot = empty_snapshot("s-missing-owner");
        snapshot.tree_rows.clear();
        create_project_snapshot(&db, snapshot).expect("create missing-owner snapshot");

        apply_project_snapshot_restore(
            &db,
            ApplyProjectSnapshotRestorePayload {
                request_id: "restore-missing-owner".to_string(),
                session_id: "test-session".to_string(),
                project_id: "p1".to_string(),
                snapshot_id: "s-missing-owner".to_string(),
                scopes: vec![RestoreScope::Body],
                inserts: Vec::new(),
            },
        )
        .expect("restore body without rebuilding owner");

        db.with_conn(|conn| {
            let count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM editor_stickies WHERE id = 'sticky-missing-owner'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(count, 0);
            Ok(())
        })
        .expect("verify missing-owner sticky was skipped");
    }

    #[test]
    fn restore_context_rejects_a_foreign_snapshot() {
        let db = fixture();
        create_project_snapshot(&db, empty_snapshot("s-foreign")).expect("create snapshot");
        assert!(project_snapshot_restore_context(
            &db,
            "p2".to_string(),
            "s-foreign".to_string(),
            vec![RestoreScope::Body],
        )
        .is_err());
    }

    #[test]
    fn restore_emits_one_ordered_feed_transaction_and_replays_without_duplicates() {
        let db = fixture();
        create_project_snapshot(&db, empty_snapshot("s-feed")).expect("create snapshot");
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET title = 'Live title' WHERE id = 't1'",
                [],
            )?;
            conn.execute(
                "UPDATE labels SET name = 'Live label', color = '#abcdef' WHERE id = 'l1'",
                [],
            )?;
            Ok(())
        })
        .expect("mutate live state after snapshot");
        let payload = canonical_restore_payload(
            &db,
            "restore-feed",
            "s-feed",
            vec![RestoreScope::Labels, RestoreScope::Body],
        );
        let mut replay = payload.clone();
        replay.session_id = "snapshot-session-after-restart".to_string();
        apply_project_snapshot_restore(&db, payload).expect("first restore");
        apply_project_snapshot_restore(&db, replay).expect("idempotent replay");

        db.with_conn(|conn| {
            let transactions: i64 = conn.query_row(
                "SELECT COUNT(*) FROM narrative_change_transactions
                  WHERE project_id = 'p1' AND source_domain = 'project.snapshot.restore'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(transactions, 1);
            let origin: String = conn.query_row(
                "SELECT origin FROM narrative_change_transactions
                  WHERE project_id = 'p1' AND source_domain = 'project.snapshot.restore'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(origin, "restore");
            let mut statement = conn.prepare(
                "SELECT object_key_json, event_ordinal, mutation_kind,
                        before_digest, after_digest, changed_paths_json
                   FROM narrative_change_events
                  WHERE project_id = 'p1'
                  ORDER BY event_ordinal",
            )?;
            let events = statement
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, Option<String>>(4)?,
                        row.get::<_, String>(5)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            assert_eq!(events.len(), 2);
            let object_key = serde_json::from_str::<Value>(&events[0].0).expect("object key");
            assert_eq!(
                object_key,
                json!({
                    "kind": "project",
                    "projectId": "p1",
                })
            );
            assert_eq!(events[0].1, 0);
            assert_eq!(events[0].2, "update");
            assert!(events[0].3.is_some(), "before digest must be recorded");
            assert!(events[0].4.is_some(), "after digest must be recorded");
            assert_ne!(events[0].3, events[0].4);
            assert_eq!(events[0].5, "[\"/\"]");

            let structural: Value = conn
                .query_row(
                    "SELECT structural_impact_json FROM narrative_change_events
                  WHERE project_id = 'p1' LIMIT 1",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .map(|raw| serde_json::from_str(&raw))??;
            assert_eq!(structural["event"], "project-restored");
            assert_eq!(structural["requiresFullRebuild"], true);
            let foreign_events: i64 = conn.query_row(
                "SELECT COUNT(*) FROM narrative_change_events
                  WHERE object_key_json LIKE '%t2%' OR object_key_json LIKE '%l2%'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(foreign_events, 0);

            // Gate C2 Lane A/N: a real Restore mints exactly one Semantic
            // Epoch, even though `apply_project_snapshot_restore` above was
            // called twice -- the second call is the idempotent replay,
            // which short-circuits on the stored response before ever
            // reaching the epoch-rotation call.
            let epochs: Vec<(i64, String, Option<String>)> = {
                let mut statement = conn.prepare(
                    "SELECT epoch_number, reason, triggered_by_change_event_uid
                       FROM narrative_semantic_epochs
                      WHERE project_id = 'p1'
                      ORDER BY epoch_number ASC",
                )?;
                let rows = statement
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                rows
            };
            assert_eq!(
                epochs.len(),
                1,
                "the idempotent replay must not mint a second Epoch: {epochs:?}"
            );
            assert_eq!(epochs[0].0, 0);
            assert_eq!(epochs[0].1, "restore");
            assert!(
                epochs[0].2.is_some(),
                "the Epoch must record the triggering change event uid"
            );
            Ok(())
        })
        .expect("inspect restore Feed");
    }

    #[test]
    fn net_no_op_restore_persists_only_its_retry_receipt() {
        let db = fixture();
        create_project_snapshot(&db, empty_snapshot("s-no-op"))
            .expect("create unchanged label snapshot");
        let payload =
            canonical_restore_payload(&db, "restore-no-op", "s-no-op", vec![RestoreScope::Labels]);
        let mut retry = payload.clone();
        retry.session_id = "snapshot-no-op-after-restart".to_string();
        let first = apply_project_snapshot_restore(&db, payload).expect("first no-op restore");
        let replay = apply_project_snapshot_restore(&db, retry).expect("replay no-op restore");
        assert_eq!(replay, first);
        assert!(first.no_op);
        assert_eq!(first.canonical_sequence, 0);
        assert_eq!(first.change_event_uid, None);
        assert_eq!(first.maintenance_transaction_id, None);

        db.with_conn(|conn| {
            for table in [
                "change_events",
                "narrative_change_transactions",
                "narrative_change_events",
                "narrative_semantic_epochs",
            ] {
                assert_eq!(
                    conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                        row.get::<_, i64>(0)
                    })?,
                    0,
                    "no-op restore created history in {table}"
                );
            }
            let receipt_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM idempotency_requests
                  WHERE domain = 'project_snapshot_restore'
                    AND request_id = 'restore-no-op'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(receipt_count, 1);
            Ok(())
        })
        .expect("inspect no-op restore receipt");
    }

    #[test]
    fn label_restore_does_not_report_a_non_scene_tree_node_as_a_scene() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO tree_nodes
                    (id, project_id, node_type, title, sort_order)
                 VALUES ('note-1', 'p1', 'note', 'Note', 'b')",
                [],
            )?;
            conn.execute(
                "INSERT INTO tree_node_labels (node_id, label_id)
                 VALUES ('note-1', 'l1')",
                [],
            )?;
            Ok(())
        })
        .expect("seed labeled note");
        create_project_snapshot(&db, empty_snapshot("s-note-label"))
            .expect("create note label snapshot");
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM tree_node_labels
                  WHERE node_id = 'note-1' AND label_id = 'l1'",
                [],
            )?;
            Ok(())
        })
        .expect("remove live note label");

        apply_project_snapshot_restore(
            &db,
            canonical_restore_payload(
                &db,
                "restore-note-label",
                "s-note-label",
                vec![RestoreScope::Labels],
            ),
        )
        .expect("restore note label");

        db.with_conn(|conn| {
            let keys = query_strings(
                conn,
                "SELECT object_key_json
                   FROM narrative_change_events
                  WHERE project_id = 'p1'
                  ORDER BY event_ordinal",
                &[],
            )?;
            assert!(keys.iter().any(|key| {
                serde_json::from_str::<Value>(key).ok()
                    == Some(json!({ "kind": "project", "projectId": "p1" }))
            }));
            assert!(!keys.iter().any(|key| {
                serde_json::from_str::<Value>(key).ok()
                    == Some(json!({ "kind": "scene", "sceneId": "note-1" }))
            }));
            Ok(())
        })
        .expect("inspect note label Feed object key");
    }

    #[test]
    fn feed_failure_rolls_back_snapshot_restore_domain_and_canonical_event() {
        let db = fixture();
        create_project_snapshot(&db, empty_snapshot("s-feed-failure")).expect("create snapshot");
        db.with_conn(|conn| {
            conn.execute("UPDATE labels SET name = 'Live label' WHERE id = 'l1'", [])?;
            conn.execute_batch(
                "CREATE TRIGGER reject_snapshot_feed
                 BEFORE INSERT ON narrative_change_events
                 BEGIN
                   SELECT RAISE(ABORT, 'forced snapshot feed failure');
                 END;",
            )?;
            Ok(())
        })
        .expect("install failure trigger");
        let error = apply_project_snapshot_restore(
            &db,
            canonical_restore_payload(
                &db,
                "restore-feed-failure",
                "s-feed-failure",
                vec![RestoreScope::Labels],
            ),
        )
        .expect_err("Feed failure must abort restore");
        assert!(error.to_string().contains("forced snapshot feed failure"));
        db.with_conn(|conn| {
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM labels
                      WHERE id = 'l1' AND project_id = 'p1' AND name = 'Live label'",
                    [],
                    |row| row.get::<_, i64>(0),
                )?,
                1
            );
            for table in [
                "change_events",
                "narrative_change_transactions",
                "narrative_change_events",
                "idempotency_requests",
            ] {
                assert_eq!(
                    conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                        row.get::<_, i64>(0)
                    })?,
                    0,
                    "partial restore state remains in {table}"
                );
            }
            Ok(())
        })
        .expect("inspect rollback");
    }

    #[test]
    fn restore_rejects_same_snapshot_key_with_tampered_content() {
        let db = fixture();
        create_project_snapshot(&db, empty_snapshot("s-tampered-content"))
            .expect("create snapshot");
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET title = 'Live title' WHERE id = 't1'",
                [],
            )?;
            Ok(())
        })
        .expect("change live title");

        let mut payload = canonical_restore_payload(
            &db,
            "restore-tampered-content",
            "s-tampered-content",
            vec![RestoreScope::Body],
        );
        payload
            .inserts
            .iter_mut()
            .find(|insert| insert.table == SnapshotRestoreTable::TreeNodes)
            .expect("canonical tree row")
            .row
            .insert(
                "title".to_string(),
                Value::String("Injected title".to_string()),
            );
        let error = apply_project_snapshot_restore(&db, payload)
            .expect_err("same-key content injection must be rejected");
        assert!(error
            .to_string()
            .contains("does not match the owned snapshot"));

        db.with_conn(|conn| {
            let title: String =
                conn.query_row("SELECT title FROM tree_nodes WHERE id = 't1'", [], |row| {
                    row.get(0)
                })?;
            assert_eq!(
                title, "Live title",
                "failed validation must not wipe live data"
            );
            Ok(())
        })
        .expect("verify rollback");
    }

    #[test]
    fn restore_rejects_omitted_snapshot_rows_before_wiping_live_data() {
        let db = fixture();
        create_project_snapshot(&db, empty_snapshot("s-omitted-row")).expect("create snapshot");
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET title = 'Live title' WHERE id = 't1'",
                [],
            )?;
            Ok(())
        })
        .expect("change live title");

        let error = apply_project_snapshot_restore(
            &db,
            ApplyProjectSnapshotRestorePayload {
                request_id: "restore-omitted-row".to_string(),
                session_id: "test-session".to_string(),
                project_id: "p1".to_string(),
                snapshot_id: "s-omitted-row".to_string(),
                scopes: vec![RestoreScope::Body],
                inserts: Vec::new(),
            },
        )
        .expect_err("incomplete restore plan must be rejected");
        assert!(error.to_string().contains("omits owned snapshot rows"));

        db.with_conn(|conn| {
            let title: String =
                conn.query_row("SELECT title FROM tree_nodes WHERE id = 't1'", [], |row| {
                    row.get(0)
                })?;
            assert_eq!(
                title, "Live title",
                "failed validation must not wipe live data"
            );
            Ok(())
        })
        .expect("verify rollback");
    }

    #[test]
    fn restore_entrypoint_appends_body_snapshots_for_all_kinds_at_one_canonical_tail() {
        let db = fixture();
        seed_all_body_kinds_snapshot(&db, "s-body-kinds");
        let payload = canonical_restore_payload(
            &db,
            "restore-body-kinds",
            "s-body-kinds",
            vec![
                RestoreScope::Body,
                RestoreScope::Codex,
                RestoreScope::Snippet,
            ],
        );

        let result = apply_project_snapshot_restore(&db, payload.clone())
            .expect("restore all body kinds through the public entrypoint");
        assert!(!result.no_op);
        let event_uid = result
            .change_event_uid
            .clone()
            .expect("restore must append a canonical change event");

        db.with_conn(|conn| {
            let tail: (i64, i64) = conn.query_row(
                "SELECT sequence, timestamp
                   FROM change_events
                  WHERE project_id = 'p1' AND event_uid = ?1",
                params![event_uid],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(result.canonical_sequence, tail.0);

            let bodies: (String, String, String) = conn.query_row(
                "SELECT
                    (SELECT content FROM tree_nodes WHERE id = 't1'),
                    (SELECT content FROM codex_entries WHERE id = 'c1'),
                    (SELECT content FROM snippets WHERE id = 's1')",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
            assert_eq!(
                bodies,
                (
                    SNAPSHOT_SCENE_BODY.to_string(),
                    SNAPSHOT_CODEX_BODY.to_string(),
                    SNAPSHOT_SNIPPET_BODY.to_string(),
                )
            );

            let snapshots: Vec<(String, String, String, i64, i64, String)> = conn
                .prepare(
                    "SELECT domain, entity_type, entity_id,
                            anchor_sequence, anchor_timestamp, payload
                       FROM state_snapshots
                      WHERE project_id = 'p1'
                      ORDER BY domain, entity_type, entity_id",
                )?
                .query_map([], |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(snapshots.len(), 3);
            assert_eq!(
                snapshots
                    .iter()
                    .map(|row| (row.0.as_str(), row.1.as_str(), row.2.as_str()))
                    .collect::<Vec<_>>(),
                vec![
                    ("codex", "codex_entry", "c1"),
                    ("editor", "scene", "t1"),
                    ("snippet", "snippet", "s1"),
                ]
            );
            for (_, _, _, anchor_sequence, anchor_timestamp, _) in &snapshots {
                assert_eq!(*anchor_sequence, tail.0);
                assert_eq!(*anchor_timestamp, tail.1);
            }
            assert_eq!(snapshots[0].5, SNAPSHOT_CODEX_BODY);
            assert_eq!(snapshots[1].5, SNAPSHOT_SCENE_BODY);
            assert_eq!(snapshots[2].5, SNAPSHOT_SNIPPET_BODY);
            Ok(())
        })
        .expect("inspect restored body snapshots");

        let mut retry = payload;
        retry.session_id = "restore-body-kinds-after-restart".to_string();
        let retry_result = apply_project_snapshot_restore(&db, retry).expect("idempotent retry");
        assert_eq!(retry_result, result);
        db.with_conn(|conn| {
            let count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM state_snapshots WHERE project_id = 'p1'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(count, 3, "retry must not duplicate body snapshots");
            Ok(())
        })
        .expect("verify idempotent body snapshot retry");
    }

    #[test]
    fn restore_entrypoint_skips_body_snapshots_when_timelapse_is_off() {
        let db = fixture();
        seed_all_body_kinds_snapshot(&db, "s-body-kinds-off");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO project_settings (project_id, key, value)
                 VALUES ('p1', 'timelapse.enabled', 'false')",
                [],
            )?;
            Ok(())
        })
        .expect("disable timelapse for the project");

        let result = apply_project_snapshot_restore(
            &db,
            canonical_restore_payload(
                &db,
                "restore-body-kinds-off",
                "s-body-kinds-off",
                vec![
                    RestoreScope::Body,
                    RestoreScope::Codex,
                    RestoreScope::Snippet,
                ],
            ),
        )
        .expect("restore succeeds with timelapse disabled");
        assert!(!result.no_op);
        db.with_conn(|conn| {
            let count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM state_snapshots WHERE project_id = 'p1'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(count, 0, "timelapse OFF must suppress all body snapshots");
            Ok(())
        })
        .expect("verify timelapse OFF body snapshot suppression");
    }

    #[test]
    fn restore_entrypoint_rolls_back_when_body_snapshot_insert_is_denied() {
        let db = fixture();
        seed_all_body_kinds_snapshot(&db, "s-body-kinds-failure");
        let payload = canonical_restore_payload(
            &db,
            "restore-body-kinds-failure",
            "s-body-kinds-failure",
            vec![
                RestoreScope::Body,
                RestoreScope::Codex,
                RestoreScope::Snippet,
            ],
        );
        db.with_conn_mut(|conn| {
            conn.authorizer(Some(|context: AuthContext<'_>| match context.action {
                AuthAction::Insert {
                    table_name: "state_snapshots",
                    ..
                } => Authorization::Deny,
                _ => Authorization::Allow,
            }))?;
            Ok(())
        })
        .expect("install state snapshot insert authorizer");
        let error = apply_project_snapshot_restore(&db, payload)
            .expect_err("state snapshot insert denial must abort the restore");
        db.with_conn_mut(|conn| {
            conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
            Ok(())
        })
        .expect("remove state snapshot insert authorizer");
        assert!(
            error.to_string().to_lowercase().contains("not authorized"),
            "unexpected authorizer error: {error:#}"
        );

        db.with_conn(|conn| {
            let bodies: (String, String, String) = conn.query_row(
                "SELECT
                    (SELECT content FROM tree_nodes WHERE id = 't1'),
                    (SELECT content FROM codex_entries WHERE id = 'c1'),
                    (SELECT content FROM snippets WHERE id = 's1')",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
            assert_eq!(
                bodies,
                (
                    LIVE_SCENE_BODY.to_string(),
                    LIVE_CODEX_BODY.to_string(),
                    LIVE_SNIPPET_BODY.to_string(),
                )
            );
            for table in [
                "state_snapshots",
                "change_events",
                "narrative_change_transactions",
                "narrative_change_events",
                "narrative_semantic_epochs",
                "idempotency_requests",
            ] {
                let count: i64 =
                    conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                        row.get(0)
                    })?;
                assert_eq!(count, 0, "failed restore left rows in {table}");
            }
            Ok(())
        })
        .expect("verify complete restore rollback");
    }

    use crate::narrative_extraction::scene_body_declaration::test_support::{
        set_raw_declaration_cells_for_test, set_scene_body_declaration_for_test, test_declaration,
    };

    fn declare_scene(db: &Database, project_id: &str, scene_id: &str) {
        db.with_conn_mut(|conn| {
            crate::narrative_extraction::with_immediate_transaction(conn, |conn| {
                let declaration = test_declaration(conn, project_id, scene_id)?;
                set_scene_body_declaration_for_test(conn, &declaration)
            })
        })
        .expect("declare the scene");
    }

    fn declaration_cells(db: &Database, scene_id: &str) -> (Option<String>, Option<String>) {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT body_declaration_json, body_declaration_token
                   FROM narrative_scene_scope_bindings WHERE scene_id = ?1",
                [scene_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("read declaration cells")
    }

    fn v1_columns(db: &Database, scene_id: &str) -> (String, i64, String) {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT scene_incarnation_id, version, source_token
                   FROM narrative_scene_scope_bindings WHERE scene_id = ?1",
                [scene_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?)
        })
        .expect("read v1 columns")
    }

    fn declaration_event_count(db: &Database) -> i64 {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM narrative_change_events
                  WHERE json_extract(object_key_json, '$.kind') = 'scene-body-declaration'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("count declaration events")
    }

    #[test]
    fn project_snapshot_restore_clears_declarations_in_every_scope() {
        for scope in [
            RestoreScope::Body,
            RestoreScope::Codex,
            RestoreScope::Snippet,
            RestoreScope::Labels,
        ] {
            let db = fixture();
            create_project_snapshot(&db, empty_snapshot("s-decl")).expect("create snapshot");
            declare_scene(&db, "p1", "t1");
            declare_scene(&db, "p2", "t2");
            let v1_before = v1_columns(&db, "t1");
            let other_project_before = declaration_cells(&db, "t2");
            assert!(declaration_cells(&db, "t1").0.is_some());

            let payload = canonical_restore_payload(&db, "restore-decl", "s-decl", vec![scope]);
            apply_project_snapshot_restore(&db, payload).expect("restore");

            assert_eq!(
                declaration_cells(&db, "t1"),
                (None, None),
                "the project's declaration survives a {scope:?} restore"
            );
            // The other project's declaration is not this project's to clear.
            assert_eq!(declaration_cells(&db, "t2"), other_project_before);
            assert!(other_project_before.0.is_some());
            let v1_after = v1_columns(&db, "t1");
            if scope == RestoreScope::Body {
                // The Scene rows were replaced, so the binding is recreated:
                // the declaration went with the row (a new incarnation).
                assert_ne!(v1_after.0, v1_before.0, "a new Scene incarnation");
            } else {
                assert_eq!(
                    v1_after.0, v1_before.0,
                    "{scope:?}: the binding row is the same row"
                );
                assert_eq!(
                    (v1_after.1, &v1_after.2),
                    (v1_before.1, &v1_before.2),
                    "{scope:?}: the clear writes no v1 column"
                );
            }
        }
    }

    #[test]
    fn clear_events_are_declaration_kind_events_and_ride_the_restore_transaction() {
        let db = fixture();
        create_project_snapshot(&db, empty_snapshot("s-ride")).expect("create snapshot");
        db.with_conn(|conn| {
            conn.execute("UPDATE labels SET name = 'Renamed' WHERE id = 'l1'", [])?;
            Ok(())
        })
        .expect("change the labels after the snapshot");
        declare_scene(&db, "p1", "t1");
        let events_before = declaration_event_count(&db);

        let payload =
            canonical_restore_payload(&db, "restore-ride", "s-ride", vec![RestoreScope::Labels]);
        let result = apply_project_snapshot_restore(&db, payload).expect("restore labels");
        assert!(!result.no_op);

        assert_eq!(declaration_cells(&db, "t1"), (None, None));
        assert_eq!(declaration_event_count(&db), events_before + 1);
        db.with_conn(|conn| {
            let events: Vec<(String, Option<String>)> = {
                let mut statement = conn.prepare(
                    "SELECT json_extract(e.object_key_json, '$.kind'),
                            json_extract(e.object_key_json, '$.sceneId')
                       FROM narrative_change_transactions t
                       JOIN narrative_change_events e ON e.transaction_id = t.id
                      WHERE t.request_id = 'restore-ride'
                      ORDER BY e.event_ordinal",
                )?;
                let rows = statement
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                rows
            };
            assert!(
                events
                    .iter()
                    .any(|(kind, scene)| kind == "scene-body-declaration"
                        && scene.as_deref() == Some("t1")),
                "the clear is announced in the restore's transaction: {events:?}"
            );
            // The transaction also holds the restore's own kinds, so it is not
            // a declaration-only transaction and keeps dirtying the Indexes.
            assert!(
                events
                    .iter()
                    .any(|(kind, _)| kind != "scene-body-declaration"),
                "{events:?}"
            );
            let origin: String = conn.query_row(
                "SELECT origin FROM narrative_change_transactions
                  WHERE request_id = 'restore-ride'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(origin, "restore");
            Ok(())
        })
        .expect("inspect the restore transaction");
    }

    #[test]
    fn net_no_op_restore_clears_declaration_columns_without_manufacturing_history() {
        let db = fixture();
        create_project_snapshot(&db, empty_snapshot("s-noop-decl")).expect("create snapshot");
        declare_scene(&db, "p1", "t1");
        let history = |db: &Database| -> (i64, i64) {
            db.with_conn(|conn| {
                Ok((
                    conn.query_row("SELECT COUNT(*) FROM narrative_change_events", [], |row| {
                        row.get(0)
                    })?,
                    conn.query_row(
                        "SELECT COUNT(*) FROM narrative_semantic_epochs",
                        [],
                        |row| row.get(0),
                    )?,
                ))
            })
            .expect("count history")
        };
        let history_before = history(&db);

        let payload = canonical_restore_payload(
            &db,
            "restore-noop-decl",
            "s-noop-decl",
            vec![RestoreScope::Labels],
        );
        let result = apply_project_snapshot_restore(&db, payload).expect("no-op restore");
        assert!(result.no_op);

        // The author's declaration still never survives a restore ...
        assert_eq!(declaration_cells(&db, "t1"), (None, None));
        // ... but a declaration alone does not turn a net no-op into a
        // project restore (no project marker, no Epoch rotation).
        assert_eq!(history(&db), history_before);
    }

    #[test]
    fn project_snapshot_restore_clears_corrupted_declaration_rows_without_failing() {
        use rusqlite::types::Value as SqlValue;
        let db = fixture();
        create_project_snapshot(&db, empty_snapshot("s-broken")).expect("create snapshot");
        db.with_conn(|conn| {
            set_raw_declaration_cells_for_test(
                conn,
                "p1",
                "t1",
                SqlValue::Text("{not json".to_string()),
                SqlValue::Null,
            )
        })
        .expect("half-set corrupted row");
        let payload =
            canonical_restore_payload(&db, "restore-broken", "s-broken", vec![RestoreScope::Codex]);
        apply_project_snapshot_restore(&db, payload)
            .expect("a broken row does not stop the restore");
        assert_eq!(declaration_cells(&db, "t1"), (None, None));
    }

    #[test]
    fn snapshot_restore_failure_leaves_declarations_untouched() {
        let db = fixture();
        seed_all_body_kinds_snapshot(&db, "s-decl-failure");
        declare_scene(&db, "p1", "t1");
        let cells_before = declaration_cells(&db, "t1");
        let v1_before = v1_columns(&db, "t1");
        let events_before = declaration_event_count(&db);
        assert!(cells_before.0.is_some());
        let payload = canonical_restore_payload(
            &db,
            "restore-decl-failure",
            "s-decl-failure",
            vec![
                RestoreScope::Body,
                RestoreScope::Codex,
                RestoreScope::Snippet,
            ],
        );
        db.with_conn_mut(|conn| {
            conn.authorizer(Some(|context: AuthContext<'_>| match context.action {
                AuthAction::Insert {
                    table_name: "state_snapshots",
                    ..
                } => Authorization::Deny,
                _ => Authorization::Allow,
            }))?;
            Ok(())
        })
        .expect("install state snapshot insert authorizer");
        apply_project_snapshot_restore(&db, payload)
            .expect_err("state snapshot insert denial must abort the restore");
        db.with_conn_mut(|conn| {
            conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
            Ok(())
        })
        .expect("remove state snapshot insert authorizer");

        // The Body scope's row replacement and the clear rolled back with it.
        assert_eq!(declaration_cells(&db, "t1"), cells_before);
        assert_eq!(v1_columns(&db, "t1"), v1_before);
        assert_eq!(declaration_event_count(&db), events_before);
    }

    /// SDEF/1 A2: a project snapshot body restore rebuilds the bindings as
    /// `unknown` even when the project has a default (R10), and the default
    /// itself is not captured or restored.
    #[test]
    fn sdef_snapshot_body_restore_does_not_inherit_the_project_default() {
        let db = fixture();
        create_project_snapshot(&db, empty_snapshot("s-sdef")).expect("create snapshot");
        crate::narrative_extraction::scene_scope_default_tests::set_main_line_default(&db, "p1");
        let restore =
            canonical_restore_payload(&db, "restore-sdef", "s-sdef", vec![RestoreScope::Body]);
        apply_project_snapshot_restore(&db, restore).expect("restore body");
        assert_eq!(raw_binding(&db, "t1").1, "unknown");
        let default = db
            .with_read_transaction(|conn| {
                crate::narrative_extraction::read_narrative_scope_project_default(conn, "p1")
            })
            .expect("read default");
        assert_eq!(default.version, 1, "the restore keeps the current default");
    }

    /// The chunked ownership question must give, for every key, the answer
    /// the earlier one-row `"<column>" = ?` gave: affinity, NULL and storage
    /// class included. Keys of every storage class are tried against columns
    /// of every affinity, one at a time and in one chunk.
    #[test]
    fn chunked_ownership_equals_per_row() {
        let conn = Connection::open_in_memory().expect("open");
        conn.execute_batch(
            "CREATE TABLE t_int (id INTEGER PRIMARY KEY, project_id TEXT);
             CREATE TABLE t_text (id TEXT PRIMARY KEY, project_id TEXT);
             CREATE TABLE t_num (id NUMERIC PRIMARY KEY, project_id TEXT);
             CREATE TABLE t_real (id REAL PRIMARY KEY, project_id TEXT);
             CREATE TABLE t_none (id PRIMARY KEY, project_id TEXT);
             CREATE TABLE t_blob (id BLOB PRIMARY KEY, project_id TEXT);
             CREATE TABLE t_comp (a TEXT, b INTEGER, project_id TEXT, PRIMARY KEY (a, b));
             CREATE TABLE t_child (id TEXT PRIMARY KEY, parent TEXT);
             INSERT INTO t_int VALUES (1, 'p1'), (2, 'p2'), (3, 'p1');
             INSERT INTO t_text VALUES ('1', 'p1'), ('2', 'p2'), ('a', 'p1'), ('1.0', 'p1'), (' 1', 'p1'), (NULL, 'p1');
             INSERT INTO t_num VALUES (1, 'p1'), (2, 'p2'), (1.5, 'p1');
             INSERT INTO t_real VALUES (1.0, 'p1'), (2.0, 'p2'), (1.5, 'p1');
             INSERT INTO t_none VALUES (1, 'p1'), ('1', 'p1'), (2, 'p2'), (x'31', 'p1'), (1.5, 'p1'), (NULL, 'p1');
             INSERT INTO t_blob VALUES (x'31', 'p1'), (x'32', 'p2'), (1, 'p1'), ('1', 'p1');
             INSERT INTO t_comp VALUES ('a', 1, 'p1'), ('a', 2, 'p2'), ('1', 1, 'p1'), (NULL, 1, 'p1'), ('a', NULL, 'p1');
             INSERT INTO t_child VALUES ('c1', '1'), ('c2', '2'), ('c3', '3');",
        )
        .expect("schema");
        let probes = vec![
            SqlValue::Integer(1),
            SqlValue::Integer(2),
            SqlValue::Integer(3),
            SqlValue::Integer(99),
            SqlValue::Text("1".to_string()),
            SqlValue::Text("2".to_string()),
            SqlValue::Text("3".to_string()),
            SqlValue::Text("1.0".to_string()),
            SqlValue::Text(" 1".to_string()),
            SqlValue::Text("01".to_string()),
            SqlValue::Text("a".to_string()),
            SqlValue::Text("c1".to_string()),
            SqlValue::Text("c2".to_string()),
            SqlValue::Real(1.0),
            SqlValue::Real(1.5),
            SqlValue::Real(2.0),
            SqlValue::Null,
            SqlValue::Blob(b"1".to_vec()),
            SqlValue::Blob(b"2".to_vec()),
        ];

        fn per_row(
            conn: &Connection,
            table: &str,
            keys: &[&str],
            predicate: &str,
            row: &[SqlValue],
        ) -> bool {
            let key_predicate = keys
                .iter()
                .map(|column| format!("\"{column}\" = ?"))
                .collect::<Vec<_>>()
                .join(" AND ");
            let sql = format!(
                "SELECT EXISTS(SELECT 1 FROM \"{table}\" WHERE {key_predicate} AND ({predicate}))"
            );
            let mut values = row.to_vec();
            values.push(SqlValue::Text("p1".to_string()));
            conn.query_row(&sql, params_from_iter(values.iter()), |r| r.get(0))
                .expect("per row")
        }

        let mut owned_seen = 0;
        let mut refused_seen = 0;
        let mut check = |table: &str, keys: &[&str], predicate: &str, rows: Vec<Vec<SqlValue>>| {
            let owned = rows
                .iter()
                .map(|row| per_row(&conn, table, keys, predicate, row))
                .collect::<Vec<_>>();
            owned_seen += owned.iter().filter(|owned| **owned).count();
            refused_seen += owned.iter().filter(|owned| !**owned).count();
            let key_names = keys.iter().map(|key| key.to_string()).collect::<Vec<_>>();
            let chunked = |rows: &[Vec<SqlValue>]| {
                let flat = rows.iter().flatten().cloned().collect::<Vec<_>>();
                first_unowned_row(&conn, table, &key_names, predicate, 1, "p1", &flat)
                    .expect("chunked")
            };
            for (index, row) in rows.iter().enumerate() {
                let alone = chunked(std::slice::from_ref(row));
                assert_eq!(alone.is_none(), owned[index], "{table} {row:?} alone");
            }
            for start in 0..rows.len() {
                let expected = owned[start..].iter().position(|owned| !*owned);
                assert_eq!(chunked(&rows[start..]), expected, "{table} from {start}");
            }
        };

        let single = |probes: &[SqlValue]| {
            probes
                .iter()
                .map(|value| vec![value.clone()])
                .collect::<Vec<_>>()
        };
        for table in ["t_int", "t_text", "t_num", "t_real", "t_none", "t_blob"] {
            check(table, &["id"], "project_id = ?", single(&probes));
        }
        check(
            "t_child",
            &["id"],
            "parent IN (SELECT id FROM t_int WHERE project_id = ?)",
            single(&probes),
        );
        let mut pairs = Vec::new();
        for a in &probes {
            for b in &probes {
                pairs.push(vec![a.clone(), b.clone()]);
            }
        }
        check("t_comp", &["a", "b"], "project_id = ?", pairs);
        assert!(
            owned_seen > 20 && refused_seen > 20,
            "the probe must discriminate"
        );
    }

    /// The only ownership rule with five binds (`authorship_spans`: an OR over
    /// five parents) gives, chunked, the answer the one-row question gave. A
    /// row is owned when any one of its parents belongs to the project.
    #[test]
    fn a_five_bind_predicate_chunked_equals_per_row() {
        let spec = AUX_SPECS
            .iter()
            .find(|spec| spec.table == "authorship_spans")
            .expect("the authorship_spans rule");
        assert_eq!(spec.binds, 5, "the rule this test is about");
        let conn = Connection::open_in_memory().expect("open");
        conn.execute_batch(
            "CREATE TABLE tree_nodes (id TEXT PRIMARY KEY, project_id TEXT);
             CREATE TABLE codex_entries (id TEXT PRIMARY KEY, project_id TEXT);
             CREATE TABLE snippets (id TEXT PRIMARY KEY, project_id TEXT);
             CREATE TABLE codex_detail_values (id TEXT PRIMARY KEY, entry_id TEXT);
             CREATE TABLE map_boards (id TEXT PRIMARY KEY, project_id TEXT);
             CREATE TABLE map_stickies (id TEXT PRIMARY KEY, board_id TEXT);
             CREATE TABLE authorship_spans (
                 id TEXT PRIMARY KEY, node_id TEXT, codex_entry_id TEXT, snippet_id TEXT,
                 detail_value_id TEXT, sticky_id TEXT);
             INSERT INTO tree_nodes VALUES ('n1', 'p1'), ('n2', 'p2');
             INSERT INTO codex_entries VALUES ('c1', 'p1'), ('c2', 'p2');
             INSERT INTO snippets VALUES ('sn1', 'p1'), ('sn2', 'p2');
             INSERT INTO codex_detail_values VALUES ('d1', 'c1'), ('d2', 'c2');
             INSERT INTO map_boards VALUES ('b1', 'p1'), ('b2', 'p2');
             INSERT INTO map_stickies VALUES ('st1', 'b1'), ('st2', 'b2');
             INSERT INTO authorship_spans VALUES
                 ('s1', 'n1', NULL, NULL, NULL, NULL),
                 ('s2', 'n2', NULL, NULL, NULL, NULL),
                 ('s3', NULL, 'c1', NULL, NULL, NULL),
                 ('s4', NULL, 'c2', NULL, NULL, NULL),
                 ('s5', NULL, NULL, 'sn1', NULL, NULL),
                 ('s6', NULL, NULL, 'sn2', NULL, NULL),
                 ('s7', NULL, NULL, NULL, 'd1', NULL),
                 ('s8', NULL, NULL, NULL, 'd2', NULL),
                 ('s9', NULL, NULL, NULL, NULL, 'st1'),
                 ('s10', NULL, NULL, NULL, NULL, 'st2'),
                 ('s11', NULL, NULL, NULL, NULL, NULL),
                 ('s12', 'n1', 'c2', NULL, NULL, NULL),
                 ('s13', 'n2', 'c2', 'sn2', 'd2', 'st2');",
        )
        .expect("schema");

        let per_row = |key: &str| -> bool {
            let sql = format!(
                "SELECT EXISTS(SELECT 1 FROM \"authorship_spans\" WHERE \"id\" = ? AND ({}))",
                spec.predicate
            );
            let mut values = vec![SqlValue::Text(key.to_string())];
            values.extend((0..spec.binds).map(|_| SqlValue::Text("p1".to_string())));
            conn.query_row(&sql, params_from_iter(values.iter()), |r| r.get(0))
                .expect("per row")
        };
        let keys = [
            "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10", "s11", "s12", "s13",
            "nope",
        ];
        let owned = keys.iter().map(|key| per_row(key)).collect::<Vec<_>>();
        assert_eq!(
            owned,
            [
                true, false, true, false, true, false, true, false, true, false, false, true,
                false, false
            ],
            "each of the five parents decides, one that belongs is enough"
        );
        let chunked = |keys: &[&str]| {
            let flat = keys
                .iter()
                .map(|key| SqlValue::Text(key.to_string()))
                .collect::<Vec<_>>();
            first_unowned_row(
                &conn,
                "authorship_spans",
                &["id".to_string()],
                spec.predicate,
                spec.binds,
                "p1",
                &flat,
            )
            .expect("chunked")
        };
        for (index, key) in keys.iter().enumerate() {
            assert_eq!(chunked(&[key]).is_none(), owned[index], "{key} alone");
        }
        for start in 0..keys.len() {
            let expected = owned[start..].iter().position(|owned| !*owned);
            assert_eq!(chunked(&keys[start..]), expected, "from {start}");
        }
    }

    fn label_plan(row: Value) -> SnapshotInsertPlan {
        SnapshotInsertPlan {
            table: SnapshotRestoreTable::Labels,
            row: raw(row),
            mode: SnapshotInsertMode::Insert,
        }
    }

    /// What a chunk's verdict says: how many rows are owned and why it stops.
    fn verdict_of(chunk: &[SnapshotInsertPlan]) -> (usize, String) {
        let db = fixture();
        db.with_conn(|conn| {
            let mut cache = RestoreTableCache::default();
            let verdict = judge_chunk_ownership(conn, &mut cache, "p1", chunk)?;
            let stop = match verdict.stop {
                None => "none".to_string(),
                Some(OwnershipStop::NotScoped) => "not scoped".to_string(),
                Some(OwnershipStop::BadKey(error)) => format!("bad key: {error}"),
            };
            Ok((verdict.checked, stop))
        })
        .expect("judge a chunk")
    }

    /// A chunk is judged up to its first row that is not owned, or has no
    /// usable key, and says which of the two it is; the rows before it are
    /// owned. The earlier of two faults is the one named.
    #[test]
    fn a_chunk_stops_at_its_first_fault_and_names_it() {
        let owned = || label_plan(json!({"id": "l1"}));
        let foreign = || label_plan(json!({"id": "l2"}));
        let keyless = || label_plan(json!({"name": "no key"}));
        let scalar = || label_plan(json!({"id": ["l1"]}));
        assert_eq!(verdict_of(&[owned(), owned()]), (2, "none".to_string()));
        assert_eq!(
            verdict_of(&[owned(), foreign(), owned()]),
            (1, "not scoped".to_string())
        );
        assert_eq!(verdict_of(&[foreign()]), (0, "not scoped".to_string()));
        assert_eq!(
            verdict_of(&[owned(), keyless(), owned()]),
            (
                1,
                "bad key: project snapshot insert for 'labels' is missing 'id'".to_string()
            )
        );
        assert_eq!(
            verdict_of(&[owned(), owned(), scalar()]),
            (
                2,
                "bad key: project snapshot row field 'id' is not a SQLite scalar".to_string()
            )
        );
        // An owned-or-not fault in a row before the keyless one comes first,
        // and one after it does not matter.
        assert_eq!(
            verdict_of(&[owned(), foreign(), keyless()]),
            (1, "not scoped".to_string())
        );
        assert_eq!(
            verdict_of(&[keyless(), foreign()]),
            (
                0,
                "bad key: project snapshot insert for 'labels' is missing 'id'".to_string()
            )
        );
        // Several rows that are not owned: the first is the one named.
        assert_eq!(
            verdict_of(&[owned(), owned(), foreign(), owned(), foreign()]),
            (2, "not scoped".to_string())
        );
    }

    /// `insert_record` (which the snapshot builders still call row by row) says
    /// no to an empty row before it looks at the table, skips a table that is
    /// not there, and says no to a column the table does not have.
    #[test]
    fn insert_record_refuses_an_empty_row_and_skips_a_missing_table() {
        let db = fixture();
        db.with_conn(|conn| {
            let empty = insert_record(conn, "labels", &raw(json!({})), false)
                .expect_err("an empty row is refused");
            assert_eq!(
                empty.to_string(),
                "project snapshot insert for 'labels' must not be empty"
            );
            let empty_for_missing = insert_record(conn, "no_such_table", &raw(json!({})), false)
                .expect_err("an empty row is refused before the table is looked at");
            assert_eq!(
                empty_for_missing.to_string(),
                "project snapshot insert for 'no_such_table' must not be empty"
            );
            insert_record(conn, "no_such_table", &raw(json!({"id": "x"})), false)
                .expect("a table that does not exist is skipped");
            let invalid = insert_record(conn, "labels", &raw(json!({"nope": "x"})), false)
                .expect_err("a column the table lacks is refused");
            assert_eq!(
                invalid.to_string(),
                "project snapshot insert has invalid labels column 'nope'"
            );
            Ok(())
        })
        .expect("insert_record cases");
    }
}
