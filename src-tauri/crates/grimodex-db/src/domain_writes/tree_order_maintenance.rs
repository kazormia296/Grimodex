use super::*;
use rusqlite::Connection;
use std::time::{Duration, Instant};

const OPEN_BUDGET: Duration = Duration::from_millis(500);
// 事前の見積り用。実際の期限は検出開始から全作品で共有する。
const NODE_US: u128 = 1_000;
const DESCENDANT_US: u128 = 400;

const OCCUPIED: &str = "SELECT 1 FROM tree_nodes WHERE project_id = ?1 AND parent_id IS ?2
    AND sort_order = ?3 AND archived_at IS NULL";

pub(super) fn ensure_available(
    tx: &Connection,
    project: &str,
    parent: Option<&str>,
    key: &str,
) -> anyhow::Result<()> {
    // 同じ書込みトランザクションで兄弟全体を配置済みなので、割当先だけを再確認する。
    anyhow::ensure!(
        !tx.prepare_cached(OCCUPIED)?
            .exists(params![project, parent, key])?,
        "tree order assignment already occupied"
    );
    Ok(())
}

const DUPLICATES: &str = "SELECT project_id, parent_id, sort_order FROM tree_nodes
    GROUP BY project_id, parent_id, sort_order HAVING COUNT(*) > 1";

#[derive(Default)]
struct ParentGroup {
    targets: HashSet<String>,
    updates: usize,
    has_folder: bool,
}

type Groups = BTreeMap<(String, Option<String>), ParentGroup>;

fn live_groups(conn: &Connection) -> anyhow::Result<Groups> {
    let mut candidates = conn.prepare(DUPLICATES)?;
    let mut rows = candidates.query([])?;
    let mut check = conn.prepare(
        "SELECT COUNT(*), COUNT(*) FILTER (WHERE node_type = 'folder') FROM tree_nodes
         WHERE project_id = ?1 AND parent_id IS ?2 AND sort_order = ?3 AND archived_at IS NULL",
    )?;
    let mut groups = Groups::new();
    while let Some(row) = rows.next()? {
        let project: String = row.get(0)?;
        let parent: Option<String> = row.get(1)?;
        let key: String = row.get(2)?;
        let (count, folders): (i64, i64) = check
            .query_row(params![project, parent, key], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })?;
        if count > 1 {
            let group = groups.entry((project, parent)).or_default();
            group.updates += usize::try_from(count - 1)?;
            group.has_folder |= folders > 0;
            group.targets.insert(key);
        }
    }
    Ok(groups)
}

struct Position {
    id: String,
    folder: bool,
    key: String,
    version: i64,
    updated_at: String,
}

struct ScreenOrder {
    siblings: Vec<Position>,
    others: Vec<(String, Option<String>, String)>,
}

fn screen_order(
    conn: &Connection,
    project: &str,
    parent: Option<&str>,
    budget: &Budget,
) -> anyhow::Result<ScreenOrder> {
    let mut statement = conn.prepare_cached(include_str!("list_nodes.sql"))?;
    let mut rows = statement.query([project])?;
    let mut siblings = BTreeMap::new();
    let mut others = Vec::new();
    while let Some(row) = rows.next()? {
        budget.check()?;
        let owner: Option<String> = row.get("parent_id")?;
        let id: String = row.get("id")?;
        let key: String = row.get("sort_order")?;
        if owner.as_deref() != parent {
            others.push((id, owner, key));
            continue;
        }
        // 対象の親だけを UTF-16 順に並べ、同じ鍵なら listNodes の読取り順を保つ。
        let rank = (key.encode_utf16().collect::<Vec<_>>(), siblings.len());
        siblings.insert(
            rank,
            Position {
                id,
                key,
                folder: row.get::<_, String>("node_type")? == "folder",
                version: row.get("version")?,
                updated_at: row.get("updated_at")?,
            },
        );
    }
    Ok(ScreenOrder {
        siblings: siblings.into_values().collect(),
        others,
    })
}

