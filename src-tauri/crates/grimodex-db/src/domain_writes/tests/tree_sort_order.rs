use super::*;
use crate::trash_bin;

pub(super) fn project() -> anyhow::Result<Database> {
    let db = crate::test_support::current_schema_memory()?;
    db.with_conn(|conn| {
        conn.execute("INSERT INTO projects (id, title) VALUES ('p1', 'One')", [])?;
        Ok(())
    })?;
    for (id, kind, key, parent) in [
        ("chapter", "folder", "a0", None),
        ("first", "scene", "a0", Some("chapter")),
        ("second", "scene", "a1", Some("chapter")),
        ("later", "folder", "a1", None),
        ("current", "scene", "a0", Some("later")),
    ] {
        tree_node_create(&db, tree_create_payload(id, kind, key, parent))?;
    }
    Ok(db)
}

pub(super) fn reading(db: &Database) -> anyhow::Result<Vec<String>> {
    db.with_conn(|conn| {
        crate::narrative_extraction::related_past_scene_ids(conn, "p1", "current", "reading")
    })
}

fn trash(db: &Database, kind: &str, item: Value) -> anyhow::Result<()> {
    trash_bin::create(
        db,
        serde_json::from_value(json!({
            "id": "item", "projectId": "p1", "kind": "structure-item", "subKind": kind,
            "originSceneId": null, "originCodexId": null, "previewText": "x", "previewMeta": null,
            "payload": item.to_string(), "charCount": 0, "isInteresting": true,
            "deletedAt": "2026-08-13T00:00:00Z"
        }))?,
    )?;
    Ok(())
}

fn restore(db: &Database) -> anyhow::Result<String> {
    let request = serde_json::from_value(json!({
        "requestId": "restore", "sessionId": "tree-session", "projectId": "p1", "itemId": "item"
    }))?;
    Ok(trash_bin::restore(db, request)?.new_id)
}

#[test]
fn restored_scene_has_a_distinct_reading_position() -> anyhow::Result<()> {
    let db = project()?;
    assert_eq!(reading(&db)?, ["first", "second"]);
    tree_node_delete(&db, tree_delete_payload("second"))?;
    trash(
        &db,
        "scene",
        json!({
            "originalId": "second", "title": "Second", "body": "{\"type\":\"doc\",\"content\":[]}",
            "beats": "[]", "povCharacterId": null, "folderHintId": "chapter", "folderHintName": null,
            "metadata": { "synopsis": "s", "status": "draft", "nodeType": "scene",
                "locationId": null, "sortOrder": "a1", "storyTimeOrder": null, "storyTimeLabel": null },
            "charCount": 0
        }),
    )?;
    tree_node_create(
        &db,
        tree_create_payload("new", "scene", "a1", Some("chapter")),
    )?;
    let restored = restore(&db)?;
    assert_eq!(reading(&db)?, ["first", "new", &restored]);
    Ok(())
}

fn node(db: &Database, id: &str) -> anyhow::Result<Value> {
    db.with_conn(|conn| select_tree_node(conn, "p1", id))
}

fn canonical(db: &Database, event: &str) -> anyhow::Result<Value> {
    db.with_conn(|conn| {
        let payload: String = conn.query_row(
            "SELECT payload FROM change_events WHERE event_uid = ?1",
            [event],
            |row| row.get(0),
        )?;
        Ok(serde_json::from_str(&payload)?)
    })
}

#[test]
fn restored_chapter_uses_the_next_root_position() -> anyhow::Result<()> {
    let db = project()?;
    trash(
        &db,
        "grid-chapter",
        json!({
            "originalId": "old", "title": "Restored", "sortOrder": "a0"
        }),
    )?;
    let restored = restore(&db)?;
    assert_eq!(node(&db, &restored)?["sortOrder"], "a0V");
    assert_eq!(reading(&db)?, ["first", "second"]);
    Ok(())
}

