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
    let edit = agent_codex_update_impl(&db, patch(&project, 1, DOCUMENT)).unwrap();
    // 更新の写しにはあっても、削除前に消した出典は戻さない。
    let remaining = if legacy { vec![] } else { vec![span(Some(NEW))] };
    replace(&db, remaining.clone());
    let deleted = delete(&db, &project, 2, renderer);
    if legacy {
        make_legacy(&db);
    }
    undo_delete(&db, &project, &deleted, renderer);
    let check = |version: i64, summary: &str, expected: Value| {
        let root = codex_root_and_spans(&db, ENTRY);
        assert_eq!(root["version"], version);
        assert_eq!(root["summary"], summary);
        assert_eq!(root["content"], marked_body("本文"));
        assert_eq!(rows(&db), expected);
    };
    check(3, DOCUMENT, json!(remaining));
    if legacy {
        assert_conflict(&db, || replay(&db, &project, &edit, "undo"));
        return;
    }
    replay(&db, &project, &edit, "undo").unwrap();
    check(4, "元値", json!([span(Some(OLD))]));
    replay(&db, &project, &edit, "redo").unwrap();
    check(5, DOCUMENT, json!(remaining));
}

#[test]
fn agent_cascade_restores_only_recorded_summary() {
    delete_chain(false, false);
}

#[test]
fn renderer_cascade_restores_only_recorded_summary() {
    delete_chain(true, false);
}

#[test]
fn legacy_agent_cascade_does_not_borrow_either_lane() {
    delete_chain(false, true);
}

#[test]
fn legacy_renderer_cascade_does_not_borrow_either_lane() {
    delete_chain(true, true);
}

#[test]
fn cascade_ignores_the_connected_before_snapshot_after_an_undo() {
    let (db, project) = setup_with_body();
    let edit = agent_codex_update_impl(&db, patch(&project, 1, DOCUMENT)).unwrap();
    replay(&db, &project, &edit, "undo").unwrap();
    replace(&db, vec![]);
    let deleted = delete(&db, &project, 3, true);
    undo_delete(&db, &project, &deleted, true);
    assert_eq!(rows(&db), json!([]));
    replay(&db, &project, &edit, "redo").unwrap();
    assert_eq!(codex_root_and_spans(&db, ENTRY)["version"], 5);
}

#[test]
fn cascade_skips_disconnected_different_or_disputed_snapshots() {
    for change in [
        "result_version = 90",
        "after_json = json_set(after_json, '$.content', '{}')",
        "after_json = json_set(after_json, '$.summary', '概要')",
        "base_version = result_version, before_json = json_set(after_json,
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
