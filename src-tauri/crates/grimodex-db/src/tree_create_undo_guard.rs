use anyhow::Context;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};

use super::ai_tree_plan_undo_guard::{same_value, ADDED_CONTENT_SQL};
use super::{select_tree_node, TreeNodeDeletePayload};

const CONTENT_ADDED: &str = "TREE_CREATE_UNDO_CONTENT_ADDED: version conflict: ";

pub(super) fn read_undoable_node(
    conn: &Connection,
    payload: &TreeNodeDeletePayload,
) -> anyhow::Result<Value> {
    let added: Option<String> = conn
        .query_row(
            ADDED_CONTENT_SQL,
            [json!([payload.node_id]).to_string()],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(reason) = added {
        anyhow::bail!("{CONTENT_ADDED}{reason}");
    }

    let after_json: Option<String> = conn
        .query_row(
            "SELECT after_json FROM undo_journal WHERE id = ?1 AND project_id = ?2",
            params![payload.undo_journal_id, payload.project_id],
            |row| row.get(0),
        )
        .with_context(|| format!("{CONTENT_ADDED}cannot read creation snapshot"))?;
    let after_json =
        after_json.ok_or_else(|| anyhow::anyhow!("{CONTENT_ADDED}creation snapshot is missing"))?;
    let original: Map<String, Value> = serde_json::from_str(&after_json)
        .with_context(|| format!("{CONTENT_ADDED}invalid creation snapshot"))?;
    let current = select_tree_node(conn, &payload.project_id, &payload.node_id)?;
    let fields = current
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("{CONTENT_ADDED}invalid current node"))?;
    for (field, value) in fields {
        if matches!(
            field.as_str(),
            "title"
                | "parentId"
                | "sortOrder"
                | "version"
                | "createdAt"
                | "updatedAt"
                | "charCount"
                | "unplacedBeatPreview"
                | "placedBeatPreview"
        ) {
            continue;
        }
        let created = original.get(field).ok_or_else(|| {
            anyhow::anyhow!("{CONTENT_ADDED}creation snapshot is missing '{field}'")
        })?;
        let unchanged = same_value(created, value)
            || match field.as_str() {
                "content" => empty_doc(created) && empty_doc(value),
                "unplacedBeatsDoc" => empty_unplaced_beats(created) && empty_unplaced_beats(value),
                _ => false,
            };
        anyhow::ensure!(unchanged, "{CONTENT_ADDED}node field '{field}' changed");
    }
    Ok(current)
}

fn empty_doc(value: &Value) -> bool {
    if same_value(&Value::Null, value) {
        return true;
    }
    let Ok(doc) = serde_json::from_str::<Value>(value.as_str().unwrap_or_default()) else {
        return false;
    };
    doc.as_object().is_some_and(Map::is_empty)
        || has_only_children(&doc, "doc", |node| {
            has_only_children(node, "paragraph", |_| false)
        })
}

fn has_only_children(node: &Value, kind: &str, valid_child: impl Fn(&Value) -> bool) -> bool {
    node.as_object().is_some_and(|fields| {
        fields.get("type").and_then(Value::as_str) == Some(kind)
            && fields
                .keys()
                .all(|key| matches!(key.as_str(), "type" | "attrs" | "content"))
            && fields.get("content").is_none_or(|children| {
                children
                    .as_array()
                    .is_some_and(|children| children.iter().all(valid_child))
            })
    })
}

fn empty_unplaced_beats(value: &Value) -> bool {
    if same_value(&Value::Null, value) {
        return true;
    }
    let Ok(beats) =
        serde_json::from_str::<Vec<Map<String, Value>>>(value.as_str().unwrap_or_default())
    else {
        return false;
    };
    // Erasing text in the editor leaves the beat shell, including its type and POV.
    beats.iter().all(|beat| {
        beat.len() == 5
            && beat
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| !id.is_empty())
            && beat.get("beatType").and_then(Value::as_str) == Some("free")
            && beat.get("pov").is_some_and(Value::is_null)
            && beat.get("collapsed").is_some_and(Value::is_boolean)
            && beat.get("content").is_some_and(|content| {
                content.is_null() || content.as_array().is_some_and(Vec::is_empty)
            })
    })
}
