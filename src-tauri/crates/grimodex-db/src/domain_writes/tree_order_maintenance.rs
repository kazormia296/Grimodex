use super::*;
use rusqlite::Connection;

const DUPLICATES: &str = "SELECT project_id, parent_id, sort_order FROM tree_nodes
    GROUP BY project_id, parent_id, sort_order HAVING COUNT(*) > 1";

type Groups = BTreeMap<String, BTreeMap<Option<String>, HashSet<String>>>;

fn live_groups(conn: &Connection) -> anyhow::Result<Groups> {
    let mut candidates = conn.prepare(DUPLICATES)?;
    let mut rows = candidates.query([])?;
    let mut check = conn.prepare(
        "SELECT COUNT(*) FROM tree_nodes WHERE project_id = ?1 AND parent_id IS ?2
         AND sort_order = ?3 AND archived_at IS NULL",
    )?;
    let mut groups = Groups::new();
    while let Some(row) = rows.next()? {
        let project: String = row.get(0)?;
        let parent: Option<String> = row.get(1)?;
        let key: String = row.get(2)?;
        let count: i64 = check.query_row(params![project, parent, key], |row| row.get(0))?;
        if count > 1 {
            groups
                .entry(project)
                .or_default()
                .entry(parent)
                .or_default()
                .insert(key);
        }
    }
    Ok(groups)
}

struct Position {
    id: String,
    parent: Option<String>,
    key: String,
    version: i64,
    updated_at: String,
}

