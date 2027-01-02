//! A mark of this project's foreshadow never refuses the body save.
#![allow(clippy::expect_used, clippy::panic)]

use serde_json::Value;

use super::tests::{payload, test_db};
use super::{
    save_scene_body_bundle, SaveSceneBodyBundlePayload, SceneForeshadowPayoffInput,
    SceneForeshadowSetupInput,
};
use crate::Database;

pub(super) fn run(db: &Database, sql: &str) {
    db.execute(sql, &[], "run").expect(sql);
}

pub(super) fn rows(db: &Database, sql: &str) -> Vec<serde_json::Map<String, Value>> {
    db.execute(sql, &[], "all").expect(sql)
}

pub(super) fn setup(id: &str, foreshadow: &str, from: i64) -> SceneForeshadowSetupInput {
    SceneForeshadowSetupInput {
        id: id.into(),
        foreshadow_id: foreshadow.into(),
        base_version: None,
        from_pos: from,
        to_pos: from + 2,
    }
}

pub(super) fn payoff(
    foreshadow: &str,
    version: Option<i64>,
    from: i64,
) -> SceneForeshadowPayoffInput {
    SceneForeshadowPayoffInput {
        foreshadow_id: foreshadow.into(),
        base_version: version,
        from_pos: from,
        to_pos: from + 2,
    }
}

/// A payload that carries only foreshadow marks and no cached tokens.
pub(super) fn marks(
    setups: Vec<SceneForeshadowSetupInput>,
    payoffs: Vec<SceneForeshadowPayoffInput>,
) -> SaveSceneBodyBundlePayload {
    let mut input = payload();
    input.foreshadow_setups = setups;
    input.foreshadow_payoffs = payoffs;
    input.foreshadow_base_versions.clear();
    input
}

pub(super) fn root(db: &Database, id: &str) -> serde_json::Map<String, Value> {
    rows(
        db,
        &format!(
            "SELECT title, version, payoff_scene_id, payoff_from_pos
               FROM foreshadows WHERE id = '{id}'"
        ),
    )
    .remove(0)
}

pub(super) fn setup_row(db: &Database, id: &str) -> serde_json::Map<String, Value> {
    rows(
        db,
        &format!(
            "SELECT scene_id, from_pos, is_orphan, semantic_key
               FROM foreshadow_setups WHERE id = '{id}'"
        ),
    )
    .remove(0)
}

#[test]
fn moved_marks_save_after_the_foreshadow_changed_elsewhere() {
    let db = test_db();
    // Renamed elsewhere while the editor kept version 0 on its marks. Seeded
    // before any feed event, so the feed has no earlier state to contradict.
    run(&db, "UPDATE foreshadows SET title = 'Renamed', version = 5");
    run(
        &db,
        "UPDATE foreshadows
            SET payoff_scene_id = 's1', payoff_from_pos = 6, payoff_to_pos = 9
          WHERE id = 'f2'",
    );

    for shift in [1, 2] {
        let mut moved = payload();
        moved.foreshadow_setups[0].from_pos += shift;
        moved.foreshadow_setups[0].to_pos += shift;
        moved.foreshadow_payoffs[0].from_pos += shift;
        moved.foreshadow_payoffs[0].to_pos += shift;
        save_scene_body_bundle(&db, moved).expect("stale tokens must not refuse the text");
    }

    assert_eq!(setup_row(&db, "setup-current")["from_pos"], 4);
    assert_eq!(root(&db, "f2")["payoff_from_pos"], 8);
    for id in ["f1", "f2"] {
        assert_eq!(root(&db, id)["title"], "Renamed");
        assert_eq!(root(&db, id)["version"], 7);
    }
}

#[test]
fn removing_a_marked_range_without_a_token_orphans_the_row() {
    let db = test_db();
    save_scene_body_bundle(&db, marks(vec![setup("other", "f2", 8)], vec![]))
        .expect("the removed mark leaves no token behind");

    assert_eq!(setup_row(&db, "setup-stale")["is_orphan"], 1);
    assert_eq!(root(&db, "f1")["version"], 1);
    let events = rows(
        &db,
        "SELECT before_digest FROM narrative_change_events
          WHERE object_key_json LIKE '%\"f1\"%'",
    );
    assert_eq!(events.len(), 1);
    assert!(events[0]["before_digest"].is_string());
}

