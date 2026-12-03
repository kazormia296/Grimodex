//! list_tree tool.

use std::collections::HashMap;

use rmcp::model::CallToolResult;
use rmcp::ErrorData;
use rusqlite::Connection;
use schemars;
use serde::{Deserialize, Serialize};

use crate::db::{self, TreeFilter, TreeNode};
use crate::server::{internal_err, GrimodexServer};

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct ListTreeParams {
    /// Filter by node type: "scene" or "folder". Omit for all.
    pub node_type: Option<String>,
    /// Filter by status: "outline", "draft", "complete", "revision", "final". Omit for all.
    pub status: Option<String>,
}

/// Tree node with children for hierarchical output.
#[derive(Debug, Serialize)]
struct TreeNodeNested {
    id: String,
    node_type: String,
    title: String,
    synopsis: Option<String>,
    status: Option<String>,
    sort_order: String,
    children: Vec<TreeNodeNested>,
}

pub async fn list_tree(
    server: &GrimodexServer,
    params: ListTreeParams,
) -> Result<CallToolResult, ErrorData> {
    let conn = server.conn.lock().map_err(internal_err)?;
    let filter = TreeFilter {
        node_type: params.node_type,
        status: params.status,
    };
    let nested = nested_tree(&conn, &server.project_id(), &filter).map_err(internal_err)?;
    let json = serde_json::to_string_pretty(&nested).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

pub async fn get_chapter_summaries(server: &GrimodexServer) -> Result<CallToolResult, ErrorData> {
    let conn = server.conn.lock().map_err(internal_err)?;
    let summaries = db::get_chapter_summaries(&conn, &server.project_id()).map_err(internal_err)?;
    let json = serde_json::to_string_pretty(&summaries).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

/// Build the hierarchy. With a type/status filter, a matching node hangs under its
/// nearest matching ancestor, or at the root.
fn nested_tree(
    conn: &Connection,
    project_id: &str,
    filter: &TreeFilter,
) -> anyhow::Result<Vec<TreeNodeNested>> {
    // archived の行は出さず、その下の live の行は archived の行の位置へ繰り上げる
    // （`db::collapse_archived_nodes`。Q-E1）。archived が無い project では結果は変わらない。
    // 絞り込みは木を組んだ後で行う。SQL で絞ると、合う行が合わない folder ごと root から
    // 辿れなくなり、落ちていた。
    let rows = db::list_tree_nodes_with_archived(conn, project_id, &TreeFilter::default())?;
    let nodes = keep_matching_nodes(db::collapse_archived_nodes(rows), filter);
    Ok(build_tree(&nodes, None))
}

/// 条件に合う行だけを残し、親を最も近い「条件に合う祖先」に付け替える（無ければ root）。
/// `nodes` は先行順（`collapse_archived_nodes` の返す順）で、返る順も読む順のまま。
fn keep_matching_nodes(nodes: Vec<TreeNode>, filter: &TreeFilter) -> Vec<TreeNode> {
    if filter.node_type.is_none() && filter.status.is_none() {
        return nodes;
    }
    // 行の id → その行を含めた最も近い「条件に合う祖先」。
    let mut nearest: HashMap<String, Option<String>> = HashMap::new();
    let mut kept = Vec::new();
    for mut node in nodes {
        let inherited = node
            .parent_id
            .as_ref()
            .and_then(|parent| nearest.get(parent).cloned())
            .flatten();
        let matches = filter
            .node_type
            .as_deref()
            .is_none_or(|node_type| node.node_type == node_type)
            && filter
                .status
                .as_deref()
                .is_none_or(|status| node.status.as_deref() == Some(status));
        if matches {
            nearest.insert(node.id.clone(), Some(node.id.clone()));
            node.parent_id = inherited;
            kept.push(node);
        } else {
            nearest.insert(node.id.clone(), inherited);
        }
    }
    kept
}

fn build_tree(nodes: &[TreeNode], parent_id: Option<&str>) -> Vec<TreeNodeNested> {
    nodes
        .iter()
        .filter(|n| n.parent_id.as_deref() == parent_id)
        .map(|n| TreeNodeNested {
            id: n.id.clone(),
            node_type: n.node_type.clone(),
            title: n.title.clone(),
            synopsis: n.synopsis.clone(),
            status: n.status.clone(),
            sort_order: n.sort_order.clone(),
            children: build_tree(nodes, Some(&n.id)),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::tests::archived_reads::seed_archive_tree;
    use crate::db::tests::make_simple_db;

    /// `list_tree` の入れ子を (id, 子の id の列) の平らな写しにする。
    fn shape(nodes: &[TreeNodeNested], out: &mut Vec<(String, Vec<String>)>) {
        for n in nodes {
            out.push((
                n.id.clone(),
                n.children.iter().map(|c| c.id.clone()).collect(),
            ));
            shape(&n.children, out);
        }
    }

    fn tree_shape(conn: &Connection) -> Vec<(String, Vec<String>)> {
        let nested = nested_tree(conn, "p1", &TreeFilter::default()).unwrap();
        let mut out = Vec::new();
        shape(&nested, &mut out);
        out
    }

    fn row(id: &str, children: &[&str]) -> (String, Vec<String>) {
        (
            id.to_string(),
            children.iter().map(|c| c.to_string()).collect(),
        )
    }

    #[test]
    fn list_tree_drops_archived_rows_and_promotes_live_children_in_place() {
        let conn = make_simple_db();
        seed_archive_tree(&conn);
        // s4 は archived の folder の下の live の場面。a-fold の位置（f-live と s5 の間）に出る。
        assert_eq!(
            tree_shape(&conn),
            vec![
                row("f-live", &["s1", "s3"]),
                row("s1", &[]),
                row("s3", &[]),
                row("s4", &[]),
                row("s5", &[]),
            ]
        );
        let nested = nested_tree(&conn, "p1", &TreeFilter::default()).unwrap();
        let roots: Vec<&str> = nested.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(roots, ["f-live", "s4", "s5"]);
    }

    fn filtered_shape(
        conn: &Connection,
        node_type: Option<&str>,
        status: Option<&str>,
    ) -> Vec<(String, Vec<String>)> {
        let filter = TreeFilter {
            node_type: node_type.map(str::to_string),
            status: status.map(str::to_string),
        };
        let mut out = Vec::new();
        shape(&nested_tree(conn, "p1", &filter).unwrap(), &mut out);
        out
    }

    #[test]
    fn list_tree_filters_keep_matches_inside_folders() {
        let conn = make_simple_db();
        seed_archive_tree(&conn);
        conn.execute_batch(
            "UPDATE tree_nodes SET status = 'outline' WHERE project_id = 'p1';
             UPDATE tree_nodes SET status = 'draft' WHERE id IN ('s1', 's4');",
        )
        .unwrap();
        // folder の中の場面も、読む順で返る（archived の場面は出ない）。
        assert_eq!(
            filtered_shape(&conn, Some("scene"), None),
            vec![row("s1", &[]), row("s3", &[]), row("s4", &[]), row("s5", &[])]
        );
        assert_eq!(
            filtered_shape(&conn, None, Some("draft")),
            vec![row("s1", &[]), row("s4", &[])]
        );
        assert_eq!(
            filtered_shape(&conn, Some("folder"), None),
            vec![row("f-live", &[])]
        );
        // 合う folder の下の合う場面は、その folder の下に残る。
        conn.execute("UPDATE tree_nodes SET status = 'draft' WHERE id = 'f-live'", [])
            .unwrap();
        assert_eq!(
            filtered_shape(&conn, None, Some("draft")),
            vec![row("f-live", &["s1"]), row("s1", &[]), row("s4", &[])]
        );
        assert!(filtered_shape(&conn, Some("scene"), Some("final")).is_empty());
    }

    #[test]
    fn list_tree_is_unchanged_when_nothing_is_archived() {
        let conn = make_simple_db();
        seed_archive_tree(&conn);
        conn.execute("UPDATE tree_nodes SET archived_at = NULL", [])
            .unwrap();
        assert_eq!(
            tree_shape(&conn),
            vec![
                row("f-live", &["s1", "a-s2", "s3"]),
                row("s1", &[]),
                row("a-s2", &[]),
                row("s3", &[]),
                row("a-fold", &["s4"]),
                row("s4", &[]),
                row("s5", &[]),
            ]
        );
    }
}
