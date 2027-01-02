use super::tree_create_undo::save_body;
use super::{fixture, tree_create_payload, tree_delete_payload, tree_patch_payload};
use crate::canonical_feed_snapshots::object_key_identity;
use crate::domain_writes::{
    tree_node_create, tree_node_delete, tree_node_patch, TreeNodeCreatePayload,
    TreeNodeDeletePayload,
};
use crate::narrative_extraction::change_feed::{narrative_object_key, NarrativeChangeOrigin};
use crate::narrative_extraction::{
    read_narrative_scene_scope, update_narrative_scene_scope, NarrativeSceneScopeUpdatePayload,
    NarrativeSceneScopeUpdateV1,
};
use crate::Database;
use grimodex_core::narrative_scene_scope::NarrativeScopeConstraintV1;
use rusqlite::OptionalExtension;
use serde_json::{json, Value};

fn create(db: &Database, id: &str, kind: &str, order: &str, parent: Option<&str>) {
    tree_node_create(db, tree_create_payload(id, kind, order, parent)).unwrap();
}

const BODY: &str =
    r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Draft"}]}]}"#;
/// 製品の schema で読み直して保存した時の形（既定の属性と末尾の空の段落が足る）。
const RESAVED: &str = r#"{"type":"doc","content":[{"type":"paragraph","attrs":{"lintDisabled":null},"content":[{"type":"text","text":"Dr"},{"type":"text","marks":[{"type":"bold"}],"text":"aft"}]},{"type":"paragraph","attrs":{"lintDisabled":null}}]}"#;

fn set(db: &Database, column: &str, value: &str) {
    db.with_conn(|conn| {
        conn.execute(
            &format!("UPDATE tree_nodes SET {column} = ?1 WHERE id = 's'"),
            [value],
        )?;
        Ok(())
    })
    .unwrap();
}

/// フォルダ（シーンとノート入り）を削除し、取り消しで戻した状態を作る。
fn deleted_and_restored() -> (Database, Value) {
    let db = fixture();
    let nodes = [
        ("f", "folder", "z1", None),
        ("s", "scene", "z2", Some("f")),
        ("n", "note", "z3", Some("f")),
    ];
    let payload = |id, kind, order, parent| {
        let mut payload = tree_create_payload(id, kind, order, parent);
        payload.content = (id == "s").then(|| BODY.to_owned());
        payload
    };
    for (id, kind, order, parent) in nodes {
        tree_node_create(&db, payload(id, kind, order, parent)).unwrap();
    }
    let deleted = tree_node_delete(&db, tree_delete_payload("f")).unwrap();
    for (id, kind, order, parent) in nodes {
        let restore: TreeNodeCreatePayload = replay_of(
            &deleted,
            NarrativeChangeOrigin::Undo,
            payload(id, kind, order, parent),
        );
        tree_node_create(&db, restore).unwrap();
    }
    (db, deleted)
}

fn replay_of<T: Replay>(deleted: &Value, origin: NarrativeChangeOrigin, mut payload: T) -> T {
    let text = |key: &str| Some(deleted[key].as_str().unwrap().to_owned());
    payload.replay(
        origin,
        text("maintenanceTransactionId"),
        text("undoJournalId"),
    );
    payload
}

trait Replay {
    fn replay(
        &mut self,
        origin: NarrativeChangeOrigin,
        tx: Option<String>,
        journal: Option<String>,
    );
}

macro_rules! replay {
    ($payload:ty) => {
        impl Replay for $payload {
            fn replay(
                &mut self,
                origin: NarrativeChangeOrigin,
                tx: Option<String>,
                journal: Option<String>,
            ) {
                self.request_id.push_str("-replay");
                self.event_uid.push_str("-replay");
                self.origin = origin;
                self.original_transaction_id = tx;
                self.undo_journal_id = journal;
            }
        }
    };
}
replay!(TreeNodeCreatePayload);
replay!(TreeNodeDeletePayload);

