#![allow(clippy::expect_used, clippy::panic)]

use rusqlite::params;
use serde_json::{json, Value};

use super::{save_scene_body_bundle, SaveSceneBodyBundlePayload, SaveSceneBodyBundleResult};
use crate::{
    canonical_feed_snapshots::canonical_tree_node_snapshot,
    domain_writes::{
        project_create, tree_node_create, tree_node_create_wire_with_authority, tree_node_delete,
        tree_node_patch, TreeNodeCreatePayload, TreeNodeCreateWire,
    },
    foreshadow,
    narrative_extraction::{
        change_feed::get_changes_since, create_epoch_in_tx, get_current_epoch,
        list_pending_maintenance_wakes, nir1_entity_relation_index::NeverStopGraphWorkControl,
        record_dependency_edge_in_tx, resolve_source_revision_with_control,
        run_incremental_freshness_cycle, IncrementalFreshnessCycleOutcome, RUN_CONSUMER_KIND,
    },
    test_support::current_schema_memory,
    Database,
};

const PROJECT: &str = "note-save-project";
const NOTE: &str = "test-note";
const SESSION: &str = "note-save-session";
const NOW: &str = "2026-12-08T00:00:00.000Z";

fn create_project(db: &Database, project_id: &str) {
    project_create(
        db,
        serde_json::from_value(json!({
            "projectId": project_id,
            "requestId": format!("create-{project_id}"),
            "sessionId": SESSION,
            "eventUid": format!("create-{project_id}"),
            "origin": "human",
            "title": project_id,
            "createdAt": NOW,
            "updatedAt": NOW
        }))
        .expect("project payload"),
    )
    .expect("create project");
}

fn fixture() -> Database {
    let db = current_schema_memory().expect("current schema");
    create_project(&db, PROJECT);
    db
}

fn create_node(
    db: &Database,
    project_id: &str,
    id: &str,
    node_type: &str,
    source_uri: Option<&str>,
) -> Value {
    let input: TreeNodeCreatePayload = serde_json::from_value(json!({
        "id": id,
        "projectId": project_id,
        "requestId": format!("create-{id}"),
        "eventUid": format!("create-{id}"),
        "sessionId": SESSION,
        "origin": "human",
        "nodeType": node_type,
        "title": id,
        // Sibling sort orders must differ for the project tree to be valid.
        "sortOrder": if node_type == "scene" { "a1" } else { "a0" },
        "sourceUri": source_uri
    }))
    .expect("node payload");
    tree_node_create(db, input).expect("create tree node")
}

fn snapshot(db: &Database, project_id: &str, id: &str) -> Value {
    db.with_conn(|conn| canonical_tree_node_snapshot(conn, project_id, id))
        .expect("read node")
}

fn body(id: &str, request: &str, version: i64, text: &str) -> SaveSceneBodyBundlePayload {
    let char_count = text.chars().count();
    let content = json!({
        "type": "doc", "content": [{"type": "paragraph", "content": [
            {"type": "text", "text": text, "marks": [
                {"type": "authorship", "attrs": {"source": "human"}}
            ]}
        ]}]
    });
    serde_json::from_value(json!({
        "projectId": PROJECT,
        "sceneId": id,
        "requestId": request,
        "sessionId": SESSION,
        "eventUid": request,
        "origin": "human",
        "includeSidecars": true,
        "baseVersion": version,
        "updatedAt": NOW,
        "contentJson": content.to_string(),
        "charCount": char_count,
        "placedBeatPreview": "[]",
        "unplacedBeatsDoc": "[]",
        "authorshipSpans": [{"fromPos": 1, "toPos": char_count + 1, "source": "human"}],
        "foreshadowSetups": [],
        "foreshadowPayoffs": [],
        "foreshadowBaseVersions": {},
        "annotationAnchors": [],
        "beatMentions": [],
        "beatPovOverrides": [],
        "docContentSize": char_count + 2
    }))
    .expect("body payload")
}

fn saved(db: &Database, input: SaveSceneBodyBundlePayload) -> SaveSceneBodyBundleResult {
    let version = input.base_version.expect("versioned save") + 1;
    let result = save_scene_body_bundle(db, input.clone()).expect("save node body");
    assert_eq!(result.content_version, version);
    let node = snapshot(db, &input.project_id, &input.scene_id);
    assert_eq!(node["content"], input.content_json);
    assert_eq!(node["version"], version);
    assert_eq!(node["charCount"], input.char_count);
    result
}

fn write_counts(db: &Database) -> [i64; 7] {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT (SELECT COUNT(*) FROM change_events),
                    (SELECT COUNT(*) FROM narrative_change_transactions),
                    (SELECT COUNT(*) FROM idempotency_requests),
                    (SELECT COUNT(*) FROM authorship_spans),
                    (SELECT COUNT(*) FROM narrative_scene_scope_bindings),
                    (SELECT COUNT(*) FROM narrative_field_authority),
                    (SELECT COUNT(*) FROM state_snapshots)",
            [],
            |row| {
                Ok([
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ])
            },
        )?)
    })
    .expect("count durable writes")
}

