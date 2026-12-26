use super::*;
use crate::domain_writes::{
    tree_node_create, tree_node_delete, TreeNodeCreatePayload, TreeNodeDeletePayload,
};
use crate::narrative_extraction::{
    change_feed::NarrativeChangeOrigin, read_narrative_scene_scope, update_narrative_scene_scope,
    NarrativeSceneScopeUpdatePayload, NarrativeSceneScopeUpdateV1,
};
use grimodex_core::narrative_scene_scope::NarrativeSceneScopeBindingV1;

fn delete(db: &Database, id: &str) -> Result<Value> {
    let result = tree_node_delete(
        db,
        TreeNodeDeletePayload {
            project_id: PROJECT.into(),
            request_id: format!("delete-{id}"),
            session_id: "session".into(),
            event_uid: format!("event-delete-{id}"),
            origin: NarrativeChangeOrigin::Human,
            original_transaction_id: None,
            undo_journal_id: None,
            node_id: id.into(),
            canonical_payload: None,
        },
    )?;
    Ok(result.get("__writeReceipt").cloned().unwrap_or(result))
}

/// Creates the node again under its old id: as the undo of a delete when a
/// receipt is given, otherwise as a new forward creation.
fn create(db: &Database, id: &str, receipt: Option<Value>, parent: Option<&str>) -> Result<()> {
    let undone = |key: &str| {
        receipt
            .as_ref()
            .map(|receipt| receipt[key].as_str().unwrap().to_owned())
    };
    tree_node_create(
        db,
        TreeNodeCreatePayload {
            id: id.into(),
            project_id: PROJECT.into(),
            request_id: format!("create-{id}"),
            session_id: "session".into(),
            event_uid: format!("event-create-{id}"),
            origin: if receipt.is_some() {
                NarrativeChangeOrigin::Undo
            } else {
                NarrativeChangeOrigin::Human
            },
            original_transaction_id: undone("maintenanceTransactionId"),
            undo_journal_id: undone("undoJournalId"),
            parent_id: parent.map(String::from),
            node_type: if parent.is_some() { "scene" } else { "folder" }.into(),
            title: id.into(),
            sort_order: "a0".into(),
            synopsis: None,
            status: None,
            source_uri: None,
            source_mtime: None,
            content: Some("{}".into()),
            canonical_payload: None,
        },
    )?;
    Ok(())
}

fn retired(db: &Database, revision: &Value) -> Result<()> {
    for scene in ["a3-source", "nir1", "a3-future"] {
        assert!(!disclosed(db, revision, scene)?);
    }
    let item = row(db)?;
    assert_eq!(item["status"], "needsReview");
    assert_eq!(item["currentScenes"], json!([]));
    Ok(())
}

fn unavailable_reason(db: &Database, revision: &Value) -> Result<String> {
    let read = db.with_read_transaction(|c| {
        read_nir1_entity_relation_revision(c, PROJECT, revision["revisionId"].as_str().unwrap())
    })?;
    match read {
        Nir1EntityRelationRevisionRead::Unavailable { reason } => Ok(reason),
        _ => anyhow::bail!("the Revision is still available"),
    }
}

/// Tree rows recorded with the latest Scene Scope generation of `a3-source`.
fn recorded_placement(db: &Database) -> Result<Vec<(String, String)>> {
    db.with_conn(|c| {
        let mut query = c.prepare(
            "SELECT json_extract(object_key_json,'$.kind'), changed_paths_json
               FROM narrative_change_events
              WHERE json_extract(object_key_json,'$.kind') IN ('scene','component')
                AND transaction_id=(SELECT transaction_id FROM narrative_change_events
                     WHERE json_extract(object_key_json,'$.kind')='scene-scope'
                       AND json_extract(object_key_json,'$.sceneId')='a3-source'
                     ORDER BY after_version DESC LIMIT 1)",
        )?;
        let rows = query.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    })
}

fn scope_binding(db: &Database, scene: &str) -> Result<NarrativeSceneScopeBindingV1> {
    db.with_read_transaction(|c| Ok(read_narrative_scene_scope(c, PROJECT, scene)?.binding))
}

