use super::*;
use crate::open::{claim_workspace_maintenance_exclusive, open_workspace_sync, OpenDeps};
use crate::state::{with_db_state, GlobalSettingsPath, WorkspaceState};
use crate::WorkspaceLifecycleCompatibilityView;
use std::path::PathBuf;
use std::sync::Mutex;

const PROJECT: &str = "default-project";
const RFC: &str = "2025-07-30T02:00:00+02:00";
const LEGACY: &str = "2025-07-30 00:00:00";

pub(super) struct Workspace {
    state: WorkspaceState,
    path: PathBuf,
}

impl Workspace {
    pub(super) fn new() -> anyhow::Result<Self> {
        Self::new_in(&std::env::temp_dir())
    }

    fn new_in(dir: &std::path::Path) -> anyhow::Result<Self> {
        let workspace = Self {
            state: WorkspaceState {
                inner: Mutex::new(None),
                safe_mode: Default::default(),
                switching: WorkspaceLifecycleCompatibilityView::new(false),
                open_lock: Mutex::new(Default::default()),
            },
            path: dir.join(format!("tree-order-{}", uuid::Uuid::new_v4())),
        };
        workspace.open()?;
        Ok(workspace)
    }

    pub(super) fn open(&self) -> anyhow::Result<()> {
        let settings = GlobalSettingsPath {
            path: self.path.join("settings.json"),
            write_lock: Mutex::new(()),
        };
        let mut deps = OpenDeps {
            gs_path: &settings,
            on_swapped: &mut || {},
        };
        let path = self.path.join("ws");
        let outcome = open_workspace_sync(&self.state, &mut deps, path.to_str().unwrap())?;
        assert_eq!(serde_json::to_value(outcome)?["status"], "ready");
        drop(claim_workspace_maintenance_exclusive(&path)?);
        Ok(())
    }

    pub(super) fn db<T>(
        &self,
        f: impl FnOnce(&Database) -> anyhow::Result<T>,
    ) -> anyhow::Result<T> {
        Ok(with_db_state(&self.state, f)?)
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = crate::open::shutdown_workspace_storage(&self.state);
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn patch(id: &str, version: i64, fields: Value, time: &str) -> TreeNodePatchPayload {
    let mut payload =
        tree_patch_payload(id, fields.as_object().unwrap().clone(), Some(version), time);
    payload.project_id = PROJECT.into();
    payload
}

fn seed(
    db: &Database,
    id: &str,
    kind: &str,
    parent: Option<&str>,
    key: &str,
    time: &str,
) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, parent_id, sort_order, story_time_order, content)
             VALUES (?1, ?2, ?3, ?4, ?5, ?1, '{\"type\":\"doc\"}')",
            params![id, PROJECT, kind, parent, key],
        )?;
        Ok(())
    })?;
    seed_head(db, PROJECT, id, kind, time)
}

fn seed_head(db: &Database, project: &str, id: &str, kind: &str, time: &str) -> anyhow::Result<()> {
    if kind == "scene" {
        db.with_conn(|conn| {
            crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
                conn,
                project,
                id,
                time,
                crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
            )
        })?;
    }
    let mut title = patch(id, 0, json!({"title":id}), time);
    title.project_id = project.to_owned();
    tree_node_patch(db, title)?;
    Ok(())
}

fn rows(db: &Database, sql: &str) -> anyhow::Result<Vec<Value>> {
    db.with_conn(|conn| {
        Ok(Database::execute_with_conn(conn, sql, &[], "all")?
            .into_iter()
            .map(Value::Object)
            .collect())
    })
}

fn screen(db: &Database) -> anyhow::Result<Vec<String>> {
    screen_siblings(db, PROJECT, None)
}

fn screen_siblings(
    db: &Database,
    project: &str,
    parent: Option<&str>,
) -> anyhow::Result<Vec<String>> {
    let mut nodes = db.with_conn(|conn| {
        Database::execute_with_conn(
            conn,
            include_str!("../list_nodes.sql"),
            &[json!(project)],
            "all",
        )
    })?;
    nodes.sort_by(|a, b| {
        a["sort_order"]
            .as_str()
            .unwrap()
            .encode_utf16()
            .cmp(b["sort_order"].as_str().unwrap().encode_utf16())
    });
    Ok(nodes
        .into_iter()
        .filter(|node| node["parent_id"].as_str() == parent)
        .map(|node| node["id"].as_str().unwrap().to_owned())
        .collect())
}