#[test]
fn note_body_save_chains_through_rename_delete_and_undo() {
    let db = fixture();
    let created = create_node(&db, PROJECT, NOTE, "note", None);
    let first = body(
        NOTE,
        "note-first-save",
        created["version"].as_i64().expect("version"),
        "本文",
    );
    let first_version = saved(&db, first.clone()).content_version;
    db.with_conn(|conn| {
        let (from, to, source): (i64, i64, String) = conn.query_row(
            "SELECT from_pos, to_pos, source FROM authorship_spans WHERE node_id = ?1",
            [NOTE],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        assert_eq!((from, to, source.as_str()), (1, 3, "human"));
        let (domain, entity_type, scene_id): (String, String, String) = conn.query_row(
            "SELECT domain, entity_type, scene_id FROM change_events WHERE event_uid = ?1",
            [&first.event_uid],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        assert_eq!(
            (domain.as_str(), entity_type.as_str(), scene_id.as_str()),
            ("editor", "scene", NOTE)
        );
        let (key, kind, mutation, changed_paths, impact): (String, String, String, String, String) =
            conn.query_row(
                "SELECT e.object_key_json, e.change_kind, e.mutation_kind,
                        e.changed_paths_json, e.structural_impact_json
                   FROM narrative_change_events e
                   JOIN narrative_change_transactions t ON t.id = e.transaction_id
                  WHERE t.project_id = ?1 AND t.request_id = ?2",
                params![PROJECT, first.request_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )?;
        let expected_paths = json!([
            "/authorshipSpans",
            "/beatMentions",
            "/beatPovOverrides",
            "/charCount",
            "/content",
            "/placedBeatPreview",
            "/unplacedBeatPreview",
            "/unplacedBeatsDoc"
        ]);
        assert_eq!(
            serde_json::from_str::<Value>(&key)?,
            json!({
                "kind": "component", "componentId": format!("tree-node:{NOTE}")
            })
        );
        assert_eq!((kind.as_str(), mutation.as_str()), ("content", "update"));
        assert_eq!(
            serde_json::from_str::<Value>(&changed_paths)?,
            expected_paths
        );
        assert_eq!(
            serde_json::from_str::<Value>(&impact)?,
            json!({
                "nodeType": "note", "changedPaths": expected_paths
            })
        );
        let scene_only_writes: (i64, i64, i64) = conn.query_row(
            "SELECT
                 (SELECT COUNT(*) FROM narrative_scene_scope_bindings WHERE scene_id = ?1),
                 (SELECT COUNT(*) FROM narrative_field_authority WHERE entity_id = ?1),
                 (SELECT COUNT(*) FROM state_snapshots WHERE entity_id = ?1)",
            [NOTE],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        assert_eq!(scene_only_writes, (0, 0, 0));
        Ok(())
    })
    .expect("read note sidecars and change records");

    rename_save_delete_undo_and_save(&db, first_version);
}

#[test]
fn legacy_note_body_save_chains_from_version_without_change_feed() {
    let db = fixture();
    let old_body = body(NOTE, "old-note-save", 6, "公開版で保存済み");
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO tree_nodes
                (id, project_id, node_type, title, content, char_count, version, created_at, updated_at)
             VALUES (?1, ?2, 'note', '公開版のノート', ?3, ?4, 7, ?5, ?5)",
            params![NOTE, PROJECT, old_body.content_json, old_body.char_count, NOW],
        )?;
        let note_events: (i64, i64) = conn.query_row(
            "SELECT
                 (SELECT COUNT(*) FROM change_events WHERE project_id = ?1 AND entity_id = ?2),
                 (SELECT COUNT(*) FROM narrative_change_events WHERE project_id = ?1
                    AND json_extract(object_key_json, '$.componentId') = 'tree-node:' || ?2)",
            params![PROJECT, NOTE],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(note_events, (0, 0));
        Ok(())
    })
    .expect("seed a versioned note without a feed head");

    let first = saved(
        &db,
        body(NOTE, "first-tracked-note-save", 7, "移行後の本文"),
    );
    rename_save_delete_undo_and_save(&db, first.content_version);
}

#[test]
fn a_note_can_be_renamed_and_saved_after_the_v56_author_column_upgrade() -> anyhow::Result<()> {
    for migrate in [Database::migrate, Database::migrate_for_restore_preflight] {
        let db = fixture();
        let note = create_node(&db, PROJECT, NOTE, "note", None);
        assert_eq!(note.get("contextMode"), Some(&Value::Null));
        db.with_conn(crate::migrate::strip_author_column_for_test)?;
        migrate(&db)?;
        rename_and_save(&db, note["version"].as_i64().expect("version"));
    }
    Ok(())
}

fn rename_and_save(db: &Database, first_version: i64) {
    tree_node_patch(
        db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "nodeId": NOTE, "requestId": "rename-note",
            "sessionId": SESSION, "eventUid": "rename-note", "origin": "human",
            "patch": {"title": "改題"}, "baseVersion": first_version,
            "bumpVersion": false, "updatedAt": NOW
        }))
        .expect("patch payload"),
    )
    .expect("rename saved note");
    assert_eq!(snapshot(db, PROJECT, NOTE)["title"], "改題");
    saved(
        db,
        body(NOTE, "note-after-rename", first_version, "改題後の本文"),
    );
}