#[test]
fn marks_without_a_version_save_as_earlier_releases_did() {
    let db = test_db();
    run(&db, "UPDATE foreshadows SET version = 3");

    let result = save_scene_body_bundle(
        &db,
        marks(vec![setup("old", "f1", 2)], vec![payoff("f2", None, 6)]),
    )
    .expect("save a scene written before marks carried versions");

    assert_eq!(setup_row(&db, "old")["is_orphan"], 0);
    assert_eq!(root(&db, "f2")["payoff_scene_id"], "s1");
    assert!(result.foreshadow_rows.iter().all(|row| row["version"] == 4));
}

#[test]
fn a_mark_with_an_old_version_attaches_an_unset_payoff() {
    let db = test_db();
    // Another scene's save advanced the version after the mark was placed.
    run(&db, "UPDATE foreshadows SET version = 2 WHERE id = 'f2'");

    save_scene_body_bundle(&db, marks(vec![], vec![payoff("f2", Some(0), 6)]))
        .expect("save with an old payoff mark");

    assert_eq!(root(&db, "f2")["payoff_scene_id"], "s1");
    assert_eq!(root(&db, "f2")["version"], 3);
}

#[test]
fn a_leftover_mark_of_a_released_payoff_leaves_it_released() {
    let db = test_db();
    // The payoff was released from the list; the stored body still has the mark.
    run(&db, "UPDATE foreshadows SET version = 2 WHERE id = 'f2'");
    run(
        &db,
        r#"UPDATE tree_nodes SET content = '{"type":"doc","content":[{"type":"paragraph",
           "content":[{"type":"text","text":"x","marks":[{"type":"foreshadowPayoff",
           "attrs":{"foreshadowId":"f2","baseVersion":0}}]}]}]}' WHERE id = 's1'"#,
    );

    save_scene_body_bundle(&db, marks(vec![], vec![payoff("f2", Some(0), 6)]))
        .expect("save with a leftover payoff mark");

    assert_eq!(root(&db, "f2")["payoff_scene_id"], serde_json::Value::Null);
    assert_eq!(root(&db, "f2")["version"], 2);
}

#[test]
fn a_newly_placed_mark_moves_the_payoff_here_even_with_an_old_version() {
    let db = test_db();
    run(
        &db,
        "INSERT INTO tree_nodes (id, project_id, node_type, title, content)
         VALUES ('s2', 'p1', 'scene', 'Other Scene', '{}')",
    );
    run(
        &db,
        "UPDATE foreshadows
            SET payoff_scene_id = 's2', payoff_from_pos = 1, payoff_to_pos = 3,
                version = 2
          WHERE id = 'f2'",
    );

    // The stored body of s1 has no mark yet: the author just placed it.
    save_scene_body_bundle(&db, marks(vec![], vec![payoff("f2", Some(0), 6)]))
        .expect("move the payoff here");

    assert_eq!(root(&db, "f2")["payoff_scene_id"], "s1");
}

#[test]
fn a_setup_and_a_payoff_of_one_foreshadow_advance_it_once() {
    let db = test_db();
    save_scene_body_bundle(
        &db,
        marks(vec![setup("both", "f2", 2)], vec![payoff("f2", None, 6)]),
    )
    .expect("setup and payoff in one save");

    assert_eq!(root(&db, "f2")["version"], 1);
}

#[test]
fn a_split_payoff_keeps_the_last_range_without_churn() {
    let db = test_db();
    let split = || {
        marks(
            vec![],
            vec![payoff("f2", Some(0), 6), payoff("f2", Some(0), 11)],
        )
    };

    save_scene_body_bundle(&db, split()).expect("split payoff");
    save_scene_body_bundle(&db, split()).expect("save it again");

    assert_eq!(root(&db, "f2")["payoff_from_pos"], 11);
    assert_eq!(root(&db, "f2")["version"], 1);
}

#[test]
fn a_split_setup_keeps_the_last_range_without_churn() {
    let db = test_db();
    let split = || marks(vec![setup("key", "f2", 6), setup("key", "f2", 11)], vec![]);

    save_scene_body_bundle(&db, split()).expect("split setup");
    save_scene_body_bundle(&db, split()).expect("save it again");

    assert_eq!(setup_row(&db, "key")["from_pos"], 11);
    assert_eq!(root(&db, "f2")["version"], 1);
    assert_eq!(announced(&db, "f2").len(), 1);
}

