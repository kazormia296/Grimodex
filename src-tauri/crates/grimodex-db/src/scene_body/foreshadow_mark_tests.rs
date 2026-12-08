//! A mark of this project's foreshadow never refuses the body save.
#![allow(clippy::expect_used, clippy::panic)]

use serde_json::Value;

use super::tests::{payload, test_db};
use super::{
    save_scene_body_bundle, SaveSceneBodyBundlePayload, SceneForeshadowPayoffInput,
    SceneForeshadowSetupInput,
};
use crate::Database;

fn run(db: &Database, sql: &str) {
    db.execute(sql, &[], "run").expect(sql);
}

fn rows(db: &Database, sql: &str) -> Vec<serde_json::Map<String, Value>> {
    db.execute(sql, &[], "all").expect(sql)
}

fn setup(id: &str, foreshadow: &str, from: i64) -> SceneForeshadowSetupInput {
    SceneForeshadowSetupInput {
        id: id.into(),
        foreshadow_id: foreshadow.into(),
        base_version: None,
        from_pos: from,
        to_pos: from + 2,
    }
}

fn payoff(foreshadow: &str, version: Option<i64>, from: i64) -> SceneForeshadowPayoffInput {
    SceneForeshadowPayoffInput {
        foreshadow_id: foreshadow.into(),
        base_version: version,
        from_pos: from,
        to_pos: from + 2,
    }
}

/// A payload that carries only foreshadow marks and no cached tokens.
fn marks(
    setups: Vec<SceneForeshadowSetupInput>,
    payoffs: Vec<SceneForeshadowPayoffInput>,
) -> SaveSceneBodyBundlePayload {
    let mut input = payload();
    input.foreshadow_setups = setups;
    input.foreshadow_payoffs = payoffs;
    input.foreshadow_base_versions.clear();
    input
}

fn root(db: &Database, id: &str) -> serde_json::Map<String, Value> {
    rows(
        db,
        &format!(
            "SELECT title, version, payoff_scene_id, payoff_from_pos
               FROM foreshadows WHERE id = '{id}'"
        ),
    )
    .remove(0)
}

fn setup_row(db: &Database, id: &str) -> serde_json::Map<String, Value> {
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
