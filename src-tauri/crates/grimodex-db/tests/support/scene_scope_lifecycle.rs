use super::*;
use grimodex_db::domain_writes::{
    apply_ai_tree_plan, tree_node_create_wire_with_authority, undo_ai_tree_plan,
};
use grimodex_db::narrative_extraction::{
    update_narrative_scene_scope_registry, NarrativeSceneScopeRegistryUpdatePayload,
};

fn uid() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn create(db: &Database, id: &str, parent: Option<&str>, extra: Value) -> Value {
    let mut node = json!({
        "projectId": P, "requestId": uid(), "sessionId": SESSION, "eventUid": uid(),
        "origin": "human", "id": id, "parentId": parent, "nodeType": "scene",
        "title": id, "sortOrder": "a0"
    });
    node.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    tree_node_create_wire_with_authority(db, de(node).unwrap(), None).unwrap()
}

fn project() -> Database {
    let db = new_db();
    create(&db, "folder", None, json!({"nodeType": "folder"}));
    create(&db, "s", Some("folder"), json!({}));
    db
}

fn patch(db: &Database, id: &str, fields: Value) -> anyhow::Result<Value> {
    tree_node_patch(
        db,
        de(json!({
            "projectId": P, "requestId": uid(), "sessionId": SESSION, "eventUid": uid(),
            "nodeId": id, "patch": fields, "bumpVersion": false, "origin": "human",
            "updatedAt": chrono::Utc::now().to_rfc3339()
        }))?,
    )
}

fn undo(receipt: &Value) -> Value {
    json!({
        "origin": "undo", "originalTransactionId": receipt["maintenanceTransactionId"],
        "undoJournalId": receipt["undoJournalId"]
    })
}

fn cycle(db: &Database) {
    let receipt = scene_delete(db, "s", &uid()).unwrap();
    create(db, "s", Some("folder"), undo(&receipt));
}

fn scope_events(db: &Database) -> i64 {
    scalar(
        db,
        "SELECT count(*) FROM narrative_change_events
                 WHERE json_extract(object_key_json, '$.kind') = 'scene-scope'",
    )
    .unwrap()
}

#[test]
fn saved_scope_can_be_edited_across_scene_generations() {
    let db = project();
    scene_scope_edit(&db, "s", "first").unwrap();
    cycle(&db);
    assert_eq!(scope_head(&db, "s"), live_state(&db, "s"));
    scene_scope_edit(&db, "s", "second").unwrap();
    cycle(&db);
    cycle(&db);
    scene_scope_edit(&db, "s", "third").unwrap();
    let mutations = one_string(
        &db,
        "SELECT group_concat(mutation_kind, ',' ORDER BY canonical_sequence, event_ordinal)
           FROM narrative_change_events WHERE json_extract(object_key_json, '$.kind') = 'scene-scope'",
        &[],
    );
    assert_eq!(
        mutations.as_deref(),
        Some("update,delete,create,update,delete,create,delete,create,update")
    );
}

#[test]
fn reordered_scene_accepts_scope_and_order_edits() {
    let db = project();
    patch(&db, "s", json!({"sortOrder":"a1"})).unwrap();
    assert_eq!(scope_head(&db, "s"), live_state(&db, "s"));
    cycle(&db);
    scene_scope_edit(&db, "s", "save").unwrap();
    patch(&db, "s", json!({"sortOrder":"a2"})).unwrap();
}

#[test]
fn scene_and_ancestor_placements_and_pov_advance_scope() {
    for (id, fields) in [
        ("s", json!({"parentId":"other", "sortOrder":"a2"})),
        ("s", json!({"sortOrder":"a1"})),
        ("s", json!({"povCharacterId":"person"})),
        ("folder", json!({"parentId":"other", "sortOrder":"a2"})),
    ] {
        let db = project();
        create(
            &db,
            "other",
            None,
            json!({"nodeType":"folder", "sortOrder":"a1"}),
        );
        codex_create(&db, "person").unwrap();
        scene_scope_edit(&db, "s", "save").unwrap();
        cycle(&db);
        let before = binding_version(&db, "s");
        patch(&db, id, fields).unwrap();
        assert_eq!(binding_version(&db, "s"), before + 1);
        assert_eq!(scope_head(&db, "s"), live_state(&db, "s"));
    }
}

#[test]
fn registry_update_includes_recreated_scene() {
    let db = project();
    scene_scope_edit(&db, "s", "save").unwrap();
    cycle(&db);
    let mut read = db
        .with_read_transaction(|c| read_narrative_scene_scope(c, P, "s"))
        .unwrap();
    read.registry.timeline_refs.push("timeline:next".into());
    update_narrative_scene_scope_registry(
        &db,
        NarrativeSceneScopeRegistryUpdatePayload {
            project_id: P.into(),
            session_id: SESSION.into(),
            request_id: uid(),
            event_uid: uid(),
            base_version: read.registry_revision,
            updated_at: chrono::Utc::now().to_rfc3339(),
            registry: read.registry,
        },
    )
    .unwrap();
    assert_eq!(scope_head(&db, "s"), live_state(&db, "s"));
}

