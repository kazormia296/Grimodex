use super::*;

/// 保存の後に名前を変えてから復元し、行が変わる復元にする。
fn restore_after_rename(r: &Run, target: &Saved) {
    r.edit(json!({"name":"C"}));
    r.restore(target);
}

fn return_to_first(r: &Run, later: Value, empty_body: bool) {
    r.ai("first", T1, json!({"content":CODE}));
    let early = r.save("early");
    r.ai("later", T2, later);
    if empty_body {
        r.edit(json!({"content":EMPTY}));
    }
    let late = r.save("late");
    assert_eq!(early.spans[0][5], "first:main");
    assert_eq!(late.spans[0][5], "later:main");
    restore_after_rename(r, &late);
    r.edit(json!({"name":"B"}));
    r.restore(&early);
}

#[test]
fn future_does_not_take_the_later_conversation_from_before_rename() {
    let db = test_db();
    let r = Run::new(&db);
    return_to_first(&r, json!({"content":CODE}), false);
    r.delete_undo();
    assert_eq!(r.spans(), json!([]));
}

#[test]
fn summary_filter_and_body_filter_leave_no_candidate() {
    for (later, empty_body) in [
        (json!({"content":CODE,"summary":"別"}), false),
        (json!({"content":CODE}), true),
    ] {
        let db = test_db();
        let r = Run::new(&db);
        return_to_first(&r, later, empty_body);
        r.delete_undo();
        assert_eq!(r.spans(), json!([]));
    }
}

#[test]
fn split_keeps_only_the_rename_after_the_latest_restore() {
    let db = test_db();
    let r = Run::new(&db);
    return_to_first(&r, json!({"content":CODE}), false);
    r.edit(json!({"name":"B"}));
    let before = codex_spans(&db, ENTRY);
    assert_eq!(before[0]["chat"], "first:message");
    r.delete_undo();
    assert_eq!(codex_spans(&db, ENTRY), before);
}

fn return_to_unmarked_empty_body(r: &Run, undo_rename: bool) {
    r.ai("first", T1, json!({"content":CODE}));
    r.edit(json!({"content":EMPTY}));
    let marked = r.save("marked");
    assert_eq!(marked.spans[0][5], "first:main");
    restore_after_rename(r, &marked);
    r.delete_undo();
    let clean = r.save("clean");
    assert_eq!(clean.spans, json!([]));
    assert_eq!(marked.root["content"], clean.root["content"]);
    r.restore(&marked);
    let version = r.version();
    let rename = r.edit(json!({"name":"B"}));
    if undo_rename {
        r.ui(json!({"name":"A"}), Undo, Some(&rename));
        assert_eq!(r.version(), version + 2);
    }
    r.restore(&clean);
}

#[test]
fn erased_does_not_reintroduce_ai_characters_into_an_empty_body() {
    let db = test_db();
    let r = Run::new(&db);
    return_to_unmarked_empty_body(&r, false);
    r.delete_undo();
    assert_eq!(r.spans(), json!([]));
}

#[test]
fn x1_and_two_more_new_deletes_ignore_both_sides_of_the_old_rename() {
    let db = test_db();
    let r = Run::new(&db);
    return_to_unmarked_empty_body(&r, true);
    let start = r.version();
    for turn in 1..=3 {
        r.delete_undo();
        assert_eq!(r.version(), start + turn);
        assert_eq!(r.spans(), json!([]), "turn {turn}");
    }
}

fn legacy_summary(r: &Run, receipt: &Value, raw: &str, id: &str, time: &str) {
    r.0.with_conn(|conn| {
        conn.execute(
            "UPDATE codex_entries SET summary=?1 WHERE id=?2",
            [raw, ENTRY],
        )?;
        conn.execute(
            "INSERT INTO authorship_spans
             (id,codex_entry_id,from_pos,to_pos,source,model,chat_msg_id,trace_id,timestamp)
             VALUES (?1,?2,0,1,'ai','__lane_summary__',?3,?4,?5)",
            rusqlite::params![
                uuid::Uuid::new_v4().to_string(),
                ENTRY,
                format!("{id}:message"),
                format!("{id}:main"),
                time
            ],
        )?;
        let items = grimodex_core::snapshots::codex_span_items(conn, ENTRY, false, true)?;
        assert_eq!(
            conn.execute(
                "UPDATE undo_journal SET after_json=json_set(after_json,
             '$.summary',?1,'$.authorshipSpans',json(?2)) WHERE id=?3",
                [
                    raw,
                    &items.to_string(),
                    receipt["undoJournalId"].as_str().unwrap()
                ]
            )?,
            1
        );
        Ok(())
    })
    .unwrap();
}

#[test]
fn new_summary_update_and_delete_round_trip() {
    let db = test_db();
    let r = Run::new(&db);
    let receipt = r.ai("first", T1, json!({"content":CODE,"summary":"甲"}));
    legacy_summary(&r, &receipt, "甲", "first", T1);
    let first = r.save("first");
    r.ai("later", T2, json!({"summary":"乙"}));
    r.restore(&first);
    let restored_version = r.version();
    let fresh = r.ai("fresh", T3, json!({"summary":"丙"}));
    legacy_summary(&r, &fresh, "丙", "fresh", T3);
    let written = r.spans();
    assert_eq!(written[1][5], "fresh:main");
    assert_eq!(written[1][6], T3);
    r.replay(&fresh, "undo");
    assert_eq!(r.root()["summary"], "甲");
    let undone = r.spans();
    r.replay(&fresh, "redo");
    assert_eq!(r.root()["summary"], "丙");
    let redone = r.spans();
    let before = codex_spans(&db, ENTRY);
    let deleted = r.delete_undo();
    let restored = codex_spans(&db, ENTRY);
    let summary_time = r.spans()[1][6].clone();
    codex_history_renderer_delete(&db, PROJECT, ENTRY, restored_version + 4, Redo, Some(&deleted)).unwrap();
    assert_eq!(table_count(&db, "codex_entries"), 0);
    assert_eq!(undone, first.spans);
    assert_eq!(redone, written);
    assert_eq!(restored, before);
    assert_eq!(summary_time, T3);
}

