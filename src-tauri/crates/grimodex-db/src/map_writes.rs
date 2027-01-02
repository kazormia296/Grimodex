//! Typed Map aggregate persistence.
//!
//! Renderer Map features still compute layouts and IDs, but they no longer
//! transmit SQL. This module owns the fixed table set, FK-safe ordering,
//! transaction boundaries, and project/board ownership checks.

mod capture;

use std::collections::{HashMap, HashSet};

use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{json, Value};

use super::Database;
use crate::change_events::AppendChangeEvent;
use crate::codex_relation_keys::{build_codex_relation_semantic_key, normalize_relation_label};
use crate::idempotency::{
    insert_idempotent_response, load_idempotent_response, payload_fingerprint, IdempotencyRequest,
};
use crate::narrative_extraction::change_feed::{
    append_canonical_and_narrative_change_in_tx, narrative_object_key, narrative_snapshot_digest,
    require_replay_lineage_in_project, AppendNarrativeChangeTransactionInput,
    NarrativeChangeCauseKind, NarrativeChangeEventInput, NarrativeChangeOrigin,
};
use crate::undo_journal::{insert_undo_journal_in_tx, UndoJournalInsert};

fn require_non_empty(value: &str, field: &str) -> anyhow::Result<()> {
    if value.is_empty() {
        anyhow::bail!("map write {field} must not be empty");
    }
    Ok(())
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MapBoardRow {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub sort_order: f64,
    pub mode: String,
    pub viewport_x: f64,
    pub viewport_y: f64,
    pub viewport_zoom: f64,
    pub show_config: String,
    pub color_by: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MapAiBranchRow {
    pub id: String,
    pub board_id: String,
    pub prompt: String,
    pub seed_node_ids: String,
    pub session_id: Option<String>,
    pub model: Option<String>,
    pub token_usage: Option<i64>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MapStickyRow {
    pub id: String,
    pub board_id: String,
    pub title: Option<String>,
    pub body: String,
    pub preview_text: Option<String>,
    pub palette_id: String,
    pub color_slot: i64,
    pub ai_branch_id: Option<String>,
    pub ai_derived: i64,
    pub source_chat_message_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MapNodePositionRow {
    pub id: String,
    pub board_id: String,
    pub node_ref_type: String,
    pub tree_node_id: Option<String>,
    pub codex_entry_id: Option<String>,
    pub snippet_id: Option<String>,
    pub sticky_id: Option<String>,
    pub ai_branch_id: Option<String>,
    pub x: f64,
    pub y: f64,
    pub pinned: i64,
    pub z_index: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MapEdgeRow {
    pub id: String,
    pub board_id: String,
    pub from_position_id: String,
    pub to_position_id: String,
    pub forward_label: Option<String>,
    pub backward_label: Option<String>,
    pub labels: String,
    pub style: String,
    pub color: String,
    pub direction: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MapFrameRow {
    pub id: String,
    pub board_id: String,
    pub title: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub background: String,
    pub border_color: String,
    pub z_index: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MapAuthorshipSpanRow {
    pub id: String,
    pub node_id: Option<String>,
    pub codex_entry_id: Option<String>,
    pub snippet_id: Option<String>,
    pub detail_value_id: Option<String>,
    pub sticky_id: Option<String>,
    pub from_pos: i64,
    pub to_pos: i64,
    pub source: String,
    pub model: Option<String>,
    pub timestamp: Option<String>,
    pub chat_msg_id: Option<String>,
    pub trace_id: Option<String>,
    pub phase_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MapWritePayload {
    pub kind: String,
    pub request_id: String,
    pub session_id: String,
    pub event_uid: String,
    #[serde(default = "default_map_write_origin")]
    pub origin: NarrativeChangeOrigin,
    #[serde(default)]
    pub original_transaction_id: Option<String>,
    #[serde(default)]
    pub undo_journal_id: Option<String>,
    pub project_id: Option<String>,
    pub board_id: Option<String>,
    pub board: Option<MapBoardRow>,
    pub branch: Option<MapAiBranchRow>,
    pub branch_position: Option<MapNodePositionRow>,
    #[serde(default, serialize_with = "serialize_map_rows")]
    pub stickies: Option<Vec<MapStickyRow>>,
    #[serde(default)]
    pub positions: Vec<MapNodePositionRow>,
    #[serde(default, serialize_with = "serialize_map_rows")]
    pub edges: Option<Vec<MapEdgeRow>>,
    #[serde(default)]
    pub frames: Vec<MapFrameRow>,
    #[serde(default)]
    pub spans: Vec<MapAuthorshipSpanRow>,
    pub target_type: Option<String>,
    pub new_entity_id: Option<String>,
    pub title: Option<String>,
    pub body: Option<String>,
    pub parent_id: Option<String>,
    pub sort_order: Option<String>,
    pub codex_type: Option<String>,
    pub position_id: Option<String>,
    pub sticky_id: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub branch_id: Option<String>,
    #[serde(default)]
    pub span_ids: Vec<String>,
    #[serde(default)]
    pub sticky_position_ids: Vec<String>,
    #[serde(default)]
    pub sticky_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub position_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub captured: Option<String>,
    pub codex_id: Option<String>,
    pub frame_id: Option<String>,
    pub content: Option<String>,
    pub edge_id: Option<String>,
    pub relation_id: Option<String>,
    pub from_codex_id: Option<String>,
    pub to_codex_id: Option<String>,
    pub relation_type: Option<String>,
    pub label: Option<String>,
    #[serde(default)]
    pub reuse_existing_relation: bool,
}

// Preserve fingerprints of existing writes while distinguishing omitted expectations from [].
fn serialize_map_rows<S: Serializer, T: Serialize>(
    rows: &Option<Vec<T>>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    rows.as_deref().unwrap_or_default().serialize(serializer)
}

fn default_map_write_origin() -> NarrativeChangeOrigin {
    NarrativeChangeOrigin::Human
}

fn required<'a>(value: &'a Option<String>, field: &str) -> anyhow::Result<&'a str> {
    let value = value.as_deref().unwrap_or_default();
    require_non_empty(value, field)?;
    Ok(value)
}

fn ensure_project(tx: &Transaction<'_>, project_id: &str) -> anyhow::Result<()> {
    let exists = tx
        .query_row(
            "SELECT 1 FROM projects WHERE id = ?1",
            params![project_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()?
        .is_some();
    if !exists {
        anyhow::bail!("map project '{project_id}' does not exist");
    }
    Ok(())
}

fn board_project(tx: &Transaction<'_>, board_id: &str) -> anyhow::Result<String> {
    tx.query_row(
        "SELECT project_id FROM map_boards WHERE id = ?1",
        params![board_id],
        |row| row.get(0),
    )
    .optional()?
    .ok_or_else(|| anyhow::anyhow!("map board '{board_id}' does not exist"))
}

fn ensure_board_project(
    tx: &Transaction<'_>,
    board_id: &str,
    project_id: &str,
) -> anyhow::Result<()> {
    if board_project(tx, board_id)? != project_id {
        anyhow::bail!("map board '{board_id}' is not in project '{project_id}'");
    }
    Ok(())
}

fn ensure_row_board(actual: &str, expected: &str, field: &str) -> anyhow::Result<()> {
    if actual != expected {
        anyhow::bail!("map {field} belongs to a foreign board");
    }
    Ok(())
}

fn ensure_position_reference(
    tx: &Transaction<'_>,
    project_id: &str,
    row: &MapNodePositionRow,
    sticky_ids: &HashSet<&str>,
    branch_ids: &HashSet<&str>,
) -> anyhow::Result<()> {
    let scalar_exists = |sql: &str, id: &str| -> anyhow::Result<bool> {
        Ok(tx
            .query_row(sql, params![id, project_id], |r| r.get::<_, i64>(0))
            .optional()?
            .is_some())
    };
    let valid = match row.node_ref_type.as_str() {
        "scene" | "note" => match row.tree_node_id.as_deref() {
            Some(id) => scalar_exists(
                "SELECT 1 FROM tree_nodes WHERE id = ?1 AND project_id = ?2",
                id,
            )?,
            None => false,
        },
        "codex" => match row.codex_entry_id.as_deref() {
            Some(id) => scalar_exists(
                "SELECT 1 FROM codex_entries WHERE id = ?1 AND project_id = ?2",
                id,
            )?,
            None => false,
        },
        "snippet" => match row.snippet_id.as_deref() {
            Some(id) => scalar_exists(
                "SELECT 1 FROM snippets WHERE id = ?1 AND project_id = ?2",
                id,
            )?,
            None => false,
        },
        "sticky" => row
            .sticky_id
            .as_deref()
            .is_some_and(|id| sticky_ids.contains(id)),
        "ai_branch" => row
            .ai_branch_id
            .as_deref()
            .is_some_and(|id| branch_ids.contains(id)),
        _ => false,
    };
    if !valid {
        anyhow::bail!(
            "map position '{}' has an invalid or cross-project reference",
            row.id
        );
    }
    Ok(())
}

fn insert_board(tx: &Transaction<'_>, row: &MapBoardRow) -> anyhow::Result<()> {
    tx.execute(
        "INSERT INTO map_boards
           (id, project_id, title, sort_order, mode, viewport_x, viewport_y,
            viewport_zoom, show_config, color_by, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            row.id,
            row.project_id,
            row.title,
            row.sort_order,
            row.mode,
            row.viewport_x,
            row.viewport_y,
            row.viewport_zoom,
            row.show_config,
            row.color_by,
            row.created_at,
            row.updated_at
        ],
    )?;
    Ok(())
}

fn insert_branch(
    tx: &Transaction<'_>,
    row: &MapAiBranchRow,
    ignore_conflict: bool,
) -> anyhow::Result<()> {
    let verb = if ignore_conflict {
        "INSERT OR IGNORE"
    } else {
        "INSERT"
    };
    tx.execute(
        &format!(
            "{verb} INTO map_ai_branches
               (id, board_id, prompt, seed_node_ids, session_id, model,
                token_usage, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)"
        ),
        params![
            row.id,
            row.board_id,
            row.prompt,
            row.seed_node_ids,
            row.session_id,
            row.model,
            row.token_usage,
            row.created_at,
            row.updated_at
        ],
    )?;
    Ok(())
}

fn insert_sticky(
    tx: &Transaction<'_>,
    row: &MapStickyRow,
    ignore_conflict: bool,
) -> anyhow::Result<()> {
    let verb = if ignore_conflict {
        "INSERT OR IGNORE"
    } else {
        "INSERT"
    };
    tx.execute(
        &format!(
            "{verb} INTO map_stickies
               (id, board_id, title, body, preview_text, palette_id, color_slot,
                ai_branch_id, ai_derived, source_chat_message_id, created_at,
                updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)"
        ),
        params![
            row.id,
            row.board_id,
            row.title,
            row.body,
            row.preview_text,
            row.palette_id,
            row.color_slot,
            row.ai_branch_id,
            row.ai_derived,
            row.source_chat_message_id,
            row.created_at,
            row.updated_at
        ],
    )?;
    Ok(())
}

fn insert_position(
    tx: &Transaction<'_>,
    row: &MapNodePositionRow,
    ignore_conflict: bool,
) -> anyhow::Result<()> {
    let verb = if ignore_conflict {
        "INSERT OR IGNORE"
    } else {
        "INSERT"
    };
    tx.execute(
        &format!(
            "{verb} INTO map_node_positions
               (id, board_id, node_ref_type, tree_node_id, codex_entry_id,
                snippet_id, sticky_id, ai_branch_id, x, y, pinned, z_index,
                created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)"
        ),
        params![
            row.id,
            row.board_id,
            row.node_ref_type,
            row.tree_node_id,
            row.codex_entry_id,
            row.snippet_id,
            row.sticky_id,
            row.ai_branch_id,
            row.x,
            row.y,
            row.pinned,
            row.z_index,
            row.created_at,
            row.updated_at
        ],
    )?;
    Ok(())
}

fn insert_edge(tx: &Transaction<'_>, row: &MapEdgeRow) -> anyhow::Result<()> {
    tx.execute(
        "INSERT INTO map_edges
               (id, board_id, from_position_id, to_position_id, forward_label,
                backward_label, labels, style, color, direction, created_at,
                updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            row.id,
            row.board_id,
            row.from_position_id,
            row.to_position_id,
            row.forward_label,
            row.backward_label,
            row.labels,
            row.style,
            row.color,
            row.direction,
            row.created_at,
            row.updated_at
        ],
    )?;
    Ok(())
}

fn restore_edge(
    tx: &Transaction<'_>,
    board_id: &str,
    restored: &HashSet<&str>,
    row: &MapEdgeRow,
) -> anyhow::Result<()> {
    ensure_row_board(&row.board_id, board_id, "edge")?;
    let mut missing_endpoint = false;
    for position_id in [&row.from_position_id, &row.to_position_id] {
        let position_board = tx
            .query_row(
                "SELECT board_id FROM map_node_positions WHERE id = ?1",
                [position_id],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        match position_board.as_deref() {
            Some(owner) if owner != board_id => {
                anyhow::bail!("map edge '{}' references a foreign position", row.id);
            }
            None => missing_endpoint = true,
            Some(_) => {}
        }
    }
    // A restore may only bring back edges of the branch it is restoring.
    if !restored.contains(row.from_position_id.as_str())
        && !restored.contains(row.to_position_id.as_str())
    {
        anyhow::bail!("map edge '{}' is not part of the restored branch", row.id);
    }

    let existing = tx
        .query_row(
            "SELECT board_id, from_position_id, to_position_id FROM map_edges WHERE id = ?1",
            [&row.id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    if let Some((board, from, to)) = existing {
        if board != row.board_id || from != row.from_position_id || to != row.to_position_id {
            anyhow::bail!(
                "map edge '{}' already exists with different endpoints",
                row.id
            );
        }
    } else if !missing_endpoint {
        insert_edge(tx, row)?;
    }
    Ok(())
}

fn insert_frame(
    tx: &Transaction<'_>,
    row: &MapFrameRow,
    ignore_conflict: bool,
) -> anyhow::Result<()> {
    let verb = if ignore_conflict {
        "INSERT OR IGNORE"
    } else {
        "INSERT"
    };
    tx.execute(
        &format!(
            "{verb} INTO map_frames
               (id, board_id, title, x, y, width, height, background,
                border_color, z_index, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)"
        ),
        params![
            row.id,
            row.board_id,
            row.title,
            row.x,
            row.y,
            row.width,
            row.height,
            row.background,
            row.border_color,
            row.z_index,
            row.created_at,
            row.updated_at
        ],
    )?;
    Ok(())
}

fn insert_span(
    tx: &Transaction<'_>,
    row: &MapAuthorshipSpanRow,
    ignore_conflict: bool,
) -> anyhow::Result<()> {
    let verb = if ignore_conflict {
        "INSERT OR IGNORE"
    } else {
        "INSERT"
    };
    tx.execute(
        &format!(
            "{verb} INTO authorship_spans
               (id, node_id, codex_entry_id, snippet_id, detail_value_id,
                sticky_id, from_pos, to_pos, source, model, timestamp,
                chat_msg_id, trace_id, phase_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)"
        ),
        params![
            row.id,
            row.node_id,
            row.codex_entry_id,
            row.snippet_id,
            row.detail_value_id,
            row.sticky_id,
            row.from_pos,
            row.to_pos,
            row.source,
            row.model,
            row.timestamp,
            row.chat_msg_id,
            row.trace_id,
            row.phase_id
        ],
    )?;
    Ok(())
}

struct MapGraphRows<'a> {
    branches: &'a [MapAiBranchRow],
    stickies: &'a [MapStickyRow],
    positions: &'a [MapNodePositionRow],
    edges: &'a [MapEdgeRow],
    frames: &'a [MapFrameRow],
    spans: &'a [MapAuthorshipSpanRow],
}

fn validate_graph_rows(
    tx: &Transaction<'_>,
    project_id: &str,
    board_id: &str,
    rows: MapGraphRows<'_>,
) -> anyhow::Result<()> {
    let branch_ids: HashSet<&str> = rows.branches.iter().map(|row| row.id.as_str()).collect();
    let sticky_ids: HashSet<&str> = rows.stickies.iter().map(|row| row.id.as_str()).collect();
    let position_ids: HashSet<&str> = rows.positions.iter().map(|row| row.id.as_str()).collect();
    for row in rows.branches {
        ensure_row_board(&row.board_id, board_id, "AI branch")?;
    }
    for row in rows.stickies {
        ensure_row_board(&row.board_id, board_id, "sticky")?;
        if let Some(branch_id) = row.ai_branch_id.as_deref() {
            if !branch_ids.contains(branch_id) {
                anyhow::bail!("map sticky '{}' references a foreign AI branch", row.id);
            }
        }
    }
    for row in rows.positions {
        ensure_row_board(&row.board_id, board_id, "position")?;
        ensure_position_reference(tx, project_id, row, &sticky_ids, &branch_ids)?;
    }
    for row in rows.edges {
        ensure_row_board(&row.board_id, board_id, "edge")?;
        if !position_ids.contains(row.from_position_id.as_str())
            || !position_ids.contains(row.to_position_id.as_str())
        {
            anyhow::bail!("map edge '{}' references a foreign position", row.id);
        }
    }
    for row in rows.frames {
        ensure_row_board(&row.board_id, board_id, "frame")?;
    }
    for row in rows.spans {
        let sticky_id = row
            .sticky_id
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("map authorship span must belong to a sticky"))?;
        if !sticky_ids.contains(sticky_id) {
            anyhow::bail!(
                "map authorship span '{}' references a foreign sticky",
                row.id
            );
        }
    }
    Ok(())
}

fn create_board_bundle(tx: &Transaction<'_>, payload: &MapWritePayload) -> anyhow::Result<()> {
    let project_id = required(&payload.project_id, "projectId")?;
    ensure_project(tx, project_id)?;
    let board = payload
        .board
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("create-board requires board"))?;
    if board.project_id != project_id {
        anyhow::bail!("map board project does not match payload project");
    }
    validate_graph_rows(
        tx,
        project_id,
        &board.id,
        MapGraphRows {
            branches: &[],
            stickies: payload.stickies.as_deref().unwrap_or_default(),
            positions: &payload.positions,
            edges: payload.edges.as_deref().unwrap_or_default(),
            frames: &payload.frames,
            spans: &[],
        },
    )?;
    insert_board(tx, board)?;
    for row in payload.stickies.as_deref().unwrap_or_default() {
        insert_sticky(tx, row, false)?;
    }
    for row in &payload.positions {
        insert_position(tx, row, false)?;
    }
    for row in payload.edges.as_deref().unwrap_or_default() {
        insert_edge(tx, row)?;
    }
    for row in &payload.frames {
        insert_frame(tx, row, false)?;
    }
    Ok(())
}

fn create_or_restore_ai_branch(
    tx: &Transaction<'_>,
    payload: &MapWritePayload,
    restore: bool,
) -> anyhow::Result<()> {
    let project_id = required(&payload.project_id, "projectId")?;
    let branch = payload
        .branch
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("AI branch bundle requires branch"))?;
    ensure_board_project(tx, &branch.board_id, project_id)?;
    let branch_position = payload
        .branch_position
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("AI branch bundle requires branchPosition"))?;
    let mut positions = Vec::with_capacity(payload.positions.len() + 1);
    positions.push(branch_position.clone());
    positions.extend(payload.positions.iter().cloned());
    let edges = payload.edges.as_deref().unwrap_or_default();
    validate_graph_rows(
        tx,
        project_id,
        &branch.board_id,
        MapGraphRows {
            branches: std::slice::from_ref(branch),
            stickies: payload.stickies.as_deref().unwrap_or_default(),
            positions: &positions,
            // Restore checks the persisted endpoints after inserting the captured positions.
            edges: if restore { &[] } else { edges },
            frames: &[],
            spans: &payload.spans,
        },
    )?;

    insert_branch(tx, branch, restore)?;
    insert_position(tx, branch_position, restore)?;
    for row in payload.stickies.as_deref().unwrap_or_default() {
        insert_sticky(tx, row, restore)?;
    }
    if restore {
        for row in payload.stickies.as_deref().unwrap_or_default() {
            tx.execute(
                "UPDATE map_stickies SET ai_branch_id = ?1
                  WHERE id = ?2 AND board_id = ?3",
                params![branch.id, row.id, branch.board_id],
            )?;
        }
    }
    for row in &payload.positions {
        insert_position(tx, row, restore)?;
    }
    let restored: HashSet<&str> = positions.iter().map(|p| p.id.as_str()).collect();
    for row in edges {
        if restore {
            restore_edge(tx, &branch.board_id, &restored, row)?;
        } else {
            insert_edge(tx, row)?;
        }
    }
    for row in &payload.spans {
        insert_span(tx, row, restore)?;
    }
    Ok(())
}

fn promote_sticky(tx: &Transaction<'_>, payload: &MapWritePayload) -> anyhow::Result<()> {
    let project_id = required(&payload.project_id, "projectId")?;
    let board_id = required(&payload.board_id, "boardId")?;
    ensure_board_project(tx, board_id, project_id)?;
    let target_type = required(&payload.target_type, "targetType")?;
    let new_entity_id = required(&payload.new_entity_id, "newEntityId")?;
    let title = required(&payload.title, "title")?;
    let body = required(&payload.body, "body")?;
    let position_id = required(&payload.position_id, "positionId")?;
    let sticky_id = required(&payload.sticky_id, "stickyId")?;
    let created_at = required(&payload.created_at, "createdAt")?;
    let updated_at = required(&payload.updated_at, "updatedAt")?;

    let sticky_exists = tx
        .query_row(
            "SELECT 1 FROM map_stickies WHERE id = ?1 AND board_id = ?2",
            params![sticky_id, board_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()?
        .is_some();
    let position_exists = tx
        .query_row(
            "SELECT 1 FROM map_node_positions
              WHERE id = ?1 AND board_id = ?2 AND sticky_id = ?3",
            params![position_id, board_id, sticky_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()?
        .is_some();
    if !sticky_exists || !position_exists {
        anyhow::bail!("map sticky promotion target is stale or outside the board");
    }

    let (node_ref_type, tree_node_id, codex_entry_id, snippet_id) = match target_type {
        "scene" | "note" => {
            let sort_order = required(&payload.sort_order, "sortOrder")?;
            if let Some(parent_id) = payload.parent_id.as_deref() {
                let parent_exists = tx
                    .query_row(
                        "SELECT 1 FROM tree_nodes WHERE id = ?1 AND project_id = ?2",
                        params![parent_id, project_id],
                        |row| row.get::<_, i64>(0),
                    )
                    .optional()?
                    .is_some();
                if !parent_exists {
                    anyhow::bail!("map sticky promotion parent is outside project");
                }
            }
            let sort_order = crate::domain_writes::tree_sort_order_in_tx(
                tx,
                project_id,
                new_entity_id,
                payload.parent_id.as_deref(),
                sort_order,
            )?;
            tx.execute(
                "INSERT INTO tree_nodes
                   (id, project_id, parent_id, node_type, title, sort_order,
                    content, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    new_entity_id,
                    project_id,
                    payload.parent_id,
                    target_type,
                    title,
                    sort_order,
                    body,
                    created_at,
                    updated_at
                ],
            )?;
            if target_type == "scene" {
                // SDEF/1 MD1: `apply_map_write` has already validated the
                // origin and lineage; only a forward promotion inherits.
                let scene_scope_init = crate::narrative_extraction::scene_scope_init_for_create(
                    &crate::narrative_extraction::SceneCreateLineage {
                        origin: payload.origin,
                        original_transaction_id: payload.original_transaction_id.as_deref(),
                        undo_journal_id: payload.undo_journal_id.as_deref(),
                        authority_route: None,
                        redo: false,
                        source_uri: None,
                        source_mtime: None,
                    },
                );
                crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
                    tx,
                    project_id,
                    new_entity_id,
                    updated_at,
                    scene_scope_init,
                )?;
            }
            (target_type.to_string(), Some(new_entity_id), None, None)
        }
        "snippet" => {
            tx.execute(
                "INSERT INTO snippets
                   (id, project_id, title, content, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    new_entity_id,
                    project_id,
                    title,
                    body,
                    created_at,
                    updated_at
                ],
            )?;
            ("snippet".to_string(), None, None, Some(new_entity_id))
        }
        "codex" => {
            let codex_type = required(&payload.codex_type, "codexType")?;
            tx.execute(
                "INSERT INTO codex_entries
                   (id, project_id, type, name, content, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    new_entity_id,
                    project_id,
                    codex_type,
                    title,
                    body,
                    created_at,
                    updated_at
                ],
            )?;
            grimodex_core::body_mention_index::renew_body_mention_generation_in_tx(tx, project_id)?;
            ("codex".to_string(), None, Some(new_entity_id), None)
        }
        _ => anyhow::bail!("unsupported sticky promotion target '{target_type}'"),
    };

    tx.execute(
        "UPDATE map_node_positions
            SET node_ref_type = ?1, tree_node_id = ?2, codex_entry_id = ?3,
                snippet_id = ?4, sticky_id = NULL, ai_branch_id = NULL,
                updated_at = ?5
          WHERE id = ?6 AND board_id = ?7 AND sticky_id = ?8",
        params![
            node_ref_type,
            tree_node_id,
            codex_entry_id,
            snippet_id,
            updated_at,
            position_id,
            board_id,
            sticky_id
        ],
    )?;
    tx.execute(
        "UPDATE authorship_spans
            SET node_id = ?1, codex_entry_id = ?2, snippet_id = ?3,
                sticky_id = NULL
          WHERE sticky_id = ?4",
        params![tree_node_id, codex_entry_id, snippet_id, sticky_id],
    )?;
    tx.execute(
        "DELETE FROM map_stickies WHERE id = ?1 AND board_id = ?2",
        params![sticky_id, board_id],
    )?;
    Ok(())
}

fn check_ai_branch_erase(
    tx: &Transaction<'_>,
    payload: &MapWritePayload,
    board_id: &str,
    branch_id: &str,
) -> anyhow::Result<()> {
    let (expected_stickies, expected_edges) = payload
        .stickies
        .as_deref()
        .zip(payload.edges.as_deref())
        .ok_or_else(|| anyhow::anyhow!("version conflict: missing Map erase expectations"))?;
    let expected_stickies: HashMap<_, _> = expected_stickies
        .iter()
        .map(|sticky| (sticky.id.as_str(), (&sticky.title, &sticky.body)))
        .collect();
    let mut statement = tx.prepare(
        "SELECT id, title, body FROM map_stickies
          WHERE board_id = ?1 AND ai_branch_id = ?2 AND (
            id IN (SELECT value FROM json_each(?3))
            OR id IN (SELECT sticky_id FROM map_node_positions
                       WHERE board_id = ?1 AND id IN (SELECT value FROM json_each(?4)))
          )",
    )?;
    let rows = statement.query_map(
        params![
            board_id,
            branch_id,
            serde_json::to_string(&payload.sticky_ids)?,
            serde_json::to_string(&payload.sticky_position_ids)?,
        ],
        |row| Ok((row.get::<_, String>(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let mut live_sticky_ids = Vec::new();
    for row in rows {
        let (id, title, body) = row?;
        if expected_stickies.get(id.as_str()) != Some(&(&title, &body)) {
            anyhow::bail!("version conflict: Map sticky changed before erase");
        }
        live_sticky_ids.push(id);
    }
    let mut statement = tx.prepare(
        "SELECT id FROM map_node_positions
          WHERE sticky_id IN (SELECT value FROM json_each(?1))
             OR ai_branch_id = ?2",
    )?;
    let live_positions = statement
        .query_map(
            params![serde_json::to_string(&live_sticky_ids)?, branch_id],
            |row| row.get::<_, String>(0),
        )?
        .collect::<rusqlite::Result<HashSet<_>>>()?;

    let mut statement = tx.prepare(
        "SELECT id, from_position_id, to_position_id, forward_label, backward_label
           FROM map_edges
          WHERE from_position_id IN (SELECT value FROM json_each(?1))
             OR to_position_id IN (SELECT value FROM json_each(?1))",
    )?;
    let live_edges = statement
        .query_map([serde_json::to_string(&live_positions)?], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        })?
        .collect::<rusqlite::Result<HashSet<_>>>()?;
    let expected_edges: HashSet<_> = expected_edges
        .iter()
        .filter(|edge| {
            live_positions.contains(&edge.from_position_id)
                || live_positions.contains(&edge.to_position_id)
        })
        .map(|edge| {
            (
                edge.id.clone(),
                edge.from_position_id.clone(),
                edge.to_position_id.clone(),
                edge.forward_label.clone(),
                edge.backward_label.clone(),
            )
        })
        .collect();
    if live_edges != expected_edges {
        anyhow::bail!("version conflict: Map connections changed before erase");
    }
    Ok(())
}

fn erase_ai_branch(tx: &Transaction<'_>, payload: &MapWritePayload) -> anyhow::Result<()> {
    let project_id = required(&payload.project_id, "projectId")?;
    let branch_id = required(&payload.branch_id, "branchId")?;
    let board_id: String = tx
        .query_row(
            "SELECT branch.board_id
               FROM map_ai_branches branch
               JOIN map_boards board ON board.id = branch.board_id
              WHERE branch.id = ?1 AND board.project_id = ?2",
            params![branch_id, project_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| anyhow::anyhow!("AI branch is outside project"))?;
    if matches!(
        payload.origin,
        NarrativeChangeOrigin::Undo | NarrativeChangeOrigin::Redo
    ) {
        check_ai_branch_erase(tx, payload, &board_id, branch_id)?;
    }
    for id in &payload.span_ids {
        tx.execute(
            "DELETE FROM authorship_spans
              WHERE id = ?1 AND sticky_id IN (
                SELECT id FROM map_stickies
                 WHERE board_id = ?2 AND ai_branch_id = ?3
              )",
            params![id, board_id, branch_id],
        )?;
    }
    for id in &payload.sticky_position_ids {
        tx.execute(
            "DELETE FROM map_node_positions
              WHERE id = ?1 AND board_id = ?2 AND sticky_id IN (
                SELECT id FROM map_stickies
                 WHERE board_id = ?2 AND ai_branch_id = ?3
              )",
            params![id, board_id, branch_id],
        )?;
    }
    for id in &payload.sticky_ids {
        tx.execute(
            "DELETE FROM map_stickies
              WHERE id = ?1 AND board_id = ?2 AND ai_branch_id = ?3",
            params![id, board_id, branch_id],
        )?;
    }
    tx.execute(
        "DELETE FROM map_ai_branches WHERE id = ?1 AND board_id = ?2",
        params![branch_id, board_id],
    )?;
    Ok(())
}

fn extract_frame_to_codex(tx: &Transaction<'_>, payload: &MapWritePayload) -> anyhow::Result<()> {
    let project_id = required(&payload.project_id, "projectId")?;
    let board_id = required(&payload.board_id, "boardId")?;
    ensure_board_project(tx, board_id, project_id)?;
    let codex_id = required(&payload.codex_id, "codexId")?;
    let codex_type = required(&payload.codex_type, "codexType")?;
    let title = required(&payload.title, "title")?;
    let content = required(&payload.content, "content")?;
    let frame_id = required(&payload.frame_id, "frameId")?;
    let created_at = required(&payload.created_at, "createdAt")?;
    let updated_at = required(&payload.updated_at, "updatedAt")?;
    let frame_exists = tx
        .query_row(
            "SELECT 1 FROM map_frames WHERE id = ?1 AND board_id = ?2",
            params![frame_id, board_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()?
        .is_some();
    if !frame_exists {
        anyhow::bail!("map frame is stale or outside board");
    }
    for sticky_id in &payload.sticky_ids {
        let exists = tx
            .query_row(
                "SELECT 1 FROM map_stickies WHERE id = ?1 AND board_id = ?2",
                params![sticky_id, board_id],
                |row| row.get::<_, i64>(0),
            )
            .optional()?
            .is_some();
        if !exists {
            anyhow::bail!("map frame contains a foreign sticky");
        }
    }
    tx.execute(
        "INSERT INTO codex_entries
           (id, project_id, type, name, content, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![codex_id, project_id, codex_type, title, content, created_at, updated_at],
    )?;
    grimodex_core::body_mention_index::renew_body_mention_generation_in_tx(tx, project_id)?;
    for sticky_id in &payload.sticky_ids {
        tx.execute(
            "UPDATE authorship_spans
                SET codex_entry_id = ?1, sticky_id = NULL
              WHERE sticky_id = ?2",
            params![codex_id, sticky_id],
        )?;
    }
    for sticky_id in &payload.sticky_ids {
        tx.execute(
            "DELETE FROM map_stickies WHERE id = ?1 AND board_id = ?2",
            params![sticky_id, board_id],
        )?;
    }
    tx.execute(
        "DELETE FROM map_frames WHERE id = ?1 AND board_id = ?2",
        params![frame_id, board_id],
    )?;
    anyhow::ensure!(
        payload.positions.len() == 1,
        "frame extraction requires exactly one Codex map position"
    );
    let position = &payload.positions[0];
    ensure_row_board(&position.board_id, board_id, "position")?;
    anyhow::ensure!(
        position.node_ref_type == "codex"
            && position.codex_entry_id.as_deref() == Some(codex_id)
            && position.tree_node_id.is_none()
            && position.snippet_id.is_none()
            && position.sticky_id.is_none()
            && position.ai_branch_id.is_none(),
        "frame extraction position must reference the created Codex entry"
    );
    ensure_position_reference(tx, project_id, position, &HashSet::new(), &HashSet::new())?;
    insert_position(tx, position, false)?;
    Ok(())
}

fn promote_user_edge_to_codex_relation(
    tx: &Transaction<'_>,
    payload: &MapWritePayload,
) -> anyhow::Result<()> {
    let project_id = required(&payload.project_id, "projectId")?;
    let board_id = required(&payload.board_id, "boardId")?;
    let edge_id = required(&payload.edge_id, "edgeId")?;
    let relation_id = required(&payload.relation_id, "relationId")?;
    let from_codex_id = required(&payload.from_codex_id, "fromCodexId")?;
    let to_codex_id = required(&payload.to_codex_id, "toCodexId")?;
    let relation_type = required(&payload.relation_type, "relationType")?;
    let forward_label = normalize_relation_label(required(&payload.label, "label")?);
    let created_at = required(&payload.created_at, "createdAt")?;
    let updated_at = required(&payload.updated_at, "updatedAt")?;
    anyhow::ensure!(
        from_codex_id != to_codex_id,
        "map relation endpoints must differ"
    );
    anyhow::ensure!(
        !forward_label.is_empty(),
        "map relation label must not be empty"
    );
    ensure_board_project(tx, board_id, project_id)?;

    let edge_endpoints = tx
        .query_row(
            "SELECT edge.from_position_id, edge.to_position_id
               FROM map_edges edge
              WHERE edge.id = ?1 AND edge.board_id = ?2",
            params![edge_id, board_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?
        .ok_or_else(|| anyhow::anyhow!("map edge is stale or outside board"))?;
    let position_codex_id = |position_id: &str| -> anyhow::Result<String> {
        tx.query_row(
            "SELECT position.codex_entry_id
               FROM map_node_positions position
               JOIN codex_entries entry ON entry.id = position.codex_entry_id
              WHERE position.id = ?1
                AND position.board_id = ?2
                AND position.node_ref_type = 'codex'
                AND entry.project_id = ?3",
            params![position_id, board_id, project_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| anyhow::anyhow!("map edge endpoint is not a Codex entry in this project"))
    };
    let actual_from = position_codex_id(&edge_endpoints.0)?;
    let actual_to = position_codex_id(&edge_endpoints.1)?;
    anyhow::ensure!(
        actual_from == from_codex_id && actual_to == to_codex_id,
        "map relation endpoints do not match the authoritative edge"
    );

    if payload.reuse_existing_relation {
        let valid_existing = tx
            .query_row(
                "SELECT 1
                   FROM codex_relations
                  WHERE id = ?1 AND project_id = ?2 AND relation_type = ?3
                    AND ((from_codex_id = ?4 AND to_codex_id = ?5)
                      OR (from_codex_id = ?5 AND to_codex_id = ?4))",
                params![
                    relation_id,
                    project_id,
                    relation_type,
                    from_codex_id,
                    to_codex_id
                ],
                |row| row.get::<_, i64>(0),
            )
            .optional()?
            .is_some();
        anyhow::ensure!(
            valid_existing,
            "reused Codex relation is stale or outside the project"
        );
    } else {
        let semantic_key = build_codex_relation_semantic_key(
            project_id,
            from_codex_id,
            to_codex_id,
            relation_type,
            "directed",
            &forward_label,
            None,
        );
        tx.execute(
            "INSERT INTO codex_relations
                (id, project_id, from_codex_id, to_codex_id, relation_type, label,
                 directionality, inverse_label, semantic_key, version,
                 source_map_edge_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'directed', NULL, ?7, 1, ?8, ?9, ?10)",
            params![
                relation_id,
                project_id,
                from_codex_id,
                to_codex_id,
                relation_type,
                forward_label,
                semantic_key,
                edge_id,
                created_at,
                updated_at,
            ],
        )?;
        crate::narrative_extraction::record_human_field_write(
            tx,
            project_id,
            "codex-relation",
            relation_id,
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
        )?;
    }

    let deleted = tx.execute(
        "DELETE FROM map_edges WHERE id = ?1 AND board_id = ?2",
        params![edge_id, board_id],
    )?;
    anyhow::ensure!(deleted == 1, "map edge was not deleted");
    Ok(())
}

fn map_component_key(kind: &str, id: &str) -> Value {
    json!({
        "kind": "component",
        "componentId": format!("map-{kind}:{id}"),
    })
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct MapFeedState {
    board: Option<Value>,
    branch: Option<Value>,
    target_entity: Option<Value>,
    sticky: Option<Value>,
    codex: Option<Value>,
    frame: Option<Value>,
    position: Option<Value>,
    edge: Option<Value>,
    relation: Option<Value>,
}

impl MapFeedState {
    fn is_empty(&self) -> bool {
        self.board.is_none()
            && self.branch.is_none()
            && self.target_entity.is_none()
            && self.sticky.is_none()
            && self.codex.is_none()
            && self.frame.is_none()
            && self.position.is_none()
            && self.edge.is_none()
            && self.relation.is_none()
    }

    fn journal_json(&self) -> anyhow::Result<Option<String>> {
        if self.is_empty() {
            Ok(None)
        } else {
            Ok(Some(serde_json::to_string(self)?))
        }
    }
}

fn map_write_cause(origin: NarrativeChangeOrigin) -> NarrativeChangeCauseKind {
    match origin {
        NarrativeChangeOrigin::Undo => NarrativeChangeCauseKind::Undo,
        NarrativeChangeOrigin::Redo => NarrativeChangeCauseKind::Redo,
        _ => NarrativeChangeCauseKind::Forward,
    }
}

fn validate_map_write_lineage(payload: &MapWritePayload) -> anyhow::Result<()> {
    let replay = matches!(
        payload.origin,
        NarrativeChangeOrigin::Undo | NarrativeChangeOrigin::Redo
    );
    let original = payload
        .original_transaction_id
        .as_deref()
        .filter(|value| !value.trim().is_empty());
    let undo_journal = payload
        .undo_journal_id
        .as_deref()
        .filter(|value| !value.trim().is_empty());
    anyhow::ensure!(
        replay == (original.is_some() && undo_journal.is_some())
            && (replay
                || (payload.original_transaction_id.is_none()
                    && payload.undo_journal_id.is_none())),
        "map undo/redo requires originalTransactionId and undoJournalId; forward writes forbid replay lineage"
    );
    Ok(())
}

fn load_map_feed_snapshot(
    tx: &Transaction<'_>,
    sql: &str,
    params: &[&str],
) -> anyhow::Result<Option<Value>> {
    let params = params
        .iter()
        .map(|value| Value::String((*value).to_string()))
        .collect::<Vec<_>>();
    Ok(Database::execute_with_conn(tx, sql, &params, "get")?
        .into_iter()
        .next()
        .map(Value::Object))
}

fn capture_map_feed_state(
    tx: &Transaction<'_>,
    payload: &MapWritePayload,
) -> anyhow::Result<MapFeedState> {
    let project_id = required(&payload.project_id, "projectId")?;
    let mut state = MapFeedState::default();
    match payload.kind.as_str() {
        "delete-capture" | "restore-capture" => {}
        "create-board" => {
            let board = payload
                .board
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("create-board requires board"))?;
            state.board = load_map_feed_snapshot(
                tx,
                "SELECT * FROM map_boards WHERE id = ?1 AND project_id = ?2",
                &[&board.id, project_id],
            )?;
        }
        "create-ai-branch" | "restore-ai-branch" => {
            let branch = payload
                .branch
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("AI branch bundle requires branch"))?;
            state.branch = load_map_feed_snapshot(
                tx,
                "SELECT branch.*
                   FROM map_ai_branches branch
                   JOIN map_boards board ON board.id = branch.board_id
                  WHERE branch.id = ?1 AND board.project_id = ?2",
                &[&branch.id, project_id],
            )?;
        }
        "erase-ai-branch" => {
            state.branch = load_map_feed_snapshot(
                tx,
                "SELECT branch.*
                   FROM map_ai_branches branch
                   JOIN map_boards board ON board.id = branch.board_id
                  WHERE branch.id = ?1 AND board.project_id = ?2",
                &[required(&payload.branch_id, "branchId")?, project_id],
            )?;
        }
        "promote-sticky" => {
            state.sticky = load_map_feed_snapshot(
                tx,
                "SELECT sticky.*
                   FROM map_stickies sticky
                   JOIN map_boards board ON board.id = sticky.board_id
                  WHERE sticky.id = ?1 AND board.project_id = ?2",
                &[required(&payload.sticky_id, "stickyId")?, project_id],
            )?;
            let entity_id = required(&payload.new_entity_id, "newEntityId")?;
            state.target_entity = match required(&payload.target_type, "targetType")? {
                "scene" => crate::canonical_feed_snapshots::canonical_scene_snapshot(
                    tx, project_id, entity_id,
                )
                .ok(),
                "note" => crate::canonical_feed_snapshots::canonical_tree_node_snapshot(
                    tx, project_id, entity_id,
                )
                .ok(),
                "snippet" => crate::canonical_feed_snapshots::canonical_snippet_snapshot(
                    tx, project_id, entity_id,
                )
                .ok(),
                "codex" => crate::canonical_feed_snapshots::canonical_codex_entry_snapshot(
                    tx, project_id, entity_id,
                )
                .ok(),
                other => anyhow::bail!("unsupported promote target '{other}'"),
            };
        }
        "extract-frame-to-codex" => {
            let board_id = required(&payload.board_id, "boardId")?;
            state.codex = crate::canonical_feed_snapshots::canonical_codex_entry_snapshot(
                tx,
                project_id,
                required(&payload.codex_id, "codexId")?,
            )
            .ok();
            state.frame = load_map_feed_snapshot(
                tx,
                "SELECT * FROM map_frames WHERE id = ?1 AND board_id = ?2",
                &[required(&payload.frame_id, "frameId")?, board_id],
            )?;
            let position = payload
                .positions
                .first()
                .ok_or_else(|| anyhow::anyhow!("frame extraction requires a map position"))?;
            state.position = load_map_feed_snapshot(
                tx,
                "SELECT * FROM map_node_positions WHERE id = ?1 AND board_id = ?2",
                &[&position.id, board_id],
            )?;
        }
        "promote-user-edge-to-codex-relation" => {
            let board_id = required(&payload.board_id, "boardId")?;
            state.edge = load_map_feed_snapshot(
                tx,
                "SELECT * FROM map_edges WHERE id = ?1 AND board_id = ?2",
                &[required(&payload.edge_id, "edgeId")?, board_id],
            )?;
            state.relation = crate::canonical_feed_snapshots::canonical_codex_relation_snapshot(
                tx,
                project_id,
                required(&payload.relation_id, "relationId")?,
            )
            .ok();
        }
        other => anyhow::bail!("unsupported map write kind '{other}'"),
    }
    Ok(state)
}

fn map_snapshot_version(snapshot: Option<&Value>) -> Option<i64> {
    snapshot
        .and_then(Value::as_object)
        .and_then(|row| row.get("version"))
        .and_then(Value::as_i64)
}

fn map_feed_event(
    object_key: Value,
    change_kind: &str,
    mutation_kind: &str,
    before: Option<&Value>,
    after: Option<&Value>,
    changed_paths: Vec<String>,
) -> anyhow::Result<NarrativeChangeEventInput> {
    let before_digest = before.map(narrative_snapshot_digest).transpose()?;
    let after_digest = after.map(narrative_snapshot_digest).transpose()?;
    if mutation_kind == "update" {
        anyhow::ensure!(
            before_digest != after_digest,
            "map Feed update must describe a changed snapshot"
        );
    }
    Ok(NarrativeChangeEventInput {
        object_key,
        change_kind: change_kind.to_string(),
        mutation_kind: mutation_kind.to_string(),
        before_version: map_snapshot_version(before),
        before_digest,
        after_version: map_snapshot_version(after),
        after_digest,
        structural_impact: Some(json!({ "changedPaths": changed_paths })),
        changed_paths,
        text_impact: None,
    })
}

/// 昇格で付箋が消える記録を、その付箋の最新の公開済みの状態から続ける。
/// 取り消しで戻した付箋は、編集を公開しないため、履歴の先頭が live の行と一致しない。
/// 先頭が「消えた」状態（digest なし）の時は変えず、従来どおり断る。
fn chain_promoted_sticky_delete(
    tx: &Transaction<'_>,
    project_id: &str,
    sticky_id: &str,
    events: &mut [NarrativeChangeEventInput],
) -> anyhow::Result<()> {
    let object_key = map_component_key("sticky", sticky_id);
    let identity = crate::canonical_feed_snapshots::object_key_identity(&object_key)?;
    let Some((version, Some(digest))) =
        crate::narrative_extraction::change_feed::previous_event_after_state(
            tx,
            project_id,
            &identity,
        )?
    else {
        return Ok(());
    };
    for event in events.iter_mut() {
        if event.change_kind == "association"
            && event.mutation_kind == "delete"
            && event.object_key == object_key
        {
            event.before_version = version;
            event.before_digest = Some(digest.clone());
        }
    }
    Ok(())
}

fn map_feed_events(
    payload: &MapWritePayload,
    before: &MapFeedState,
    after: &MapFeedState,
) -> anyhow::Result<Vec<NarrativeChangeEventInput>> {
    let events = match payload.kind.as_str() {
        "create-board" => {
            let board = payload
                .board
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("create-board requires board"))?;
            vec![map_feed_event(
                map_component_key("board", &board.id),
                "association",
                "create",
                None,
                after.board.as_ref(),
                vec!["/".to_string()],
            )?]
        }
        "create-ai-branch" | "restore-ai-branch" => {
            let branch = payload
                .branch
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("AI branch bundle requires branch"))?;
            vec![map_feed_event(
                map_component_key("ai-branch", &branch.id),
                "association",
                if payload.kind == "restore-ai-branch" {
                    "restore"
                } else {
                    "create"
                },
                None,
                after.branch.as_ref(),
                vec!["/".to_string()],
            )?]
        }
        "erase-ai-branch" => vec![map_feed_event(
            map_component_key("ai-branch", required(&payload.branch_id, "branchId")?),
            "association",
            "delete",
            before.branch.as_ref(),
            None,
            vec!["/".to_string()],
        )?],
        "promote-sticky" => {
            let target_type = required(&payload.target_type, "targetType")?;
            let entity_id = required(&payload.new_entity_id, "newEntityId")?;
            let object_key = match target_type {
                "scene" => narrative_object_key("scene", entity_id),
                "codex" => narrative_object_key("codex_entry", entity_id),
                "note" | "snippet" => map_component_key(target_type, entity_id),
                _ => anyhow::bail!("unsupported promote target '{target_type}'"),
            };
            vec![
                map_feed_event(
                    object_key,
                    if target_type == "codex" {
                        "catalog"
                    } else {
                        "content"
                    },
                    "create",
                    None,
                    after.target_entity.as_ref(),
                    vec!["/".to_string()],
                )?,
                map_feed_event(
                    map_component_key("sticky", required(&payload.sticky_id, "stickyId")?),
                    "association",
                    "delete",
                    before.sticky.as_ref(),
                    None,
                    vec!["/".to_string()],
                )?,
            ]
        }
        "extract-frame-to-codex" => {
            let position = payload
                .positions
                .first()
                .ok_or_else(|| anyhow::anyhow!("frame extraction requires a map position"))?;
            vec![
                map_feed_event(
                    narrative_object_key("codex_entry", required(&payload.codex_id, "codexId")?),
                    "catalog",
                    "create",
                    None,
                    after.codex.as_ref(),
                    vec!["/".to_string()],
                )?,
                map_feed_event(
                    map_component_key("frame", required(&payload.frame_id, "frameId")?),
                    "association",
                    "delete",
                    before.frame.as_ref(),
                    None,
                    vec!["/".to_string()],
                )?,
                map_feed_event(
                    map_component_key("position", &position.id),
                    "association",
                    "create",
                    None,
                    after.position.as_ref(),
                    vec!["/".to_string()],
                )?,
            ]
        }
        "promote-user-edge-to-codex-relation" => {
            let mut events = Vec::new();
            if !payload.reuse_existing_relation {
                events.push(map_feed_event(
                    json!({
                        "kind": "codex-relation",
                        "relationId": required(&payload.relation_id, "relationId")?,
                    }),
                    "association",
                    "create",
                    None,
                    after.relation.as_ref(),
                    vec!["/".to_string()],
                )?);
            }
            events.push(map_feed_event(
                map_component_key("edge", required(&payload.edge_id, "edgeId")?),
                "association",
                "delete",
                before.edge.as_ref(),
                None,
                vec!["/".to_string()],
            )?);
            events
        }
        other => anyhow::bail!("unsupported map write kind '{other}'"),
    };
    Ok(events)
}

fn map_root_entity(payload: &MapWritePayload) -> anyhow::Result<(&'static str, &str)> {
    match payload.kind.as_str() {
        "delete-capture" | "restore-capture" => {
            Ok(("map_board", required(&payload.board_id, "boardId")?))
        }
        "create-board" => Ok((
            "map_board",
            &payload
                .board
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("create-board requires board"))?
                .id,
        )),
        "create-ai-branch" | "restore-ai-branch" => Ok((
            "map_ai_branch",
            &payload
                .branch
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("AI branch bundle requires branch"))?
                .id,
        )),
        "erase-ai-branch" => Ok(("map_ai_branch", required(&payload.branch_id, "branchId")?)),
        "promote-sticky" => Ok((
            "map_promotion",
            required(&payload.new_entity_id, "newEntityId")?,
        )),
        "extract-frame-to-codex" => Ok(("map_extraction", required(&payload.codex_id, "codexId")?)),
        "promote-user-edge-to-codex-relation" => Ok((
            "map_relation_promotion",
            required(&payload.relation_id, "relationId")?,
        )),
        other => anyhow::bail!("unsupported map write kind '{other}'"),
    }
}

pub fn apply_map_write(db: &Database, payload: MapWritePayload) -> anyhow::Result<Value> {
    require_non_empty(&payload.kind, "kind")?;
    require_non_empty(&payload.request_id, "requestId")?;
    require_non_empty(&payload.session_id, "sessionId")?;
    require_non_empty(&payload.event_uid, "eventUid")?;
    validate_map_write_lineage(&payload)?;
    if payload.kind == "erase-ai-branch"
        && matches!(
            payload.origin,
            NarrativeChangeOrigin::Undo | NarrativeChangeOrigin::Redo
        )
        && (payload.stickies.is_none() || payload.edges.is_none())
    {
        anyhow::bail!("version conflict: missing Map erase expectations");
    }
    let project_id = required(&payload.project_id, "projectId")?.to_string();
    let mut fingerprint_payload = payload.clone();
    fingerprint_payload.session_id.clear();
    fingerprint_payload.event_uid.clear();
    let request_hash = payload_fingerprint("map_write_bundle", &fingerprint_payload)?;
    let idempotency_request = IdempotencyRequest {
        domain: "map_write_bundle",
        request_id: Some(&payload.request_id),
        payload_hash: &request_hash,
        conflict_marker: "MAP_WRITE_REQUEST_CONFLICT",
    };
    db.with_conn_mut(|conn| {
        let tx = conn.unchecked_transaction()?;
        if let Some(response) = load_idempotent_response(&tx, &idempotency_request)? {
            tx.commit()?;
            return Ok(response);
        }
        if matches!(
            payload.origin,
            NarrativeChangeOrigin::Undo | NarrativeChangeOrigin::Redo
        ) {
            require_replay_lineage_in_project(
                &tx,
                &project_id,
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
        let mut before_feed_state = capture_map_feed_state(&tx, &payload)?;
        let mut capture_result = None;
        match payload.kind.as_str() {
            "delete-capture" | "restore-capture" => {
                capture_result = Some(capture::apply(&tx, &payload)?)
            }
            "create-board" => create_board_bundle(&tx, &payload)?,
            "create-ai-branch" => create_or_restore_ai_branch(&tx, &payload, false)?,
            "restore-ai-branch" => create_or_restore_ai_branch(&tx, &payload, true)?,
            "erase-ai-branch" => erase_ai_branch(&tx, &payload)?,
            "promote-sticky" => promote_sticky(&tx, &payload)?,
            "extract-frame-to-codex" => extract_frame_to_codex(&tx, &payload)?,
            "promote-user-edge-to-codex-relation" => {
                promote_user_edge_to_codex_relation(&tx, &payload)?
            }
            _ => anyhow::bail!("unsupported map write kind '{}'", payload.kind),
        }
        let after_feed_state = capture_map_feed_state(&tx, &payload)?;
        let events = if let Some(result) = &mut capture_result {
            if result.events.is_empty() {
                // All selected roots lost their references: no mutation to publish.
                anyhow::ensure!(
                    payload.kind == "restore-capture" && result.skipped > 0,
                    "empty Map capture"
                );
                let response = json!({
                    "skippedCount": result.skipped,
                    "missingEdgeCount": result.missing_edges,
                    "branchFailed": result.branch_failed,
                });
                insert_idempotent_response(&tx, &idempotency_request, &project_id, &response)?;
                tx.commit()?;
                return Ok(response);
            }
            before_feed_state.target_entity = Some(json!(result.digest));
            std::mem::take(&mut result.events)
        } else {
            let mut events = map_feed_events(&payload, &before_feed_state, &after_feed_state)?;
            if payload.kind == "promote-sticky" {
                chain_promoted_sticky_delete(
                    &tx,
                    &project_id,
                    required(&payload.sticky_id, "stickyId")?,
                    &mut events,
                )?;
            }
            events
        };
        let operation = format!("map.{}", payload.kind.replace('-', "."));
        let timestamp = chrono::Utc::now().timestamp_millis();
        let occurred_at = chrono::DateTime::from_timestamp_millis(timestamp)
            .ok_or_else(|| anyhow::anyhow!("map writer timestamp is outside the supported range"))?
            .to_rfc3339();
        let (entity_type, entity_id) = map_root_entity(&payload)?;
        let undo_journal_id = payload
            .undo_journal_id
            .clone()
            .unwrap_or_else(|| payload.request_id.clone());
        if !matches!(
            payload.origin,
            NarrativeChangeOrigin::Undo | NarrativeChangeOrigin::Redo
        ) {
            let before_json = before_feed_state.journal_json()?;
            let after_json = after_feed_state.journal_json()?;
            insert_undo_journal_in_tx(
                &tx,
                UndoJournalInsert {
                    id: &undo_journal_id,
                    project_id: &project_id,
                    surface: "map",
                    entity_kind: entity_type,
                    entity_id,
                    op_kind: &payload.kind,
                    before_json: before_json.as_deref(),
                    after_json: after_json.as_deref(),
                    base_version: 0,
                    result_version: 1,
                    change_event_uid: Some(&payload.event_uid),
                },
            )?;
        }
        let append = append_canonical_and_narrative_change_in_tx(
            &tx,
            &project_id,
            &payload.session_id,
            &AppendChangeEvent {
                event_uid: payload.event_uid.clone(),
                scene_id: None,
                domain: "map".to_string(),
                op_type: operation.clone(),
                entity_type: Some(entity_type.to_string()),
                entity_id: Some(entity_id.to_string()),
                payload: json!({
                    "kind": payload.kind,
                    "requestId": payload.request_id,
                })
                .to_string(),
                timestamp,
            },
            &AppendNarrativeChangeTransactionInput {
                project_id: project_id.clone(),
                request_id: payload.request_id.clone(),
                source_domain: operation,
                source_change_event_uid: payload.event_uid.clone(),
                cause_kind: map_write_cause(payload.origin),
                origin: payload.origin,
                original_transaction_id: payload.original_transaction_id.clone(),
                commit_id: None,
                journal_id: None,
                undo_journal_id: Some(undo_journal_id.clone()),
                application_ids: Vec::new(),
                occurred_at,
                events,
            },
        )?;
        let mut response = json!({
            "changeEventUid": payload.event_uid,
            "maintenanceTransactionId": append.narrative.transaction_id,
            "undoJournalId": undo_journal_id,
        });
        if let Some(result) = &capture_result {
            response["skippedCount"] = json!(result.skipped);
            response["missingEdgeCount"] = json!(result.missing_edges);
            response["branchFailed"] = json!(result.branch_failed);
        }
        insert_idempotent_response(&tx, &idempotency_request, &project_id, &response)?;
        // The idempotency ledger must stay content-free.
        if let Some(encoded) = capture_result.and_then(|result| result.captured) {
            response["captured"] = Value::String(encoded);
        }
        let creates_entry = payload.kind == "extract-frame-to-codex"
            || (payload.kind == "promote-sticky"
                && payload.target_type.as_deref() == Some("codex"));
        if creates_entry {
            crate::codex_fts::flush_codex_fts_before_commit(&tx);
        }
        tx.commit()?;
        if creates_entry {
            db.check_same_surfaces_after_commit(conn, &project_id);
        }
        Ok(response)
    })
}

#[cfg(test)]
mod capture_tests;

#[cfg(test)]
mod tests {
    use super::*;

    fn row_snapshot_digest(db: &Database, sql: &str, params: &[&str]) -> String {
        db.with_conn(|conn| {
            let params = params
                .iter()
                .map(|value| Value::String((*value).to_string()))
                .collect::<Vec<_>>();
            let snapshot = Database::execute_with_conn(conn, sql, &params, "get")?
                .into_iter()
                .next()
                .map(Value::Object)
                .ok_or_else(|| anyhow::anyhow!("expected snapshot row"))?;
            narrative_snapshot_digest(&snapshot)
        })
        .expect("digest snapshot row")
    }

    fn canonical_codex_digest(db: &Database, project_id: &str, entry_id: &str) -> String {
        db.with_conn(|conn| {
            let snapshot = crate::canonical_feed_snapshots::canonical_codex_entry_snapshot(
                conn, project_id, entry_id,
            )?;
            narrative_snapshot_digest(&snapshot)
        })
        .expect("digest canonical Codex snapshot")
    }

    fn canonical_relation_digest(db: &Database, project_id: &str, relation_id: &str) -> String {
        db.with_conn(|conn| {
            let snapshot = crate::canonical_feed_snapshots::canonical_codex_relation_snapshot(
                conn,
                project_id,
                relation_id,
            )?;
            narrative_snapshot_digest(&snapshot)
        })
        .expect("digest canonical relation snapshot")
    }

    pub(super) fn fixture() -> Database {
        let db = crate::test_support::current_schema_memory().expect("current-schema fixture");
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id, title) VALUES ('p1', 'One'), ('p2', 'Two');
                 INSERT OR IGNORE INTO codex_types (id, project_id, slug, label)
                   VALUES ('type-p1', 'p1', 'character', 'Character');
                 INSERT INTO map_boards (id, project_id, title)
                   VALUES ('board-1', 'p1', 'Board'), ('board-2', 'p2', 'Foreign');
                 INSERT INTO map_stickies
                   (id, board_id, title, body, palette_id, color_slot)
                   VALUES ('sticky-1', 'board-1', 'Idea', '{}', 'post-it-playful', 0);
                 INSERT INTO map_node_positions
                   (id, board_id, node_ref_type, sticky_id, x, y)
                   VALUES ('position-1', 'board-1', 'sticky', 'sticky-1', 10, 20);",
            )?;
            Ok(())
        })
        .expect("seed database");
        db
    }

    #[test]
    fn sticky_promotion_migrates_position_and_deletes_source_atomically() {
        let db = fixture();
        let payload = MapWritePayload {
            kind: "promote-sticky".to_string(),
            request_id: "req-promote-1".to_string(),
            session_id: "session-map".to_string(),
            event_uid: "event-promote-1".to_string(),
            origin: NarrativeChangeOrigin::Human,
            original_transaction_id: None,
            undo_journal_id: None,
            project_id: Some("p1".to_string()),
            board_id: Some("board-1".to_string()),
            target_type: Some("codex".to_string()),
            new_entity_id: Some("codex-1".to_string()),
            title: Some("Idea".to_string()),
            body: Some("{}".to_string()),
            codex_type: Some("character".to_string()),
            position_id: Some("position-1".to_string()),
            sticky_id: Some("sticky-1".to_string()),
            created_at: Some("now".to_string()),
            updated_at: Some("now".to_string()),
            board: None,
            branch: None,
            branch_position: None,
            stickies: None,
            positions: vec![],
            edges: None,
            frames: vec![],
            spans: vec![],
            parent_id: None,
            sort_order: None,
            branch_id: None,
            span_ids: vec![],
            sticky_position_ids: vec![],
            sticky_ids: vec![],
            position_ids: vec![],
            captured: None,
            codex_id: None,
            frame_id: None,
            content: None,
            edge_id: None,
            relation_id: None,
            from_codex_id: None,
            to_codex_id: None,
            relation_type: None,
            label: None,
            reuse_existing_relation: false,
        };
        apply_map_write(&db, payload.clone()).expect("promote sticky");
        let mut replay = payload;
        replay.session_id = "map-session-after-restart".to_string();
        replay.event_uid = "map-event-after-restart".to_string();
        apply_map_write(&db, replay).expect("cross-session retry promote sticky");
        db.with_conn(|conn| {
            let codex_id: String = conn.query_row(
                "SELECT codex_entry_id FROM map_node_positions WHERE id = 'position-1'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(codex_id, "codex-1");
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM map_stickies WHERE id = 'sticky-1'",
                    [],
                    |row| row.get::<_, i64>(0)
                )?,
                0
            );
            let feed_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM narrative_change_transactions
                  WHERE project_id = 'p1' AND request_id = 'req-promote-1'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(feed_count, 1);
            let event_keys = conn
                .prepare(
                    "SELECT object_key_json
                       FROM narrative_change_events
                      WHERE project_id = 'p1'
                      ORDER BY event_ordinal",
                )?
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            assert_eq!(
                event_keys,
                vec![
                    r#"{"kind":"codex-entry","entryId":"codex-1"}"#.to_string(),
                    r#"{"kind":"component","componentId":"map-sticky:sticky-1"}"#.to_string(),
                ]
            );
            Ok(())
        })
        .expect("read promotion");
    }

    #[test]
    fn sticky_promotion_rejects_cross_project_board() {
        let db = fixture();
        let payload_json = serde_json::json!({
            "kind": "promote-sticky",
            "requestId": "req-cross-project",
            "sessionId": "session-map",
            "eventUid": "event-cross-project",
            "projectId": "p2",
            "boardId": "board-1",
            "targetType": "codex",
            "newEntityId": "leak",
            "title": "Leak",
            "body": "{}",
            "codexType": "character",
            "positionId": "position-1",
            "stickyId": "sticky-1",
            "createdAt": "now",
            "updatedAt": "now"
        });
        let payload: MapWritePayload =
            serde_json::from_value(payload_json).expect("decode payload");
        assert!(apply_map_write(&db, payload).is_err());
    }

    fn body_mention_generation(db: &Database) -> Option<String> {
        let rows = db
            .execute(
                "SELECT value FROM project_settings WHERE project_id = ?1 AND key = ?2",
                &[
                    json!("p1"),
                    json!(grimodex_core::body_mention_index::BODY_MENTION_GENERATION_KEY),
                ],
                "all",
            )
            .expect("read the body mention generation");
        rows.first()
            .and_then(|row| row["value"].as_str())
            .map(str::to_string)
    }

    #[test]
    fn creating_a_codex_entry_from_the_map_renews_the_body_mention_generation() {
        for fields in [
            json!({
                "kind": "promote-sticky",
                "targetType": "codex",
                "newEntityId": "codex-map",
                "body": "{}",
                "positionId": "position-1",
                "stickyId": "sticky-1",
            }),
            json!({
                "kind": "extract-frame-to-codex",
                "codexId": "codex-map",
                "content": "{}",
                "frameId": "frame-1",
                "stickyIds": ["sticky-1"],
                "positions": [{
                    "id": "position-codex",
                    "boardId": "board-1",
                    "nodeRefType": "codex",
                    "codexEntryId": "codex-map",
                    "x": 0,
                    "y": 0,
                    "pinned": 0,
                    "zIndex": 0,
                    "createdAt": "now",
                    "updatedAt": "now"
                }],
            }),
        ] {
            let db = fixture();
            db.execute(
                "INSERT INTO map_frames (id, board_id, title, x, y, width, height)
                 VALUES ('frame-1', 'board-1', 'Arc', 0, 0, 400, 300)",
                &[],
                "run",
            )
            .expect("seed frame");
            assert_eq!(body_mention_generation(&db), None);
            let mut payload = json!({
                "requestId": "req-generation",
                "sessionId": "session-map",
                "eventUid": "event-generation",
                "projectId": "p1",
                "boardId": "board-1",
                "title": "Arc",
                "codexType": "character",
                "createdAt": "now",
                "updatedAt": "now"
            });
            payload
                .as_object_mut()
                .expect("payload object")
                .extend(fields.as_object().expect("fields object").clone());
            let kind = payload["kind"].clone();
            apply_map_write(
                &db,
                serde_json::from_value(payload).expect("decode payload"),
            )
            .expect("create the entry");
            assert!(body_mention_generation(&db).is_some(), "{kind}");
        }
    }

    #[test]
    fn feed_append_failure_rolls_back_map_domain_mutation() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER fail_map_feed
                   BEFORE INSERT ON narrative_change_transactions
                   BEGIN SELECT RAISE(ABORT, 'forced map feed failure'); END;",
            )?;
            Ok(())
        })
        .expect("install failure trigger");
        let payload: MapWritePayload = serde_json::from_value(json!({
            "kind": "promote-sticky",
            "requestId": "req-feed-failure",
            "sessionId": "session-map",
            "eventUid": "event-feed-failure",
            "projectId": "p1",
            "boardId": "board-1",
            "targetType": "codex",
            "newEntityId": "codex-feed-failure",
            "title": "Rollback",
            "body": "{}",
            "codexType": "character",
            "positionId": "position-1",
            "stickyId": "sticky-1",
            "createdAt": "now",
            "updatedAt": "now"
        }))
        .expect("decode payload");
        assert!(apply_map_write(&db, payload).is_err());
        db.with_conn(|conn| {
            let codex_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM codex_entries WHERE id = 'codex-feed-failure'",
                [],
                |row| row.get(0),
            )?;
            let sticky_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM map_stickies WHERE id = 'sticky-1'",
                [],
                |row| row.get(0),
            )?;
            let canonical_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM change_events WHERE event_uid = 'event-feed-failure'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!((codex_count, sticky_count, canonical_count), (0, 1, 0));
            Ok(())
        })
        .expect("verify rollback");
        assert_eq!(body_mention_generation(&db), None);
    }

    fn seed_codex_edge(db: &Database) {
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO codex_entries (id, project_id, type, name)
                   VALUES ('codex-from', 'p1', 'character', 'From'),
                          ('codex-to', 'p1', 'character', 'To');
                 INSERT INTO map_node_positions
                   (id, board_id, node_ref_type, codex_entry_id, x, y)
                   VALUES ('position-from', 'board-1', 'codex', 'codex-from', 0, 0),
                          ('position-to', 'board-1', 'codex', 'codex-to', 100, 0);
                 INSERT INTO map_edges
                   (id, board_id, from_position_id, to_position_id, forward_label)
                   VALUES ('edge-promote', 'board-1', 'position-from', 'position-to', 'Mentor');",
            )?;
            Ok(())
        })
        .expect("seed Codex edge");
    }

    fn relation_promotion_payload() -> MapWritePayload {
        serde_json::from_value(json!({
            "kind": "promote-user-edge-to-codex-relation",
            "requestId": "req-edge-promotion",
            "sessionId": "session-map",
            "eventUid": "event-edge-promotion",
            "projectId": "p1",
            "boardId": "board-1",
            "edgeId": "edge-promote",
            "relationId": "relation-promoted",
            "fromCodexId": "codex-from",
            "toCodexId": "codex-to",
            "relationType": "mentor",
            "label": "Mentor",
            "reuseExistingRelation": false,
            "createdAt": "now",
            "updatedAt": "now"
        }))
        .expect("decode relation promotion")
    }

    #[test]
    fn user_edge_promotion_is_atomic_idempotent_and_deterministically_ordered() {
        let db = fixture();
        seed_codex_edge(&db);
        let edge_before_digest = row_snapshot_digest(
            &db,
            "SELECT * FROM map_edges WHERE id = ?1 AND board_id = ?2",
            &["edge-promote", "board-1"],
        );
        let payload = relation_promotion_payload();
        apply_map_write(&db, payload.clone()).expect("promote edge");
        let mut retry = payload;
        retry.session_id = "session-after-restart".to_string();
        retry.event_uid = "event-after-restart".to_string();
        apply_map_write(&db, retry).expect("retry promotion");
        let relation_after_digest = canonical_relation_digest(&db, "p1", "relation-promoted");

        db.with_conn(|conn| {
            let relation_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM codex_relations
                  WHERE id = 'relation-promoted' AND project_id = 'p1'",
                [],
                |row| row.get(0),
            )?;
            let edge_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM map_edges WHERE id = 'edge-promote'",
                [],
                |row| row.get(0),
            )?;
            let canonical_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM change_events
                  WHERE event_uid = 'event-edge-promotion'",
                [],
                |row| row.get(0),
            )?;
            let transaction_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM narrative_change_transactions
                  WHERE request_id = 'req-edge-promotion'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!((relation_count, edge_count), (1, 0));
            assert_eq!((canonical_count, transaction_count), (1, 1));
            let event_keys = conn
                .prepare(
                    "SELECT object_key_json FROM narrative_change_events
                      WHERE transaction_id = (
                        SELECT id FROM narrative_change_transactions
                         WHERE request_id = 'req-edge-promotion'
                      )
                      ORDER BY event_ordinal",
                )?
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            assert_eq!(
                event_keys,
                vec![
                    r#"{"kind":"codex-relation","relationId":"relation-promoted"}"#.to_string(),
                    r#"{"kind":"component","componentId":"map-edge:edge-promote"}"#.to_string(),
                ]
            );
            let event_digests = conn
                .prepare(
                    "SELECT before_digest, after_digest
                       FROM narrative_change_events
                      WHERE transaction_id = (
                        SELECT id FROM narrative_change_transactions
                         WHERE request_id = 'req-edge-promotion'
                      )
                      ORDER BY event_ordinal",
                )?
                .query_map([], |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<String>>(1)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            assert_eq!(
                event_digests,
                vec![
                    (None, Some(relation_after_digest)),
                    (Some(edge_before_digest.clone()), None),
                ]
            );
            Ok(())
        })
        .expect("inspect edge promotion");
    }

    #[test]
    fn user_edge_promotion_rejects_cross_project_scope_without_mutating() {
        let db = fixture();
        seed_codex_edge(&db);
        let mut payload = relation_promotion_payload();
        payload.project_id = Some("p2".to_string());
        assert!(apply_map_write(&db, payload).is_err());
        db.with_conn(|conn| {
            let relation_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM codex_relations WHERE id = 'relation-promoted'",
                [],
                |row| row.get(0),
            )?;
            let edge_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM map_edges WHERE id = 'edge-promote'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!((relation_count, edge_count), (0, 1));
            Ok(())
        })
        .expect("inspect rejected promotion");
    }

    #[test]
    fn edge_promotion_feed_failure_rolls_back_relation_and_edge_delete() {
        let db = fixture();
        seed_codex_edge(&db);
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER fail_edge_promotion_feed
                   BEFORE INSERT ON narrative_change_transactions
                   BEGIN SELECT RAISE(ABORT, 'forced edge promotion feed failure'); END;",
            )?;
            Ok(())
        })
        .expect("install failure trigger");
        assert!(apply_map_write(&db, relation_promotion_payload()).is_err());
        db.with_conn(|conn| {
            let relation_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM codex_relations WHERE id = 'relation-promoted'",
                [],
                |row| row.get(0),
            )?;
            let edge_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM map_edges WHERE id = 'edge-promote'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!((relation_count, edge_count), (0, 1));
            Ok(())
        })
        .expect("inspect Feed rollback");
    }

    #[test]
    fn frame_extraction_creates_codex_position_in_the_same_feed_transaction() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO map_frames
                   (id, board_id, title, x, y, width, height)
                 VALUES ('frame-extract', 'board-1', 'Arc', 0, 0, 400, 300)",
                [],
            )?;
            Ok(())
        })
        .expect("seed frame");
        let frame_before_digest = row_snapshot_digest(
            &db,
            "SELECT * FROM map_frames WHERE id = ?1 AND board_id = ?2",
            &["frame-extract", "board-1"],
        );
        let payload: MapWritePayload = serde_json::from_value(json!({
            "kind": "extract-frame-to-codex",
            "requestId": "req-frame-extract",
            "sessionId": "session-map",
            "eventUid": "event-frame-extract",
            "projectId": "p1",
            "boardId": "board-1",
            "codexId": "codex-frame",
            "codexType": "character",
            "title": "Arc",
            "content": "{}",
            "frameId": "frame-extract",
            "stickyIds": ["sticky-1"],
            "positions": [{
                "id": "position-frame-codex",
                "boardId": "board-1",
                "nodeRefType": "codex",
                "treeNodeId": null,
                "codexEntryId": "codex-frame",
                "snippetId": null,
                "stickyId": null,
                "aiBranchId": null,
                "x": 200,
                "y": 150,
                "pinned": 0,
                "zIndex": 0,
                "createdAt": "now",
                "updatedAt": "now"
            }],
            "createdAt": "now",
            "updatedAt": "now"
        }))
        .expect("decode frame extraction");
        apply_map_write(&db, payload).expect("extract frame");
        let codex_after_digest = canonical_codex_digest(&db, "p1", "codex-frame");
        let position_after_digest = row_snapshot_digest(
            &db,
            "SELECT * FROM map_node_positions WHERE id = ?1 AND board_id = ?2",
            &["position-frame-codex", "board-1"],
        );
        db.with_conn(|conn| {
            let position_codex: String = conn.query_row(
                "SELECT codex_entry_id FROM map_node_positions
                  WHERE id = 'position-frame-codex'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(position_codex, "codex-frame");
            let event_keys = conn
                .prepare(
                    "SELECT object_key_json FROM narrative_change_events
                      WHERE transaction_id = (
                        SELECT id FROM narrative_change_transactions
                         WHERE request_id = 'req-frame-extract'
                      )
                      ORDER BY event_ordinal",
                )?
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            assert_eq!(
                event_keys,
                vec![
                    r#"{"kind":"codex-entry","entryId":"codex-frame"}"#.to_string(),
                    r#"{"kind":"component","componentId":"map-frame:frame-extract"}"#.to_string(),
                    r#"{"kind":"component","componentId":"map-position:position-frame-codex"}"#
                        .to_string(),
                ]
            );
            let event_digests = conn
                .prepare(
                    "SELECT before_digest, after_digest
                       FROM narrative_change_events
                      WHERE transaction_id = (
                        SELECT id FROM narrative_change_transactions
                         WHERE request_id = 'req-frame-extract'
                      )
                      ORDER BY event_ordinal",
                )?
                .query_map([], |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<String>>(1)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            assert_eq!(
                event_digests,
                vec![
                    (None, Some(codex_after_digest)),
                    (Some(frame_before_digest.clone()), None),
                    (None, Some(position_after_digest)),
                ]
            );
            Ok(())
        })
        .expect("inspect frame extraction");
    }

    #[test]
    fn map_feed_update_rejects_an_unchanged_snapshot_digest() {
        let snapshot = json!({ "id": "same", "value": "unchanged" });
        let result = map_feed_event(
            map_component_key("position", "same"),
            "association",
            "update",
            Some(&snapshot),
            Some(&snapshot),
            vec!["/value".to_string()],
        );
        assert!(result.is_err());
    }

    #[test]
    fn ai_branch_replay_erase_refuses_missing_or_drifted_expectations_before_any_delete() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO map_ai_branches
                   (id, board_id, prompt, seed_node_ids, created_at, updated_at)
                 VALUES ('branch-erase', 'board-1', 'Prompt', '[]', 'before', 'before');
                 UPDATE map_stickies SET ai_branch_id = 'branch-erase' WHERE id = 'sticky-1';
                 INSERT INTO map_node_positions
                   (id, board_id, node_ref_type, ai_branch_id, x, y, created_at, updated_at)
                 VALUES ('branch-pos', 'board-1', 'ai_branch', 'branch-erase', 0, 0, 'before', 'before');
                 INSERT INTO map_edges (id, board_id, from_position_id, to_position_id, forward_label)
                 VALUES ('erase-edge', 'board-1', 'branch-pos', 'position-1', 'live label');
                 INSERT INTO authorship_spans (id, sticky_id, from_pos, to_pos, source)
                 VALUES ('span-1', 'sticky-1', 0, 1, 'human');",
            )?;
            let live_sticky = MapStickyRow {
                id: "sticky-1".into(),
                board_id: "board-1".into(),
                title: Some("Idea".into()),
                body: "{}".into(),
                preview_text: None,
                palette_id: "post-it-playful".into(),
                color_slot: 0,
                ai_branch_id: Some("branch-erase".into()),
                ai_derived: 0,
                source_chat_message_id: None,
                created_at: "before".into(),
                updated_at: "before".into(),
            };
            let live_edge = MapEdgeRow {
                id: "erase-edge".into(),
                board_id: "board-1".into(),
                from_position_id: "branch-pos".into(),
                to_position_id: "position-1".into(),
                forward_label: Some("live label".into()),
                backward_label: None,
                labels: "[]".into(),
                style: "solid".into(),
                color: "#000000".into(),
                direction: "none".into(),
                created_at: "before".into(),
                updated_at: "before".into(),
            };
            let tables = [
                "map_ai_branches", "map_stickies", "map_node_positions", "map_edges", "authorship_spans",
            ];
            for origin in ["undo", "redo"] {
                for change in ["missing", "title", "body", "missing edge", "label", "changed endpoint", "none"] {
                    let mut sticky = live_sticky.clone();
                    let mut edge = live_edge.clone();
                    match change {
                        "title" => sticky.title = None,
                        "body" => sticky.body.push(' '),
                        "label" => edge.forward_label = None,
                        "changed endpoint" => edge.from_position_id = "position-1".into(),
                        _ => {}
                    }
                    let mut payload: MapWritePayload = serde_json::from_value(json!({
                        "kind": "erase-ai-branch",
                        "requestId": "req-erase",
                        "sessionId": "session-map",
                        "eventUid": "event-erase",
                        "origin": origin,
                        "projectId": "p1",
                        "branchId": "branch-erase",
                        "spanIds": ["span-1"],
                        "stickyPositionIds": ["position-1"],
                        "stickyIds": ["sticky-1"],
                    }))?;
                    if change != "missing" {
                        payload.stickies = Some(vec![sticky]);
                        payload.edges = Some(if change == "missing edge" { vec![] } else { vec![edge] });
                    }
                    let tx = conn.unchecked_transaction()?;
                    let snapshot = || -> anyhow::Result<Vec<_>> {
                        tables.iter().map(|table| {
                            Database::execute_with_conn(&tx, &format!("SELECT * FROM {table} ORDER BY id"), &[], "all")
                        }).collect()
                    };
                    let before = snapshot()?;
                    if change == "none" {
                        erase_ai_branch(&tx, &payload)?;
                        continue;
                    }
                    let err = erase_ai_branch(&tx, &payload).expect_err(change);
                    assert!(err.to_string().contains("version conflict"), "{origin} {change}: {err}");
                    assert_eq!(snapshot()?, before, "{origin} {change}");
                }
            }
            Ok(())
        })
        .expect("verify replay erase guard");
    }

    #[test]
    fn ai_branch_replay_checks_branch_edges_even_if_the_captured_stickies_are_gone() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO map_ai_branches (id, board_id, prompt, seed_node_ids)
                 VALUES ('branch-erase', 'board-1', 'Prompt', '[]');
                 INSERT INTO map_node_positions
                   (id, board_id, node_ref_type, ai_branch_id, x, y)
                 VALUES ('branch-pos', 'board-1', 'ai_branch', 'branch-erase', 0, 0);
                 INSERT INTO map_edges (id, board_id, from_position_id, to_position_id, forward_label)
                 VALUES ('branch-edge', 'board-1', 'position-1', 'branch-pos', 'New label');",
            )?;
            for origin in ["undo", "redo"] {
                let mut payload: MapWritePayload = serde_json::from_value(json!({
                    "kind": "erase-ai-branch",
                    "requestId": "req-erase",
                    "sessionId": "session-map",
                    "eventUid": "event-erase",
                    "origin": origin,
                    "projectId": "p1",
                    "branchId": "branch-erase",
                    "stickyIds": ["already-gone"],
                    "stickies": [],
                    "edges": [],
                }))?;
                let tx = conn.unchecked_transaction()?;
                let snapshot = || -> anyhow::Result<Vec<_>> {
                    ["map_ai_branches", "map_node_positions", "map_edges", "map_stickies"]
                        .iter()
                        .map(|table| {
                            Database::execute_with_conn(
                                &tx,
                                &format!("SELECT * FROM {table} ORDER BY id"),
                                &[],
                                "all",
                            )
                        })
                        .collect()
                };
                let before = snapshot()?;
                let error = erase_ai_branch(&tx, &payload).expect_err("unexpected branch edge");
                assert!(error.to_string().contains("version conflict"));
                assert_eq!(snapshot()?, before);

                payload.sticky_ids.clear();
                let error = erase_ai_branch(&tx, &payload).expect_err("branch-only edge changed");
                assert!(error.to_string().contains("version conflict"));
                assert_eq!(snapshot()?, before);

                payload.origin = NarrativeChangeOrigin::Human;
                erase_ai_branch(&tx, &payload)?;
                let after = snapshot()?;
                assert!(after[0].is_empty());
                assert_eq!(after[1].len(), 1);
                assert!(after[2].is_empty());
                assert_eq!(after[3], before[3]);
            }
            Ok(())
        })
        .expect("verify branch edge guard");
    }

    fn branch_restore_payload() -> MapWritePayload {
        serde_json::from_value(json!({
            "kind": "restore-ai-branch",
            "requestId": "restore-with-edges",
            "sessionId": "session-map",
            "eventUid": "restore-with-edges",
            "projectId": "p1",
            "branch": {
                "id": "restore-branch", "boardId": "board-1", "prompt": "Prompt",
                "seedNodeIds": "[]", "createdAt": "before", "updatedAt": "before"
            },
            "branchPosition": {
                "id": "restore-branch-pos", "boardId": "board-1", "nodeRefType": "ai_branch",
                "aiBranchId": "restore-branch", "x": 0, "y": 0, "pinned": 0, "zIndex": 0,
                "createdAt": "before", "updatedAt": "before"
            },
            "stickies": [{
                "id": "restore-sticky", "boardId": "board-1", "body": "{}",
                "aiBranchId": "restore-branch", "aiDerived": 1,
                "paletteId": "post-it-playful", "colorSlot": 0,
                "createdAt": "before", "updatedAt": "before"
            }],
            "positions": [{
                "id": "restore-sticky-pos", "boardId": "board-1", "nodeRefType": "sticky",
                "stickyId": "restore-sticky", "x": 10, "y": 20, "pinned": 0, "zIndex": 0,
                "createdAt": "before", "updatedAt": "before"
            }],
            "edges": [],
            "spans": [{
                "id": "restore-span", "stickyId": "restore-sticky", "fromPos": 0, "toPos": 1,
                "source": "ai"
            }]
        }))
        .expect("decode branch restore fixture")
    }

    fn branch_restore_edge(id: &str, from: &str, to: &str) -> MapEdgeRow {
        serde_json::from_value(json!({
            "id": id, "boardId": "board-1", "fromPositionId": from, "toPositionId": to,
            "forwardLabel": "Forward", "backwardLabel": "Backward", "labels": "[]",
            "style": "solid", "color": "#333333", "direction": "bidirectional",
            "createdAt": "before", "updatedAt": "before"
        }))
        .expect("decode edge fixture")
    }

    #[test]
    fn branch_restore_keeps_live_edges_and_drops_only_missing_endpoints() {
        let db = fixture();
        let mut payload = branch_restore_payload();
        payload.edges = Some(vec![
            branch_restore_edge("incoming", "position-1", "restore-branch-pos"),
            branch_restore_edge("outgoing", "restore-sticky-pos", "position-1"),
            branch_restore_edge("missing", "restore-branch-pos", "no-longer-placed"),
        ]);
        let mut create = payload.clone();
        create.kind = "create-ai-branch".into();
        assert!(apply_map_write(&db, create)
            .expect_err("creation cannot use existing external positions")
            .to_string()
            .contains("references a foreign position"));

        apply_map_write(&db, payload).expect("restore valid graph");
        db.with_conn(|conn| {
            let mut query = conn
                .prepare("SELECT id, forward_label, backward_label FROM map_edges ORDER BY id")?;
            let edges = query
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<rusqlite::Result<Vec<(String, String, String)>>>()?;
            assert_eq!(
                edges,
                ["incoming", "outgoing"].map(|id| (
                    id.to_string(),
                    "Forward".to_string(),
                    "Backward".to_string()
                ))
            );
            let restored: i64 = conn.query_row(
                "SELECT count(*) FROM map_ai_branches b
                  JOIN map_node_positions bp ON bp.ai_branch_id = b.id
                  JOIN map_stickies s ON s.ai_branch_id = b.id
                  JOIN map_node_positions sp ON sp.sticky_id = s.id
                  JOIN authorship_spans a ON a.sticky_id = s.id
                 WHERE b.id = 'restore-branch' AND a.id = 'restore-span'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(restored, 1);
            Ok(())
        })
        .expect("read restored rows");
    }

    #[test]
    fn branch_restore_rejects_an_edge_outside_the_restored_branch() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO map_stickies (id, board_id, body, palette_id, color_slot)
                   VALUES ('bystander', 'board-1', '{}', 'post-it-playful', 0);
                 INSERT INTO map_node_positions (id, board_id, node_ref_type, sticky_id, x, y)
                   VALUES ('bystander-pos', 'board-1', 'sticky', 'bystander', 0, 0);",
            )?;
            Ok(())
        })
        .expect("seed bystander placement");

        let mut payload = branch_restore_payload();
        payload.edges = Some(vec![branch_restore_edge(
            "unrelated",
            "position-1",
            "bystander-pos",
        )]);
        assert!(apply_map_write(&db, payload)
            .expect_err("reject an edge that does not touch the branch")
            .to_string()
            .contains("is not part of the restored branch"));
        db.with_conn(|conn| {
            let leaked: i64 = conn.query_row(
                "SELECT (SELECT count(*) FROM map_ai_branches WHERE id = 'restore-branch') +
                        (SELECT count(*) FROM map_edges WHERE id = 'unrelated')",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(leaked, 0);
            Ok(())
        })
        .expect("check atomic restore rejection");
    }

    #[test]
    fn branch_restore_foreign_position_rolls_back_even_with_a_missing_endpoint() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO map_boards (id, project_id, title) VALUES ('other-board', 'p1', 'Other');
                 INSERT INTO map_stickies (id, board_id, body, palette_id, color_slot)
                   VALUES ('other-sticky', 'other-board', '{}', 'post-it-playful', 0),
                          ('foreign-sticky', 'board-2', '{}', 'post-it-playful', 0);
                 INSERT INTO map_node_positions (id, board_id, node_ref_type, sticky_id, x, y)
                   VALUES ('other-pos', 'other-board', 'sticky', 'other-sticky', 0, 0),
                          ('foreign-pos', 'board-2', 'sticky', 'foreign-sticky', 0, 0);",
            )?;
            Ok(())
        })
        .expect("seed outside placements");

        for foreign in ["other-pos", "foreign-pos"] {
            let mut payload = branch_restore_payload();
            payload.edges = Some(vec![
                branch_restore_edge("valid-first", "restore-branch-pos", "position-1"),
                branch_restore_edge("invalid-second", "missing", foreign),
            ]);
            assert!(apply_map_write(&db, payload)
                .expect_err("reject edge to a foreign placement")
                .to_string()
                .contains("references a foreign position"));
            db.with_conn(|conn| {
                let leaked: i64 = conn.query_row(
                    "SELECT (SELECT count(*) FROM map_ai_branches WHERE id = 'restore-branch') +
                            (SELECT count(*) FROM map_stickies WHERE id = 'restore-sticky') +
                            (SELECT count(*) FROM map_node_positions WHERE id IN ('restore-branch-pos', 'restore-sticky-pos')) +
                            (SELECT count(*) FROM map_edges WHERE id = 'valid-first') +
                            (SELECT count(*) FROM authorship_spans WHERE id = 'restore-span')",
                    [],
                    |r| r.get(0),
                )?;
                assert_eq!(leaked, 0);
                Ok(())
            })
            .expect("check atomic restore rejection");
        }
    }

    #[test]
    fn branch_restore_keeps_existing_edge_labels_and_rejects_reused_id() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO map_stickies (id, board_id, body, palette_id, color_slot)
                   VALUES ('restore-sticky', 'board-1', '{}', 'post-it-playful', 0);
                 INSERT INTO map_node_positions (id, board_id, node_ref_type, sticky_id, x, y)
                   VALUES ('restore-sticky-pos', 'board-1', 'sticky', 'restore-sticky', 10, 20);
                 INSERT INTO map_edges
                   (id, board_id, from_position_id, to_position_id, forward_label, backward_label, updated_at)
                   VALUES ('retained', 'board-1', 'position-1', 'restore-sticky-pos', 'Edited', 'Edited reverse', 'after');",
            )?;
            Ok(())
        })
        .expect("seed retained edge");

        let mut payload = branch_restore_payload();
        payload.edges = Some(vec![branch_restore_edge(
            "retained",
            "position-1",
            "restore-branch-pos",
        )]);
        assert!(apply_map_write(&db, payload.clone())
            .expect_err("reject edge id with different endpoints")
            .to_string()
            .contains("different endpoints"));
        db.with_conn(|conn| {
            let orphan: Option<String> = conn.query_row(
                "SELECT ai_branch_id FROM map_stickies WHERE id = 'restore-sticky'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(orphan, None);
            Ok(())
        })
        .expect("check sticky relink rolled back");

        payload.edges = Some(vec![branch_restore_edge(
            "retained",
            "position-1",
            "restore-sticky-pos",
        )]);
        let edge_digest =
            || row_snapshot_digest(&db, "SELECT * FROM map_edges WHERE id = 'retained'", &[]);
        let before = edge_digest();
        apply_map_write(&db, payload).expect("restore with retained edge");
        assert_eq!(edge_digest(), before);
    }

    #[test]
    fn ai_branch_delete_undo_redo_preserves_lineage_and_deduplicates_retry() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO map_ai_branches
                   (id, board_id, prompt, seed_node_ids, created_at, updated_at)
                 VALUES ('branch-history', 'board-1', 'Prompt', '[]', 'before', 'before');
                 INSERT INTO map_node_positions
                   (id, board_id, node_ref_type, ai_branch_id, x, y, created_at, updated_at)
                 VALUES ('position-history', 'board-1', 'ai_branch', 'branch-history', 0, 0, 'before', 'before');",
            )?;
            Ok(())
        })
        .expect("seed AI branch history");
        let forward: MapWritePayload = serde_json::from_value(json!({
            "kind": "erase-ai-branch",
            "requestId": "req-branch-delete",
            "sessionId": "session-map",
            "eventUid": "event-branch-delete",
            "projectId": "p1",
            "branchId": "branch-history",
            "spanIds": [],
            "stickyPositionIds": [],
            "stickyIds": []
        }))
        .expect("decode forward branch delete");
        let forward_receipt = apply_map_write(&db, forward).expect("delete branch");
        let original_transaction_id = forward_receipt["maintenanceTransactionId"]
            .as_str()
            .expect("forward transaction id")
            .to_string();
        let undo_journal_id = forward_receipt["undoJournalId"]
            .as_str()
            .expect("forward Undo journal id")
            .to_string();

        let undo: MapWritePayload = serde_json::from_value(json!({
            "kind": "restore-ai-branch",
            "requestId": "req-branch-undo",
            "sessionId": "session-map",
            "eventUid": "event-branch-undo",
            "origin": "undo",
            "originalTransactionId": original_transaction_id.clone(),
            "undoJournalId": undo_journal_id.clone(),
            "projectId": "p1",
            "branch": {
                "id": "branch-history",
                "boardId": "board-1",
                "prompt": "Prompt",
                "seedNodeIds": "[]",
                "sessionId": null,
                "model": null,
                "tokenUsage": null,
                "createdAt": "before",
                "updatedAt": "before"
            },
            "branchPosition": {
                "id": "position-history",
                "boardId": "board-1",
                "nodeRefType": "ai_branch",
                "treeNodeId": null,
                "codexEntryId": null,
                "snippetId": null,
                "stickyId": null,
                "aiBranchId": "branch-history",
                "x": 0,
                "y": 0,
                "pinned": 0,
                "zIndex": 0,
                "createdAt": "before",
                "updatedAt": "before"
            },
            "stickies": [],
            "positions": [],
            "edges": [],
            "spans": []
        }))
        .expect("decode branch undo");
        apply_map_write(&db, undo.clone()).expect("undo branch delete");
        let mut undo_retry = undo;
        undo_retry.session_id = "session-after-restart".to_string();
        undo_retry.event_uid = "event-branch-undo-retry".to_string();
        apply_map_write(&db, undo_retry).expect("retry branch undo");

        let redo: MapWritePayload = serde_json::from_value(json!({
            "kind": "erase-ai-branch",
            "requestId": "req-branch-redo",
            "sessionId": "session-map",
            "eventUid": "event-branch-redo",
            "origin": "redo",
            "originalTransactionId": original_transaction_id.clone(),
            "undoJournalId": undo_journal_id.clone(),
            "projectId": "p1",
            "branchId": "branch-history",
            "stickies": [],
            "edges": [],
            "spanIds": [],
            "stickyPositionIds": [],
            "stickyIds": []
        }))
        .expect("decode branch redo");
        apply_map_write(&db, redo).expect("redo branch delete");

        db.with_conn(|conn| {
            let branch_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM map_ai_branches WHERE id = 'branch-history'",
                [],
                |row| row.get(0),
            )?;
            let replay_rows = conn
                .prepare(
                    "SELECT request_id, cause_kind, origin, original_transaction_id,
                            undo_journal_id
                       FROM narrative_change_transactions
                      WHERE request_id IN ('req-branch-undo', 'req-branch-redo')
                      ORDER BY request_id",
                )?
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, Option<String>>(4)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            assert_eq!(branch_count, 0);
            assert_eq!(replay_rows.len(), 2);
            assert_eq!(replay_rows[0].0, "req-branch-redo");
            assert_eq!(
                (&replay_rows[0].1, &replay_rows[0].2),
                (&"redo".to_string(), &"redo".to_string())
            );
            assert_eq!(replay_rows[1].0, "req-branch-undo");
            assert_eq!(
                (&replay_rows[1].1, &replay_rows[1].2),
                (&"undo".to_string(), &"undo".to_string())
            );
            for row in replay_rows {
                assert_eq!(row.3.as_deref(), Some(original_transaction_id.as_str()));
                assert_eq!(row.4.as_deref(), Some(undo_journal_id.as_str()));
            }
            Ok(())
        })
        .expect("inspect Map replay lineage");
    }

    /// SDEF/1 A1/A2 (sticky promotion): a forward promotion to a Scene inherits
    /// the project default; a promotion replayed with redo lineage does not.
    #[test]
    fn sdef_sticky_promotion_to_a_scene_inherits_only_when_forward() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO map_stickies
                   (id, board_id, title, body, palette_id, color_slot)
                   VALUES ('sticky-2', 'board-1', 'Second', '{}', 'post-it-playful', 0);
                 INSERT INTO map_node_positions
                   (id, board_id, node_ref_type, sticky_id, x, y)
                   VALUES ('position-2', 'board-1', 'sticky', 'sticky-2', 30, 40);",
            )?;
            Ok(())
        })
        .expect("seed a second sticky");
        crate::narrative_extraction::scene_scope_default_tests::set_main_line_default(&db, "p1");
        let promote = |request: &str, sticky: &str, position: &str, scene: &str| -> Value {
            json!({
                "kind": "promote-sticky",
                "requestId": request,
                "sessionId": "session-map",
                "eventUid": format!("{request}:event"),
                "projectId": "p1",
                "boardId": "board-1",
                "targetType": "scene",
                "newEntityId": scene,
                "title": "Promoted",
                "body": "{}",
                "positionId": position,
                "stickyId": sticky,
                "sortOrder": "a0",
                "createdAt": "2026-11-04T00:00:00.000Z",
                "updatedAt": "2026-11-04T00:00:00.000Z",
            })
        };
        let forward: MapWritePayload = serde_json::from_value(promote(
            "sdef-promote",
            "sticky-1",
            "position-1",
            "sdef-scene-1",
        ))
        .expect("forward payload");
        let receipt = apply_map_write(&db, forward).expect("forward promotion");
        let mut replay = promote(
            "sdef-promote-redo",
            "sticky-2",
            "position-2",
            "sdef-scene-2",
        );
        replay["origin"] = json!("redo");
        replay["originalTransactionId"] = receipt["maintenanceTransactionId"].clone();
        replay["undoJournalId"] = receipt["undoJournalId"].clone();
        let replay: MapWritePayload = serde_json::from_value(replay).expect("redo payload");
        apply_map_write(&db, replay).expect("replayed promotion");
        db.with_conn(|conn| {
            let order = crate::narrative_extraction::related_past_scene_ids(
                conn,
                "p1",
                "sdef-scene-2",
                "reading",
            )?;
            assert_eq!(order, ["sdef-scene-1"]);
            Ok(())
        })
        .expect("read promoted scenes");
        assert_eq!(
            crate::narrative_extraction::scene_scope_default_tests::markers(&db, "p1"),
            vec![
                ("sdef-scene-1".to_string(), "explicit".to_string()),
                ("sdef-scene-2".to_string(), "unknown".to_string()),
            ]
        );
    }
}
