#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use serde_json::{json, Value};

use super::{restore_scene_revision, RestoreSceneRevisionPayload};
use crate::{
    canonical_feed_snapshots::canonical_tree_node_snapshot,
    domain_writes::{project_create, tree_node_create, tree_node_delete, tree_node_patch},
    revision_writes::{
        create_revision, CreateRevisionRequest, RevisionEntityType, RevisionSnapshotType,
    },
    scene_body::{save_scene_body_bundle, SaveSceneBodyBundlePayload},
    test_support::current_schema_memory,
    Database,
};

const PROJECT: &str = "note-restore-project";
const NOTE: &str = "restore-note";
const SESSION: &str = "note-restore-session";
const NOW: &str = "2026-12-08T00:00:00.000Z";

fn doc(text: &str) -> String {
    json!({"type": "doc", "content": [{"type": "paragraph", "content": [
        {"type": "text", "text": text}
    ]}]})
    .to_string()
}

fn create_project(db: &Database, id: &str) {
    project_create(
        db,
        serde_json::from_value(json!({
            "projectId": id, "requestId": format!("create-{id}"), "sessionId": SESSION,
            "eventUid": format!("create-{id}"), "origin": "human", "title": id,
            "createdAt": NOW, "updatedAt": NOW
        }))
        .expect("project payload"),
    )
    .expect("create project");
}

fn fixture(node_type: &str) -> Database {
    let db = current_schema_memory().expect("current schema");
    create_project(&db, PROJECT);
    tree_node_create(
        &db,
        serde_json::from_value(json!({
            "id": NOTE, "projectId": PROJECT, "requestId": "create-note",
            "eventUid": "create-note", "sessionId": SESSION, "origin": "human",
            "nodeType": node_type, "title": "ノート", "sortOrder": "a0"
        }))
        .expect("node payload"),
    )
    .expect("create node");
    db
}

fn node(db: &Database) -> Value {
    db.with_conn(|conn| canonical_tree_node_snapshot(conn, PROJECT, NOTE))
        .expect("read node")
}

fn version(db: &Database) -> i64 {
    node(db)["version"].as_i64().expect("version")
}

fn save(db: &Database, request: &str, text: &str) {
    let char_count = text.chars().count();
    let payload: SaveSceneBodyBundlePayload = serde_json::from_value(json!({
        "projectId": PROJECT, "sceneId": NOTE, "requestId": request, "sessionId": SESSION,
        "eventUid": request, "origin": "human", "includeSidecars": true,
        "baseVersion": version(db), "updatedAt": NOW, "contentJson": doc(text),
        "charCount": char_count, "placedBeatPreview": "[]", "unplacedBeatsDoc": "[]",
        "authorshipSpans": [], "foreshadowSetups": [], "foreshadowPayoffs": [],
        "foreshadowBaseVersions": {}, "annotationAnchors": [], "beatMentions": [],
        "beatPovOverrides": [], "docContentSize": char_count + 2
    }))
    .expect("body payload");
    save_scene_body_bundle(db, payload).expect("save body");
}

fn keep_revision(db: &Database, text: &str) -> String {
    create_revision(
        db,
        CreateRevisionRequest {
            project_id: PROJECT.to_string(),
            // The editor records a note's versions as `scene` too.
            entity_type: RevisionEntityType::Scene,
            entity_id: NOTE.to_string(),
            content: doc(text),
            snapshot_type: RevisionSnapshotType::Manual,
        },
    )
    .expect("create revision")
    .id
}

fn restore(
    db: &Database,
    request: &str,
    revision_id: &str,
    text: &str,
) -> RestoreSceneRevisionPayload {
    RestoreSceneRevisionPayload {
        request_id: request.to_string(),
        session_id: SESSION.to_string(),
        project_id: PROJECT.to_string(),
        entity_type: "scene".to_string(),
        entity_id: NOTE.to_string(),
        revision_id: revision_id.to_string(),
        content: doc(text),
        current_content: node(db)["content"].as_str().unwrap_or_default().to_string(),
        expected_version: version(db),
        char_count: text.chars().count() as i64,
        placed_beat_preview: None,
    }
}