/// Saves the constraints of `saved` on the Scene, which advances its Scope
/// generation without a tree change.
fn save_scope(
    db: &Database,
    scene: &str,
    tag: &str,
    saved: NarrativeSceneScopeBindingV1,
) -> Result<()> {
    update_narrative_scene_scope(
        db,
        NarrativeSceneScopeUpdatePayload {
            project_id: PROJECT.into(),
            scene_id: scene.into(),
            request_id: format!("update-{tag}"),
            session_id: "session".into(),
            event_uid: format!("scope-event-{tag}"),
            base_version: scope_binding(db, scene)?.version,
            updated_at: "2026-12-23T00:00:00.000Z".into(),
            scope: NarrativeSceneScopeUpdateV1 {
                schema_version: 1,
                compatibility_marker: saved.compatibility_marker,
                query_identity: saved.query_identity,
                material_constraint: saved.material_constraint,
                knowledge_holder: saved.knowledge_holder,
                audience: saved.audience,
            },
        },
    )?;
    Ok(())
}

#[test]
fn undo_and_explicit_scope_do_not_restore_an_approval() -> Result<()> {
    for chapter in [false, true] {
        let db = fixture()?;
        sql(&db, "UPDATE scene_codex_pins SET scene_id='nir1'")?;
        let rev = approve(&db, "a3-source", &["nir1-edge"])?;
        assert!(disclosed(&db, &rev, "nir1")?);
        let saved = scope_binding(&db, "a3-source")?;
        let receipt = delete(&db, "a3-source")?;
        let folder = chapter.then(|| delete(&db, "chapter")).transpose()?;
        retired(&db, &rev)?;
        assert_eq!(initial(&db)?, Value::Null);
        if let Some(receipt) = folder {
            create(&db, "chapter", Some(receipt), None)?;
        }
        create(&db, "a3-source", Some(receipt), Some("chapter"))?;
        retired(&db, &rev)?;
        assert_eq!(row(&db)?["initialScene"]["scopeUnset"], true);
        save_scope(&db, "a3-source", "explicit", saved)?;
        retired(&db, &rev)?;
        assert_eq!(row(&db)?["initialScene"]["scopeUnset"], false);
    }
    Ok(())
}

/// A Scene created again under the same id starts its Scope generation at 1
/// again, so the change feed holds two records for one generation. The earlier
/// move must not explain a later change that is not a move.
#[test]
fn a_recreated_scene_does_not_borrow_an_earlier_move() -> Result<()> {
    let db = fixture()?;
    change(&db, "a3-source", "sortOrder", json!("b1"), "earlier-move")?;
    let moved_generation = scope_binding(&db, "a3-source")?.version;
    delete(&db, "a3-source")?;
    create(&db, "a3-source", None, Some("chapter"))?;
    let save = |tag: &str| -> Result<()> {
        save_scope(&db, "a3-source", tag, scope_binding(&db, "a3-source")?)
    };
    // Approve one generation before the one the earlier move was recorded at.
    for step in 1..moved_generation - 1 {
        save(&format!("before-{step}"))?;
    }
    run_incremental_freshness_cycle(&db)?;
    let revision = approve(&db, "a3-source", &["nir1-edge"])?;
    assert_eq!(row(&db)?["status"], "confirmed");
    save("after")?;
    assert_eq!(scope_binding(&db, "a3-source")?.version, moved_generation);
    let records: i64 = db.with_conn(|c| {
        Ok(c.query_row(
            "SELECT COUNT(*) FROM narrative_change_events
              WHERE json_extract(object_key_json,'$.kind')='scene-scope'
                AND json_extract(object_key_json,'$.sceneId')='a3-source'
                AND after_version=?1",
            [moved_generation],
            |row| row.get(0),
        )?)
    })?;
    assert_eq!(records, 2, "records of generation {moved_generation}");
    assert_eq!(
        unavailable_reason(&db, &revision)?,
        "source-revision-changed"
    );
    assert_eq!(row(&db)?["staleReason"], "unverifiable");
    Ok(())
}

#[test]
fn trash_restores_a_different_scene_without_approval() -> Result<()> {
    use crate::trash_bin::{create, restore, TrashBinRestorePayload};
    let db = fixture()?;
    let revision = approve(&db, "nir1", &["nir1-edge"])?;
    create(
        &db,
        serde_json::from_value(json!({
            "id":"review-trash", "projectId":PROJECT, "kind":"structure-item", "subKind":"scene",
            "originSceneId":null, "originCodexId":null, "previewText":"Scene", "previewMeta":null,
            "payload":json!({"originalId":"nir1", "title":"Scene", "body":"{\"type\":\"doc\",\"content\":[]}",
                "beats":"[]", "povCharacterId":null, "folderHintId":null, "folderHintName":null,
                "metadata":{"sortOrder":"a1","nodeType":"scene"}, "charCount":0}).to_string(),
            "charCount":0, "isInteresting":false, "deletedAt":"2026-12-23T00:00:00.000Z"
        }))?,
    )?;
    delete(&db, "nir1")?;
    let restored = restore(
        &db,
        TrashBinRestorePayload {
            request_id: "restore".into(),
            session_id: "session".into(),
            project_id: PROJECT.into(),
            item_id: "review-trash".into(),
            board_id_override: None,
            drop_x: None,
            drop_y: None,
        },
    )?;
    assert_ne!(restored.new_id, "nir1");
    retired(&db, &revision)?;
    assert_eq!(initial(&db)?, Value::Null);
    Ok(())
}