fn redo(db: &Database, deleted: &Value) -> anyhow::Result<Value> {
    tree_node_delete(
        db,
        replay_of(
            deleted,
            NarrativeChangeOrigin::Redo,
            tree_delete_payload("f"),
        ),
    )
}

const ARCHIVE: &str = "2026-01-02T00:00:00Z";

fn mounted_subtree(already_archived: bool) -> Database {
    let db = fixture();
    create(&db, "earlier", "scene", "Zz", None);
    patch(&db, "earlier", ARCHIVE, json!({"archivedAt": ARCHIVE})).unwrap();
    create(&db, "f", "folder", "a2", None);
    let mut folder = tree_create_payload("dir", "folder", "a0", Some("f"));
    folder.source_uri = Some("external-root://r/dir".into());
    tree_node_create(&db, folder).unwrap();
    if already_archived {
        patch(&db, "dir", ARCHIVE, json!({"archivedAt": ARCHIVE})).unwrap();
    }
    for (id, kind, key) in [("draft", "scene", "a0"), ("memo", "note", "a1")] {
        let mut node = tree_create_payload(id, kind, key, Some("dir"));
        node.content = Some(BODY.into());
        tree_node_create(&db, node).unwrap();
    }
    create(&db, "group", "folder", "a2", Some("dir"));
    create(&db, "nested", "scene", "a0", Some("group"));
    create(&db, "visible", "scene", "a1", Some("f"));
    let mut file = tree_create_payload("file", "scene", "file.md", Some("dir"));
    file.source_uri = Some("external-root://r/dir/file.md".into());
    file.content = Some(BODY.into());
    tree_node_create(&db, file).unwrap();
    patch(&db, "file", ARCHIVE, json!({"archivedAt": ARCHIVE})).unwrap();
    db
}

fn check_listed_drafts(db: &Database) {
    db.with_conn(|conn| {
        let rows = conn
            .prepare(include_str!("../list_nodes.sql"))?
            .query_map(["p1"], |row| {
                Ok((row.get::<_, String>("id")?, row.get::<_, Option<String>>("parent_id")?))
            })?
            .collect::<rusqlite::Result<std::collections::HashMap<_, _>>>()?;
        for id in ["draft", "memo", "group"] {
            assert_eq!(rows[id], None, "{id} must be reachable from the project root");
        }
        assert_eq!(rows["nested"].as_deref(), Some("group"));
        assert!(!rows.contains_key("file"));
        assert!(!rows.contains_key("dir"));
        let keys = conn.prepare("SELECT id FROM tree_nodes WHERE project_id='p1' AND parent_id IS NULL AND sort_order < 'Zz' ORDER BY sort_order")?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(keys, ["draft", "memo", "group"]);
        let count: i64 = conn.query_row(
            "SELECT count(*) FROM tree_nodes WHERE project_id='p1' AND id IN ('draft','memo') AND content=?1",
            [BODY], |row| row.get(0),
        )?;
        assert_eq!(count, 2);
        for id in ["draft", "nested"] {
            assert!(crate::domain_writes::is_live_scene(conn, "p1", id)?);
        }
        Ok(())
    }).unwrap();
}

#[test]
fn mount_missing_chapter_delete_preserves_archives_and_hidden_drafts() {
    let db = mounted_subtree(true);
    let deleted = tree_node_delete(&db, tree_delete_payload("f")).unwrap();
    assert_eq!(deleted["deletedIds"], json!(["f", "dir", "visible"]));
    check_listed_drafts(&db);
    db.with_conn(|conn| {
        let count: i64 = conn.query_row(
            "SELECT count(*) FROM tree_nodes WHERE id='file' AND parent_id IS NULL
               AND archived_at=?1 AND content=?2 AND source_uri='external-root://r/dir/file.md'",
            [ARCHIVE, BODY],
            |row| row.get(0),
        )?;
        assert_eq!(count, 1);
        Ok(())
    })
    .unwrap();
    for node in [
        tree_create_payload("f", "folder", "a2", None),
        tree_create_payload("visible", "scene", "a1", Some("f")),
    ] {
        tree_node_create(&db, replay_of(&deleted, NarrativeChangeOrigin::Undo, node)).unwrap();
    }
    assert_eq!(
        redo(&db, &deleted).unwrap()["deletedIds"],
        json!(["f", "visible"])
    );
    check_listed_drafts(&db);
}

