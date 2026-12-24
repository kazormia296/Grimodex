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
    for payload in [mixed, partial, scene, nested] {
        assert!(apply(&db, payload).is_err());
    }
    assert!(tree_node_patch(&db, detach()).is_err());
    let mut ai = detach();
    ai.origin = NarrativeChangeOrigin::AiApply;
    assert!(tree_node_patch(&db, ai).is_err());
    apply(&db, detach()).unwrap();
}

#[test]
fn mount_detach_setting_trigger_aborts_rows_history_feed_and_receipt() {
    let db = mounted("A");
    db.with_conn(|conn| {
        conn.execute_batch(
            "CREATE TEMP TRIGGER abort_detach BEFORE UPDATE ON project_settings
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
        conn.execute_batch("DROP TRIGGER abort_detach")?;
        Ok(())
    })
    .unwrap();
    apply(&db, detach()).unwrap();
}
