//! 専用の控えを作らない紐づけの件数と、伏線の削除履歴。

use std::collections::BTreeMap;

use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;

use serde::Deserialize;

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

// 子は行ごとに書き手で読み、壊れた一行のために他の行を失わないようにする。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeletedForeshadow {
    id: String,
    project_id: String,
    pub mechanism: Option<String>,
    pub setups: Vec<Value>,
    pub payoffs: Vec<Value>,
    pub support_edges: Vec<Value>,
    pub codex_entry_ids: Vec<Value>,
}

pub(crate) fn deleted_foreshadow(
    conn: &Connection,
    project: &str,
    original: &str,
) -> anyhow::Result<Option<DeletedForeshadow>> {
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
    Ok(raw
        .and_then(|raw| serde_json::from_str::<DeletedForeshadow>(&raw).ok())
        .filter(|before| before.id == original && before.project_id == project))
}