#[test]
fn mount_missing_moves_roll_back_with_chapter_delete() {
    let db = mounted_subtree(false);
    db.with_conn(|conn| {
        conn.execute_batch(
            "CREATE TRIGGER require_detached BEFORE DELETE ON tree_nodes
               WHEN OLD.id = 'f' AND EXISTS (
                   SELECT 1 FROM tree_nodes WHERE id = 'file' AND parent_id IS NULL)
             BEGIN SELECT RAISE(ABORT, 'after archive move'); END;",
        )?;
        Ok(())
    })
    .unwrap();
    let error = tree_node_delete(&db, tree_delete_payload("f")).unwrap_err();
    assert!(error.to_string().contains("after archive move"));
    db.with_conn(|conn| {
        let parent: String = conn.query_row(
            "SELECT parent_id FROM tree_nodes WHERE id = 'file'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(parent, "dir");
        Ok(())
    })
    .unwrap();
}

#[test]
fn mount_missing_scene_undo_follows_archive_state_at_each_delete() {
    for originally_archived in [true, false] {
        let db = fixture();
        let mut scene = tree_create_payload("s", "scene", "a2", None);
        scene.source_uri = Some("external-root://r/s.md".into());
        tree_node_create(&db, scene.clone()).unwrap();
        if originally_archived {
            patch(&db, "s", ARCHIVE, json!({"archivedAt": ARCHIVE})).unwrap();
        }
        let deleted = tree_node_delete(&db, tree_delete_payload("s")).unwrap();
        let undo = |attempt: &str| {
            let mut payload = replay_of(&deleted, NarrativeChangeOrigin::Undo, scene.clone());
            payload.request_id.push_str(attempt);
            payload.event_uid.push_str(attempt);
            tree_node_create(&db, payload).unwrap()
        };
        assert_eq!(
            undo("-1")["archivedAt"],
            json!(originally_archived.then_some(ARCHIVE))
        );
        let next = (!originally_archived).then_some(ARCHIVE);
        patch(
            &db,
            "s",
            "2026-01-03T00:00:00Z",
            json!({"archivedAt": next}),
        )
        .unwrap();
        tree_node_delete(
            &db,
            replay_of(
                &deleted,
                NarrativeChangeOrigin::Redo,
                tree_delete_payload("s"),
            ),
        )
        .unwrap();
        assert_eq!(undo("-2")["archivedAt"], json!(next));
    }
}

fn node_count(db: &Database) -> i64 {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT count(*) FROM tree_nodes WHERE project_id = 'p1'",
            [],
            |row| row.get(0),
        )?)
    })
    .unwrap()
}

fn assert_refused(db: &Database, deleted: &Value, reason: &str) {
    let before = node_count(db);
    let error = redo(db, deleted).unwrap_err().to_string();
    assert_eq!(
        error,
        format!("TREE_DELETE_REDO_CONTENT_CHANGED: version conflict: {reason}")
    );
    assert_eq!(node_count(db), before);
}

#[test]
fn redo_deletes_a_restored_subtree_that_gained_nothing() {
    let (db, deleted) = deleted_and_restored();
    let before = node_count(&db);
    let response = redo(&db, &deleted).unwrap();
    assert_eq!(response["deletedIds"].as_array().unwrap().len(), 3);
    assert_eq!(node_count(&db), before - 3);
}

#[test]
fn redo_is_refused_after_a_node_was_added_inside() {
    let (db, deleted) = deleted_and_restored();
    create(&db, "added", "scene", "z4", Some("f"));
    assert_refused(&db, &deleted, "child node");
}