#[test]
fn restored_pov_follows_character_removal() {
    let db = project();
    codex_create(&db, "person").unwrap();
    patch(&db, "s", json!({"povCharacterId":"person"})).unwrap();
    let mut replay = undo(&scene_delete(&db, "s", "delete").unwrap());
    replay["restoreState"] = json!({"povCharacterId":"person"});
    create(&db, "s", Some("folder"), replay);
    let pov = || {
        one_string(
            &db,
            "SELECT pov_character_id FROM tree_nodes WHERE id='s'",
            &[],
        )
    };
    assert_eq!(pov().as_deref(), Some("person"));
    codex_delete(&db, "person").unwrap();
    assert_eq!(pov(), None);
    assert_eq!(scope_head(&db, "s"), live_state(&db, "s"));
}

#[test]
fn creation_replay_accepts_scope_edits() {
    let db = new_db();
    let created = create(&db, "s", None, json!({}));
    scene_scope_edit(&db, "s", "first").unwrap();
    let mut replay = undo(&created["__writeReceipt"]);
    tree_node_delete(
        &db,
        de(json!({
            "projectId": P, "requestId": uid(), "sessionId": SESSION, "eventUid": uid(),
            "origin": "undo", "originalTransactionId": replay["originalTransactionId"],
            "undoJournalId": replay["undoJournalId"], "nodeId": "s"
        }))
        .unwrap(),
    )
    .unwrap();
    replay["origin"] = json!("redo");
    create(&db, "s", None, replay);
    scene_scope_edit(&db, "s", "second").unwrap();
}

#[test]
fn ai_tree_plan_replay_accepts_scope_edits() {
    let db = project();
    let mut plan = json!({
        "requestId":"plan", "projectId":P, "sessionId":SESSION,
        "surface":"in-app-agent", "kind":"scaffold", "updatedAt":chrono::Utc::now().to_rfc3339(),
        "model":"model", "traceId":"trace", "authorityRoute":"interactive-agent-command",
        "caller":"chat-tool-executor", "writesAuthorityProtectedField":false,
        "controls":["knowledge-write-policy", "stable-request-id", "agent-provenance", "field-authority",
                    "typed-writer", "occ", "undo-journal", "change-event", "change-feed"],
        "provenance":{"requestId":"plan", "traceId":"trace"}, "redo":false,
        "creates":[{"tempId":"tmp:scene", "id":"new", "parentId":"folder", "nodeType":"scene",
                    "title":"Scene", "sortOrder":"a1", "synopsis":null}],
        "updates":[], "ops":[{"op":"create", "tempId":"tmp:scene", "parentRef":"folder",
                              "nodeType":"scene", "title":"Scene", "pos":{}}]
    });
    let receipt = apply_ai_tree_plan(&db, de(plan.clone()).unwrap()).unwrap();
    assert_eq!(scope_events(&db), 0);
    scene_scope_edit(&db, "new", "first").unwrap();
    let mut replay = json!({
        "projectId":P, "sessionId":SESSION, "updatedAt":chrono::Utc::now().to_rfc3339(),
        "originalTransactionId":receipt["maintenanceTransactionId"], "undoJournalId":receipt["undoJournalId"],
        "authorityRoute":"history-replay", "caller":"history-controller", "writesAuthorityProtectedField":false,
        "controls":["original-transaction", "journal-lineage", "typed-writer", "occ", "change-event", "change-feed"]
    });
    plan.as_object_mut()
        .unwrap()
        .extend(replay.as_object().unwrap().clone());
    replay["requestId"] = json!("undo");
    replay["expectedVersions"] = json!([{"id":"new", "version":1}]);
    undo_ai_tree_plan(&db, de(replay).unwrap()).unwrap();
    plan["requestId"] = json!("redo");
    plan["redo"] = json!(true);
    plan["provenance"] = Value::Null;
    apply_ai_tree_plan(&db, de(plan).unwrap()).unwrap();
    scene_scope_edit(&db, "new", "second").unwrap();
}

#[test]
fn subtree_replay_preserves_each_scope_chain() {
    let db = project();
    create(&db, "t", Some("folder"), json!({"sortOrder":"a1"}));
    for id in ["s", "t"] {
        scene_scope_edit(&db, id, id).unwrap();
    }
    let replay = undo(&scene_delete(&db, "folder", "delete").unwrap());
    let mut folder = replay.clone();
    folder["nodeType"] = json!("folder");
    create(&db, "folder", None, folder);
    for (id, sort) in [("s", "a0"), ("t", "a1")] {
        let mut scene = replay.clone();
        scene["sortOrder"] = json!(sort);
        create(&db, id, Some("folder"), scene);
        scene_scope_edit(&db, id, &uid()).unwrap();
    }
}

