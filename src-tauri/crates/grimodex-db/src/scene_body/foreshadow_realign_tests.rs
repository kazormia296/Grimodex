//! A bulk rename and a version restore keep the foreshadow rows on their marks.
#![allow(clippy::expect_used, clippy::panic)]

use serde_json::{json, Value};

use super::foreshadow_mark_tests::{announced, marks, payoff, root, rows, run, setup, setup_row};
use super::save_scene_body_bundle;
use super::tests::test_db;
use crate::Database;

/// "<name>は鍵を持つ<tail>", with a setup on 「鍵」 and a payoff on 「持つ」.
fn story(name: &str, tail: &str, marked: bool) -> String {
    let text = |text: &str, mark: Option<Value>| {
        let mut node = json!({ "type": "text", "text": text });
        if let Some(mark) = mark.filter(|_| marked) {
            node["marks"] = json!([mark]);
        }
        node
    };
    let mut nodes = vec![
        text(&format!("{name}は"), None),
        text(
            "鍵",
            Some(json!({
                "type": "foreshadowSetup",
                "attrs": { "setupId": "key", "foreshadowId": "f1" },
            })),
        ),
        text("を", None),
        text(
            "持つ",
            Some(json!({ "type": "foreshadowPayoff", "attrs": { "foreshadowId": "f2" } })),
        ),
    ];
    if !tail.is_empty() {
        nodes.push(text(tail, None));
    }
    json!({ "type": "doc", "content": [{ "type": "paragraph", "content": nodes }] }).to_string()
}

/// Saves the marked story from the editor, as `name` of two characters.
fn save_story(db: &Database, name: &str, tail: &str) {
    assert_eq!(name.chars().count(), 2);
    let mut key = setup("key", "f1", 4);
    key.to_pos = 5;
    let mut input = marks(vec![key], vec![payoff("f2", None, 6)]);
    input.content_json = story(name, tail, true);
    input.doc_content_size = 20;
    save_scene_body_bundle(db, input).expect("save the story");
}

fn scene_version(db: &Database, scene: &str) -> i64 {
    rows(
        db,
        &format!("SELECT version FROM tree_nodes WHERE id = '{scene}'"),
    )[0]["version"]
        .as_i64()
        .expect("scene version")
}

fn rename_update(db: &Database, scene: &str, content: &str) -> Value {
    json!({
        "kind": "scene-body",
        "refId": scene,
        "detailDefinitionId": null,
        "baseVersion": scene_version(db, scene),
        "value": content,
        "charCount": 8,
        "placedBeatPreview": null,
    })
}

fn rename(db: &Database, request: &str, updates: Vec<Value>) -> Value {
    let payload = serde_json::from_value(json!({
        "requestId": request,
        "projectId": "p1",
        "sessionId": "session",
        "entryId": "c1",
        "updatedAt": "2027-01-02T00:00:00.000Z",
        "updates": updates,
        "eventSummary": "{}",
        "eventUid": format!("event-{request}"),
        "timestamp": 1_798_848_000_000_i64,
    }))
    .expect("a rename payload");
    crate::domain_writes::apply_codex_rename(db, payload).expect("rename")
}

fn undo_rename(db: &Database, renamed: &Value, updates: Vec<Value>) -> Value {
    let payload = serde_json::from_value(json!({
        "requestId": "undo",
        "eventUid": "event-undo",
        "originalTransactionId": renamed["maintenanceTransactionId"],
        "undoJournalId": renamed["undoJournalId"],
        "projectId": "p1",
        "sessionId": "session",
        "updatedAt": "2027-01-02T00:01:00.000Z",
        "updates": updates,
    }))
    .expect("an undo payload");
    crate::domain_writes::undo_codex_rename(db, payload).expect("undo the rename")
}

fn restore_payload(
    db: &Database,
    revision: &str,
    content: &str,
) -> crate::revision_restore::RestoreSceneRevisionPayload {
    let current = rows(db, "SELECT content FROM tree_nodes WHERE id = 's1'")[0]["content"].clone();
    serde_json::from_value(json!({
        "requestId": format!("restore-{revision}"),
        "sessionId": "session",
        "projectId": "p1",
        "entityType": "scene",
        "entityId": "s1",
        "revisionId": revision,
        "content": content,
        "currentContent": current,
        "expectedVersion": scene_version(db, "s1"),
        "charCount": 8,
        "placedBeatPreview": null,
    }))
    .expect("a restore payload")
}