#[test]
fn a_position_held_by_another_row_does_not_refuse_the_save() {
    let db = test_db();
    // The seeded row of f1 sits at 0..1; a second one sits right after it.
    save_scene_body_bundle(
        &db,
        marks(vec![setup("a", "f1", 1), setup("b", "f1", 3)], vec![]),
    )
    .expect("two neighbouring setups");

    // Typing two characters moves `a` onto the position `b` still holds.
    save_scene_body_bundle(
        &db,
        marks(vec![setup("a", "f1", 3), setup("b", "f1", 5)], vec![]),
    )
    .expect("shifted neighbours");
    assert_eq!(setup_row(&db, "a")["semantic_key"], "f1|s1|3|5#dup:a");
    assert_eq!(setup_row(&db, "a")["from_pos"], 3);
    assert_eq!(setup_row(&db, "b")["from_pos"], 5);

    // A new mark on the span of a row that is orphaned now.
    save_scene_body_bundle(&db, marks(vec![setup("c", "f1", 0)], vec![])).expect("orphan a and b");
    save_scene_body_bundle(&db, marks(vec![setup("d", "f1", 5)], vec![]))
        .expect("reuse the span of an orphaned row");
    assert_eq!(setup_row(&db, "d")["semantic_key"], "f1|s1|5|7#dup:d");
}

#[test]
fn a_mark_moved_to_another_scene_saves_in_either_order() {
    for target_first in [true, false] {
        let db = test_db();
        run(
            &db,
            "INSERT INTO tree_nodes (id, project_id, node_type, title, content)
             VALUES ('s2', 'p1', 'scene', 'Other Scene', '{}')",
        );
        let target = || {
            let mut input = marks(vec![setup("setup-stale", "f1", 2)], vec![]);
            input.scene_id = "s2".into();
            input.annotation_anchors.clear();
            input
        };
        // The source keeps another setup, so the cut one is orphaned there.
        let source = || marks(vec![setup("keep", "f2", 8)], vec![]);
        let order = if target_first {
            [target(), source()]
        } else {
            [source(), target()]
        };
        for input in order {
            save_scene_body_bundle(&db, input).expect("both scenes save");
        }

        let moved = setup_row(&db, "setup-stale");
        assert_eq!(moved["scene_id"], "s1");
        assert_eq!(moved["from_pos"], 0);
        assert_eq!(moved["is_orphan"], 1);
    }
}

/// The body "伏線の文" whose first two characters carry one setup mark.
fn marked_body(id: &str, foreshadow: &str, version: i64) -> SaveSceneBodyBundlePayload {
    let mut input = marks(vec![setup(id, foreshadow, 1)], vec![]);
    input.foreshadow_setups[0].base_version = Some(version);
    input.content_json = serde_json::json!({
        "type": "doc",
        "content": [{ "type": "paragraph", "content": [
            { "type": "text", "text": "伏線", "marks": [{
                "type": "foreshadowSetup",
                "attrs": { "setupId": id, "foreshadowId": foreshadow, "baseVersion": version },
            }] },
            { "type": "text", "text": "の文" },
        ] }],
    })
    .to_string();
    input.doc_content_size = 6;
    input
}

/// The body that is left once the marked characters are deleted.
fn unmarked_body() -> SaveSceneBodyBundlePayload {
    let mut input = marks(vec![], vec![]);
    input.content_json = serde_json::json!({
        "type": "doc",
        "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "の文" }] }],
    })
    .to_string();
    input.doc_content_size = 4;
    input
}

fn setup_marks_on_open(db: &Database) -> Vec<(i64, i64)> {
    let marks = crate::foreshadow::load_anchors_for_scene(db, "s1".into())
        .expect("load the marks of the scene");
    let marks = serde_json::to_value(marks).expect("marks as JSON");
    marks
        .as_array()
        .expect("a list of marks")
        .iter()
        .filter(|mark| mark["markName"] == "foreshadowSetup")
        .map(|mark| {
            (
                mark["from"].as_i64().expect("from"),
                mark["to"].as_i64().expect("to"),
            )
        })
        .collect()
}

/// The before and after digests of every announced change of one foreshadow.
pub(super) fn announced(db: &Database, foreshadow: &str) -> Vec<(Value, Value)> {
    rows(
        db,
        &format!(
            "SELECT before_digest, after_digest FROM narrative_change_events
              WHERE object_key_json LIKE '%\"{foreshadow}\"%' ORDER BY rowid"
        ),
    )
    .into_iter()
    .map(|mut row| {
        (
            row.remove("before_digest").expect("before"),
            row.remove("after_digest").expect("after"),
        )
    })
    .collect()
}