#[test]
fn a_scene_or_chapter_move_and_its_inverse_both_require_review() -> Result<()> {
    for node in ["a3-source", "chapter"] {
        let (parent, order) = if node == "chapter" {
            (Value::Null, "Zz")
        } else {
            (json!("chapter"), "a0")
        };
        for (field, after, before) in [
            ("sortOrder", json!("b1"), json!(order)),
            ("parentId", json!("other"), parent),
            ("archivedAt", json!("2026-12-23T00:00:00Z"), Value::Null),
        ] {
            let db = fixture()?;
            let revision = approve(&db, "a3-source", &["nir1-edge"])?;
            assert_eq!(row(&db)?["status"], "confirmed");
            change(&db, node, field, after, "forward")?;
            retired(&db, &revision)?;
            assert_eq!(
                unavailable_reason(&db, &revision)?,
                "source-revision-changed"
            );
            if field != "archivedAt" {
                let kind = if node == "chapter" {
                    "component"
                } else {
                    "scene"
                };
                assert_eq!(
                    recorded_placement(&db)?,
                    [(kind.to_owned(), format!("[\"/{field}\"]"))],
                    "recorded paths: {node}.{field}"
                );
            }
            assert_eq!(
                row(&db)?["staleReason"],
                if field == "archivedAt" {
                    "sceneArchived"
                } else {
                    "sceneMoved"
                },
                "forward change: {node}.{field}"
            );
            change(&db, node, field, before, "back")?;
            retired(&db, &revision)?;
            assert_eq!(
                row(&db)?["staleReason"],
                if field == "archivedAt" {
                    "unverifiable"
                } else {
                    "sceneMoved"
                }
            );
        }
    }
    Ok(())
}

fn sort_key(db: &Database, node: &str) -> Result<String> {
    db.with_conn(|c| {
        Ok(c.query_row(
            "SELECT sort_order FROM tree_nodes WHERE id=?1",
            [node],
            |row| row.get(0),
        )?)
    })
}