fn restore(db: &Database, revision: &str, content: &str) -> String {
    crate::revision_restore::restore_scene_revision(db, restore_payload(db, revision, content))
        .expect("restore the version")
        .safety_revision_id
}

fn setup_span(db: &Database) -> (Value, Value, Value) {
    let row = rows(
        db,
        "SELECT from_pos, to_pos, is_orphan FROM foreshadow_setups WHERE id = 'key'",
    )
    .remove(0);
    (
        row["from_pos"].clone(),
        row["to_pos"].clone(),
        row["is_orphan"].clone(),
    )
}

fn payoff_span(db: &Database) -> (Value, Value, Value) {
    let row = rows(
        db,
        "SELECT payoff_from_pos, payoff_to_pos, payoff_scene_id FROM foreshadows WHERE id = 'f2'",
    )
    .remove(0);
    (
        row["payoff_from_pos"].clone(),
        row["payoff_to_pos"].clone(),
        row["payoff_scene_id"].clone(),
    )
}

fn version(db: &Database, id: &str) -> i64 {
    root(db, id)["version"]
        .as_i64()
        .expect("foreshadow version")
}

/// The last change continues the one before it.
fn assert_continuous(db: &Database, id: &str) {
    let changes = announced(db, id);
    for pair in changes.windows(2) {
        assert_eq!(pair[1].0, pair[0].1, "{id}");
    }
}

#[test]
fn a_rename_and_its_undo_keep_the_rows_on_their_marks() {
    let db = test_db();
    save_story(&db, "太郎", "");
    let (f1, f2) = (version(&db, "f1"), version(&db, "f2"));
    let told = (announced(&db, "f1").len(), announced(&db, "f2").len());

    let renamed = rename(
        &db,
        "rename",
        vec![rename_update(&db, "s1", &story("ハリソン", "", true))],
    );
    assert_eq!(setup_span(&db), (json!(6), json!(7), json!(0)));
    assert_eq!(payoff_span(&db), (json!(8), json!(10), json!("s1")));
    assert_eq!((version(&db, "f1"), version(&db, "f2")), (f1 + 1, f2 + 1));
    assert_eq!(announced(&db, "f1").len(), told.0 + 1);
    assert_eq!(announced(&db, "f2").len(), told.1 + 1);

    undo_rename(
        &db,
        &renamed,
        vec![rename_update(&db, "s1", &story("太郎", "", true))],
    );
    assert_eq!(setup_span(&db), (json!(4), json!(5), json!(0)));
    assert_eq!(payoff_span(&db), (json!(6), json!(8), json!("s1")));

    // The next save from the editor still connects to the announced changes.
    let mut key = setup("key", "f1", 5);
    key.to_pos = 6;
    let mut input = marks(vec![key], vec![payoff("f2", None, 7)]);
    input.content_json = story("太郎丸", "", true);
    input.doc_content_size = 20;
    save_scene_body_bundle(&db, input).expect("save after the undo");
    assert_continuous(&db, "f1");
    assert_continuous(&db, "f2");
}

#[test]
fn a_rename_that_moves_no_mark_leaves_the_foreshadows_alone() {
    let db = test_db();
    save_story(&db, "太郎", "花子");
    let before = (
        root(&db, "f1"),
        root(&db, "f2"),
        setup_row(&db, "key"),
        announced(&db, "f1").len(),
        announced(&db, "f2").len(),
    );

    rename(
        &db,
        "rename",
        vec![rename_update(&db, "s1", &story("太郎", "マリア", true))],
    );
    assert_eq!(
        (
            root(&db, "f1"),
            root(&db, "f2"),
            setup_row(&db, "key"),
            announced(&db, "f1").len(),
            announced(&db, "f2").len(),
        ),
        before
    );
}

/// "<name>は鍵⏎束を持⏎つ<tail>": a line break splits both marks.
fn broken_story(name: &str, tail: &str) -> String {
    let setup = json!([{
        "type": "foreshadowSetup",
        "attrs": { "setupId": "key", "foreshadowId": "f1" },
    }]);
    let payoff = json!([{ "type": "foreshadowPayoff", "attrs": { "foreshadowId": "f2" } }]);
    json!({ "type": "doc", "content": [{ "type": "paragraph", "content": [
        { "type": "text", "text": format!("{name}は") },
        { "type": "text", "text": "鍵", "marks": setup },
        { "type": "hardBreak" },
        { "type": "text", "text": "束", "marks": setup },
        { "type": "text", "text": "を" },
        { "type": "text", "text": "持", "marks": payoff },
        { "type": "hardBreak" },
        { "type": "text", "text": "つ", "marks": payoff },
        { "type": "text", "text": tail },
    ]}]})
    .to_string()
}

