use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use crate::{
    domain_writes::tree_feed_event, narrative_extraction::change_feed::NarrativeChangeEventInput,
};

pub(super) fn is_note(conn: &Connection, project_id: &str, node_id: &str) -> anyhow::Result<bool> {
    let node_type: Option<String> = conn
        .query_row(
            "SELECT node_type FROM tree_nodes WHERE id = ?1 AND project_id = ?2",
            params![node_id, project_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(node_type.as_deref() == Some("note"))
}

pub(super) fn body_feed_event(
    node_id: &str,
    before: &Value,
    after: &Value,
    mut changed_paths: Vec<String>,
) -> anyhow::Result<NarrativeChangeEventInput> {
    changed_paths
        .retain(|path| !matches!(path.as_str(), "/foreshadowSetups" | "/foreshadowPayoffs"));
    tree_feed_event(
        node_id,
        Some(before),
        Some(after),
        "content",
        "update",
        changed_paths,
        None,
    )
}