#[test]
fn redo_is_refused_after_a_user_annotation_but_not_an_ai_one() {
    let annotate = |db: &Database, role: &str| {
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO post_effect_annotations
                   (id, project_id, scene_id, category, content, author_role)
                 VALUES (?1, 'p1', 's', 'review', 'text', ?2)",
                [format!("a-{role}"), role.to_owned()],
            )?;
            Ok(())
        })
        .unwrap();
    };
    let (db, deleted) = deleted_and_restored();
    annotate(&db, "user");
    assert_refused(&db, &deleted, "annotation reply");

    let (db, deleted) = deleted_and_restored();
    annotate(&db, "ai");
    redo(&db, &deleted).unwrap();
}

#[test]
fn redo_is_refused_after_any_recorded_text_changed() {
    let beats = r#"[{"id":"b","content":[{"type":"text","text":"beat"}]}]"#;
    for (column, value, field) in [
        ("content", BODY.replace("Draft", "Draft, more"), "content"),
        ("content", BODY.replace("Draft", "Dra"), "content"),
        ("content", BODY.replace("Draft", "Graft"), "content"),
        ("synopsis", "added".to_owned(), "synopsis"),
        ("intent", "added".to_owned(), "intent"),
        ("unplaced_beats_doc", beats.to_owned(), "unplacedBeatsDoc"),
    ] {
        let (db, deleted) = deleted_and_restored();
        set(&db, column, &value);
        assert_refused(&db, &deleted, &format!("node text '{field}'"));
    }
}

#[test]
fn redo_is_not_refused_when_the_same_text_was_only_saved_again() {
    let (db, deleted) = deleted_and_restored();
    let version = db
        .with_conn(|conn| {
            Ok(
                conn.query_row("SELECT version FROM tree_nodes WHERE id = 's'", [], |row| {
                    row.get::<_, i64>(0)
                })?,
            )
        })
        .unwrap();
    save_body(&db, "s", version, RESAVED);
    redo(&db, &deleted).unwrap();
}

fn patch(
    db: &Database,
    id: &str,
    updated_at: &str,
    patch: serde_json::Value,
) -> anyhow::Result<Value> {
    tree_node_patch(
        db,
        tree_patch_payload(id, patch.as_object().unwrap().clone(), None, updated_at),
    )
}

/// 範囲の画面と同じ書き手で、場面の範囲を保存する。
fn save_scope(db: &Database, id: &str, tag: &str) {
    let binding = db
        .with_read_transaction(|conn| read_narrative_scene_scope(conn, "p1", id))
        .unwrap()
        .binding;
    let mut material_constraint = binding.material_constraint;
    material_constraint.timeline = NarrativeScopeConstraintV1::Unresolved {
        reason: tag.to_owned(),
    };
    update_narrative_scene_scope(
        db,
        NarrativeSceneScopeUpdatePayload {
            project_id: "p1".to_owned(),
            scene_id: id.to_owned(),
            request_id: format!("scope-{id}-{tag}-request"),
            session_id: "tree-session".to_owned(),
            event_uid: format!("scope-{id}-{tag}-event"),
            base_version: binding.version,
            updated_at: "2026-01-02T12:00:00Z".to_owned(),
            scope: NarrativeSceneScopeUpdateV1 {
                schema_version: binding.schema_version,
                compatibility_marker: binding.compatibility_marker,
                query_identity: binding.query_identity,
                material_constraint,
                knowledge_holder: binding.knowledge_holder,
                audience: binding.audience,
            },
        },
    )
    .unwrap();
}

fn scope_identity(id: &str) -> String {
    object_key_identity(&narrative_object_key("scene_scope", id)).unwrap()
}

fn scope_head(db: &Database, id: &str) -> Option<(String, i64)> {
    db.with_conn(|conn| {
        Ok(conn
            .query_row(
                "SELECT after_digest, canonical_sequence
                   FROM narrative_change_object_heads
                  WHERE project_id = 'p1' AND object_identity = ?1",
                [scope_identity(id)],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?)
    })
    .unwrap()
}

fn scope_event_count(db: &Database, id: &str) -> i64 {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT count(*) FROM narrative_change_events
              WHERE project_id = 'p1'
                AND json_extract(object_key_json, '$.kind') = 'scene-scope'
                AND json_extract(object_key_json, '$.sceneId') = ?1",
            [id],
            |row| row.get(0),
        )?)
    })
    .unwrap()
}

