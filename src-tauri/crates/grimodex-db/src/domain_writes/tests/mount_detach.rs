use super::*;

const NOW: &str = "2026-12-01T00:00:00.000Z";

fn mounted(id: &str) -> Database {
    let db = fixture();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO project_settings(project_id, key, value)
             VALUES ('p1','external.roots',?1), ('p2','external.roots',?1)",
            [json!([{"id": id}, {"id":"AB", "extra":true}]).to_string()],
        )?;
        conn.execute(
            "UPDATE tree_nodes SET source_uri = 'external-root://' || ?1 || '/' ||
               CASE id WHEN 'root' THEN '.mount' ELSE 'a%_.md' END,
               source_mtime = 'time', archived_at = 'archived', version = 4, updated_at = ?2",
            params![id, NOW],
        )?;
        conn.execute_batch(
            "UPDATE tree_nodes SET parent_id = 'root' WHERE id = 'moved';
             INSERT INTO tree_nodes(id, project_id, node_type, source_uri) VALUES
             ('other', 'p1', 'folder', 'external-root://AB/.mount'),
             ('similar', 'p1', 'folder', 'external-root://AXY/.mount'),
             ('lower', 'p1', 'folder', 'external-root://a/.mount');",
        )?;
        Ok(())
    })
    .unwrap();
    db
}

fn detach() -> TreeNodePatchPayload {
    let patch = json!({"sourceUri":null, "sourceMtime":null, "archivedAt":null});
    let mut payload = tree_patch_payload("root", patch.as_object().unwrap().clone(), None, NOW);
    payload.canonical_payload = Some(json!({"before":{"sourceUri":"external-root://AB/.mount"}}));
    payload
}

fn human(payload: &TreeNodePatchPayload) -> RendererCanonicalWriteContext {
    serde_json::from_value(json!({
        "requestId":payload.request_id, "eventUid":payload.event_uid,
        "origin":"human", "authorityRoute":"human-direct", "caller":"human-ui",
        "controls":["runtime-policy","actor-context","typed-writer","occ","change-event","change-feed"]
    }))
    .unwrap()
}

fn apply(db: &Database, payload: TreeNodePatchPayload) -> anyhow::Result<Value> {
    let context = human(&payload);
    tree_node_patch_with_authority(db, payload, Some(context))
}

const INVALID: &str = "Invalid mount detach patch";
const NOT_FOUND: &str = "Mount folder not found";

fn assert_refused(label: &str, result: anyhow::Result<Value>, message: &str) {
    let error = result.expect_err(label);
    assert_eq!(error.to_string(), message, "{label}: {error:#}");
}

/// 配置と結び付きの 5 欄。
fn placement(node_id: &str) -> TreeNodePatchPayload {
    let mut payload = detach();
    payload.node_id = node_id.into();
    payload.patch.insert("parentId".into(), Value::Null);
    payload.patch.insert("sortOrder".into(), json!("a5"));
    payload
}

#[test]
fn mount_detach_matches_literal_root_and_project_with_ordinary_metadata_history() {
    for id in ["A", "A%_"] {
        let db = mounted(id);
        let result = apply(&db, detach()).unwrap();
        assert_eq!(result["id"], "root");
        assert_eq!(apply(&db, detach()).unwrap(), result);
        db.with_conn(|conn| {
            for node in ["root", "moved", "created-parent"] {
                let row = select_tree_node(conn, "p1", node)?;
                for key in ["sourceUri", "sourceMtime", "archivedAt"] {
                    assert_eq!(row[key], Value::Null, "{node}.{key}");
                }
                assert_eq!(row["version"], 4);
                if node == "moved" {
                    assert!(parse_updated_at_instant(row["updatedAt"].as_str().unwrap()) > parse_updated_at_instant(NOW));
                }
            }
            for node in ["other", "similar", "lower"] {
                assert!(select_tree_node(conn, "p1", node)?["sourceUri"].is_string());
            }
            assert_eq!(select_tree_node(conn, "p2", "foreign-node")?["archivedAt"], "archived");
            let settings = |project| -> anyhow::Result<Value> {
                let value: String = conn.query_row("SELECT value FROM project_settings WHERE project_id=?1 AND key='external.roots'", [project], |r| r.get(0))?;
                Ok(serde_json::from_str(&value)?)
            };
            assert_eq!(settings("p1")?, json!([{"id":"AB", "extra":true}]));
            assert_eq!(settings("p2")?[0]["id"], id);
            let count: i64 = conn.query_row(
                "SELECT count(*) FROM undo_journal j JOIN change_events c ON c.event_uid=j.change_event_uid
                 JOIN narrative_change_transactions t ON t.source_change_event_uid=c.event_uid
                 WHERE c.op_type='tree.node.patch' AND j.entity_id=c.entity_id
                   AND json_extract(c.payload,'$.before.sourceUri')=json_extract(j.before_json,'$.sourceUri')
                   AND json_extract(j.after_json,'$.sourceUri') IS NULL AND j.base_version=4 AND j.result_version=4",
                [], |r| r.get(0))?;
            assert_eq!(count, 3);
            Ok(())
        }).unwrap();
    }
}