#[test]
fn mount_and_filename_keys_use_live_sibling_order() -> anyhow::Result<()> {
    let db = project()?;
    tree_node_create(&db, tree_create_payload("tail", "folder", "a3", None))?;
    let mut mount = tree_create_payload("mount", "folder", "a3", None);
    mount.source_uri = Some("external-root://r".into());
    mount.canonical_payload = Some(json!({"sortOrder":"a3", "title":"mount"}));
    let created = tree_node_create(&db, mount.clone())?;
    assert_eq!(created["sortOrder"], "a4");
    assert_eq!(canonical(&db, &mount.event_uid)?["sortOrder"], "a4");
    assert_eq!(tree_node_create(&db, mount)?, created);
    for (id, key, expected) in [
        ("other", "a0", "a0"),
        ("name", "file.md", "file.md"),
        ("same", "file.md", "file.md1"),
        ("prefix", "a1", "a1"),
        ("bound", "a10", "a10"),
        ("private", "\u{e000}.md", "\u{e000}.md"),
        ("astral", "😀.md", "😀.md"),
        ("extra", "a1", "\u{e000}.md1"),
    ] {
        let mut payload = tree_create_payload(id, "scene", key, Some("mount"));
        payload.source_uri = Some(format!("external-root://r/{id}.md"));
        assert_eq!(tree_node_create(&db, payload)?["sortOrder"], expected);
    }
    reading(&db)?;
    Ok(())
}

#[test]
fn tree_order_places_filename_after_siblings() -> anyhow::Result<()> {
    let db = project()?;
    let keys = ["chapter2", "chapter2.md", "chapter9.md"];
    for key in keys {
        tree_node_create(&db, tree_create_payload(key, "folder", key, None))?;
    }
    let row = tree_node_create(
        &db,
        tree_create_payload("extra", "folder", "chapter2", None),
    )?;
    let assigned = row["sortOrder"].as_str().unwrap();
    assert!(keys
        .iter()
        .all(|key| key.encode_utf16().lt(assigned.encode_utf16())));
    Ok(())
}

#[test]
fn tree_order_extends_a_long_fraction_in_the_same_interval() {
    let lower = format!("a1{}", "z".repeat(32_768));
    assert_eq!(
        tree_order_in_gap(Some(&lower), Some("a2")),
        Some(format!("{lower}V"))
    );
}

#[test]
fn tree_order_assigns_equal_keys_in_input_order() -> anyhow::Result<()> {
    let targets = [("z", "a1"), ("y", "a1"), ("x", "a1"), ("w", "a2")].map(|(id, sort_order)| {
        TreeOrderTarget {
            id,
            parent_id: None,
            sort_order,
        }
    });
    let changes = adjusted_tree_orders(&targets, |_| Ok(HashSet::new()))?;
    assert_eq!(changes.len(), 2);
    assert!(
        "a1" < changes["y"].as_str() && changes["y"] < changes["x"] && changes["x"].as_str() < "a2"
    );
    Ok(())
}

#[test]
fn batch_order_reserves_requested_and_assigned_keys() -> anyhow::Result<()> {
    let targets = [
        ("first", "a1"),
        ("next", "a1"),
        ("last", "a1"),
        ("bound", "a10"),
    ]
    .map(|(id, sort_order)| TreeOrderTarget {
        id,
        parent_id: None,
        sort_order,
    });
    let changes = adjusted_tree_orders(&targets, |_| Ok(HashSet::new()))?;
    assert_eq!(json!(changes), json!({"next":"a2", "last":"a3"}));
    let used = HashSet::from([String::from("a1"), String::from("a101")]);
    let between = free_tree_order("a1", &used);
    validate_order_key(&between)?;
    assert!("a1" < between.as_str() && between.as_str() < "a101");
    Ok(())
}

#[test]
fn unchanged_placement_keeps_the_existing_key() -> anyhow::Result<()> {
    let db = fixture();
    let request = patch(
        "moved",
        json!({"parentId":null, "sortOrder":"a0", "archivedAt":null}),
        Some(0),
        "2099-01-01T00:00:00Z",
    );
    assert_eq!(tree_node_patch(&db, request)?["sortOrder"], "a0");
    Ok(())
}

fn scope_version(db: &Database, id: &str) -> anyhow::Result<i64> {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT version FROM narrative_scene_scope_bindings WHERE project_id = 'p1' AND scene_id = ?1",
            [id],
            |row| row.get(0),
        )?)
    })
}

fn patch(id: &str, fields: Value, version: Option<i64>, time: &str) -> TreeNodePatchPayload {
    tree_patch_payload(id, fields.as_object().unwrap().clone(), version, time)
}

