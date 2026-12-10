//! Native trusted writers for the human/legacy Codex surface.
//!
//! Reads remain renderer-owned projections, but every mutation of the Codex
//! aggregates crosses this module.  The payload deliberately contains data,
//! not SQL, so the renderer cannot bypass the writer boundary.

use grimodex_core::summary_document::{normalize_summary_for_storage, SummaryOrigin};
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
    require_replay_lineage_in_project, AppendNarrativeChangeTransactionInput,
    NarrativeChangeCauseKind, NarrativeChangeEventInput, NarrativeChangeOrigin,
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

fn json_pointer_segment(value: &str) -> String {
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

fn run_mutation<F>(
    db: &Database,
    payload: AgentCodexMutationPayload,
    operation: &'static str,
    mutate: F,
    renderer_context: Option<&RendererCanonicalWriteContext>,
) -> anyhow::Result<Value>
where
    F: FnOnce(&Connection, &AgentCodexMutationPayload, &str) -> anyhow::Result<(String, i64)>,
{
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
    let event_uid = payload.event_uid.clone();
    let request_id = payload.request_id.clone();
    let payload_hash = canonical_write_payload_fingerprint("agent_codex_mutate", &payload)?;
    let timestamp = chrono::Utc::now().timestamp_millis();
    let now = chrono::Utc::now().to_rfc3339();

    db.with_conn(|conn| {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> anyhow::Result<Value> {
            let idempotency_request = IdempotencyRequest {
                domain: "agent_codex_mutate",
                request_id: Some(&request_id),
                payload_hash: &payload_hash,
                conflict_marker: "CODEX_MUTATION_REQUEST_CONFLICT",
            };
            if let Some(response) = load_idempotent_response(conn, &idempotency_request)? {
                return Ok(response);
            }
            if is_replay {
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
    let summary = optional_string(&payload.fields, "summaryOverride")?
        .map(|value| normalize_summary_for_storage(&value, &SummaryOrigin::Unmarked, None));
    let now = optional_string(&payload.fields, "createdAt")?
        .unwrap_or_else(|| chrono::Utc::now().to_rfc3339());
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
            summary,
            optional_string(&payload.fields, "contentOverride")?,
            optional_string(&payload.fields, "contextModeOverride")?,
            optional_i64(&payload.fields, "version")?.unwrap_or(0),
            now,
        ],
    )?;
    replace_phase_overrides(conn, &phase_id, &payload.project_id, &payload.fields)?;
    Ok((
        phase_id,
        optional_i64(&payload.fields, "version")?.unwrap_or(0),
    ))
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
    let current: PhasePatchCurrentRow = conn.query_row(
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
    )?;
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
    let summary = if payload.fields.contains_key("summaryOverride") {
        nullable_sql_string(&payload.fields, "summaryOverride", None)?.map(|value| {
            normalize_summary_for_storage(&value, &SummaryOrigin::Unmarked, current.3.as_deref())
        })
    } else {
        current.3
    };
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

fn agent_codex_mutate_internal(
    db: &Database,
    payload: AgentCodexMutationPayload,
    renderer_context: Option<RendererCanonicalWriteContext>,
) -> anyhow::Result<Value> {
    let operation = payload.operation.clone();
    let renderer_context = renderer_context.as_ref();
    match operation.as_str() {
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
mod tests {
    use super::*;
    use grimodex_core::summary_document::{summary_doc_from_plain, summary_plain};

    const MARKED_PHASE_SUMMARY: &str = r#"{ "type":"doc", "content":[{"type":"paragraph",
        "content":[{"type":"text", "text":"Note", "marks":[
          {"type":"bold"}, {"type":"authorship", "attrs":{"source":"human"}}]}]}]}"#;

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

    fn stored_phase_summary(db: &Database) -> Option<String> {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT summary_override FROM codex_entry_phases WHERE id = 'phase-summary'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("read phase summary")
    }

    #[test]
    fn phase_create_stores_unmarked_document_empty_or_null() {
        let plain_doc = summary_doc_from_plain("Note\nMore");
        for (input, expected) in [
            (Some(json!("Note\nMore")), Some(plain_doc.as_str())),
            (Some(json!("")), Some("")),
            (Some(json!(r#"{"type":"doc","content":[]}"#)), Some("")),
            (Some(Value::Null), None),
            (None, None),
        ] {
            let db = test_db();
            let mut fields = json!({ "phaseId": "phase-summary", "entryId": "e1" });
            if let Some(value) = &input {
                fields["summaryOverride"] = value.clone();
            }
            agent_codex_mutate_impl(&db, mutation("p1", "phase.create", fields))
                .expect("create phase");
            assert_eq!(stored_phase_summary(&db).as_deref(), expected, "{input:?}");
        }
    }

    #[test]
    fn phase_patch_preserves_omitted_and_same_text_and_normalizes_explicit_values() {
        let db = test_db();
        // A preexisting document need not already use the canonical encoding.
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entry_phases (id, entry_id, summary_override)
                 VALUES ('phase-summary', 'e1', ?1)",
                [MARKED_PHASE_SUMMARY],
            )?;
            Ok(())
        })
        .expect("seed phase with preexisting document");

        let marked =
            normalize_summary_for_storage(MARKED_PHASE_SUMMARY, &SummaryOrigin::Unmarked, None);
        let plain = summary_doc_from_plain("New");
        for (version, operation, extra, expected) in [
            (
                0,
                "phase.update",
                json!({"label": "Renamed"}),
                Some(MARKED_PHASE_SUMMARY),
            ),
            (
                1,
                "phase.update",
                json!({"summaryOverride": "Note"}),
                Some(MARKED_PHASE_SUMMARY),
            ),
            (
                2,
                "phase.aggregate",
                json!({"summaryOverride": MARKED_PHASE_SUMMARY}),
                Some(marked.as_str()),
            ),
            (
                3,
                "phase.update",
                json!({"summaryOverride": "Note"}),
                Some(marked.as_str()),
            ),
            (
                4,
                "phase.update",
                json!({"summaryOverride": "New"}),
                Some(plain.as_str()),
            ),
            // Undo of the edit resends the saved document to the ordinary writer.
            (
                5,
                "phase.update",
                json!({"summaryOverride": marked}),
                Some(marked.as_str()),
            ),
            (6, "phase.update", json!({"summaryOverride": ""}), Some("")),
            (7, "phase.update", json!({"summaryOverride": null}), None),
        ] {
            let mut fields = json!({ "phaseId": "phase-summary", "baseVersion": version });
            fields
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            agent_codex_mutate_impl(&db, mutation("p1", operation, fields)).expect("patch phase");
            assert_eq!(
                stored_phase_summary(&db).as_deref(),
                expected,
                "version {version}"
            );
        }
    }

    #[test]
    fn phase_delete_undo_recreates_saved_document_legacy_text_and_null() {
        let marked =
            normalize_summary_for_storage(MARKED_PHASE_SUMMARY, &SummaryOrigin::Unmarked, None);
        for (stored, legacy) in [
            (Some(marked.as_str()), false),
            (Some("Legacy"), true),
            (None, false),
        ] {
            let db = test_db();
            // Seed the captured value, including rows from before the new writer.
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO codex_entry_phases (id, entry_id, summary_override)
                     VALUES ('phase-summary', 'e1', ?1)",
                    [stored],
                )?;
                Ok(())
            })
            .expect("seed phase for deletion");
            let captured = stored_phase_summary(&db);
            agent_codex_mutate_impl(
                &db,
                mutation(
                    "p1",
                    "phase.delete",
                    json!({ "phaseId": "phase-summary", "expectedVersion": 0 }),
                ),
            )
            .expect("delete phase");
            // The renderer's deletion undo sends the captured value to phase.create.
            agent_codex_mutate_impl(
                &db,
                mutation("p1", "phase.create", json!({
                    "phaseId": "phase-summary", "entryId": "e1", "summaryOverride": captured, "version": 1,
                })),
            )
            .expect("recreate deleted phase");
            let restored = stored_phase_summary(&db);
            if legacy {
                assert_eq!(restored.as_deref().map(summary_plain).as_deref(), stored);
            } else {
                assert_eq!(restored, captured);
            }
        }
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

        agent_codex_mutate_impl(&db, input).expect("upsert tracked detail value");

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
    }
}