fn rename_save_delete_undo_and_save(db: &Database, first_version: i64) {
    rename_and_save(db, first_version);
    let before_delete = snapshot(db, PROJECT, NOTE);
    let deleted = tree_node_delete(
        db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "nodeId": NOTE, "requestId": "delete-note",
            "sessionId": SESSION, "eventUid": "delete-note", "origin": "human"
        }))
        .expect("delete payload"),
    )
    .expect("delete saved note");
    assert_eq!(deleted["deletedIds"], json!([NOTE]));
    let undo: TreeNodeCreateWire = serde_json::from_value(json!({
        "projectId": PROJECT, "id": NOTE, "requestId": "undo-delete-note",
        "sessionId": SESSION, "eventUid": "undo-delete-note", "origin": "undo",
        "originalTransactionId": deleted["maintenanceTransactionId"],
        "undoJournalId": deleted["undoJournalId"],
        "nodeType": before_delete["nodeType"], "title": before_delete["title"],
        "sortOrder": before_delete["sortOrder"], "content": before_delete["content"],
        "restoreState": {
            "createdAt": before_delete["createdAt"],
            "unplacedBeatsDoc": before_delete["unplacedBeatsDoc"],
            "placedBeatPreview": before_delete["placedBeatPreview"]
        }
    }))
    .expect("undo payload");
    let restored = tree_node_create_wire_with_authority(db, undo, None).expect("undo note delete");
    assert_eq!(restored["content"], before_delete["content"]);
    let restored_version = restored["version"].as_i64().expect("restored version");
    saved(
        db,
        body(NOTE, "note-after-undo", restored_version, "復元後の本文"),
    );
}

#[test]
fn note_body_save_replays_without_duplicate_writes() {
    let db = fixture();
    create_node(&db, PROJECT, NOTE, "note", None);
    let before = write_counts(&db);
    let input = body(NOTE, "save-once", 0, "本文");
    let mut first = saved(&db, input.clone());
    let after = write_counts(&db);
    assert_eq!(
        after,
        [
            before[0] + 1,
            before[1] + 1,
            before[2] + 1,
            before[3] + 1,
            before[4],
            before[5],
            before[6]
        ]
    );
    let span_id = || {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT id FROM authorship_spans WHERE node_id = ?1",
                [NOTE],
                |row| row.get::<_, String>(0),
            )?)
        })
        .expect("authorship span id")
    };
    let first_span = span_id();
    let replay = save_scene_body_bundle(&db, input).expect("replay note save");
    assert_eq!(first.db_transaction_count, 1);
    assert_eq!(replay.db_transaction_count, 0);
    first.db_transaction_count = 0;
    assert_eq!(
        serde_json::to_value(replay).expect("replay result"),
        serde_json::to_value(first).expect("first result")
    );
    assert_eq!(snapshot(&db, PROJECT, NOTE)["version"], 1);
    assert_eq!(write_counts(&db), after);
    assert_eq!(span_id(), first_span);
}

#[test]
fn note_body_save_rejects_stale_folder_foreign_and_missing_targets() {
    let db = fixture();
    create_node(&db, PROJECT, NOTE, "note", None);
    saved(&db, body(NOTE, "valid-save", 0, "保存済み"));
    create_node(&db, PROJECT, "test-folder", "folder", None);
    let other_project = "other-project";
    create_project(&db, other_project);
    create_node(&db, other_project, "foreign-note", "note", None);
    let nodes = || {
        [
            snapshot(&db, PROJECT, NOTE),
            snapshot(&db, PROJECT, "test-folder"),
            snapshot(&db, other_project, "foreign-note"),
        ]
    };
    let before = nodes();
    let counts = write_counts(&db);
    for (id, expected_error) in [
        (NOTE, "scene content conflict or scene not found in project"),
        ("test-folder", "is not a scene in project"),
        ("foreign-note", "not found in project"),
        ("missing-note", "not found in project"),
    ] {
        let error = save_scene_body_bundle(&db, body(id, &format!("reject-{id}"), 0, "拒否"))
            .expect_err("reject invalid target or stale version");
        assert!(error.to_string().contains(expected_error), "{error:#}");
        assert_eq!(nodes(), before);
        assert_eq!(write_counts(&db), counts);
    }
}

