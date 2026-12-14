use super::*;

pub(super) fn make_legacy(db: &Database) {
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE undo_journal SET
             before_json = json_remove(before_json, '$.entry.authorshipSpans',
                 '$.authorshipSpans[0].timestamp', '$.authorshipSpans[1].timestamp',
                 '$.authorshipSpans[2].timestamp'),
             after_json = json_remove(after_json,
                 '$.authorshipSpans[0].timestamp', '$.authorshipSpans[1].timestamp',
                 '$.authorshipSpans[2].timestamp')",
            [],
        )?;
        Ok(())
    })
    .unwrap();
}

fn delete_chain(renderer: bool, legacy: bool) {
    let (db, project) = setup_with_body();
    replace(&db, vec![body_span(), span(Some(OLD))]);
    let before = codex_spans(&db, ENTRY);
    let edit = agent_codex_update_impl(&db, patch(&project, 1, DOCUMENT)).unwrap();
    let after = codex_spans(&db, ENTRY);
    let deleted = delete(&db, &project, 2, renderer);
    if legacy {
        make_legacy(&db);
    }
    undo_delete(&db, &project, &deleted, renderer);
    let restored = codex_root_and_spans(&db, ENTRY);
    replay(&db, &project, &edit, "undo").unwrap();
    let undone = codex_root_and_spans(&db, ENTRY);
    replay(&db, &project, &edit, "redo").unwrap();
    let redone = codex_root_and_spans(&db, ENTRY);
    for (root, version, summary, spans) in [
        (restored, 3, DOCUMENT, &after),
        (undone, 4, "元値", &before),
        (redone, 5, DOCUMENT, &after),
    ] {
        assert_eq!(root["version"], version);
        assert_eq!(root["summary"], summary);
        assert_eq!(root["content"], marked_body("本文"));
        assert_eq!(root["authorshipSpans"], *spans);
    }
}

#[test]
fn agent_cascade_restores_body() {
    delete_chain(false, false);
}

#[test]
fn renderer_cascade_restores_body() {
    delete_chain(true, false);
}

#[test]
fn legacy_agent_cascade_restores_both_lanes() {
    delete_chain(false, true);
}

#[test]
fn legacy_renderer_cascade_restores_both_lanes() {
    delete_chain(true, true);
}

#[test]
fn cascade_uses_the_connected_before_snapshot_after_an_undo() {
    let (db, project) = setup_with_body();
    let original = codex_spans(&db, ENTRY);
    let edit = agent_codex_update_impl(&db, patch(&project, 1, DOCUMENT)).unwrap();
    replay(&db, &project, &edit, "undo").unwrap();
    let deleted = delete(&db, &project, 3, true);
    undo_delete(&db, &project, &deleted, true);
    assert_eq!(codex_spans(&db, ENTRY), original);
    replay(&db, &project, &edit, "redo").unwrap();
    assert_eq!(codex_root_and_spans(&db, ENTRY)["version"], 5);
}

#[test]
fn cascade_recovers_matching_spans_independently_of_journal_versions() {
    let (db, project) = setup_with_body();
    agent_codex_update_impl(&db, patch(&project, 1, DOCUMENT)).unwrap();
    let expected = codex_spans(&db, ENTRY);
    let deleted = delete(&db, &project, 2, false);
    make_legacy(&db);
    db.with_conn(|conn| {
        assert_eq!(
            conn.execute(
                "UPDATE undo_journal SET result_version = 90 WHERE op_kind = 'update'",
                [],
            )?,
            1
        );
        Ok(())
    })
    .unwrap();
    undo_delete(&db, &project, &deleted, false);
    assert_eq!(codex_spans(&db, ENTRY), expected);
}

#[test]
fn cascade_skips_different_or_disputed_snapshots() {
    for change in [
        "after_json = json_set(after_json, '$.content', '{}')",
        "after_json = json_set(after_json, '$.summary', '概要')",
        "before_json = json_set(after_json,
           '$.authorshipSpans[0].traceId', 'other', '$.authorshipSpans[1].traceId', 'other')",
    ] {
        let (db, project) = setup_with_body();
        agent_codex_update_impl(&db, patch(&project, 1, DOCUMENT)).unwrap();
        let deleted = delete(&db, &project, 2, false);
        make_legacy(&db);
        db.with_conn(|conn| {
            let sql = format!("UPDATE undo_journal SET {change} WHERE op_kind='update'");
            assert_eq!(conn.execute(&sql, [])?, 1);
            Ok(())
        })
        .unwrap();
        undo_delete(&db, &project, &deleted, false);
        assert_eq!(codex_spans(&db, ENTRY), json!([]), "{change}");
    }
}