#[test]
fn a_mark_in_separate_pieces_keeps_the_piece_an_editor_save_stores() {
    let db = test_db();
    let pieces = [4, 6].map(|from| {
        let mut piece = setup("key", "f1", from);
        piece.to_pos = from + 1;
        piece
    });
    let payoffs = [8, 10].map(|from| {
        let mut piece = payoff("f2", None, from);
        piece.to_pos = from + 1;
        piece
    });
    let mut input = marks(pieces.into(), payoffs.into());
    input.content_json = broken_story("太郎", "花子");
    input.doc_content_size = 20;
    save_scene_body_bundle(&db, input).expect("save the pieces");
    let state = |db: &Database| {
        (
            setup_span(db),
            payoff_span(db),
            (version(db, "f1"), version(db, "f2")),
            (announced(db, "f1").len(), announced(db, "f2").len()),
        )
    };
    let saved = state(&db);
    assert_eq!(saved.0, (json!(6), json!(7), json!(0)));
    assert_eq!(saved.1, (json!(10), json!(11), json!("s1")));

    // Behind the marks.
    rename(
        &db,
        "behind",
        vec![rename_update(&db, "s1", &broken_story("太郎", "マリア"))],
    );
    assert_eq!(state(&db), saved);

    // In front of the marks, and back.
    let renamed = rename(
        &db,
        "in-front",
        vec![rename_update(
            &db,
            "s1",
            &broken_story("ハリソン", "マリア"),
        )],
    );
    assert_eq!(setup_span(&db), (json!(8), json!(9), json!(0)));
    assert_eq!(payoff_span(&db), (json!(12), json!(13), json!("s1")));
    undo_rename(
        &db,
        &renamed,
        vec![rename_update(&db, "s1", &broken_story("太郎", "マリア"))],
    );
    assert_eq!((setup_span(&db), payoff_span(&db)), (saved.0, saved.1));
}

/// "<name>は", then the setup's ruby 「鍵」, 「を」, then the payoff's ruby 「持つ」.
/// A ruby is one position and carries its mark, as a text piece does.
fn ruby_story(name: &str) -> String {
    let setup = json!([{
        "type": "foreshadowSetup",
        "attrs": { "setupId": "key", "foreshadowId": "f1" },
    }]);
    let payoff = json!([{ "type": "foreshadowPayoff", "attrs": { "foreshadowId": "f2" } }]);
    json!({ "type": "doc", "content": [{ "type": "paragraph", "content": [
        { "type": "text", "text": format!("{name}は") },
        { "type": "ruby", "attrs": { "base": "鍵", "annotation": "かぎ" }, "marks": setup },
        { "type": "text", "text": "を" },
        { "type": "ruby", "attrs": { "base": "持つ", "annotation": "もつ" }, "marks": payoff },
    ]}]})
    .to_string()
}

#[test]
fn a_ruby_carrying_a_mark_keeps_its_position_when_another_writer_replaces_the_body() {
    let db = test_db();
    let mut key = setup("key", "f1", 4);
    key.to_pos = 5;
    let mut pay = payoff("f2", None, 6);
    pay.to_pos = 7;
    let mut input = marks(vec![key], vec![pay]);
    input.content_json = ruby_story("太郎");
    input.doc_content_size = 8;
    save_scene_body_bundle(&db, input).expect("save the ruby marks");
    assert_eq!(setup_span(&db), (json!(4), json!(5), json!(0)));
    assert_eq!(payoff_span(&db), (json!(6), json!(7), json!("s1")));

    // The rename moves no text, so both rubies keep their places and their marks.
    rename(
        &db,
        "rename",
        vec![rename_update(&db, "s1", &ruby_story("花子"))],
    );
    assert_eq!(setup_span(&db), (json!(4), json!(5), json!(0)));
    assert_eq!(payoff_span(&db), (json!(6), json!(7), json!("s1")));
}

