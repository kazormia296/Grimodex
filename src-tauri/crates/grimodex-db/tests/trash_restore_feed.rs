//! ゴミ箱から復元した項目を、通常の書き手で更新・削除できることを保証する。
//! 復元直後の書き込みが変更台帳に拒否されず成功することを、操作ごとに検証する。

#[path = "support/codex_fts.rs"]
mod codex_fts;
#[path = "../test-support/adapter.rs"]
mod test_support;

use grimodex_db::agent_writes::{
    renderer_codex_delete_impl, renderer_codex_update_impl, AgentCodexDeletePayload,
    AgentCodexUpdatePayload, RendererCanonicalWriteContext,
};
use grimodex_db::domain_writes::{
    tree_node_delete, tree_node_patch, TreeNodeDeletePayload, TreeNodePatchPayload,
};
use grimodex_db::scene_body::{save_scene_body_bundle, SaveSceneBodyBundlePayload};
use grimodex_db::{foreshadow, map_writes, snippet_writes, trash_bin, Database};
use serde_json::{json, Value};

const PROJECT_ID: &str = "default-project";
const WRITE_CONTROLS: [&str; 6] = [
    "runtime-policy",
    "actor-context",
    "typed-writer",
    "occ",
    "change-event",
    "change-feed",
];

fn db() -> Database {
    test_support::current_schema_memory().expect("current-schema fixture")
}

fn restore(db: &Database, id: &str, sub_kind: &str, value: Value) -> String {
    let create: trash_bin::TrashBinCreatePayload = serde_json::from_value(json!({
        "id": id, "projectId": PROJECT_ID, "kind": "structure-item", "subKind": sub_kind,
        "originSceneId": null, "originCodexId": null, "previewText": "x", "previewMeta": null,
        "payload": value.to_string(), "charCount": 0, "isInteresting": true,
        "deletedAt": "2026-08-13T00:00:00Z"
    }))
    .expect("trash create payload");
    trash_bin::create(db, create).expect("create the trash record");
    let request: trash_bin::TrashBinRestorePayload = serde_json::from_value(json!({
        "requestId": format!("restore:{id}"), "sessionId": "session-1",
        "projectId": PROJECT_ID, "itemId": id
    }))
    .expect("restore payload");
    trash_bin::restore(db, request).expect("restore").new_id
}

fn version(db: &Database, table: &str, id: &str) -> i64 {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            &format!("SELECT version FROM {table} WHERE id = ?1"),
            [id],
            |row| row.get(0),
        )?)
    })
    .expect("version")
}

fn restore_scene(db: &Database) -> String {
    restore(
        db,
        "probe-scene",
        "scene",
        json!({
            "originalId": "old-scene", "title": "Restored", "body": "{\"type\":\"doc\",\"content\":[]}",
            "beats": "[]", "povCharacterId": null, "folderHintId": null, "folderHintName": null,
            "metadata": { "synopsis": "s", "status": "draft", "nodeType": "scene",
                "locationId": null, "sortOrder": "b0", "storyTimeOrder": null, "storyTimeLabel": null },
            "charCount": 0
        }),
    )
}

fn tree_patch_payload(db: &Database, id: &str) -> TreeNodePatchPayload {
    serde_json::from_value(json!({
        "projectId": PROJECT_ID, "requestId": "probe-patch", "sessionId": "session-1",
        "eventUid": "probe-patch-event", "origin": "human", "nodeId": id,
        "baseVersion": version(db, "tree_nodes", id), "bumpVersion": true,
        "updatedAt": "2026-11-22T00:00:00.000Z", "patch": { "title": "Edited" }
    }))
    .expect("patch payload")
}

fn tree_delete_payload(id: &str) -> TreeNodeDeletePayload {
    serde_json::from_value(json!({
        "projectId": PROJECT_ID, "requestId": "probe-delete", "sessionId": "session-1",
        "eventUid": "probe-delete-event", "origin": "human", "nodeId": id
    }))
    .expect("delete payload")
}

fn restore_codex_entry(db: &Database) -> String {
    restore(
        db,
        "probe-codex",
        "codex-entry",
        json!({ "originalId": "old-entry", "name": "Restored", "category": "character" }),
    )
}