/// A Scene or chapter that shares its key with an earlier sibling gets another
/// key when the workspace opens. That is a move, so the approval needs review.
#[test]
fn a_key_assigned_on_open_to_a_scene_or_chapter_requires_review() -> Result<()> {
    // `nir1` was inserted first, so it keeps the key it is given.
    for (node, tie) in [
        (
            "a3-source",
            "UPDATE tree_nodes SET parent_id='chapter', sort_order='a0' WHERE id='nir1'",
        ),
        (
            "chapter",
            "UPDATE tree_nodes SET sort_order='Zz' WHERE id='nir1'",
        ),
    ] {
        let db = fixture()?;
        approve(&db, "a3-source", &["nir1-edge"])?;
        assert_eq!(row(&db)?["status"], "confirmed", "{node}");
        let before = sort_key(&db, node)?;
        sql(&db, tie)?;
        // The assignment on open opens a second connection, so it needs a file.
        let dir = std::env::temp_dir().join(format!("open-order-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir)?;
        let path = dir.join("grimodex.db");
        db.with_conn(|c| Ok(c.execute("VACUUM INTO ?1", [path.to_str().unwrap()])?))?;
        let opened = Database::new(&path)?;
        crate::domain_writes::tree_order_maintenance::repair(&opened, &path)?;
        let key = sort_key(&opened, node)?;
        assert_ne!(key, before, "{node}");
        let item = row(&opened)?;
        assert_eq!(item["status"], "needsReview", "{node}");
        assert_eq!(item["staleReason"], "sceneMoved", "{node}");
        drop(opened);
        std::fs::remove_dir_all(dir)?;
    }
    Ok(())
}

#[test]
fn an_unarchived_scene_still_requires_review() -> Result<()> {
    let db = fixture()?;
    approve(&db, "a3-source", &["nir1-edge"])?;
    change(
        &db,
        "a3-source",
        "archivedAt",
        json!("2026-12-23T00:00:00Z"),
        "archive",
    )?;
    assert_eq!(row(&db)?["staleReason"], "sceneArchived");
    change(&db, "a3-source", "archivedAt", Value::Null, "unarchive")?;
    let item = row(&db)?;
    assert_eq!(item["status"], "needsReview");
    assert_eq!(item["staleReason"], "unverifiable");
    assert_eq!(item["currentScenes"], json!([]));
    Ok(())
}

#[test]
fn moves_mixed_with_other_scope_changes_stay_unverifiable() -> Result<()> {
    let db = fixture()?;
    approve(&db, "a3-source", &["nir1-edge"])?;
    change(&db, "a3-source", "sortOrder", json!("b1"), "move")?;
    change(&db, "a3-source", "storyTimeOrder", json!("b0"), "story")?;
    assert_eq!(row(&db)?["staleReason"], "unverifiable");
    Ok(())
}

#[test]
fn a_move_with_a_change_of_another_member_stays_unverifiable() -> Result<()> {
    let db = fixture()?;
    sql(&db, "INSERT INTO codex_relations
        (id,project_id,from_codex_id,to_codex_id,relation_type,directionality,version,updated_at)
        VALUES ('nir1-second','default-project','nir1-bob','nir1-alice','trusts','directed',1,'2026-09-12T00:00:00Z')")?;
    approve(&db, "a3-source", &["nir1-edge", "nir1-second"])?;
    change(&db, "a3-source", "sortOrder", json!("b1"), "move")?;
    let reasons = || -> Result<Vec<(Value, Value)>> {
        let page = list(&db, None, 50)?;
        let rows = page["rows"].as_array().unwrap();
        Ok(rows
            .iter()
            .map(|row| (row["relationId"].clone(), row["staleReason"].clone()))
            .collect())
    };
    assert_eq!(
        reasons()?,
        [
            (json!("nir1-edge"), json!("sceneMoved")),
            (json!("nir1-second"), json!("sceneMoved")),
        ]
    );
    sql(
        &db,
        "UPDATE codex_relations SET version=2, updated_at='2026-12-23T00:00:00Z'
        WHERE id='nir1-second'",
    )?;
    assert_eq!(
        reasons()?,
        [
            (json!("nir1-edge"), json!("unverifiable")),
            (json!("nir1-second"), json!("contentChanged")),
        ]
    );
    Ok(())
}

#[test]
fn a_move_with_a_change_of_an_unrelated_entry_stays_unverifiable() -> Result<()> {
    let db = fixture()?;
    sql(
        &db,
        "INSERT INTO codex_entries(id,project_id,type,name,summary,updated_at)
        VALUES ('nir1-third','default-project','character','Carol','Carol','2026-09-12T00:00:00Z')",
    )?;
    let revision = prepare_nir1_entity_relation_revision(
        &db,
        Nir1EntityRelationRevisionPrepareRequest {
            project_id: PROJECT.into(),
            scene_id: "a3-source".into(),
            proposal_key: None,
            entity_ids: vec!["nir1-third".into()],
            relation_ids: vec!["nir1-edge".into()],
        },
    )?["result"]
        .clone();
    decide(&db, &revision, "approved")?;
    change(&db, "a3-source", "sortOrder", json!("b1"), "move")?;
    assert_eq!(row(&db)?["staleReason"], "sceneMoved");
    sql(
        &db,
        "UPDATE codex_entries SET updated_at='2026-12-23T00:00:00Z' WHERE id='nir1-third'",
    )?;
    assert_eq!(row(&db)?["staleReason"], "unverifiable");
    Ok(())
}

#[test]
fn deleting_one_start_does_not_change_the_remaining_disclosure() -> Result<()> {
    let db = fixture()?;
    let early = approve(&db, "a3-source", &["nir1-edge"])?;
    let late = approve(&db, "nir1", &["nir1-edge"])?;
    assert_eq!(row(&db)?["status"], "needsReview");
    assert_eq!(row(&db)?["staleReason"], "unverifiable");
    assert_eq!(row(&db)?["earlierApprovedSceneId"], "a3-source");
    assert_eq!(
        row(&db)?["currentScenes"],
        json!([
            {"sceneId":"a3-source","scopeUnset":false}, {"sceneId":"nir1","scopeUnset":false}
        ])
    );
    assert_eq!(initial(&db)?, "nir1");
    assert!(disclosed(&db, &early, "nir1")?);
    delete(&db, "nir1")?;
    assert_eq!(initial(&db)?, Value::Null);
    assert!(disclosed(&db, &early, "a3-future")?);
    assert!(!disclosed(&db, &late, "a3-future")?);
    assert_eq!(
        row(&db)?["currentScenes"],
        json!([{"sceneId":"a3-source","scopeUnset":false}])
    );
    Ok(())
}
