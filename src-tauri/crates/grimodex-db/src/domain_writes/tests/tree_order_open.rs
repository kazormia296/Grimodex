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
                    let updated = parse_updated_at_instant(new["updated_at"].as_str().unwrap()).unwrap();
                    assert!(updated > parse_updated_at_instant(old["updated_at"].as_str().unwrap()).unwrap());
                    assert!((start..=end).contains(&updated.timestamp_millis()));
                    old["updated_at"] = new["updated_at"].clone();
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
            for (event, index, key) in [(&events[0], 1, "a1"), (&events[1], 3, "a2")] {
                for field in ["session_id", "request_id", "event_uid"] {
                    uuid::Uuid::parse_str(event[field].as_str().unwrap())?;
                }
                assert_eq!(event["entity_id"], order[index]);
                assert!(event["undo_journal_id"].is_null());
                assert_eq!(event["change_kind"], "order");
                assert_eq!(event["changed_paths_json"], r#"["/sortOrder"]"#);
                assert_eq!(event["before_version"], 1);
                assert_eq!(event["after_version"], 2);
                let row = after.iter().find(|row| row["id"] == order[index]).unwrap();
                assert_eq!(event["occurred_at"], row["updated_at"]);
                let time = chrono::DateTime::parse_from_rfc3339(row["updated_at"].as_str().unwrap())?;
                assert_eq!(event["timestamp"], time.timestamp_millis());
                assert_eq!(serde_json::from_str::<Value>(event["payload"].as_str().unwrap())?, json!({
                    "fields":["sortOrder"], "before":{"sortOrder":key}, "after":{"sortOrder":row["sort_order"]}
                }));
            }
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

/// ファイルと結び付いた場面を含む組は、鍵をファイル名の並び値のままにする。
#[test]
fn keeps_the_keys_of_groups_with_file_linked_rows() -> anyhow::Result<()> {
    let ws = Workspace::new()?;
    let (before, order) = ws.db(|db| {
        seed(db, "low", "scene", None, "a0", RFC)?;
        for (id, key, file) in [
            ("plain-1", "a1", None),
            ("plain-2", "a1", None),
            ("mixed-1", "a2", Some("c.md")),
            ("mixed-2", "a2", None),
            ("upper", "b.md", Some("B.md")),
            ("lower", "b.md", Some("b.md")),
        ] {
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO tree_nodes
                       (id, project_id, node_type, sort_order, source_uri, content)
                     VALUES (?1, ?2, 'scene', ?3, ?4, '{\"type\":\"doc\"}')",
                    params![
                        id,
                        PROJECT,
                        key,
                        file.map(|name| format!("external-root://A/{name}"))
                    ],
                )?;
                Ok(())
            })?;
            seed_head(db, PROJECT, id, "scene", RFC)?;
        }
        Ok((tree(db)?, screen(db)?))
    })?;
    ws.open()?;
    let first = ws.db(|db| {
        let after = tree(db)?;
        assert_eq!(after.len(), before.len());
        let changed = before
            .iter()
            .zip(&after)
            .filter(|(old, new)| old != new)
            .map(|(old, _)| old["id"].as_str().unwrap())
            .collect::<Vec<_>>();
        // 結び付きのない組は、1 行に別の鍵が決まる。
        assert!(
            matches!(changed[..], ["plain-1" | "plain-2"]),
            "{changed:?}"
        );
        assert_eq!(screen(db)?, order);
        snapshot(db)
    })?;
    ws.open()?;
    ws.db(|db| {
        assert_eq!(snapshot(db)?, first);
        Ok(())
    })
}

