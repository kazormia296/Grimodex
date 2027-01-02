//! Native trusted writers for the human/legacy Codex surface.
//!
//! Reads remain renderer-owned projections, but every mutation of the Codex
//! aggregates crosses this module.  The payload deliberately contains data,
//! not SQL, so the renderer cannot bypass the writer boundary.

use grimodex_core::summary_document::{
    is_summary_document, is_valid_stored_summary, normalize_summary_for_storage, SummaryOrigin,
};
use rusqlite::{params, params_from_iter, types::Value as SqlValue, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::agent_writes::{
    canonical_payload_with_authority_context, validate_renderer_authority_context_for_routes,
    RendererCanonicalWriteContext,
};
use crate::change_events::AppendChangeEvent;
use crate::codex_relation_keys::{build_codex_relation_semantic_key, normalize_relation_label};
use crate::idempotency::{
    canonical_write_payload_fingerprint, insert_idempotent_response, load_idempotent_response,
    IdempotencyRequest,
};
use crate::narrative_extraction::change_feed::{
    append_canonical_and_narrative_change_in_tx, narrative_snapshot_digest,
    require_replay_lineage_in_project, require_typed_inverse_lineage_in_project,
    restore_marker_newer_than, AppendNarrativeChangeTransactionInput, NarrativeChangeCauseKind,
    NarrativeChangeEventInput, NarrativeChangeOrigin, REPLAY_SUPERSEDED_BY_RESTORE,
};
use crate::Database;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCodexMutationPayload {
    pub operation: String,
    pub project_id: String,
    pub request_id: String,
    pub session_id: String,
    pub event_uid: String,
    pub origin: NarrativeChangeOrigin,
    #[serde(default)]
    pub original_transaction_id: Option<String>,
    #[serde(default)]
    pub undo_journal_id: Option<String>,
    #[serde(default)]
    pub surface: Option<String>,
    #[serde(flatten)]
    pub fields: Map<String, Value>,
}

struct CodexFeedTarget {
    object_key: Value,
    change_kind: &'static str,
    mutation_kind: &'static str,
    changed_paths: Vec<String>,
}

pub(crate) fn json_pointer_segment(value: &str) -> String {
    value.replace('~', "~0").replace('/', "~1")
}

fn codex_feed_target(
    payload: &AgentCodexMutationPayload,
    operation: &str,
) -> anyhow::Result<CodexFeedTarget> {
    let (object_key, change_kind, mutation_kind, mut changed_paths) = match operation {
        "relation.create" | "relation.delete" => (
            json!({
                "kind": "codex-relation",
                "relationId": required_string(&payload.fields, "relationId")?,
            }),
            "association",
            if operation.ends_with("create") {
                "create"
            } else {
                "delete"
            },
            vec!["/".to_string()],
        ),
        "phase.create" | "phase.delete" => (
            json!({
                "kind": "codex-phase",
                "phaseId": required_string(&payload.fields, "phaseId")?,
            }),
            "metadata",
            if operation.ends_with("create") {
                "create"
            } else {
                "delete"
            },
            vec!["/".to_string()],
        ),
        "phase.update" => (
            json!({
                "kind": "codex-phase",
                "phaseId": required_string(&payload.fields, "phaseId")?,
            }),
            "metadata",
            "update",
            [
                ("anchorNodeId", "/anchorNodeId"),
                ("contentOverride", "/contentOverride"),
                ("contextModeOverride", "/contextModeOverride"),
                ("detailOverrides", "/detailOverrides"),
                ("label", "/label"),
                ("summaryOverride", "/summaryOverride"),
            ]
            .into_iter()
            .filter(|(field, _)| payload.fields.contains_key(*field))
            .map(|(_, path)| path.to_string())
            .collect(),
        ),
        "detail.definition.create" | "detail.definition.delete" => {
            let definition_id = required_string(&payload.fields, "definitionId")?;
            (
                json!({
                    "kind": "codex-detail-definition",
                    "definitionId": definition_id,
                }),
                "catalog",
                if operation.ends_with("create") {
                    "create"
                } else {
                    "delete"
                },
                vec!["/".to_string()],
            )
        }
        "detail.definition.update" => {
            let definition_id = required_string(&payload.fields, "definitionId")?;
            (
                json!({
                    "kind": "codex-detail-definition",
                    "definitionId": definition_id,
                }),
                "catalog",
                "update",
                [
                    ("fieldConfig", "/fieldConfig"),
                    ("fieldType", "/fieldType"),
                    ("includeInContext", "/includeInContext"),
                    ("name", "/name"),
                    ("sortOrder", "/sortOrder"),
                ]
                .into_iter()
                .filter(|(field, _)| payload.fields.contains_key(*field))
                .map(|(_, path)| path.to_string())
                .collect(),
            )
        }
        "detail.value.upsert" => {
            let entry_id = required_string(&payload.fields, "entryId")?;
            let definition_id = required_string(&payload.fields, "definitionId")?;
            (
                json!({
                    "kind": "codex-detail-value",
                    // Upsert replaces this with the persisted value id after
                    // mutation; the composite is retained only as a
                    // pre-mutation placeholder for target construction.
                    "valueId": format!("{entry_id}:{definition_id}"),
                }),
                "metadata",
                "update",
                vec![format!("/details/{}", json_pointer_segment(&definition_id))],
            )
        }
        "tag.create" | "tag.update" | "tag.delete" => {
            let tag_id = required_string(&payload.fields, "tagId")?;
            (
                json!({
                    "kind": "component",
                    "componentId": format!("codex-tag:{tag_id}"),
                }),
                "catalog",
                if operation.ends_with("create") {
                    "create"
                } else if operation.ends_with("delete") {
                    "delete"
                } else {
                    "update"
                },
                if operation == "tag.update" {
                    [
                        ("name", "/name"),
                        ("color", "/color"),
                        ("typeFilter", "/typeFilter"),
                    ]
                    .into_iter()
                    .filter(|(field, _)| payload.fields.contains_key(*field))
                    .map(|(_, path)| path.to_string())
                    .collect()
                } else {
                    vec!["/".to_string()]
                },
            )
        }
        "type.create" | "type.update" | "type.delete" => {
            let type_id = required_string(&payload.fields, "typeId")?;
            (
                json!({
                    "kind": "component",
                    "componentId": format!("codex-type:{type_id}"),
                }),
                "catalog",
                if operation.ends_with("create") {
                    "create"
                } else if operation.ends_with("delete") {
                    "delete"
                } else {
                    "update"
                },
                if operation == "type.update" {
                    [
                        ("label", "/label"),
                        ("color", "/color"),
                        ("paletteIndex", "/paletteIndex"),
                        ("icon", "/icon"),
                        ("sortOrder", "/sortOrder"),
                    ]
                    .into_iter()
                    .filter(|(field, _)| payload.fields.contains_key(*field))
                    .map(|(_, path)| path.to_string())
                    .collect()
                } else {
                    vec!["/".to_string()]
                },
            )
        }
        other => anyhow::bail!("unsupported Codex feed operation '{other}'"),
    };
    changed_paths.sort();
    if changed_paths.is_empty() {
        changed_paths.push("/".to_string());
    }
    Ok(CodexFeedTarget {
        object_key,
        change_kind,
        mutation_kind,
        changed_paths,
    })
}

fn codex_feed_snapshot(
    conn: &Connection,
    payload: &AgentCodexMutationPayload,
    operation: &str,
) -> anyhow::Result<Option<Value>> {
    match operation {
        "relation.create" | "relation.delete" => {
            let relation_id = required_string(&payload.fields, "relationId")?;
            let exists = conn
                .query_row(
                    "SELECT 1 FROM codex_relations WHERE id = ?1 AND project_id = ?2",
                    params![relation_id, payload.project_id],
                    |row| row.get::<_, i64>(0),
                )
                .optional()?
                .is_some();
            exists
                .then(|| {
                    crate::canonical_feed_snapshots::canonical_codex_relation_snapshot(
                        conn,
                        &payload.project_id,
                        &relation_id,
                    )
                })
                .transpose()
        }
        "phase.create" | "phase.update" | "phase.delete" => {
            let phase_id = required_string(&payload.fields, "phaseId")?;
            let exists = conn
                .query_row(
                    "SELECT 1 FROM codex_entry_phases phase
                      JOIN codex_entries entry ON entry.id = phase.entry_id
                     WHERE phase.id = ?1 AND entry.project_id = ?2",
                    params![phase_id, payload.project_id],
                    |row| row.get::<_, i64>(0),
                )
                .optional()?
                .is_some();
            exists
                .then(|| crate::narrative_extraction::collect_phase_snapshot(conn, &phase_id))
                .transpose()
        }
        "detail.definition.create" | "detail.definition.update" | "detail.definition.delete" => {
            let definition_id = required_string(&payload.fields, "definitionId")?;
            let exists = conn
                .query_row(
                    "SELECT 1 FROM codex_detail_definitions WHERE id = ?1 AND project_id = ?2",
                    params![definition_id, payload.project_id],
                    |row| row.get::<_, i64>(0),
                )
                .optional()?
                .is_some();
            exists
                .then(|| {
                    crate::canonical_feed_snapshots::canonical_codex_detail_definition_snapshot(
                        conn,
                        &payload.project_id,
                        &definition_id,
                    )
                })
                .transpose()
        }
        "detail.value.upsert" => {
            let entry_id = required_string(&payload.fields, "entryId")?;
            let definition_id = required_string(&payload.fields, "definitionId")?;
            ensure_entry_in_project(conn, &entry_id, &payload.project_id)?;
            let exists = conn
                .query_row(
                    "SELECT 1 FROM codex_detail_values
                      WHERE entry_id = ?1 AND definition_id = ?2",
                    params![entry_id, definition_id],
                    |row| row.get::<_, i64>(0),
                )
                .optional()?
                .is_some();
            exists
                .then(|| {
                    crate::canonical_feed_snapshots::canonical_codex_detail_snapshot(
                        conn,
                        &payload.project_id,
                        &entry_id,
                        &definition_id,
                    )
                })
                .transpose()
        }
        "tag.create" | "tag.update" | "tag.delete" => {
            let tag_id = required_string(&payload.fields, "tagId")?;
            let exists = conn
                .query_row(
                    "SELECT 1 FROM codex_tags WHERE id = ?1 AND project_id = ?2",
                    params![tag_id, payload.project_id],
                    |row| row.get::<_, i64>(0),
                )
                .optional()?
                .is_some();
            exists
                .then(|| {
                    crate::canonical_feed_snapshots::canonical_codex_tag_snapshot(
                        conn,
                        &payload.project_id,
                        &tag_id,
                    )
                })
                .transpose()
        }
        "type.create" | "type.update" | "type.delete" => {
            let type_id = required_string(&payload.fields, "typeId")?;
            let exists = conn
                .query_row(
                    "SELECT 1 FROM codex_types WHERE id = ?1 AND project_id = ?2",
                    params![type_id, payload.project_id],
                    |row| row.get::<_, i64>(0),
                )
                .optional()?
                .is_some();
            exists
                .then(|| {
                    crate::canonical_feed_snapshots::canonical_codex_type_snapshot(
                        conn,
                        &payload.project_id,
                        &type_id,
                    )
                })
                .transpose()
        }
        other => anyhow::bail!("unsupported Codex feed operation '{other}'"),
    }
}

fn snapshot_version(snapshot: Option<&Value>) -> Option<i64> {
    snapshot
        .and_then(|value| value.get("version"))
        .and_then(Value::as_i64)
}

fn required_string(fields: &Map<String, Value>, key: &str) -> anyhow::Result<String> {
    let value = fields
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| anyhow::anyhow!("{key} is required"))?;
    Ok(value.to_string())
}

fn optional_string(fields: &Map<String, Value>, key: &str) -> anyhow::Result<Option<String>> {
    match fields.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_str()
            .map(|value| Some(value.to_string()))
            .ok_or_else(|| anyhow::anyhow!("{key} must be a string or null")),
    }
}

fn optional_i64(fields: &Map<String, Value>, key: &str) -> anyhow::Result<Option<i64>> {
    match fields.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(value)) => value
            .as_i64()
            .map(Some)
            .ok_or_else(|| anyhow::anyhow!("{key} must be an integer")),
        Some(_value) => Err(anyhow::anyhow!("{key} must be an integer or null")),
    }
}

fn required_i64(fields: &Map<String, Value>, key: &str) -> anyhow::Result<i64> {
    optional_i64(fields, key)?.ok_or_else(|| anyhow::anyhow!("{key} is required"))
}

fn optional_bool_int(fields: &Map<String, Value>, key: &str) -> anyhow::Result<Option<i64>> {
    match fields.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(i64::from(*value))),
        Some(Value::Number(value)) => value
            .as_i64()
            .filter(|value| *value == 0 || *value == 1)
            .map(Some)
            .ok_or_else(|| anyhow::anyhow!("{key} must be a boolean or 0/1")),
        Some(_value) => Err(anyhow::anyhow!("{key} must be a boolean or 0/1")),
    }
}

fn nullable_sql_string(
    fields: &Map<String, Value>,
    key: &str,
    current: Option<String>,
) -> anyhow::Result<Option<String>> {
    if fields.contains_key(key) {
        optional_string(fields, key)
    } else {
        Ok(current)
    }
}

fn object_array<'a>(
    fields: &'a Map<String, Value>,
    key: &str,
) -> anyhow::Result<Vec<&'a Map<String, Value>>> {
    let Some(value) = fields.get(key) else {
        return Ok(Vec::new());
    };
    let Some(items) = value.as_array() else {
        anyhow::bail!("{key} must be an array");
    };
    items
        .iter()
        .map(|item| {
            item.as_object()
                .ok_or_else(|| anyhow::anyhow!("{key} items must be objects"))
        })
        .collect()
}

fn optional_object<'a>(
    fields: &'a Map<String, Value>,
    key: &str,
) -> anyhow::Result<Option<&'a Map<String, Value>>> {
    match fields.get(key) {
        None => Ok(None),
        Some(value) => value
            .as_object()
            .map(Some)
            .ok_or_else(|| anyhow::anyhow!("{key} must be an object")),
    }
}

fn ensure_entry_in_project(
    conn: &Connection,
    entry_id: &str,
    project_id: &str,
) -> anyhow::Result<()> {
    let owned: i64 = conn.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM codex_entries WHERE id = ?1 AND project_id = ?2
         )",
        params![entry_id, project_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        owned == 1,
        "codex entry '{entry_id}' is not in project '{project_id}'"
    );
    Ok(())
}

fn ensure_scene_in_project(
    conn: &Connection,
    scene_id: &str,
    project_id: &str,
) -> anyhow::Result<()> {
    let owned: i64 = conn.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM tree_nodes
             WHERE id = ?1 AND project_id = ?2 AND node_type = 'scene'
         )",
        params![scene_id, project_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        owned == 1,
        "phase anchor '{scene_id}' is not a scene in project '{project_id}'"
    );
    Ok(())
}

fn ensure_definition_in_project(
    conn: &Connection,
    definition_id: &str,
    project_id: &str,
) -> anyhow::Result<()> {
    let owned: i64 = conn.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM codex_detail_definitions
             WHERE id = ?1 AND project_id = ?2
         )",
        params![definition_id, project_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        owned == 1,
        "detail definition '{definition_id}' is not in project '{project_id}'"
    );
    Ok(())
}

fn ensure_phase_in_project(
    conn: &Connection,
    phase_id: &str,
    project_id: &str,
) -> anyhow::Result<()> {
    let owned: i64 = conn.query_row(
        "SELECT EXISTS(
            SELECT 1
              FROM codex_entry_phases phase
              JOIN codex_entries entry ON entry.id = phase.entry_id
             WHERE phase.id = ?1 AND entry.project_id = ?2
         )",
        params![phase_id, project_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        owned == 1,
        "phase '{phase_id}' is not in project '{project_id}'"
    );
    Ok(())
}

fn write_result(
    entity_id: String,
    version: i64,
    change_event_uid: String,
    maintenance_transaction_id: String,
) -> Value {
    json!({
        "entityId": entity_id,
        "version": version,
        "changeEventUid": change_event_uid,
        "maintenanceTransactionId": maintenance_transaction_id,
    })
}

fn record_manual_mutation_fields(
    conn: &Connection,
    payload: &AgentCodexMutationPayload,
    operation: &str,
    entity_id: &str,
    updated_at: &str,
) -> anyhow::Result<()> {
    // `surface` is the trusted route selector for this legacy command. AI/MCP
    // callers may reuse the mutation implementation, but they must not become
    // human owners merely by writing a renderer-controlled field.
    if payload.surface.as_deref() != Some("manual") {
        return Ok(());
    }
    match operation {
        "relation.create" | "relation.delete" => {
            crate::narrative_extraction::record_human_field_write(
                conn,
                &payload.project_id,
                "codex-relation",
                entity_id,
                &[
                    "/fromCodexId",
                    "/toCodexId",
                    "/relationType",
                    "/directionality",
                    "/forwardLabel",
                    "/inverseLabel",
                    "/semanticKey",
                ],
                updated_at,
            )
        }
        "phase.create" | "phase.update" | "phase.aggregate" | "phase.delete" => {
            crate::narrative_extraction::record_human_field_write(
                conn,
                &payload.project_id,
                "codex-phase",
                entity_id,
                &[
                    "/label",
                    "/anchorNodeId",
                    "/summaryOverride",
                    "/contentOverride",
                    "/contextModeOverride",
                    "/detailOverrides",
                ],
                updated_at,
            )
        }
        "detail.definition.create" | "detail.definition.update" | "detail.definition.delete" => {
            crate::narrative_extraction::record_human_field_write(
                conn,
                &payload.project_id,
                "codex-detail-definition",
                entity_id,
                &[
                    "/typeSlug",
                    "/name",
                    "/fieldType",
                    "/fieldConfig",
                    "/sortOrder",
                    "/includeInContext",
                ],
                updated_at,
            )?;
            if let Some(binding) = payload
                .fields
                .get("semanticBinding")
                .and_then(Value::as_object)
            {
                if let Some(binding_id) = binding.get("id").and_then(Value::as_str) {
                    crate::narrative_extraction::record_human_field_write(
                        conn,
                        &payload.project_id,
                        "codex-detail-semantic-binding",
                        binding_id,
                        &[
                            "/definitionId",
                            "/facetKey",
                            "/projectionKind",
                            "/temporalPolicy",
                            "/source",
                            "/confirmed",
                        ],
                        updated_at,
                    )?;
                }
            }
            Ok(())
        }
        "detail.value.upsert" => {
            let definition_id = required_string(&payload.fields, "definitionId")?;
            let path = format!("/details/{}", json_pointer_segment(&definition_id));
            crate::narrative_extraction::record_human_field_write(
                conn,
                &payload.project_id,
                "codex-entry",
                &required_string(&payload.fields, "entryId")?,
                &[path.as_str()],
                updated_at,
            )
        }
        "tag.create" | "tag.update" | "tag.delete" => {
            crate::narrative_extraction::record_human_field_write(
                conn,
                &payload.project_id,
                "codex-tag",
                entity_id,
                &["/name", "/color", "/typeFilter"],
                updated_at,
            )
        }
        "type.create" | "type.update" | "type.delete" => {
            crate::narrative_extraction::record_human_field_write(
                conn,
                &payload.project_id,
                "codex-type",
                entity_id,
                &["/label", "/color", "/paletteIndex", "/icon", "/sortOrder"],
                updated_at,
            )
        }
        other => anyhow::bail!("unsupported manual Codex authority operation '{other}'"),
    }
}

fn phase_replay_forward_operation(payload: &AgentCodexMutationPayload) -> Option<&'static str> {
    use NarrativeChangeOrigin::{Redo, Undo};
    match (payload.origin, payload.operation.as_str()) {
        (Undo, "phase.create") | (Redo, "phase.delete") => Some("phase.delete"),
        (Undo, "phase.delete") | (Redo, "phase.create") => Some("phase.create"),
        (Undo | Redo, "phase.update" | "phase.aggregate") => Some("phase.update"),
        _ => None,
    }
}

/// 型つきの段階再生で、元の前進の取引が指定の項目を送ったかを調べる。
/// 元の取引の event は、project と前進の event の UID で引き、
/// `UNIQUE(project_id, canonical_change_event_uid, event_ordinal)` の索引に乗せる。
const TYPED_PHASE_REPLAY_PATH_SQL: &str = "SELECT 1
   FROM narrative_change_transactions transaction_row
   JOIN narrative_change_events event_row
     ON event_row.project_id = transaction_row.project_id
    AND event_row.canonical_change_event_uid = transaction_row.source_change_event_uid
  WHERE transaction_row.id = ?1
    AND transaction_row.project_id = ?2
    AND event_row.transaction_id = transaction_row.id
    AND json_extract(event_row.object_key_json, '$.kind') = 'codex-phase'
    AND json_extract(event_row.object_key_json, '$.phaseId') = ?3
    AND EXISTS (
        SELECT 1 FROM json_each(event_row.changed_paths_json) path
         WHERE path.value = ?4
    )";

#[derive(PartialEq, Eq, Hash)]
pub(crate) enum CodexWriteTarget {
    Entry(String),
    Phase(String),
    Detail(String),
    Relation(String),
    SceneBody(String),
    Node(String),
}

/// 元の行と台帳の対応は変えず、通知先だけを初出順に足す。
pub(crate) fn append_target_events(
    conn: &Connection,
    project_id: &str,
    session_id: &str,
    timestamp: i64,
    targets: &[CodexWriteTarget],
) -> anyhow::Result<()> {
    use CodexWriteTarget::*;
    if targets.is_empty() {
        return Ok(());
    }
    let mut seen = std::collections::HashSet::new();
    let mut events = Vec::new();
    for target in targets {
        if !seen.insert(target) {
            continue;
        }
        let (domain, op, entity, id) = match target {
            Entry(id) => ("codex", "entry.update", "codex_entry", id),
            Phase(id) => ("codex", "phase.update", "phase", id),
            Detail(id) => ("codex", "detail.value.upsert", "detail", id),
            Relation(id) => ("codex", "relation.update", "relation", id),
            SceneBody(id) => ("editor", "scene.content_update", "tree_batch", id),
            Node(id) => ("tree", "tree.node.patch", "tree_node", id),
        };
        events.push(AppendChangeEvent {
            event_uid: uuid::Uuid::new_v4().to_string(),
            // 改名の題・概要も canonical_scene_snapshot で場面と確認済み。
            scene_id: matches!(target, SceneBody(_) | Node(_)).then(|| id.clone()),
            domain: domain.into(),
            op_type: op.into(),
            entity_type: Some(entity.into()),
            entity_id: Some(id.clone()),
            payload: match target {
                SceneBody(_) => r#"{"via":"codexRename"}"#.into(),
                _ => "{}".into(),
            },
            timestamp,
        });
    }
    crate::change_events::append_change_events_in_tx(conn, project_id, session_id, &events)?;
    Ok(())
}

fn detail_write_targets(
    conn: &Connection,
    payload: &AgentCodexMutationPayload,
) -> anyhow::Result<Vec<CodexWriteTarget>> {
    match payload.operation.as_str() {
        "detail.value.upsert" => Ok(vec![CodexWriteTarget::Entry(required_string(
            &payload.fields,
            "entryId",
        )?)]),
        "detail.definition.update" | "detail.definition.delete" => {
            // 定義の作成は一覧の再読だけで足りる。削除前に値の持ち主を拾う。
            let mut stmt = conn.prepare(
                "SELECT e.id FROM codex_detail_values v
                   JOIN codex_entries e ON e.id = v.entry_id
                  WHERE e.project_id = ?1 AND v.definition_id = ?2 ORDER BY e.id",
            )?;
            let definition_id = required_string(&payload.fields, "definitionId")?;
            let rows = stmt.query_map(params![payload.project_id, definition_id], |row| {
                Ok(CodexWriteTarget::Entry(row.get(0)?))
            })?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        }
        _ => Ok(Vec::new()),
    }
}

