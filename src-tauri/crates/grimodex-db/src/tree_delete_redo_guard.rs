use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::{RecordedTreeDelete, TreeNodeDeletePayload};

const CONTENT_ADDED: &str = "TREE_DELETE_REDO_CONTENT_ADDED: version conflict: ";

/// 削除のやり直しの後の取り消しは、元の削除が記録した項目だけを戻せる。
/// 取り消しの後で増えた項目と、利用者が書いた注釈は戻せないので、あれば断る。
/// 記録済みの項目の本文・列・付箋は、画面がやり直しの直前に控え直す。
pub(super) fn ensure_recoverable(
    conn: &Connection,
    payload: &TreeNodeDeletePayload,
    current: &[Value],
) -> anyhow::Result<()> {
    let record = conn
        .query_row(
            "SELECT before_json FROM undo_journal WHERE id = ?1 AND project_id = ?2",
            params![payload.undo_journal_id, payload.project_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .and_then(|record| serde_json::from_str::<RecordedTreeDelete>(&record).ok())
        .ok_or_else(|| anyhow::anyhow!("{CONTENT_ADDED}cannot read delete record"))?;
    let recorded = record
        .nodes
        .iter()
        .map(|node| node.id.as_str())
        .collect::<std::collections::HashSet<_>>();
    let current_ids = current
        .iter()
        .filter_map(|node| node.get("id").and_then(Value::as_str))
        .collect::<Vec<_>>();
    anyhow::ensure!(
        current_ids.iter().all(|id| recorded.contains(id)),
        "{CONTENT_ADDED}child node"
    );
    let annotated: bool = conn.query_row(
        "SELECT EXISTS (
             SELECT 1 FROM post_effect_annotations
              WHERE author_role = 'user'
                AND scene_id IN (SELECT value FROM json_each(?1)))",
        [json!(current_ids).to_string()],
        |row| row.get(0),
    )?;
    anyhow::ensure!(!annotated, "{CONTENT_ADDED}annotation reply");
    Ok(())
}