fn keys_in_gap(
    count: usize,
    lower: Option<&str>,
    upper: Option<&str>,
    budget: &Budget,
) -> Option<Vec<String>> {
    let mut keys = Vec::with_capacity(count);
    for _ in 0..count {
        if budget.expired() {
            return None;
        }
        let last = keys.last().map(String::as_str).or(lower);
        keys.push(tree_order_in_gap(last, upper)?);
    }
    Some(keys)
}

fn plan_siblings<'a>(
    siblings: &'a [Position],
    targets: &HashSet<String>,
    skipped: &mut usize,
    budget: &Budget,
) -> anyhow::Result<Vec<(&'a Position, String)>> {
    let mut groups = siblings.chunk_by(|a, b| a.key == b.key).peekable();
    let mut changes = Vec::new();
    let mut lower = None;
    while let Some(group) = groups.next() {
        budget.check()?;
        let key = &group[0].key;
        let previous = lower.replace(key.clone());
        if group.len() < 2 || !targets.contains(key) {
            continue;
        }
        let count = group.len() - 1;
        // 表示順に進み、配置済みの末尾と次の組の先頭を区間の境界にする。
        let upper = groups.peek().map(|next| next[0].key.as_str());
        let (rows, keys) = if let Some(keys) = keys_in_gap(count, Some(key), upper, budget) {
            lower = keys.last().cloned();
            (&group[1..], keys)
        } else {
            let Some(keys) = keys_in_gap(count, previous.as_deref(), Some(key), budget) else {
                budget.check()?;
                *skipped += 1;
                continue;
            };
            (&group[..count], keys)
        };
        changes.extend(rows.iter().zip(keys));
    }
    Ok(changes)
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

#[cfg(test)]
thread_local! {
    pub(super) static EXPIRE_AFTER_WRITES: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
    pub(super) static LIST_IDS_BEFORE_WRITE: std::cell::Cell<Option<Vec<String>>> = const { std::cell::Cell::new(None) };
}

struct Budget {
    limit: Duration,
    deadline: Instant,
}

impl Budget {
    fn expired(&self) -> bool {
        Instant::now() >= self.deadline
    }

    fn check(&self) -> anyhow::Result<()> {
        anyhow::ensure!(!self.expired(), "tree order time budget reached");
        Ok(())
    }
}

fn timed<T>(
    conn: &mut Connection,
    deadline: Instant,
    operation: impl FnOnce(&Connection) -> anyhow::Result<T>,
) -> anyhow::Result<T> {
    let owner =
        crate::narrative_extraction::nir1_capacity::push_progress_owner(conn, 1000, move || {
            Instant::now() >= deadline
        })?;
    let result = operation(conn);
    // COMMIT / ROLLBACK に入る前に、元の接続のハンドラに戻す。
    owner.restore(conn)?;
    result
}

enum Assignment {
    Completed(usize),
    TooLarge(usize),
}

fn repair_in_tx(
    tx: &Connection,
    session: &str,
    project: &str,
    parent: Option<&str>,
    targets: &HashSet<String>,
    budget: &mut Budget,
) -> anyhow::Result<Assignment> {
    let mut skipped = 0;
    #[cfg(test)]
    if LIST_IDS_BEFORE_WRITE.take().is_some() {
        let ids = tx
            .prepare(include_str!("list_nodes.sql"))?
            .query_map([project], |row| row.get("id"))?
            .collect::<rusqlite::Result<_>>()?;
        LIST_IDS_BEFORE_WRITE.set(Some(ids));
    }
    let before = screen_order(tx, project, parent, budget)?;
    let count = before
        .siblings
        .chunk_by(|a, b| a.key == b.key)
        .filter(|group| targets.contains(&group[0].key))
        .map(|group| group.len() - 1)
        .sum::<usize>();
    let mut estimate = count as u128 * NODE_US;
    if estimate > budget.limit.as_micros() {
        return Ok(Assignment::TooLarge(count));
    }
    budget.check()?;
    let changes = plan_siblings(&before.siblings, targets, &mut skipped, budget)?;
    for (node, _) in &changes {
        if node.folder {
            budget.check()?;
            estimate += live_scene_subtree_count(tx, project, &node.id)? as u128 * DESCENDANT_US;
            if estimate > budget.limit.as_micros() {
                return Ok(Assignment::TooLarge(changes.len()));
            }
        }
    }
    for (node, key) in changes {
        budget.check()?;
        write_position(tx, session, project, node, &key)?;
        #[cfg(test)]
        if let Some(left) = EXPIRE_AFTER_WRITES.take() {
            if left == 1 {
                budget.deadline = Instant::now();
            } else {
                EXPIRE_AFTER_WRITES.set(Some(left - 1));
            }
        }
    }
    budget.check()?;
    let after = screen_order(tx, project, parent, budget)?;
    anyhow::ensure!(
        before.others == after.others
            && before
                .siblings
                .iter()
                .map(|n| &n.id)
                .eq(after.siblings.iter().map(|n| &n.id)),
        "tree sibling order changed during maintenance"
    );
    Ok(Assignment::Completed(skipped))
}

pub(crate) fn repair(db: &Database, path: &std::path::Path) -> anyhow::Result<()> {
    repair_with_budget(db, path, OPEN_BUDGET)
}

pub(super) fn repair_with_budget(
    db: &Database,
    path: &std::path::Path,
    limit: Duration,
) -> anyhow::Result<()> {
    let mut budget = Budget {
        limit,
        deadline: Instant::now() + limit,
    };
    let groups = db.with_conn_mut(|conn| timed(conn, budget.deadline, live_groups))?;
    if groups.is_empty() {
        return Ok(());
    }
    let session = uuid::Uuid::new_v4();
    let mut skipped = 0;
    let mut failed = 0;
    let mut oversized_parents = 0;
    let mut oversized_updates = 0;
    let mut remaining = groups.len();
    // 短い組を先に確定する。同じ見積りの組では、開始位置を開くたびに分散する。
    let mut groups: Vec<_> = groups.into_iter().collect();
    groups.rotate_left(session.as_u128() as usize % remaining);
    groups.sort_by_key(|(_, group)| (group.updates, group.has_folder));
    let session = session.to_string();
    let maintenance = Database::new_for_workspace_maintenance(path)?;
    maintenance.with_conn_mut(|conn| {
        for ((project, parent), group) in groups {
            if budget.expired() {
                break;
            }
            let result = with_immediate_transaction(conn, |tx| {
                let assignment = timed(tx, budget.deadline, |tx| {
                    repair_in_tx(
                        tx,
                        &session,
                        &project,
                        parent.as_deref(),
                        &group.targets,
                        &mut budget,
                    )
                })?;
                budget.check()?;
                Ok(assignment)
            });
            match result {
                Ok(Assignment::Completed(count)) => skipped += count,
                Ok(Assignment::TooLarge(count)) => {
                    oversized_parents += 1;
                    oversized_updates += count;
                }
                Err(_) if budget.expired() => {
                    tracing::warn!(
                        updates = group.updates,
                        "tree order parent reached the time budget"
                    );
                    break;
                }
                Err(error) if !conn.is_autocommit() => return Err(error),
                Err(_) => failed += 1,
            }
            remaining -= 1;
        }
        Ok(())
    })?;
    if oversized_parents > 0 || remaining > 0 {
        tracing::warn!(
            oversized_parents,
            oversized_updates,
            remaining,
            "workspace tree order maintenance deferred parents"
        );
    }
    if failed > 0 {
        tracing::warn!(failed, "workspace tree order maintenance skipped parents");
    }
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
            let groups = live_groups(conn)?;
            assert_eq!(groups.len(), 1);
            let group = &groups[&("p1".into(), None)];
            assert_eq!(group.updates, 1);
            assert!(group.has_folder);
            assert_eq!(group.targets, HashSet::from(["a1".into()]));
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
            let lookup: String = conn.query_row(
                &format!("EXPLAIN QUERY PLAN {OCCUPIED}"),
                params!["p1", Option::<String>::None, "a1"],
                |row| row.get(3),
            )?;
            assert!(
                lookup.contains("idx_tree_parent (project_id=? AND parent_id=? AND sort_order=?)"),
                "{lookup}"
            );
            Ok(())
        })
    }
}