fn validate_mutation_identity(payload: &AgentCodexMutationPayload) -> anyhow::Result<bool> {
    anyhow::ensure!(
        !payload.project_id.trim().is_empty(),
        "projectId is required"
    );
    anyhow::ensure!(
        !payload.request_id.trim().is_empty(),
        "requestId is required"
    );
    anyhow::ensure!(
        !payload.session_id.trim().is_empty(),
        "sessionId is required"
    );
    anyhow::ensure!(!payload.event_uid.trim().is_empty(), "eventUid is required");
    let is_replay = matches!(
        payload.origin,
        NarrativeChangeOrigin::Undo | NarrativeChangeOrigin::Redo
    );
    let complete_lineage = payload
        .original_transaction_id
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty())
        && payload
            .undo_journal_id
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty());
    anyhow::ensure!(
        is_replay == complete_lineage
            && (is_replay
                || (payload.original_transaction_id.is_none()
                    && payload.undo_journal_id.is_none())),
        "undo/redo origin requires originalTransactionId and undoJournalId"
    );
    Ok(is_replay)
}

fn mutation_request<'a>(request_id: &'a str, payload_hash: &'a str) -> IdempotencyRequest<'a> {
    IdempotencyRequest {
        domain: "agent_codex_mutate",
        request_id: Some(request_id),
        payload_hash,
        conflict_marker: "CODEX_MUTATION_REQUEST_CONFLICT",
    }
}

pub(crate) fn normalize_relation_category(raw: &str) -> anyhow::Result<String> {
    use crate::narrative_extraction::scene_body_declaration::replaces_in_title;
    use unicode_normalization::UnicodeNormalization;

    let normalized: String = raw.nfc().collect();
    let category = normalized.trim();
    anyhow::ensure!(
        (1..=40).contains(&category.chars().count()) && !category.chars().any(replaces_in_title),
        "invalid relation category"
    );
    Ok(category.to_owned())
}

pub(crate) fn restored_relation_category(row: &Value) -> (Option<String>, Option<&str>) {
    if let (Some(name), Some(source @ ("ai" | "human"))) =
        (row["category"].as_str(), row["categorySource"].as_str())
    {
        if let Ok(category) = normalize_relation_category(name) {
            return (Some(category), Some(source));
        }
    }
    (None, None)
}

// 分類は関係の版・指紋・欄の権限から独立している。変更した関係だけを通知する。
fn relation_category_set(
    db: &Database,
    payload: AgentCodexMutationPayload,
    renderer_context: Option<&RendererCanonicalWriteContext>,
) -> anyhow::Result<Value> {
    let context = renderer_context.ok_or_else(|| anyhow::anyhow!("renderer context required"))?;
    validate_renderer_authority_context_for_routes(context, &["human-direct"])?;
    anyhow::ensure!(
        payload.origin == NarrativeChangeOrigin::Human
            && payload.surface.as_deref() == Some("manual"),
        "relation category requires a manual human write"
    );
    validate_mutation_identity(&payload)?;
    let hash = canonical_write_payload_fingerprint("agent_codex_mutate", &payload)?;
    let request = mutation_request(&payload.request_id, &hash);
    db.with_conn(|conn| {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> anyhow::Result<Value> {
            if let Some(response) = load_idempotent_response(conn, &request)? {
                return Ok(response);
            }
            let response = apply_relation_categories(conn, &payload)?;
            insert_idempotent_response(conn, &request, &payload.project_id, &response)?;
            Ok(response)
        })();
        match result {
            Ok(value) => {
                grimodex_core::commit_or_rollback(conn)?;
                Ok(value)
            }
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    })
}

fn apply_relation_categories(
    conn: &Connection,
    payload: &AgentCodexMutationPayload,
) -> anyhow::Result<Value> {
    let source = required_string(&payload.fields, "source")?;
    anyhow::ensure!(matches!(source.as_str(), "ai" | "human"), "invalid source");
    let items = payload
        .fields
        .get("items")
        .and_then(Value::as_array)
        .filter(|items| (1..=500).contains(&items.len()))
        .ok_or_else(|| anyhow::anyhow!("expected 1 to 500 relation category items"))?;
    let mut seen = std::collections::HashSet::new();
    let mut applied = Vec::new();
    let mut skipped = Vec::new();
    let mut changed = Vec::new();
    let mut lookup =
        conn.prepare("SELECT project_id, version FROM codex_relations WHERE id = ?1")?;
    let mut update = conn.prepare(
        "UPDATE codex_relations SET category = ?1, category_source = ?2
          WHERE id = ?3 AND project_id = ?4 AND version = ?5
            AND ((?6 = 'ai' AND category IS NULL)
              OR (?6 = 'human' AND (category IS NOT ?1 OR category_source IS NOT ?2)))",
    )?;
    for item in items {
        let id = item["id"]
            .as_str()
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| anyhow::anyhow!("relation id is required"))?;
        anyhow::ensure!(seen.insert(id), "duplicate relation id");
        let base = item["baseVersion"]
            .as_i64()
            .ok_or_else(|| anyhow::anyhow!("baseVersion is required"))?;
        let category = match item.get("category") {
            Some(Value::String(raw)) => Some(normalize_relation_category(raw)?),
            Some(Value::Null) if source == "human" => None,
            _ => anyhow::bail!("invalid relation category"),
        };
        let live = lookup
            .query_row([id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })
            .optional()?;
        if let Some((project, _)) = &live {
            anyhow::ensure!(
                project == &payload.project_id,
                "relation belongs to another project"
            );
        }
        if source == "human" {
            anyhow::ensure!(
                live.is_some_and(|(_, version)| version == base),
                "relation version conflict"
            );
        }
        let author = category.as_ref().map(|_| source.as_str());
        if update.execute(params![
            category,
            author,
            id,
            payload.project_id,
            base,
            source
        ])? == 1
        {
            changed.push(CodexWriteTarget::Relation(id.to_owned()));
        } else if source == "ai" {
            skipped.push(id);
            continue;
        }
        applied.push(id);
    }
    append_target_events(
        conn,
        &payload.project_id,
        &payload.session_id,
        chrono::Utc::now().timestamp_millis(),
        &changed,
    )?;
    Ok(json!({"appliedIds": applied, "skippedIds": skipped}))
}

fn run_mutation<F>(
    db: &Database,
    mut payload: AgentCodexMutationPayload,
    operation: &'static str,
    mutate: F,
    renderer_context: Option<&RendererCanonicalWriteContext>,
) -> anyhow::Result<Value>
where
    F: FnOnce(&Connection, &AgentCodexMutationPayload, &str) -> anyhow::Result<(String, i64)>,
{
    let is_replay = validate_mutation_identity(&payload)?;
    let forward_operation = phase_replay_forward_operation(&payload);
    let event_uid = payload.event_uid.clone();
    let request_id = payload.request_id.clone();
    if forward_operation.is_some() {
        payload.undo_journal_id = None;
    }
    let payload_hash = canonical_write_payload_fingerprint("agent_codex_mutate", &payload)?;
    let timestamp = chrono::Utc::now().timestamp_millis();
    let now = chrono::Utc::now().to_rfc3339();

    db.with_conn(|conn| {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> anyhow::Result<Value> {
            let idempotency_request = mutation_request(&request_id, &payload_hash);
            if let Some(response) = load_idempotent_response(conn, &idempotency_request)? {
                return Ok(response);
            }
            if let Some(expected_op_type) = forward_operation {
                let original_transaction_id = payload
                    .original_transaction_id
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("originalTransactionId is required"))?;
                let phase_id = required_string(&payload.fields, "phaseId")?;
                require_typed_inverse_lineage_in_project(
                    conn,
                    &payload.project_id,
                    original_transaction_id,
                    "codex",
                    &phase_id,
                )?;
                let forward_sequence = conn
                    .query_row(
                        "SELECT transaction_row.source_change_event_sequence
                           FROM narrative_change_transactions transaction_row
                           JOIN change_events canonical
                             ON canonical.project_id = transaction_row.project_id
                            AND canonical.event_uid = transaction_row.source_change_event_uid
                          WHERE transaction_row.id = ?1
                            AND transaction_row.project_id = ?2
                            AND canonical.entity_type = 'phase'
                            AND canonical.op_type = ?3",
                        params![
                            original_transaction_id,
                            payload.project_id,
                            expected_op_type
                        ],
                        |row| row.get::<_, i64>(0),
                    )
                    .optional()?
                    .ok_or_else(|| {
                        anyhow::anyhow!(
                            "typed inverse Change Feed lineage does not match the forward phase operation"
                        )
                    })?;
                if expected_op_type == "phase.update" {
                    for key in ["summaryOverride", "detailOverrides"] {
                        if !payload.fields.contains_key(key) {
                            continue;
                        }
                        let path = format!("/{key}");
                        let changed = conn
                            .query_row(
                                TYPED_PHASE_REPLAY_PATH_SQL,
                                params![original_transaction_id, payload.project_id, phase_id, path],
                                |row| row.get::<_, i64>(0),
                            )
                            .optional()?
                            .is_some();
                        anyhow::ensure!(
                            changed,
                            "typed inverse Change Feed lineage does not include {path}"
                        );
                    }
                }
                // 復元より古い再生は、版や行の照合より先に断る。
                anyhow::ensure!(
                    !restore_marker_newer_than(conn, &payload.project_id, forward_sequence)?,
                    REPLAY_SUPERSEDED_BY_RESTORE
                );
                if payload.operation == "phase.create" {
                    require_version_above_deleted_phase(
                        conn,
                        &payload.project_id,
                        &phase_id,
                        &payload.fields,
                    )?;
                }
            } else if is_replay {
                require_replay_lineage_in_project(
                    conn,
                    &payload.project_id,
                    payload
                        .original_transaction_id
                        .as_deref()
                        .ok_or_else(|| anyhow::anyhow!("originalTransactionId is required"))?,
                    payload
                        .undo_journal_id
                        .as_deref()
                        .ok_or_else(|| anyhow::anyhow!("undoJournalId is required"))?,
                )?;
            }
            let mut target = codex_feed_target(&payload, operation)?;
            let before = codex_feed_snapshot(conn, &payload, operation)?;
            let mut targets = detail_write_targets(conn, &payload)?;
            // 詳細定義の削除は、その定義の値を持つ phase の値を cascade で消す。
            // phase の台帳の after は値を含むので、変わった phase の事象を同じ transaction に残す。
            let phase_cascade = if operation == "detail.definition.delete" {
                crate::phase_cascade_feed::collect_for_definition(
                    conn,
                    &payload.project_id,
                    &required_string(&payload.fields, "definitionId")?,
                )?
            } else {
                Vec::new()
            };
            let (entity_id, version) = mutate(conn, &payload, &event_uid)?;
            let phase_cascade_events =
                crate::phase_cascade_feed::update_events(conn, phase_cascade, "/detailOverrides")?;
            for event in &phase_cascade_events {
                let id = event.object_key["phaseId"].as_str().ok_or_else(|| anyhow::anyhow!("missing cascade phase id"))?;
                targets.push(CodexWriteTarget::Phase(id.into()));
            }
            if operation == "detail.value.upsert" {
                target.object_key = json!({
                    "kind": "codex-detail-value",
                    "valueId": entity_id,
                });
            }
            let after = codex_feed_snapshot(conn, &payload, operation)?;
            let mutation_kind = if operation == "detail.value.upsert" && before.is_none() {
                "create"
            } else {
                target.mutation_kind
            };
            if payload.origin == NarrativeChangeOrigin::Human {
                record_manual_mutation_fields(conn, &payload, operation, &entity_id, &now)?;
            }
            let canonical_payload = json!({
                "surface": payload.surface.as_deref().unwrap_or("manual"),
                "operation": operation,
            })
            .to_string();
            let canonical_payload = if let Some(context) = renderer_context {
                canonical_payload_with_authority_context(&canonical_payload, context)
            } else {
                canonical_payload
            };
            let append = append_canonical_and_narrative_change_in_tx(
                conn,
                &payload.project_id,
                &payload.session_id,
                &AppendChangeEvent {
                    event_uid: event_uid.clone(),
                    scene_id: None,
                    domain: "codex".to_string(),
                    op_type: operation.to_string(),
                    entity_type: Some(operation.split('.').next().unwrap_or("codex").to_string()),
                    entity_id: Some(entity_id.clone()),
                    payload: canonical_payload,
                    timestamp,
                },
                &AppendNarrativeChangeTransactionInput {
                    project_id: payload.project_id.clone(),
                    request_id: request_id.clone(),
                    source_domain: operation.to_string(),
                    source_change_event_uid: event_uid.clone(),
                    cause_kind: match payload.origin {
                        NarrativeChangeOrigin::Undo => NarrativeChangeCauseKind::Undo,
                        NarrativeChangeOrigin::Redo => NarrativeChangeCauseKind::Redo,
                        _ => NarrativeChangeCauseKind::Forward,
                    },
                    origin: payload.origin,
                    original_transaction_id: payload.original_transaction_id.clone(),
                    commit_id: None,
                    journal_id: None,
                    undo_journal_id: payload.undo_journal_id.clone(),
                    application_ids: Vec::new(),
                    occurred_at: now.clone(),
                    events: [NarrativeChangeEventInput {
                        object_key: target.object_key,
                        change_kind: target.change_kind.to_string(),
                        mutation_kind: mutation_kind.to_string(),
                        before_version: snapshot_version(before.as_ref()),
                        before_digest: before
                            .as_ref()
                            .map(narrative_snapshot_digest)
                            .transpose()?,
                        after_version: snapshot_version(after.as_ref()),
                        after_digest: after.as_ref().map(narrative_snapshot_digest).transpose()?,
                        changed_paths: target.changed_paths.clone(),
                        text_impact: None,
                        structural_impact: Some(json!({
                            "changedPaths": target.changed_paths,
                        })),
                    }]
                    .into_iter()
                    .chain(phase_cascade_events)
                    .collect(),
                },
            )?;
            append_target_events(conn, &payload.project_id, &payload.session_id, timestamp, &targets)?;
            let response = write_result(
                entity_id,
                version,
                event_uid.clone(),
                append.narrative.transaction_id,
            );
            insert_idempotent_response(conn, &idempotency_request, &payload.project_id, &response)?;
            Ok(response)
        })();
        match result {
            Ok(value) => {
                grimodex_core::commit_or_rollback(conn)?;
                Ok(value)
            }
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    })
}

fn relation_create(
    conn: &Connection,
    payload: &AgentCodexMutationPayload,
    _event_uid: &str,
) -> anyhow::Result<(String, i64)> {
    let relation_id = required_string(&payload.fields, "relationId")?;
    let from_id = required_string(&payload.fields, "fromCodexId")?;
    let to_id = required_string(&payload.fields, "toCodexId")?;
    anyhow::ensure!(from_id != to_id, "from and to must differ");
    ensure_entry_in_project(conn, &from_id, &payload.project_id)?;
    ensure_entry_in_project(conn, &to_id, &payload.project_id)?;
    let relation_type =
        optional_string(&payload.fields, "relationType")?.unwrap_or_else(|| "custom".to_string());
    let directionality = optional_string(&payload.fields, "directionality")?
        .unwrap_or_else(|| "directed".to_string());
    anyhow::ensure!(
        directionality == "directed" || directionality == "symmetric",
        "invalid directionality"
    );
    let forward =
        normalize_relation_label(&optional_string(&payload.fields, "label")?.unwrap_or_default());
    anyhow::ensure!(!forward.is_empty(), "label is required");
    let inverse = optional_string(&payload.fields, "inverseLabel")?
        .map(|value| normalize_relation_label(&value))
        .filter(|value| !value.is_empty());
    let inverse = if directionality == "symmetric" {
        let value = inverse.unwrap_or_else(|| forward.clone());
        anyhow::ensure!(value == forward, "symmetric relation labels must match");
        Some(value)
    } else {
        inverse
    };
    let semantic_key = build_codex_relation_semantic_key(
        &payload.project_id,
        &from_id,
        &to_id,
        &relation_type,
        &directionality,
        &forward,
        inverse.as_deref(),
    );
    let now = chrono::Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO codex_relations
            (id, project_id, from_codex_id, to_codex_id, relation_type, label,
             directionality, inverse_label, semantic_key, version, depth_hint,
             source_map_edge_id, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1, ?10, ?11, ?12, ?12)",
        params![
            relation_id,
            payload.project_id,
            from_id,
            to_id,
            relation_type,
            forward,
            directionality,
            inverse,
            semantic_key,
            optional_i64(&payload.fields, "depthHint")?,
            optional_string(&payload.fields, "sourceMapEdgeId")?,
            now,
        ],
    )?;
    Ok((relation_id, 1))
}

fn relation_delete(
    conn: &Connection,
    payload: &AgentCodexMutationPayload,
    _event_uid: &str,
) -> anyhow::Result<(String, i64)> {
    let relation_id = required_string(&payload.fields, "relationId")?;
    let deleted = conn.execute(
        "DELETE FROM codex_relations WHERE id = ?1 AND project_id = ?2",
        params![relation_id, payload.project_id],
    )?;
    anyhow::ensure!(deleted == 1, "codex relation '{relation_id}' not found");
    crate::structure_health::resolve_deleted_health_subjects_in_tx(
        conn,
        &payload.project_id,
        "relation",
        [relation_id.as_str()],
        chrono::Utc::now().timestamp_millis(),
    )?;
    Ok((relation_id, 0))
}

/// 画面の Undo／Redo が段階を作り直す時は、直近の削除で消した版より大きい版を求める。
/// 直近の記録が削除でない時と、消した版が分からないか負の時も断る。
fn require_version_above_deleted_phase(
    conn: &Connection,
    project_id: &str,
    phase_id: &str,
    fields: &Map<String, Value>,
) -> anyhow::Result<()> {
    let identity = crate::canonical_feed_snapshots::object_key_identity(
        &json!({"kind": "codex-phase", "phaseId": phase_id}),
    )?;
    let deleted_version = conn
        .query_row(
            "SELECT event.before_version
               FROM narrative_change_object_heads head
               JOIN narrative_change_events event
                 ON event.project_id = head.project_id AND event.id = head.event_id
              WHERE head.project_id = ?1 AND head.object_identity = ?2
                AND event.mutation_kind = 'delete'",
            params![project_id, identity],
            |row| row.get::<_, Option<i64>>(0),
        )
        .optional()?
        .flatten();
    let requested = optional_i64(fields, "version")?;
    anyhow::ensure!(
        matches!(
            (requested, deleted_version),
            (Some(next), Some(deleted)) if next > deleted && deleted >= 0
        ),
        "phase '{phase_id}' version conflict"
    );
    Ok(())
}

fn phase_summary_for_storage(
    payload: &AgentCodexMutationPayload,
    current: Option<String>,
) -> anyhow::Result<Option<String>> {
    if !payload.fields.contains_key("summaryOverride") {
        return Ok(current);
    }
    let Some(summary) = optional_string(&payload.fields, "summaryOverride")? else {
        return Ok(None);
    };
    let origin = match (payload.origin, payload.operation.as_str()) {
        // 取り消し・やり直しは保存時のバイト列をそのまま戻す。
        (NarrativeChangeOrigin::Undo | NarrativeChangeOrigin::Redo, _) => return Ok(Some(summary)),
        (NarrativeChangeOrigin::Human | NarrativeChangeOrigin::Import, _) => SummaryOrigin::Text,
        (NarrativeChangeOrigin::Restore, "phase.create") => {
            // 項目の復元と同じく、読める非正規の文書も作成時に整える。
            anyhow::ensure!(
                is_summary_document(&summary) || is_valid_stored_summary(&summary),
                "summaryOverride requires a readable document or legacy text"
            );
            SummaryOrigin::Unmarked
        }
        (
            NarrativeChangeOrigin::AiApply
            | NarrativeChangeOrigin::Restore
            | NarrativeChangeOrigin::Migration,
            _,
        ) => anyhow::bail!("summaryOverride is not accepted from this origin"),
    };
    Ok(Some(normalize_summary_for_storage(
        &summary,
        &origin,
        current.as_deref(),
    )))
}

fn phase_create(
    conn: &Connection,
    payload: &AgentCodexMutationPayload,
    _event_uid: &str,
) -> anyhow::Result<(String, i64)> {
    let phase_id = required_string(&payload.fields, "phaseId")?;
    let entry_id = required_string(&payload.fields, "entryId")?;
    ensure_entry_in_project(conn, &entry_id, &payload.project_id)?;
    let anchor = optional_string(&payload.fields, "anchorNodeId")?;
    if let Some(anchor_id) = anchor.as_deref() {
        ensure_scene_in_project(conn, anchor_id, &payload.project_id)?;
    }
    if payload.fields.get("requireScanStaging") == Some(&Value::Bool(true)) {
        crate::scan_staging_authority::require_scan_staging(
            conn,
            &payload.project_id,
            &[
                ("codex_entries", Some(entry_id.as_str())),
                ("tree_nodes", anchor.as_deref()),
            ],
        )?;
    }
    let label = optional_string(&payload.fields, "label")?.unwrap_or_default();
    let now = optional_string(&payload.fields, "createdAt")?
        .unwrap_or_else(|| chrono::Utc::now().to_rfc3339());
    crate::narrative_extraction::ensure_phase_id_available(conn, &phase_id)?;
    let requested = optional_i64(&payload.fields, "version")?.unwrap_or(0);
    let version = if requested > 0 {
        // 画面は削除した版の次を指定する。
        crate::restore_version::RestoreTable::Phases.recreate(
            conn,
            &payload.project_id,
            &phase_id,
            None,
            requested - 1,
        )?
    } else {
        requested
    };
    conn.execute(
        "INSERT INTO codex_entry_phases
            (id, entry_id, anchor_node_id, label, summary_override,
             content_override, context_mode_override, version, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)",
        params![
            phase_id,
            entry_id,
            anchor,
            label,
            phase_summary_for_storage(payload, None)?,
            optional_string(&payload.fields, "contentOverride")?,
            optional_string(&payload.fields, "contextModeOverride")?,
            version,
            now,
        ],
    )?;
    replace_phase_overrides(conn, &phase_id, &payload.project_id, &payload.fields)?;
    Ok((phase_id, version))
}

fn replace_phase_overrides(
    conn: &Connection,
    phase_id: &str,
    project_id: &str,
    fields: &Map<String, Value>,
) -> anyhow::Result<()> {
    if !fields.contains_key("detailOverrides") {
        return Ok(());
    }
    conn.execute(
        "DELETE FROM codex_phase_detail_overrides WHERE phase_id = ?1",
        params![phase_id],
    )?;
    for item in object_array(fields, "detailOverrides")? {
        let definition_id = required_string(item, "definitionId")?;
        ensure_definition_in_project(conn, &definition_id, project_id)?;
        conn.execute(
            "INSERT INTO codex_phase_detail_overrides (phase_id, definition_id, value)
             VALUES (?1, ?2, ?3)",
            params![phase_id, definition_id, optional_string(item, "value")?],
        )?;
    }
    Ok(())
}

type PhasePatchCurrentRow = (
    String,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    i64,
);

