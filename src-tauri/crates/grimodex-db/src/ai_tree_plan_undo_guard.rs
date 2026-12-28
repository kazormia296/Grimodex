use std::collections::BTreeMap;

use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::Value;

use super::{snapshot_id, Database, TREE_NODE_ROW_SELECT};

pub(super) const CONTENT_ADDED: &str = "AI_TREE_PLAN_UNDO_CONTENT_ADDED: version conflict: ";

pub(super) fn select_created_nodes(
    conn: &Connection,
    project_id: &str,
    created_ids_json: &str,
) -> anyhow::Result<BTreeMap<String, Value>> {
    let rows = Database::execute_with_conn(
        conn,
        &format!(
            "{TREE_NODE_ROW_SELECT} WHERE project_id = ?1 AND id IN (SELECT value FROM json_each(?2))"
        ),
        &[Value::from(project_id), Value::from(created_ids_json)],
        "all",
    )?;
    rows.into_iter()
        .map(|row| {
            let id = row["id"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("AI tree plan node has no id"))?
                .to_owned();
            Ok((id, Value::Object(row)))
        })
        .collect()
}

#[derive(Deserialize)]
pub(super) struct AfterSnapshot {
    created: Vec<Value>,
    pub updated: Vec<Value>,
    #[serde(default, rename = "writtenSortOrder")]
    pub written_sort_order: BTreeMap<String, String>,
}

pub(super) const PLACEMENT_CONFLICT: &str = "AI_TREE_PLAN_PLACEMENT_CONFLICT:";

// snapshot は plan の位置を持つので、別の鍵で書いた行は実際に書いた鍵と照合する。
fn ensure_placement(
    id: &str,
    current: &Value,
    expected: &Value,
    written_order: Option<&String>,
) -> anyhow::Result<()> {
    let same_order = match written_order {
        Some(order) => current.get("sortOrder").and_then(Value::as_str) == Some(order.as_str()),
        None => current.get("sortOrder") == expected.get("sortOrder"),
    };
    anyhow::ensure!(
        current.get("parentId") == expected.get("parentId") && same_order,
        "{PLACEMENT_CONFLICT} node '{id}' changed placement"
    );
    Ok(())
}

pub(super) fn ensure_updated_placements(
    before: &BTreeMap<String, Value>,
    expected: &[Value],
    written_sort_order: &BTreeMap<String, String>,
) -> anyhow::Result<()> {
    for snapshot in expected {
        let id = snapshot_id(snapshot, "AI tree plan placement")?;
        let current = before
            .get(id)
            .ok_or_else(|| anyhow::anyhow!("{PLACEMENT_CONFLICT} node '{id}' is missing"))?;
        ensure_placement(id, current, snapshot, written_sort_order.get(id))?;
    }
    Ok(())
}

pub(super) fn ensure_no_added_content(
    conn: &Connection,
    original: &AfterSnapshot,
    created_ids: &[String],
    created_ids_json: &str,
    expected_versions: &BTreeMap<&str, i64>,
    before: &BTreeMap<String, Value>,
) -> anyhow::Result<()> {
    if created_ids.is_empty() {
        return Ok(());
    }
    let original_by_id: BTreeMap<_, _> = original
        .created
        .iter()
        .filter_map(|snapshot| Some((snapshot.get("id")?.as_str()?, snapshot)))
        .collect();

    // 配置の違いは履歴に残せるよう、内容の照合より先に全件確かめる。
    let written_orders = &original.written_sort_order;
    for id in created_ids {
        if let (Some(current), Some(original)) = (before.get(id), original_by_id.get(id.as_str())) {
            ensure_placement(id, current, original, written_orders.get(id))?;
        }
    }

    // Restoring existing nodes changes which children would be deleted, but leaves created rows intact.
    for id in created_ids {
        let Some(current) = before.get(id) else {
            anyhow::bail!("{CONTENT_ADDED}created node '{id}' is missing");
        };
        anyhow::ensure!(
            current.get("version").and_then(Value::as_i64)
                == expected_versions.get(id.as_str()).copied(),
            "{CONTENT_ADDED}created node '{id}' changed version"
        );
        let written_order = original.written_sort_order.get(id);
        let Some(original) = original_by_id.get(id.as_str()) else {
            anyhow::bail!("{CONTENT_ADDED}created node '{id}' has no journal snapshot");
        };
        let fields = current
            .as_object()
            .ok_or_else(|| anyhow::anyhow!("{CONTENT_ADDED}invalid created node '{id}'"))?;
        anyhow::ensure!(
            fields.iter().all(|(field, value)| {
                if field == "sortOrder" {
                    if let Some(order) = written_order {
                        return value.as_str() == Some(order.as_str());
                    }
                }
                // Redo recreates the timestamps. A POV set on the scene counts as added: the
                // X1 /3 exception covers deleting the character, not deleting the scene.
                matches!(field.as_str(), "createdAt" | "updatedAt")
                    || original
                        .get(field)
                        .is_some_and(|created| same_value(created, value))
            }),
            "{CONTENT_ADDED}created node '{id}' differs from the creation snapshot"
        );
    }

    let added: Option<String> = conn
        .query_row(ADDED_CONTENT_SQL, [created_ids_json], |row| row.get(0))
        .optional()?;
    anyhow::ensure!(
        added.is_none(),
        "{CONTENT_ADDED}{}",
        added.unwrap_or_default()
    );
    Ok(())
}