fn undo_delete(db: &Database, deleted: &Value, id: &str, order: &str, parent: Option<&str>) {
    tree_node_create(
        db,
        replay_of(
            deleted,
            NarrativeChangeOrigin::Undo,
            tree_create_payload(id, "scene", order, parent),
        ),
    )
    .unwrap();
}

/// フォルダと、そこへ移して範囲の事象を持った場面を作る。
fn moved_scene() -> Database {
    let db = fixture();
    create(&db, "dir", "folder", "z1", None);
    create(&db, "s", "scene", "a0", None);
    patch(
        &db,
        "s",
        "2026-01-02T00:00:00Z",
        json!({"parentId": "dir", "sortOrder": "a1"}),
    )
    .unwrap();
    assert!(scope_head(&db, "s").is_some());
    db
}

/// 範囲を変えた場面は、削除の取り消しの後も範囲を書き換えられる。
#[test]
fn tree_delete_undo_keeps_a_scene_scope_write_accepted() {
    let db = moved_scene();
    let deleted = tree_node_delete(&db, tree_delete_payload("s")).unwrap();
    undo_delete(&db, &deleted, "s", "a1", Some("dir"));
    patch(&db, "s", "2026-01-03T00:00:00Z", json!({"sortOrder": "a2"})).unwrap();
    patch(&db, "s", "2026-01-04T00:00:00Z", json!({"sortOrder": "a3"})).unwrap();
}

/// 範囲を保存した場面は、削除の取り消しの後も範囲の保存と移動ができる。
#[test]
fn tree_delete_undo_keeps_a_scene_scope_save_accepted() {
    let db = fixture();
    create(&db, "s", "scene", "a0", None);
    save_scope(&db, "s", "first");
    assert!(scope_head(&db, "s").is_some());
    let deleted = tree_node_delete(&db, tree_delete_payload("s")).unwrap();
    undo_delete(&db, &deleted, "s", "a0", None);
    save_scope(&db, "s", "second");
    patch(&db, "s", "2026-01-03T00:00:00Z", json!({"sortOrder": "a2"})).unwrap();
}

/// 保管と解除で範囲を進めた場面も、削除の取り消しの後に範囲を書き換えられる。
#[test]
fn tree_delete_undo_after_unarchive_keeps_a_scene_scope_write_accepted() {
    let db = fixture();
    create(&db, "dir", "folder", "z1", None);
    create(&db, "s", "scene", "a0", Some("dir"));
    patch(
        &db,
        "s",
        "2026-01-02T00:00:00Z",
        json!({"archivedAt": "2026-01-02T00:00:00Z"}),
    )
    .unwrap();
    let archived = scope_event_count(&db, "s");
    patch(
        &db,
        "s",
        "2026-01-03T00:00:00Z",
        json!({"archivedAt": null, "parentId": "dir"}),
    )
    .unwrap();
    assert_eq!(scope_event_count(&db, "s"), archived + 1);
    let deleted = tree_node_delete(&db, tree_delete_payload("s")).unwrap();
    undo_delete(&db, &deleted, "s", "a0", Some("dir"));
    patch(&db, "s", "2026-01-04T00:00:00Z", json!({"sortOrder": "a2"})).unwrap();
}

/// やり直しの後にもう一度取り消しても、範囲の書込みが続く。
#[test]
fn tree_delete_redo_and_second_undo_keep_a_scene_scope_write_accepted() {
    let db = moved_scene();
    let deleted = tree_node_delete(&db, tree_delete_payload("s")).unwrap();
    undo_delete(&db, &deleted, "s", "a1", Some("dir"));
    tree_node_delete(
        &db,
        replay_of(
            &deleted,
            NarrativeChangeOrigin::Redo,
            tree_delete_payload("s"),
        ),
    )
    .unwrap();
    let mut again = replay_of(
        &deleted,
        NarrativeChangeOrigin::Undo,
        tree_create_payload("s", "scene", "a1", Some("dir")),
    );
    again.request_id.push_str("-again");
    again.event_uid.push_str("-again");
    tree_node_create(&db, again).unwrap();
    patch(&db, "s", "2026-01-03T00:00:00Z", json!({"sortOrder": "a2"})).unwrap();
}