fn phase_patch(
    conn: &Connection,
    payload: &AgentCodexMutationPayload,
    _event_uid: &str,
) -> anyhow::Result<(String, i64)> {
    let phase_id = required_string(&payload.fields, "phaseId")?;
    let base_version = required_i64(&payload.fields, "baseVersion")?;
    let current: Option<PhasePatchCurrentRow> = conn
        .query_row(
            // codex_entries にも version があるので、列は phase で修飾する（無修飾だと
            // `ambiguous column name: version` で、通常のフェーズの更新が必ず失敗する）。
            "SELECT phase.entry_id, phase.label, phase.anchor_node_id, phase.summary_override,
                    phase.content_override, phase.context_mode_override, phase.version
             FROM codex_entry_phases phase
             JOIN codex_entries entry ON entry.id = phase.entry_id
              AND entry.project_id = ?2
             WHERE phase.id = ?1",
            params![phase_id, payload.project_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            },
        )
        .optional()?;
    let Some(current) = current else {
        let is_replay = matches!(
            payload.origin,
            NarrativeChangeOrigin::Undo | NarrativeChangeOrigin::Redo
        );
        anyhow::ensure!(!is_replay, "phase version conflict");
        return Err(rusqlite::Error::QueryReturnedNoRows.into());
    };
    anyhow::ensure!(current.6 == base_version, "phase version conflict");
    let label = if payload.fields.contains_key("label") {
        optional_string(&payload.fields, "label")?.unwrap_or_default()
    } else {
        current.1
    };
    let anchor = nullable_sql_string(&payload.fields, "anchorNodeId", current.2)?;
    if let Some(anchor_id) = anchor.as_deref() {
        ensure_scene_in_project(conn, anchor_id, &payload.project_id)?;
    }
    let summary = phase_summary_for_storage(payload, current.3)?;
    let content = nullable_sql_string(&payload.fields, "contentOverride", current.4)?;
    let context = nullable_sql_string(&payload.fields, "contextModeOverride", current.5)?;
    let next_version = base_version + 1;
    let updated = conn.execute(
        "UPDATE codex_entry_phases
            SET label = ?1, anchor_node_id = ?2, summary_override = ?3,
                content_override = ?4, context_mode_override = ?5,
                version = ?6, updated_at = ?7
          WHERE id = ?8 AND version = ?9",
        params![
            label,
            anchor,
            summary,
            content,
            context,
            next_version,
            chrono::Utc::now().to_rfc3339(),
            phase_id,
            base_version,
        ],
    )?;
    anyhow::ensure!(updated == 1, "phase version conflict");
    replace_phase_overrides(conn, &phase_id, &payload.project_id, &payload.fields)?;
    Ok((phase_id, next_version))
}

fn phase_delete(
    conn: &Connection,
    payload: &AgentCodexMutationPayload,
    _event_uid: &str,
) -> anyhow::Result<(String, i64)> {
    let phase_id = required_string(&payload.fields, "phaseId")?;
    ensure_phase_in_project(conn, &phase_id, &payload.project_id)?;
    let expected = optional_i64(&payload.fields, "expectedVersion")?;
    let deleted = match expected {
        Some(version) => conn.execute(
            "DELETE FROM codex_entry_phases
              WHERE id = ?1 AND version = ?2
                AND EXISTS (
                    SELECT 1
                      FROM codex_entries entry
                     WHERE entry.id = codex_entry_phases.entry_id
                       AND entry.project_id = ?3
                )",
            params![phase_id, version, payload.project_id],
        )?,
        None => conn.execute(
            "DELETE FROM codex_entry_phases
              WHERE id = ?1
                AND EXISTS (
                    SELECT 1
                      FROM codex_entries entry
                     WHERE entry.id = codex_entry_phases.entry_id
                       AND entry.project_id = ?2
                )",
            params![phase_id, payload.project_id],
        )?,
    };
    anyhow::ensure!(
        deleted == 1,
        "phase '{phase_id}' version conflict or not found"
    );
    Ok((phase_id, 0))
}

fn definition_create(
    conn: &Connection,
    payload: &AgentCodexMutationPayload,
    _event_uid: &str,
) -> anyhow::Result<(String, i64)> {
    let definition_id = required_string(&payload.fields, "definitionId")?;
    let now = chrono::Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO codex_detail_definitions
            (id, project_id, type_slug, name, field_type, field_config,
             sort_order, include_in_context, version, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, ?9, ?9)",
        params![
            definition_id,
            payload.project_id,
            required_string(&payload.fields, "typeSlug")?,
            required_string(&payload.fields, "name")?,
            optional_string(&payload.fields, "fieldType")?.unwrap_or_else(|| "text".to_string()),
            optional_string(&payload.fields, "fieldConfig")?,
            optional_f64(&payload.fields, "sortOrder")?.unwrap_or(0.0),
            optional_bool_int(&payload.fields, "includeInContext")?.unwrap_or(0),
            now,
        ],
    )?;
    if let Some(binding) = optional_object(&payload.fields, "semanticBinding")? {
        conn.execute(
            "INSERT INTO codex_detail_semantic_bindings
                (id, project_id, definition_id, facet_key, projection_kind,
                 temporal_policy, source, confirmed, version, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, ?9, ?9)",
            params![
                required_string(binding, "id")?,
                payload.project_id,
                definition_id,
                required_string(binding, "facetKey")?,
                required_string(binding, "projectionKind")?,
                required_string(binding, "temporalPolicy")?,
                required_string(binding, "source")?,
                optional_bool_int(binding, "confirmed")?.unwrap_or(0),
                now,
            ],
        )?;
    }
    Ok((definition_id, 0))
}

fn optional_f64(fields: &Map<String, Value>, key: &str) -> anyhow::Result<Option<f64>> {
    match fields.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(value)) => value
            .as_f64()
            .map(Some)
            .ok_or_else(|| anyhow::anyhow!("{key} must be a number")),
        Some(_value) => Err(anyhow::anyhow!("{key} must be a number or null")),
    }
}

fn definition_update(
    conn: &Connection,
    payload: &AgentCodexMutationPayload,
    _event_uid: &str,
) -> anyhow::Result<(String, i64)> {
    let definition_id = required_string(&payload.fields, "definitionId")?;
    ensure_definition_in_project(conn, &definition_id, &payload.project_id)?;
    let base_version = required_i64(&payload.fields, "baseVersion")?;
    let mut assignments = Vec::new();
    let mut values = Vec::new();
    for (key, column) in [
        ("name", "name"),
        ("fieldType", "field_type"),
        ("fieldConfig", "field_config"),
    ] {
        if payload.fields.contains_key(key) {
            assignments.push(format!("{column} = ?"));
            values.push(match optional_string(&payload.fields, key)? {
                Some(value) => SqlValue::Text(value),
                None => SqlValue::Null,
            });
        }
    }
    if payload.fields.contains_key("sortOrder") {
        assignments.push("sort_order = ?".to_string());
        values.push(match optional_f64(&payload.fields, "sortOrder")? {
            Some(value) => SqlValue::Real(value),
            None => SqlValue::Null,
        });
    }
    if payload.fields.contains_key("includeInContext") {
        assignments.push("include_in_context = ?".to_string());
        values.push(SqlValue::Integer(
            optional_bool_int(&payload.fields, "includeInContext")?.unwrap_or(0),
        ));
    }
    anyhow::ensure!(!assignments.is_empty(), "definition update has no fields");
    let next_version = base_version + 1;
    assignments.push("version = ?".to_string());
    values.push(SqlValue::Integer(next_version));
    assignments.push("updated_at = ?".to_string());
    values.push(SqlValue::Text(chrono::Utc::now().to_rfc3339()));
    values.push(SqlValue::Text(definition_id.clone()));
    values.push(SqlValue::Text(payload.project_id.clone()));
    values.push(SqlValue::Integer(base_version));
    let sql = format!(
        "UPDATE codex_detail_definitions
            SET {}
          WHERE id = ? AND project_id = ? AND version = ?",
        assignments.join(", ")
    );
    let updated = conn.execute(&sql, params_from_iter(values.iter()))?;
    anyhow::ensure!(updated == 1, "detail definition version conflict");
    Ok((definition_id, next_version))
}

fn definition_delete(
    conn: &Connection,
    payload: &AgentCodexMutationPayload,
    _event_uid: &str,
) -> anyhow::Result<(String, i64)> {
    let definition_id = required_string(&payload.fields, "definitionId")?;
    let deleted = conn.execute(
        "DELETE FROM codex_detail_definitions WHERE id = ?1 AND project_id = ?2",
        params![definition_id, payload.project_id],
    )?;
    anyhow::ensure!(
        deleted == 1,
        "detail definition '{definition_id}' not found"
    );
    Ok((definition_id, 0))
}

