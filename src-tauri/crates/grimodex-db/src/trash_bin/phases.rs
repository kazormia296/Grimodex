use rusqlite::{params, Connection};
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
            restore_values_in_tx(conn, project_id, &id, details, broken_links)?;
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
    phase_id: &str,
    details: &Value,
    broken_links: &mut Vec<String>,
) -> anyhow::Result<()> {
    let Some(details) = details.as_array() else {
        broken_links.push("phaseValues".to_string());
        return Ok(());
    };
    for detail in details {
        let (Some(definition_id), Some(value)) = (
            detail.get("definitionId").and_then(Value::as_str),
            detail
                .get("value")
                .filter(|value| value.is_null() || value.is_string()),
        ) else {
            broken_links.push("phaseValues".to_string());
            continue;
        };
        let inserted = conn.execute(
            "INSERT OR IGNORE INTO codex_phase_detail_overrides (phase_id, definition_id, value)
             SELECT ?1, id, ?2 FROM codex_detail_definitions WHERE id = ?3 AND project_id = ?4",
            params![phase_id, value.as_str(), definition_id, project_id],
        )?;
        if inserted == 0 {
            broken_links.push("phaseValues".to_string());
        }
    }
    Ok(())
}