#[test]
fn note_body_save_without_sidecars_supports_external_files() {
    let db = fixture();
    let uri = "external-root://test/note.md";
    create_node(&db, PROJECT, NOTE, "note", Some(uri));
    let mut input = body(NOTE, "external-note-save", 0, "外部本文");
    input.include_sidecars = false;
    let before = write_counts(&db);
    saved(&db, input);
    assert_eq!(snapshot(&db, PROJECT, NOTE)["sourceUri"], uri);
    assert_eq!(write_counts(&db)[3], before[3]);
}

fn create_foreshadow(db: &Database) -> Value {
    foreshadow::create(
        db,
        serde_json::from_value(json!({
            "id": "foreshadow", "projectId": PROJECT, "title": "伏線",
            "requestId": "create-foreshadow", "eventUid": "create-foreshadow",
            "sessionId": SESSION, "origin": "human"
        }))
        .expect("foreshadow payload"),
    )
    .expect("create foreshadow")
}

fn foreshadow_rows(db: &Database) -> [Vec<serde_json::Map<String, Value>>; 3] {
    [
        "SELECT * FROM foreshadows ORDER BY id",
        "SELECT * FROM foreshadow_setups ORDER BY id",
        "SELECT * FROM foreshadow_payoffs ORDER BY id",
    ]
    .map(|sql| db.execute(sql, &[], "all").expect("read foreshadow rows"))
}

#[test]
fn note_body_save_writes_foreshadow_anchors_like_a_scene() {
    let db = fixture();
    create_node(&db, PROJECT, NOTE, "note", None);
    let root = create_foreshadow(&db);
    let before = foreshadow_rows(&db);
    assert_eq!(before[0][0]["payoff_scene_id"], Value::Null);
    assert!(before[1].is_empty());
    assert!(before[2].is_empty());
    let version = root["version"].as_i64().expect("foreshadow version");
    let mut input = body(NOTE, "note-foreshadow-save", 0, "設置回収");
    input.content_json = json!({
        "type": "doc", "content": [{"type": "paragraph", "content": [
            {"type": "text", "text": "設置", "marks": [
                {"type": "foreshadowSetup", "attrs": {
                    "setupId": "setup-note", "foreshadowId": "foreshadow", "baseVersion": version
                }}
            ]},
            {"type": "text", "text": "回収", "marks": [
                {"type": "foreshadowPayoff", "attrs": {
                    "foreshadowId": "foreshadow", "baseVersion": version
                }}
            ]}
        ]}]
    })
    .to_string();
    input.authorship_spans.clear();
    input
        .foreshadow_setups
        .push(super::SceneForeshadowSetupInput {
            id: "setup-note".into(),
            foreshadow_id: "foreshadow".into(),
            base_version: Some(version),
            from_pos: 1,
            to_pos: 3,
        });
    input
        .foreshadow_payoffs
        .push(super::SceneForeshadowPayoffInput {
            foreshadow_id: "foreshadow".into(),
            base_version: Some(version),
            from_pos: 3,
            to_pos: 5,
        });
    input
        .foreshadow_base_versions
        .insert("foreshadow".into(), version);
    let result = saved(&db, input);
    assert_eq!(result.foreshadow_rows.len(), 1);
    let after = foreshadow_rows(&db);
    assert_eq!(after[0][0]["payoff_scene_id"], NOTE);
    assert_eq!(after[0][0]["payoff_from_pos"], 3);
    assert_eq!(after[1][0]["scene_id"], NOTE);
    assert_eq!(after[1][0]["from_pos"], 1);

    // The next save moves both anchors and chains on the recorded state.
    let mut moved = body(NOTE, "note-foreshadow-move", 1, "前設置回収");
    moved.authorship_spans.clear();
    moved
        .foreshadow_setups
        .push(super::SceneForeshadowSetupInput {
            id: "setup-note".into(),
            foreshadow_id: "foreshadow".into(),
            base_version: Some(version),
            from_pos: 2,
            to_pos: 4,
        });
    moved
        .foreshadow_payoffs
        .push(super::SceneForeshadowPayoffInput {
            foreshadow_id: "foreshadow".into(),
            base_version: Some(version),
            from_pos: 4,
            to_pos: 6,
        });
    saved(&db, moved);
    let after = foreshadow_rows(&db);
    assert_eq!(after[0][0]["payoff_from_pos"], 4);
    assert_eq!(after[1][0]["from_pos"], 2);
}