/// 結び付いた場面を含まない組は、外部フォルダの章があっても別の鍵が決まる。
#[test]
fn assigns_keys_to_groups_with_a_linked_folder_and_no_linked_scene() -> anyhow::Result<()> {
    let ws = Workspace::new()?;
    let (before, order) = ws.db(|db| {
        seed(db, "low", "scene", None, "a0", RFC)?;
        // 置く順を id の順にそろえる。
        seed(db, "chapter", "folder", None, "a1", RFC)?;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO tree_nodes
                   (id, project_id, node_type, sort_order, story_time_order, source_uri, content)
                 VALUES ('mount', ?1, 'folder', 'a1', 'mount', 'external-root://A/.mount',
                         '{\"type\":\"doc\"}')",
                [PROJECT],
            )?;
            Ok(())
        })?;
        seed_head(db, PROJECT, "mount", "folder", RFC)?;
        Ok((tree(db)?, screen(db)?))
    })?;
    ws.open()?;
    let first = ws.db(|db| {
        let changed = before
            .iter()
            .zip(&tree(db)?)
            .filter(|(old, new)| old != new)
            .map(|(old, _)| old["id"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert!(matches!(changed[..], ["chapter" | "mount"]), "{changed:?}");
        let mount = |nodes: &[Value]| nodes.iter().find(|row| row["id"] == "mount").cloned();
        let (old, new) = (mount(&before).unwrap(), mount(&tree(db)?).unwrap());
        assert_ne!(new["sort_order"], old["sort_order"]);
        assert_eq!(new["source_uri"], "external-root://A/.mount");
        assert!(unsettled(db)?.is_empty());
        assert_eq!(screen(db)?, order);
        snapshot(db)
    })?;
    ws.open()?;
    ws.db(|db| {
        assert_eq!(snapshot(db)?, first);
        Ok(())
    })?;
    // 章の下に、同じ鍵の下位フォルダを 2 行置く。
    ws.db(|db| {
        for id in ["sub-1", "sub-2"] {
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO tree_nodes
                       (id, project_id, parent_id, node_type, sort_order, story_time_order,
                        source_uri, content)
                     VALUES (?1, ?2, 'mount', 'folder', 'a1', ?1, 'external-root://A/sub',
                             '{\"type\":\"doc\"}')",
                    params![id, PROJECT],
                )?;
                Ok(())
            })?;
            seed_head(db, PROJECT, id, "folder", RFC)?;
        }
        assert_eq!(unsettled(db)?, [json!("sub-1"), json!("sub-2")]);
        seed(db, "current", "scene", None, "a3", RFC)
    })?;
    let read = |db: &Database| {
        assert!(unsettled(db)?.is_empty());
        let past = db.with_conn(|conn| {
            crate::narrative_extraction::related_past_scene_ids(conn, PROJECT, "current", "reading")
        })?;
        assert_eq!(past, ["low"]);
        snapshot(db)
    };
    ws.open()?;
    let first = ws.db(read)?;
    ws.open()?;
    assert_eq!(ws.db(read)?, first);
    Ok(())
}

fn seed_parents(db: &Database) -> anyhow::Result<()> {
    for (folder, order) in [("a", "a0"), ("b", "a1"), ("c", "a2")] {
        seed(db, folder, "folder", None, order, RFC)?;
        for (i, key) in ["a0", "a0", "a1", "a1"].iter().enumerate() {
            let id = format!("{folder}-{i}");
            seed(db, &id, "scene", Some(folder), key, RFC)?;
        }
    }
    Ok(())
}

