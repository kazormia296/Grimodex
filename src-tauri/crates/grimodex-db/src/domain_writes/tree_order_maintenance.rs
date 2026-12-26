use super::*;
use rusqlite::Connection;
use std::time::{Duration, Instant};

const OPEN_BUDGET: Duration = Duration::from_millis(500);
// 事前の見積り用。実際の期限は検出開始から全作品で共有する。
const NODE_US: u128 = 2_000;
const DESCENDANT_US: u128 = 1_250;
const BATCH_US: u128 = 100_000;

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
    estimate_us: u128,
    max_row_us: u128,
    last_assignment: Option<i64>,
}

type Groups = BTreeMap<(String, Option<String>), ParentGroup>;

fn live_groups(conn: &Connection) -> anyhow::Result<Groups> {
    let mut candidates = conn.prepare(DUPLICATES)?;
    let mut rows = candidates.query([])?;
    let mut check = conn.prepare(
        "SELECT COUNT(*), COUNT(*) FILTER (WHERE node_type = 'folder'),
             COUNT(*) FILTER (WHERE node_type = 'scene' AND source_uri IS NOT NULL)
         FROM tree_nodes
         WHERE project_id = ?1 AND parent_id IS ?2 AND sort_order = ?3 AND archived_at IS NULL",
    )?;
    let mut groups = Groups::new();
    while let Some(row) = rows.next()? {
        let project: String = row.get(0)?;
        let parent: Option<String> = row.get(1)?;
        let key: String = row.get(2)?;
        let (count, folders, linked): (i64, i64, i64) = check
            .query_row(params![project, parent, key], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })?;
        // ファイルと結び付いた場面を含む組は、鍵をファイル名の並び値のままにする。
        if count > 1 && linked == 0 {
            let group = groups.entry((project, parent)).or_default();
            group.updates += usize::try_from(count - 1)?;
            group.has_folder |= folders > 0;
            group.targets.insert(key);
        }
    }
    {
        // 既存の確定記録を使い、まだ確定していない親、前回の確定が古い親を先に回す。
        let mut latest = conn.prepare(
            "SELECT MAX((SELECT c.id FROM change_events c
               JOIN narrative_change_transactions t ON t.project_id=c.project_id
                 AND t.source_change_event_uid=c.event_uid AND t.origin='migration'
               WHERE c.project_id=n.project_id AND c.domain='tree' AND c.op_type='tree.node.patch'
                 AND c.entity_id=n.id ORDER BY c.sequence DESC LIMIT 1))
             FROM tree_nodes n WHERE n.project_id=?1 AND n.parent_id IS ?2 AND n.archived_at IS NULL",
        )?;
        let mut folders = conn.prepare(
            "SELECT id, sort_order FROM tree_nodes WHERE project_id=?1 AND parent_id IS ?2
             AND node_type='folder' AND archived_at IS NULL",
        )?;
        let prioritize_by_history = groups.len() > 1;
        for ((project, parent), group) in &mut groups {
            if prioritize_by_history {
                group.last_assignment =
                    latest.query_row(params![project, parent], |row| row.get(0))?;
            }
            group.estimate_us = group.updates as u128 * NODE_US;
            if group.has_folder {
                let mut rows = folders.query(params![project, parent])?;
                while let Some(row) = rows.next()? {
                    if group.targets.contains(row.get_ref(1)?.as_str()?) {
                        let descendants =
                            live_scene_subtree_count(conn, project, row.get_ref(0)?.as_str()?)?;
                        let cost = descendants as u128 * DESCENDANT_US;
                        group.estimate_us += cost;
                        group.max_row_us = group.max_row_us.max(NODE_US + cost);
                    }
                }
            }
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
        let previous = keys.last().map(String::as_str).or(lower);
        let key = tree_order_in_gap(previous, upper)?;
        validate_order_key(&key).ok()?;
        keys.push(key);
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
        // 元の鍵に残る行を連続させるため、割当先の外側から確定する。
        if let Some(keys) = keys_in_gap(count, Some(key), upper, budget) {
            lower = keys.last().cloned();
            changes.extend(group[1..].iter().zip(keys).rev());
        } else if let Some(keys) = keys_in_gap(count, previous.as_deref(), Some(key), budget) {
            changes.extend(group[..count].iter().zip(keys));
        } else {
            budget.check()?;
            *skipped += 1;
        }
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
    let written = apply_tree_node_patch_in_tx(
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
    pub(super) static ROTATE_BY: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
    pub(super) static EXPIRE_BEFORE_COMMIT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[derive(Clone, Copy)]
struct Budget {
    limit_us: u128,
    spent_us: u128,
    deadline: Instant,
    #[cfg(test)]
    writes_left: Option<usize>,
}

impl Budget {
    fn expired(&self) -> bool {
        Instant::now() >= self.deadline
    }

    fn full(&self) -> bool {
        self.spent_us >= self.limit_us || self.expired()
    }

    fn fits(&self, cost: u128, reserve: Duration) -> bool {
        self.spent_us + cost <= self.limit_us
            && cost + reserve.as_micros()
                < self
                    .deadline
                    .saturating_duration_since(Instant::now())
                    .as_micros()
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
    Partial,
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
    let start = Instant::now();
    let before = screen_order(tx, project, parent, budget)?;
    let reserve = (start.elapsed() * 2).max(Duration::from_millis(20));
    let changes = plan_siblings(&before.siblings, targets, &mut skipped, budget)?;
    let batch_start = budget.spent_us;
    let mut assignment = Assignment::Completed(skipped);
    // 鍵の組の途中を飛ばすと順序が変わるため、入らない行があれば組の残りをまとめて飛ばす。
    let mut blocked_key = None;
    for (node, key) in changes {
        budget.check()?;
        if blocked_key == Some(&node.key) {
            continue;
        }
        if budget.spent_us - batch_start >= BATCH_US || budget.full() {
            assignment = Assignment::Partial;
            break;
        }
        let mut cost = NODE_US;
        if node.folder {
            cost += live_scene_subtree_count(tx, project, &node.id)? as u128 * DESCENDANT_US;
        }
        if !budget.fits(cost, reserve) {
            // 配下が多く一行で見積りの上限を超えるフォルダは、この組に残る。
            assignment = Assignment::Partial;
            // 最小の行も入らなければ、確定分の照合に時間を残して打ち切る。
            if !budget.fits(NODE_US, reserve) {
                break;
            }
            blocked_key = Some(&node.key);
            continue;
        }
        write_position(tx, session, project, node, &key)?;
        budget.spent_us += cost;
        #[cfg(test)]
        if let Some(left) = &mut budget.writes_left {
            *left = left.saturating_sub(1);
            if *left == 0 {
                budget.spent_us = budget.limit_us;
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
    Ok(assignment)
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
        limit_us: limit.as_micros(),
        spent_us: 0,
        deadline: Instant::now() + limit,
        #[cfg(test)]
        writes_left: EXPIRE_AFTER_WRITES.take(),
    };
    let groups = db.with_conn_mut(|conn| timed(conn, budget.deadline, live_groups))?;
    if groups.is_empty() {
        return Ok(());
    }
    let session = uuid::Uuid::new_v4();
    let turn = session.as_u128() as usize;
    #[cfg(test)]
    let turn = ROTATE_BY.take().unwrap_or(turn);
    let session = session.to_string();
    let mut skipped = 0;
    let mut failed = 0;
    let mut deferred = 0;
    let mut groups: Vec<_> = groups.into_iter().collect();
    // 安定ソートの前に回し、同順位の親は開くたびに先頭を入れ替える。
    let start = turn % groups.len();
    groups.rotate_left(start);
    groups.sort_by_key(|(_, group)| {
        // 一行だけで予算を使い切る親より、ほかの親に先に番を回す。
        let heavy = group.max_row_us > budget.limit_us;
        (heavy, group.last_assignment, group.estimate_us)
    });
    let mut groups = std::collections::VecDeque::from(groups);
    let maintenance = Database::new_for_workspace_maintenance(path)?;
    maintenance.with_conn_mut(|conn| {
        while !budget.full() {
            let Some(((project, parent), group)) = groups.pop_front() else {
                break;
            };
            let mut batch = budget;
            let result = with_immediate_transaction(conn, |tx| {
                let assignment = timed(tx, budget.deadline, |tx| {
                    repair_in_tx(
                        tx,
                        &session,
                        &project,
                        parent.as_deref(),
                        &group.targets,
                        &mut batch,
                    )
                })?;
                #[cfg(test)]
                if EXPIRE_BEFORE_COMMIT.take() {
                    std::thread::sleep(budget.deadline.saturating_duration_since(Instant::now()));
                }
                budget.check()?;
                Ok(assignment)
            });
            match result {
                Ok(assignment) => {
                    let wrote = batch.spent_us > budget.spent_us;
                    budget = batch;
                    match assignment {
                        Assignment::Completed(count) => skipped += count,
                        // 書けた親だけを列へ戻すので、行が減る間だけ回り続ける。
                        Assignment::Partial if wrote => {
                            groups.push_back(((project, parent), group))
                        }
                        Assignment::Partial => deferred += 1,
                    }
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
        }
        Ok(())
    })?;
    let remaining = groups.len() + deferred;
    if remaining > 0 {
        tracing::warn!(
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