#[test]
fn clearing_a_note_orphans_its_legacy_setups() {
    let db = fixture();
    create_node(&db, PROJECT, NOTE, "note", None);
    saved(
        &db,
        body(NOTE, "populate-note-before-clearing", 0, "設置回収"),
    );
    // Rows carried over from an earlier release have no change feed head.
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO foreshadows (id, project_id, title, created_at, updated_at)
             VALUES ('foreshadow', ?1, '伏線', 1000, 1000)",
            [PROJECT],
        )?;
        conn.execute(
            "INSERT INTO foreshadow_setups
                (id, foreshadow_id, scene_id, from_pos, to_pos, kind, is_orphan,
                 semantic_key, created_at, updated_at)
             VALUES ('legacy-note-setup', 'foreshadow', ?1, 1, 3, 'designated_existing', 0,
                     'legacy-note', 1000, 1000)",
            [NOTE],
        )?;
        conn.execute(
            "UPDATE foreshadows
                SET payoff_scene_id = ?1, payoff_from_pos = 3, payoff_to_pos = 5, version = 3
              WHERE project_id = ?2 AND id = 'foreshadow'",
            params![NOTE, PROJECT],
        )?;
        Ok(())
    })
    .expect("seed legacy note anchors");
    let before = foreshadow_rows(&db);
    assert_eq!(before[0][0]["payoff_scene_id"], NOTE);
    assert_eq!(before[1][0]["scene_id"], NOTE);
    assert_eq!(before[1][0]["is_orphan"], 0);

    let mut empty = body(NOTE, "clear-note-with-legacy-foreshadows", 1, "");
    empty.content_json = json!({"type": "doc", "content": [{"type": "paragraph"}]}).to_string();
    empty.authorship_spans.clear();
    empty
        .foreshadow_base_versions
        .insert("foreshadow".into(), 3);
    assert_eq!(empty.doc_content_size, 2);
    saved(&db, empty);
    let after = foreshadow_rows(&db);
    assert_eq!(after[1][0]["is_orphan"], 1);
    assert_eq!(after[0][0]["payoff_scene_id"], NOTE);
}

#[test]
fn note_and_scene_body_saves_are_consumed_by_incremental_freshness() {
    let db = fixture();
    db.with_conn(|conn| {
        if get_current_epoch(conn, PROJECT)?.is_none() {
            create_epoch_in_tx(conn, PROJECT, "initial", None)?;
        }
        Ok(())
    })
    .expect("initialize semantic epoch");
    create_node(&db, PROJECT, NOTE, "note", None);
    create_node(&db, PROJECT, "test-scene", "scene", None);
    saved(&db, body(NOTE, "fresh-note-save", 0, "ノート本文"));
    saved(&db, body("test-scene", "fresh-scene-save", 0, "場面本文"));

    let body_sequences: (i64, i64) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT MIN(sequence), MAX(sequence)
               FROM change_events
              WHERE project_id = ?1 AND event_uid IN ('fresh-note-save', 'fresh-scene-save')",
                [PROJECT],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("read note and scene save sequences");
    assert!(body_sequences.0 < body_sequences.1);
    let IncrementalFreshnessCycleOutcome::Processed(summary) =
        run_incremental_freshness_cycle(&db).expect("consume project change feed")
    else {
        panic!("the saves must leave a pending freshness batch");
    };
    assert_eq!(summary.project_id, PROJECT);
    assert!(summary.from_sequence_exclusive < body_sequences.0);
    assert!(summary.through_sequence_inclusive >= body_sequences.1);
}