fn store_body(db: &Database, content: &str) {
    db.execute(
        "UPDATE tree_nodes SET content = ?1 WHERE id = 's1'",
        &[Value::String(content.into())],
        "run",
    )
    .expect("store the body");
}

#[test]
fn deleting_the_only_setup_text_orphans_its_row_and_an_undo_brings_it_back() {
    let db = test_db();
    save_scene_body_bundle(&db, marked_body("setup-stale", "f1", 0)).expect("save the mark");
    assert_eq!(setup_marks_on_open(&db), [(1, 3)]);
    let marked_version = root(&db, "f1")["version"].as_i64().expect("version");

    let removed = save_scene_body_bundle(&db, unmarked_body()).expect("save without the text");
    assert_eq!(setup_row(&db, "setup-stale")["is_orphan"], 1);
    assert!(setup_marks_on_open(&db).is_empty());
    assert_eq!(root(&db, "f1")["version"], marked_version + 1);
    assert_eq!(removed.foreshadow_rows.len(), 1);
    assert_eq!(removed.foreshadow_rows[0]["id"], "f1");
    let changes = announced(&db, "f1");
    assert_eq!(changes.len(), 2, "one for the mark, one for the removal");
    assert_eq!(changes[1].0, changes[0].1);
    assert_ne!(changes[1].1, changes[1].0);

    // Saving again without the mark changes nothing more.
    save_scene_body_bundle(&db, unmarked_body()).expect("save the same text again");
    assert_eq!(root(&db, "f1")["version"], marked_version + 1);
    assert_eq!(announced(&db, "f1").len(), 2);

    // The undone text carries the version its mark had before the removal.
    save_scene_body_bundle(&db, marked_body("setup-stale", "f1", marked_version))
        .expect("save the undone text");
    assert_eq!(setup_row(&db, "setup-stale")["is_orphan"], 0);
    assert_eq!(setup_marks_on_open(&db), [(1, 3)]);
}

fn resolve_setup(db: &Database, action: &str) -> anyhow::Result<Value> {
    let id = uuid::Uuid::new_v4().to_string();
    let payload = serde_json::from_value(serde_json::json!({
        "requestId": id,
        "sessionId": "session",
        "eventUid": format!("event-{id}"),
        "origin": "human",
        "projectId": "p1",
        "setupId": "setup-stale",
        "baseVersion": root(db, "f1")["version"],
        "action": action,
    }))
    .expect("a resolve payload");
    crate::foreshadow::resolve_orphan(db, payload)
}

#[test]
fn a_stale_discard_never_deletes_a_setup_whose_mark_came_back() {
    let strength = |db: &Database| {
        rows(
            db,
            "SELECT strength, ai_reasoning, is_orphan FROM foreshadow_setups
              WHERE id = 'setup-stale'",
        )
    };
    let db = test_db();
    run(
        &db,
        "UPDATE foreshadow_setups SET strength = 'strong', ai_reasoning = 'because'
          WHERE id = 'setup-stale'",
    );
    save_scene_body_bundle(&db, marked_body("setup-stale", "f1", 0)).expect("save the mark");
    save_scene_body_bundle(&db, unmarked_body()).expect("save without the text");
    save_scene_body_bundle(&db, marked_body("setup-stale", "f1", 0)).expect("undo the removal");

    // The list still shows the setup as orphaned.
    let before = (root(&db, "f1"), announced(&db, "f1").len());
    let error = resolve_setup(&db, "discard").expect_err("a live setup is not discarded");
    assert!(error.to_string().contains("FORESHADOW_SETUP_NOT_ORPHANED"));
    let kept = strength(&db);
    assert_eq!(kept.len(), 1);
    assert_eq!(kept[0]["strength"], "strong");
    assert_eq!(kept[0]["ai_reasoning"], "because");
    assert_eq!(kept[0]["is_orphan"], 0);
    assert_eq!((root(&db, "f1"), announced(&db, "f1").len()), before);

    // An orphaned one goes, and undoing an adoption still deletes a live one.
    save_scene_body_bundle(&db, unmarked_body()).expect("remove the text again");
    resolve_setup(&db, "discard").expect("discard the orphan");
    assert!(strength(&db).is_empty());
    save_scene_body_bundle(
        &db,
        marked_body(
            "setup-stale",
            "f1",
            root(&db, "f1")["version"].as_i64().expect("version"),
        ),
    )
    .expect("mark it again");
    resolve_setup(&db, "delete").expect("delete a live setup");
    assert!(strength(&db).is_empty());
}