fn scene_only_counts(db: &Database) -> (i64, i64, i64) {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT (SELECT COUNT(*) FROM narrative_scene_scope_bindings),
                    (SELECT COUNT(*) FROM narrative_field_authority),
                    (SELECT COUNT(*) FROM state_snapshots)",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?)
    })
    .expect("count scene-only rows")
}

fn rename_and_delete(db: &Database) {
    tree_node_patch(
        db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "nodeId": NOTE, "requestId": "rename", "sessionId": SESSION,
            "eventUid": "rename", "origin": "human", "patch": {"title": "改題"},
            "baseVersion": version(db), "bumpVersion": false, "updatedAt": NOW
        }))
        .expect("patch payload"),
    )
    .expect("rename after restore");
    tree_node_delete(
        db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "nodeId": NOTE, "requestId": "delete", "sessionId": SESSION,
            "eventUid": "delete", "origin": "human"
        }))
        .expect("delete payload"),
    )
    .expect("delete after restore");
}

#[test]
fn restores_a_note_revision_and_keeps_its_history_continuous() {
    let db = fixture("note");
    save(&db, "first", "最初の文");
    let revision = keep_revision(&db, "最初の文");
    save(&db, "second", "書き直した文");
    let before = scene_only_counts(&db);

    let payload = restore(&db, "restore", &revision, "最初の文");
    let result = restore_scene_revision(&db, payload.clone()).expect("restore note revision");
    assert_eq!(node(&db)["content"], doc("最初の文"));
    assert_eq!(result.version, version(&db));
    assert_eq!(scene_only_counts(&db), before);
    assert!(
        restore_scene_revision(&db, payload)
            .expect("replay")
            .replayed
    );

    save(&db, "third", "復元の後の文");
    rename_and_delete(&db);
}

#[test]
fn restores_a_note_that_has_no_feed_history_yet() {
    // A note written by an earlier release has rows but no Feed head.
    let db = current_schema_memory().expect("current schema");
    create_project(&db, PROJECT);
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, content, sort_order, version)
             VALUES (?1, ?2, 'note', 'ノート', ?3, 'a0', 7)",
            [NOTE, PROJECT, &doc("今の文")],
        )?;
        Ok(())
    })
    .expect("seed legacy note");
    let revision = keep_revision(&db, "前の文");

    let payload = restore(&db, "restore", &revision, "前の文");
    restore_scene_revision(&db, payload).expect("restore legacy note");
    save(&db, "after", "復元の後の文");
    rename_and_delete(&db);
}

#[test]
fn refuses_a_folder_and_a_stale_note_version_without_writing() {
    let folder = fixture("folder");
    let revision = keep_revision(&folder, "文");
    let payload = restore(&folder, "restore-folder", &revision, "文");
    let error = restore_scene_revision(&folder, payload).expect_err("folder");
    assert!(error.to_string().contains("PROJECT_MISMATCH"), "{error}");

    let db = fixture("note");
    save(&db, "first", "最初の文");
    let revision = keep_revision(&db, "最初の文");
    save(&db, "second", "書き直した文");
    let mut stale = restore(&db, "restore-stale", &revision, "最初の文");
    stale.expected_version -= 1;
    let unchanged = node(&db);
    let error = restore_scene_revision(&db, stale).expect_err("stale version");
    assert!(error.to_string().contains("VERSION_MISMATCH"), "{error}");
    let mut foreign = restore(&db, "restore-foreign", &revision, "最初の文");
    foreign.project_id = "default-project".to_string();
    let error = restore_scene_revision(&db, foreign).expect_err("other project");
    assert!(error.to_string().contains("PROJECT_MISMATCH"), "{error}");
    assert_eq!(node(&db), unchanged);
}