#[test]
fn mount_detach_assigns_distinct_keys_in_display_order_per_parent() {
    let db = mounted("A");
    db.with_conn(|conn| {
        conn.execute_batch(
            "UPDATE tree_nodes SET sort_order='a.md' WHERE id='moved';
             INSERT INTO tree_nodes(id, project_id, node_type, parent_id, sort_order, source_uri) VALUES
             ('case', 'p1', 'scene', 'root', 'a.md', 'external-root://A/A.md'),
             ('local', 'p1', 'scene', 'root', 'a0', NULL),
             ('last', 'p1', 'scene', 'root', 'z.md', 'external-root://A/z.md'),
             ('deep', 'p1', 'scene', 'created-parent', 'z.md', 'external-root://A/sub/z.md');",
        )?;
        for id in ["case", "local", "last", "deep"] {
            crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
                conn,
                "p1",
                id,
                NOW,
                crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
            )?;
        }
        Ok(())
    })
    .unwrap();
    apply(&db, detach()).unwrap();
    db.with_conn(|conn| {
        let key = |id| -> anyhow::Result<String> {
            Ok(select_tree_node(conn, "p1", id)?["sortOrder"]
                .as_str()
                .unwrap()
                .to_owned())
        };
        let first = key("moved")?;
        let second = key("case")?;
        let last = key("last")?;
        assert_eq!(key("local")?, "a0");
        assert_eq!(key("deep")?, "a0");
        assert!(first < second && second.as_str() < "a0" && last.as_str() > "a0");
        tree_generate_key_between(Some(&first), Some(&second))?;
        tree_generate_key_between(Some(&last), None)?;
        let audit: String = conn.query_row(
            "SELECT payload FROM change_events WHERE entity_id='moved'",
            [],
            |row| row.get(0),
        )?;
        let event: Value = serde_json::from_str(&audit)?;
        assert_eq!(event["before"]["sortOrder"], "a.md");
        assert_eq!(event["after"]["sortOrder"], first);
        Ok(())
    })
    .unwrap();
}