#[test]
fn a_setup_left_without_marked_text_never_moves_onto_the_text_that_follows() {
    let mark = r#""marks":[{"type":"foreshadowSetup","attrs":{"setupId":"setup-stale","foreshadowId":"f1"}}]"#;
    let ruby = format!(r#"{{"type":"ruby","attrs":{{"base":"聖剣","ruby":"せいけん"}},{mark}}}"#);
    let body = |inline: &str| {
        format!(r#"{{"type":"doc","content":[{{"type":"paragraph","content":[{inline}]}}]}}"#)
    };
    let rest = r#"{"type":"text","text":"残りの文"}"#;
    let db = test_db();
    let mut input = marks(vec![setup("setup-stale", "f1", 2)], vec![]);
    input.content_json = body(&format!(
        r#"{ruby},{{"type":"text","text":"を抜く",{mark}}},{rest}"#
    ));
    input.doc_content_size = 10;
    save_scene_body_bundle(&db, input).expect("save the ruby and its text");

    // The editor lists marked text only, so the ruby alone is not a position.
    let mut input = unmarked_body();
    input.content_json = body(&format!("{ruby},{rest}"));
    input.doc_content_size = 7;
    save_scene_body_bundle(&db, input).expect("save the ruby alone");
    assert_eq!(setup_row(&db, "setup-stale")["is_orphan"], 1);
    assert!(setup_marks_on_open(&db).is_empty());
}

#[test]
fn a_setup_the_stored_body_never_carried_keeps_its_row() {
    // The last one is not readable as JSON text: half of a character pair.
    for stored in [
        r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x"}]}]}"#,
        r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x",
           "marks":[{"type":"foreshadowSetup","attrs":{"setupId":"other","foreshadowId":"f1"}},
                    {"type":"foreshadowPayoff","attrs":{"foreshadowId":"f1"}}]}]}]}"#,
        r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"\ud842",
           "marks":[{"type":"foreshadowSetup","attrs":{"setupId":"setup-stale","foreshadowId":"f1"}}]}]}]}"#,
    ] {
        let db = test_db();
        store_body(&db, stored);

        save_scene_body_bundle(&db, unmarked_body()).expect("save a body without marks");

        assert_eq!(setup_row(&db, "setup-stale")["is_orphan"], 0, "{stored}");
        assert_eq!(root(&db, "f1")["version"], 0, "{stored}");
    }
}

#[test]
fn deleting_the_only_setup_text_leaves_the_rows_it_did_not_carry() {
    let db = test_db();
    run(
        &db,
        "INSERT INTO tree_nodes (id, project_id, node_type, title, content)
         VALUES ('s2', 'p1', 'scene', 'Other Scene', '{}')",
    );
    // 'unseen' has no mark in the stored body of s1. 'elsewhere' has one, but it
    // is the row of another scene.
    run(
        &db,
        "INSERT INTO foreshadow_setups
            (id, foreshadow_id, scene_id, from_pos, to_pos, kind, attribution,
             is_orphan, semantic_key, created_at, updated_at)
         VALUES ('unseen', 'f2', 's1', 2, 3, 'designated_existing', 'human', 0, 'k1', 1, 1),
                ('elsewhere', 'f2', 's2', 2, 3, 'designated_existing', 'human', 0, 'k2', 1, 1)",
    );
    store_body(
        &db,
        r#"{"type":"doc","content":[{"type":"paragraph","content":[
            {"type":"text","text":"伏線","marks":[{"type":"foreshadowSetup",
             "attrs":{"setupId":"setup-stale","foreshadowId":"f1"}}]},
            {"type":"text","text":"の文","marks":[{"type":"foreshadowSetup",
             "attrs":{"setupId":"elsewhere","foreshadowId":"f2"}}]}]}]}"#,
    );

    save_scene_body_bundle(&db, unmarked_body()).expect("save without the marked text");

    assert_eq!(setup_row(&db, "setup-stale")["is_orphan"], 1);
    assert_eq!(setup_row(&db, "unseen")["is_orphan"], 0);
    assert_eq!(setup_row(&db, "elsewhere")["is_orphan"], 0);
    assert_eq!(root(&db, "f2")["version"], 0);
}
