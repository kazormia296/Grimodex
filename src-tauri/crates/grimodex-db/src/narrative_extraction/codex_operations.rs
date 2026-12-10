//! Codex domain operations for narrative apply commits.

use std::collections::HashMap;

use grimodex_core::summary_document::summary_plain;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

#[cfg(test)]
use crate::agent_writes::{agent_codex_update_impl, AgentCodexUpdatePayload};
use crate::agent_writes::{
    apply_codex_entry_create_in_tx, apply_codex_entry_patch_in_tx, collect_codex_entry_snapshot,
    CodexEntryCreateTxInput, CodexEntryCreateTxResult, CodexEntryPatchTxInput,
    CodexEntryPatchTxResult, CodexSummaryOrigin,
};
use crate::codex_relation_keys::{build_codex_relation_semantic_key, normalize_relation_label};

use super::detail_operations::OP_KIND_DETAIL_VALUE_SET;
use super::foreshadow_operations::{
    OP_KIND_FORESHADOW_AGGREGATE_CREATE, OP_KIND_FORESHADOW_AGGREGATE_PATCH,
};
use super::phase_operations::{OP_KIND_PHASE_CREATE, OP_KIND_PHASE_PATCH};
use super::plot_thread_operations::{
    OP_KIND_PLOT_BRANCH_CREATE, OP_KIND_PLOT_MARKER_CREATE, OP_KIND_PLOT_THREAD_CREATE,
    OP_KIND_PLOT_THREAD_PATCH,
};
use super::semantic_bindings::OP_KIND_SEMANTIC_BINDING_UPSERT;
use super::temporal_constraints::OP_KIND_CONSTRAINT_CREATE;
use super::temporal_nodes::OP_KIND_NODE_ENSURE;
use super::temporal_operations::{
    OP_KIND_EVENT_METADATA_PATCH, OP_KIND_SCENE_METADATA_PATCH, OP_KIND_STORY_ORDER_MATERIALIZE,
};
use super::temporal_projections::OP_KIND_PROJECTION_RECORD;

pub(crate) const OP_KIND_EVENT_CREATE: &str = "chronicle.event.create";
pub(crate) const OP_KIND_ENTRY_CREATE: &str = "codex.entry.create";
pub(crate) const OP_KIND_ENTRY_PATCH: &str = "codex.entry.patch";
pub(crate) const OP_KIND_ENTITY_BIND_EXISTING: &str = "codex.entity.bind-existing";
pub(crate) const OP_KIND_RELATION_CREATE: &str = "codex.relation.create";