#[test]
fn tree_delete_undo_adds_scope_events_only_to_the_recreated_scene() {
    let db = moved_scene();
    create(&db, "kept", "scene", "a4", None);
    patch(
        &db,
        "kept",
        "2026-01-02T01:00:00Z",
        json!({"sortOrder": "a5"}),
    )
    .unwrap();
    create(&db, "plain", "scene", "a6", None);
    let kept = (scope_head(&db, "kept"), scope_event_count(&db, "kept"));

    for (id, order, parent) in [("s", "a1", Some("dir")), ("plain", "a6", None)] {
        let deleted = tree_node_delete(&db, tree_delete_payload(id)).unwrap();
        undo_delete(&db, &deleted, id, order, parent);
    }

    assert_eq!(
        (scope_head(&db, "kept"), scope_event_count(&db, "kept")),
        kept
    );
    assert_eq!(scope_event_count(&db, "plain"), 0);
    patch(
        &db,
        "kept",
        "2026-01-03T00:00:00Z",
        json!({"sortOrder": "a7"}),
    )
    .unwrap();
    patch(
        &db,
        "plain",
        "2026-01-03T01:00:00Z",
        json!({"sortOrder": "a8"}),
    )
    .unwrap();
}

/// 作成の取り消しとやり直しの後も、範囲の書込みが続く。
#[test]
fn tree_create_redo_keeps_a_scene_scope_write_accepted() {
    let db = fixture();
    create(&db, "dir", "folder", "z1", None);
    let created =
        tree_node_create(&db, tree_create_payload("s", "scene", "a0", Some("dir"))).unwrap();
    patch(
        &db,
        "dir",
        "2026-01-02T00:00:00Z",
        json!({"sortOrder": "z2"}),
    )
    .unwrap();
    save_scope(&db, "s", "first");
    assert!(scope_head(&db, "s").is_some());
    tree_node_delete(
        &db,
        replay_of(
            &created["__writeReceipt"],
            NarrativeChangeOrigin::Undo,
            tree_delete_payload("s"),
        ),
    )
    .unwrap();
    tree_node_create(
        &db,
        replay_of(
            &created["__writeReceipt"],
            NarrativeChangeOrigin::Redo,
            tree_create_payload("s", "scene", "a0", Some("dir")),
        ),
    )
    .unwrap();
    patch(
        &db,
        "dir",
        "2026-01-03T00:00:00Z",
        json!({"sortOrder": "z3"}),
    )
    .unwrap();
    save_scope(&db, "s", "second");
}

#[test]
fn delete_response_carries_the_rows_read_in_its_transaction_but_not_the_stored_copy() {
    let db = fixture();
    create(&db, "f", "folder", "z1", None);
    create(&db, "s", "scene", "z2", Some("f"));
    let patch = serde_json::from_value(json!({ "synopsis": "後" })).unwrap();
    tree_node_patch(
        &db,
        tree_patch_payload("s", patch, None, "2026-08-13T01:00:10Z"),
    )
    .unwrap();

    let response = tree_node_delete(&db, tree_delete_payload("f")).unwrap();

    let rows = response["restoreRows"].as_array().expect("restore rows");
    let scene = rows
        .iter()
        .find(|row| row["id"] == "s")
        .expect("the scene's row as the delete read it");
    assert_eq!(scene["synopsis"], "後");
    // 保存される応答（同じ要求の再送が返すもの）には、行を入れない。
    let stored: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT tombstone_json FROM idempotency_requests WHERE request_id = ?1",
                ["delete-f-request"],
                |row| row.get(0),
            )?)
        })
        .unwrap();
    assert!(stored.contains("deletedIds"));
    assert!(!stored.contains("restoreRows"));
}