#[test]
fn parent_patch_records_the_written_scene_order() -> anyhow::Result<()> {
    let db = project()?;
    let version = scope_version(&db, "first")?;
    let before = node(&db, "first")?;
    let time = before["updatedAt"].as_str().unwrap();
    let mut request = patch("first", json!({"parentId":"later"}), None, time);
    request.canonical_payload = Some(json!({
        "fields":["parentId"], "before":{"parentId":"chapter"}, "after":{"parentId":"later"}
    }));
    let row = tree_node_patch(&db, request.clone())?;
    assert_eq!(row["sortOrder"], "a1");
    assert_eq!(row["version"], before["version"]);
    assert!(
        chrono::DateTime::parse_from_rfc3339(row["updatedAt"].as_str().unwrap())?
            > chrono::DateTime::parse_from_rfc3339(time)?
    );
    assert_eq!(scope_version(&db, "first")?, version + 1);
    assert_eq!(
        canonical(&db, &request.event_uid)?,
        json!({
            "fields":["parentId", "sortOrder"],
            "before":{"parentId":"chapter", "sortOrder":"a0"},
            "after":{"parentId":"later", "sortOrder":"a1"}
        })
    );
    db.with_conn(|conn| {
        let paths: String = conn.query_row(
            "SELECT event.changed_paths_json FROM narrative_change_events event
               JOIN narrative_change_transactions tx ON tx.id = event.transaction_id
              WHERE tx.request_id = ?1 AND event.changed_paths_json LIKE '%/parentId%'",
            [&request.request_id],
            |row| row.get(0),
        )?;
        assert_eq!(
            serde_json::from_str::<Value>(&paths)?,
            json!(["/parentId", "/sortOrder"])
        );
        let owner: String = conn.query_row(
            "SELECT owner_kind FROM narrative_field_authority WHERE project_id = 'p1'
               AND entity_kind = 'scene' AND entity_id = 'first' AND field_path = '/sortOrder'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(owner, "human");
        Ok(())
    })?;
    assert_eq!(tree_node_patch(&db, request)?, row);
    let next = patch(
        "first",
        json!({"title":"Edited"}),
        Some(0),
        "2099-01-01T00:00:00Z",
    );
    assert_eq!(tree_node_patch(&db, next)?["version"], 1);
    assert_eq!(reading(&db)?, ["second"]);
    Ok(())
}

#[test]
fn order_patch_checks_version_and_advances_descendant_scope() -> anyhow::Result<()> {
    let db = project()?;
    let version = scope_version(&db, "first")?;
    let mut request = patch(
        "chapter",
        json!({"sortOrder":"a1"}),
        Some(1),
        "2099-01-01T00:00:00Z",
    );
    assert!(tree_node_patch(&db, request.clone())
        .unwrap_err()
        .to_string()
        .contains("TREE_NODE_VERSION_MISMATCH"));
    assert_eq!(scope_version(&db, "first")?, version);
    request.base_version = Some(0);
    let row = tree_node_patch(&db, request)?;
    assert_eq!(row["sortOrder"], "a2");
    assert_eq!(row["version"], 1);
    assert_eq!(scope_version(&db, "first")?, version + 1);
    assert_eq!(scope_version(&db, "second")?, version + 1);
    assert!(reading(&db)?.is_empty());
    Ok(())
}

#[test]
fn archive_patch_reserves_a_key_only_for_live_rows() -> anyhow::Result<()> {
    let db = project()?;
    let archive = patch(
        "second",
        json!({"archivedAt":"now"}),
        Some(0),
        "2099-01-01T00:00:00Z",
    );
    tree_node_patch(&db, archive)?;
    let created = tree_node_create(
        &db,
        tree_create_payload("other", "scene", "a1", Some("chapter")),
    )?;
    assert_eq!(created["sortOrder"], "a1");
    let edit = patch(
        "second",
        json!({"title":"Archived"}),
        Some(1),
        "2099-01-02T00:00:00Z",
    );
    assert_eq!(tree_node_patch(&db, edit)?["sortOrder"], "a1");
    let activate = patch(
        "second",
        json!({"archivedAt":null}),
        Some(2),
        "2099-01-03T00:00:00Z",
    );
    assert_eq!(tree_node_patch(&db, activate)?["sortOrder"], "a2");
    assert_eq!(reading(&db)?, ["first", "other", "second"]);
    Ok(())
}