#[test]
fn trash_codex_restore_flushes_both_indexes() -> anyhow::Result<()> {
    let db = db();
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE projects SET language='en' WHERE id=?1",
            [PROJECT_ID],
        )?;
        Ok(())
    })?;
    restore_codex_entry(&db);
    codex_fts::assert_writer_fts(&db, "trash Codex restore", None)
}

fn codex_write_context(request_id: &str) -> RendererCanonicalWriteContext {
    serde_json::from_value(json!({
        "requestId": request_id, "eventUid": format!("{request_id}-event"),
        "origin": "human", "authorityRoute": "human-direct", "caller": "human-ui",
        "controls": WRITE_CONTROLS
    }))
    .expect("context")
}

fn restore_snippet(db: &Database) -> String {
    restore(
        db,
        "probe-snippet",
        "snippet",
        json!({
            "originalId": "old-snippet", "title": "Restored", "contentSource": "human",
            "body": "{\"type\":\"doc\",\"content\":[]}"
        }),
    )
}

fn restore_foreshadow(db: &Database) -> String {
    restore(
        db,
        "probe-foreshadow",
        "foreshadow",
        json!({ "originalId": "old-foreshadow", "title": "Restored" }),
    )
}

fn restore_grid_chapter(db: &Database) -> String {
    restore(
        db,
        "probe-grid-chapter",
        "grid-chapter",
        json!({ "originalId": "old-chapter", "title": "Restored", "sortOrder": "a0" }),
    )
}

// 復元した場面のタイトルをツリーの更新 API で変更できる。
#[test]
fn restored_scene_can_be_patched() {
    let db = db();
    let id = restore_scene(&db);
    tree_node_patch(&db, tree_patch_payload(&db, &id)).expect("author can edit the restored scene");
}

// 復元した場面をツリーの削除 API で削除できる。
#[test]
fn restored_scene_can_be_deleted() {
    let db = db();
    let id = restore_scene(&db);
    tree_node_delete(&db, tree_delete_payload(&id)).expect("author can delete the restored scene");
}

// 復元した場面の本文を保存 API で書き換えられる。
#[test]
fn restored_scene_body_can_be_saved() {
    let db = db();
    let id = restore_scene(&db);
    let base_version = version(&db, "tree_nodes", &id);
    let save: SaveSceneBodyBundlePayload = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "requestId": "probe-body", "sessionId": "session-1",
        "eventUid": "probe-body-event", "origin": "human", "sceneId": id,
        "baseVersion": base_version, "updatedAt": "2026-11-22T00:00:00.000Z",
        "contentJson": json!({
            "type": "doc", "content": [{
                "type": "paragraph", "content": [{ "type": "text", "text": "Edited" }]
            }]
        }).to_string(),
        "charCount": 6, "docContentSize": 8, "unplacedBeatsDoc": "[]", "includeSidecars": false,
        "authorshipSpans": [], "foreshadowSetups": [], "foreshadowPayoffs": [],
        "foreshadowBaseVersions": {}, "annotationAnchors": [], "beatMentions": [],
        "beatPovOverrides": []
    }))
    .expect("scene body payload");
    let saved = save_scene_body_bundle(&db, save).expect("author can save the restored scene body");
    assert_eq!(saved.content_version, base_version + 1);
}

// 復元した Codex 項目の名前を renderer の更新 API で変更できる。
#[test]
fn restored_codex_entry_can_be_updated() {
    let db = db();
    let id = restore_codex_entry(&db);
    let update: AgentCodexUpdatePayload = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "sessionId": "session-1", "surface": "manual",
        "entryId": id, "baseVersion": version(&db, "codex_entries", &id), "name": "Edited"
    }))
    .expect("update payload");
    renderer_codex_update_impl(&db, update, codex_write_context("probe-update"))
        .expect("author can edit the restored entry");
}

// 復元した Codex 項目を renderer の削除 API で削除できる。
#[test]
fn restored_codex_entry_can_be_deleted() {
    let db = db();
    let id = restore_codex_entry(&db);
    let delete: AgentCodexDeletePayload = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "sessionId": "session-1", "surface": "manual",
        "entryId": id, "baseVersion": version(&db, "codex_entries", &id)
    }))
    .expect("codex delete payload");
    renderer_codex_delete_impl(&db, delete, codex_write_context("probe-delete"))
        .expect("author can delete the restored entry");
}