fn value_upsert(
    conn: &Connection,
    payload: &AgentCodexMutationPayload,
    _event_uid: &str,
) -> anyhow::Result<(String, i64)> {
    let entry_id = required_string(&payload.fields, "entryId")?;
    let definition_id = required_string(&payload.fields, "definitionId")?;
    ensure_entry_in_project(conn, &entry_id, &payload.project_id)?;
    ensure_definition_in_project(conn, &definition_id, &payload.project_id)?;
    let value = optional_string(&payload.fields, "value")?;
    let now = chrono::Utc::now().to_rfc3339();
    let existing: Option<(String, i64)> = conn
        .query_row(
            "SELECT id, version FROM codex_detail_values
             WHERE entry_id = ?1 AND definition_id = ?2",
            params![entry_id, definition_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let (id, version) = match existing {
        None => {
            let id = optional_string(&payload.fields, "valueId")?
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            conn.execute(
                "INSERT INTO codex_detail_values
                    (id, entry_id, definition_id, value, version, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, 1, ?5, ?5)",
                params![id, entry_id, definition_id, value, now],
            )?;
            (id, 1)
        }
        Some((id, live_version)) => {
            let base_version = required_i64(&payload.fields, "baseVersion")?;
            anyhow::ensure!(
                base_version == live_version,
                "detail value version conflict"
            );
            let version = base_version + 1;
            let updated = conn.execute(
                "UPDATE codex_detail_values
                    SET value = ?1, version = ?2, updated_at = ?3
                  WHERE id = ?4 AND version = ?5",
                params![value, version, now, id, base_version],
            )?;
            anyhow::ensure!(updated == 1, "detail value version conflict");
            (id, version)
        }
    };
    Ok((id, version))
}

fn tag_create(
    conn: &Connection,
    payload: &AgentCodexMutationPayload,
    _event_uid: &str,
) -> anyhow::Result<(String, i64)> {
    let tag_id = required_string(&payload.fields, "tagId")?;
    conn.execute(
        "INSERT INTO codex_tags (id, project_id, name, color, type_filter, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            tag_id,
            payload.project_id,
            required_string(&payload.fields, "name")?,
            optional_string(&payload.fields, "color")?,
            optional_string(&payload.fields, "typeFilter")?,
            optional_string(&payload.fields, "createdAt")?
                .unwrap_or_else(|| chrono::Utc::now().to_rfc3339()),
        ],
    )?;
    Ok((tag_id, 0))
}

fn tag_update(
    conn: &Connection,
    payload: &AgentCodexMutationPayload,
    _event_uid: &str,
) -> anyhow::Result<(String, i64)> {
    let tag_id = required_string(&payload.fields, "tagId")?;
    let current = conn
        .query_row(
            "SELECT name, color, type_filter FROM codex_tags
              WHERE id = ?1 AND project_id = ?2",
            params![tag_id, payload.project_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| anyhow::anyhow!("codex tag '{tag_id}' not found in project"))?;
    anyhow::ensure!(
        payload.fields.contains_key("name")
            || payload.fields.contains_key("color")
            || payload.fields.contains_key("typeFilter"),
        "tag update has no fields"
    );
    let name = if payload.fields.contains_key("name") {
        required_string(&payload.fields, "name")?
    } else {
        current.0
    };
    let color = if payload.fields.contains_key("color") {
        optional_string(&payload.fields, "color")?
    } else {
        current.1
    };
    let type_filter = if payload.fields.contains_key("typeFilter") {
        optional_string(&payload.fields, "typeFilter")?
    } else {
        current.2
    };
    conn.execute(
        "UPDATE codex_tags SET name = ?1, color = ?2, type_filter = ?3
          WHERE id = ?4 AND project_id = ?5",
        params![name, color, type_filter, tag_id, payload.project_id],
    )?;
    Ok((tag_id, 0))
}

fn tag_delete(
    conn: &Connection,
    payload: &AgentCodexMutationPayload,
    _event_uid: &str,
) -> anyhow::Result<(String, i64)> {
    let tag_id = required_string(&payload.fields, "tagId")?;
    let deleted = conn.execute(
        "DELETE FROM codex_tags WHERE id = ?1 AND project_id = ?2",
        params![tag_id, payload.project_id],
    )?;
    anyhow::ensure!(deleted == 1, "codex tag '{tag_id}' not found in project");
    Ok((tag_id, 0))
}

fn type_create(
    conn: &Connection,
    payload: &AgentCodexMutationPayload,
    _event_uid: &str,
) -> anyhow::Result<(String, i64)> {
    let type_id = required_string(&payload.fields, "typeId")?;
    conn.execute(
        "INSERT INTO codex_types
            (id, project_id, slug, label, color, palette_index, icon,
             is_builtin, sort_order, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            type_id,
            payload.project_id,
            required_string(&payload.fields, "slug")?,
            required_string(&payload.fields, "label")?,
            optional_string(&payload.fields, "color")?.unwrap_or_else(|| "#888888".to_string()),
            optional_i64(&payload.fields, "paletteIndex")?,
            optional_string(&payload.fields, "icon")?,
            optional_bool_int(&payload.fields, "isBuiltin")?.unwrap_or(0),
            optional_f64(&payload.fields, "sortOrder")?.unwrap_or(0.0),
            optional_string(&payload.fields, "createdAt")?
                .unwrap_or_else(|| chrono::Utc::now().to_rfc3339()),
        ],
    )?;
    Ok((type_id, 0))
}

fn type_update(
    conn: &Connection,
    payload: &AgentCodexMutationPayload,
    _event_uid: &str,
) -> anyhow::Result<(String, i64)> {
    let type_id = required_string(&payload.fields, "typeId")?;
    let current = conn
        .query_row(
            "SELECT label, color, palette_index, icon, sort_order FROM codex_types
              WHERE id = ?1 AND project_id = ?2",
            params![type_id, payload.project_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<i64>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, f64>(4)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| anyhow::anyhow!("codex type '{type_id}' not found in project"))?;
    anyhow::ensure!(
        ["label", "color", "paletteIndex", "icon", "sortOrder"]
            .iter()
            .any(|field| payload.fields.contains_key(*field)),
        "type update has no fields"
    );
    let label = if payload.fields.contains_key("label") {
        required_string(&payload.fields, "label")?
    } else {
        current.0
    };
    let color = if payload.fields.contains_key("color") {
        required_string(&payload.fields, "color")?
    } else {
        current.1
    };
    let palette_index = if payload.fields.contains_key("paletteIndex") {
        optional_i64(&payload.fields, "paletteIndex")?
    } else {
        current.2
    };
    let sort_order = if payload.fields.contains_key("sortOrder") {
        optional_f64(&payload.fields, "sortOrder")?
            .ok_or_else(|| anyhow::anyhow!("sortOrder is required"))?
    } else {
        current.4
    };
    let icon = if payload.fields.contains_key("icon") {
        optional_string(&payload.fields, "icon")?
    } else {
        current.3
    };
    conn.execute(
        "UPDATE codex_types
            SET label = ?1, color = ?2, palette_index = ?3, icon = ?4,
                sort_order = ?5
          WHERE id = ?6 AND project_id = ?7",
        params![
            label,
            color,
            palette_index,
            icon,
            sort_order,
            type_id,
            payload.project_id
        ],
    )?;
    Ok((type_id, 0))
}

fn type_delete(
    conn: &Connection,
    payload: &AgentCodexMutationPayload,
    _event_uid: &str,
) -> anyhow::Result<(String, i64)> {
    let type_id = required_string(&payload.fields, "typeId")?;
    let is_builtin = conn
        .query_row(
            "SELECT is_builtin FROM codex_types WHERE id = ?1 AND project_id = ?2",
            params![type_id, payload.project_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()?
        .ok_or_else(|| anyhow::anyhow!("codex type '{type_id}' not found in project"))?;
    anyhow::ensure!(is_builtin == 0, "cannot delete a builtin codex type");
    conn.execute(
        "DELETE FROM codex_types WHERE id = ?1 AND project_id = ?2",
        params![type_id, payload.project_id],
    )?;
    Ok((type_id, 0))
}

pub fn agent_codex_mutate_impl(
    db: &Database,
    payload: AgentCodexMutationPayload,
) -> anyhow::Result<Value> {
    agent_codex_mutate_internal(db, payload, None)
}

pub fn renderer_agent_codex_mutate_impl(
    db: &Database,
    payload: AgentCodexMutationPayload,
    context: RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    anyhow::ensure!(
        !payload.project_id.trim().is_empty(),
        "projectId is required"
    );
    anyhow::ensure!(
        !payload.session_id.trim().is_empty(),
        "sessionId is required"
    );
    anyhow::ensure!(
        payload.request_id == context.request_id,
        "agent Codex mutation requestId does not match canonical authority context"
    );
    anyhow::ensure!(
        payload.event_uid == context.event_uid,
        "agent Codex mutation eventUid does not match canonical authority context"
    );
    anyhow::ensure!(
        payload.origin == context.origin,
        "agent Codex mutation origin does not match canonical authority context"
    );
    anyhow::ensure!(
        payload.original_transaction_id == context.original_transaction_id,
        "agent Codex mutation originalTransactionId does not match canonical authority context"
    );
    anyhow::ensure!(
        payload.undo_journal_id == context.undo_journal_id,
        "agent Codex mutation undoJournalId does not match canonical authority context"
    );
    validate_renderer_authority_context_for_routes(&context, &["interactive-agent-command"])?;
    agent_codex_mutate_internal(db, payload, Some(context))
}

/// Human/import/history/restore renderer entry point for the same typed
/// aggregate writer. Keeping this symbol separate from the Agent entry point
/// makes the command-family split explicit while preserving one Native core.
pub fn renderer_codex_mutate_impl(
    db: &Database,
    payload: AgentCodexMutationPayload,
    context: RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    anyhow::ensure!(
        !payload.project_id.trim().is_empty(),
        "projectId is required"
    );
    anyhow::ensure!(
        !payload.session_id.trim().is_empty(),
        "sessionId is required"
    );
    anyhow::ensure!(
        payload.request_id == context.request_id,
        "Codex mutation requestId does not match canonical authority context"
    );
    anyhow::ensure!(
        payload.event_uid == context.event_uid,
        "Codex mutation eventUid does not match canonical authority context"
    );
    anyhow::ensure!(
        payload.origin == context.origin,
        "Codex mutation origin does not match canonical authority context"
    );
    anyhow::ensure!(
        payload.original_transaction_id == context.original_transaction_id,
        "Codex mutation originalTransactionId does not match canonical authority context"
    );
    anyhow::ensure!(
        payload.undo_journal_id == context.undo_journal_id,
        "Codex mutation undoJournalId does not match canonical authority context"
    );
    validate_renderer_authority_context_for_routes(
        &context,
        &[
            "human-direct",
            "import-apply",
            "history-replay",
            "restore-or-migration",
        ],
    )?;
    // Only `phase_create` verifies the marker, so no other operation may ask.
    match payload.fields.get("requireScanStaging") {
        None | Some(Value::Bool(false)) => {}
        Some(Value::Bool(true)) if payload.operation == "phase.create" => {}
        Some(_) => anyhow::bail!("requireScanStaging is only a boolean of phase.create"),
    }
    agent_codex_mutate_internal(db, payload, Some(context))
}

fn validate_summary_form(payload: &AgentCodexMutationPayload) -> anyhow::Result<()> {
    let Some(form) = payload.fields.get("summaryForm") else {
        return Ok(());
    };
    anyhow::ensure!(
        payload.origin == NarrativeChangeOrigin::Redo
            && matches!(payload.operation.as_str(), "phase.create" | "phase.update"),
        "summaryForm is only allowed when redoing phase.create or phase.update"
    );
    anyhow::ensure!(
        form.as_str() == Some("stored")
            && payload
                .fields
                .get("summaryOverride")
                .is_some_and(Value::is_string),
        "summaryForm must be stored and summaryOverride must be a string"
    );
    Ok(())
}

fn agent_codex_mutate_internal(
    db: &Database,
    payload: AgentCodexMutationPayload,
    renderer_context: Option<RendererCanonicalWriteContext>,
) -> anyhow::Result<Value> {
    validate_summary_form(&payload)?;
    let operation = payload.operation.clone();
    let renderer_context = renderer_context.as_ref();
    match operation.as_str() {
        "relation.category.set" => relation_category_set(db, payload, renderer_context),
        "relation.create" => run_mutation(
            db,
            payload,
            "relation.create",
            relation_create,
            renderer_context,
        ),
        "relation.delete" => run_mutation(
            db,
            payload,
            "relation.delete",
            relation_delete,
            renderer_context,
        ),
        "phase.create" => run_mutation(db, payload, "phase.create", phase_create, renderer_context),
        "phase.update" | "phase.aggregate" => {
            run_mutation(db, payload, "phase.update", phase_patch, renderer_context)
        }
        "phase.delete" => run_mutation(db, payload, "phase.delete", phase_delete, renderer_context),
        "detail.definition.create" => run_mutation(
            db,
            payload,
            "detail.definition.create",
            definition_create,
            renderer_context,
        ),
        "detail.definition.update" => run_mutation(
            db,
            payload,
            "detail.definition.update",
            definition_update,
            renderer_context,
        ),
        "detail.definition.delete" => run_mutation(
            db,
            payload,
            "detail.definition.delete",
            definition_delete,
            renderer_context,
        ),
        "detail.value.upsert" => run_mutation(
            db,
            payload,
            "detail.value.upsert",
            value_upsert,
            renderer_context,
        ),
        "tag.create" => run_mutation(db, payload, "tag.create", tag_create, renderer_context),
        "tag.update" => run_mutation(db, payload, "tag.update", tag_update, renderer_context),
        "tag.delete" => run_mutation(db, payload, "tag.delete", tag_delete, renderer_context),
        "type.create" => run_mutation(db, payload, "type.create", type_create, renderer_context),
        "type.update" => run_mutation(db, payload, "type.update", type_update, renderer_context),
        "type.delete" => run_mutation(db, payload, "type.delete", type_delete, renderer_context),
        other => anyhow::bail!("unsupported Codex mutation '{other}'"),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use grimodex_core::summary_document::summary_doc_from_plain;

    fn test_db() -> Database {
        let db = crate::test_support::current_schema_memory().expect("current schema fixture");
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id, title) VALUES ('p1', 'One'), ('p2', 'Two');
                 INSERT INTO codex_types (id, project_id, slug, label)
                   VALUES ('t1', 'p1', 'person', 'Person'),
                          ('t2', 'p2', 'person', 'Person');
                 INSERT INTO codex_entries (id, project_id, type, name)
                   VALUES ('e1', 'p1', 'person', 'One'),
                          ('e2', 'p2', 'person', 'Two');
                 INSERT INTO codex_detail_definitions
                   (id, project_id, type_slug, name)
                   VALUES ('d1', 'p1', 'person', 'One detail'),
                          ('d2', 'p2', 'person', 'Two detail');
                 INSERT INTO tree_nodes (id, project_id, node_type, title)
                   VALUES ('scene1', 'p1', 'scene', 'One scene'),
                          ('folder1', 'p1', 'folder', 'One folder'),
                          ('scene2', 'p2', 'scene', 'Two scene');",
            )?;
            Ok(())
        })
        .expect("seed database");
        db
    }

    fn mutation(
        project_id: &str,
        operation: &str,
        fields: serde_json::Value,
    ) -> AgentCodexMutationPayload {
        AgentCodexMutationPayload {
            operation: operation.to_string(),
            project_id: project_id.to_string(),
            request_id: uuid::Uuid::new_v4().to_string(),
            session_id: "session".to_string(),
            event_uid: uuid::Uuid::new_v4().to_string(),
            origin: NarrativeChangeOrigin::Human,
            original_transaction_id: None,
            undo_journal_id: None,
            surface: Some("manual".to_string()),
            fields: fields.as_object().expect("object fields").clone(),
        }
    }

    #[test]
    fn codex_mutation_retry_ignores_transport_session_and_event_identity() {
        let db = test_db();
        let payload = mutation(
            "p1",
            "tag.create",
            json!({
                "tagId": "tag-retry",
                "name": "Retry tag",
                "color": "#123456",
            }),
        );
        let first = agent_codex_mutate_impl(&db, payload.clone()).expect("first tag create");

        let mut retry = payload.clone();
        retry.session_id = "session-after-restart".to_string();
        retry.event_uid = "event-after-restart".to_string();
        let replayed = agent_codex_mutate_impl(&db, retry).expect("durable tag replay");
        assert_eq!(replayed, first);

        let mut conflict = payload;
        conflict.fields.insert(
            "name".to_string(),
            Value::String("Different tag".to_string()),
        );
        let error = agent_codex_mutate_impl(&db, conflict).expect_err("payload conflict");
        assert!(error
            .to_string()
            .contains("CODEX_MUTATION_REQUEST_CONFLICT"));
        db.with_conn(|conn| {
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM codex_tags WHERE id = 'tag-retry'",
                    [],
                    |row| row.get::<_, i64>(0),
                )?,
                1
            );
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_change_transactions",
                    [],
                    |row| row.get::<_, i64>(0),
                )?,
                1
            );
            Ok(())
        })
        .expect("inspect tag retry");
    }

    #[test]
    fn relation_create_rejects_cross_project_entries() {
        let db = test_db();
        let result = agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "relation.create",
                json!({
                    "relationId": "r1",
                    "fromCodexId": "e1",
                    "toCodexId": "e2",
                    "label": "knows",
                }),
            ),
        );

        assert!(result.is_err());
        assert_eq!(
            db.with_conn(|conn| {
                Ok(
                    conn.query_row("SELECT COUNT(*) FROM codex_relations", [], |row| {
                        row.get::<_, i64>(0)
                    })?,
                )
            })
            .expect("count relations"),
            0
        );
    }

    fn typed_replay(
        mut payload: AgentCodexMutationPayload,
        origin: NarrativeChangeOrigin,
        original_transaction_id: &str,
    ) -> AgentCodexMutationPayload {
        payload.origin = origin;
        payload.original_transaction_id = Some(original_transaction_id.to_string());
        payload.undo_journal_id = Some(uuid::Uuid::new_v4().to_string());
        payload
    }

    const HUMAN_DIRECT_CONTROLS: [&str; 6] = [
        "runtime-policy",
        "actor-context",
        "typed-writer",
        "occ",
        "change-event",
        "change-feed",
    ];
    const HISTORY_REPLAY_CONTROLS: [&str; 6] = [
        "original-transaction",
        "journal-lineage",
        "typed-writer",
        "occ",
        "change-event",
        "change-feed",
    ];
    const INTERACTIVE_AGENT_CONTROLS: [&str; 9] = [
        "knowledge-write-policy",
        "stable-request-id",
        "agent-provenance",
        "field-authority",
        "typed-writer",
        "occ",
        "undo-journal",
        "change-event",
        "change-feed",
    ];

    /// renderer の入口へ渡る文脈。ID は payload の物をそのまま写す。
    fn renderer_context(
        payload: &AgentCodexMutationPayload,
        route: &str,
        caller: &str,
        controls: &[&str],
    ) -> RendererCanonicalWriteContext {
        let mut context = json!({
            "requestId": payload.request_id,
            "eventUid": payload.event_uid,
            "origin": payload.origin,
            "authorityRoute": route,
            "caller": caller,
            "controls": controls,
            "originalTransactionId": payload.original_transaction_id,
            "undoJournalId": payload.undo_journal_id,
        });
        if route == "interactive-agent-command" {
            context["provenance"] = json!({"requestId": payload.request_id, "traceId": "trace"});
        }
        serde_json::from_value(context).expect("renderer context")
    }

    /// 画面の通常の書込み（human-direct）。
    fn screen_write(db: &Database, payload: AgentCodexMutationPayload) -> anyhow::Result<Value> {
        let context =
            renderer_context(&payload, "human-direct", "human-ui", &HUMAN_DIRECT_CONTROLS);
        renderer_codex_mutate_impl(db, payload, context)
    }

    /// 画面の Undo／Redo（history-replay）。
    fn history_write(db: &Database, payload: AgentCodexMutationPayload) -> anyhow::Result<Value> {
        let context = renderer_context(
            &payload,
            "history-replay",
            "undo-redo-command",
            &HISTORY_REPLAY_CONTROLS,
        );
        renderer_codex_mutate_impl(db, payload, context)
    }

    fn category_request(source: &str, items: Value) -> AgentCodexMutationPayload {
        mutation(
            "p1",
            "relation.category.set",
            json!({"source":source,"items":items}),
        )
    }

    fn item(id: &str, category: impl Serialize) -> Value {
        json!({"id":id,"baseVersion":1,"category":category})
    }

    pub(crate) fn set_category(
        db: &Database,
        project: &str,
        id: &str,
        source: &str,
        category: Option<&str>,
    ) -> anyhow::Result<()> {
        let mut request = category_request(source, json!([item(id, category)]));
        request.project_id = project.into();
        assert_eq!(
            screen_write(db, request)?,
            json!({"appliedIds":[id],"skippedIds":[]})
        );
        Ok(())
    }

    fn category_db() -> Database {
        let db = test_db();
        db.with_conn(|conn| {
            conn.execute_batch("INSERT INTO codex_entries (id,project_id,type) VALUES
                    ('a','p1','person'), ('b','p2','person');
                INSERT INTO codex_relations (id,project_id,from_codex_id,to_codex_id,label) VALUES
                    ('a1','p1','a','e1','A'),('b1','p1','a','e1','B'),
                    ('c1','p1','a','e1','C'),('d1','p1','a','e1','D'),('foreign','p2','b','e2','E');")?;
            Ok(())
        }).unwrap();
        db
    }

    fn category_rows(db: &Database) -> Vec<Map<String, Value>> {
        db.execute("SELECT * FROM codex_relations ORDER BY id", &[], "all")
            .unwrap()
    }

    fn category_counts(db: &Database) -> [usize; 4] {
        [
            "change_events",
            "idempotency_requests",
            "narrative_change_transactions",
            "undo_journal",
        ]
        .map(|table| {
            db.execute(&format!("SELECT 1 FROM {table}"), &[], "all")
                .unwrap()
                .len()
        })
    }

    #[test]
    fn relation_category_preserves_row_and_notifies_only_changes() -> anyhow::Result<()> {
        let db = category_db();
        let original = category_rows(&db);
        let mut expected = original.clone();
        let initial = category_counts(&db);
        set_category(&db, "p1", "a1", "human", Some(" か\u{3099} "))?;
        expected[0].insert("category".into(), json!("が"));
        expected[0].insert("category_source".into(), json!("human"));
        assert_eq!(category_rows(&db), expected);
        let request = category_request("ai", json!([item("b1", "家族"), item("c1", "仲間")]));
        let result = screen_write(&db, request.clone())?;
        assert_eq!(result, json!({"appliedIds":["b1","c1"],"skippedIds":[]}));
        let counts = category_counts(&db);
        assert_eq!(
            counts,
            [initial[0] + 3, initial[1] + 2, initial[2], initial[3]]
        );
        for (index, name) in [(1, "家族"), (2, "仲間")] {
            expected[index].insert("category".into(), json!(name));
            expected[index].insert("category_source".into(), json!("ai"));
        }
        assert_eq!(category_rows(&db), expected);
        assert_eq!(screen_write(&db, request.clone())?, result);
        let mut conflict = request;
        conflict.fields.insert("source".into(), json!("human"));
        assert!(screen_write(&db, conflict)
            .unwrap_err()
            .to_string()
            .contains("CODEX_MUTATION_REQUEST_CONFLICT"));
        assert_eq!(category_counts(&db), counts);
        let mixed = category_request(
            "ai",
            json!([item("a1","X"),item("b1","家族"),item("c1","X"),
            {"id":"d1","baseVersion":2,"category":"X"},item("missing","X")]),
        );
        assert_eq!(
            screen_write(&db, mixed)?,
            json!({"appliedIds":[],"skippedIds":["a1","b1","c1","d1","missing"]})
        );
        assert_eq!(category_rows(&db), expected);
        assert_eq!(category_counts(&db)[0], counts[0]);
        set_category(&db, "p1", "b1", "human", Some("家族"))?;
        expected[1].insert("category_source".into(), json!("human"));
        assert_eq!(category_rows(&db), expected);
        assert_eq!(category_counts(&db)[0], counts[0] + 1);
        db.execute(
            "CREATE TRIGGER reject_same BEFORE UPDATE ON codex_relations WHEN OLD.id='b1'
                    BEGIN SELECT RAISE(ABORT,'unexpected update'); END",
            &[],
            "run",
        )?;
        set_category(&db, "p1", "b1", "human", Some("家族"))?;
        assert_eq!(category_counts(&db)[0], counts[0] + 1);
        set_category(&db, "p1", "a1", "human", None)?;
        assert_eq!(category_rows(&db)[0], original[0]);
        assert_eq!(category_counts(&db)[0], counts[0] + 2);
        assert_eq!(category_counts(&db)[2..], initial[2..]);
        assert!(db.execute("SELECT id FROM codex_relations WHERE (category IS NULL) <> (category_source IS NULL) OR category=''",&[],"all")?.is_empty());
        Ok(())
    }

    #[test]
    fn relation_category_refuses_invalid_batches_and_non_renderer_routes() {
        let db = category_db();
        let original = category_rows(&db);
        let before = category_counts(&db);
        let reject = |payload| {
            assert!(screen_write(&db, payload).is_err());
            assert_eq!(category_rows(&db), original);
            assert_eq!(category_counts(&db), before);
        };
        for source in ["ai", "human"] {
            let one = item("a1", "分類");
            let request = || category_request(source, json!([one]));
            let mut payload = request();
            payload.origin = NarrativeChangeOrigin::AiApply;
            reject(payload);
            let mut payload = request();
            payload.surface = Some("import".into());
            reject(payload);
            reject(category_request(source, json!([])));
            reject(category_request(source, json!([one, one])));
            reject(category_request(
                source,
                json!([one, item("foreign", "分類")]),
            ));
            reject(category_request(
                source,
                json!([one,{"id":"b1","baseVersion":1}]),
            ));
            reject(category_request(
                source,
                Value::Array((0..501).map(|i| item(&format!("r{i}"), "名")).collect()),
            ));
            for invalid in [
                "",
                "　 ",
                "x\u{0}y",
                "x\ny",
                "x\u{200b}y",
                "x\u{2028}y",
                "x\u{2029}y",
                &"字".repeat(41),
            ] {
                reject(category_request(source, json!([one, item("b1", invalid)])));
            }
            assert!(agent_codex_mutate_impl(&db, request()).is_err());
            for (route, caller, origin, controls) in [
                (
                    "import-apply",
                    "import-session",
                    NarrativeChangeOrigin::Import,
                    &[
                        "import-policy",
                        "source-package-evidence",
                        "typed-writer",
                        "occ",
                        "change-event",
                        "change-feed",
                    ][..],
                ),
                (
                    "restore-or-migration",
                    "restore-controller",
                    NarrativeChangeOrigin::Restore,
                    &[
                        "exclusive-system-operation",
                        "semantic-epoch-event",
                        "full-rebuild-marker",
                    ][..],
                ),
                (
                    "history-replay",
                    "history-controller",
                    NarrativeChangeOrigin::Undo,
                    &HISTORY_REPLAY_CONTROLS[..],
                ),
                (
                    "interactive-agent-command",
                    "chat-tool-executor",
                    NarrativeChangeOrigin::AiApply,
                    &INTERACTIVE_AGENT_CONTROLS[..],
                ),
            ] {
                let mut payload = request();
                payload.origin = origin;
                if route == "history-replay" {
                    payload.original_transaction_id = Some("tx".into());
                    payload.undo_journal_id = Some("journal".into());
                }
                let context = renderer_context(&payload, route, caller, controls);
                validate_renderer_authority_context_for_routes(&context, &[route]).unwrap();
                let result = if route == "interactive-agent-command" {
                    renderer_agent_codex_mutate_impl(&db, payload, context)
                } else {
                    renderer_codex_mutate_impl(&db, payload, context)
                };
                assert!(result.is_err());
                assert_eq!(category_rows(&db), original);
                assert_eq!(category_counts(&db), before);
            }
        }
        reject(category_request("other", json!([item("a1", "分類")])));
        reject(category_request("ai", json!([item("a1", Value::Null)])));
        reject(category_request(
            "human",
            json!([item("a1", "分類"), item("missing", "分類")]),
        ));
        reject(category_request(
            "human",
            json!([item("a1","分類"),{"id":"b1","baseVersion":2,"category":null}]),
        ));
    }

    #[test]
    fn relation_category_database_error_is_atomic_for_both_sources() -> anyhow::Result<()> {
        let db = category_db();
        db.execute(
            "CREATE TRIGGER abort_second BEFORE UPDATE ON codex_relations WHEN OLD.id='b1'
                    BEGIN SELECT RAISE(ABORT,'second item'); END",
            &[],
            "run",
        )?;
        let before = (category_rows(&db), category_counts(&db));
        for source in ["human", "ai"] {
            let request = category_request(source, json!([item("a1", "家族"), item("b1", "仲間")]));
            assert!(screen_write(&db, request)
                .unwrap_err()
                .to_string()
                .contains("second item"));
            assert_eq!((category_rows(&db), category_counts(&db)), before);
        }
        Ok(())
    }

    fn transaction_id(response: &Value) -> String {
        response["maintenanceTransactionId"]
            .as_str()
            .expect("maintenance transaction id")
            .to_string()
    }

    /// 段階の (id, 版, 概要) の一覧と、再生に関わる各表の全行。
    type PhaseReplayState = (Vec<(String, i64, Option<String>)>, Vec<Vec<Vec<SqlValue>>>);

    /// 拒否の前後で比べる状態を読む。
    fn phase_replay_state(db: &Database) -> PhaseReplayState {
        db.with_conn(|conn| {
            let mut statement = conn.prepare(
                "SELECT id, version, summary_override FROM codex_entry_phases ORDER BY id",
            )?;
            let phases = statement
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let tables = [
                "codex_entry_phases",
                "codex_phase_detail_overrides",
                "codex_detail_definitions",
                "codex_detail_values",
                "narrative_field_authority",
                "change_events",
                "narrative_change_transactions",
                "narrative_change_events",
                "narrative_change_object_heads",
                "narrative_change_cursors",
                "narrative_change_sets",
                "idempotency_requests",
            ]
            .into_iter()
            .map(|table| {
                let mut stmt = conn.prepare(&format!("SELECT * FROM {table} ORDER BY 1, 2, 3"))?;
                let rows = stmt.query_map([], |row| {
                    (0..row.as_ref().column_count()).map(|i| row.get(i)).collect()
                })?;
                rows.collect::<rusqlite::Result<Vec<_>>>()
            })
            .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok((phases, tables))
        })
        .expect("read replay state")
    }

    /// 指定の再生が履歴の入口で通る状態を作り、その再生の payload を返す。
    fn phase_replay_on_valid_state(
        operation: &str,
        origin: NarrativeChangeOrigin,
    ) -> (Database, AgentCodexMutationPayload) {
        prepare_phase_replay(test_db(), operation, origin)
    }

    fn prepare_phase_replay(
        db: Database,
        operation: &str,
        origin: NarrativeChangeOrigin,
    ) -> (Database, AgentCodexMutationPayload) {
        let create = json!({
            "phaseId": "phase-route", "entryId": "e1", "label": "Start",
            "summaryOverride": "Before", "detailOverrides": [],
        });
        let update = |base_version: i64, summary: &str| {
            json!({
                "phaseId": "phase-route", "baseVersion": base_version, "summaryOverride": summary,
            })
        };
        let delete = json!({"phaseId": "phase-route", "expectedVersion": 0});
        // 削除の後の作り直しは、消した版より大きい版を送る。
        let mut recreate = create.clone();
        recreate["version"] = json!(1);
        let forward = |operation: &str, fields: &Value| {
            let response = screen_write(&db, mutation("p1", operation, fields.clone()))
                .expect("forward write");
            transaction_id(&response)
        };
        let history =
            |operation: &str, origin: NarrativeChangeOrigin, fields: &Value, root: &str| {
                let payload = typed_replay(mutation("p1", operation, fields.clone()), origin, root);
                history_write(&db, payload).expect("earlier history step")
            };
        let created = forward("phase.create", &create);
        let (root, fields) = match (operation, origin) {
            ("phase.create", NarrativeChangeOrigin::Undo) => {
                (forward("phase.delete", &delete), recreate.clone())
            }
            ("phase.create", NarrativeChangeOrigin::Redo) => {
                history(
                    "phase.delete",
                    NarrativeChangeOrigin::Undo,
                    &delete,
                    &created,
                );
                (created, recreate.clone())
            }
            ("phase.update", NarrativeChangeOrigin::Undo) => (
                forward("phase.update", &update(0, "After")),
                update(1, "Before"),
            ),
            ("phase.update", NarrativeChangeOrigin::Redo) => {
                let root = forward("phase.update", &update(0, "After"));
                history(
                    "phase.update",
                    NarrativeChangeOrigin::Undo,
                    &update(1, "Before"),
                    &root,
                );
                (root, update(2, "After"))
            }
            ("phase.aggregate", _) => {
                let before = json!({"phaseId": "phase-route", "baseVersion": 1, "detailOverrides": []});
                let mut after = json!({
                    "phaseId": "phase-route", "baseVersion": 0,
                    "detailOverrides": [{"definitionId": "d1", "value": "After"}],
                });
                let root = forward(operation, &after);
                if origin == NarrativeChangeOrigin::Undo {
                    (root, before)
                } else {
                    history(operation, NarrativeChangeOrigin::Undo, &before, &root);
                    after["baseVersion"] = json!(2);
                    (root, after)
                }
            }
            ("phase.delete", NarrativeChangeOrigin::Undo) => (created, delete.clone()),
            ("phase.delete", NarrativeChangeOrigin::Redo) => {
                let root = forward("phase.delete", &delete);
                let restored = history(
                    "phase.create",
                    NarrativeChangeOrigin::Undo,
                    &recreate,
                    &root,
                );
                (
                    root,
                    json!({"phaseId": "phase-route", "expectedVersion": restored["version"]}),
                )
            }
            other => unreachable!("unexpected phase replay {other:?}"),
        };
        let payload = typed_replay(mutation("p1", operation, fields), origin, &root);
        (db, payload)
    }

    fn forward_id(db: &Database, project: &str, operation: &str, fields: Value) -> String {
        transaction_id(&screen_write(db, mutation(project, operation, fields)).expect(operation))
    }

    fn phase_summary_redo(
        operation: &str,
        raw: &str,
    ) -> (Database, AgentCodexMutationPayload, String) {
        use NarrativeChangeOrigin::{Redo, Undo};

        let db = test_db();
        let mut before = None;
        let (mut fields, undo) = if operation == "phase.create" {
            (
                json!({"phaseId": "phase", "entryId": "e1", "summaryOverride": raw}),
                mutation(
                    "p1",
                    "phase.delete",
                    json!({"phaseId": "phase", "expectedVersion": 0}),
                ),
            )
        } else {
            create_phase(&db, "phase", json!({"summaryOverride": "更新前"}));
            before = phase_replay_state(&db).0[0].2.clone();
            (
                json!({"phaseId": "phase", "baseVersion": 0, "summaryOverride": raw}),
                mutation(
                    "p1",
                    "phase.update",
                    json!({"phaseId": "phase", "baseVersion": 1, "summaryOverride": before}),
                ),
            )
        };
        let root = forward_id(&db, "p1", operation, fields.clone());
        let stored = phase_replay_state(&db).0[0]
            .2
            .clone()
            .expect("stored summary");
        if raw.is_empty() {
            assert!(stored.is_empty());
        } else {
            assert_eq!(stored, summary_doc_from_plain(raw));
        }
        history_write(&db, typed_replay(undo, Undo, &root)).expect("undo phase");
        if operation == "phase.create" {
            assert!(phase_replay_state(&db).0.is_empty());
            fields["version"] = json!(1);
        } else {
            assert_eq!(phase_replay_state(&db).0[0].2, before);
            fields["baseVersion"] = json!(2);
        }
        fields["summaryForm"] = json!("stored");
        fields["summaryOverride"] = json!(stored);
        let redo = typed_replay(mutation("p1", operation, fields), Redo, &root);
        (db, redo, stored)
    }

    fn assert_phase_summary_keeps_ai_mark(text: &str, update: &str) {
        use grimodex_core::summary_document::AiMarkAttrs;

        let marked = normalize_summary_for_storage(
            text,
            &SummaryOrigin::Ai(AiMarkAttrs {
                model: None,
                timestamp: "2026-01-01T00:00:00Z",
                chat_message_id: None,
                trace_id: None,
            }),
            None,
        );
        let (db, mut redo, _) = phase_summary_redo("phase.create", text);
        redo.fields.insert("summaryOverride".into(), json!(marked));
        history_write(&db, redo).expect("restore AI summary");
        let (id, version, stored) = phase_replay_state(&db).0.pop().expect("restored phase");
        let stored = stored.expect("stored summary");
        let doc: Value = serde_json::from_str(&stored).expect("summary document");
        let mark = &doc["content"][0]["content"][0]["marks"][0];
        assert_eq!(mark["type"], "authorship");
        assert_eq!(mark["attrs"]["source"], "ai");

        screen_write(
            &db,
            mutation(
                "p1",
                "phase.update",
                json!({"phaseId": id, "baseVersion": version, "summaryOverride": update}),
            ),
        )
        .expect("update with the same plain text");
        assert_eq!(phase_replay_state(&db).0[0].2, Some(stored));
    }

    #[test]
    fn phase_summary_update_keeps_ai_mark_for_same_plain_text() {
        assert_phase_summary_keeps_ai_mark("段階の概要", "段階の概要");
    }

    #[test]
    fn phase_summary_update_keeps_ai_mark_for_crlf() {
        assert_phase_summary_keeps_ai_mark("甲\n乙", "甲\r\n乙");
    }

    #[test]
    fn phase_summary_update_undo_and_redo_restore_stored_bytes() {
        let (db, redo, stored) = phase_summary_redo("phase.update", " 更新後\n二行目 ");
        history_write(&db, redo).expect("redo update");
        assert_eq!(phase_replay_state(&db).0[0].2, Some(stored));
    }

    #[test]
    fn phase_summary_create_redo_restores_stored_document() {
        let (db, redo, stored) = phase_summary_redo("phase.create", "作成時の概要");
        history_write(&db, redo).expect("redo creation");
        assert_eq!(phase_replay_state(&db).0[0].2, Some(stored));
    }

    #[test]
    fn phase_summary_import_wraps_document_shaped_text_without_marks() {
        let db = test_db();
        let text = summary_doc_from_plain("取込み");
        let mut create = mutation(
            "p1",
            "phase.create",
            json!({"phaseId": "phase", "entryId": "e1", "summaryOverride": text}),
        );
        create.origin = NarrativeChangeOrigin::Import;
        agent_codex_mutate_impl(&db, create).expect("import phase");
        assert_eq!(
            phase_replay_state(&db).0[0].2,
            Some(summary_doc_from_plain(&text))
        );
    }

    #[test]
    fn phase_summary_import_update_wraps_document_shaped_text_without_marks() {
        let db = test_db();
        create_phase(&db, "phase", json!({"summaryOverride": "更新前"}));
        let text = summary_doc_from_plain("取込み");
        let mut update = mutation(
            "p1",
            "phase.update",
            json!({"phaseId": "phase", "baseVersion": 0, "summaryOverride": text}),
        );
        update.origin = NarrativeChangeOrigin::Import;
        agent_codex_mutate_impl(&db, update).expect("import phase update");
        assert_eq!(
            phase_replay_state(&db).0[0].2,
            Some(summary_doc_from_plain(&text))
        );
    }

    fn assert_phase_summary_rejected(operation: &str, origin: NarrativeChangeOrigin) {
        let db = test_db();
        let fields = if operation == "phase.create" {
            json!({"phaseId": "phase", "entryId": "e1", "summaryOverride": "作成"})
        } else {
            create_phase(&db, "phase", json!({"summaryOverride": "更新前"}));
            json!({"phaseId": "phase", "baseVersion": 0, "summaryOverride": "更新後"})
        };
        let mut payload = mutation("p1", operation, fields);
        payload.origin = origin;
        let before = phase_replay_state(&db);
        let error = agent_codex_mutate_impl(&db, payload).expect_err("unsupported summary origin");
        assert!(error.to_string().contains("summaryOverride"), "{error}");
        assert_eq!(phase_replay_state(&db), before);
    }

    #[test]
    fn phase_summary_rejects_ai_apply_create() {
        assert_phase_summary_rejected("phase.create", NarrativeChangeOrigin::AiApply);
    }

    #[test]
    fn phase_summary_rejects_ai_apply_update() {
        assert_phase_summary_rejected("phase.update", NarrativeChangeOrigin::AiApply);
    }

    #[test]
    fn phase_summary_rejects_migration_update() {
        assert_phase_summary_rejected("phase.update", NarrativeChangeOrigin::Migration);
    }

    #[test]
    fn phase_summary_rejects_restore_update() {
        assert_phase_summary_rejected("phase.update", NarrativeChangeOrigin::Restore);
    }

    #[test]
    fn phase_summary_restore_normalizes_readable_documents_and_refuses_unreadable() {
        let db = test_db();
        let restore = |summary: &str| {
            let mut create = mutation(
                "p1",
                "phase.create",
                json!({"phaseId": "phase", "entryId": "e1", "summaryOverride": summary}),
            );
            create.origin = NarrativeChangeOrigin::Restore;
            agent_codex_mutate_impl(&db, create)
        };
        let before = phase_replay_state(&db);
        let error = restore(r#"{"type":"doc","content":[{"type":"text","text":"\ud800"}]}"#)
            .expect_err("unreadable summary");
        assert!(error.to_string().contains("summaryOverride"));
        assert_eq!(phase_replay_state(&db), before);
        restore(r#"{"type": "doc"}"#).expect("restore empty document");
        assert_eq!(phase_replay_state(&db).0[0].2.as_deref(), Some(""));
    }

    fn assert_summary_form_rejected(db: &Database, payload: AgentCodexMutationPayload) {
        let before = phase_replay_state(db);
        let error = agent_codex_mutate_impl(db, payload).expect_err("invalid summary form");
        assert!(error.to_string().contains("summaryForm"), "{error}");
        assert_eq!(phase_replay_state(db), before);
    }

    #[test]
    fn summary_form_is_limited_to_redo_of_phase_creation_and_update() {
        use NarrativeChangeOrigin::{AiApply, Human, Redo, Undo};

        let db = test_db();
        create_phase(&db, "phase", json!({"summaryOverride": "Before"}));
        let update = json!({"phaseId": "phase", "baseVersion": 0, "summaryOverride": "After"});
        for origin in [Human, AiApply] {
            let mut payload = mutation("p1", "phase.update", update.clone());
            payload.origin = origin;
            payload.fields.insert("summaryForm".into(), json!("stored"));
            assert_summary_form_rejected(&db, payload);
        }
        let root = forward_id(&db, "p1", "phase.update", update);
        for (operation, origin) in [("phase.update", Undo), ("phase.aggregate", Redo)] {
            let fields = json!({
                "phaseId": "phase", "baseVersion": 1,
                "summaryOverride": "Before", "summaryForm": "stored",
            });
            let replay = typed_replay(mutation("p1", operation, fields), origin, &root);
            assert_summary_form_rejected(&db, replay);
        }
        let (db, mut delete) = phase_replay_on_valid_state("phase.delete", Redo);
        delete
            .fields
            .insert("summaryOverride".into(), json!("Before"));
        delete.fields.insert("summaryForm".into(), json!("stored"));
        assert_summary_form_rejected(&db, delete);
    }

    #[test]
    fn summary_form_requires_stored_and_a_string_including_empty() {
        for operation in ["phase.create", "phase.update"] {
            let (db, redo, _) = phase_summary_redo(operation, "");
            for form in [json!("text"), json!(""), json!(1), Value::Null] {
                let mut invalid = redo.clone();
                invalid.fields.insert("summaryForm".into(), form);
                assert_summary_form_rejected(&db, invalid);
            }
            let mut invalid = redo.clone();
            invalid.fields.insert("summaryOverride".into(), Value::Null);
            assert_summary_form_rejected(&db, invalid.clone());
            invalid.fields.remove("summaryOverride");
            assert_summary_form_rejected(&db, invalid);
            agent_codex_mutate_impl(&db, redo).expect("redo empty summary");
            assert_eq!(phase_replay_state(&db).0[0].2.as_deref(), Some(""));
        }
    }

    #[test]
    fn summary_form_preserves_marked_document_bytes_and_retry_result() {
        let doc = json!({"type": "doc", "content": [{"type": "paragraph", "content": [{
            "type": "text", "text": "概要", "marks": [{"type": "authorship", "attrs": {
                "source": "ai", "timestamp": "2026-01-01T00:00:00Z",
            }}],
        }]}]});
        for raw in [
            doc.to_string(),
            serde_json::to_string_pretty(&doc).expect("formatted document"),
        ] {
            for operation in ["phase.create", "phase.update"] {
                let (db, mut redo, _) = phase_summary_redo(operation, &raw);
                // 前進の JSON は文字だが、履歴の保存値は印つき文書のまま戻す。
                redo.fields.insert("summaryOverride".into(), json!(raw));
                let result = agent_codex_mutate_impl(&db, redo.clone()).expect("redo summary");
                let after = phase_replay_state(&db);
                assert_eq!(after.0[0].2.as_deref(), Some(raw.as_str()));
                let retry = agent_codex_mutate_impl(&db, redo.clone()).expect("retry redo");
                assert_eq!(retry, result);
                assert_eq!(phase_replay_state(&db), after);

                let mut changed = redo;
                changed.fields.remove("summaryForm");
                let error = agent_codex_mutate_impl(&db, changed).expect_err("different payload");
                assert!(error
                    .to_string()
                    .contains("CODEX_MUTATION_REQUEST_CONFLICT"));
                assert_eq!(phase_replay_state(&db), after);
            }
        }
    }

    fn detail_patch(version: i64, details: &Value) -> Value {
        json!({"phaseId": "phase", "baseVersion": version, "detailOverrides": details})
    }

    #[test]
    fn phase_aggregate_round_trip_preserves_raw_values_and_forward_ownership() -> anyhow::Result<()>
    {
        use NarrativeChangeOrigin::{Redo, Undo};
        for initial in [
            None,
            Some(Value::Null),
            Some(json!("")),
            Some(json!("  元\r\n")),
        ] {
            let db = test_db();
            forward_id(
                &db,
                "p1",
                "detail.definition.create",
                json!({
                    "definitionId": "kept", "typeSlug": "person", "name": "Kept",
                }),
            );
            let details = |value: Option<Value>| {
                let mut rows = Vec::new();
                if let Some(value) = value {
                    rows.push(json!({"definitionId": "d1", "value": value}));
                }
                rows.push(json!({"definitionId": "kept", "value": "  二\n"}));
                Value::Array(rows)
            };
            let before = details(initial);
            let after = details(Some(json!("  変更\r\n")));
            forward_id(
                &db,
                "p1",
                "phase.create",
                json!({
                    "phaseId": "phase", "entryId": "e1", "label": " 名前 ",
                    "summaryOverride": " 概要\r\n", "contentOverride": " 本文\n", "detailOverrides": before,
                }),
            );
            let check = |version: i64, expected: &Value| {
                db.with_conn(|conn| {
                    let phase = crate::narrative_extraction::collect_phase_snapshot(conn, "phase")?;
                    assert_eq!(phase["version"], version);
                    assert_eq!(&phase["detailOverrides"], expected);
                    assert_eq!(
                        phase["summaryOverride"],
                        summary_doc_from_plain(" 概要\r\n")
                    );
                    assert_eq!(phase["contentOverride"], " 本文\n");
                    assert_eq!(phase["label"], " 名前 ");
                    Ok(())
                })
            };
            check(0, &before)?;
            let root = forward_id(&db, "p1", "phase.aggregate", detail_patch(0, &after));
            check(1, &after)?;
            let authority = || {
                db.with_conn(|conn| {
                    let mut stmt = conn.prepare(
                        "SELECT field_path, owner_kind, version, updated_at
                           FROM narrative_field_authority
                          WHERE project_id = 'p1' AND entity_kind = 'codex-phase'
                            AND entity_id = 'phase' ORDER BY field_path",
                    )?;
                    let rows = stmt.query_map([], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, i64>(2)?,
                            row.get::<_, String>(3)?,
                        ))
                    })?;
                    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
                })
            };
            let human = authority()?;
            assert!(human
                .iter()
                .any(|(path, owner, version, _)| path == "/detailOverrides"
                    && owner == "human"
                    && *version == 1));
            for (origin, base, expected) in [
                (Undo, 1, &before),
                (Redo, 2, &after),
                (Undo, 3, &before),
                (Redo, 4, &after),
            ] {
                let patch = mutation("p1", "phase.aggregate", detail_patch(base, expected));
                let response = history_write(&db, typed_replay(patch, origin, &root))?;
                assert_eq!(response["version"], base + 1);
                check(base + 1, expected)?;
                assert_eq!(authority()?, human);
                db.with_conn(|conn| {
                    let recorded: bool = conn.query_row(
                        "SELECT origin = ?2 AND cause_kind = ?2 AND original_transaction_id = ?3
                                AND undo_journal_id IS NULL
                           FROM narrative_change_transactions WHERE id = ?1",
                        params![transaction_id(&response), origin.as_str(), root],
                        |row| row.get(0),
                    )?;
                    assert!(recorded);
                    Ok(())
                })?;
            }
            forward_id(&db, "p1", "phase.aggregate", detail_patch(5, &before));
            check(6, &before)?;
        }
        Ok(())
    }

    #[test]
    fn phase_aggregate_requires_the_same_forward_phase_update() {
        use NarrativeChangeOrigin::{Redo, Undo};
        let db = test_db();
        let write = |op, fields| forward_id(&db, "p1", op, fields);
        let create = json!({"phaseId": "phase", "entryId": "e1", "label": "Start"});
        let delete = json!({"phaseId": "phase", "expectedVersion": 1});
        let details = json!([{"definitionId": "d1", "value": "After"}]);
        forward_id(
            &db,
            "p2",
            "phase.create",
            json!({"phaseId": "phase", "entryId": "e2"}),
        );
        let foreign = forward_id(&db, "p2", "phase.aggregate", detail_patch(0, &json!([])));
        forward_id(&db, "p2", "phase.delete", delete.clone());
        write("phase.create", json!({"phaseId": "other", "entryId": "e1"}));
        let other = write(
            "phase.aggregate",
            json!({
                "phaseId": "other", "baseVersion": 0, "detailOverrides": details,
            }),
        );
        // 項目側も同じ ID にし、段階に変更を生じる定義の削除も含める。
        write(
            "detail.definition.create",
            json!({
                "definitionId": "phase", "typeSlug": "person", "name": "Temporary",
            }),
        );
        let value = write(
            "detail.value.upsert",
            json!({
                "valueId": "phase", "entryId": "e1", "definitionId": "d1", "value": "Text",
            }),
        );
        write("phase.create", create.clone());
        write(
            "phase.aggregate",
            detail_patch(0, &json!([{"definitionId": "phase", "value": "X"}])),
        );
        let definition = write("detail.definition.delete", json!({"definitionId": "phase"}));
        let deleted = write("phase.delete", delete);
        let created = write("phase.create", create);
        let label = write(
            "phase.update",
            json!({"phaseId": "phase", "baseVersion": 0, "label": "New"}),
        );
        let summary = write(
            "phase.update",
            json!({"phaseId": "phase", "baseVersion": 1, "summaryOverride": "S"}),
        );
        let root = write("phase.aggregate", detail_patch(2, &details));
        let undo = history_write(
            &db,
            typed_replay(
                mutation("p1", "phase.update", detail_patch(3, &json!([]))),
                Undo,
                &root,
            ),
        )
        .expect("undo");
        let undo_id = transaction_id(&undo);
        let missing = uuid::Uuid::new_v4().to_string();
        let entity_error =
            "typed inverse Change Feed lineage does not identify the same project entity";
        let operation_error =
            "typed inverse Change Feed lineage does not match the forward phase operation";
        let path_error = "typed inverse Change Feed lineage does not include /detailOverrides";
        for (origin, base, target) in [(Redo, 4, details), (Undo, 5, json!([]))] {
            let control = typed_replay(
                mutation("p1", "phase.aggregate", detail_patch(base, &target)),
                origin,
                &root,
            );
            let before = phase_replay_state(&db);
            for (id, error) in [
                (&other, entity_error),
                (&foreign, entity_error),
                (&label, path_error),
                (&summary, path_error),
                (&created, operation_error),
                (&deleted, operation_error),
                (&undo_id, entity_error),
                (&value, operation_error),
                (&definition, operation_error),
                (&missing, entity_error),
            ] {
                let mut replay = control.clone();
                replay.original_transaction_id = Some(id.clone());
                assert_eq!(replay_outcome(&db, replay), error, "{id} {origin:?}");
                assert_eq!(phase_replay_state(&db), before);
            }
            history_write(&db, control).expect("matching forward transaction");
        }
    }

    #[test]
    fn phase_aggregate_and_update_check_each_submitted_key() {
        let db = test_db();
        let write = |op, fields| forward_id(&db, "p1", op, fields);
        write("phase.create", json!({"phaseId": "phase", "entryId": "e1"}));
        let label = write(
            "phase.update",
            json!({"phaseId": "phase", "baseVersion": 0, "label": "Name"}),
        );
        let details = write("phase.aggregate", detail_patch(1, &json!([])));
        let mut both = detail_patch(2, &json!([{"definitionId": "d1", "value": "Text"}]));
        both["summaryOverride"] = json!("S");
        let root = write("phase.aggregate", both);
        for (origin, start) in [
            (NarrativeChangeOrigin::Undo, 3),
            (NarrativeChangeOrigin::Redo, 5),
        ] {
            for (operation, version, wrong, key) in [
                ("phase.update", start, &label, "detailOverrides"),
                ("phase.aggregate", start + 1, &details, "summaryOverride"),
            ] {
                let mut fields = detail_patch(version, &json!([]));
                if key == "summaryOverride" {
                    fields[key] = Value::Null;
                }
                let mut replay = typed_replay(mutation("p1", operation, fields), origin, wrong);
                let before = phase_replay_state(&db);
                assert_eq!(
                    replay_outcome(&db, replay.clone()),
                    format!("typed inverse Change Feed lineage does not include /{key}")
                );
                assert_eq!(phase_replay_state(&db), before);
                replay.original_transaction_id = Some(root.clone());
                history_write(&db, replay).expect("both keys were sent");
            }
        }
    }

    fn assert_replay_conflicts_after_phase_delete(after_restore: bool) {
        use NarrativeChangeOrigin::{Redo, Undo};
        for operation in ["phase.update", "phase.aggregate"] {
            for origin in [Undo, Redo] {
                let db = if after_restore {
                    let db = phase_db_for_restore();
                    restore_another_entry(&db);
                    db
                } else {
                    test_db()
                };
                let (db, mut replay) = prepare_phase_replay(db, operation, origin);
                let version = replay.fields["baseVersion"]
                    .as_i64()
                    .expect("phase version");
                forward_id(
                    &db,
                    "p1",
                    "phase.delete",
                    json!({"phaseId": "phase-route", "expectedVersion": version}),
                );
                let before = phase_replay_state(&db);
                assert!(before.0.is_empty());
                for base in [version, -1] {
                    replay.fields.insert("baseVersion".into(), json!(base));
                    let outcome = replay_outcome(&db, replay.clone());
                    assert_eq!(phase_replay_state(&db), before);
                    assert_eq!(
                        outcome, "phase version conflict",
                        "{operation} {origin:?} {base}"
                    );
                }
            }
        }
    }

    #[test]
    fn phase_replay_conflicts_after_human_delete() {
        assert_replay_conflicts_after_phase_delete(false);
    }

    #[test]
    fn phase_replay_conflicts_after_human_delete_when_restore_precedes_edit() {
        assert_replay_conflicts_after_phase_delete(true);
    }

    #[test]
    fn human_phase_patches_distinguish_missing_row_version_and_definition() {
        let db = test_db();
        let check = |base, expected| {
            let before = phase_replay_state(&db);
            for operation in ["phase.update", "phase.aggregate"] {
                let fields =
                    detail_patch(base, &json!([{"definitionId": "missing", "value": "v"}]));
                let error =
                    screen_write(&db, mutation("p1", operation, fields)).expect_err(operation);
                assert_eq!(error.to_string(), expected, "{operation}");
                assert_eq!(phase_replay_state(&db), before);
            }
        };
        check(0, "Query returned no rows");
        forward_id(
            &db,
            "p1",
            "phase.create",
            json!({"phaseId": "phase", "entryId": "e1"}),
        );
        check(-1, "phase version conflict");
        check(0, "detail definition 'missing' is not in project 'p1'");
    }

    #[test]
    fn phase_aggregate_replay_checks_version_and_retries_by_value() {
        for origin in [NarrativeChangeOrigin::Undo, NarrativeChangeOrigin::Redo] {
            let (db, mut replay) = phase_replay_on_valid_state("phase.aggregate", origin);
            let version = replay.fields["baseVersion"].as_i64().expect("version");
            forward_id(
                &db,
                "p1",
                "phase.update",
                json!({
                    "phaseId": "phase-route", "baseVersion": version, "label": "Another edit",
                }),
            );
            let before = phase_replay_state(&db);
            assert_eq!(
                replay_outcome(&db, replay.clone()),
                "phase version conflict"
            );
            assert_eq!(phase_replay_state(&db), before);
            replay
                .fields
                .insert("baseVersion".into(), json!(version + 1));
            let first = history_write(&db, replay.clone()).expect("current version");
            let applied = phase_replay_state(&db);
            replay.undo_journal_id = Some(uuid::Uuid::new_v4().to_string());
            assert_eq!(history_write(&db, replay.clone()).expect("retry"), first);
            assert_eq!(phase_replay_state(&db), applied);
            replay.fields.insert(
                "detailOverrides".into(),
                json!([{"definitionId": "d1", "value": "Different"}]),
            );
            assert_eq!(
                replay_outcome(&db, replay),
                "CODEX_MUTATION_REQUEST_CONFLICT: request id reused with different payload"
            );
            assert_eq!(phase_replay_state(&db), applied);
        }
    }

    #[test]
    fn typed_phase_replay_uses_forward_phase_lineage() {
        let db = test_db();
        let created = agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.create",
                json!({
                    "phaseId": "phase-lineage",
                    "entryId": "e1",
                    "label": "Start",
                    "summaryOverride": "Before",
                    "detailOverrides": [],
                }),
            ),
        )
        .expect("create phase");
        let forward_id = created["maintenanceTransactionId"]
            .as_str()
            .expect("forward transaction");
        let updated = agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.update",
                json!({
                    "phaseId": "phase-lineage",
                    "baseVersion": 0,
                    "summaryOverride": "After",
                }),
            ),
        )
        .expect("update phase");
        let update_id = updated["maintenanceTransactionId"]
            .as_str()
            .expect("update transaction");
        let undo = typed_replay(
            mutation(
                "p1",
                "phase.update",
                json!({
                    "phaseId": "phase-lineage",
                    "baseVersion": 1,
                    "summaryOverride": "Before",
                }),
            ),
            NarrativeChangeOrigin::Undo,
            update_id,
        );
        let result = agent_codex_mutate_impl(&db, undo);
        assert!(result.is_ok(), "a phase update inverse with its forward lineage must succeed: {result:?}; create lineage was {forward_id}");
    }

    #[test]
    fn typed_phase_replay_rejects_unrelated_operation_and_summary_lineage() {
        let db = test_db();
        let created = agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.create",
                json!({
                    "phaseId": "phase-lineage",
                    "entryId": "e1",
                    "label": "Start",
                    "detailOverrides": [],
                }),
            ),
        )
        .expect("create phase");
        let create_id = created["maintenanceTransactionId"]
            .as_str()
            .unwrap()
            .to_string();
        let renamed = agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.update",
                json!({
                    "phaseId": "phase-lineage", "baseVersion": 0, "label": "Renamed",
                }),
            ),
        )
        .expect("update label");
        let update_id = renamed["maintenanceTransactionId"]
            .as_str()
            .unwrap()
            .to_string();
        for origin in [NarrativeChangeOrigin::Undo, NarrativeChangeOrigin::Redo] {
            let mut replay = typed_replay(
                mutation(
                    "p1",
                    "phase.update",
                    json!({
                        "phaseId": "phase-lineage", "baseVersion": 1, "summaryOverride": "Summary",
                    }),
                ),
                origin,
                &update_id,
            );
            replay.request_id = format!("summary-lineage-{origin:?}");
            let err = agent_codex_mutate_impl(&db, replay).expect_err("summary lineage absent");
            assert!(err
                .to_string()
                .contains("typed inverse Change Feed lineage"));
        }

        let mut wrong_operation = typed_replay(
            mutation(
                "p1",
                "phase.update",
                json!({
                    "phaseId": "phase-lineage", "baseVersion": 1, "label": "Start",
                }),
            ),
            NarrativeChangeOrigin::Undo,
            &create_id,
        );
        wrong_operation.request_id = "wrong-forward-operation".to_string();
        let err = agent_codex_mutate_impl(&db, wrong_operation)
            .expect_err("create lineage cannot authorize an update replay");
        assert!(err
            .to_string()
            .contains("typed inverse Change Feed lineage"));
        db.with_conn(|conn| {
            assert_eq!(
                conn.query_row(
                    "SELECT version FROM codex_entry_phases WHERE id = 'phase-lineage'",
                    [],
                    |row| row.get::<_, i64>(0)
                )?,
                1
            );
            assert_eq!(
                conn.query_row("SELECT COUNT(*) FROM change_events", [], |row| row
                    .get::<_, i64>(0))?,
                2
            );
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_change_transactions",
                    [],
                    |row| row.get::<_, i64>(0)
                )?,
                2
            );
            Ok(())
        })
        .expect("rejected replay leaves state unchanged");
    }

    #[test]
    fn typed_phase_replay_rejects_other_entities_projects_and_domains() {
        let db = test_db();
        for (project, phase, entry) in [
            ("p1", "phase-target", "e1"),
            ("p1", "phase-other", "e1"),
            ("p2", "phase-foreign", "e2"),
        ] {
            agent_codex_mutate_impl(
                &db,
                mutation(project, "phase.create", json!({
                    "phaseId": phase, "entryId": entry, "label": "Start", "summaryOverride": "Before", "detailOverrides": [],
                })),
            ).expect("create lineage phase");
        }
        agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.update",
                json!({
                    "phaseId": "phase-target", "baseVersion": 0, "summaryOverride": "After",
                }),
            ),
        )
        .expect("update target phase");
        let other_phase = agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.update",
                json!({
                    "phaseId": "phase-other", "baseVersion": 0, "summaryOverride": "Other",
                }),
            ),
        )
        .expect("update other phase");
        let foreign_phase = agent_codex_mutate_impl(
            &db,
            mutation(
                "p2",
                "phase.update",
                json!({
                    "phaseId": "phase-foreign", "baseVersion": 0, "summaryOverride": "Foreign",
                }),
            ),
        )
        .expect("update foreign phase");
        let tag = agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "tag.create",
                json!({"tagId": "tag-lineage", "name": "Tag", "color": "#123456"}),
            ),
        )
        .expect("create tag");
        db.with_conn(|conn| {
            conn.execute("INSERT INTO codex_entries (id, project_id, type, name) VALUES ('e3', 'p1', 'person', 'Three')", [])?;
            Ok(())
        }).expect("add relation target");
        let relation = agent_codex_mutate_impl(
            &db,
            mutation("p1", "relation.create", json!({"relationId": "relation-lineage", "fromCodexId": "e1", "toCodexId": "e3", "label": "related"})),
        ).expect("create relation");
        agent_codex_mutate_impl(
            &db,
            mutation("p1", "phase.create", json!({
                "phaseId": "phase-delete-kind", "entryId": "e1", "label": "Delete", "detailOverrides": [],
            })),
        ).expect("create delete-kind phase");
        let phase_delete = agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.delete",
                json!({"phaseId": "phase-delete-kind", "expectedVersion": 0}),
            ),
        )
        .expect("delete-kind forward transaction");
        let undo_other = typed_replay(
            mutation(
                "p1",
                "phase.update",
                json!({
                    "phaseId": "phase-other", "baseVersion": 1, "summaryOverride": "Before",
                }),
            ),
            NarrativeChangeOrigin::Undo,
            other_phase["maintenanceTransactionId"].as_str().unwrap(),
        );
        let undo_transaction =
            agent_codex_mutate_impl(&db, undo_other).expect("create undo transaction");
        let before = db
            .with_conn(|conn| {
                Ok((
                    conn.query_row(
                        "SELECT version FROM codex_entry_phases WHERE id = 'phase-target'",
                        [],
                        |row| row.get::<_, i64>(0),
                    )?,
                    conn.query_row("SELECT COUNT(*) FROM change_events", [], |row| {
                        row.get::<_, i64>(0)
                    })?,
                    conn.query_row(
                        "SELECT COUNT(*) FROM narrative_change_transactions",
                        [],
                        |row| row.get::<_, i64>(0),
                    )?,
                    conn.query_row("SELECT COUNT(*) FROM idempotency_requests", [], |row| {
                        row.get::<_, i64>(0)
                    })?,
                ))
            })
            .expect("capture state");
        for (index, id) in [
            other_phase["maintenanceTransactionId"].as_str().unwrap(),
            foreign_phase["maintenanceTransactionId"].as_str().unwrap(),
            tag["maintenanceTransactionId"].as_str().unwrap(),
            relation["maintenanceTransactionId"].as_str().unwrap(),
            phase_delete["maintenanceTransactionId"].as_str().unwrap(),
            undo_transaction["maintenanceTransactionId"]
                .as_str()
                .unwrap(),
            "missing-lineage-transaction",
        ]
        .into_iter()
        .enumerate()
        {
            let mut replay = typed_replay(
                mutation(
                    "p1",
                    "phase.update",
                    json!({
                        "phaseId": "phase-target", "baseVersion": 1, "summaryOverride": "Before",
                    }),
                ),
                NarrativeChangeOrigin::Undo,
                id,
            );
            replay.request_id = format!("bad-lineage-{index}");
            let error =
                agent_codex_mutate_impl(&db, replay).expect_err("unrelated lineage rejected");
            assert!(
                error
                    .to_string()
                    .contains("typed inverse Change Feed lineage"),
                "{error}"
            );
        }
        db.with_conn(|conn| {
            assert_eq!(
                conn.query_row(
                    "SELECT version FROM codex_entry_phases WHERE id = 'phase-target'",
                    [],
                    |row| row.get::<_, i64>(0)
                )?,
                before.0
            );
            assert_eq!(
                conn.query_row("SELECT COUNT(*) FROM change_events", [], |row| row
                    .get::<_, i64>(0))?,
                before.1
            );
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_change_transactions",
                    [],
                    |row| row.get::<_, i64>(0)
                )?,
                before.2
            );
            assert_eq!(
                conn.query_row("SELECT COUNT(*) FROM idempotency_requests", [], |row| row
                    .get::<_, i64>(
                    0
                ))?,
                before.3
            );
            Ok(())
        })
        .expect("rejected lineage leaves all rows unchanged");
    }

    #[test]
    fn typed_phase_replay_retry_ignores_new_undo_journal_id() {
        let db = test_db();
        let created = agent_codex_mutate_impl(
            &db,
            mutation("p1", "phase.create", json!({
                "phaseId": "phase-retry", "entryId": "e1", "label": "Start", "detailOverrides": [],
            })),
        ).expect("create phase");
        let updated = agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.update",
                json!({
                    "phaseId": "phase-retry", "baseVersion": 0, "label": "Changed",
                }),
            ),
        )
        .expect("update phase");
        let mut replay = typed_replay(
            mutation(
                "p1",
                "phase.update",
                json!({
                    "phaseId": "phase-retry", "baseVersion": 1, "label": "Start",
                }),
            ),
            NarrativeChangeOrigin::Undo,
            updated["maintenanceTransactionId"].as_str().unwrap(),
        );
        let first = agent_codex_mutate_impl(&db, replay.clone()).expect("undo phase update");
        replay.undo_journal_id = Some(uuid::Uuid::new_v4().to_string());
        let retry = agent_codex_mutate_impl(&db, replay.clone()).expect("retry undo");
        assert_eq!(retry, first);
        replay.original_transaction_id = Some(
            created["maintenanceTransactionId"]
                .as_str()
                .unwrap()
                .to_string(),
        );
        replay.request_id = "different-lineage-request".to_string();
        let conflict = agent_codex_mutate_impl(&db, replay).expect_err("wrong forward lineage");
        assert!(conflict
            .to_string()
            .contains("typed inverse Change Feed lineage"));
        db.with_conn(|conn| {
            assert_eq!(
                conn.query_row(
                    "SELECT version FROM codex_entry_phases WHERE id = 'phase-retry'",
                    [],
                    |row| row.get::<_, i64>(0)
                )?,
                2
            );
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_change_transactions",
                    [],
                    |row| row.get::<_, i64>(0)
                )?,
                3
            );
            assert_eq!(
                conn.query_row(
                    "SELECT undo_journal_id FROM narrative_change_transactions WHERE id = ?1",
                    [first["maintenanceTransactionId"].as_str().unwrap()],
                    |row| row.get::<_, Option<String>>(0)
                )?,
                None
            );
            Ok(())
        })
        .expect("retry adds no feed row and replay journal is omitted");
    }

    #[test]
    fn non_typed_replays_keep_the_existing_lineage_check() {
        let (db, control) = phase_replay_on_valid_state("phase.update", NarrativeChangeOrigin::Undo);
        let root = control.original_transaction_id.as_deref().expect("forward");
        let before = phase_replay_state(&db);
        for (operation, fields) in [
            ("tag.delete", json!({"tagId": "tag-none"})),
            ("type.delete", json!({"typeId": "type-none"})),
            ("relation.delete", json!({"relationId": "relation-none"})),
            (
                "detail.definition.update",
                json!({"definitionId": "detail-none", "name": "X"}),
            ),
        ] {
            for origin in [NarrativeChangeOrigin::Undo, NarrativeChangeOrigin::Redo] {
                let replay = typed_replay(mutation("p1", operation, fields.clone()), origin, root);
                assert_eq!(
                    replay_outcome(&db, replay),
                    "Change Feed replay lineage is not in the active project",
                    "{operation} {origin:?}"
                );
                assert_eq!(phase_replay_state(&db), before);
            }
        }
        history_write(&db, control).expect("phase replay");
    }

    #[test]
    fn agent_renderer_routes_reject_phase_replay_payloads() {
        for operation in [
            "phase.create",
            "phase.update",
            "phase.aggregate",
            "phase.delete",
        ] {
            for origin in [NarrativeChangeOrigin::Undo, NarrativeChangeOrigin::Redo] {
                let (db, payload) = phase_replay_on_valid_state(operation, origin);
                let before = phase_replay_state(&db);
                let reject = |payload: AgentCodexMutationPayload,
                              context: RendererCanonicalWriteContext| {
                    renderer_agent_codex_mutate_impl(&db, payload, context)
                        .expect_err("the agent entry must reject a phase replay")
                        .to_string()
                };

                let history_context = renderer_context(
                    &payload,
                    "history-replay",
                    "undo-redo-command",
                    &HISTORY_REPLAY_CONTROLS,
                );
                assert_eq!(
                    reject(payload.clone(), history_context),
                    "Authority route 'history-replay' is not allowed for this writer",
                    "{operation} {origin:?}"
                );

                let agent_context = renderer_context(
                    &payload,
                    "interactive-agent-command",
                    "chat-tool-executor",
                    &INTERACTIVE_AGENT_CONTROLS,
                );
                assert_eq!(
                    reject(payload.clone(), agent_context),
                    format!(
                        "Origin '{}' is not valid for authority route 'interactive-agent-command'",
                        origin.as_str()
                    ),
                    "{operation} {origin:?}"
                );

                // AI の origin にしても、agent の経路は来歴の ID を受けない。
                let mut ai_apply = payload.clone();
                ai_apply.origin = NarrativeChangeOrigin::AiApply;
                let agent_context = renderer_context(
                    &ai_apply,
                    "interactive-agent-command",
                    "chat-tool-executor",
                    &INTERACTIVE_AGENT_CONTROLS,
                );
                assert_eq!(
                    reject(ai_apply, agent_context),
                    "history-replay requires undo/redo origin and complete transaction/journal lineage",
                    "{operation} {origin:?}"
                );

                assert_eq!(phase_replay_state(&db), before, "{operation} {origin:?}");
                // 同じ payload は、履歴の入口では通る。
                history_write(&db, payload).expect("the same replay is valid on the history entry");
            }
        }
    }

    #[test]
    fn typed_phase_create_and_delete_replays_match_the_forward_operation() {
        let db = test_db();
        agent_codex_mutate_impl(
            &db,
            mutation("p1", "phase.create", json!({
                "phaseId": "phase-delete-forward", "entryId": "e1", "label": "Start", "detailOverrides": [],
            })),
        ).expect("create phase");
        let delete = agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.delete",
                json!({"phaseId": "phase-delete-forward", "expectedVersion": 0}),
            ),
        )
        .expect("delete phase");
        let undo_delete = typed_replay(
            mutation(
                "p1",
                "phase.create",
                json!({
                    "phaseId": "phase-delete-forward", "entryId": "e1", "label": "Start", "detailOverrides": [],
                    "version": 1,
                }),
            ),
            NarrativeChangeOrigin::Undo,
            delete["maintenanceTransactionId"].as_str().unwrap(),
        );
        let restored =
            agent_codex_mutate_impl(&db, undo_delete).expect("undo deletion by recreating phase");
        let redo_delete = typed_replay(
            mutation(
                "p1",
                "phase.delete",
                json!({"phaseId": "phase-delete-forward", "expectedVersion": restored["version"]}),
            ),
            NarrativeChangeOrigin::Redo,
            delete["maintenanceTransactionId"].as_str().unwrap(),
        );
        agent_codex_mutate_impl(&db, redo_delete).expect("redo deletion");

        let create_root = agent_codex_mutate_impl(
            &db,
            mutation("p1", "phase.create", json!({
                "phaseId": "phase-create-forward", "entryId": "e1", "label": "Again", "detailOverrides": [],
            })),
        ).expect("create second phase");
        let undo_create = typed_replay(
            mutation(
                "p1",
                "phase.delete",
                json!({"phaseId": "phase-create-forward", "expectedVersion": 0}),
            ),
            NarrativeChangeOrigin::Undo,
            create_root["maintenanceTransactionId"].as_str().unwrap(),
        );
        agent_codex_mutate_impl(&db, undo_create).expect("undo creation by deleting phase");
        let redo_create = typed_replay(
            mutation(
                "p1",
                "phase.create",
                json!({
                    "phaseId": "phase-create-forward", "entryId": "e1", "label": "Again", "detailOverrides": [],
                    "version": 1,
                }),
            ),
            NarrativeChangeOrigin::Redo,
            create_root["maintenanceTransactionId"].as_str().unwrap(),
        );
        agent_codex_mutate_impl(&db, redo_create).expect("redo creation");
    }

    #[test]
    fn typed_phase_update_undo_and_redo_follow_the_forward_feed() {
        let db = test_db();
        let created = agent_codex_mutate_impl(
            &db,
            mutation("p1", "phase.create", json!({
                "phaseId": "phase-roundtrip", "entryId": "e1", "label": "Start", "summaryOverride": "Before", "detailOverrides": [],
            })),
        ).expect("create phase");
        let updated = agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.update",
                json!({
                    "phaseId": "phase-roundtrip", "baseVersion": 0, "summaryOverride": "After",
                }),
            ),
        )
        .expect("update phase");
        let root = updated["maintenanceTransactionId"].as_str().unwrap();
        let undo = typed_replay(
            mutation(
                "p1",
                "phase.update",
                json!({
                    "phaseId": "phase-roundtrip", "baseVersion": 1, "summaryOverride": "Before",
                }),
            ),
            NarrativeChangeOrigin::Undo,
            root,
        );
        agent_codex_mutate_impl(&db, undo).expect("undo update");
        let redo = typed_replay(
            mutation(
                "p1",
                "phase.update",
                json!({
                    "phaseId": "phase-roundtrip", "baseVersion": 2, "summaryOverride": "After",
                }),
            ),
            NarrativeChangeOrigin::Redo,
            root,
        );
        agent_codex_mutate_impl(&db, redo).expect("redo update");
        db.with_conn(|conn| {
            let rows: Vec<(String, String, Option<String>)> = {
                let mut stmt = conn.prepare(
                    "SELECT transaction_row.cause_kind, canonical.op_type, transaction_row.undo_journal_id
                       FROM narrative_change_transactions transaction_row
                       JOIN change_events canonical ON canonical.event_uid = transaction_row.source_change_event_uid
                      WHERE canonical.entity_id = 'phase-roundtrip' ORDER BY transaction_row.rowid",
                )?;
                let rows = stmt
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                    .collect::<rusqlite::Result<_>>()?;
                rows
            };
            assert_eq!(rows.len(), 4);
            assert_eq!(rows.iter().map(|row| row.1.as_str()).collect::<Vec<_>>(), vec!["phase.create", "phase.update", "phase.update", "phase.update"]);
            assert!(rows[2..].iter().all(|row| row.2.is_none()));
            assert_eq!(conn.query_row("SELECT summary_override FROM codex_entry_phases WHERE id = 'phase-roundtrip'", [], |row| row.get::<_, Option<String>>(0))?, Some("After".to_string()));
            assert_eq!(created["entityId"], "phase-roundtrip");
            Ok(())
        }).expect("phase feed remains continuous");
    }

    #[test]
    fn history_entry_undoes_and_redoes_a_phase_update() {
        let db = test_db();
        screen_write(
            &db,
            mutation(
                "p1",
                "phase.create",
                json!({
                    "phaseId": "phase-history", "entryId": "e1", "label": "Start",
                    "summaryOverride": "Before", "detailOverrides": [],
                }),
            ),
        )
        .expect("create phase");
        let updated = screen_write(
            &db,
            mutation(
                "p1",
                "phase.update",
                json!({"phaseId": "phase-history", "baseVersion": 0, "summaryOverride": "After"}),
            ),
        )
        .expect("update phase");
        let root = transaction_id(&updated);

        for (origin, base_version, summary) in [
            (NarrativeChangeOrigin::Undo, 1, "Before"),
            (NarrativeChangeOrigin::Redo, 2, "After"),
        ] {
            let replay = typed_replay(
                mutation(
                    "p1",
                    "phase.update",
                    json!({
                        "phaseId": "phase-history", "baseVersion": base_version,
                        "summaryOverride": summary,
                    }),
                ),
                origin,
                &root,
            );
            let response = history_write(&db, replay).expect("replay on the history entry");
            assert_eq!(response["version"], base_version + 1);
            db.with_conn(|conn| {
                let phase: (String, i64) = conn.query_row(
                    "SELECT summary_override, version FROM codex_entry_phases
                      WHERE id = 'phase-history'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                assert_eq!(phase, (summary.to_string(), base_version + 1));
                let feed: (String, String, Option<String>, Option<String>, String) = conn
                    .query_row(
                        "SELECT transaction_row.cause_kind, transaction_row.origin,
                                transaction_row.original_transaction_id,
                                transaction_row.undo_journal_id,
                                json_extract(canonical.payload, '$.authorityRoute')
                           FROM narrative_change_transactions transaction_row
                           JOIN change_events canonical
                             ON canonical.project_id = transaction_row.project_id
                            AND canonical.event_uid = transaction_row.source_change_event_uid
                          WHERE transaction_row.id = ?1",
                        [transaction_id(&response)],
                        |row| {
                            Ok((
                                row.get(0)?,
                                row.get(1)?,
                                row.get(2)?,
                                row.get(3)?,
                                row.get(4)?,
                            ))
                        },
                    )?;
                assert_eq!(
                    feed,
                    (
                        origin.as_str().to_string(),
                        origin.as_str().to_string(),
                        Some(root.clone()),
                        None,
                        "history-replay".to_string(),
                    )
                );
                Ok(())
            })
            .expect("replay is recorded");
        }
    }

    #[test]
    fn typed_phase_replay_rejects_swapped_create_and_delete_lineage() {
        let db = test_db();
        let create = json!({
            "phaseId": "phase-swap", "entryId": "e1", "label": "Start", "detailOverrides": [],
        });
        let delete = json!({"phaseId": "phase-swap", "expectedVersion": 0});
        let created = screen_write(&db, mutation("p1", "phase.create", create.clone()))
            .expect("create phase");
        let deleted = screen_write(&db, mutation("p1", "phase.delete", delete.clone()))
            .expect("delete phase");
        let create_root = transaction_id(&created);
        let delete_root = transaction_id(&deleted);
        let replay = |origin, operation: &str, fields: &Value, root: &str| {
            history_write(
                &db,
                typed_replay(mutation("p1", operation, fields.clone()), origin, root),
            )
        };
        let reject =
            |origin: NarrativeChangeOrigin, operation: &str, fields: &Value, root: &str| {
                let before = phase_replay_state(&db);
                let error = replay(origin, operation, fields, root).expect_err("swapped lineage");
                assert_eq!(
                    error.to_string(),
                    "typed inverse Change Feed lineage does not match the forward phase operation",
                    "{origin:?} {operation}"
                );
                assert_eq!(phase_replay_state(&db), before, "{origin:?} {operation}");
            };

        // 作り直しは消した版より大きい版を送り、後の削除は返った版を送る。
        let recreate = |version: i64| {
            let mut fields = create.clone();
            fields["version"] = json!(version);
            fields
        };
        let delete_at =
            |version: &Value| json!({"phaseId": "phase-swap", "expectedVersion": version});

        // 段階が無い状態。同じ payload は、正しい来歴なら通る。
        reject(
            NarrativeChangeOrigin::Undo,
            "phase.create",
            &recreate(1),
            &create_root,
        );
        reject(
            NarrativeChangeOrigin::Redo,
            "phase.create",
            &recreate(1),
            &delete_root,
        );
        let restored = replay(
            NarrativeChangeOrigin::Undo,
            "phase.create",
            &recreate(1),
            &delete_root,
        )
        .expect("undo the deletion");
        let restored_version = &restored["version"];
        // 段階がある状態。
        reject(
            NarrativeChangeOrigin::Undo,
            "phase.delete",
            &delete_at(restored_version),
            &delete_root,
        );
        reject(
            NarrativeChangeOrigin::Redo,
            "phase.delete",
            &delete_at(restored_version),
            &create_root,
        );
        replay(
            NarrativeChangeOrigin::Redo,
            "phase.delete",
            &delete_at(restored_version),
            &delete_root,
        )
        .expect("redo the deletion");
        let recreated = replay(
            NarrativeChangeOrigin::Redo,
            "phase.create",
            &recreate(restored_version.as_i64().expect("version") + 1),
            &create_root,
        )
        .expect("redo the creation");
        replay(
            NarrativeChangeOrigin::Undo,
            "phase.delete",
            &delete_at(&recreated["version"]),
            &create_root,
        )
        .expect("undo the creation");
    }

    #[test]
    fn typed_phase_replay_retry_with_another_forward_transaction_conflicts() {
        let db = test_db();
        screen_write(
            &db,
            mutation(
                "p1",
                "phase.create",
                json!({
                    "phaseId": "phase-conflict", "entryId": "e1", "label": "Start",
                    "summaryOverride": "A", "detailOverrides": [],
                }),
            ),
        )
        .expect("create phase");
        let update = |base_version: i64, summary: &str| {
            let response = screen_write(
                &db,
                mutation(
                    "p1",
                    "phase.update",
                    json!({
                        "phaseId": "phase-conflict", "baseVersion": base_version,
                        "summaryOverride": summary,
                    }),
                ),
            )
            .expect("update phase");
            transaction_id(&response)
        };
        let first_root = update(0, "B");
        let second_root = update(1, "C");
        let replay = typed_replay(
            mutation(
                "p1",
                "phase.update",
                json!({"phaseId": "phase-conflict", "baseVersion": 2, "summaryOverride": "B"}),
            ),
            NarrativeChangeOrigin::Undo,
            &second_root,
        );
        history_write(&db, replay.clone()).expect("undo the second update");

        let mut other = replay;
        other.original_transaction_id = Some(first_root);
        let before = phase_replay_state(&db);
        let error = history_write(&db, other.clone())
            .expect_err("the same request cannot name another forward transaction");
        assert_eq!(
            error.to_string(),
            "CODEX_MUTATION_REQUEST_CONFLICT: request id reused with different payload"
        );
        assert_eq!(phase_replay_state(&db), before);

        // 指した取引そのものは、別の要求なら来歴として通る。
        other.request_id = uuid::Uuid::new_v4().to_string();
        other.event_uid = uuid::Uuid::new_v4().to_string();
        other.fields.insert("baseVersion".to_string(), json!(3));
        history_write(&db, other).expect("the named transaction is a valid lineage");
    }

    fn phase_db_for_restore() -> Database {
        let db = test_db();
        db.with_conn(|conn| {
            crate::narrative_extraction::create_epoch_in_tx(conn, "p1", "manual-rebuild", None)?;
            conn.execute_batch(
                "INSERT INTO chat_sessions (id, project_id, title)
                   VALUES ('session', 'p1', 'Local');
                 INSERT INTO codex_entries (id, project_id, type, name)
                   VALUES ('e3', 'p1', 'person', 'Three');",
            )?;
            Ok(())
        })
        .expect("prepare restore");
        db
    }

    fn restore_another_entry(db: &Database) {
        use crate::narrative_extraction::change_feed::restore_fixture_tests::restore_marker_count;
        use crate::project_snapshots::{
            apply_project_snapshot_restore, build_canonical_restore_plan, create_project_snapshot,
            ApplyProjectSnapshotRestorePayload, CreateProjectSnapshotPayload, RestoreScope,
        };

        let count = || {
            db.with_conn(|conn| Ok(restore_marker_count(conn, "p1")?))
                .expect("markers")
        };
        let before = count();
        let codex_rows = db
            .execute(
                "SELECT 'saved' AS snapshot_id, id AS entry_id, type, name, parent_id, aliases,
                        excluded_aliases, summary, icon, context_mode, children_budget, notes,
                        NULL AS body_version_id, created_at, updated_at
                   FROM codex_entries WHERE project_id = 'p1'",
                &[],
                "all",
            )
            .expect("capture codex rows");
        create_project_snapshot(
            db,
            CreateProjectSnapshotPayload {
                project_id: "p1".into(),
                snapshot_id: "saved".into(),
                name: "saved".into(),
                description: None,
                created_at: "2026-08-23T00:00:00Z".into(),
                tree_rows: vec![],
                codex_rows,
                snippet_rows: vec![],
                version_ids: vec![],
            },
        )
        .expect("create snapshot");
        // 段階は変えず、別の項目だけを変えてから戻す。
        db.execute(
            "UPDATE codex_entries SET name = 'Renamed' WHERE id = 'e3'",
            &[],
            "run",
        )
        .expect("change another entry");
        let inserts = db
            .with_conn(|conn| {
                let scopes = std::collections::HashSet::from([RestoreScope::Codex]);
                Ok(build_canonical_restore_plan(conn, "p1", "saved", &scopes)?.inserts)
            })
            .expect("restore plan");
        let restored = apply_project_snapshot_restore(
            db,
            ApplyProjectSnapshotRestorePayload {
                project_id: "p1".into(),
                snapshot_id: "saved".into(),
                session_id: "session".into(),
                request_id: "restore".into(),
                scopes: vec![RestoreScope::Codex],
                inserts,
            },
        )
        .expect("restore");
        assert!(!restored.no_op);
        assert_eq!(count(), before + 1);
    }

    #[test]
    fn typed_phase_replay_rejects_changes_older_than_a_restore() {
        let db = phase_db_for_restore();
        let create = json!({
            "phaseId": "phase-stale", "entryId": "e1", "label": "Start",
            "summaryOverride": "V0", "detailOverrides": [],
        });
        let update = |base_version: i64, summary: &str| {
            json!({
                "phaseId": "phase-stale", "baseVersion": base_version, "summaryOverride": summary,
            })
        };
        let forward = |operation: &str, fields: Value| {
            let response =
                screen_write(&db, mutation("p1", operation, fields)).expect("forward write");
            transaction_id(&response)
        };
        let replay = |origin, operation: &str, fields: Value, root: &str| {
            history_write(
                &db,
                typed_replay(mutation("p1", operation, fields), origin, root),
            )
        };
        let create_root = forward("phase.create", create);
        let first_root = forward("phase.update", update(0, "V1"));
        let second_root = forward("phase.update", update(1, "V2"));
        replay(
            NarrativeChangeOrigin::Undo,
            "phase.update",
            update(2, "V1"),
            &second_root,
        )
        .expect("undo before the restore");
        restore_another_entry(&db);

        let before = phase_replay_state(&db);
        assert_eq!(
            before.0,
            vec![("phase-stale".to_string(), 3, Some("V1".to_string()))]
        );
        for (origin, operation, fields, root) in [
            (
                NarrativeChangeOrigin::Undo,
                "phase.update",
                update(3, "V0"),
                &first_root,
            ),
            (
                NarrativeChangeOrigin::Redo,
                "phase.update",
                update(3, "V2"),
                &second_root,
            ),
            (
                NarrativeChangeOrigin::Undo,
                "phase.delete",
                json!({"phaseId": "phase-stale", "expectedVersion": 3}),
                &create_root,
            ),
        ] {
            let error = replay(origin, operation, fields, root)
                .expect_err("a change older than the restore cannot be replayed");
            assert!(
                error
                    .to_string()
                    .starts_with("NARRATIVE_CHANGE_FEED_REPLAY_SUPERSEDED_BY_RESTORE:"),
                "{origin:?} {operation}: {error}"
            );
            assert_eq!(phase_replay_state(&db), before, "{origin:?} {operation}");
        }

        // 復元より後の変更は戻せる。
        let later_root = forward("phase.update", update(3, "Later"));
        replay(
            NarrativeChangeOrigin::Undo,
            "phase.update",
            update(4, "V1"),
            &later_root,
        )
        .expect("undo a change made after the restore");
    }

    #[test]
    fn typed_phase_replay_summary_check_searches_by_the_forward_event_uid() {
        let db = test_db();
        screen_write(
            &db,
            mutation(
                "p1",
                "phase.create",
                json!({
                    "phaseId": "phase-bulk", "entryId": "e1", "label": "Start",
                    "summaryOverride": "S0", "detailOverrides": [],
                }),
            ),
        )
        .expect("create phase");
        let update = |base_version: i64, field: &str, value: String| {
            let mut fields = json!({"phaseId": "phase-bulk", "baseVersion": base_version});
            fields[field] = json!(value);
            let response =
                screen_write(&db, mutation("p1", "phase.update", fields)).expect("update phase");
            transaction_id(&response)
        };
        let label_root = update(0, "label", "Renamed".to_string());
        let summary_root = update(1, "summaryOverride", "S1".to_string());
        // 同じ段階の、概要を送る別の取引を多く並べる。
        for version in 2..202 {
            update(version, "summaryOverride", format!("S{version}"));
        }

        let undo = |root: &str| {
            history_write(
                &db,
                typed_replay(
                    mutation(
                        "p1",
                        "phase.update",
                        json!({
                            "phaseId": "phase-bulk", "baseVersion": 202,
                            "summaryOverride": "S0",
                        }),
                    ),
                    NarrativeChangeOrigin::Undo,
                    root,
                ),
            )
        };
        let before = phase_replay_state(&db);
        let error = undo(&label_root).expect_err("the named transaction sent no summary");
        assert_eq!(
            error.to_string(),
            "typed inverse Change Feed lineage does not include /summaryOverride"
        );
        assert_eq!(phase_replay_state(&db), before);
        undo(&summary_root).expect("the named transaction sent a summary");

        // 行が多くても、元の取引の event は UNIQUE の索引で引く。
        db.with_conn(|conn| {
            let mut statement = conn.prepare(&format!(
                "EXPLAIN QUERY PLAN {TYPED_PHASE_REPLAY_PATH_SQL}"
            ))?;
            let plan = statement
                .query_map(
                    params![summary_root, "p1", "phase-bulk", "/summaryOverride"],
                    |row| row.get::<_, String>(3),
                )?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert!(
                plan.iter().any(|line| line.starts_with("SEARCH event_row ")
                    && line.ends_with("(project_id=? AND canonical_change_event_uid=?)")),
                "{plan:?}"
            );
            Ok(())
        })
        .expect("query plan");
    }

    /// 復元より古い再生を断る文。
    const SUPERSEDED_BY_RESTORE: &str = "NARRATIVE_CHANGE_FEED_REPLAY_SUPERSEDED_BY_RESTORE: the change being replayed predates a project snapshot restore and can no longer be undone or redone";

    /// 再生の結果。通った時は、拒否の文と並べて読めるように返値を入れる。
    fn replay_outcome(db: &Database, payload: AgentCodexMutationPayload) -> String {
        match history_write(db, payload) {
            Ok(response) => format!("accepted: {response}"),
            Err(error) => error.to_string(),
        }
    }

    #[test]
    fn typed_phase_replay_older_than_a_restore_is_refused_before_version_checks() {
        use crate::narrative_extraction::change_feed::restore_fixture_tests::restore_marker_count;
        use crate::project_snapshots::{
            apply_project_snapshot_restore, build_canonical_restore_plan, create_project_snapshot,
            ApplyProjectSnapshotRestorePayload, CreateProjectSnapshotPayload, RestoreScope,
        };

        let db = test_db();
        db.with_conn(|conn| {
            crate::narrative_extraction::create_epoch_in_tx(conn, "p1", "manual-rebuild", None)?;
            conn.execute_batch(
                "INSERT INTO chat_sessions (id, project_id, title)
                   VALUES ('session', 'p1', 'Local');",
            )?;
            Ok(())
        })
        .expect("prepare restore");
        let create = |id: &str| {
            json!({
                "phaseId": id, "entryId": "e1", "label": "Start",
                "summaryOverride": "冬の章", "detailOverrides": [],
            })
        };
        let recreate = |id: &str, version: i64| {
            let mut fields = create(id);
            fields["version"] = json!(version);
            fields
        };
        let delete_at =
            |id: &str, version: &Value| json!({"phaseId": id, "expectedVersion": version});
        let forward = |operation: &str, fields: Value| {
            let response =
                screen_write(&db, mutation("p1", operation, fields)).expect("forward write");
            transaction_id(&response)
        };
        // kept は復元で内容が戻る。gone は控えの前に消す。back は控えの後に消し、復元で戻る。
        // same は復元で変わらない（削除して作り直してから控える）。
        let kept_create = forward("phase.create", create("phase-kept"));
        forward("phase.create", create("phase-gone"));
        let gone_delete = forward("phase.delete", delete_at("phase-gone", &json!(0)));
        forward("phase.create", create("phase-back"));
        forward("phase.create", create("phase-same"));
        let same_delete = forward("phase.delete", delete_at("phase-same", &json!(0)));
        let same_restored = history_write(
            &db,
            typed_replay(
                mutation("p1", "phase.create", recreate("phase-same", 1)),
                NarrativeChangeOrigin::Undo,
                &same_delete,
            ),
        )
        .expect("undo the deletion before the snapshot");

        let codex_rows = db
            .execute(
                "SELECT 'saved' AS snapshot_id, id AS entry_id, type, name, parent_id, aliases,
                        excluded_aliases, summary, icon, context_mode, children_budget, notes,
                        NULL AS body_version_id, created_at, updated_at
                   FROM codex_entries WHERE project_id = 'p1'",
                &[],
                "all",
            )
            .expect("capture codex rows");
        create_project_snapshot(
            &db,
            CreateProjectSnapshotPayload {
                project_id: "p1".into(),
                snapshot_id: "saved".into(),
                name: "saved".into(),
                description: None,
                created_at: "2026-08-23T00:00:00Z".into(),
                tree_rows: vec![],
                codex_rows,
                snippet_rows: vec![],
                version_ids: vec![],
            },
        )
        .expect("create snapshot");
        let kept_update = forward(
            "phase.update",
            json!({"phaseId": "phase-kept", "baseVersion": 0, "summaryOverride": "春の章"}),
        );
        let back_delete = forward("phase.delete", delete_at("phase-back", &json!(0)));
        let inserts = db
            .with_conn(|conn| {
                let scopes = std::collections::HashSet::from([RestoreScope::Codex]);
                Ok(build_canonical_restore_plan(conn, "p1", "saved", &scopes)?.inserts)
            })
            .expect("restore plan");
        let restored = apply_project_snapshot_restore(
            &db,
            ApplyProjectSnapshotRestorePayload {
                project_id: "p1".into(),
                snapshot_id: "saved".into(),
                session_id: "session".into(),
                request_id: "restore".into(),
                scopes: vec![RestoreScope::Codex],
                inserts,
            },
        )
        .expect("restore");
        assert!(!restored.no_op);
        db.with_conn(|conn| {
            assert_eq!(restore_marker_count(conn, "p1")?, 1);
            Ok(())
        })
        .expect("restore marker");

        let before = phase_replay_state(&db);
        let row = |id: &str| before.0.iter().find(|row| row.0 == id);
        // 内容が戻った段階は版が進み、控えの後に消した段階は戻り、控えの前に消した段階は無い。
        assert!(row("phase-kept").expect("kept row").1 > 1);
        assert!(row("phase-back").is_some());
        assert!(row("phase-gone").is_none());

        let outcomes = [
            // 更新の Undo（復元の前の版）
            (
                NarrativeChangeOrigin::Undo,
                "phase.update",
                json!({"phaseId": "phase-kept", "baseVersion": 1, "summaryOverride": "冬の章"}),
                &kept_update,
            ),
            // 作成の Undo（復元の前の版）
            (
                NarrativeChangeOrigin::Undo,
                "phase.delete",
                delete_at("phase-kept", &json!(1)),
                &kept_create,
            ),
            // 削除の Undo（復元で行が戻った段階）
            (
                NarrativeChangeOrigin::Undo,
                "phase.create",
                recreate("phase-back", 1),
                &back_delete,
            ),
            // 削除の Undo（行が無い段階。版は消した版以下）
            (
                NarrativeChangeOrigin::Undo,
                "phase.create",
                recreate("phase-gone", 0),
                &gone_delete,
            ),
            // 削除の Redo（復元で行と版が変わらない段階）
            (
                NarrativeChangeOrigin::Redo,
                "phase.delete",
                delete_at("phase-same", &same_restored["version"]),
                &same_delete,
            ),
            // 更新の Redo（復元の前の版）
            (
                NarrativeChangeOrigin::Redo,
                "phase.update",
                json!({"phaseId": "phase-kept", "baseVersion": 1, "summaryOverride": "春の章"}),
                &kept_update,
            ),
        ]
        .map(|(origin, operation, fields, root)| {
            replay_outcome(
                &db,
                typed_replay(mutation("p1", operation, fields), origin, root),
            )
        });
        assert_eq!(outcomes, [SUPERSEDED_BY_RESTORE; 6]);
        assert_eq!(phase_replay_state(&db), before);
    }

    #[test]
    fn typed_phase_recreate_requires_a_version_above_the_deleted_one() {
        let db = test_db();
        let create = json!({
            "phaseId": "phase-floor", "entryId": "e1", "label": "Start",
            "summaryOverride": "冬の章", "detailOverrides": [],
        });
        screen_write(&db, mutation("p1", "phase.create", create.clone())).expect("create phase");
        for base_version in [0, 1] {
            screen_write(
                &db,
                mutation(
                    "p1",
                    "phase.update",
                    json!({"phaseId": "phase-floor", "baseVersion": base_version, "label": "Edited"}),
                ),
            )
            .expect("update phase");
        }
        let deleted = screen_write(
            &db,
            mutation(
                "p1",
                "phase.delete",
                json!({"phaseId": "phase-floor", "expectedVersion": 2}),
            ),
        )
        .expect("delete phase");
        let root = transaction_id(&deleted);
        let recreate = |version: Value| {
            let mut fields = create.clone();
            fields["version"] = version;
            typed_replay(
                mutation("p1", "phase.create", fields),
                NarrativeChangeOrigin::Undo,
                &root,
            )
        };

        // 同じ版、小さい版、null、省略は断る。
        let before = phase_replay_state(&db);
        let omitted = typed_replay(
            mutation("p1", "phase.create", create.clone()),
            NarrativeChangeOrigin::Undo,
            &root,
        );
        let outcomes = [
            recreate(json!(2)),
            recreate(json!(1)),
            recreate(json!(0)),
            recreate(Value::Null),
            omitted,
        ]
        .map(|payload| replay_outcome(&db, payload));
        assert_eq!(outcomes, ["phase 'phase-floor' version conflict"; 5]);
        assert_eq!(phase_replay_state(&db), before);

        // 1 大きい版は通り、版が前へ進む。同じ要求の再送は同じ結果を返す。
        let accepted = recreate(json!(3));
        let first = history_write(&db, accepted.clone()).expect("one above the deleted version");
        let first_version = first["version"].as_i64().expect("version");
        assert!(first_version > 2);
        let mut retry = accepted;
        retry.undo_journal_id = Some(uuid::Uuid::new_v4().to_string());
        assert_eq!(
            history_write(&db, retry).expect("retry the same request"),
            first
        );

        // 2 大きい版も通る。
        history_write(
            &db,
            typed_replay(
                mutation(
                    "p1",
                    "phase.delete",
                    json!({"phaseId": "phase-floor", "expectedVersion": first_version}),
                ),
                NarrativeChangeOrigin::Redo,
                &root,
            ),
        )
        .expect("redo the deletion");
        history_write(&db, recreate(json!(first_version + 2)))
            .expect("two above the deleted version");
    }

    #[test]
    fn typed_phase_recreate_is_refused_without_a_usable_delete_record() {
        let db = test_db();
        let create = |id: &str| json!({"phaseId": id, "entryId": "e1", "label": "Start", "detailOverrides": []});
        let forward = |operation: &str, fields: Value| {
            let response =
                screen_write(&db, mutation("p1", operation, fields)).expect("forward write");
            transaction_id(&response)
        };
        let delete =
            |id: &str| forward("phase.delete", json!({"phaseId": id, "expectedVersion": 0}));
        let recreate = |id: &str, version: i64, origin: NarrativeChangeOrigin, root: &str| {
            let mut fields = create(id);
            fields["version"] = json!(version);
            typed_replay(mutation("p1", "phase.create", fields), origin, root)
        };
        let set_deleted_version = |id: &str, version: Option<i64>| {
            db.with_conn(|conn| {
                Ok(conn.execute(
                    "UPDATE narrative_change_events SET before_version = ?1
                      WHERE project_id = 'p1' AND mutation_kind = 'delete'
                        AND json_extract(object_key_json, '$.phaseId') = ?2",
                    params![version, id],
                )?)
            })
            .expect("rewrite the delete record")
        };

        // 段階が残っていて、直近の記録が削除でない。
        let live_create = forward("phase.create", create("phase-live"));
        // 削除の記録の版が NULL。
        forward("phase.create", create("phase-null"));
        let null_delete = delete("phase-null");
        assert_eq!(set_deleted_version("phase-null", None), 1);
        // 削除の記録の版が i64 の最大。
        forward("phase.create", create("phase-max"));
        let max_delete = delete("phase-max");
        assert_eq!(set_deleted_version("phase-max", Some(i64::MAX)), 1);

        let before = phase_replay_state(&db);
        let outcomes = [
            recreate("phase-live", 5, NarrativeChangeOrigin::Redo, &live_create),
            recreate("phase-null", 5, NarrativeChangeOrigin::Undo, &null_delete),
            recreate("phase-max", 5, NarrativeChangeOrigin::Undo, &max_delete),
            recreate(
                "phase-max",
                i64::MAX,
                NarrativeChangeOrigin::Undo,
                &max_delete,
            ),
        ]
        .map(|payload| replay_outcome(&db, payload));
        assert_eq!(
            outcomes,
            [
                "phase 'phase-live' version conflict",
                "phase 'phase-null' version conflict",
                "phase 'phase-max' version conflict",
                "phase 'phase-max' version conflict",
            ]
        );
        assert_eq!(phase_replay_state(&db), before);
    }

    #[test]
    fn typed_phase_recreate_is_refused_with_a_negative_delete_record() {
        let db = test_db();
        let create = json!({
            "phaseId": "phase-negative", "entryId": "e1", "label": "Start", "detailOverrides": [],
        });
        screen_write(&db, mutation("p1", "phase.create", create.clone())).expect("create phase");
        let deleted = screen_write(
            &db,
            mutation(
                "p1",
                "phase.delete",
                json!({"phaseId": "phase-negative", "expectedVersion": 0}),
            ),
        )
        .expect("delete phase");
        let root = transaction_id(&deleted);
        let rewritten = db
            .with_conn(|conn| {
                Ok(conn.execute(
                    "UPDATE narrative_change_events SET before_version = -1
                      WHERE project_id = 'p1' AND mutation_kind = 'delete'
                        AND json_extract(object_key_json, '$.phaseId') = 'phase-negative'",
                    [],
                )?)
            })
            .expect("rewrite the delete record");
        assert_eq!(rewritten, 1);

        // 壊れた負の版は、それより大きい版を送っても断る。
        let before = phase_replay_state(&db);
        let outcomes = [0, 5].map(|version| {
            let mut fields = create.clone();
            fields["version"] = json!(version);
            let payload = typed_replay(
                mutation("p1", "phase.create", fields),
                NarrativeChangeOrigin::Undo,
                &root,
            );
            replay_outcome(&db, payload)
        });
        assert_eq!(outcomes, ["phase 'phase-negative' version conflict"; 2]);
        assert_eq!(phase_replay_state(&db), before);
    }

    #[test]
    fn typed_phase_recreate_floor_follows_the_latest_delete() {
        let db = test_db();
        let create = json!({
            "phaseId": "phase-cycle", "entryId": "e1", "label": "Start", "detailOverrides": [],
        });
        screen_write(&db, mutation("p1", "phase.create", create.clone())).expect("create phase");
        let deleted = screen_write(
            &db,
            mutation(
                "p1",
                "phase.delete",
                json!({"phaseId": "phase-cycle", "expectedVersion": 0}),
            ),
        )
        .expect("delete phase");
        let root = transaction_id(&deleted);
        let recreate = |version: i64| {
            let mut fields = create.clone();
            fields["version"] = json!(version);
            typed_replay(
                mutation("p1", "phase.create", fields),
                NarrativeChangeOrigin::Undo,
                &root,
            )
        };
        let first = history_write(&db, recreate(1)).expect("first undo of the deletion");
        let first_version = first["version"].as_i64().expect("version");
        // 作り直しの版は記録の末尾まで進むので、二周目の下限は元の削除より大きい。
        assert!(first_version > 1);
        history_write(
            &db,
            typed_replay(
                mutation(
                    "p1",
                    "phase.delete",
                    json!({"phaseId": "phase-cycle", "expectedVersion": first_version}),
                ),
                NarrativeChangeOrigin::Redo,
                &root,
            ),
        )
        .expect("redo the deletion");

        // 元の削除の版の次では足りず、直近の削除で消した版より大きい版が要る。
        let before = phase_replay_state(&db);
        let outcomes =
            [recreate(1), recreate(first_version)].map(|payload| replay_outcome(&db, payload));
        assert_eq!(outcomes, ["phase 'phase-cycle' version conflict"; 2]);
        assert_eq!(phase_replay_state(&db), before);
        history_write(&db, recreate(first_version + 1)).expect("above the latest deleted version");
    }

    #[test]
    fn screen_phase_create_reuses_a_deleted_id_without_a_version() {
        let db = test_db();
        let create = json!({
            "phaseId": "phase-reuse", "entryId": "e1", "label": "Start", "detailOverrides": [],
        });
        screen_write(&db, mutation("p1", "phase.create", create.clone())).expect("create phase");
        screen_write(
            &db,
            mutation(
                "p1",
                "phase.delete",
                json!({"phaseId": "phase-reuse", "expectedVersion": 0}),
            ),
        )
        .expect("delete phase");
        let reused = screen_write(&db, mutation("p1", "phase.create", create))
            .expect("a normal create has no version floor");
        assert_eq!(reused["version"], 0);
    }

    fn assert_phase_id_taken(phase_id: &str) -> anyhow::Result<()> {
        let db = crate::test_support::current_schema_memory()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id, title) VALUES ('proj-1', 'P1'), ('proj-2', 'P2');
                 INSERT INTO codex_entries (id, project_id)
                 VALUES ('entry-1', 'proj-1'), ('entry-2', 'proj-2');
                 INSERT INTO codex_entry_phases (id, entry_id, version, label, summary_override)
                 VALUES ('phase-1', 'entry-1', 3, 'A', NULL),
                        ('phase-2', 'entry-2', 5, 'B', 'S2');
                 INSERT INTO codex_detail_definitions (id, project_id, type_slug, name)
                 VALUES ('def-2', 'proj-2', 'character', 'D2');
                 INSERT INTO codex_phase_detail_overrides (phase_id, definition_id, value)
                 VALUES ('phase-2', 'def-2', 'V2');",
            )?;
            Ok(())
        })?;
        let payload = mutation(
            "proj-1",
            "phase.create",
            json!({ "phaseId": phase_id, "entryId": "entry-1", "label": "D" }),
        );
        let err = agent_codex_mutate_impl(&db, payload).unwrap_err();
        assert_eq!(
            err.to_string(),
            format!("codex phase '{phase_id}' already exists")
        );
        Ok(())
    }

    #[test]
    fn phase_create_existing_id_reports_existing_text() -> anyhow::Result<()> {
        assert_phase_id_taken("phase-1")
    }

    #[test]
    fn phase_create_existing_id_in_other_project_reports_existing_text() -> anyhow::Result<()> {
        assert_phase_id_taken("phase-2")
    }

    #[test]
    fn phase_create_rejects_cross_project_entry() {
        let db = test_db();
        let result = agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.create",
                json!({
                    "phaseId": "phase-2",
                    "entryId": "e2",
                    "label": "foreign",
                }),
            ),
        );

        assert!(result.is_err());
        assert_eq!(
            db.with_conn(|conn| {
                Ok(
                    conn.query_row("SELECT COUNT(*) FROM codex_entry_phases", [], |row| {
                        row.get::<_, i64>(0)
                    })?,
                )
            })
            .expect("count phases"),
            0
        );
    }

    #[test]
    fn phase_create_rejects_foreign_and_non_scene_anchors_without_side_effects() {
        let db = test_db();
        for (phase_id, anchor_id) in [("phase-foreign", "scene2"), ("phase-folder", "folder1")] {
            let result = agent_codex_mutate_impl(
                &db,
                mutation(
                    "p1",
                    "phase.create",
                    json!({
                        "phaseId": phase_id,
                        "entryId": "e1",
                        "anchorNodeId": anchor_id,
                        "label": "invalid anchor",
                    }),
                ),
            );
            assert!(result.is_err(), "anchor {anchor_id} must be rejected");
        }

        let counts = db
            .with_conn(|conn| {
                Ok((
                    conn.query_row("SELECT COUNT(*) FROM codex_entry_phases", [], |row| {
                        row.get::<_, i64>(0)
                    })?,
                    conn.query_row("SELECT COUNT(*) FROM change_events", [], |row| {
                        row.get::<_, i64>(0)
                    })?,
                ))
            })
            .expect("count phase create side effects");
        assert_eq!(counts, (0, 0));
    }

    #[test]
    fn phase_patch_rejects_foreign_and_non_scene_anchors_without_mutation() {
        let db = test_db();
        agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.create",
                json!({
                    "phaseId": "phase-1",
                    "entryId": "e1",
                    "anchorNodeId": "scene1",
                    "label": "winner",
                    "detailOverrides": [{ "definitionId": "d1", "value": "kept" }],
                }),
            ),
        )
        .expect("create valid phase");

        for anchor_id in ["scene2", "folder1"] {
            let result = agent_codex_mutate_impl(
                &db,
                mutation(
                    "p1",
                    "phase.aggregate",
                    json!({
                        "phaseId": "phase-1",
                        "baseVersion": 0,
                        "anchorNodeId": anchor_id,
                        "label": "must roll back",
                        "detailOverrides": [{ "definitionId": "d1", "value": "changed" }],
                    }),
                ),
            );
            // is_err() だけだと、phase_patch の SELECT が曖昧で必ず失敗していた間も通ってしまう。
            // 拒否の理由が anchor であることまで見る。
            let error = result.expect_err("a foreign or non-scene anchor must be rejected");
            assert!(
                error.to_string().contains("is not a scene in project"),
                "anchor {anchor_id} must be rejected for its anchor, got: {error}"
            );
        }

        let state = db
            .with_conn(|conn| {
                Ok((
                    conn.query_row(
                        "SELECT anchor_node_id, label, version FROM codex_entry_phases WHERE id = 'phase-1'",
                        [],
                        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?)),
                    )?,
                    conn.query_row(
                        "SELECT value FROM codex_phase_detail_overrides WHERE phase_id = 'phase-1' AND definition_id = 'd1'",
                        [],
                        |row| row.get::<_, Option<String>>(0),
                    )?,
                    conn.query_row("SELECT COUNT(*) FROM change_events", [], |row| {
                        row.get::<_, i64>(0)
                    })?,
                ))
            })
            .expect("read rejected patch state");
        assert_eq!(state.0, ("scene1".to_string(), "winner".to_string(), 0));
        assert_eq!(state.1.as_deref(), Some("kept"));
        assert_eq!(
            state.2, 1,
            "only the successful create emits a change event"
        );
    }

    /// phase_patch の SELECT が codex_entries.version と曖昧だった間は、通常のフェーズの更新
    /// （phase.update／phase.aggregate）が必ず `ambiguous column name: version` で失敗した。
    /// 上の「拒否」の試験は `is_err()` しか見ないため、更新が成功する経路の欠陥に気づけなかった。
    #[test]
    fn phase_update_and_aggregate_apply_to_a_phase_the_writer_created() {
        let db = test_db();
        agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.create",
                json!({
                    "phaseId": "phase-1",
                    "entryId": "e1",
                    "anchorNodeId": "scene1",
                    "label": "winner",
                    "detailOverrides": [{ "definitionId": "d1", "value": "kept" }],
                }),
            ),
        )
        .expect("create the phase");
        agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.update",
                json!({ "phaseId": "phase-1", "baseVersion": 0, "label": "renamed" }),
            ),
        )
        .expect("phase.update must apply to a phase the writer created");
        agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.aggregate",
                json!({
                    "phaseId": "phase-1",
                    "baseVersion": 1,
                    "detailOverrides": [{ "definitionId": "d1", "value": "changed" }],
                }),
            ),
        )
        .expect("phase.aggregate must apply to a phase the writer created");

        let state = db
            .with_conn(|conn| {
                Ok((
                    conn.query_row(
                        "SELECT label, version FROM codex_entry_phases WHERE id = 'phase-1'",
                        [],
                        |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
                    )?,
                    conn.query_row(
                        "SELECT value FROM codex_phase_detail_overrides
                          WHERE phase_id = 'phase-1' AND definition_id = 'd1'",
                        [],
                        |row| row.get::<_, Option<String>>(0),
                    )?,
                ))
            })
            .expect("read the updated phase");
        assert_eq!(state.0, ("renamed".to_string(), 2));
        assert_eq!(state.1.as_deref(), Some("changed"));
    }

    /// 画面の段階の窓は触った項目だけを送る。送らない AI への出し方は変わらない。
    #[test]
    fn phase_update_without_context_mode_keeps_hidden() {
        let db = test_db();
        agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.create",
                json!({
                    "phaseId": "phase-1",
                    "entryId": "e1",
                    "anchorNodeId": "scene1",
                    "label": "secret",
                    "contextModeOverride": "hidden",
                }),
            ),
        )
        .expect("create the hidden phase");
        let response = agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.update",
                json!({ "phaseId": "phase-1", "baseVersion": 0, "summaryOverride": "summary only" }),
            ),
        )
        .expect("update the summary only");
        // 履歴はこの版を使う（Undo が間の外の変更を戻さないため）。行の版と同じであること。
        let row_version = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT version FROM codex_entry_phases WHERE id = 'phase-1'",
                    [],
                    |row| row.get::<_, i64>(0),
                )?)
            })
            .expect("read the phase version");
        assert_eq!(response["version"].as_i64(), Some(row_version));

        let state = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT label, context_mode_override, summary_override
                       FROM codex_entry_phases WHERE id = 'phase-1'",
                    [],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, Option<String>>(1)?,
                            row.get::<_, Option<String>>(2)?,
                        ))
                    },
                )?)
            })
            .expect("read the phase");
        assert_eq!(
            state,
            (
                "secret".to_string(),
                Some("hidden".to_string()),
                Some(summary_doc_from_plain("summary only"))
            )
        );
    }

    /// R2：詳細定義の削除は、その定義を使う phase の値（codex_phase_detail_overrides）を cascade で消す。
    /// 台帳に残る phase の after は値を含むので、削除の後の phase の更新が不連続にならないこと。
    #[test]
    fn phase_update_after_its_detail_definition_is_deleted_keeps_the_change_feed_continuous() {
        let db = test_db();
        agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.create",
                json!({
                    "phaseId": "phase-r2",
                    "entryId": "e1",
                    "anchorNodeId": "scene1",
                    "label": "winner",
                    "detailOverrides": [{ "definitionId": "d1", "value": "kept" }],
                }),
            ),
        )
        .expect("create the phase");
        agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "detail.definition.delete",
                json!({ "definitionId": "d1" }),
            ),
        )
        .expect("delete the detail definition");
        let remaining: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM codex_phase_detail_overrides WHERE phase_id = 'phase-r2'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("count the phase values");
        assert_eq!(
            remaining, 0,
            "the definition delete cascades to the phase value"
        );
        agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.update",
                json!({ "phaseId": "phase-r2", "baseVersion": 0, "label": "renamed" }),
            ),
        )
        .expect("the phase must update after its definition was deleted");
    }

    /// R3：シーンの削除は、そのシーンを anchor にする phase の anchor を NULL にする（SET NULL）。
    /// 台帳に残る phase の after は anchor を含むので、削除の後の phase の更新が不連続にならないこと。
    #[test]
    fn phase_update_after_its_anchor_scene_is_deleted_keeps_the_change_feed_continuous() {
        let db = test_db();
        agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.create",
                json!({
                    "phaseId": "phase-r3",
                    "entryId": "e1",
                    "anchorNodeId": "scene1",
                    "label": "winner",
                    "detailOverrides": [],
                }),
            ),
        )
        .expect("create the phase");
        crate::domain_writes::tree_node_delete(
            &db,
            crate::domain_writes::TreeNodeDeletePayload {
                project_id: "p1".to_string(),
                request_id: uuid::Uuid::new_v4().to_string(),
                session_id: "session".to_string(),
                event_uid: uuid::Uuid::new_v4().to_string(),
                origin: NarrativeChangeOrigin::Human,
                original_transaction_id: None,
                undo_journal_id: None,
                node_id: "scene1".to_string(),
                canonical_payload: None,
            },
        )
        .expect("delete the anchor scene");
        let anchor: Option<String> = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT anchor_node_id FROM codex_entry_phases WHERE id = 'phase-r3'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("read the phase anchor");
        assert_eq!(anchor, None, "the scene delete nulls the phase anchor");
        agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.update",
                json!({ "phaseId": "phase-r3", "baseVersion": 0, "label": "renamed" }),
            ),
        )
        .expect("the phase must update after its anchor scene was deleted");
    }

    /// phase の台帳の事象（mutation_kind と変わった項目の path）を、古い順に返す。
    fn phase_feed_events(db: &Database, phase_id: &str) -> Vec<(String, String)> {
        db.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT mutation_kind, changed_paths_json FROM narrative_change_events
                  WHERE project_id = 'p1' AND json_extract(object_key_json, '$.phaseId') = ?1
                  ORDER BY canonical_sequence, event_ordinal",
            )?;
            let rows = stmt
                .query_map([phase_id], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })
        .expect("read the phase feed events")
    }

    fn create_phase(db: &Database, phase_id: &str, extra: serde_json::Value) {
        let mut fields = json!({
            "phaseId": phase_id,
            "entryId": "e1",
            "label": "winner",
            "detailOverrides": [],
        });
        for (key, value) in extra.as_object().expect("extra fields") {
            fields[key] = value.clone();
        }
        agent_codex_mutate_impl(db, mutation("p1", "phase.create", fields))
            .expect("create the phase");
    }

    /// 詳細定義の削除は、その定義の値を持つ phase の事象だけを残す。別の phase には事象を足さない。
    #[test]
    fn definition_delete_records_feed_events_only_for_phases_that_lose_a_value() {
        let db = test_db();
        create_phase(
            &db,
            "with-value",
            json!({ "detailOverrides": [{ "definitionId": "d1", "value": "kept" }] }),
        );
        create_phase(&db, "without-value", json!({}));
        agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "detail.definition.delete",
                json!({ "definitionId": "d1" }),
            ),
        )
        .expect("delete the detail definition");
        assert_eq!(
            phase_feed_events(&db, "with-value"),
            vec![
                ("create".to_string(), "[\"/\"]".to_string()),
                ("update".to_string(), "[\"/detailOverrides\"]".to_string()),
            ]
        );
        assert_eq!(
            phase_feed_events(&db, "without-value"),
            vec![("create".to_string(), "[\"/\"]".to_string())],
            "a phase that loses nothing gets no event"
        );
        for (phase_id, request) in [("with-value", "u1"), ("without-value", "u2")] {
            agent_codex_mutate_impl(
                &db,
                mutation(
                    "p1",
                    "phase.update",
                    json!({ "phaseId": phase_id, "baseVersion": 0, "label": request }),
                ),
            )
            .expect("both phases update without a feed discontinuity");
        }
    }

    /// フォルダ（部分木）の削除は、その中のシーンを anchor にする phase の anchor を NULL にする。
    #[test]
    fn folder_delete_records_a_feed_event_for_a_phase_anchored_in_its_scene() {
        let db = test_db();
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET parent_id = 'folder1' WHERE id = 'scene1'",
                [],
            )?;
            Ok(())
        })
        .expect("nest the scene in the folder");
        create_phase(&db, "nested", json!({ "anchorNodeId": "scene1" }));
        create_phase(&db, "elsewhere", json!({}));
        crate::domain_writes::tree_node_delete(
            &db,
            crate::domain_writes::TreeNodeDeletePayload {
                project_id: "p1".to_string(),
                request_id: uuid::Uuid::new_v4().to_string(),
                session_id: "session".to_string(),
                event_uid: uuid::Uuid::new_v4().to_string(),
                origin: NarrativeChangeOrigin::Human,
                original_transaction_id: None,
                undo_journal_id: None,
                node_id: "folder1".to_string(),
                canonical_payload: None,
            },
        )
        .expect("delete the folder with its scene");
        assert_eq!(
            phase_feed_events(&db, "nested"),
            vec![
                ("create".to_string(), "[\"/\"]".to_string()),
                ("update".to_string(), "[\"/anchorNodeId\"]".to_string()),
            ]
        );
        assert_eq!(
            phase_feed_events(&db, "elsewhere"),
            vec![("create".to_string(), "[\"/\"]".to_string())]
        );
        agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "phase.update",
                json!({ "phaseId": "nested", "baseVersion": 0, "label": "renamed" }),
            ),
        )
        .expect("the phase must update after its scene went with the folder");
    }

    /// 台帳に入るのは digest と version だけで、hidden の phase の本文や値は、どの台帳の表にも入らない。
    /// 検索が空振りしないことを、phase の表（本文が入る場所）で確かめてから、台帳の表を見る。
    #[test]
    fn cascade_feed_events_never_store_phase_text() {
        let db = test_db();
        create_phase(
            &db,
            "hidden-phase",
            json!({
                "anchorNodeId": "scene1",
                "label": "LEAKMARK-LABEL",
                "contentOverride": "LEAKMARK-BODY",
                "contextModeOverride": "hidden",
                "detailOverrides": [{ "definitionId": "d1", "value": "LEAKMARK-VALUE" }],
            }),
        );
        agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "detail.definition.delete",
                json!({ "definitionId": "d1" }),
            ),
        )
        .expect("delete the detail definition");
        crate::domain_writes::tree_node_delete(
            &db,
            crate::domain_writes::TreeNodeDeletePayload {
                project_id: "p1".to_string(),
                request_id: uuid::Uuid::new_v4().to_string(),
                session_id: "session".to_string(),
                event_uid: uuid::Uuid::new_v4().to_string(),
                origin: NarrativeChangeOrigin::Human,
                original_transaction_id: None,
                undo_journal_id: None,
                node_id: "scene1".to_string(),
                canonical_payload: None,
            },
        )
        .expect("delete the anchor scene");
        let count_matches = |table: &str| -> i64 {
            db.with_conn(|conn| {
                let columns: Vec<String> = conn
                    .prepare(&format!("PRAGMA table_info(\"{table}\")"))?
                    .query_map([], |row| row.get::<_, String>(1))?
                    .collect::<rusqlite::Result<_>>()?;
                let predicate = columns
                    .iter()
                    .map(|column| format!("CAST(\"{column}\" AS TEXT) LIKE '%LEAKMARK%'"))
                    .collect::<Vec<_>>()
                    .join(" OR ");
                Ok(conn.query_row(
                    &format!("SELECT COUNT(*) FROM \"{table}\" WHERE {predicate}"),
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("search the table")
        };
        assert!(
            count_matches("codex_entry_phases") > 0,
            "the search finds the text where it is stored"
        );
        let ledger_tables: Vec<String> = db
            .with_conn(|conn| {
                Ok(conn
                    .prepare(
                        "SELECT name FROM sqlite_master
                          WHERE type = 'table'
                            AND (name LIKE 'narrative_change%' OR name = 'change_events')",
                    )?
                    .query_map([], |row| row.get::<_, String>(0))?
                    .collect::<rusqlite::Result<_>>()?)
            })
            .expect("list the ledger tables");
        assert!(ledger_tables.len() >= 4, "the ledger tables were found");
        for table in &ledger_tables {
            assert_eq!(count_matches(table), 0, "no phase text in {table}");
        }
    }

    #[test]
    fn detail_definition_create_persists_optional_semantic_binding_atomically() {
        let db = test_db();
        agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "detail.definition.create",
                json!({
                    "definitionId": "d-semantic",
                    "typeSlug": "person",
                    "name": "Role",
                    "includeInContext": 1,
                    "semanticBinding": {
                        "id": "binding-semantic",
                        "facetKey": "role.current",
                        "projectionKind": "enum",
                        "temporalPolicy": "base-and-phase",
                        "source": "preset",
                        "confirmed": false
                    }
                }),
            ),
        )
        .expect("create definition and semantic binding");

        assert_eq!(
            db.with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT sort_order FROM codex_detail_definitions WHERE id = 'd-semantic'",
                    [],
                    |row| row.get::<_, f64>(0),
                )?)
            })
            .expect("read default definition sort order"),
            0.0
        );

        let binding = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT project_id, definition_id, facet_key, projection_kind,
                            temporal_policy, source, confirmed, version
                       FROM codex_detail_semantic_bindings
                      WHERE id = 'binding-semantic'",
                    [],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, String>(3)?,
                            row.get::<_, String>(4)?,
                            row.get::<_, String>(5)?,
                            row.get::<_, i64>(6)?,
                            row.get::<_, i64>(7)?,
                        ))
                    },
                )?)
            })
            .expect("read semantic binding");
        assert_eq!(
            binding,
            (
                "p1".to_string(),
                "d-semantic".to_string(),
                "role.current".to_string(),
                "enum".to_string(),
                "base-and-phase".to_string(),
                "preset".to_string(),
                0,
                0,
            )
        );

        let failed = agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "detail.definition.create",
                json!({
                    "definitionId": "d-rolled-back",
                    "typeSlug": "person",
                    "name": "Duplicate binding id",
                    "sortOrder": 1,
                    "includeInContext": 1,
                    "semanticBinding": {
                        "id": "binding-semantic",
                        "facetKey": "goal.active",
                        "projectionKind": "summary-text",
                        "temporalPolicy": "phase-on-durable-change",
                        "source": "preset",
                        "confirmed": false
                    }
                }),
            ),
        );
        assert!(failed.is_err());

        let counts = db
            .with_conn(|conn| {
                Ok((
                    conn.query_row(
                        "SELECT COUNT(*) FROM codex_detail_definitions
                          WHERE id = 'd-rolled-back'",
                        [],
                        |row| row.get::<_, i64>(0),
                    )?,
                    conn.query_row(
                        "SELECT COUNT(*) FROM change_events
                          WHERE entity_id = 'd-rolled-back'",
                        [],
                        |row| row.get::<_, i64>(0),
                    )?,
                ))
            })
            .expect("read rollback state");
        assert_eq!(counts, (0, 0));
    }

    #[test]
    fn detail_definition_update_rejects_cross_project_definition() {
        let db = test_db();
        let result = agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "detail.definition.update",
                json!({
                    "definitionId": "d2",
                    "baseVersion": 0,
                    "name": "tampered",
                }),
            ),
        );

        assert!(result.is_err());
        assert_eq!(
            db.with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT name FROM codex_detail_definitions WHERE id = 'd2'",
                    [],
                    |row| row.get::<_, String>(0),
                )?)
            })
            .expect("read definition"),
            "Two detail"
        );
    }

    #[test]
    fn detail_value_upsert_rejects_cross_project_entry_and_definition() {
        let db = test_db();
        let result = agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "detail.value.upsert",
                json!({
                    "entryId": "e1",
                    "definitionId": "d2",
                    "value": "tampered",
                }),
            ),
        );

        assert!(result.is_err());
        assert_eq!(
            db.with_conn(|conn| {
                Ok(
                    conn.query_row("SELECT COUNT(*) FROM codex_detail_values", [], |row| {
                        row.get::<_, i64>(0)
                    })?,
                )
            })
            .expect("count values"),
            0
        );
    }

    fn detail_notifications(db: &Database) -> Vec<String> {
        db.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT op_type || ':' || entity_type || ':' || entity_id, payload
                   FROM change_events WHERE domain = 'codex' AND session_id = 'session'
                    AND (entity_type = 'codex_entry' OR op_type = 'phase.update')
                  ORDER BY sequence",
            )?;
            let rows = stmt.query_map([], |row| {
                assert_eq!(row.get::<_, String>(1)?, "{}");
                row.get(0)
            })?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
        .expect("read detail notifications")
    }

    #[test]
    fn detail_definition_create_needs_no_entry_notifications() {
        let db = test_db();
        agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "detail.definition.create",
                json!({"definitionId":"d3", "typeSlug":"person", "name":"Private"}),
            ),
        )
        .expect("create definition");
        assert!(detail_notifications(&db).is_empty());
    }

    #[test]
    fn detail_definition_notifies_only_value_owners_and_cascaded_phases() {
        let db = test_db();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO codex_types (id, project_id, slug, label) VALUES ('t3', 'p1', 'place', 'Place');
                 INSERT INTO codex_entries (id, project_id, type, name)
                   VALUES ('e3', 'p1', 'person', 'Three'), ('e4', 'p1', 'place', 'Four');",
            )?;
            Ok(())
        })
        .expect("seed entries");
        for id in ["b", "a"] {
            create_phase(
                &db,
                id,
                json!({"detailOverrides":[{"definitionId":"d1", "value":"Private"}]}),
            );
        }
        create_phase(&db, "untouched", json!({}));
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO codex_detail_values (id, entry_id, definition_id, value)
                   VALUES ('v1', 'e1', 'd1', 'Private'), ('v4', 'e4', 'd1', 'Private');",
            )?;
            Ok(())
        })
        .expect("seed values");
        agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "detail.definition.update",
                json!({"definitionId":"d1", "baseVersion":0, "name":"Changed"}),
            ),
        )
        .expect("update definition");
        let updated = detail_notifications(&db);
        agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "detail.definition.delete",
                json!({"definitionId":"d1"}),
            ),
        )
        .expect("delete definition");
        let all = detail_notifications(&db);
        assert_eq!(
            &all[updated.len()..],
            [
                "entry.update:codex_entry:e1",
                "entry.update:codex_entry:e4",
                "phase.update:phase:a",
                "phase.update:phase:b",
            ]
        );
        assert_eq!(updated, &all[updated.len()..updated.len() + 2]);
    }

    #[test]
    fn detail_notification_failure_rolls_back_value_and_both_feeds() {
        let db = test_db();
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER fail_detail_notification BEFORE INSERT ON change_events
                   WHEN NEW.entity_type = 'codex_entry'
                   BEGIN SELECT RAISE(ABORT, 'notification failed'); END;",
            )?;
            Ok(())
        })
        .expect("install trigger");
        let input = mutation(
            "p1",
            "detail.value.upsert",
            json!({"entryId":"e1", "definitionId":"d1", "value":"Private"}),
        );
        let error =
            agent_codex_mutate_impl(&db, input).expect_err("notification must abort the write");
        assert!(error.to_string().contains("notification failed"));
        db.with_conn(|conn| {
            for table in [
                "codex_detail_values",
                "change_events",
                "narrative_change_transactions",
                "idempotency_requests",
            ] {
                let count: i64 =
                    conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                        row.get(0)
                    })?;
                assert_eq!(count, 0, "{table}");
            }
            Ok(())
        })
        .expect("verify rollback");
    }

    #[test]
    fn detail_value_feed_targets_the_project_scoped_entry_root() {
        let db = test_db();
        let mut input = mutation(
            "p1",
            "detail.value.upsert",
            json!({
                "entryId": "e1",
                "definitionId": "d1",
                "valueId": "value-1",
                "value": "Protagonist",
            }),
        );
        input.request_id = "detail-value-request".to_string();

        let result =
            agent_codex_mutate_impl(&db, input.clone()).expect("upsert tracked detail value");
        assert_eq!(agent_codex_mutate_impl(&db, input).expect("retry"), result);
        assert_eq!(detail_notifications(&db), ["entry.update:codex_entry:e1"]);

        db.with_conn(|conn| {
            let row: (String, String, String, String, Option<i64>, Option<i64>) = conn.query_row(
                "SELECT feed_tx.request_id, feed_tx.source_domain,
                        event.object_key_json, event.changed_paths_json,
                        event.before_version, event.after_version
                   FROM narrative_change_transactions feed_tx
                   JOIN narrative_change_events event
                     ON event.transaction_id = feed_tx.id",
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
            assert_eq!(row.0, "detail-value-request");
            assert_eq!(row.1, "detail.value.upsert");
            assert_eq!(
                serde_json::from_str::<Value>(&row.2)?,
                json!({
                    "kind": "codex-detail-value",
                    "valueId": "value-1"
                })
            );
            assert_eq!(
                serde_json::from_str::<Value>(&row.3)?,
                json!(["/details/d1"])
            );
            assert_eq!((row.4, row.5), (None, Some(1)));
            Ok(())
        })
        .expect("inspect detail value feed");
        agent_codex_mutate_impl(
            &db,
            mutation(
                "p1",
                "detail.value.upsert",
                json!({
                    "entryId":"e1", "definitionId":"d1", "baseVersion":1, "value":"Changed"
                }),
            ),
        )
        .expect("update existing detail value");
        assert_eq!(
            detail_notifications(&db),
            ["entry.update:codex_entry:e1"; 2]
        );
    }
}
