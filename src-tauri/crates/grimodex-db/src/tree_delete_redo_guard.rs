use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::TreeNodeDeletePayload;

const CONTENT_CHANGED: &str = "TREE_DELETE_REDO_CONTENT_CHANGED: version conflict: ";

/// 削除のやり直しは、元の削除と同じ内容を消す時だけ通す。削除の記録に無い項目、
/// 記録と違う文、利用者が書いた注釈があれば断る。付箋と未保存の分は画面が見る。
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
        .and_then(|record| serde_json::from_str::<Value>(&record).ok())
        .ok_or_else(|| anyhow::anyhow!("{CONTENT_CHANGED}cannot read delete record"))?;
    let recorded = record["nodes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|node| Some((node["id"].as_str()?, node)))
        .collect::<HashMap<_, _>>();
    for node in current {
        let before = node["id"]
            .as_str()
            .and_then(|id| recorded.get(id))
            .ok_or_else(|| anyhow::anyhow!("{CONTENT_CHANGED}child node"))?;
        if let Some(field) = changed_text(before, node) {
            anyhow::bail!("{CONTENT_CHANGED}node text '{field}'");
        }
    }
    let current_ids = current
        .iter()
        .filter_map(|node| node["id"].as_str())
        .collect::<Vec<_>>();
    let annotated: bool = conn.query_row(
        "SELECT EXISTS (
             SELECT 1 FROM post_effect_annotations
              WHERE author_role = 'user'
                AND scene_id IN (SELECT value FROM json_each(?1)))",
        [json!(current_ids).to_string()],
        |row| row.get(0),
    )?;
    anyhow::ensure!(!annotated, "{CONTENT_CHANGED}annotation reply");
    Ok(())
}

fn changed_text(before: &Value, current: &Value) -> Option<&'static str> {
    let raw = |node: &Value, key: &str| node[key].as_str().unwrap_or_default().to_owned();
    if let Some(field) = ["synopsis", "intent"]
        .into_iter()
        .find(|key| raw(before, key) != raw(current, key))
    {
        return Some(field);
    }
    // フォルダは本文を持たない（取り消しも本文の列を戻さない）。
    let has_body = current["nodeType"] != "folder";
    ["content", "unplacedBeatsDoc"].into_iter().find(|key| {
        (has_body || *key != "content")
            && written_text(&raw(before, key)) != written_text(&raw(current, key))
    })
}

/// 利用者が書いた文字だけを block ごとに並べる。保存し直しで足る属性と空の段落は
/// 数えない。ProseMirror の JSON でない値は、そのまま比べる。
fn written_text(raw: &str) -> Vec<String> {
    let mut blocks = vec![String::new()];
    match serde_json::from_str::<Value>(raw) {
        Ok(doc) if doc.is_object() || doc.is_array() => collect_text(&doc, &mut blocks),
        _ => blocks[0].push_str(raw),
    }
    blocks.retain(|block| !block.is_empty());
    blocks
}

fn collect_text(node: &Value, blocks: &mut Vec<String>) {
    if let Some(items) = node.as_array() {
        for item in items {
            collect_text(item, blocks);
        }
        return;
    }
    if node["type"] == "hardBreak" {
        blocks.push(String::new());
    }
    let comments = node["marks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|mark| mark["type"] == "comment")
        .map(|mark| &mark["attrs"]["text"]);
    let attrs = &node["attrs"];
    for text in [
        &node["text"],
        &attrs["base"],
        &attrs["annotation"],
        &attrs["label"],
    ]
    .into_iter()
    .chain(comments)
    .filter_map(Value::as_str)
    {
        if let Some(block) = blocks.last_mut() {
            block.push_str(text);
        }
    }
    if let Some(content) = node["content"].as_array() {
        blocks.push(String::new());
        for child in content {
            collect_text(child, blocks);
        }
        blocks.push(String::new());
    }
}
