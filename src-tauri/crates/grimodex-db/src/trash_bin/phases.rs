use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::restore_sticky_list_in_tx;
use crate::editor_stickies;
use crate::narrative_extraction::{
    change_feed::{narrative_object_key, narrative_snapshot_digest, NarrativeChangeEventInput},
    collect_phase_snapshot,
};

pub(crate) fn context_mode(value: Option<&Value>) -> Option<&str> {
    match value.and_then(Value::as_str) {
        Some(mode @ ("always" | "mentioned" | "suppress" | "hidden")) => Some(mode),
        _ => None,
    }
}

fn add_broken_link(broken_links: &mut Vec<String>, link: &str) {
    if !broken_links.iter().any(|existing| existing == link) {
        broken_links.push(link.to_string());
    }
}

pub(super) fn entry_context_mode<'a>(
    payload: &'a Value,
    broken_links: &mut Vec<String>,
) -> &'a str {
    let incomplete_phases = payload
        .get("phasesUnreadable")
        .is_some_and(|flag| flag.as_bool() != Some(false))
        || match payload.get("phases") {
            None => false,
            Some(Value::Array(phases)) => phases.iter().any(|phase| !phase.is_object()),
            Some(_) => true,
        };
    // フェーズの contextModeOverride が欠落・未知の時も、どの値だったか分からない（hidden だったかもしれない）。
    // 利用者が確認した要件（DR-M2R-19）は「hidden に関わる値が欠落・未知・壊れている時は項目全体を hidden にする」。
    // null は「上書きなし」という正規の値なので、ここには含めない。
    let invalid_phase_override =
        payload
            .get("phases")
            .and_then(Value::as_array)
            .is_some_and(|phases| {
                phases.iter().filter_map(Value::as_object).any(|phase| {
                    let raw = phase.get("contextModeOverride");
                    !matches!(raw, Some(Value::Null)) && context_mode(raw).is_none()
                })
            });
    let mode = context_mode(payload.get("contextMode"));
    if incomplete_phases || invalid_phase_override || mode.is_none() {
        add_broken_link(broken_links, "entryHidden");
    }
    if incomplete_phases {
        // 読めないフェーズは 1 件ごとに数える。一覧ごと読めない時は 1。
        let unreadable = payload
            .get("phases")
            .and_then(Value::as_array)
            .map_or(0, |phases| {
                phases.iter().filter(|phase| !phase.is_object()).count()
            });
        broken_links.extend(std::iter::repeat_n("phases".to_string(), unreadable.max(1)));
    }
    if incomplete_phases || invalid_phase_override {
        "hidden"
    } else {
        mode.unwrap_or("hidden")
    }
}

pub(super) fn restore_anchor(
    conn: &Connection,
    phase: &str,
    scene: &str,
) -> rusqlite::Result<usize> {
    conn.execute(
        "UPDATE codex_entry_phases SET anchor_node_id=?1 WHERE id=?2 AND anchor_node_id IS NULL",
        [scene, phase],
    )
}

pub(super) fn scene_exists(conn: &Connection, project: &str, id: &str) -> rusqlite::Result<bool> {
    conn.query_row("SELECT EXISTS(SELECT 1 FROM tree_nodes WHERE project_id=?1 AND id=?2 AND node_type='scene')",
        [project,id], |r| r.get(0))
}

pub(super) fn capture_values(
    conn: &Connection,
    project: &str,
    entry: &str,
) -> rusqlite::Result<Value> {
    let mut stmt = conn.prepare(
        "SELECT p.id, v.definition_id, v.value, d.field_type
           FROM codex_entry_phases p JOIN codex_entries e ON e.id=p.entry_id
           JOIN codex_phase_detail_overrides v ON v.phase_id=p.id
           LEFT JOIN codex_detail_definitions d ON d.id=v.definition_id
                AND d.project_id=e.project_id AND d.type_slug=e.type
          WHERE e.project_id=?1 AND e.id=?2",
    )?;
    let mut rows = stmt.query([project, entry])?;
    let mut values = Value::Null;
    while let Some(row) = rows.next()? {
        let phase: String = row.get(0)?;
        let definition: String = row.get(1)?;
        values[phase][definition] = json!({
            "value": row.get::<_, Option<String>>(2)?,
            "fieldType": row.get::<_, Option<String>>(3)?,
        });
    }
    Ok(values)
}