#[test]
fn note_body_save_feed_leaves_scene_dependencies_and_maintenance_queue_unchanged() {
    const SCENE: &str = "test-scene";
    const RUN: &str = "scene-extraction";
    const SCOPE_SOURCE: &str = "project:scene-scope-projection:test-scene";
    let db = fixture();
    create_node(&db, PROJECT, NOTE, "note", None);
    create_node(&db, PROJECT, SCENE, "scene", None);
    saved(&db, body(SCENE, "baseline-scene-body", 0, "場面本文"));
    let projection_token = |conn: &mut rusqlite::Connection| {
        Ok(resolve_source_revision_with_control(
            conn,
            PROJECT,
            RUN,
            "scene-scope-projection-v1",
            SCOPE_SOURCE,
            &mut NeverStopGraphWorkControl,
        )?
        .revision_token)
    };
    let before_projection = db
        .with_conn_mut(projection_token)
        .expect("resolve baseline scene projection");
    db.with_conn(|conn| {
        let epoch = match get_current_epoch(conn, PROJECT)? {
            Some(epoch) => epoch.id,
            None => create_epoch_in_tx(conn, PROJECT, "initial", None)?,
        };
        conn.execute(
            "INSERT INTO narrative_extraction_runs
                (id, project_id, surface_path_id, scope_json, spec_json, spec_digest,
                 status, coverage_json, created_at, completed_at, run_kind, semantic_epoch_id)
             VALUES (?1, ?2, 'chronicle.extract', '{}', '{}', ?1,
                     'completed', '{}', ?3, ?3, 'interpretation', ?4)",
            params![RUN, PROJECT, NOW, epoch],
        )?;
        for (source, token) in [
            (format!("project:scene:{SCENE}"), format!("v1@{NOW}")),
            (SCOPE_SOURCE.to_string(), before_projection.clone()),
        ] {
            record_dependency_edge_in_tx(
                conn,
                PROJECT,
                RUN_CONSUMER_KIND,
                RUN,
                &source,
                &json!([token]).to_string(),
                None,
                Some(RUN),
                NOW,
            )?;
        }
        Ok(())
    })
    .expect("seed extraction dependencies on the scene body and scope projection");

    let IncrementalFreshnessCycleOutcome::Processed(baseline) =
        run_incremental_freshness_cycle(&db).expect("consume fixture scene and note events")
    else {
        panic!("the fixture must have pending scene events");
    };
    assert!(!baseline.has_more);
    assert_eq!(baseline.affected_edge_count, 2);
    assert_eq!(baseline.affected_consumer_count, 1);

    let receiver_state = || {
        [
            "SELECT * FROM narrative_dependency_edges WHERE project_id = ?1 ORDER BY id",
            "SELECT * FROM narrative_dependency_edge_states WHERE project_id = ?1 ORDER BY edge_id",
            "SELECT * FROM narrative_consumer_freshness WHERE project_id = ?1 ORDER BY consumer_kind, consumer_key",
            "SELECT * FROM narrative_scene_scope_bindings WHERE project_id = ?1 ORDER BY scene_id",
            "SELECT id, status FROM narrative_extraction_runs
              WHERE project_id = ?1 AND run_kind IS NOT 'freshness-evaluation' ORDER BY id",
            "SELECT * FROM narrative_maintenance_finding_observations WHERE project_id = ?1 ORDER BY id",
        ]
        .map(|sql| db.execute(sql, &[json!(PROJECT)], "all").expect("read receiver state"))
    };
    let before = receiver_state();
    assert_eq!(before[1].len(), 2);
    assert_eq!(before[2].len(), 1);
    let before_scene = snapshot(&db, PROJECT, SCENE);
    let before_wakes = list_pending_maintenance_wakes(&db).expect("read pending maintenance wakes");

    let input = body(NOTE, "only-note-body-update", 0, "変更するノート本文");
    saved(&db, input);
    assert_eq!(receiver_state(), before);
    let pending = db
        .with_conn(|conn| get_changes_since(conn, PROJECT, baseline.through_sequence_inclusive, 2))
        .expect("read the pending feed");
    assert_eq!(pending.len(), 1);
    assert_eq!(
        pending[0].object_key,
        json!({"kind": "component", "componentId": format!("tree-node:{NOTE}")})
    );
    let IncrementalFreshnessCycleOutcome::Processed(note_batch) =
        run_incremental_freshness_cycle(&db).expect("consume only the note update")
    else {
        panic!("the note event must be acknowledged");
    };
    assert_eq!(
        note_batch.from_sequence_exclusive,
        baseline.through_sequence_inclusive
    );
    assert_eq!(
        note_batch.through_sequence_inclusive,
        pending[0].canonical_sequence
    );
    assert_eq!(note_batch.affected_edge_count, 0);
    assert_eq!(note_batch.affected_consumer_count, 0);
    assert_eq!(note_batch.v2_shadow.evaluated_declaration_count, 0);
    assert!(!note_batch.has_more);
    assert_eq!(receiver_state(), before);
    assert_eq!(snapshot(&db, PROJECT, SCENE), before_scene);
    assert_eq!(
        db.with_conn_mut(projection_token)
            .expect("resolve scene projection after note save"),
        before_projection
    );
    assert_eq!(
        list_pending_maintenance_wakes(&db)
            .expect("read pending maintenance wakes after note save"),
        before_wakes
    );
}

struct Backup(std::path::PathBuf);

impl Drop for Backup {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

impl Backup {
    const NAME: &str = "grimodex-20261208-000000.db";

    fn new(db: &Database) -> anyhow::Result<Self> {
        let backup = Self(crate::agent_runs_schema_tests::temp_workspace());
        std::fs::create_dir(backup.0.join("backups"))?;
        db.backup_to(&backup.path())?;
        Ok(backup)
    }

    fn path(&self) -> std::path::PathBuf {
        self.0.join("backups").join(Self::NAME)
    }

    fn preflight(&self) -> anyhow::Result<Database> {
        let path = self.0.join("candidate.db");
        std::fs::copy(self.path(), &path)?;
        crate::backup_restore::preflight_candidate(&path)?;
        let copy = Database::new(&path)?;
        prepare_indexes(&copy)?;
        Ok(copy)
    }