#[test]
fn a_ruby_carrying_a_mark_moves_with_a_rename_that_lengthens_the_text_before_it() {
    let db = test_db();
    let mut key = setup("key", "f1", 4);
    key.to_pos = 5;
    let mut pay = payoff("f2", None, 6);
    pay.to_pos = 7;
    let mut input = marks(vec![key], vec![pay]);
    input.content_json = ruby_story("太郎");
    input.doc_content_size = 8;
    save_scene_body_bundle(&db, input).expect("save the ruby marks");

    // "太郎の兄は" has two more characters than "太郎は", so both rubies move two places on.
    rename(
        &db,
        "longer",
        vec![rename_update(&db, "s1", &ruby_story("太郎の兄"))],
    );
    assert_eq!(setup_span(&db), (json!(6), json!(7), json!(0)));
    assert_eq!(payoff_span(&db), (json!(8), json!(9), json!("s1")));
}

#[test]
fn neighbouring_setups_move_onto_each_others_positions() {
    let db = test_db();
    let body = |name: &str| {
        let setup = |id: &str| {
            json!([{
                "type": "foreshadowSetup",
                "attrs": { "setupId": id, "foreshadowId": "f1" },
            }])
        };
        json!({ "type": "doc", "content": [{ "type": "paragraph", "content": [
            { "type": "text", "text": format!("{name}は") },
            { "type": "text", "text": "鍵", "marks": setup("key") },
            { "type": "text", "text": "束", "marks": setup("key-2") },
        ]}]})
        .to_string()
    };
    let pair = [("key", 4), ("key-2", 5)].map(|(id, from)| {
        let mut row = setup(id, "f1", from);
        row.to_pos = from + 1;
        row
    });
    let mut input = marks(pair.into(), vec![]);
    input.content_json = body("太郎");
    input.doc_content_size = 20;
    save_scene_body_bundle(&db, input).expect("save neighbouring setups");
    let before = version(&db, "f1");

    rename(
        &db,
        "rename",
        vec![rename_update(&db, "s1", &body("太郎丸"))],
    );
    assert_eq!(setup_span(&db), (json!(5), json!(6), json!(0)));
    assert_eq!(setup_row(&db, "key-2")["from_pos"], 6);
    assert_eq!(version(&db, "f1"), before + 1);
}

#[test]
fn a_replayed_write_returns_the_rows_and_its_record_keeps_only_their_ids() {
    let db = test_db();
    save_story(&db, "太郎", "");

    let updates = vec![rename_update(&db, "s1", &story("ハリソン", "", true))];
    let renamed = rename(&db, "rename", updates.clone());
    assert_eq!(renamed["foreshadowRows"].as_array().expect("rows").len(), 2);
    assert!(renamed["foreshadowRows"][0]["title"].is_string());
    assert_eq!(rename(&db, "rename", updates.clone()), renamed);
    let first_updates = updates;

    let updates = vec![rename_update(&db, "s1", &story("太郎", "", true))];
    let undone = undo_rename(&db, &renamed, updates.clone());
    assert_eq!(undone["foreshadowRows"].as_array().expect("rows").len(), 2);
    assert_eq!(undo_rename(&db, &renamed, updates), undone);

    let unmarked = story("太郎", "", false);
    db.execute(
        "INSERT INTO content_versions
            (id, entity_type, entity_id, content, version_number, snapshot_type, created_at)
         VALUES ('unmarked', 'scene', 's1', ?1, 1, 'manual', '2027-01-01T00:00:00.000Z')",
        &[Value::String(unmarked.clone())],
        "run",
    )
    .expect("insert a version");
    let payload = restore_payload(&db, "unmarked", &unmarked);
    let restore = |payload| {
        crate::revision_restore::restore_scene_revision(&db, payload).expect("restore the version")
    };
    let restored = restore(payload.clone());
    assert_eq!(restored.foreshadow_rows.len(), 2);
    let replayed = restore(payload);
    assert!(replayed.replayed);
    assert_eq!(replayed.foreshadow_rows, restored.foreshadow_rows);

    let records = rows(
        &db,
        "SELECT domain, tombstone_json FROM idempotency_requests
          WHERE domain IN ('codex_rename_apply', 'codex_rename_undo', 'revision_scene_restore')",
    );
    assert_eq!(records.len(), 3);
    for record in records {
        let kept: Value =
            serde_json::from_str(record["tombstone_json"].as_str().expect("a record"))
                .expect("a JSON record");
        assert_eq!(
            kept["foreshadowRows"],
            json!(["f1", "f2"]),
            "{}",
            record["domain"]
        );
    }

    // A record of an earlier release has no rows.
    run(
        &db,
        "UPDATE idempotency_requests
            SET tombstone_json = json_remove(tombstone_json, '$.foreshadowRows')
          WHERE domain = 'codex_rename_apply'",
    );
    assert_eq!(
        rename(&db, "rename", first_updates)["foreshadowRows"],
        json!([])
    );
}