fn screen_order(conn: &Connection, project: &str) -> anyhow::Result<Vec<Position>> {
    let mut statement = conn.prepare_cached(include_str!("list_nodes.sql"))?;
    let mut nodes = statement
        .query_map([project], |row| {
            Ok(Position {
                id: row.get("id")?,
                parent: row.get("parent_id")?,
                key: row.get("sort_order")?,
                version: row.get("version")?,
                updated_at: row.get("updated_at")?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    // 同じ親・鍵の中は listNodes の全件読みの順を保つ。
    nodes.sort_by(|a, b| {
        a.parent
            .cmp(&b.parent)
            .then_with(|| compare_tree_orders(&a.key, &b.key))
    });
    Ok(nodes)
}

fn keys_in_gap(count: usize, lower: Option<&str>, upper: Option<&str>) -> Option<Vec<String>> {
    let mut keys = Vec::with_capacity(count);
    for _ in 0..count {
        let last = keys.last().map(String::as_str).or(lower);
        keys.push(tree_order_in_gap(last, upper)?);
    }
    Some(keys)
}

fn plan_siblings<'a>(
    siblings: &'a [Position],
    targets: &HashSet<String>,
    skipped: &mut usize,
) -> Vec<(&'a Position, String)> {
    let mut used: HashSet<_> = siblings.iter().map(|node| node.key.clone()).collect();
    let mut changes = Vec::new();
    for group in siblings.chunk_by(|a, b| a.key == b.key) {
        let key = &group[0].key;
        if group.len() < 2 || !targets.contains(key) {
            continue;
        }
        let count = group.len() - 1;
        // 組全体を配置できた側の鍵だけを次の組に引き継ぐ。
        let (rows, keys) =
            if let Some(keys) = keys_in_gap(count, Some(key), next_tree_order(key, &used)) {
                (&group[1..], keys)
            } else {
                let previous = used
                    .iter()
                    .map(String::as_str)
                    .filter(|candidate| compare_tree_orders(candidate, key).is_lt())
                    .max_by(|a, b| compare_tree_orders(a, b));
                let Some(keys) = keys_in_gap(count, previous, Some(key)) else {
                    *skipped += 1;
                    continue;
                };
                (&group[..count], keys)
            };
        used.extend(keys.iter().cloned());
        changes.extend(rows.iter().zip(keys));
    }
    changes
}

fn write_position(
    tx: &Connection,
    session: &str,
    project: &str,
    node: &Position,
    key: &str,
) -> anyhow::Result<()> {
    let payload = TreeNodePatchPayload {
        project_id: project.to_owned(),
        request_id: uuid::Uuid::new_v4().to_string(),
        session_id: session.to_owned(),
        event_uid: uuid::Uuid::new_v4().to_string(),
        node_id: node.id.clone(),
        patch: [("sortOrder".into(), json!(key))].into_iter().collect(),
        base_version: Some(node.version),
        bump_version: true,
        updated_at: node.updated_at.clone(),
        change_event: None,
        timelapse_doc_step_coverage: None,
        origin: NarrativeChangeOrigin::Migration,
        original_transaction_id: None,
        undo_journal_id: None,
        source_domain: None,
        op_type: None,
        canonical_payload: Some(json!({
            "fields": ["sortOrder"],
            "before": {"sortOrder": node.key},
            "after": {"sortOrder": key},
        })),
    };
    let hash = prepare_tree_node_patch(&payload, None)?;
    let written = tree_node_patch_in_tx(
        tx,
        &payload,
        &hash,
        None,
        None,
        TreePatchMode::OrderMaintenance,
    )?;
    anyhow::ensure!(
        written["sortOrder"] == key,
        "unexpected tree order assignment"
    );
    Ok(())
}

fn repair_in_tx(tx: &Connection, groups: Groups) -> anyhow::Result<usize> {
    let session = uuid::Uuid::new_v4().to_string();
    let mut skipped = 0;
    let mut originals = Vec::new();
    for (project, parents) in groups {
        let nodes = screen_order(tx, &project)?;
        for siblings in nodes.chunk_by(|a, b| a.parent == b.parent) {
            let Some(targets) = parents.get(&siblings[0].parent) else {
                continue;
            };
            for (node, key) in plan_siblings(siblings, targets, &mut skipped) {
                write_position(tx, &session, &project, node, &key)?;
            }
        }
        originals.push((project, nodes));
    }
    for (project, before) in originals {
        let after = screen_order(tx, &project)?;
        anyhow::ensure!(
            before
                .iter()
                .map(|n| (&n.parent, &n.id))
                .eq(after.iter().map(|n| (&n.parent, &n.id))),
            "tree sibling order changed during maintenance"
        );
    }
    Ok(skipped)
}

pub(crate) fn repair(db: &Database, path: &std::path::Path) -> anyhow::Result<()> {
    let groups = db.with_conn(live_groups)?;
    if groups.is_empty() {
        return Ok(());
    }
    let maintenance = Database::new_for_workspace_maintenance(path)?;
    let skipped = maintenance
        .with_conn_mut(|conn| with_immediate_transaction(conn, |tx| repair_in_tx(tx, groups)))?;
    if skipped > 0 {
        tracing::warn!(skipped, "tree order groups without an available interval");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_only_live_sibling_groups() -> anyhow::Result<()> {
        let db = crate::test_support::current_schema_memory()?;
        db.with_conn(|conn| {
            conn.execute_batch("INSERT INTO projects (id, title) VALUES ('p1','One'), ('p2','Two');
                INSERT INTO tree_nodes (id, project_id, parent_id, node_type, sort_order, archived_at)
                VALUES ('root', 'p1', NULL, 'folder', 'a1', NULL),
                       ('child', 'p1', 'root', 'note', 'a1', NULL),
                       ('old', 'p1', NULL, 'note', 'a1', '2025-07-30'),
                       ('other', 'p2', NULL, 'note', 'a1', NULL)")?;
            assert!(live_groups(conn)?.is_empty());
            conn.execute("INSERT INTO tree_nodes (id, project_id, node_type, sort_order) VALUES ('next', 'p1', 'note', 'a1')", [])?;
            assert_eq!(live_groups(conn)?, BTreeMap::from([("p1".into(), BTreeMap::from([(None, HashSet::from(["a1".into()]))]))]));
            Ok(())
        })
    }

    #[test]
    fn scans_the_covering_parent_index() -> anyhow::Result<()> {
        let db = crate::test_support::current_schema_memory()?;
        db.with_conn(|conn| {
            let plan = conn
                .prepare(&format!("EXPLAIN QUERY PLAN {DUPLICATES}"))?
                .query_map([], |row| row.get::<_, String>(3))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(
                plan,
                ["SCAN tree_nodes USING COVERING INDEX idx_tree_parent"]
            );
            Ok(())
        })
    }
}
