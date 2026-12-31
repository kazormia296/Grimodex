//! 控えない紐づけは、復元の時に種類と件数だけを知らせる。

use std::collections::BTreeMap;

use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;

use super::SkippedLink;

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
        "chatSession",
        "SELECT COUNT(*) FROM chat_sessions WHERE node_id=?1",
    ),
];

/// 削除の前に数える。
pub(super) fn count(
    conn: &Connection,
    kind: &str,
    original: &str,
) -> rusqlite::Result<BTreeMap<String, usize>> {
    let mut counts = BTreeMap::new();
    // 場面の版は行ごと控える。項目とスニペットの版は従来どおり件数のみ。
    if kind != "scene" {
        let entity = if kind == "snippet" { "snippet" } else { "codex_entry" };
        let count: i64 = conn.query_row(
            &format!("SELECT count(*) FROM content_versions WHERE entity_type=?2 AND {}", super::DELETED_VERSIONS),
            [original, entity], |row| row.get(0),
        )?;
        if count > 0 {
            counts.insert("versions".into(), count as usize);
        }
        return Ok(counts);
    }
    for (name, sql) in SCENE {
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
                version_counts: None,
            });
        }
    }
    Ok(Some(skipped))
}
