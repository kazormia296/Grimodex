use super::{fixture, tree_create_payload, tree_delete_payload, tree_patch_payload};
use crate::domain_writes::{
    tree_node_create, tree_node_delete, tree_node_patch, TreeNodeDeletePayload,
};
use crate::editor_stickies;
use crate::narrative_extraction::change_feed::NarrativeChangeOrigin;
use crate::scene_body::{save_scene_body_bundle, SaveSceneBodyBundlePayload};
use crate::snippet_writes::{self, SnippetCreatePayload};
use crate::Database;
use serde_json::{json, Value};

const BODY: &str =
    r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Draft"}]}]}"#;
const EMPTY_BODY: &str = r#"{"type":"doc","content":[{"type":"paragraph","attrs":{"textAlign":"left"}},{"type":"paragraph","content":[]}]}"#;
const EMPTY_BEAT: &str =
    r#"[{"id":"beat","beatType":"free","pov":null,"collapsed":false,"content":[]}]"#;

fn undo_payload(created: &Value) -> TreeNodeDeletePayload {
    let mut payload = tree_delete_payload(created["id"].as_str().unwrap());
    payload.origin = NarrativeChangeOrigin::Undo;
    let receipt = &created["__writeReceipt"];
    payload.original_transaction_id = Some(
        receipt["maintenanceTransactionId"]
            .as_str()
            .unwrap()
            .to_owned(),
    );
    payload.undo_journal_id = Some(receipt["undoJournalId"].as_str().unwrap().to_owned());
    payload
}

fn patch(db: &Database, id: &str, base_version: i64, fields: Value) {
    tree_node_patch(
        db,
        tree_patch_payload(
            id,
            fields.as_object().unwrap().clone(),
            Some(base_version),
            &chrono::Utc::now().to_rfc3339(),
        ),
    )
    .unwrap();
}

pub(super) fn save_body(db: &Database, id: &str, base_version: i64, body: &str) {
    save_body_with_beats(db, id, base_version, body, "[]");
}

fn save_body_with_beats(db: &Database, id: &str, base_version: i64, body: &str, beats: &str) {
    let request_id = format!("body-{id}-{base_version}");
    save_scene_body_bundle(
        db,
        SaveSceneBodyBundlePayload {
            scene_id: id.into(),
            project_id: "p1".into(),
            event_uid: request_id.clone(),
            request_id,
            session_id: "tree-session".into(),
            origin: NarrativeChangeOrigin::Human,
            timelapse_steps: None,
            timelapse_doc_step_coverage: None,
            include_sidecars: false,
            base_version: Some(base_version),
            updated_at: chrono::Utc::now().to_rfc3339(),
            content_json: body.into(),
            char_count: grimodex_core::pm_text::pm_doc_text_len(body),
            placed_beat_preview: None,
            unplaced_beats_doc: beats.into(),
            unplaced_beat_preview: None,
            authorship_spans: Vec::new(),
            foreshadow_setups: Vec::new(),
            foreshadow_payoffs: Vec::new(),
            foreshadow_base_versions: Default::default(),
            annotation_anchors: Vec::new(),
            beat_mentions: Vec::new(),
            beat_pov_overrides: Vec::new(),
            removed_foreshadow_marks: None,
            doc_content_size: 0,
        },
    )
    .unwrap();
}

fn assert_deleted(db: &Database, payload: TreeNodeDeletePayload) -> Value {
    let deleted = tree_node_delete(db, payload.clone()).unwrap();
    assert_eq!(deleted["deletedIds"], json!([payload.node_id]));
    let remaining: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT count(*) FROM tree_nodes WHERE id = ?1",
                [&payload.node_id],
                |row| row.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(remaining, 0);
    // 再送は保存された応答を返す。取り消しの行（restoreRows）は保存しないので、再送には無い。
    let replayed = tree_node_delete(db, payload).unwrap();
    assert!(replayed.get("restoreRows").is_none());
    assert_eq!(replayed, without_restore_rows(deleted.clone()));
    deleted
}

/// 保存された応答には無い、削除の取引が読んだ行（restoreRows）を外す。
fn without_restore_rows(mut response: Value) -> Value {
    if let Some(object) = response.as_object_mut() {
        object.remove("restoreRows");
    }
    response
}