#[test]
fn an_unreadable_body_leaves_the_rows_alone() {
    let db = test_db();
    save_story(&db, "太郎", "");
    let before = (setup_span(&db), payoff_span(&db));
    db.with_conn(|conn| {
        super::ForeshadowRealign::default().scene(
            conn,
            "p1",
            "s1",
            &story("太郎", "", true),
            "{\"foreshadow",
            1,
        )
    })
    .expect("skip the body");
    assert_eq!((setup_span(&db), payoff_span(&db)), before);
}

#[test]
fn rows_whose_mark_neither_body_carries_stay_as_they_are() {
    let db = test_db();
    run(
        &db,
        "INSERT INTO foreshadow_setups
            (id, foreshadow_id, scene_id, from_pos, to_pos, kind, attribution,
             is_orphan, semantic_key, created_at, updated_at)
         VALUES ('key', 'f1', 's1', 4, 5, 'designated_existing', 'human', 0,
                 'f1|s1|4|5', 1, 1)",
    );
    run(
        &db,
        "UPDATE foreshadows
            SET payoff_scene_id = 's1', payoff_from_pos = 6, payoff_to_pos = 8
          WHERE id = 'f2'",
    );
    db.execute(
        "UPDATE tree_nodes SET content = ?1 WHERE id = 's1'",
        &[Value::String(story("太郎", "", false))],
        "run",
    )
    .expect("store a body without marks");
    let before = (root(&db, "f1"), root(&db, "f2"), setup_row(&db, "key"));

    rename(
        &db,
        "rename",
        vec![rename_update(&db, "s1", &story("ハリソン", "", false))],
    );
    assert_eq!(
        (root(&db, "f1"), root(&db, "f2"), setup_row(&db, "key")),
        before
    );
}

#[test]
fn a_rename_over_two_scenes_steps_a_foreshadow_once() {
    let db = test_db();
    let other = story("太郎", "", true).replace("\"key\"", "\"key-2\"");
    db.execute(
        "INSERT INTO tree_nodes (id, project_id, node_type, title, content)
         VALUES ('s2', 'p1', 'scene', 'Other', ?1)",
        &[Value::String(other)],
        "run",
    )
    .expect("insert another scene");
    db.with_conn(|conn| {
        crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
            conn,
            "p1",
            "s2",
            "fixture",
            crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
        )
    })
    .expect("bind the scene");
    run(
        &db,
        "INSERT INTO foreshadow_setups
            (id, foreshadow_id, scene_id, from_pos, to_pos, kind, attribution,
             is_orphan, semantic_key, created_at, updated_at)
         VALUES ('key-2', 'f1', 's2', 4, 5, 'designated_existing', 'human', 0,
                 'f1|s2|4|5', 1, 1)",
    );
    save_story(&db, "太郎", "");
    let (before, told) = (version(&db, "f1"), announced(&db, "f1").len());

    let renamed = story("ハリソン", "", true);
    rename(
        &db,
        "rename",
        vec![
            rename_update(&db, "s1", &renamed),
            rename_update(&db, "s2", &renamed.replace("\"key\"", "\"key-2\"")),
        ],
    );
    assert_eq!(setup_span(&db), (json!(6), json!(7), json!(0)));
    assert_eq!(setup_row(&db, "key-2")["from_pos"], 6);
    assert_eq!(version(&db, "f1"), before + 1);
    assert_eq!(announced(&db, "f1").len(), told + 1);
}

#[test]
fn restoring_a_version_and_restoring_back_keep_the_rows_with_the_body() {
    let db = test_db();
    let unmarked = story("太郎", "", false);
    db.execute(
        "INSERT INTO content_versions
            (id, entity_type, entity_id, content, version_number, snapshot_type, created_at)
         VALUES ('before-marks', 'scene', 's1', ?1, 1, 'manual', '2027-01-01T00:00:00.000Z')",
        &[Value::String(unmarked.clone())],
        "run",
    )
    .expect("insert a version");
    save_story(&db, "太郎", "");

    let safety = restore(&db, "before-marks", &unmarked);
    assert_eq!(setup_span(&db), (json!(4), json!(5), json!(1)));
    assert_eq!(payoff_span(&db), (Value::Null, Value::Null, json!("s1")));

    restore(&db, &safety, &story("太郎", "", true));
    assert_eq!(setup_span(&db), (json!(4), json!(5), json!(0)));
    assert_eq!(payoff_span(&db), (json!(6), json!(8), json!("s1")));
    assert_continuous(&db, "f1");
    assert_continuous(&db, "f2");
}