// 復元したスニペットのタイトルを通常の更新 API で変更できる。
#[test]
fn restored_snippet_can_be_updated() {
    let db = db();
    let id = restore_snippet(&db);
    let update = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "requestId": "probe-update", "sessionId": "session-1",
        "eventUid": "probe-update-event", "origin": "human", "authorityRoute": "human-direct",
        "caller": "human-ui", "controls": WRITE_CONTROLS,
        "snippetId": id, "baseVersion": version(&db, "snippets", &id), "title": "Edited"
    }))
    .expect("snippet update payload");
    snippet_writes::update(&db, update).expect("author can edit the restored snippet");
}

// 復元したスニペットを通常の削除 API で削除できる。
#[test]
fn restored_snippet_can_be_deleted() {
    let db = db();
    let id = restore_snippet(&db);
    let delete = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "requestId": "probe-delete", "sessionId": "session-1",
        "eventUid": "probe-delete-event", "origin": "human", "authorityRoute": "human-direct",
        "caller": "human-ui", "controls": WRITE_CONTROLS,
        "snippetId": id, "baseVersion": version(&db, "snippets", &id)
    }))
    .expect("snippet delete payload");
    snippet_writes::delete(&db, delete).expect("author can delete the restored snippet");
}

// 復元した伏線のタイトルを通常の更新 API で変更できる。
#[test]
fn restored_foreshadow_can_be_updated() {
    let db = db();
    let id = restore_foreshadow(&db);
    let update = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "requestId": "probe-update", "sessionId": "session-1",
        "eventUid": "probe-update-event", "origin": "human",
        "baseVersion": version(&db, "foreshadows", &id), "title": "Edited"
    }))
    .expect("foreshadow update payload");
    foreshadow::update(&db, id, update).expect("author can edit the restored foreshadow");
}

// 復元した伏線を通常の削除 API で削除できる。
#[test]
fn restored_foreshadow_can_be_deleted() {
    let db = db();
    let id = restore_foreshadow(&db);
    let delete = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "requestId": "probe-delete", "sessionId": "session-1",
        "eventUid": "probe-delete-event", "origin": "human",
        "id": id, "baseVersion": version(&db, "foreshadows", &id)
    }))
    .expect("foreshadow delete payload");
    foreshadow::delete(&db, delete).expect("author can delete the restored foreshadow");
}

// 復元した伏線を、場面の本文保存（伏線の sidecar つき）で場面に付けられる。この経路は台帳の
// before を正規の写しから作るので、復元の after が行の写しのままだと拒否される。
#[test]
fn restored_foreshadow_can_be_anchored_by_a_scene_body_save() {
    let db = db();
    let scene_id = restore_scene(&db);
    let foreshadow_id = restore_foreshadow(&db);
    let foreshadow_version = version(&db, "foreshadows", &foreshadow_id);
    let mut base_versions = serde_json::Map::new();
    base_versions.insert(foreshadow_id.clone(), json!(foreshadow_version));
    let save: SaveSceneBodyBundlePayload = serde_json::from_value(json!({
        "projectId": PROJECT_ID, "requestId": "probe-anchor", "sessionId": "session-1",
        "eventUid": "probe-anchor-event", "origin": "human", "sceneId": scene_id,
        "baseVersion": version(&db, "tree_nodes", &scene_id),
        "updatedAt": "2026-11-22T00:00:00.000Z",
        "contentJson": json!({
            "type": "doc", "content": [{
                "type": "paragraph", "content": [{ "type": "text", "text": "Edited" }]
            }]
        }).to_string(),
        "charCount": 6, "docContentSize": 8, "unplacedBeatsDoc": "[]", "includeSidecars": true,
        "authorshipSpans": [],
        "foreshadowSetups": [{
            "id": "probe-setup", "foreshadowId": foreshadow_id,
            "baseVersion": foreshadow_version, "fromPos": 1, "toPos": 7
        }],
        "foreshadowPayoffs": [],
        "foreshadowBaseVersions": base_versions, "annotationAnchors": [], "beatMentions": [],
        "beatPovOverrides": []
    }))
    .expect("scene body payload");
    save_scene_body_bundle(&db, save).expect("author can anchor the restored foreshadow");
}