/// A field cleared in the UI is saved as an empty string; nothing is lost with it.
pub(super) fn same_value(created: &Value, current: &Value) -> bool {
    let blank = |value: &Value| value.is_null() || value.as_str() == Some("");
    created == current || (blank(created) && blank(current))
}

// Inspect links that would be lost or cleared, including links on archived nodes.
pub(super) const ADDED_CONTENT_SQL: &str = "
    WITH created(id) AS (SELECT value FROM json_each(?1))
    SELECT 'child node' FROM tree_nodes WHERE parent_id IN created AND id NOT IN created
    UNION ALL SELECT 'label' FROM tree_node_labels WHERE node_id IN created
    UNION ALL SELECT 'snippet' FROM snippets WHERE scene_id IN created
    UNION ALL SELECT 'scene chat' FROM chat_sessions AS session
        WHERE session.node_id IN created
          AND (session.title_manual = 1 OR EXISTS (
              SELECT 1 FROM chat_messages
               WHERE session_id = session.id AND role = 'user'
          ))
    UNION ALL SELECT 'phase anchor' FROM codex_entry_phases WHERE anchor_node_id IN created
    UNION ALL SELECT 'sticky' FROM editor_stickies WHERE tree_node_id IN created
    UNION ALL SELECT 'map placement' FROM map_node_positions WHERE tree_node_id IN created
    UNION ALL SELECT 'lint ignore' FROM lint_ignored_diagnostics WHERE scene_id IN created
    UNION ALL SELECT 'foreshadow payoff' FROM foreshadows WHERE payoff_scene_id IN created
    UNION ALL SELECT 'foreshadow setup' FROM foreshadow_setups WHERE scene_id IN created
    UNION ALL SELECT 'foreshadow payoff' FROM foreshadow_payoffs WHERE scene_id IN created
    UNION ALL SELECT 'codex pin' FROM scene_codex_pins WHERE scene_id IN created
    UNION ALL SELECT 'annotation reply' FROM post_effect_annotations
        WHERE scene_id IN created AND author_role = 'user'
    UNION ALL SELECT 'trash item' FROM trash_items WHERE origin_scene_id IN created
    UNION ALL SELECT 'plot endpoint' FROM plot_threads
        WHERE start_node_id IN created OR end_node_id IN created
    UNION ALL SELECT 'plot scene link' FROM plot_thread_scene_links WHERE node_id IN created
    UNION ALL SELECT 'plot branch' FROM plot_thread_branches WHERE at_node_id IN created
    UNION ALL SELECT 'reveal scene link' FROM events WHERE reveal_scene_id IN created
    UNION ALL SELECT 'author reveal scene link' FROM events WHERE author_reveal_scene_id IN created
    UNION ALL SELECT 'chronicle scene link' FROM scene_events WHERE scene_id IN created
    UNION ALL SELECT 'manual revision' FROM content_versions
        WHERE entity_id IN created AND entity_type IN ('scene', 'note') AND snapshot_type = 'manual'
    LIMIT 1";