fn assert_refused_unchanged(db: &Database, payload: TreeNodeDeletePayload, reason: &str) {
    let state = || {
        db.with_conn(|conn| {
            [
                "SELECT * FROM tree_nodes ORDER BY id",
                "SELECT * FROM narrative_scene_scope_bindings ORDER BY scene_id",
                "SELECT * FROM editor_stickies ORDER BY id",
                "SELECT * FROM snippets ORDER BY id",
                "SELECT
                    (SELECT count(*) FROM undo_journal) AS journals,
                    (SELECT count(*) FROM idempotency_requests) AS requests,
                    (SELECT count(*) FROM change_events) AS changes,
                    (SELECT count(*) FROM narrative_change_transactions) AS transactions,
                    (SELECT count(*) FROM narrative_change_events) AS events",
            ]
            .map(|sql| Database::execute_with_conn(conn, sql, &[], "all"))
            .into_iter()
            .collect::<anyhow::Result<Vec<_>>>()
        })
        .unwrap()
    };
    let before = state();
    let error = tree_node_delete(db, payload).unwrap_err().to_string();
    assert!(
        error.starts_with("TREE_CREATE_UNDO_CONTENT_ADDED: version conflict: ")
            && error.contains(reason),
        "{error}"
    );
    assert_eq!(state(), before);
}

#[test]
fn tree_create_undo_accepts_untouched_renamed_and_moved_nodes() {
    let db = fixture();
    for node_type in ["scene", "note", "folder"] {
        let created =
            tree_node_create(&db, tree_create_payload(node_type, node_type, "b0", None)).unwrap();
        assert_deleted(&db, undo_payload(&created));
    }

    let renamed =
        tree_node_create(&db, tree_create_payload("renamed", "note", "b0", None)).unwrap();
    patch(&db, "renamed", 0, json!({"title": "New title"}));
    assert_deleted(&db, undo_payload(&renamed));

    tree_node_create(
        &db,
        tree_create_payload("destination", "folder", "b1", None),
    )
    .unwrap();
    let moved =
        tree_node_create(&db, tree_create_payload("relocated", "scene", "b0", None)).unwrap();
    patch(
        &db,
        "relocated",
        0,
        json!({"parentId": "destination", "sortOrder": "b2"}),
    );
    assert_deleted(&db, undo_payload(&moved));
}

#[test]
fn tree_create_undo_refuses_saved_body_until_cleared() {
    let db = fixture();
    let created = tree_node_create(&db, tree_create_payload("body", "scene", "b0", None)).unwrap();
    let undo = undo_payload(&created);
    save_body(&db, "body", 0, BODY);
    assert_refused_unchanged(&db, undo.clone(), "'content'");
    save_body(&db, "body", 1, EMPTY_BODY);
    assert_deleted(&db, undo);
}

