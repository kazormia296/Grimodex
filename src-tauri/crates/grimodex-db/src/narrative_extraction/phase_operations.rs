//! Phase create / aggregate patch operations for narrative apply commits.

use grimodex_core::summary_document::{normalize_summary_for_storage, SummaryOrigin};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

use super::codex_operations::CommitMap;
use super::commit::{proposal_kind_allows_operation, proposal_kind_base_of};

pub(crate) const OP_KIND_PHASE_CREATE: &str = "codex.phase.create";
pub(crate) const OP_KIND_PHASE_PATCH: &str = "codex.phase.patch";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PhaseDetailOverrideItem {
    pub definition_id: String,
    #[serde(default)]
    pub value: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexPhaseCreatePayload {
    pub phase_id: String,
    #[serde(default)]
    pub entry_id: Option<String>,
    #[serde(default)]
    pub narrative_entity_id: Option<String>,
    #[serde(default)]
    pub anchor_node_id: Option<String>,
    pub label: String,
    #[serde(default)]
    pub summary_override: Option<String>,
    #[serde(default)]
    pub detail_overrides: Vec<PhaseDetailOverrideItem>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum PhaseSummaryPatch {
    #[default]
    Leave,
    Set {
        #[serde(default)]
        value: Option<String>,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexPhasePatchPayload {
    pub phase_id: String,
    pub base_version: i64,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub summary: PhaseSummaryPatch,
    /// Exact-after override collection (missing definitions are deleted).
    pub detail_overrides: Vec<PhaseDetailOverrideItem>,
}

#[derive(Debug, Clone)]
pub(crate) struct PhaseTxResult {
    pub entity_id: String,
    pub version: i64,
    pub after_snapshot: Value,
    pub before_snapshot: Option<Value>,
    pub op_kind: &'static str,
}

pub(crate) fn parse_phase_create_payload(
    payload: &Value,
) -> anyhow::Result<CodexPhaseCreatePayload> {
    serde_json::from_value(payload.clone())
        .map_err(|err| anyhow::anyhow!("invalid codex.phase.create payload: {err}"))
}

pub(crate) fn parse_phase_patch_payload(payload: &Value) -> anyhow::Result<CodexPhasePatchPayload> {
    serde_json::from_value(payload.clone())
        .map_err(|err| anyhow::anyhow!("invalid codex.phase.patch payload: {err}"))
}

pub(crate) fn ensure_patch_phase_in_project(
    conn: &Connection,
    project_id: &str,
    proposal_kind: &str,
    payload_json: &Value,
) -> anyhow::Result<()> {
    let is_envelope = payload_json.get("version").and_then(Value::as_u64) == Some(1)
        && payload_json.get("reviewPayload").is_some();
    // A bare patch is judged by the kind base (before `@`), as commit judges it.
    let patch = if is_envelope {
        let compiled = &payload_json["compiledOperation"];
        if compiled["kind"] != OP_KIND_PHASE_PATCH {
            return Ok(());
        }
        &compiled["payload"]
    } else if proposal_kind_allows_operation(
        proposal_kind_base_of(proposal_kind),
        OP_KIND_PHASE_PATCH,
    ) {
        payload_json
    } else {
        return Ok(());
    };
    let phase_id = parse_phase_patch_payload(patch)?.phase_id;
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM codex_entry_phases AS p
          JOIN codex_entries AS e ON e.id = p.entry_id
         WHERE p.id = ?1 AND e.project_id = ?2",
        params![phase_id, project_id],
        |row| row.get(0),
    )?;
    if count == 0 {
        anyhow::bail!("codex phase '{phase_id}' not found");
    }
    Ok(())
}

fn resolve_entry_id(
    entry_id: Option<&str>,
    narrative_entity_id: Option<&str>,
    commit_map: &CommitMap,
) -> anyhow::Result<String> {
    if let Some(id) = entry_id.filter(|value| !value.is_empty()) {
        return Ok(id.to_string());
    }
    let Some(entity_id) = narrative_entity_id.filter(|value| !value.is_empty()) else {
        anyhow::bail!("codex.phase operation missing entryId / narrativeEntityId");
    };
    Ok(commit_map.resolve(entity_id)?.codex_entry_id.clone())
}

pub(crate) fn collect_phase_snapshot(conn: &Connection, phase_id: &str) -> anyhow::Result<Value> {
    let raw: String = conn.query_row(
        "SELECT json_object(
            'id', id,
            'entryId', entry_id,
            'anchorNodeId', anchor_node_id,
            'label', label,
            'summaryOverride', summary_override,
            'contentOverride', content_override,
            'contextModeOverride', context_mode_override,
            'version', version
         ) FROM codex_entry_phases WHERE id = ?1",
        params![phase_id],
        |row| row.get(0),
    )?;
    let mut snapshot: Value = serde_json::from_str(&raw)?;
    let overrides = collect_phase_overrides(conn, phase_id)?;
    if let Some(obj) = snapshot.as_object_mut() {
        obj.insert("detailOverrides".to_string(), Value::Array(overrides));
    }
    Ok(snapshot)
}

pub(crate) fn collect_phase_overrides(
    conn: &Connection,
    phase_id: &str,
) -> anyhow::Result<Vec<Value>> {
    let mut stmt = conn.prepare(
        "SELECT definition_id, value FROM codex_phase_detail_overrides
          WHERE phase_id = ?1
          ORDER BY definition_id",
    )?;
    let rows = stmt.query_map(params![phase_id], |row| {
        let definition_id: String = row.get(0)?;
        let value: Option<String> = row.get(1)?;
        Ok(json!({
            "definitionId": definition_id,
            "value": value,
        }))
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

fn replace_phase_overrides(
    conn: &Connection,
    phase_id: &str,
    overrides: &[PhaseDetailOverrideItem],
) -> anyhow::Result<()> {
    conn.execute(
        "DELETE FROM codex_phase_detail_overrides WHERE phase_id = ?1",
        params![phase_id],
    )?;
    for item in overrides {
        conn.execute(
            "INSERT INTO codex_phase_detail_overrides (phase_id, definition_id, value)
             VALUES (?1, ?2, ?3)",
            params![phase_id, item.definition_id, item.value],
        )?;
    }
    Ok(())
}

pub(crate) fn ensure_phase_id_available(conn: &Connection, phase_id: &str) -> anyhow::Result<()> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM codex_entry_phases WHERE id = ?1",
        params![phase_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(count == 0, "codex phase '{phase_id}' already exists");
    Ok(())
}

/// Create a Phase with label + optional summary + detail overrides.
/// Extraction path forces contentOverride / contextModeOverride to NULL.
pub(crate) fn apply_phase_create_in_tx(
    conn: &Connection,
    project_id: &str,
    payload: &CodexPhaseCreatePayload,
    commit_map: &CommitMap,
    now: &str,
) -> anyhow::Result<PhaseTxResult> {
    let entry_id = resolve_entry_id(
        payload.entry_id.as_deref(),
        payload.narrative_entity_id.as_deref(),
        commit_map,
    )?;
    ensure_entry_in_project(conn, project_id, &entry_id)?;
    ensure_phase_id_available(conn, &payload.phase_id)?;

    for item in &payload.detail_overrides {
        ensure_definition_in_project(conn, project_id, &item.definition_id)?;
    }

    let summary = payload
        .summary_override
        .as_deref()
        .map(|value| normalize_summary_for_storage(value, &SummaryOrigin::Unmarked, None));
    // Extraction slice: never invent content/context overrides.
    conn.execute(
        "INSERT INTO codex_entry_phases
            (id, entry_id, anchor_node_id, label, summary_override,
             content_override, context_mode_override, version, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, 0, ?6, ?6)",
        params![
            payload.phase_id,
            entry_id,
            payload.anchor_node_id,
            payload.label,
            summary,
            now,
        ],
    )?;
    replace_phase_overrides(conn, &payload.phase_id, &payload.detail_overrides)?;

    let after_snapshot = collect_phase_snapshot(conn, &payload.phase_id)?;
    Ok(PhaseTxResult {
        entity_id: payload.phase_id.clone(),
        version: 0,
        after_snapshot,
        before_snapshot: None,
        op_kind: "create",
    })
}

/// Aggregate Phase patch: exact-after overrides, bump version once under OCC.
pub(crate) fn apply_phase_patch_in_tx(
    conn: &Connection,
    project_id: &str,
    payload: &CodexPhasePatchPayload,
    now: &str,
) -> anyhow::Result<PhaseTxResult> {
    let live: Option<(i64, String, Option<String>)> = conn
        .query_row(
            "SELECT p.version, p.label, p.summary_override
               FROM codex_entry_phases AS p
               JOIN codex_entries AS e ON e.id = p.entry_id
              WHERE p.id = ?1 AND e.project_id = ?2",
            params![payload.phase_id, project_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((live_version, live_label, live_summary)) = live else {
        anyhow::bail!("codex phase '{}' not found", payload.phase_id);
    };
    if live_version != payload.base_version {
        anyhow::bail!(
            "NEX_PHASE_VERSION_MISMATCH: phase '{}' expected version {}, found {}",
            payload.phase_id,
            payload.base_version,
            live_version
        );
    }

    for item in &payload.detail_overrides {
        ensure_definition_in_project(conn, project_id, &item.definition_id)?;
    }

    let before_snapshot = collect_phase_snapshot(conn, &payload.phase_id)?;
    let next_version = live_version
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("phase version overflow"))?;

    let updated = update_phase_row(
        conn,
        project_id,
        payload,
        &live_label,
        live_summary,
        next_version,
        now,
    )?;
    anyhow::ensure!(
        updated == 1,
        "NEX_PHASE_VERSION_MISMATCH: phase '{}' patch conflict",
        payload.phase_id
    );

    replace_phase_overrides(conn, &payload.phase_id, &payload.detail_overrides)?;
    let after_snapshot = collect_phase_snapshot(conn, &payload.phase_id)?;
    Ok(PhaseTxResult {
        entity_id: payload.phase_id.clone(),
        version: next_version,
        after_snapshot,
        before_snapshot: Some(before_snapshot),
        op_kind: "patch",
    })
}

fn update_phase_row(
    conn: &Connection,
    project_id: &str,
    payload: &CodexPhasePatchPayload,
    live_label: &str,
    live_summary: Option<String>,
    next_version: i64,
    now: &str,
) -> rusqlite::Result<usize> {
    let next_label = payload.label.as_deref().unwrap_or(live_label);
    let next_summary = match &payload.summary {
        PhaseSummaryPatch::Leave => live_summary,
        PhaseSummaryPatch::Set { value } => value.as_deref().map(|value| {
            normalize_summary_for_storage(value, &SummaryOrigin::Unmarked, live_summary.as_deref())
        }),
    };

    conn.execute(
        "UPDATE codex_entry_phases
            SET label = ?1,
                summary_override = ?2,
                version = ?3,
                updated_at = ?4
          WHERE id = ?5 AND version = ?6
            AND EXISTS (
                SELECT 1 FROM codex_entries AS e
                 WHERE e.id = codex_entry_phases.entry_id AND e.project_id = ?7
            )",
        params![
            next_label,
            next_summary,
            next_version,
            now,
            payload.phase_id,
            payload.base_version,
            project_id
        ],
    )
}

pub(crate) fn ensure_entry_in_project(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
) -> anyhow::Result<()> {
    let found: i64 = conn.query_row(
        "SELECT COUNT(*) FROM codex_entries WHERE id = ?1 AND project_id = ?2",
        params![entry_id, project_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        found == 1,
        "codex entry '{entry_id}' not found in project '{project_id}'"
    );
    Ok(())
}

pub(super) fn ensure_definition_in_project(
    conn: &Connection,
    project_id: &str,
    definition_id: &str,
) -> anyhow::Result<()> {
    let found: i64 = conn.query_row(
        "SELECT COUNT(*) FROM codex_detail_definitions
          WHERE id = ?1 AND project_id = ?2",
        params![definition_id, project_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        found == 1,
        "codex detail definition '{definition_id}' not found in project '{project_id}'"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seed_phases(conn: &Connection) -> anyhow::Result<()> {
        conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('proj-1', 'P1'), ('proj-2', 'P2');
             INSERT INTO codex_entries (id, project_id)
             VALUES ('entry-1', 'proj-1'), ('entry-2', 'proj-2');
             INSERT INTO codex_entry_phases (id, entry_id, version, label, summary_override)
             VALUES ('phase-1', 'entry-1', 3, 'A', NULL),
                    ('phase-2', 'entry-2', 5, 'B', 'S2'),
                    ('phase-2-broken', 'entry-2', 'broken', 'C', NULL);
             INSERT INTO codex_detail_definitions (id, project_id, type_slug, name)
             VALUES ('def-2', 'proj-2', 'character', 'D2');
             INSERT INTO codex_phase_detail_overrides (phase_id, definition_id, value)
             VALUES ('phase-2', 'def-2', 'V2');",
        )?;
        Ok(())
    }

    #[test]
    fn phase_update_is_limited_to_entry_project() -> anyhow::Result<()> {
        crate::test_support::current_schema_memory()?.with_conn(|conn| {
            seed_phases(conn)?;
            let before = collect_phase_snapshot(conn, "phase-2")?;
            let patch = parse_phase_patch_payload(&json!({
                "phaseId": "phase-2", "baseVersion": 5, "label": "D",
                "summary": { "kind": "set", "value": "S3" }, "detailOverrides": []
            }))?;
            let updated = update_phase_row(conn, "proj-1", &patch, "B", Some("S2".into()), 6, "t")?;
            assert_eq!(updated, 0);
            assert_eq!(collect_phase_snapshot(conn, "phase-2")?, before);
            Ok(())
        })
    }

    #[test]
    fn phase_update_inside_project_updates_one_row() -> anyhow::Result<()> {
        crate::test_support::current_schema_memory()?.with_conn(|conn| {
            seed_phases(conn)?;
            let patch = parse_phase_patch_payload(&json!({
                "phaseId": "phase-1", "baseVersion": 3, "label": "D",
                "summary": { "kind": "set", "value": "S3" }, "detailOverrides": []
            }))?;
            let updated = update_phase_row(conn, "proj-1", &patch, "A", None, 4, "t")?;
            assert_eq!(updated, 1);
            let after = collect_phase_snapshot(conn, "phase-1")?;
            assert_eq!(after["label"], "D");
            assert_eq!(
                after["summaryOverride"],
                grimodex_core::summary_document::summary_doc_from_plain("S3")
            );
            assert_eq!(after["version"], 4);
            Ok(())
        })
    }

    #[test]
    fn phase_summary_plain_resend_leave_empty_and_inherit() -> anyhow::Result<()> {
        crate::test_support::current_schema_memory()?.with_conn(|conn| {
            seed_phases(conn)?;
            let marked = r#"{ "type":"doc", "content":[{"type":"paragraph","content":[{"type":"text","text":"A","marks":[{"type":"authorship","attrs":{"source":"human"}}]}]}]}"#;
            let empty = r#"{"type":"doc","content":[]}"#;
            for (current, summary, expected) in [
                (marked, json!({"kind":"leave"}), json!(marked)),
                (marked, json!({"kind":"set","value":"A"}), json!(marked)),
                ("A", json!({"kind":"set","value":"A"}), json!("A")),
                (empty, json!({"kind":"set","value":""}), json!("")),
                (marked, json!({"kind":"set","value":empty}), json!("")),
                (marked, json!({"kind":"set","value":null}), Value::Null),
            ] {
                conn.execute(
                    "UPDATE codex_entry_phases SET summary_override = ?1, version = 3 WHERE id = 'phase-1'",
                    [current],
                )?;
                let patch = parse_phase_patch_payload(&json!({
                    "phaseId":"phase-1", "baseVersion":3, "summary":summary, "detailOverrides":[]
                }))?;
                let result = apply_phase_patch_in_tx(conn, "proj-1", &patch, "t")?;
                assert_eq!(result.after_snapshot["summaryOverride"], expected);
            }
            Ok(())
        })
    }

    #[test]
    fn phase_patch_outside_entry_project_leaves_phase_unchanged() -> anyhow::Result<()> {
        crate::test_support::current_schema_memory()?.with_conn(|conn| {
            seed_phases(conn)?;
            let before = collect_phase_snapshot(conn, "phase-2")?;
            let patch = parse_phase_patch_payload(&json!({
                "phaseId": "phase-2", "baseVersion": 5, "label": "D",
                "summary": { "kind": "set", "value": "S3" }, "detailOverrides": []
            }))?;
            let result = apply_phase_patch_in_tx(conn, "proj-1", &patch, "t");
            assert_eq!(collect_phase_snapshot(conn, "phase-2")?, before);
            assert_eq!(
                result.unwrap_err().to_string(),
                "codex phase 'phase-2' not found"
            );
            Ok(())
        })
    }

    #[test]
    fn phase_patch_outside_entry_project_is_not_decoded() -> anyhow::Result<()> {
        crate::test_support::current_schema_memory()?.with_conn(|conn| {
            seed_phases(conn)?;
            let patch = parse_phase_patch_payload(&json!({
                "phaseId": "phase-2-broken", "baseVersion": 5, "detailOverrides": []
            }))?;
            let err = apply_phase_patch_in_tx(conn, "proj-1", &patch, "t").unwrap_err();
            assert_eq!(err.to_string(), "codex phase 'phase-2-broken' not found");
            Ok(())
        })
    }
}