#[test]
fn mount_detach_gives_the_marker_a_key_of_its_own_in_one_write() {
    let db = mounted("A");
    db.with_conn(|conn| {
        conn.execute_batch(
            "UPDATE tree_nodes SET sort_order='a1' WHERE id='root';
             INSERT INTO tree_nodes(id, project_id, node_type, sort_order) VALUES
             ('beside', 'p1', 'folder', 'a1'), ('next', 'p1', 'folder', 'a2');",
        )?;
        Ok(())
    })
    .unwrap();
    let result = apply(&db, detach()).unwrap();
    db.with_conn(|conn| {
        let key = |id| -> anyhow::Result<String> {
            Ok(select_tree_node(conn, "p1", id)?["sortOrder"]
                .as_str()
                .unwrap()
                .to_owned())
        };
        let marker = key("root")?;
        assert_eq!(key("beside")?, "a1");
        assert_eq!(key("next")?, "a2");
        assert_ne!(marker, "a1");
        assert_ne!(marker, "a2");
        assert_eq!(result["sortOrder"], marker);
        let writes: i64 = conn.query_row(
            "SELECT count(*) FROM undo_journal WHERE entity_id='root'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(writes, 1);
        Ok(())
    })
    .unwrap();
}

#[test]
fn mount_detach_restores_a_revision_with_tasks_and_image_and_indexes_text() {
    use crate::revision_restore::{restore_scene_revision, RestoreSceneRevisionPayload};
    let db = mounted("A");
    let doc = json!({"type":"doc", "content":[
        {"type":"taskList", "content":[{"type":"taskItem", "attrs":{"checked":true},
            "content":[{"type":"paragraph", "content":[{"type":"text", "text":"draft"}]}]}]},
        {"type":"paragraph", "content":[{"type":"image", "attrs":{"src":"page.png"}},
            {"type":"text", "text":"caption"}]}
    ]})
    .to_string();
    let head = doc.replace("draft", "notes");
    db.with_conn(|conn| {
        conn.execute("UPDATE tree_nodes SET content=?1 WHERE id='moved'", [&head])?;
        conn.execute(
            "INSERT INTO content_versions(id,entity_type,entity_id,content,version_number,snapshot_type)
             VALUES('tasks','scene','moved',?1,1,'manual')", [&doc],
        )?;
        Ok(())
    }).unwrap();
    apply(&db, detach()).unwrap();
    let result = restore_scene_revision(
        &db,
        RestoreSceneRevisionPayload {
            request_id: "restore".into(),
            session_id: "session".into(),
            project_id: "p1".into(),
            entity_type: "scene".into(),
            entity_id: "moved".into(),
            revision_id: "tasks".into(),
            content: doc.clone(),
            current_content: head.clone(),
            expected_version: 4,
            char_count: 12,
            placed_beat_preview: None,
        },
    )
    .unwrap();
    db.with_conn(|conn| {
        let safety: String = conn.query_row(
            "SELECT content FROM content_versions WHERE id=?1", [&result.safety_revision_id],
            |row| row.get(0),
        )?;
        assert_eq!(safety, head);
        let found: String = conn.query_row(
            "SELECT n.content FROM tree_nodes n JOIN tree_nodes_fts f ON n.rowid=f.rowid
             WHERE n.id='moved' AND n.source_uri IS NULL AND tree_nodes_fts MATCH 'draft AND caption'",
            [], |row| row.get(0),
        )?;
        assert_eq!(found, doc);
        Ok(())
    }).unwrap();
}

fn add_stickies(db: &Database) {
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO editor_stickies(id,project_id,tree_node_id,document_key,version,body) VALUES
             ('file','p1','moved','tree:file:moved',7,'one'),
             ('db','p1','moved','tree:database:moved',4,'two'),
             ('else','p2','foreign-node','tree:file:foreign-node',2,'three');
             CREATE TEMP TRIGGER keep_stickies BEFORE DELETE ON editor_stickies
             BEGIN SELECT RAISE(ABORT, 'keep sticky'); END;",
        )?;
        Ok(())
    }).unwrap();
}

#[test]
fn mount_detach_joins_stickies_in_place_for_this_project() {
    let db = mounted("A");
    add_stickies(&db);
    apply(&db, detach()).unwrap();
    let list = |project: &str, key: &str| {
        crate::editor_stickies::list(&db, project.into(), key.into()).unwrap()
    };
    let entries = list("p1", "tree:database:moved");
    assert_eq!(entries.len(), 2);
    let moved = entries.iter().find(|entry| entry.id == "file").unwrap();
    assert_eq!(moved.body, "one");
    assert_eq!(moved.version, 7);
    assert!(list("p1", "tree:file:moved").is_empty());
    assert_eq!(list("p2", "tree:file:foreign-node").len(), 1);
}

#[test]
fn mount_detach_requires_human_marker_and_only_the_three_nulls() {
    let db = mounted("A");
    let mut mixed = detach();
    mixed.patch.insert("title".into(), json!("Title"));
    let mut partial = detach();
    partial.patch.remove("archivedAt");
    let mut scene = detach();
    scene.node_id = "moved".into();
    let mut nested = detach();
    nested.node_id = "created-parent".into();
    db.with_conn(|conn| {
        conn.execute("UPDATE tree_nodes SET source_uri='external-root://A/dir/.mount' WHERE id='created-parent'", [])?;
        Ok(())
    }).unwrap();
    assert_refused("marker with title", apply(&db, mixed), INVALID);
    assert_refused("two fields", apply(&db, partial), INVALID);
    assert_refused("scene", apply(&db, scene), NOT_FOUND);
    assert_refused("nested marker name", apply(&db, nested), NOT_FOUND);
    assert_refused("no context", tree_node_patch(&db, detach()), INVALID);
    let mut ai = detach();
    ai.origin = NarrativeChangeOrigin::AiApply;
    assert_refused("ai origin", tree_node_patch(&db, ai), INVALID);
    apply(&db, detach()).unwrap();
}