#[test]
fn tree_create_undo_preserves_nonempty_content_shapes() {
    let db = fixture();
    let created =
        tree_node_create(&db, tree_create_payload("body-shapes", "note", "b0", None)).unwrap();
    let undo = undo_payload(&created);
    for (version, body) in [
        "not JSON",
        r#"{"type":"doc","content":null}"#,
        r#"{"type":"doc","content":[{"type":"heading"}]}"#,
        r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"hardBreak"}]}]}"#,
    ]
    .into_iter()
    .enumerate()
    {
        patch(&db, "body-shapes", version as i64, json!({"content": body}));
        assert_refused_unchanged(&db, undo.clone(), "'content'");
    }
    patch(
        &db,
        "body-shapes",
        4,
        json!({"content": r#"{"type":"doc"}"#}),
    );
    assert_deleted(&db, undo);

    let mut with_body = tree_create_payload("created-with-body", "note", "b0", None);
    with_body.content = Some(BODY.into());
    let created = tree_node_create(&db, with_body).unwrap();
    assert_deleted(&db, undo_payload(&created));
}

fn empty_unplaced_beat() -> Value {
    json!({"id": "placed", "beatType": "free", "pov": null, "collapsed": false, "content": null})
}

fn assert_undo_with_beats(beats: Value) {
    let db = fixture();
    let created = tree_node_create(&db, tree_create_payload("beats", "scene", "b0", None)).unwrap();
    save_body_with_beats(&db, "beats", 0, EMPTY_BODY, &beats.to_string());
    assert_deleted(&db, undo_payload(&created));
}

#[test]
fn tree_create_undo_accepts_null_beat_content() {
    assert_undo_with_beats(json!([empty_unplaced_beat()]));
}

#[test]
fn tree_create_undo_accepts_mixed_empty_beat_content() {
    assert_undo_with_beats(json!([
        empty_unplaced_beat(),
        {"id": "other", "beatType": "free", "pov": null, "collapsed": true, "content": []}
    ]));
}

#[test]
fn tree_create_undo_checks_each_unplaced_beat_field() {
    let db = fixture();
    let created = tree_node_create(&db, tree_create_payload("beats", "scene", "b0", None)).unwrap();
    let undo = undo_payload(&created);
    let mut without_content = empty_unplaced_beat();
    without_content.as_object_mut().unwrap().remove("content");
    without_content["other"] = Value::Null;
    let mut docs = vec!["not JSON".to_owned(), json!([without_content]).to_string()];
    for (field, value) in [
        ("content", json!("")),
        ("content", json!(0)),
        ("content", json!({})),
        ("content", json!([{"type": "text", "text": "Beat"}])),
        ("beatType", json!("dialogue")),
        ("pov", json!("character")),
        ("id", json!("")),
        ("id", json!(1)),
        ("collapsed", json!(0)),
        ("title", json!("Title")),
    ] {
        let mut beat = empty_unplaced_beat();
        beat[field] = value;
        docs.push(json!([beat]).to_string());
    }
    for (version, doc) in docs.into_iter().enumerate() {
        patch(
            &db,
            "beats",
            version as i64,
            json!({"unplacedBeatsDoc": doc}),
        );
        assert_refused_unchanged(&db, undo.clone(), "'unplacedBeatsDoc'");
    }
}

#[test]
fn tree_create_undo_refuses_metadata_and_beats_until_restored() {
    let db = fixture();
    let created =
        tree_node_create(&db, tree_create_payload("metadata", "scene", "b0", None)).unwrap();
    let undo = undo_payload(&created);
    save_body_with_beats(
        &db,
        "metadata",
        0,
        EMPTY_BODY,
        &json!([empty_unplaced_beat()]).to_string(),
    );
    for (version, (field, added, cleared)) in [
        ("synopsis", json!("Synopsis"), json!("")),
        ("intent", json!("Intent"), Value::Null),
        ("status", json!("draft"), Value::Null),
        (
            "unplacedBeatsDoc",
            json!(r#"[{"id":"beat","beatType":"free","pov":null,"collapsed":false,"content":[{"type":"text","text":"Beat"}]}]"#),
            json!(EMPTY_BEAT),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let version = 1 + version as i64 * 2;
        patch(&db, "metadata", version, json!({(field): added}));
        assert_refused_unchanged(&db, undo.clone(), &format!("'{field}'"));
        patch(&db, "metadata", version + 1, json!({(field): cleared}));
    }
    patch(
        &db,
        "metadata",
        9,
        json!({
            "unplacedBeatsDoc": EMPTY_BEAT.replace("free", "dialogue"),
        }),
    );
    assert_refused_unchanged(&db, undo.clone(), "'unplacedBeatsDoc'");
    patch(
        &db,
        "metadata",
        10,
        json!({
            "unplacedBeatsDoc": EMPTY_BEAT,
            "placedBeatPreview": "[\"cached\"]",
            "unplacedBeatPreview": "[\"cached\"]",
        }),
    );
    assert_deleted(&db, undo);
}

#[test]
fn tree_create_undo_refuses_children_including_archived_nodes() {
    let db = fixture();
    for node_type in ["scene", "note", "folder"] {
        let id = format!("parent-of-{node_type}");
        let parent = tree_node_create(&db, tree_create_payload(&id, "folder", "b0", None)).unwrap();
        tree_node_create(
            &db,
            tree_create_payload(node_type, node_type, "b1", Some(&id)),
        )
        .unwrap();
        let undo = undo_payload(&parent);
        assert_refused_unchanged(&db, undo.clone(), "child node");
        patch(
            &db,
            node_type,
            0,
            json!({"archivedAt": "2026-12-08T01:00:00Z"}),
        );
        assert_refused_unchanged(&db, undo, "child node");
    }
}

#[test]
fn tree_create_undo_refuses_stickies_and_snippet_links() {
    let db = fixture();
    let created =
        tree_node_create(&db, tree_create_payload("linked", "scene", "b0", None)).unwrap();
    let undo = undo_payload(&created);
    let sticky = editor_stickies::create(
        &db,
        editor_stickies::CreatePayload {
            id: None,
            previous_version: None,
            project_id: "p1".into(),
            document_key: "tree:database:linked".into(),
            body: "Remember".into(),
            palette_id: "default".into(),
            color_slot: 0,
            inline_offset: 0.0,
            block_offset: 0.0,
            z_index: 0,
        },
    )
    .unwrap();
    assert_refused_unchanged(&db, undo.clone(), "sticky");
    editor_stickies::delete(
        &db,
        editor_stickies::DeletePayload {
            project_id: "p1".into(),
            sticky_id: sticky.id,
            base_version: sticky.version,
        },
    )
    .unwrap();

    snippet_writes::create(
        &db,
        SnippetCreatePayload {
            request_id: "create-linked-snippet".into(),
            session_id: "tree-session".into(),
            event_uid: "create-linked-snippet-event".into(),
            origin: NarrativeChangeOrigin::Human,
            authority_route: "human-direct".into(),
            caller: "human-ui".into(),
            controls: [
                "runtime-policy",
                "actor-context",
                "typed-writer",
                "occ",
                "change-event",
                "change-feed",
            ]
            .map(str::to_owned)
            .to_vec(),
            provenance: None,
            writes_authority_protected_field: false,
            original_transaction_id: None,
            undo_journal_id: None,
            project_id: "p1".into(),
            snippet_id: "linked-snippet".into(),
            title: "Linked snippet".into(),
            content: BODY.into(),
            tags_cache: None,
            content_source: None,
            scene_id: Some("linked".into()),
            source_chat_message_id: None,
            canonical_payload: None,
            require_scan_staging: false,
        },
    )
    .unwrap();
    assert_refused_unchanged(&db, undo, "snippet");
}

#[test]
fn tree_create_undo_refuses_missing_or_invalid_snapshots() {
    let db = fixture();
    let created =
        tree_node_create(&db, tree_create_payload("snapshot", "note", "b0", None)).unwrap();
    let undo = undo_payload(&created);
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE undo_journal SET after_json = json_set(after_json, '$.unplacedBeatsDoc', 0) WHERE id = ?1",
            [&undo.undo_journal_id],
        )?;
        Ok(())
    })
    .unwrap();
    assert_refused_unchanged(&db, undo.clone(), "'unplacedBeatsDoc'");
    for (after_json, reason) in [
        (None, "creation snapshot is missing"),
        (Some("not JSON"), "invalid creation snapshot"),
        (Some("{}"), "creation snapshot is missing"),
    ] {
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE undo_journal SET after_json = ?1 WHERE id = ?2",
                rusqlite::params![after_json, undo.undo_journal_id],
            )?;
            Ok(())
        })
        .unwrap();
        assert_refused_unchanged(&db, undo.clone(), reason);
    }
}