// 復元した Grid の章のタイトルをツリーの更新 API で変更できる。
#[test]
fn restored_grid_chapter_can_be_patched() {
    let db = db();
    let id = restore_grid_chapter(&db);
    tree_node_patch(&db, tree_patch_payload(&db, &id))
        .expect("author can edit the restored Grid chapter");
}

// 復元した Grid の章をツリーの削除 API で削除できる。
#[test]
fn restored_grid_chapter_can_be_deleted() {
    let db = db();
    let id = restore_grid_chapter(&db);
    tree_node_delete(&db, tree_delete_payload(&id))
        .expect("author can delete the restored Grid chapter");
}

#[test]
fn map_codex_writers_flush_both_indexes() -> anyhow::Result<()> {
    let db = db();
    db.with_conn(|conn| {
        conn.execute("UPDATE projects SET language='en' WHERE id=?1", [PROJECT_ID])?;
        conn.execute_batch(
            "INSERT INTO map_boards(id, project_id, title) VALUES ('fts-board', 'default-project', 'Board');
             INSERT INTO map_frames(id, board_id, title, x, y, width, height)
                  VALUES ('fts-frame', 'fts-board', 'Synthetic frame', 0, 0, 400, 300);",
        )?;
        Ok(())
    })?;
    let sticky = restore(
        &db,
        "fts-sticky",
        "map-sticky",
        json!({
            "boardId": "fts-board", "x": 1.0, "y": 2.0, "title": "Synthetic sticky", "body": "{}"
        }),
    );
    let position: String = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT id FROM map_node_positions WHERE sticky_id=?1",
            [&sticky],
            |row| row.get(0),
        )?)
    })?;
    for (kind, fields) in [
        (
            "promote-sticky",
            json!({"targetType": "codex", "newEntityId": "promoted-entry",
            "body": "{}", "stickyId": sticky, "positionId": position}),
        ),
        (
            "extract-frame-to-codex",
            json!({"codexId": "frame-entry", "content": "{}", "frameId": "fts-frame",
            "positions": [{"id": "frame-position", "boardId": "fts-board", "nodeRefType": "codex",
                "codexEntryId": "frame-entry", "x": 0, "y": 0, "pinned": 0, "zIndex": 0,
                "createdAt": "now", "updatedAt": "now"}]}),
        ),
    ] {
        let mut wire = json!({"kind": kind, "requestId": kind, "eventUid": kind,
            "origin": "human", "sessionId": "session-1", "projectId": PROJECT_ID,
            "boardId": "fts-board", "codexType": "character", "title": kind,
            "createdAt": "now", "updatedAt": "now"});
        wire.as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        map_writes::apply_map_write(&db, serde_json::from_value(wire)?)?;
        codex_fts::assert_writer_fts(&db, kind, None)?;
    }
    Ok(())
}

// 復元した付箋を、Map の昇格（付箋の削除を伴う）で snippet にできる。付箋の復元の台帳の key は
// 通常の書き手の key と違うので、直す前から通る。
#[test]
fn restored_map_sticky_can_be_promoted() {
    let db = db();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO map_boards (id, project_id, title) VALUES ('probe-board', ?1, 'Board')",
            [PROJECT_ID],
        )?;
        Ok(())
    })
    .expect("board");
    let id = restore(
        &db,
        "probe-sticky",
        "map-sticky",
        json!({ "boardId": "probe-board", "x": 1.0, "y": 2.0, "title": "Idea", "body": "{}" }),
    );
    let position_id: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT id FROM map_node_positions WHERE sticky_id = ?1",
                [&id],
                |row| row.get(0),
            )?)
        })
        .expect("sticky position");
    let promote = serde_json::from_value(json!({
        "kind": "promote-sticky", "requestId": "probe-promote", "sessionId": "session-1",
        "eventUid": "probe-promote-event", "origin": "human", "projectId": PROJECT_ID,
        "boardId": "probe-board", "targetType": "snippet", "newEntityId": "probe-promoted",
        "title": "Idea", "body": "{}", "positionId": position_id, "stickyId": id,
        "createdAt": "2026-12-04T00:00:00.000Z", "updatedAt": "2026-12-04T00:00:00.000Z"
    }))
    .expect("promote payload");
    map_writes::apply_map_write(&db, promote).expect("author can promote the restored sticky");
}