#[test]
fn mount_detach_accepts_only_the_five_placement_fields_on_other_rows() {
    let db = mounted("A");
    add_stickies(&db);
    let snapshot = || {
        db.with_conn(|conn| {
            let mut statement = conn.prepare(
                "SELECT id, document_key, version, body FROM editor_stickies ORDER BY id",
            )?;
            let stickies = statement
                .query_map([], |row| {
                    Ok(json!([
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, String>(3)?
                    ]))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok((
                select_tree_node(conn, "p1", "moved")?,
                select_tree_node(conn, "p1", "root")?,
                stickies,
            ))
        })
        .unwrap()
    };
    let before = snapshot();

    assert_refused(
        "five fields on the marker",
        apply(&db, placement("root")),
        INVALID,
    );
    for node in ["moved", "root"] {
        let mut titled = placement(node);
        titled.patch.insert("title".into(), json!("Title"));
        assert_refused("five fields and title", apply(&db, titled), INVALID);
        let mut bare = placement(node);
        bare.patch.retain(|key, _| key == "sourceUri");
        assert_refused("sourceUri only", apply(&db, bare), INVALID);
    }
    for key in ["parentId", "sortOrder", "archivedAt", "sourceMtime"] {
        let mut missing = placement("moved");
        missing.patch.remove(key);
        assert_refused(key, apply(&db, missing), INVALID);
        // 欄の数が同じでも、別の欄は代わりにならない。
        let mut swapped = placement("moved");
        swapped.patch.remove(key);
        swapped.patch.insert("title".into(), json!("Title"));
        assert_refused(key, apply(&db, swapped), INVALID);
    }
    let mut bumped = placement("moved");
    bumped.bump_version = true;
    assert_refused("bumpVersion", apply(&db, bumped), INVALID);
    let mut based = placement("moved");
    based.base_version = Some(4);
    assert_refused("baseVersion", apply(&db, based), INVALID);
    assert_refused(
        "no context",
        tree_node_patch(&db, placement("moved")),
        INVALID,
    );
    let mut ai = placement("moved");
    ai.origin = NarrativeChangeOrigin::AiApply;
    assert_refused("ai origin", tree_node_patch(&db, ai), INVALID);
    let mut imported = placement("moved");
    imported.origin = NarrativeChangeOrigin::Import;
    let context = serde_json::from_value(json!({
        "requestId":imported.request_id, "eventUid":imported.event_uid,
        "origin":"import", "authorityRoute":"import-apply", "caller":"import-session",
        "controls":["import-policy","source-package-evidence","typed-writer","occ","change-event","change-feed"]
    }))
    .unwrap();
    assert_refused(
        "import route",
        tree_node_patch_with_authority(&db, imported, Some(context)),
        INVALID,
    );
    assert_eq!(snapshot(), before);

    apply(&db, placement("moved")).unwrap();
    db.with_conn(|conn| {
        let row = select_tree_node(conn, "p1", "moved")?;
        for key in ["parentId", "sourceUri", "sourceMtime", "archivedAt"] {
            assert_eq!(row[key], Value::Null, "{key}");
        }
        assert_eq!(row["sortOrder"], "a5");
        assert_eq!(
            select_tree_node(conn, "p1", "root")?["sourceUri"],
            "external-root://A/.mount"
        );
        let settings: String = conn.query_row(
            "SELECT value FROM project_settings WHERE project_id='p1' AND key='external.roots'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(serde_json::from_str::<Value>(&settings)?[0]["id"], "A");
        Ok(())
    })
    .unwrap();
    let list = |project: &str, key: &str| {
        crate::editor_stickies::list(&db, project.into(), key.into()).unwrap()
    };
    let entries = list("p1", "tree:database:moved");
    assert_eq!(entries.len(), 2);
    let moved = entries.iter().find(|entry| entry.id == "file").unwrap();
    assert_eq!(moved.body, "one");
    assert_eq!(moved.version, 7);
    assert!(list("p1", "tree:file:moved").is_empty());
    assert_eq!(list("p2", "tree:file:foreign-node").len(), 1);
}

#[test]
fn mount_detach_placement_patch_and_stickies_share_one_transaction() {
    let db = mounted("A");
    add_stickies(&db);
    db.with_conn(|conn| {
        conn.execute_batch(
            "CREATE TEMP TRIGGER abort_sticky BEFORE UPDATE ON editor_stickies
             BEGIN SELECT RAISE(ABORT, 'sticky busy'); END;",
        )?;
        Ok(())
    })
    .unwrap();
    let error = apply(&db, placement("moved")).unwrap_err();
    assert!(error.to_string().contains("sticky busy"), "{error:#}");
    db.with_conn(|conn| {
        let row = select_tree_node(conn, "p1", "moved")?;
        assert!(row["sourceUri"].is_string());
        assert_eq!(row["archivedAt"], "archived");
        for table in ["change_events", "undo_journal", "idempotency_requests"] {
            assert_eq!(
                conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r
                    .get::<_, i64>(0))?,
                0,
                "{table}"
            );
        }
        Ok(())
    })
    .unwrap();
}

/// 5 欄の形は配置の値をそのまま書く。同じ親の行と同じ鍵でも調整しない。
#[test]
fn mount_detach_placement_writes_a_key_that_a_sibling_has() {
    let db = mounted("A");
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO tree_nodes(id, project_id, node_type, sort_order)
             VALUES ('beside', 'p1', 'folder', 'a5')",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    apply(&db, placement("moved")).unwrap();
    db.with_conn(|conn| {
        for id in ["moved", "beside"] {
            let row = select_tree_node(conn, "p1", id)?;
            for key in ["parentId", "archivedAt"] {
                assert_eq!(row[key], Value::Null, "{id}.{key}");
            }
            assert_eq!(row["sortOrder"], "a5", "{id}");
        }
        Ok(())
    })
    .unwrap();
}

#[test]
fn mount_detach_setting_trigger_aborts_rows_history_feed_and_receipt() {
    let db = mounted("A");
    add_stickies(&db);
    db.with_conn(|conn| {
        conn.execute_batch(
            "UPDATE tree_nodes SET sort_order='one.md' WHERE id='moved';
             CREATE TEMP TRIGGER abort_detach BEFORE UPDATE ON project_settings
             WHEN OLD.key='external.roots' AND (SELECT COUNT(*) FROM undo_journal)=3
             BEGIN SELECT RAISE(ABORT, 'setting busy'); END;",
        )?;
        Ok(())
    })
    .unwrap();
    let error = apply(&db, detach()).unwrap_err();
    assert!(error.to_string().contains("setting busy"), "{error:#}");
    db.with_conn(|conn| {
        for table in [
            "change_events",
            "narrative_change_transactions",
            "narrative_change_events",
            "undo_journal",
            "idempotency_requests",
        ] {
            assert_eq!(
                conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r
                    .get::<_, i64>(0))?,
                0
            );
        }
        for node in ["root", "moved", "created-parent"] {
            let row = select_tree_node(conn, "p1", node)?;
            assert!(row["sourceUri"].is_string());
            assert_eq!(row["archivedAt"], "archived");
            assert_eq!(row["sourceMtime"], "time");
            assert_eq!(row["updatedAt"], NOW);
        }
        assert_eq!(
            select_tree_node(conn, "p1", "moved")?["sortOrder"],
            "one.md"
        );
        let key: String = conn.query_row(
            "SELECT document_key FROM editor_stickies WHERE id='file'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(key, "tree:file:moved");
        conn.execute_batch("DROP TRIGGER abort_detach")?;
        Ok(())
    })
    .unwrap();
    apply(&db, detach()).unwrap();
}

/// 5 欄の形でも、結び付きの欄は null に限る。
fn assert_placement_value_refused(key: &str, value: &str) {
    let db = mounted("A");
    let row = || {
        db.with_conn(|conn| select_tree_node(conn, "p1", "moved"))
            .unwrap()
    };
    let before = row();
    let mut payload = placement("moved");
    payload.patch.insert(key.into(), json!(value));
    assert_refused(key, apply(&db, payload), INVALID);
    assert_eq!(row(), before);
}

#[test]
fn mount_detach_placement_refuses_an_archived_at_value() {
    assert_placement_value_refused("archivedAt", NOW);
}

#[test]
fn mount_detach_placement_refuses_a_source_mtime_value() {
    assert_placement_value_refused("sourceMtime", "time");
}

#[test]
fn mount_detach_placement_refuses_an_empty_source_uri() {
    assert_placement_value_refused("sourceUri", "");
}

#[test]
fn mount_detach_refuses_an_empty_source_uri_in_any_shape() {
    let db = mounted("A");
    for node in ["moved", "root"] {
        let row = || {
            db.with_conn(|conn| select_tree_node(conn, "p1", node))
                .unwrap()
        };
        let before = row();
        let mut bare = placement(node);
        bare.patch.retain(|key, _| key == "sourceUri");
        bare.patch.insert("sourceUri".into(), json!(""));
        assert_refused(node, apply(&db, bare), INVALID);
        assert_eq!(row(), before);
    }
}