pub(super) fn restore_in_tx(
    conn: &Connection,
    project_id: &str,
    item_id: &str,
    entry_id: &str,
    payload: &Value,
    broken_links: &mut Vec<String>,
) -> anyhow::Result<Vec<NarrativeChangeEventInput>> {
    if payload.get("stickiesUnreadable").and_then(Value::as_bool) == Some(true) {
        add_broken_link(broken_links, "stickies");
    }
    let Some(phases) = payload.get("phases").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    // 写しの値は従来どおり payload から取り、削除時の型がある記録ではそれとも照合する。
    let captured = conn
        .query_row(
            "SELECT CASE WHEN json_valid(rows_json) THEN rows_json -> '$.phase_values' END
               FROM trash_link_snapshots WHERE project_id=?1 AND item_id=?2
                AND kind='codex-entry' AND original_id=?3",
            params![project_id, item_id, payload["originalId"].as_str()],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .map(|raw| serde_json::from_str::<Value>(&raw).unwrap_or_default());
    let mut events = Vec::new();
    for (index, phase) in phases.iter().enumerate() {
        let Some(phase) = phase.as_object() else {
            continue;
        };
        let id = format!("restored-phase:{item_id}:{index}");
        let anchor = match phase.get("anchorNodeId") {
            None | Some(Value::Null) => None,
            Some(Value::String(id))
                if scene_exists(conn, project_id, id)? =>
            {
                Some(id.as_str())
            }
            Some(_) => {
                broken_links.push("phaseAnchor".to_string());
                None
            }
        };
        let context_override = match phase.get("contextModeOverride") {
            Some(Value::Null) => None,
            raw => Some(context_mode(raw).unwrap_or_else(|| {
                add_broken_link(broken_links, "phaseHidden");
                "hidden"
            })),
        };
        let version = phase
            .get("version")
            .and_then(Value::as_i64)
            .filter(|version| *version >= 0)
            .unwrap_or(0);
        conn.execute(
            "INSERT INTO codex_entry_phases
                (id, entry_id, anchor_node_id, label, summary_override, content_override,
                 context_mode_override, version, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
                     coalesce(?9, datetime('now')), coalesce(?10, datetime('now')))",
            params![
                id,
                entry_id,
                anchor,
                phase.get("label").and_then(Value::as_str).unwrap_or(""),
                phase.get("summaryOverride").and_then(Value::as_str),
                phase.get("contentOverride").and_then(Value::as_str),
                context_override,
                version,
                phase.get("createdAt").and_then(Value::as_str),
                phase.get("updatedAt").and_then(Value::as_str),
            ],
        )?;
        if let Some(original) = phase.get("id").and_then(Value::as_str) {
            conn.execute("INSERT INTO trash_restored_ids(project_id,kind,original_id,new_id,created_at)
                VALUES (?1,'codex-phase',?2,?3,?4)", params![project_id,original,id,chrono::Utc::now().to_rfc3339()])?;
        }
        if let Some(details) = phase.get("detailOverrides") {
            let saved = captured.as_ref().map(|values| {
                phase
                    .get("id")
                    .and_then(Value::as_str)
                    .and_then(|phase| values.get(phase))
                    .unwrap_or(&Value::Null)
            });
            restore_values_in_tx(conn, project_id, entry_id, &id, details, saved, broken_links)?;
        }
        let document_key = format!(
            "codex:{}:phase:{}",
            editor_stickies::encode_component(entry_id),
            editor_stickies::encode_component(&id),
        );
        let broken_stickies = restore_sticky_list_in_tx(
            conn,
            project_id,
            &format!("{item_id}:phase{index}"),
            &document_key,
            phase.get("stickies"),
        )?;
        broken_links.extend(std::iter::repeat_n("stickies".to_string(), broken_stickies));
        // The normal phase writer uses this same persisted shape for its before digest.
        let snapshot = collect_phase_snapshot(conn, &id)?;
        events.push(NarrativeChangeEventInput {
            object_key: narrative_object_key("codex_phase", &id),
            change_kind: "metadata".to_string(),
            mutation_kind: "restore".to_string(),
            before_version: None,
            before_digest: None,
            after_version: snapshot.get("version").and_then(Value::as_i64),
            after_digest: Some(narrative_snapshot_digest(&snapshot)?),
            changed_paths: vec!["/".to_string()],
            text_impact: None,
            structural_impact: Some(json!({ "changedPaths": ["/"] })),
        });
    }
    Ok(events)
}

fn restore_values_in_tx(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
    phase_id: &str,
    details: &Value,
    saved: Option<&Value>,
    broken_links: &mut Vec<String>,
) -> anyhow::Result<()> {
    let Some(details) = details.as_array() else {
        broken_links.push("phaseValues".to_string());
        return Ok(());
    };
    for detail in details {
        let Some(definition) = detail.get("definitionId").and_then(Value::as_str) else {
            broken_links.push("phaseValues".to_string());
            continue;
        };
        if restore_value_in_tx(
            conn,
            project_id,
            entry_id,
            phase_id,
            definition,
            detail.get("value"),
            saved.map(|values| &values[definition]),
        )?
        .is_some()
        {
            broken_links.push("phaseValues".to_string());
        }
    }
    Ok(())
}

/// 取消しと写しで同じ条件を使う。明示の null は基本値を隠すための有効な行。
pub(super) fn restore_value_in_tx(
    conn: &Connection,
    project: &str,
    entry: &str,
    phase: &str,
    definition: &str,
    value: Option<&Value>,
    saved: Option<&Value>,
) -> rusqlite::Result<Option<&'static str>> {
    let Some(value @ (Value::Null | Value::String(_))) = value else {
        return Ok(Some("unreadable"));
    };
    let field_type = match saved {
        None => None,
        Some(row) if row.get("value") == Some(value) && row["fieldType"].is_string() => {
            row["fieldType"].as_str()
        }
        Some(_) => return Ok(Some("unreadable")),
    };
    let inserted = conn.execute(
        "INSERT OR IGNORE INTO codex_phase_detail_overrides (phase_id, definition_id, value)
         SELECT p.id, d.id, ?1 FROM codex_entry_phases p JOIN codex_entries e ON e.id=p.entry_id
           JOIN codex_detail_definitions d ON d.project_id=e.project_id AND d.type_slug=e.type
          WHERE e.project_id=?2 AND e.id=?3 AND p.id=?4 AND d.id=?5
            AND (?6 IS NULL OR d.field_type=?6)",
        params![value.as_str(), project, entry, phase, definition, field_type],
    )?;
    if inserted == 1 {
        return Ok(None);
    }
    let exists = conn
        .prepare_cached("SELECT 1 FROM codex_detail_definitions WHERE id=?1")?
        .exists([definition])?;
    Ok(Some(if exists { "mismatch" } else { "missing" }))
}