#[test]
fn snapshot_and_tree_replay_share_scope_continuity() {
    let db = project();
    scene_scope_edit(&db, "s", "first").unwrap();
    snapshot(&db, "snapshot");
    scene_patch(&db, "s", "rename", "Title").unwrap();
    body(&db, "restore", "snapshot").unwrap();
    assert_eq!(marker_count(&db), 1);
    cycle(&db);
    scene_scope_edit(&db, "s", "second").unwrap();
}

#[test]
fn restore_leaves_every_scene_scope_history_at_the_live_version() {
    // "s" records no scope before the restore.
    let db = project();
    for (id, sort) in [
        ("saved", "a1"),
        ("edited", "a2"),
        ("removed", "a3"),
        ("replayed", "a4"),
        ("moved", "a5"),
    ] {
        create(&db, id, Some("folder"), json!({"sortOrder": sort}));
    }
    for id in ["saved", "edited", "removed", "replayed"] {
        scene_scope_edit(&db, id, &uid()).unwrap();
    }
    patch(&db, "moved", json!({"sortOrder":"a6"})).unwrap();
    snapshot(&db, "snapshot");
    scene_scope_edit(&db, "edited", &uid()).unwrap();
    scene_delete(&db, "removed", &uid()).unwrap();
    let receipt = scene_delete(&db, "replayed", &uid()).unwrap();
    create(&db, "replayed", Some("folder"), undo(&receipt));

    body(&db, "restore", "snapshot").unwrap();

    let scenes = one_string(
        &db,
        "SELECT group_concat(id, ',') FROM
           (SELECT id FROM tree_nodes WHERE project_id = ?1 AND node_type = 'scene' ORDER BY id)",
        &[P],
    )
    .unwrap();
    assert_eq!(scenes, "edited,moved,removed,replayed,s,saved");
    let at_live_version = |id: &str| {
        let live = live_state(&db, id);
        assert!(live.is_some(), "{id}: the scope is readable");
        assert_eq!(scope_head(&db, id), live, "{id}");
    };
    scenes.split(',').for_each(at_live_version);
    for id in scenes.split(',') {
        scene_scope_edit(&db, id, &uid()).unwrap();
        at_live_version(id);
    }
}

#[test]
fn human_creation_can_reuse_the_scene_identity() {
    let db = project();
    scene_scope_edit(&db, "s", "first").unwrap();
    scene_delete(&db, "s", "delete").unwrap();
    create(&db, "s", Some("folder"), json!({"title":"Another scene"}));
    scene_scope_edit(&db, "s", "second").unwrap();
}

#[test]
fn first_scope_event_is_reserved_for_scope_writes() {
    let db = project();
    cycle(&db);
    assert_eq!(scope_events(&db), 0);
    assert_eq!(scope_head(&db, "s"), None);
}

#[test]
fn tree_replay_leaves_unmatched_heads_unchanged() {
    for change_version in [true, false] {
        let db = project();
        scene_scope_edit(&db, "s", "save").unwrap();
        db.with_conn(|c| {
            let changed = c.execute(
                "UPDATE narrative_change_object_heads
                    SET after_version = after_version + ?1,
                        after_digest = CASE WHEN ?1 THEN after_digest ELSE ?2 END
                  WHERE json_extract(object_identity, '$.kind') = 'scene-scope'",
                rusqlite::params![change_version, fake_digest('a')],
            )?;
            assert_eq!(changed, 1);
            Ok(())
        })
        .unwrap();
        let head = scope_head(&db, "s");
        assert_ne!(head, live_state(&db, "s"));
        cycle(&db);
        assert_eq!(scope_head(&db, "s"), head);
        assert_eq!(scope_events(&db), 1);
        must_fail_with(
            patch(&db, "s", json!({"parentId":null})),
            DISCONTINUITY,
            "move",
        );
    }
}

#[test]
fn tree_removal_is_independent_of_scope_readability() {
    for sql in [
        "UPDATE narrative_scene_scope_bindings SET query_identity_json='{}'",
        "UPDATE narrative_scope_registries SET timeline_refs_json='[null]'",
    ] {
        let db = project();
        scene_scope_edit(&db, "s", "save").unwrap();
        db.with_conn(|c| Ok(c.execute(sql, [])?)).unwrap();
        assert_eq!(live_state(&db, "s"), None);
        scene_delete(&db, "s", "delete").unwrap();
        assert_eq!(scope_events(&db), 1);
    }
}