fn tree(db: &Database) -> anyhow::Result<Vec<Value>> {
    rows(db, "SELECT * FROM tree_nodes ORDER BY id")
}

fn counts(db: &Database) -> anyhow::Result<Value> {
    Ok(rows(
        db,
        "SELECT (SELECT count(*) FROM narrative_field_authority) AS fields,
        (SELECT count(*) FROM undo_journal) AS journal,
        (SELECT count(*) FROM idempotency_requests) AS receipts,
        (SELECT count(*) FROM change_events) AS changes,
        (SELECT count(*) FROM narrative_change_transactions) AS transactions,
        (SELECT count(*) FROM narrative_change_events) AS events",
    )?
    .remove(0))
}

fn snapshot(db: &Database) -> anyhow::Result<Value> {
    Ok(json!([
        tree(db)?,
        counts(db)?,
        rows(
            db,
            "SELECT * FROM narrative_scene_scope_bindings ORDER BY scene_id"
        )?
    ]))
}

fn scope(db: &Database, id: &str) -> anyhow::Result<i64> {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT version FROM narrative_scene_scope_bindings WHERE scene_id = ?1",
            [id],
            |row| row.get(0),
        )?)
    })
}

#[test]
fn preserves_project_order_and_publishes_order_events() -> anyhow::Result<()> {
    for projects in [1, 3] {
        let ws = Workspace::new()?;
        let (order, mut before, mut expected_counts, versions) = ws.db(|db| {
            for id in ["z", "a"] {
                seed(db, id, "folder", None, "a1", RFC)?;
                seed(db, &format!("child-{id}"), "scene", Some(id), "a1", RFC)?;
            }
            for id in ["y", "b"] {
                seed(db, id, "scene", None, "a2", LEGACY)?;
            }
            seed(db, "current", "scene", None, "a3", RFC)?;
            db.with_conn(|conn| {
                conn.execute_batch(
                    "INSERT INTO tree_nodes (id, project_id, node_type, sort_order, archived_at)
                    VALUES ('archived', 'default-project', 'scene', 'a3', '2025-07-30')",
                )?;
                if projects == 3 {
                    conn.execute_batch(
                        "INSERT INTO projects (id, title) VALUES ('p2','Two'), ('p3','Three');
                        INSERT INTO tree_nodes (id, project_id, node_type, sort_order)
                        VALUES ('other', 'p2', 'folder', 'a1'), ('third', 'p3', 'folder', 'a1')",
                    )?;
                }
                Ok(())
            })?;
            seed_head(db, PROJECT, "archived", "scene", RFC)?;
            if projects == 3 {
                seed_head(db, "p2", "other", "folder", RFC)?;
                seed_head(db, "p3", "third", "folder", RFC)?;
            }
            db.with_conn(|conn| {
                conn.execute_batch("ANALYZE")?;
                let count: i32 =
                    conn.query_row("SELECT count(*) FROM projects", [], |row| row.get(0))?;
                assert_eq!(count, projects);
                Ok(())
            })?;
            let order = screen(db)?;
            let versions = [
                scope(db, &format!("child-{}", order[1]))?,
                scope(db, &order[3])?,
            ];
            Ok((order, tree(db)?, counts(db)?, versions))
        })?;
        let start = chrono::Utc::now().timestamp_millis();
        ws.open()?;
        let end = chrono::Utc::now().timestamp_millis();
        let repaired = ws.db(|db| {
            assert_eq!(screen(db)?, order);
            let after = tree(db)?;
            for (old, new) in before.iter_mut().zip(&after) {
                if old["id"] == order[1] || old["id"] == order[3] {
                    assert_ne!(old["sort_order"], new["sort_order"]);
                    old["sort_order"] = new["sort_order"].clone();
                    old["version"] = json!(2);
                }
            }
            assert_eq!(after, before);
            for (key, increment) in [("changes", 2), ("transactions", 2), ("events", 4)] {
                expected_counts[key] = json!(expected_counts[key].as_i64().unwrap() + increment);
            }
            assert_eq!(counts(db)?, expected_counts);
            let children = [format!("child-{}", order[0]), format!("child-{}", order[1])];
            assert_eq!(scope(db, &children[1])?, versions[0] + 1);
            assert_eq!(scope(db, &order[3])?, versions[1] + 1);
            let reading = db.with_conn(|conn| crate::narrative_extraction::related_past_scene_ids(conn, PROJECT, "current", "reading"))?;
            assert_eq!(reading, [&children[0], &children[1], &order[2], &order[3]].map(String::as_str));
            let events = rows(db, "SELECT c.entity_id, c.session_id, c.event_uid, t.request_id, c.timestamp, c.payload, t.undo_journal_id,
                e.occurred_at, e.change_kind, e.changed_paths_json, e.before_version, e.after_version
                FROM change_events c JOIN narrative_change_transactions t ON t.source_change_event_uid = c.event_uid
                JOIN narrative_change_events e ON e.transaction_id = t.id
                WHERE t.origin = 'migration' AND e.event_ordinal = 0 ORDER BY c.sequence")?;
            assert_eq!(events.len(), 2);
            assert_eq!(events[0]["session_id"], events[1]["session_id"]);
            assert_ne!(events[0]["request_id"], events[1]["request_id"]);
            assert_ne!(events[0]["event_uid"], events[1]["event_uid"]);
            for (event, index, key, time) in [(&events[0], 1, "a1", RFC), (&events[1], 3, "a2", LEGACY)] {
                for field in ["session_id", "request_id", "event_uid"] {
                    uuid::Uuid::parse_str(event[field].as_str().unwrap())?;
                }
                assert_eq!(event["entity_id"], order[index]);
                assert!(event["undo_journal_id"].is_null());
                assert_eq!(event["occurred_at"], time);
                assert_eq!(event["change_kind"], "order");
                assert_eq!(event["changed_paths_json"], r#"["/sortOrder"]"#);
                assert_eq!(event["before_version"], 1);
                assert_eq!(event["after_version"], 2);
                let row = after.iter().find(|row| row["id"] == order[index]).unwrap();
                assert_eq!(serde_json::from_str::<Value>(event["payload"].as_str().unwrap())?, json!({
                    "fields":["sortOrder"], "before":{"sortOrder":key}, "after":{"sortOrder":row["sort_order"]}
                }));
            }
            assert_eq!(events[0]["timestamp"], chrono::DateTime::parse_from_rfc3339(RFC)?.timestamp_millis());
            assert!((start..=end).contains(&events[1]["timestamp"].as_i64().unwrap()));
            snapshot(db)
        })?;
        ws.open()?;
        ws.db(|db| {
            assert_eq!(snapshot(db)?, repaired);
            let mut request = patch(&order[3], 1, json!({"sortOrder":"a4"}), "2026-07-30T00:00:00Z");
            assert!(tree_node_patch(db, request.clone()).unwrap_err().to_string().contains("TREE_NODE_VERSION_MISMATCH"));
            request.base_version = Some(2);
            assert_eq!(tree_node_patch(db, request)?["version"], 3);
            assert_eq!(rows(db, "SELECT DISTINCT change_kind, changed_paths_json FROM narrative_change_events WHERE changed_paths_json LIKE '%/sortOrder%'")?,
                [json!({"change_kind":"order", "changed_paths_json":"[\"/sortOrder\"]"})]);
            Ok(())
        })?;
    }
    Ok(())
}

fn seed_keys(ws: &Workspace, keys: &[&str]) -> anyhow::Result<()> {
    ws.db(|db| {
        for (index, key) in keys.iter().enumerate() {
            seed(db, &format!("item-{index}"), "scene", None, key, RFC)?;
        }
        Ok(())
    })
}

#[test]
fn assigns_sibling_keys_across_projects() -> anyhow::Result<()> {
    let ws = Workspace::new()?;
    seed_keys(&ws, &["a1", "a1", "a1"])?;
    let orders = |db: &Database| Ok((screen(db)?, screen_siblings(db, "p1", Some("folder"))?));
    let before = ws.db(|db| {
        db.with_conn(|conn| {
            conn.execute_batch("INSERT INTO projects (id, title) VALUES ('p1','One'), ('p2','Two');
                INSERT INTO tree_nodes (id, project_id, node_type, parent_id, sort_order, story_time_order)
                VALUES ('folder', 'p1', 'folder', NULL, 'a1', NULL),
                       ('z', 'p1', 'note', 'folder', 'a1', 'a2'),
                       ('b', 'p1', 'note', 'folder', 'a1', 'a0'),
                       ('a', 'p1', 'note', 'folder', 'a1', 'a1'),
                       ('bound', 'p1', 'note', 'folder', 'a2', 'a3'),
                       ('other', 'p2', 'note', NULL, 'a1', NULL);")?;
            Ok(())
        })?;
        seed_head(db, "p1", "folder", "folder", RFC)?;
        for id in ["z", "b", "a", "bound"] {
            seed_head(db, "p1", id, "note", RFC)?;
        }
        seed_head(db, "p2", "other", "note", RFC)?;
        db.with_conn(|conn| Ok(conn.execute_batch("ANALYZE")?))?;
        orders(db)
    })?;
    ws.open()?;
    assert_eq!(ws.db(orders)?, before);
    ws.db(|db| {
        assert!(rows(db, "SELECT 1 FROM tree_nodes GROUP BY project_id, parent_id, sort_order HAVING COUNT(*) > 1")?.is_empty());
        let changed = rows(db, "SELECT id FROM tree_nodes WHERE version = 2 ORDER BY id")?;
        let mut expected = [&before.0[1], &before.0[2], &before.1[1], &before.1[2]];
        expected.sort();
        assert_eq!(changed, expected.map(|id| json!({"id":id})));
        Ok(())
    })
}

#[test]
fn uses_the_list_order_observed_during_open() -> anyhow::Result<()> {
    use tree_order_maintenance::LIST_IDS_BEFORE_WRITE;

    for analyze in [false, true] {
        let ws = Workspace::new()?;
        ws.db(|db| {
            for id in ["z", "a", "m"] {
                seed(db, id, "scene", None, "a1", RFC)?;
            }
            if analyze {
                db.with_conn(|conn| Ok(conn.execute_batch("ANALYZE")?))?;
            }
            Ok(())
        })?;
        // 全行が同じ親・鍵なので、振り直し前の表示順は全件読みの順になる。
        LIST_IDS_BEFORE_WRITE.set(Some(Vec::new()));
        ws.open()?;
        let before = LIST_IDS_BEFORE_WRITE.take().unwrap();
        assert_eq!(before.len(), 3);
        assert_eq!(ws.db(screen)?, before);
        ws.db(|db| {
            assert_eq!(
                rows(
                    db,
                    "SELECT COUNT(DISTINCT sort_order) AS keys FROM tree_nodes",
                )?,
                [json!({"keys": 3})]
            );
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn commits_sibling_orders_per_project() -> anyhow::Result<()> {
    let ws = Workspace::new()?;
    seed_keys(&ws, &["a1", "a1", "a1"])?;
    let original = |db: &Database| {
        rows(
            db,
            "SELECT * FROM tree_nodes WHERE project_id = 'default-project' ORDER BY id",
        )
    };
    let before = ws.db(|db| {
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id, title) VALUES ('p1', 'One');
                 INSERT INTO tree_nodes (id, project_id, node_type, sort_order)
                 VALUES ('a', 'p1', 'note', 'a1'), ('b', 'p1', 'note', 'a1');
                 CREATE TRIGGER check_order BEFORE UPDATE OF sort_order ON tree_nodes
                 WHEN NEW.project_id = 'default-project' AND EXISTS (
                     SELECT 1 FROM tree_nodes WHERE project_id = NEW.project_id AND version = 2
                 ) BEGIN SELECT RAISE(ABORT, 'stop'); END;",
            )?;
            Ok(())
        })?;
        for id in ["a", "b"] {
            seed_head(db, "p1", id, "note", RFC)?;
        }
        original(db)
    })?;
    ws.open()?;
    ws.db(|db| {
        assert_eq!(original(db)?, before);
        assert_eq!(
            rows(
                db,
                "SELECT COUNT(DISTINCT sort_order) AS keys, SUM(version) AS versions
                 FROM tree_nodes WHERE project_id = 'p1'",
            )?,
            [json!({"keys": 2, "versions": 3})]
        );
        Ok(())
    })
}

#[test]
fn assigns_keys_within_adjacent_intervals() -> anyhow::Result<()> {
    for (keys, changed) in [
        (&["a1", "a1", "a11", "a11", "a110"][..], &[1, 2][..]),
        (&["a0", "a1", "a1", "a10"], &[1]),
        (&["a1", "a10", "a10", "a100"], &[]),
    ] {
        let ws = Workspace::new()?;
        seed_keys(&ws, keys)?;
        let order = ws.db(screen)?;
        let before = ws.db(snapshot)?;
        ws.open()?;
        assert_eq!(ws.db(screen)?, order);
        let nodes = ws.db(tree)?;
        for (index, node) in nodes.iter().enumerate() {
            assert_eq!(node["sort_order"] != keys[index], changed.contains(&index));
        }
        if changed.is_empty() {
            assert_eq!(ws.db(snapshot)?, before);
        } else {
            assert!(nodes
                .windows(2)
                .all(|pair| pair[0]["sort_order"].as_str() < pair[1]["sort_order"].as_str()));
        }
    }
    Ok(())
}

#[test]
fn keeps_the_tree_on_patch_or_feed_conflict() -> anyhow::Result<()> {
    for sql in [
        "CREATE TRIGGER stop_next BEFORE UPDATE OF sort_order ON tree_nodes
         WHEN (SELECT count(*) FROM narrative_change_transactions WHERE origin = 'migration') = 1
         BEGIN SELECT RAISE(ABORT, 'stop'); END",
        "UPDATE tree_nodes SET sort_order = 'a1' WHERE id = 'item-2'",
        "CREATE TRIGGER adjust_key AFTER UPDATE OF sort_order ON tree_nodes
         WHEN NEW.sort_order != 'a8' BEGIN UPDATE tree_nodes SET sort_order = 'a8' WHERE id = NEW.id; END",
        "CREATE TRIGGER adjust_sibling AFTER UPDATE OF sort_order ON tree_nodes
         WHEN NEW.id != 'item-0' BEGIN UPDATE tree_nodes SET sort_order = 'a8' WHERE id = 'item-0'; END",
    ] {
        let ws = Workspace::new()?;
        let last = if sql.starts_with("UPDATE") { "a3" } else { "a1" };
        seed_keys(&ws, &["a1", "a1", last])?;
        ws.db(|db| db.with_conn(|conn| Ok(conn.execute_batch(sql)?)))?;
        let before = ws.db(snapshot)?;
        ws.open()?;
        assert_eq!(ws.db(snapshot)?, before);
    }
    Ok(())
}

#[test]
#[ignore = "ファイル DB で開く時の並びの処理時間を測る"]
fn measures_tree_order_on_disk() -> anyhow::Result<()> {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(3)
        .unwrap()
        .join(".artifacts/tmp");
    for (case, folders, scenes, expected) in [
        ("distinct", 0, 3000, 0),
        ("equal scenes", 0, 3000, 2999),
        ("equal folders", 100, 50, 99),
    ] {
        let ws = Workspace::new_in(&dir)?;
        let path = ws.path.join("ws/grimodex.db");
        ws.db(|db| {
            let keys = generate_n_keys_between(None, None, scenes)?;
            for i in 0..folders.max(1) {
                let folder = format!("folder-{i}");
                let parent = (folders > 0).then_some(folder.as_str());
                if parent.is_some() {
                    seed(db, &folder, "folder", None, "a1", RFC)?;
                }
                for (j, key) in keys.iter().enumerate() {
                    let key = if case == "equal scenes" { "a1" } else { key };
                    seed(db, &format!("scene-{i}-{j}"), "scene", parent, key, RFC)?;
                }
            }
            assert!(path.is_file());
            db.optimize_without_wait()?;
            let start = std::time::Instant::now();
            tree_order_maintenance::repair(db, &path)?;
            let elapsed = start.elapsed();
            assert_eq!(
                rows(db, "SELECT COUNT(*) AS n FROM tree_nodes WHERE version = 2")?,
                [json!({"n": expected})]
            );
            assert!(rows(db, "SELECT 1 FROM tree_nodes GROUP BY project_id, parent_id, sort_order HAVING COUNT(*) > 1")?.is_empty());
            println!("{case}: folders={folders}, scenes_per_parent={scenes}, time={elapsed:?}");
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn opens_without_waiting_for_the_write_lock() -> anyhow::Result<()> {
    let ws = Workspace::new()?;
    seed_keys(&ws, &["a1", "a1"])?;
    let before = ws.db(snapshot)?;
    let writer = rusqlite::Connection::open(ws.path.join("ws/grimodex.db"))?;
    writer.execute_batch("BEGIN IMMEDIATE")?;
    let start = std::time::Instant::now();
    ws.open()?;
    assert!(start.elapsed() < std::time::Duration::from_secs(4));
    assert_eq!(ws.db(snapshot)?, before);
    writer.execute_batch("ROLLBACK")?;
    ws.open()?;
    assert_ne!(ws.db(snapshot)?, before);
    Ok(())
}