#[test]
fn tree_create_undo_refuses_body_added_after_redo() {
    let db = fixture();
    let mut create = tree_create_payload("redone", "scene", "b0", None);
    let created = tree_node_create(&db, create.clone()).unwrap();
    let mut undo = undo_payload(&created);
    let deleted = assert_deleted(&db, undo.clone());

    create.request_id = "redo-create".into();
    create.event_uid = "redo-create-event".into();
    create.origin = NarrativeChangeOrigin::Redo;
    create.original_transaction_id = undo.original_transaction_id.clone();
    create.undo_journal_id = undo.undo_journal_id.clone();
    let redone = tree_node_create(&db, create).unwrap();
    save_body(&db, "redone", redone["version"].as_i64().unwrap(), BODY);
    assert_eq!(
        tree_node_delete(&db, undo.clone()).unwrap(),
        without_restore_rows(deleted.clone())
    );

    undo.request_id = "second-undo".into();
    undo.event_uid = "second-undo-event".into();
    assert_refused_unchanged(&db, undo, "'content'");
}

#[test]
fn human_tree_delete_still_removes_saved_body() {
    let db = fixture();
    tree_node_create(
        &db,
        tree_create_payload("human-delete", "scene", "b0", None),
    )
    .unwrap();
    save_body(&db, "human-delete", 0, BODY);
    assert_deleted(&db, tree_delete_payload("human-delete"));
}