#[test]
fn manual_summary_and_name_replays_keep_the_recorded_summary() {
    let db = test_db();
    let r = Run::new(&db);
    let receipt = r.ai("first", T1, json!({"summary":"甲"}));
    legacy_summary(&r, &receipt, "甲", "first", T1);
    let first = r.save("first");
    r.ai("later", T2, json!({"summary":"乙"}));
    r.restore(&first);
    let restored_version = r.version();
    let patch = r.edit(json!({"typeSlug":"character","summary":"丙"}));
    legacy_summary(&r, &patch, "丙", "first", T1);
    r.ui(json!({"summary":"甲"}), Undo, Some(&patch));
    assert_eq!(r.root()["summary"], "甲");
    r.ui(json!({"summary":"丙"}), Redo, Some(&patch));
    let rename = r.edit(json!({"name":"B"}));
    r.ui(json!({"name":"A"}), Undo, Some(&rename));
    assert_eq!(r.root()["summary"], "丙");
    assert_eq!(r.spans(), first.spans);
    let version = r.version();
    r.delete_undo();
    assert_eq!(version + 1, restored_version + 6);
    assert_eq!(r.version(), restored_version + 6);
    assert_eq!(r.spans(), first.spans);
}

#[test]
fn even_a_matching_older_body_is_not_recovered() {
    let db = test_db();
    let r = Run::new(&db);
    r.ai("first", T1, json!({"content":CODE}));
    let first = r.save("first");
    restore_after_rename(&r, &first);
    r.edit(json!({"name":"B"}));
    r.restore(&first);
    r.delete_undo();
    assert_eq!(r.spans(), json!([]));
}

#[test]
fn missing_original_event_does_not_qualify_even_with_an_undo_transaction() {
    let db = test_db();
    let r = Run::new(&db);
    r.ai("first", T1, json!({"content":CODE}));
    restore_after_rename(&r, &r.save("first"));
    let rename = r.edit(json!({"name":"B"}));
    r.ui(json!({"name":"A"}), Undo, Some(&rename));
    // 合成: 変更イベントとの対応が残っていない旧記録。
    db.with_conn(|c| {
        assert_eq!(c.execute("UPDATE undo_journal SET change_event_uid=NULL WHERE id=?1",
            [rename["undoJournalId"].as_str().unwrap()])?, 1);
        Ok(())
    }).unwrap();
    r.delete_undo();
    assert_eq!(r.spans(), json!([]));
}

fn undo_without_recorded_time(saved_time: &str, post_restore_copy: bool) -> Value {
    let db = test_db();
    let r = Run::new(&db);
    let receipt = r.ai("first", T1, json!({"summary":"甲"}));
    legacy_summary(&r, &receipt, "甲", "first", T1);
    // 合成: 保存時の時刻だけを変え、復元後の旧形式の更新には時刻がない。
    db.with_conn(|c| {
        assert_eq!(c.execute("UPDATE authorship_spans SET timestamp=?1 WHERE codex_entry_id=?2",
            [saved_time, ENTRY])?, 1);
        Ok(())
    }).unwrap();
    let target = r.save("target");
    assert_eq!(target.spans[0][6], saved_time);
    restore_after_rename(&r, &target);
    if post_restore_copy {
        let bridge = r.ai("bridge", T3, json!({"summary":"乙"}));
        r.replay(&bridge, "undo");
        assert_eq!(r.spans(), target.spans);
        r.edit(json!({"name":"B"})); // 元時刻を控えずに版を進める。
    }
    let fresh = r.ai("fresh", T3, json!({"summary":"丙"}));
    legacy_summary(&r, &fresh, "丙", "fresh", T3);
    db.with_conn(|c| {
        assert_eq!(c.execute(
            "UPDATE undo_journal SET before_json=json_remove(before_json,?1),
             after_json=json_remove(after_json,?1) WHERE id=?2",
            ["$.authorshipSpans[0].timestamp", fresh["undoJournalId"].as_str().unwrap()],
        )?, 1);
        Ok(())
    }).unwrap();
    r.replay(&fresh, "undo");
    assert_eq!(r.root()["summary"], "甲");
    let rows = r.spans();
    assert_eq!(rows[0][5], "first:main");
    assert!(rows[0][6].is_string());
    rows[0][6].clone()
}

#[test]
fn old_drift_does_not_copy_a_pre_restore_summary_time() {
    for saved_time in [T1, T2] {
        let time = undo_without_recorded_time(saved_time, false);
        assert_ne!(time, T1);
        assert_ne!(time, T2);
    }
}

#[test]
fn a_post_restore_copy_can_supply_the_missing_time_across_versions() {
    assert_eq!(undo_without_recorded_time(T2, true), T2);
}

#[test]
fn restoring_the_same_snapshot_twice_keeps_the_version() {
    let db = test_db();
    let r = Run::new(&db);
    r.ai("first", T1, json!({"content":CODE,"summary":"甲"}));
    let first = r.save("first");
    r.ai("later", T2, json!({"summary":"乙"}));
    r.restore(&first);
    let version = r.version();
    r.restore(&first);
    assert_eq!(r.version(), version);
}