pub(crate) const EMPTY_CODEX_CONTENT: &str = r#"{"type":"doc","content":[]}"#;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexEntryCreatePayload {
    pub entry_id: String,
    pub type_slug: String,
    pub name: String,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub narrative_entity_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PatchCollectionString {
    pub kind: String,
    #[serde(default)]
    pub values: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PatchFieldString {
    pub kind: String,
    #[serde(default)]
    pub value: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexEntryPatchPayload {
    pub entry_id: String,
    pub base_version: i64,
    #[serde(default)]
    pub aliases: Option<PatchCollectionString>,
    #[serde(default)]
    pub summary: Option<PatchFieldString>,
    #[serde(default)]
    pub name: Option<PatchFieldString>,
    #[serde(default)]
    pub type_slug: Option<PatchFieldString>,
    #[serde(default)]
    pub parent_id: Option<PatchFieldString>,
    #[serde(default)]
    pub narrative_entity_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexEntityBindExistingPayload {
    pub entry_id: String,
    pub narrative_entity_id: String,
    #[serde(default)]
    pub base_version: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexRelationCreatePayload {
    pub relation_id: String,
    #[serde(default)]
    pub from_codex_id: Option<String>,
    #[serde(default)]
    pub to_codex_id: Option<String>,
    #[serde(default)]
    pub subject_entity_id: Option<String>,
    #[serde(default)]
    pub object_entity_id: Option<String>,
    pub relation_type: String,
    pub directionality: String,
    pub forward_label: String,
    #[serde(default)]
    pub inverse_label: Option<String>,
    #[serde(default)]
    pub semantic_key: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct CodexRelationCreateTxResult {
    pub entity_id: String,
    pub version: i64,
    pub after_snapshot: Value,
}

#[derive(Debug, Clone)]
pub(crate) struct CommitMap {
    bindings: HashMap<String, CodexEntityBinding>,
    plot_thread_bindings: HashMap<String, PlotThreadBinding>,
    foreshadow_bindings: HashMap<String, ForeshadowBinding>,
}

#[derive(Debug, Clone)]
pub(crate) struct CodexEntityBinding {
    pub narrative_entity_id: String,
    pub codex_entry_id: String,
    pub source: String,
}

#[derive(Debug, Clone)]
pub(crate) struct PlotThreadBinding {
    pub hypothesis_id: String,
    pub plot_thread_id: String,
    pub source: String,
}
#[derive(Debug, Clone)]
pub(crate) struct ForeshadowBinding {
    pub hypothesis_id: String,
    pub foreshadow_id: String,
    pub source: String,
}

impl CommitMap {
    pub fn new() -> Self {
        Self {
            bindings: HashMap::new(),
            plot_thread_bindings: HashMap::new(),
            foreshadow_bindings: HashMap::new(),
        }
    }

    pub fn insert_binding(&mut self, binding: CodexEntityBinding) -> anyhow::Result<()> {
        if let Some(existing) = self.bindings.get(&binding.narrative_entity_id) {
            if existing.codex_entry_id != binding.codex_entry_id {
                anyhow::bail!(
                    "NEX_COMMIT_MAP_CONFLICT: narrative entity '{}' already bound to '{}', refusing '{}'",
                    binding.narrative_entity_id,
                    existing.codex_entry_id,
                    binding.codex_entry_id
                );
            }
            // Identical remapping is OK; keep original source.
            return Ok(());
        }
        self.bindings
            .insert(binding.narrative_entity_id.clone(), binding);
        Ok(())
    }

    pub fn insert_plot_thread_binding(&mut self, binding: PlotThreadBinding) {
        self.plot_thread_bindings
            .insert(binding.hypothesis_id.clone(), binding);
    }
    pub fn insert_foreshadow_binding(&mut self, binding: ForeshadowBinding) {
        self.foreshadow_bindings
            .insert(binding.hypothesis_id.clone(), binding);
    }

    pub fn resolve(&self, narrative_entity_id: &str) -> anyhow::Result<&CodexEntityBinding> {
        self.bindings.get(narrative_entity_id).ok_or_else(|| {
            anyhow::anyhow!(
                "NEX_COMMIT_MAP_MISSING: narrative entity '{narrative_entity_id}' has no CommitMap binding"
            )
        })
    }

    pub fn resolve_plot_thread(&self, hypothesis_id: &str) -> anyhow::Result<&PlotThreadBinding> {
        self.plot_thread_bindings.get(hypothesis_id).ok_or_else(|| {
            anyhow::anyhow!(
                "NEX_COMMIT_MAP_MISSING: plot hypothesis '{hypothesis_id}' has no CommitMap binding"
            )
        })
    }

    pub fn to_json(&self) -> Value {
        let mut obj = serde_json::Map::new();
        for (entity_id, binding) in &self.bindings {
            obj.insert(
                entity_id.clone(),
                json!({
                    "narrativeEntityId": binding.narrative_entity_id,
                    "codexEntryId": binding.codex_entry_id,
                    "source": binding.source,
                }),
            );
        }
        let mut plot_obj = serde_json::Map::new();
        for (hypothesis_id, binding) in &self.plot_thread_bindings {
            plot_obj.insert(
                hypothesis_id.clone(),
                json!({
                    "hypothesisId": binding.hypothesis_id,
                    "plotThreadId": binding.plot_thread_id,
                    "source": binding.source,
                }),
            );
        }
        obj.insert("plotThreadBindings".to_string(), Value::Object(plot_obj));
        let mut foreshadow_obj = serde_json::Map::new();
        for (hypothesis_id, binding) in &self.foreshadow_bindings {
            foreshadow_obj.insert(hypothesis_id.clone(), json!({"hypothesisId": binding.hypothesis_id, "foreshadowId": binding.foreshadow_id, "source": binding.source}));
        }
        obj.insert(
            "foreshadowBindings".to_string(),
            Value::Object(foreshadow_obj),
        );
        Value::Object(obj)
    }
}

pub(crate) fn ensure_operation_kind(kind: &str) -> anyhow::Result<()> {
    anyhow::ensure!(
        matches!(
            kind,
            OP_KIND_EVENT_CREATE
                | OP_KIND_ENTRY_CREATE
                | OP_KIND_ENTRY_PATCH
                | OP_KIND_ENTITY_BIND_EXISTING
                | OP_KIND_RELATION_CREATE
                | OP_KIND_DETAIL_VALUE_SET
                | OP_KIND_PHASE_CREATE
                | OP_KIND_PHASE_PATCH
                | OP_KIND_SEMANTIC_BINDING_UPSERT
                | OP_KIND_NODE_ENSURE
                | OP_KIND_CONSTRAINT_CREATE
                | OP_KIND_SCENE_METADATA_PATCH
                | OP_KIND_EVENT_METADATA_PATCH
                | OP_KIND_STORY_ORDER_MATERIALIZE
                | OP_KIND_PROJECTION_RECORD
                | OP_KIND_PLOT_THREAD_CREATE
                | OP_KIND_PLOT_THREAD_PATCH
                | OP_KIND_PLOT_MARKER_CREATE
                | OP_KIND_PLOT_BRANCH_CREATE
                | OP_KIND_FORESHADOW_AGGREGATE_CREATE
                | OP_KIND_FORESHADOW_AGGREGATE_PATCH
        ),
        "unsupported commit operation kind: {kind}"
    );
    Ok(())
}

pub(crate) fn is_chronicle_op(kind: &str) -> bool {
    kind == OP_KIND_EVENT_CREATE
}

pub(crate) fn parse_entry_create_payload(
    payload: &Value,
) -> anyhow::Result<CodexEntryCreatePayload> {
    serde_json::from_value(payload.clone())
        .map_err(|err| anyhow::anyhow!("invalid codex.entry.create payload: {err}"))
}

pub(crate) fn parse_entry_patch_payload(payload: &Value) -> anyhow::Result<CodexEntryPatchPayload> {
    serde_json::from_value(payload.clone())
        .map_err(|err| anyhow::anyhow!("invalid codex.entry.patch payload: {err}"))
}

pub(crate) fn parse_entity_bind_existing_payload(
    payload: &Value,
) -> anyhow::Result<CodexEntityBindExistingPayload> {
    serde_json::from_value(payload.clone())
        .map_err(|err| anyhow::anyhow!("invalid codex.entity.bind-existing payload: {err}"))
}

pub(crate) fn parse_relation_create_payload(
    payload: &Value,
) -> anyhow::Result<CodexRelationCreatePayload> {
    serde_json::from_value(payload.clone())
        .map_err(|err| anyhow::anyhow!("invalid codex.relation.create payload: {err}"))
}

pub(crate) fn aliases_to_storage(aliases: &[String]) -> String {
    serde_json::to_string(aliases).unwrap_or_else(|_| "[]".to_string())
}

fn parse_aliases_json(raw: Option<&str>) -> anyhow::Result<Vec<String>> {
    let Some(raw) = raw.filter(|value| !value.trim().is_empty()) else {
        return Ok(Vec::new());
    };
    let parsed: Value =
        serde_json::from_str(raw).map_err(|err| anyhow::anyhow!("invalid aliases json: {err}"))?;
    match parsed {
        Value::Array(items) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let Some(text) = item.as_str() else {
                    anyhow::bail!("aliases array must contain only strings");
                };
                out.push(text.to_string());
            }
            Ok(out)
        }
        _ => anyhow::bail!("aliases must be a JSON array"),
    }
}

pub(crate) fn ensure_entry_id_available(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
) -> anyhow::Result<()> {
    let exists: i64 = conn.query_row(
        "SELECT COUNT(*) FROM codex_entries WHERE id = ?1 AND project_id = ?2",
        params![entry_id, project_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        exists == 0,
        "codex entry '{entry_id}' already exists in project '{project_id}'"
    );
    Ok(())
}

pub(crate) fn ensure_entry_version(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
    expected_version: i64,
) -> anyhow::Result<()> {
    let version: Option<i64> = conn
        .query_row(
            "SELECT version FROM codex_entries WHERE id = ?1 AND project_id = ?2",
            params![entry_id, project_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(version) = version else {
        anyhow::bail!("codex entry '{entry_id}' not found in project '{project_id}'");
    };
    if version != expected_version {
        anyhow::bail!(
            "NEX_CODEX_VERSION_MISMATCH: entry '{entry_id}' expected version {expected_version}, found {version}"
        );
    }
    Ok(())
}

pub(crate) fn apply_codex_entry_create(
    conn: &Connection,
    project_id: &str,
    session_id: &str,
    surface: Option<&str>,
    payload: &CodexEntryCreatePayload,
    now: &str,
    timestamp: i64,
) -> anyhow::Result<CodexEntryCreateTxResult> {
    anyhow::ensure!(
        payload.parent_id.is_none(),
        "NEX_CODEX_PARENT_ID_FORBIDDEN: kinship must not be projected onto parentId"
    );
    let summary = payload.summary.clone().unwrap_or_default();
    let content = payload
        .content
        .clone()
        .unwrap_or_else(|| EMPTY_CODEX_CONTENT.to_string());
    let aliases = aliases_to_storage(&payload.aliases);
    let undo_id = uuid::Uuid::new_v4().to_string();
    let event_uid = uuid::Uuid::new_v4().to_string();

    apply_codex_entry_create_in_tx(
        conn,
        CodexEntryCreateTxInput {
            project_id,
            session_id,
            surface,
            entry_id: &payload.entry_id,
            undo_id: &undo_id,
            event_uid: &event_uid,
            type_slug: &payload.type_slug,
            name: &payload.name,
            summary: &summary,
            summary_origin: CodexSummaryOrigin::Unmarked,
            content: &content,
            aliases: Some(aliases.as_str()),
            excluded_aliases: None,
            readings: None,
            tags_cache: None,
            tags: None,
            parent_id: None,
            source_chat_message_id: None,
            authorship_spans: &[],
            model: None,
            chat_message_id: None,
            trace_id: None,
            request_hash: None,
            now,
            timestamp,
            write_undo_journal: false,
            write_change_event: false,
        },
    )
}

pub(crate) fn apply_codex_entry_patch(
    conn: &Connection,
    project_id: &str,
    session_id: &str,
    surface: Option<&str>,
    payload: &CodexEntryPatchPayload,
    now: &str,
    timestamp: i64,
) -> anyhow::Result<CodexEntryPatchTxResult> {
    if let Some(name) = &payload.name {
        anyhow::ensure!(
            name.kind == "leave",
            "NEX_CODEX_PATCH_SCOPE: name changes are not allowed in v1"
        );
    }
    if let Some(type_slug) = &payload.type_slug {
        anyhow::ensure!(
            type_slug.kind == "leave",
            "NEX_CODEX_PATCH_SCOPE: typeSlug changes are not allowed in v1"
        );
    }
    if let Some(parent_id) = &payload.parent_id {
        anyhow::ensure!(
            parent_id.kind == "leave",
            "NEX_CODEX_PARENT_ID_FORBIDDEN: kinship must not be projected onto parentId"
        );
    }

    let (current_aliases_raw, current_summary): (Option<String>, String) = conn.query_row(
        "SELECT aliases, summary FROM codex_entries WHERE id = ?1 AND project_id = ?2",
        params![payload.entry_id, project_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let current_aliases = parse_aliases_json(current_aliases_raw.as_deref())?;

    let aliases_json = match &payload.aliases {
        Some(collection) if collection.kind == "set" => {
            // Additive-only under narrative scope: refuse removals.
            for existing in &current_aliases {
                anyhow::ensure!(
                    collection.values.iter().any(|value| value == existing),
                    "NEX_CODEX_PATCH_ALIASES_REMOVAL: aliases.set must not remove existing aliases"
                );
            }
            Some(aliases_to_storage(&collection.values))
        }
        Some(collection) if collection.kind == "leave" => None,
        Some(collection) => anyhow::bail!("unsupported aliases patch kind '{}'", collection.kind),
        None => None,
    };

    let (summary_value, fill_if_empty) = match &payload.summary {
        Some(field) if field.kind == "leave" => (None, false),
        Some(field) if field.kind == "set" => {
            anyhow::ensure!(
                summary_plain(&current_summary).trim().is_empty(),
                "NEX_CODEX_PATCH_SUMMARY_OVERWRITE: summary.set refused for non-empty summary; use fill-if-empty"
            );
            (
                Some(
                    field
                        .value
                        .clone()
                        .ok_or_else(|| anyhow::anyhow!("summary.set requires value"))?,
                ),
                false,
            )
        }
        Some(field) if field.kind == "fill-if-empty" => (
            Some(
                field
                    .value
                    .clone()
                    .ok_or_else(|| anyhow::anyhow!("summary.fill-if-empty requires value"))?,
            ),
            true,
        ),
        Some(field) => anyhow::bail!("unsupported summary patch kind '{}'", field.kind),
        None => (None, false),
    };

    let undo_id = uuid::Uuid::new_v4().to_string();
    let event_uid = uuid::Uuid::new_v4().to_string();
    let summary_ref = summary_value.as_deref();

    apply_codex_entry_patch_in_tx(
        conn,
        CodexEntryPatchTxInput {
            project_id,
            session_id,
            surface,
            entry_id: &payload.entry_id,
            undo_id: &undo_id,
            event_uid: &event_uid,
            base_version: payload.base_version,
            type_slug: None,
            name: None,
            summary: summary_ref,
            summary_origin: CodexSummaryOrigin::Unmarked,
            replay_origin: None,
            summary_fill_if_empty: fill_if_empty,
            content: None,
            aliases: aliases_json.as_deref(),
            excluded_aliases: None,
            readings: None,
            tags_cache: None,
            tags: None,
            parent_id: None,
            context_mode: None,
            icon: None,
            children_budget: None,
            notes: None,
            authorship_spans: None,
            authorship_span_lanes: None,
            model: None,
            chat_message_id: None,
            trace_id: None,
            now,
            timestamp,
            write_undo_journal: false,
            write_change_event: false,
            aliases_and_empty_summary_only: true,
        },
    )
}

fn resolve_endpoint(
    commit_map: &CommitMap,
    concrete_id: Option<&str>,
    narrative_entity_id: Option<&str>,
    role: &str,
) -> anyhow::Result<String> {
    let Some(entity_id) = narrative_entity_id.filter(|value| !value.is_empty()) else {
        // Legacy path: concrete Codex ID without NarrativeEntityId.
        if let Some(id) = concrete_id.filter(|value| !value.is_empty()) {
            return Ok(id.to_string());
        }
        anyhow::bail!("codex.relation.create missing {role} endpoint");
    };
    let resolved = commit_map.resolve(entity_id)?.codex_entry_id.clone();
    if let Some(concrete) = concrete_id.filter(|value| !value.is_empty()) {
        anyhow::ensure!(
            concrete == resolved.as_str(),
            "NEX_COMMIT_MAP_ENDPOINT_MISMATCH: {role} concrete id '{concrete}' != CommitMap '{resolved}' for '{entity_id}'"
        );
    }
    Ok(resolved)
}

pub(crate) fn apply_codex_relation_create_in_tx(
    conn: &Connection,
    project_id: &str,
    payload: &CodexRelationCreatePayload,
    commit_map: &CommitMap,
    now: &str,
) -> anyhow::Result<CodexRelationCreateTxResult> {
    anyhow::ensure!(
        payload.directionality == "directed" || payload.directionality == "symmetric",
        "invalid directionality '{}'",
        payload.directionality
    );

    let from_codex_id = resolve_endpoint(
        commit_map,
        payload.from_codex_id.as_deref(),
        payload.subject_entity_id.as_deref(),
        "from/subject",
    )?;
    let to_codex_id = resolve_endpoint(
        commit_map,
        payload.to_codex_id.as_deref(),
        payload.object_entity_id.as_deref(),
        "to/object",
    )?;
    anyhow::ensure!(
        from_codex_id != to_codex_id,
        "NEX_CODEX_SELF_RELATION: from and to must differ"
    );

    ensure_codex_in_project(conn, project_id, &from_codex_id)?;
    ensure_codex_in_project(conn, project_id, &to_codex_id)?;

    let forward = normalize_relation_label(&payload.forward_label);
    anyhow::ensure!(!forward.is_empty(), "forwardLabel is required");
    let inverse = payload
        .inverse_label
        .as_deref()
        .map(normalize_relation_label)
        .filter(|value| !value.is_empty());
    if payload.directionality == "symmetric" {
        let inverse_label = inverse.clone().unwrap_or_else(|| forward.clone());
        anyhow::ensure!(
            inverse_label == forward,
            "symmetric relation requires matching forward/inverse labels"
        );
    }

    let semantic_key = build_codex_relation_semantic_key(
        project_id,
        &from_codex_id,
        &to_codex_id,
        &payload.relation_type,
        &payload.directionality,
        &forward,
        inverse.as_deref(),
    );
    if let Some(client_key) = payload.semantic_key.as_deref() {
        anyhow::ensure!(
            client_key == semantic_key.as_str(),
            "NEX_CODEX_RELATION_SEMANTIC_KEY_MISMATCH: client '{client_key}' != recomputed '{semantic_key}'"
        );
    }

    let duplicate: i64 = conn.query_row(
        "SELECT COUNT(*) FROM codex_relations
          WHERE project_id = ?1 AND semantic_key = ?2",
        params![project_id, semantic_key],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        duplicate == 0,
        "NEX_CODEX_RELATION_SEMANTIC_DUPLICATE: semantic_key already exists"
    );

    let exists: i64 = conn.query_row(
        "SELECT COUNT(*) FROM codex_relations WHERE id = ?1 AND project_id = ?2",
        params![payload.relation_id, project_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        exists == 0,
        "codex relation '{}' already exists",
        payload.relation_id
    );

    conn.execute(
        "INSERT INTO codex_relations
            (id, project_id, from_codex_id, to_codex_id, relation_type, label,
             directionality, inverse_label, semantic_key, version,
             depth_hint, source_map_edge_id, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1, NULL, NULL, ?10, ?10)",
        params![
            payload.relation_id,
            project_id,
            from_codex_id,
            to_codex_id,
            payload.relation_type,
            forward,
            payload.directionality,
            inverse,
            semantic_key,
            now,
        ],
    )?;

    let after_snapshot = collect_codex_relation_snapshot(conn, &payload.relation_id)?;
    Ok(CodexRelationCreateTxResult {
        entity_id: payload.relation_id.clone(),
        version: 1,
        after_snapshot,
    })
}

pub(crate) fn apply_codex_entity_bind_existing(
    conn: &Connection,
    project_id: &str,
    payload: &CodexEntityBindExistingPayload,
) -> anyhow::Result<(String, i64, Value)> {
    anyhow::ensure!(
        !payload.narrative_entity_id.trim().is_empty(),
        "codex.entity.bind-existing requires narrativeEntityId"
    );
    if let Some(expected) = payload.base_version {
        ensure_entry_version(conn, project_id, &payload.entry_id, expected)?;
    } else {
        ensure_codex_in_project(conn, project_id, &payload.entry_id)?;
    }
    let snapshot = collect_codex_entry_snapshot(conn, &payload.entry_id)?;
    let version = snapshot.get("version").and_then(Value::as_i64).unwrap_or(1);
    Ok((payload.entry_id.clone(), version, snapshot))
}

fn ensure_codex_in_project(
    conn: &Connection,
    project_id: &str,
    codex_id: &str,
) -> anyhow::Result<()> {
    let found: i64 = conn.query_row(
        "SELECT COUNT(*) FROM codex_entries WHERE id = ?1 AND project_id = ?2",
        params![codex_id, project_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        found == 1,
        "codex entry '{codex_id}' not found in project '{project_id}'"
    );
    Ok(())
}

pub(crate) fn collect_codex_relation_snapshot(
    conn: &Connection,
    relation_id: &str,
) -> anyhow::Result<Value> {
    let project_id: String = conn.query_row(
        "SELECT project_id FROM codex_relations WHERE id = ?1",
        params![relation_id],
        |row| row.get(0),
    )?;
    crate::canonical_feed_snapshots::canonical_codex_relation_snapshot(
        conn,
        &project_id,
        relation_id,
    )
}

#[cfg(test)]
mod summary_storage_tests {
    use super::*;
    use grimodex_core::summary_document::summary_doc_from_plain;

    const NOW: &str = "2026-12-10T00:00:00Z";
    const EMPTY: &str = r#"{ "type":"doc", "content":[{"type":"paragraph"}] }"#;

    fn create(conn: &Connection, summary: &str) -> Value {
        let payload = serde_json::from_value(json!({
            "entryId": "nex-summary", "typeSlug": "character", "name": "Test", "summary": summary,
        }))
        .unwrap();
        apply_codex_entry_create(conn, "default-project", "nex", None, &payload, NOW, 0)
            .unwrap()
            .after_snapshot
    }

    #[test]
    fn summary_storage_nex_create_is_unmarked() {
        let db = crate::test_support::current_schema_memory().unwrap();
        db.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            let created = create(&tx, "概要");
            assert_eq!(created["summary"], summary_doc_from_plain("概要"));
            tx.commit()?;
            Ok(())
        })
        .unwrap();
    }

    fn applies_patch_to_empty_document(kind: &str) {
        let db = crate::test_support::current_schema_memory().unwrap();
        db.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            create(&tx, "");
            tx.execute(
                "UPDATE codex_entries SET summary = ?1 WHERE id = 'nex-summary'",
                [EMPTY],
            )?;
            let payload = serde_json::from_value(json!({
                "entryId": "nex-summary", "baseVersion": 1,
                "summary": {"kind": kind, "value": "概要"},
            }))?;
            let patched =
                apply_codex_entry_patch(&tx, "default-project", "nex", None, &payload, NOW, 0)?;
            assert_eq!(
                patched.after_snapshot["summary"],
                summary_doc_from_plain("概要")
            );
            super::super::codex_snapshots::restore_codex_entry_patch(
                &tx,
                "default-project",
                "nex-summary",
                &patched.before_snapshot,
                2,
                NOW,
            )?;
            let restored = collect_codex_entry_snapshot(&tx, "nex-summary")?;
            assert_eq!(restored["summary"], EMPTY);
            tx.commit()?;
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn summary_storage_nex_set_accepts_empty_document() {
        applies_patch_to_empty_document("set");
    }

    #[test]
    fn summary_storage_nex_fill_if_empty_accepts_empty_document() {
        applies_patch_to_empty_document("fill-if-empty");
    }
}

/// Test-only bridge for exercising the production Codex writer from a
/// narrative extraction integration test. Keeping the call here preserves the
/// semantic-core boundary: the test verifies the real Change Feed writer
/// without making the typed revision module a second writer entrypoint.
#[cfg(test)]
pub(crate) fn test_agent_codex_update_for_change_feed(
    db: &crate::Database,
    project_id: &str,
    session_id: &str,
    entry_id: &str,
    base_version: i64,
    summary: &str,
) -> anyhow::Result<()> {
    agent_codex_update_impl(
        db,
        AgentCodexUpdatePayload {
            project_id: project_id.into(),
            session_id: session_id.into(),
            surface: None,
            entry_id: entry_id.into(),
            base_version,
            type_slug: None,
            name: None,
            summary: Some(summary.into()),
            content: None,
            timelapse_doc_step_coverage: None,
            aliases: None,
            excluded_aliases: None,
            readings: None,
            tags_cache: None,
            parent_id: None,
            context_mode: None,
            icon: None,
            children_budget: None,
            notes: None,
            model: None,
            chat_message_id: None,
            trace_id: None,
            authorship_spans: None,
            authorship_span_lanes: None,
        },
    )?;
    Ok(())
}

/// Test support for the Scene Scope acceptance tests: the real Codex create
/// and the undo-journal replay (method J1), reached through this bridge so the
/// acceptance tests do not call the Agent Writer themselves.
#[cfg(test)]
pub(super) mod scope_journal_support {
    use anyhow::Result;
    use serde_json::Value;

    use crate::agent_writes::{
        agent_codex_create_impl, agent_codex_delete_impl, agent_codex_update_impl,
        agent_undo_journal_impl, AgentCodexCreatePayload, AgentCodexDeletePayload,
        AgentCodexUpdatePayload, AgentUndoJournalPayload, AuthorshipSpanInput,
    };
    use crate::Database;

    /// Create a character through the tracked Codex writer; returns the undo
    /// journal id of the creation.
    pub(in crate::narrative_extraction) fn create_character(
        db: &Database,
        project_id: &str,
        entry_id: &str,
        name: &str,
    ) -> Result<String> {
        let created = agent_codex_create_impl(
            db,
            AgentCodexCreatePayload {
                request_id: Some(format!("create:{entry_id}")),
                entry_id: Some(entry_id.to_owned()),
                project_id: project_id.to_owned(),
                session_id: "scope-journal-session".to_owned(),
                surface: None,
                type_slug: "character".to_owned(),
                name: name.to_owned(),
                summary: Some(format!("{name} summary")),
                content: Some(format!(r#"{{"name":"{name}"}}"#)),
                aliases: Some(format!(r#"["{name}"]"#)),
                excluded_aliases: None,
                readings: None,
                tags_cache: None,
                parent_id: None,
                source_chat_message_id: None,
                model: None,
                chat_message_id: None,
                trace_id: None,
                authorship_spans: vec![AuthorshipSpanInput {
                    from_pos: 0,
                    to_pos: 3,
                    source: "ai".to_owned(),
                    model: Some(grimodex_core::writes::LANE_CONTENT_MODEL.to_owned()),
                    timestamp: None,
                    chat_msg_id: None,
                    trace_id: None,
                }],
            },
        )?;
        created["undoJournalId"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| anyhow::anyhow!("create journal id missing"))
    }

    /// Change an entry's type through the tracked Codex writer; returns the
    /// undo journal id of the update (its `before` holds the previous type).
    pub(in crate::narrative_extraction) fn retype_entry(
        db: &Database,
        project_id: &str,
        entry_id: &str,
        base_version: i64,
        type_slug: &str,
    ) -> Result<String> {
        let updated = agent_codex_update_impl(
            db,
            AgentCodexUpdatePayload {
                project_id: project_id.to_owned(),
                session_id: "scope-journal-session".to_owned(),
                surface: None,
                entry_id: entry_id.to_owned(),
                base_version,
                type_slug: Some(type_slug.to_owned()),
                name: None,
                summary: None,
                content: None,
                timelapse_doc_step_coverage: None,
                aliases: None,
                excluded_aliases: None,
                readings: None,
                tags_cache: None,
                parent_id: None,
                context_mode: None,
                icon: None,
                children_budget: None,
                notes: None,
                model: None,
                chat_message_id: None,
                trace_id: None,
                authorship_spans: None,
                authorship_span_lanes: None,
            },
        )?;
        updated["undoJournalId"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| anyhow::anyhow!("update journal id missing"))
    }

    /// Delete an entry through the tracked Codex writer; returns the undo
    /// journal id of the delete.
    pub(in crate::narrative_extraction) fn delete_entry(
        db: &Database,
        project_id: &str,
        entry_id: &str,
        base_version: i64,
    ) -> Result<String> {
        let deleted = agent_codex_delete_impl(
            db,
            AgentCodexDeletePayload {
                project_id: project_id.to_owned(),
                session_id: "scope-journal-session".to_owned(),
                surface: None,
                entry_id: entry_id.to_owned(),
                base_version,
            },
        )?;
        deleted["undoJournalId"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| anyhow::anyhow!("delete journal id missing"))
    }

    /// Rewrite a delete journal into the form written before C1 (the root
    /// entry only, no cascade snapshot).
    pub(in crate::narrative_extraction) fn rewrite_as_pre_c1_delete_journal(
        db: &Database,
        journal_id: &str,
    ) -> Result<()> {
        db.with_conn(|conn| {
            let raw: String = conn.query_row(
                "SELECT before_json FROM undo_journal WHERE id = ?1",
                rusqlite::params![journal_id],
                |row| row.get(0),
            )?;
            let snapshot: Value = serde_json::from_str(&raw)?;
            conn.execute(
                "UPDATE undo_journal SET before_json = ?1 WHERE id = ?2",
                rusqlite::params![snapshot["entry"].to_string(), journal_id],
            )?;
            Ok(())
        })
    }

    /// Replay one journal row in `direction` (`undo` or `redo`).
    pub(in crate::narrative_extraction) fn replay_journal(
        db: &Database,
        project_id: &str,
        journal_id: &str,
        direction: &str,
    ) -> Result<Value> {
        agent_undo_journal_impl(
            db,
            AgentUndoJournalPayload {
                request_id: uuid::Uuid::new_v4().to_string(),
                project_id: project_id.to_owned(),
                session_id: "scope-journal-session".to_owned(),
                journal_id: journal_id.to_owned(),
                direction: direction.to_owned(),
                authority_route: "history-replay".to_owned(),
                origin: direction.to_owned(),
                caller: "undo-redo-command".to_owned(),
                controls: [
                    "original-transaction",
                    "journal-lineage",
                    "typed-writer",
                    "occ",
                    "change-event",
                    "change-feed",
                ]
                .into_iter()
                .map(str::to_owned)
                .collect(),
            },
        )
    }
}