/// Restores the bodies of a project snapshot, and nothing else.
fn restore_project_bodies(db: &Database, snapshot: &str) {
    use crate::project_snapshots::{
        apply_project_snapshot_restore, build_canonical_restore_plan,
        ApplyProjectSnapshotRestorePayload, RestoreScope, SnapshotRestoreTable,
    };
    let scopes = [RestoreScope::Body];
    let mut plan = db
        .with_conn(|conn| {
            build_canonical_restore_plan(conn, "p1", snapshot, &scopes.into_iter().collect())
        })
        .expect("the restore plan");
    plan.inserts
        .retain(|insert| insert.table != SnapshotRestoreTable::PlotThreadPlans);
    let payload = ApplyProjectSnapshotRestorePayload {
        project_id: "p1".into(),
        session_id: "session".into(),
        request_id: format!("restore-{snapshot}"),
        snapshot_id: snapshot.into(),
        scopes: scopes.to_vec(),
        inserts: plan.inserts,
    };
    apply_project_snapshot_restore(db, payload).expect("restore the bodies");
}

#[test]
fn restoring_only_the_bodies_of_a_project_keeps_the_rows_on_their_marks() {
    for (marked, setup_after, payoff_after) in [
        (
            true,
            (json!(6), json!(7), json!(0)),
            (json!(8), json!(10), json!("s1")),
        ),
        (
            false,
            (json!(4), json!(5), json!(1)),
            (Value::Null, Value::Null, json!("s1")),
        ),
    ] {
        let db = test_db();
        db.execute(
            "INSERT INTO content_versions
                (id, entity_type, entity_id, content, version_number, snapshot_type, created_at)
             VALUES ('older', 'scene', 's1', ?1, 1, 'manual', '2027-01-01T00:00:00.000Z')",
            &[Value::String(story("ハリソン", "", marked))],
            "run",
        )
        .expect("insert a version");
        let payload = serde_json::from_value(json!({
            "snapshotId": "snapshot", "projectId": "p1", "name": "older", "description": null,
            "createdAt": "2027-01-01T00:00:00.000Z",
            "treeRows": [{
                "snapshot_id": "snapshot", "node_id": "s1", "parent_id": null,
                "node_type": "scene", "title": "Scene", "synopsis": null, "intent": null,
                "sort_order": "a", "story_time_order": null, "story_time_label": null,
                "pov_character_id": null, "location_id": null,
                "chronicle_start_time": null, "chronicle_start_minute": null,
                "chronicle_start_granularity": "none", "chronicle_end_time": null,
                "chronicle_end_minute": null, "chronicle_end_granularity": "none",
                "chronicle_precision": "exact", "status": null, "body_version_id": "older",
                "unplaced_beats_doc": "[]", "char_count": 8,
                "created_at": "2027-01-01T00:00:00.000Z",
                "updated_at": "2027-01-01T00:00:00.000Z",
            }],
            "codexRows": [], "snippetRows": [], "versionIds": ["older"],
        }))
        .expect("a snapshot payload");
        crate::project_snapshots::create_project_snapshot(&db, payload).expect("take a snapshot");
        save_story(&db, "太郎", "");
        let before = (version(&db, "f1"), version(&db, "f2"));

        restore_project_bodies(&db, "snapshot");
        assert_eq!(setup_span(&db), setup_after, "{marked}");
        assert_eq!(payoff_span(&db), payoff_after, "{marked}");
        assert_eq!(
            (version(&db, "f1"), version(&db, "f2")),
            (before.0 + 1, before.1 + 1),
            "{marked}"
        );

        // The next save from the editor is accepted.
        let mut input = marks(
            vec![{
                let mut key = setup("key", "f1", 4);
                key.to_pos = 5;
                key
            }],
            vec![payoff("f2", None, 6)],
        );
        input.content_json = story("太郎", "", true);
        input.doc_content_size = 20;
        input.base_version = Some(scene_version(&db, "s1"));
        save_scene_body_bundle(&db, input).expect("save after the restore");
        assert_eq!(setup_span(&db), (json!(4), json!(5), json!(0)));
    }
}
