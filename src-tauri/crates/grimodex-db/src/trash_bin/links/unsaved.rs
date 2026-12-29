//! 控えない紐づけは、復元の時に種類と件数だけを知らせる。

use std::collections::BTreeMap;

use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;

use super::SkippedLink;

/// 削除の時に本体と一緒に消える版。作品スナップショットが参照する版は残る。
macro_rules! versions {
    ($types:literal) => {
        concat!(
            "SELECT COUNT(*) FROM content_versions
              WHERE entity_type IN (",
            $types,
            ") AND entity_id=?1
                AND id NOT IN (SELECT version_id FROM project_snapshot_entries)
                AND id NOT IN (SELECT body_version_id FROM project_snapshot_tree_nodes WHERE body_version_id IS NOT NULL)
                AND id NOT IN (SELECT body_version_id FROM project_snapshot_codex_entries WHERE body_version_id IS NOT NULL)
                AND id NOT IN (SELECT body_version_id FROM project_snapshot_snippets WHERE body_version_id IS NOT NULL)"
        )
    };
}

/// 両端のどちらかが消える位置にある線。
macro_rules! map_edges {
    ($column:literal) => {
        concat!(
            "SELECT COUNT(*) FROM map_edges
              WHERE from_position_id IN (SELECT id FROM map_node_positions WHERE ",
            $column,
            "=?1)
                 OR to_position_id IN (SELECT id FROM map_node_positions WHERE ",
            $column,
            "=?1)"
        )
    };
}

const SCENE: &[(&str, &str)] = &[
    (
        "label",
        "SELECT COUNT(*) FROM tree_node_labels WHERE node_id=?1",
    ),
    (
        "scenePin",
        "SELECT COUNT(*) FROM scene_codex_pins WHERE scene_id=?1",
    ),
    (
        "setups",
        "SELECT COUNT(*) FROM foreshadow_setups WHERE scene_id=?1",
    ),
    (
        "payoffScene",
        "SELECT COUNT(*) FROM foreshadows WHERE payoff_scene_id=?1",
    ),
    (
        "payoffs",
        "SELECT COUNT(*) FROM foreshadow_payoffs WHERE scene_id=?1",
    ),
    (
        "plot",
        "SELECT (SELECT COUNT(*) FROM plot_thread_scene_links WHERE node_id=?1)
              + (SELECT COUNT(*) FROM plot_thread_branches WHERE at_node_id=?1)
              + (SELECT COUNT(*) FROM plot_threads WHERE start_node_id=?1)
              + (SELECT COUNT(*) FROM plot_threads WHERE end_node_id=?1)",
    ),
    (
        "sceneEvent",
        "SELECT COUNT(*) FROM scene_events WHERE scene_id=?1",
    ),
    (
        "phaseAnchor",
        "SELECT COUNT(*) FROM codex_entry_phases WHERE anchor_node_id=?1",
    ),
    (
        "snippetScene",
        "SELECT COUNT(*) FROM snippets WHERE scene_id=?1",
    ),
    (
        "chatSession",
        "SELECT COUNT(*) FROM chat_sessions WHERE node_id=?1",
    ),
    (
        "mapPosition",
        "SELECT COUNT(*) FROM map_node_positions WHERE tree_node_id=?1",
    ),
    ("mapEdge", map_edges!("tree_node_id")),
    ("versions", versions!("'scene','note'")),
];

const CODEX: &[(&str, &str)] = &[
    (
        "povCharacter",
        "SELECT COUNT(*) FROM tree_nodes WHERE pov_character_id=?1",
    ),
    (
        "location",
        "SELECT COUNT(*) FROM tree_nodes WHERE location_id=?1",
    ),
    (
        "eventPrimary",
        "SELECT COUNT(*) FROM events WHERE primary_codex_id=?1",
    ),
    (
        "eventLocation",
        "SELECT COUNT(*) FROM events WHERE location_codex_id=?1",
    ),
    (
        "childEntry",
        "SELECT COUNT(*) FROM codex_entries WHERE parent_id=?1",
    ),
    (
        "mapPosition",
        "SELECT COUNT(*) FROM map_node_positions WHERE codex_entry_id=?1",
    ),
    ("mapEdge", map_edges!("codex_entry_id")),
    ("versions", versions!("'codex_entry'")),
];

const SNIPPET: &[(&str, &str)] = &[
    (
        "mapPosition",
        "SELECT COUNT(*) FROM map_node_positions WHERE snippet_id=?1",
    ),
    ("mapEdge", map_edges!("snippet_id")),
    ("versions", versions!("'snippet'")),
];

/// 削除の前に数える。
pub(super) fn count(
    conn: &Connection,
    kind: &str,
    original: &str,
) -> rusqlite::Result<BTreeMap<String, usize>> {
    let queries = match kind {
        "scene" => SCENE,
        "codex-entry" => CODEX,
        "snippet" => SNIPPET,
        _ => &[],
    };
    let mut counts = BTreeMap::new();
    for (name, sql) in queries {
        let count: i64 = conn.query_row(sql, [original], |row| row.get(0))?;
        if count > 0 {
            counts.insert((*name).to_owned(), count.unsigned_abs() as usize);
        }
    }
    Ok(counts)
}

/// 削除の履歴が持つ伏線の持ち物の件数。履歴を読めない時は None。
pub(crate) fn foreshadow_unsaved(
    conn: &Connection,
    project: &str,
    original: &str,
) -> anyhow::Result<Option<Vec<SkippedLink>>> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT before_json FROM undo_journal
              WHERE project_id=?1 AND entity_kind='foreshadow' AND entity_id=?2
                AND op_kind='delete'
              ORDER BY rowid DESC LIMIT 1",
            [project, original],
            |row| Ok(row.get_ref(0)?.as_str().ok().map(str::to_owned)),
        )
        .optional()?
        .flatten();
    let Some(before) = raw.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()) else {
        return Ok(None);
    };
    let mut skipped = Vec::new();
    for (field, kind) in [
        ("setups", "setups"),
        ("payoffs", "payoffs"),
        ("supportEdges", "payoffSupport"),
        ("codexEntryIds", "codexLink"),
    ] {
        let Some(rows) = before[field].as_array() else {
            return Ok(None);
        };
        if !rows.is_empty() {
            skipped.push(SkippedLink {
                kind: kind.into(),
                reason: "notSaved".into(),
                count: rows.len(),
            });
        }
    }
    Ok(Some(skipped))
}