    fn restore_and_edit(&self, edit: impl FnOnce(&Database)) -> anyhow::Result<()> {
        let live = Database::new(&self.0.join("grimodex.db"))?;
        live.migrate()?;
        let authority = crate::WorkspaceAuthority::from_database_for_test(live, self.0.clone())?;
        let state = crate::WorkspaceState {
            inner: std::sync::Mutex::new(Some(crate::ActiveWorkspace::new(authority))),
            safe_mode: Default::default(),
            switching: crate::WorkspaceLifecycleCompatibilityView::new(false),
            open_lock: Default::default(),
        };
        crate::backup_restore::restore_backup_core(&state, Self::NAME, || {})?;
        crate::with_db_state(&state, |db| {
            let epoch = db.with_conn(|conn| get_current_epoch(conn, PROJECT))?;
            assert_eq!(epoch.expect("restored project epoch").reason, "restore");
            edit(db);
            Ok(())
        })?;
        Ok(())
    }

    fn check_both(&self, edit: impl Fn(&Database)) -> anyhow::Result<()> {
        edit(&self.preflight()?);
        self.restore_and_edit(edit)
    }
}

fn prepare_indexes(copy: &Database) -> anyhow::Result<()> {
    // backup_to が空にした索引を、製品の復元と同じ順で最初の保存前に再構築する。
    copy.rebuild_fts_if_stale()?;
    copy.flush_pending_codex_fts()?;
    Ok(())
}

fn create_note(db: &Database) -> i64 {
    let note = create_node(db, PROJECT, NOTE, "note", None);
    assert_eq!(note.get("contextMode"), Some(&Value::Null));
    note["version"].as_i64().expect("note version")
}

const PAYOFF_SCENE: &str = "payoff-scene";

fn save_payoff_scene(db: &Database, request: &str, prefix: &str) {
    let scene = snapshot(db, PROJECT, PAYOFF_SCENE);
    let version = scene["version"].as_i64().expect("scene version");
    let rows = foreshadow_rows(db);
    let root_version = rows[0][0]["version"].as_i64().expect("foreshadow version");
    let mut input = body(PAYOFF_SCENE, request, version, &format!("{prefix}回収"));
    let from_pos = prefix.chars().count() as i64 + 1;
    input.content_json = json!({
        "type": "doc", "content": [{"type": "paragraph", "content": [
            {"type": "text", "text": prefix},
            {"type": "text", "text": "回収", "marks": [
                {"type": "foreshadowPayoff", "attrs": {
                    "foreshadowId": "foreshadow", "baseVersion": root_version
                }}
            ]}
        ]}]
    })
    .to_string();
    input.authorship_spans.clear();
    input
        .foreshadow_payoffs
        .push(super::SceneForeshadowPayoffInput {
            foreshadow_id: "foreshadow".into(),
            base_version: Some(root_version),
            from_pos,
            to_pos: from_pos + 2,
        });
    input
        .foreshadow_base_versions
        .insert("foreshadow".into(), root_version);
    saved(db, input);
    let after = foreshadow_rows(db);
    assert_eq!(after[0][0]["payoff_scene_id"], PAYOFF_SCENE);
    assert_eq!(after[0][0]["payoff_from_pos"], from_pos);
    assert_eq!(after[0][0]["payoff_to_pos"], from_pos + 2);
    assert!(after[2].is_empty());
}

fn create_payoff(db: &Database) {
    create_node(db, PROJECT, PAYOFF_SCENE, "scene", None);
    create_foreshadow(db);
    save_payoff_scene(db, "place-payoff", "ここで");
}

fn move_payoff(db: &Database) {
    save_payoff_scene(db, "move-payoff", "追記。ここで");
}

#[test]
fn backup_copy_edits_with_and_without_normal_migration() -> anyhow::Result<()> {
    let db = fixture();
    let version = create_note(&db);
    create_payoff(&db);
    for migrate in [false, true] {
        let backup = Backup::new(&db)?;
        let copy = Database::new(&backup.path())?;
        if migrate {
            copy.migrate()?;
        }
        prepare_indexes(&copy)?;
        assert_eq!(snapshot(&copy, PROJECT, NOTE)["contextMode"], Value::Null);
        assert!(foreshadow_rows(&copy)[2].is_empty());
        rename_and_save(&copy, version);
        move_payoff(&copy);
    }
    Ok(())
}

#[test]
fn backup_copy_edits_after_full_migration() -> anyhow::Result<()> {
    let db = fixture();
    let version = create_note(&db);
    create_payoff(&db);
    for preflight in [true, false] {
        let backup = Backup::new(&db)?;
        let path = backup.path();
        Database::new(&path)?.with_conn(crate::migrate::drop_clock_trigger_for_full_migration)?;
        if preflight {
            crate::backup_restore::preflight_candidate(&path)?;
        } else {
            Database::new(&path)?.migrate()?;
        }
        let copy = Database::new(&path)?;
        prepare_indexes(&copy)?;
        assert_eq!(
            snapshot(&copy, PROJECT, NOTE).get("contextMode"),
            Some(&Value::Null)
        );
        assert!(foreshadow_rows(&copy)[2].is_empty());
        rename_and_save(&copy, version);
        move_payoff(&copy);
    }
    Ok(())
}

#[test]
fn note_rename_and_save_after_backup_preflight() -> anyhow::Result<()> {
    let db = fixture();
    let version = create_note(&db);
    let backup = Backup::new(&db)?;
    rename_and_save(&backup.preflight()?, version);
    Ok(())
}

#[test]
fn note_rename_and_save_after_backup_restore() -> anyhow::Result<()> {
    let db = fixture();
    let version = create_note(&db);
    Backup::new(&db)?.restore_and_edit(|copy| rename_and_save(copy, version))
}

#[test]
fn note_body_only_after_backup_preflight() -> anyhow::Result<()> {
    let db = fixture();
    let version = create_note(&db);
    let backup = Backup::new(&db)?;
    saved(
        &backup.preflight()?,
        body(NOTE, "note-body", version, "本文"),
    );
    Ok(())
}

#[test]
fn note_body_only_after_backup_restore() -> anyhow::Result<()> {
    let db = fixture();
    let version = create_note(&db);
    Backup::new(&db)?.restore_and_edit(|copy| {
        saved(copy, body(NOTE, "note-body", version, "本文"));
    })
}

#[test]
fn payoff_move_after_backup_preflight() -> anyhow::Result<()> {
    let db = fixture();
    create_payoff(&db);
    let backup = Backup::new(&db)?;
    move_payoff(&backup.preflight()?);
    Ok(())
}

#[test]
fn payoff_move_after_backup_restore() -> anyhow::Result<()> {
    let db = fixture();
    create_payoff(&db);
    Backup::new(&db)?.restore_and_edit(move_payoff)
}

#[test]
fn plain_scene_body_after_backup_preflight_and_restore() -> anyhow::Result<()> {
    const SCENE: &str = "plain-scene";
    let db = fixture();
    create_node(&db, PROJECT, SCENE, "scene", None);
    let version = saved(&db, body(SCENE, "plain-scene-first", 0, "本文")).content_version;
    Backup::new(&db)?.check_both(|copy| {
        saved(copy, body(SCENE, "plain-scene-edit", version, "追記。本文"));
    })
}

#[test]
fn manual_event_update_after_backup_preflight_and_restore() -> anyhow::Result<()> {
    use crate::agent_writes::{
        agent_event_create_with_authority_impl, agent_event_update_with_authority_impl,
        collect_event_snapshot, RendererCanonicalWriteContext,
    };

    let human = |request: &str| -> RendererCanonicalWriteContext {
        serde_json::from_value(json!({
            "requestId": request, "eventUid": request, "origin": "human",
            "authorityRoute": "human-direct", "caller": "human-ui",
            "controls": ["runtime-policy", "actor-context", "typed-writer", "occ",
                         "change-event", "change-feed"]
        }))
        .expect("human write context")
    };
    let db = fixture();
    let created = agent_event_create_with_authority_impl(
        &db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "sessionId": SESSION, "surface": "manual",
            "requestId": "create-event", "eventId": "event", "title": "出来事",
            "startTime": 10, "startGranularity": "day"
        }))?,
        Some(human("create-event")),
    )?;
    Backup::new(&db)?.check_both(|copy| {
        agent_event_update_with_authority_impl(
            copy,
            serde_json::from_value(json!({
                "projectId": PROJECT, "sessionId": SESSION, "surface": "manual",
                "eventId": "event", "baseVersion": created["version"], "title": "改題"
            }))
            .expect("event patch"),
            human("edit-event"),
        )
        .expect("update event");
        let updated = copy
            .with_conn(|conn| collect_event_snapshot(conn, "event"))
            .expect("read updated event");
        assert_eq!(updated["eventData"]["title"], "改題");
    })
}

#[test]
fn foreshadow_title_after_backup_preflight_and_restore() -> anyhow::Result<()> {
    let db = fixture();
    create_payoff(&db);
    Backup::new(&db)?.check_both(|copy| {
        let before = foreshadow_rows(copy);
        let root = &before[0][0];
        foreshadow::update(
            copy,
            "foreshadow".into(),
            serde_json::from_value(json!({
                "projectId": PROJECT, "sessionId": SESSION, "origin": "human",
                "requestId": "edit-foreshadow", "eventUid": "edit-foreshadow",
                "baseVersion": root["version"], "title": "改題"
            }))
            .expect("foreshadow patch"),
        )
        .expect("update foreshadow");
        let after = foreshadow_rows(copy);
        assert_eq!(after[0][0]["title"], "改題");
        for column in ["payoff_scene_id", "payoff_from_pos", "payoff_to_pos"] {
            assert_eq!(after[0][0][column], root[column]);
        }
    })
}