#[test]
fn commits_complete_parents_independently() -> anyhow::Result<()> {
    let ws = Workspace::new()?;
    let digest = |db: &Database, id: &str| {
        db.with_conn(|conn| {
            narrative_snapshot_digest(
                &crate::narrative_extraction::canonical_scene_scope_snapshot(conn, PROJECT, id)?,
            )
        })
    };
    let (scene, before) = ws.db(|db| {
        seed_parents(db)?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET title = 'other' WHERE parent_id = 'b' AND sort_order = 'a1'",
                [],
            )?;
            Ok(())
        })?;
        let id = screen_siblings(db, PROJECT, Some("a"))?[1].clone();
        let before = digest(db, &id)?;
        Ok((id, before))
    })?;
    ws.open()?;
    ws.db(|db| {
        assert_eq!(
            rows(db, "SELECT parent_id, COUNT(DISTINCT sort_order) AS keys, SUM(version) AS versions
                      FROM tree_nodes WHERE parent_id IS NOT NULL GROUP BY parent_id ORDER BY parent_id")?,
            [json!({"parent_id":"a", "keys":4, "versions":6}),
             json!({"parent_id":"b", "keys":2, "versions":4}),
             json!({"parent_id":"c", "keys":4, "versions":6})]
        );
        assert_eq!(rows(db, "SELECT count(*) AS n FROM narrative_change_transactions WHERE origin = 'migration'")?, [json!({"n":4})]);
        assert_eq!(scope(db, "b-1")?, 1);
        let after = digest(db, &scene)?;
        db.with_conn(|conn| {
            let pair: (String, String) = conn.query_row(
                "SELECT before_digest, after_digest FROM narrative_change_events
                 WHERE json_extract(object_key_json, '$.kind') = 'scene-scope'
                   AND json_extract(object_key_json, '$.sceneId') = ?1",
                [&scene], |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(pair, (before, after));
            Ok(())
        })?;
        Ok(())
    })
}

#[test]
fn preserves_every_boundary_and_fits_the_remaining_keys_on_reopen() -> anyhow::Result<()> {
    for (bound, reverse) in [("a1000001", false), ("a10", true)] {
        let ws = Workspace::new()?;
        ws.db(|db| {
            seed(db, "low", "scene", None, "a0", RFC)?;
            for id in ["z", "a", "m", "c", "b", "k"] {
                seed(db, id, "scene", None, "a1", RFC)?;
            }
            seed(db, "high", "scene", None, bound, RFC)?;
            db.with_conn(|conn| Ok(conn.execute_batch("ANALYZE")?))
        })?;
        let original = ws.db(screen)?;
        for written in 1..=5 {
            tree_order_maintenance::EXPIRE_AFTER_WRITES.set(Some(1));
            ws.open()?;
            ws.db(|db| {
                assert_eq!(screen(db)?, original);
                for (index, id) in original[1..7].iter().enumerate() {
                    let row = db.with_conn(|conn| select_tree_node(conn, PROJECT, id))?;
                    let key = row["sortOrder"].as_str().unwrap();
                    validate_order_key(key)?;
                    let changed = if reverse {
                        index < written
                    } else {
                        index >= 6 - written
                    };
                    assert_eq!(key != "a1", changed, "{id} at {written}");
                    assert_eq!(row["version"], if changed { 2 } else { 1 });
                }
                Ok(())
            })?;
        }
    }
    Ok(())
}

#[test]
fn replays_moves_on_each_side_of_a_partial_assignment() -> anyhow::Result<()> {
    for index in 0..4 {
        let ws = Workspace::new()?;
        seed_keys(&ws, &["a1", "a1", "a1", "a1", "a2"])?;
        tree_order_maintenance::EXPIRE_AFTER_WRITES.set(Some(1));
        ws.open()?;
        ws.db(|db| {
            let original = screen(db)?;
            let id = &original[index];
            let row = db.with_conn(|conn| select_tree_node(conn, PROJECT, id))?;
            let key = row["sortOrder"].as_str().unwrap();
            let version = row["version"].as_i64().unwrap();
            let place = |step, order| {
                tree_node_patch(
                    db,
                    patch(
                        id,
                        version + step,
                        json!({"parentId":null, "sortOrder":order}),
                        &format!("2026-07-30T00:00:0{step}Z"),
                    ),
                )
            };
            place(0, "a3")?;
            let moved = screen(db)?;
            assert_eq!(moved.last(), Some(id));
            let undone = place(1, key)?;
            if index < 3 {
                // 同じ希望位置に二行残る場合、通常の保存はその二行と確定済みの行の間を使う。
                let assigned = undone["sortOrder"].as_str().unwrap();
                let next = db.with_conn(|conn| select_tree_node(conn, PROJECT, &original[3]))?;
                assert!("a1" < assigned && assigned < next["sortOrder"].as_str().unwrap());
            }
            // 同じ鍵の行が残る間、その鍵を指定した行は組の後ろに並ぶ。
            let mut expected = original.clone();
            let node = expected.remove(index);
            expected.insert(if index < 3 { 2 } else { 3 }, node);
            assert_eq!(screen(db)?, expected);
            place(2, "a3")?;
            assert_eq!(screen(db)?, moved);
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn alternates_partial_parents_across_opens() -> anyhow::Result<()> {
    let ws = Workspace::new()?;
    ws.db(seed_parents)?;
    for turn in 1..=3 {
        tree_order_maintenance::EXPIRE_AFTER_WRITES.set(Some(1));
        ws.open()?;
        ws.db(|db| {
            assert_eq!(
                rows(
                    db,
                    "SELECT count(DISTINCT parent_id) AS parents, count(*) AS n
                FROM tree_nodes WHERE version=2"
                )?,
                [json!({"parents":turn, "n":turn})]
            );
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn resumes_from_the_first_unfinished_parent_on_next_open() -> anyhow::Result<()> {
    let ws = Workspace::new()?;
    ws.db(seed_parents)?;
    let changed = |db: &Database| {
        rows(db, "SELECT parent_id, COUNT(*) AS n FROM tree_nodes WHERE version=2 GROUP BY parent_id ORDER BY parent_id")
    };
    tree_order_maintenance::EXPIRE_AFTER_WRITES.set(Some(3));
    // 同順位の親の先頭を固定する。
    tree_order_maintenance::ROTATE_BY.set(Some(0));
    ws.open()?;
    let first = ws.db(changed)?;
    assert_eq!(
        first,
        [
            json!({"parent_id":"a", "n":2}),
            json!({"parent_id":"b", "n":1})
        ]
    );
    ws.db(|db| {
        assert_eq!(rows(db, "SELECT count(*) AS n FROM narrative_change_transactions WHERE origin = 'migration'")?, [json!({"n":3})]);
        Ok(())
    })?;
    ws.open()?;
    assert_eq!(
        ws.db(changed)?,
        ["a", "b", "c"].map(|id| json!({"parent_id":id, "n":2}))
    );
    Ok(())
}

#[test]
fn gives_small_parents_a_turn_before_a_long_assignment() -> anyhow::Result<()> {
    let ws = Workspace::new()?;
    ws.db(|db| {
        for (parent, order, count) in [("a", "a0", 6), ("b", "a1", 2), ("c", "a2", 2)] {
            seed(db, parent, "folder", None, order, RFC)?;
            for i in 0..count {
                let id = format!("{parent}-{i}");
                seed(db, &id, "scene", Some(parent), "a0", RFC)?;
            }
        }
        Ok(())
    })?;
    for completed in 1..=2 {
        tree_order_maintenance::EXPIRE_AFTER_WRITES.set(Some(1));
        ws.open()?;
        ws.db(|db| {
            assert_eq!(rows(db, "SELECT count(*) AS n FROM tree_nodes WHERE version=2 AND parent_id IN ('b','c')")?, [json!({"n":completed})]);
            assert!(rows(db, "SELECT 1 FROM tree_nodes WHERE version=2 AND parent_id='a'")?.is_empty());
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn weighs_descendant_scenes_when_choosing_the_first_parent() -> anyhow::Result<()> {
    let ws = Workspace::new()?;
    ws.db(|db| {
        seed(db, "a", "folder", None, "a0", RFC)?;
        seed(db, "b", "folder", None, "a1", RFC)?;
        for id in ["left", "right"] {
            seed(db, id, "folder", Some("a"), "a1", RFC)?;
            for i in 0..4 {
                seed(
                    db,
                    &format!("{id}-{i}"),
                    "scene",
                    Some(id),
                    &format!("a{i}"),
                    RFC,
                )?;
            }
        }
        for id in ["x", "y", "z"] {
            seed(db, id, "scene", Some("b"), "a1", RFC)?;
        }
        Ok(())
    })?;
    tree_order_maintenance::EXPIRE_AFTER_WRITES.set(Some(1));
    ws.open()?;
    ws.db(|db| {
        assert_eq!(
            rows(db, "SELECT parent_id FROM tree_nodes WHERE version=2")?,
            [json!({"parent_id":"b"})]
        );
        Ok(())
    })
}

#[test]
fn advances_a_large_parent_after_processing_small_parents() -> anyhow::Result<()> {
    let ws = Workspace::new()?;
    ws.db(|db| {
        seed(db, "folder", "folder", None, "a0", RFC)?;
        for id in ["first", "second"] {
            seed(db, id, "scene", Some("folder"), "a1", RFC)?;
        }
        db.with_conn(|conn| {
            conn.execute_batch(
                "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<3000)
                 INSERT INTO tree_nodes (id, project_id, node_type, sort_order)
                 SELECT 'note-' || i, 'default-project', 'note', 'a1' FROM n",
            )?;
            Ok(())
        })
    })?;
    let before = ws.db(screen)?;
    ws.open()?;
    ws.db(|db| {
        assert_eq!(screen(db)?, before);
        let written: i64 = db.with_conn(|conn| {
            Ok(conn.query_row("SELECT count(*) FROM tree_nodes WHERE node_type='note' AND sort_order > 'a1' AND version=1", [], |row| row.get(0))?)
        })?;
        assert!((1..250).contains(&written), "{written}");
        assert_eq!(
            rows(db, "SELECT count(DISTINCT sort_order) AS keys FROM tree_nodes WHERE parent_id='folder'")?,
            [json!({"keys":2})]
        );
        assert_eq!(rows(db, "SELECT count(*) AS n FROM narrative_change_transactions WHERE origin = 'migration'")?, [json!({"n":written + 1})]);
        Ok(())
    })
}

#[test]
fn keeps_committed_order_when_a_later_parent_reaches_the_deadline() -> anyhow::Result<()> {
    let ws = Workspace::new()?;
    ws.db(|db| {
        seed(db, "small", "folder", None, "a1", RFC)?;
        seed(db, "large", "folder", None, "a2", RFC)?;
        seed(db, "child-0", "scene", Some("small"), "a1", RFC)?;
        seed(db, "child-1", "scene", Some("small"), "a1", RFC)?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100)
                 INSERT INTO tree_nodes (id, project_id, parent_id, node_type, sort_order)
                 SELECT 'note-' || i, 'default-project', 'large', 'note', 'a1' FROM n;
                 CREATE TRIGGER long_assignment BEFORE UPDATE OF sort_order ON tree_nodes
                 WHEN (SELECT count(*) FROM narrative_change_transactions WHERE origin='migration') = 10 BEGIN
                     SELECT sum(i) FROM (WITH RECURSIVE n(i) AS
                        (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100000000) SELECT i FROM n);
                 END;",
            )?;
            Ok(())
        })
    })?;
    let before = ws.db(screen)?;
    ws.open()?;
    ws.db(|db| {
        assert_eq!(screen(db)?, before);
        let written = rows(
            db,
            "SELECT id FROM narrative_change_transactions WHERE origin='migration'",
        )?;
        assert_eq!(written.len(), 1);
        db.with_conn(|conn| Ok(conn.execute_batch("DROP TRIGGER long_assignment")?))
    })?;
    let mut written = ws.db(|db| {
        Ok(rows(
            db,
            "SELECT id FROM narrative_change_transactions WHERE origin='migration'",
        )?
        .len())
    })?;
    for _ in 0..10 {
        if written == 100 {
            break;
        }
        ws.open()?;
        assert_eq!(ws.db(screen)?, before);
        let next = ws.db(|db| {
            Ok(rows(
                db,
                "SELECT id FROM narrative_change_transactions WHERE origin='migration'",
            )?
            .len())
        })?;
        assert!(next > written && next <= 100, "{written} -> {next}");
        written = next;
    }
    assert_eq!(written, 100);
    Ok(())
}

#[test]
fn keeps_the_tree_when_the_deadline_passes_before_commit() -> anyhow::Result<()> {
    let ws = Workspace::new()?;
    seed_keys(&ws, &["a1", "a1"])?;
    let before = ws.db(snapshot)?;
    let path = ws.path.join("ws/grimodex.db");
    let repair = |seconds| {
        let limit = std::time::Duration::from_secs(seconds);
        ws.db(|db| tree_order_maintenance::repair_with_budget(db, &path, limit))
    };
    // 書込みと照合が済んだ後、COMMIT の前で期限を過ぎさせる。
    tree_order_maintenance::EXPIRE_BEFORE_COMMIT.set(true);
    repair(5)?;
    assert!(!tree_order_maintenance::EXPIRE_BEFORE_COMMIT.get());
    assert_eq!(ws.db(snapshot)?, before);
    repair(60)?;
    assert_ne!(ws.db(snapshot)?, before);
    Ok(())
}

#[test]
fn assigns_keys_within_adjacent_intervals() -> anyhow::Result<()> {
    for (keys, changed) in [
        (&["a1", "a1", "a11", "a11", "a110"][..], &[1, 2][..]),
        (&["a0", "a1", "a1", "a10"], &[1]),
        (&["a1", "a10", "a10", "a100"], &[]),
        (&["a10", "a10", "a100"], &[]),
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
    for (folders, scenes, equal) in [
        (0, 3000, 0usize),
        (0, 3000, 2),
        (0, 3000, 10),
        (0, 3000, 20),
        (0, 500, 500),
        (0, 3000, 3000),
        (100, 50, 0),
    ] {
        let ws = Workspace::new()?;
        let expected = if folders > 0 {
            folders - 1
        } else {
            equal.saturating_sub(1)
        };
        let original = ws.db(|db| {
            let keys = generate_n_keys_between(None, None, scenes)?;
            for i in 0..folders.max(1) {
                let folder = format!("folder-{i}");
                let parent = (folders > 0).then_some(folder.as_str());
                if parent.is_some() {
                    seed(db, &folder, "folder", None, "a1", RFC)?;
                }
                for (j, key) in keys.iter().enumerate() {
                    let key = if j < equal { "a1" } else { key };
                    seed(db, &format!("scene-{i}-{j}"), "scene", parent, key, RFC)?;
                }
            }
            db.optimize_without_wait()?;
            screen(db)
        })?;
        let mut written = 0;
        for pass in 1.. {
            let start = std::time::Instant::now();
            ws.open()?;
            let elapsed = start.elapsed();
            let total: usize = ws.db(|db| {
                assert_eq!(screen(db)?, original);
                db.with_conn(|conn| {
                    let count: i64 = conn.query_row(
                        "SELECT COUNT(*) FROM tree_nodes WHERE version = 2",
                        [],
                        |row| row.get(0),
                    )?;
                    Ok(usize::try_from(count)?)
                })
            })?;
            println!("folders={folders}, scenes_per_parent={scenes}, equal={equal}, pass={pass}, open={elapsed:?}, updates={total}");
            if total == expected {
                break;
            }
            assert!(total > written && total < expected);
            written = total;
        }
        ws.db(|db| {
            assert!(rows(db, "SELECT 1 FROM tree_nodes GROUP BY project_id, parent_id, sort_order HAVING COUNT(*) > 1")?.is_empty());
            let events = if folders > 0 { expected * (scenes + 1) } else { expected * 2 };
            assert_eq!(rows(db, "SELECT COUNT(*) AS n FROM narrative_change_events e JOIN narrative_change_transactions t ON e.transaction_id = t.id WHERE t.origin = 'migration'")?, [json!({"n":events})]);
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

/// 同じ親に同じ鍵の行が残っている id。
fn unsettled(db: &Database) -> anyhow::Result<Vec<Value>> {
    Ok(rows(
        db,
        "SELECT id FROM tree_nodes n WHERE archived_at IS NULL AND EXISTS (
             SELECT 1 FROM tree_nodes o WHERE o.project_id = n.project_id
                AND o.parent_id IS n.parent_id AND o.sort_order = n.sort_order
                AND o.archived_at IS NULL AND o.id != n.id)
         ORDER BY id",
    )?
    .into_iter()
    .map(|row| row["id"].clone())
    .collect())
}

#[test]
fn skips_only_the_tie_group_holding_an_oversized_row() -> anyhow::Result<()> {
    // 後ろ側の区間へ置く形と、次の鍵との間が無く前側の区間へ置く形。
    for (bound, left) in [
        (None, &["g1", "g2", "g3-big"][..]),
        (Some("a10"), &["g3-big", "g4"]),
    ] {
        let ws = Workspace::new()?;
        ws.db(|db| {
            seed(db, "low", "scene", None, "a0", RFC)?;
            // 同じ鍵の行は id の順に並ぶ。
            for (id, kind) in [
                ("g1", "scene"),
                ("g2", "scene"),
                ("g3-big", "folder"),
                ("g4", "scene"),
            ] {
                seed(db, id, kind, None, "a1", RFC)?;
            }
            if let Some(key) = bound {
                seed(db, "bound", "scene", None, key, RFC)?;
            }
            for id in ["t", "u"] {
                seed(db, id, "scene", None, "a2", RFC)?;
            }
            // 配下の場面が 399 を超えるフォルダは、一行で 500ms の見積りを超える。
            db.with_conn(|conn| {
                Ok(conn.execute_batch(
                    "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<400)
                     INSERT INTO tree_nodes (id, project_id, parent_id, node_type, sort_order)
                     SELECT 'inner-' || i, 'default-project', 'g3-big', 'scene', printf('s%04d', i)
                     FROM n",
                )?)
            })
        })?;
        let original = ws.db(screen)?;
        let mut expected = vec!["low", "g1", "g2", "g3-big", "g4"];
        expected.extend(bound.map(|_| "bound"));
        expected.extend(["t", "u"]);
        assert_eq!(original, expected);
        for _ in 0..10 {
            ws.open()?;
            assert_eq!(ws.db(screen)?, original);
            if ws.db(unsettled)? == left {
                break;
            }
        }
        assert_eq!(ws.db(unsettled)?, left, "{bound:?}");
    }
    Ok(())
}

#[test]
fn continues_a_single_parent_past_one_batch_while_time_remains() -> anyhow::Result<()> {
    let ws = Workspace::new()?;
    ws.db(|db| {
        db.with_conn(|conn| {
            Ok(conn.execute_batch(
                "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<120)
                 INSERT INTO tree_nodes (id, project_id, node_type, sort_order)
                 SELECT 'note-' || i, 'default-project', 'note', 'a1' FROM n",
            )?)
        })
    })?;
    let original = ws.db(screen)?;
    let path = ws.path.join("ws/grimodex.db");
    // 実時間に左右されないよう、期限と見積りの上限を広げて呼ぶ。
    ws.db(|db| {
        tree_order_maintenance::repair_with_budget(db, &path, std::time::Duration::from_secs(60))
    })?;
    assert_eq!(ws.db(screen)?, original);
    assert_eq!(ws.db(unsettled)?, Vec::<Value>::new());
    Ok(())
}

#[test]
fn advances_an_equal_parent_past_one_that_reaches_the_deadline() -> anyhow::Result<()> {
    let ws = Workspace::new()?;
    ws.db(|db| {
        for (folder, order) in [("a-stuck", "a0"), ("b-ok", "a1")] {
            seed(db, folder, "folder", None, order, RFC)?;
            for i in 0..2 {
                let id = format!("{folder}-{i}");
                seed(db, &id, "scene", Some(folder), "a1", RFC)?;
            }
        }
        db.with_conn(|conn| {
            Ok(conn.execute_batch(
                "CREATE TRIGGER stuck BEFORE UPDATE OF sort_order ON tree_nodes
                 WHEN NEW.parent_id = 'a-stuck' BEGIN
                     SELECT sum(i) FROM (WITH RECURSIVE n(i) AS
                        (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100000000) SELECT i FROM n);
                 END",
            )?)
        })
    })?;
    let original = ws.db(screen)?;
    let stuck = [json!("a-stuck-0"), json!("a-stuck-1")];
    // 同順位の親の先頭は開くたびに入れ替わる。
    for _ in 0..30 {
        ws.open()?;
        assert_eq!(ws.db(screen)?, original);
        if ws.db(unsettled)? == stuck {
            break;
        }
    }
    assert_eq!(ws.db(unsettled)?, stuck);
    Ok(())
}
