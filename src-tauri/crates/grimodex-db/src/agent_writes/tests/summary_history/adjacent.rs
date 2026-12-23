//! 画面の取り消しが直前の AI の行を付け替える条件（項目）。
//! 付け替えるのは、取り消す行の直前の版を結果に持つ AI の行 1 つだけ。
//! 書いた後の実の行が、その AI の行の after と、復元する全欄・タグ・本文と概要の出典・公開範囲で一致する時だけ行う。

use super::*;

fn agent_update(db: &Database, project: &str, version: i64, raw: &str) -> Value {
    legacy_update(db, patch(project, version, raw))
}

// 概要と別の欄（別名）だけを書く MCP の更新。
fn mcp_alias_update(db: &Database, project: &str, version: i64) -> Value {
    let update: AgentCodexUpdatePayload = serde_json::from_value(json!({
        "projectId": project, "sessionId": "sess", "entryId": ENTRY,
        "baseVersion": version, "surface": "mcp", "aliases": "[\"別名\"]",
    }))
    .unwrap();
    agent_codex_update_impl(db, update).unwrap()
}

fn manual_update(
    db: &Database,
    project: &str,
    version: i64,
    raw: &str,
    origin: NarrativeChangeOrigin,
    receipt: Option<&Value>,
) -> anyhow::Result<Value> {
    let mut payload = patch(project, version, raw);
    payload.surface = Some("manual".into());
    payload.authorship_spans = None;
    payload.authorship_span_lanes = None;
    let previous = rows(db);
    let result = renderer_codex_update_impl(
        db,
        payload,
        codex_history_renderer_context(db, origin, receipt),
    )?;
    if origin == Human {
        legacy_after(db, &result, raw, previous.as_array().unwrap().clone());
    }
    Ok(result)
}

fn root(db: &Database) -> Value {
    codex_root_and_spans(db, ENTRY)
}

fn result_of(db: &Database, receipt: &Value) -> i64 {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT result_version FROM undo_journal WHERE id = ?1",
            [receipt["undoJournalId"].as_str().unwrap()],
            |row| row.get(0),
        )?)
    })
    .unwrap()
}

// 記録（after）だけを書き換える。実の行は変えないので、後続の書込みの連続性は保たれる。
fn tamper_record(db: &Database, receipt: &Value, path: &str, value: &str) {
    let journal_id = receipt["undoJournalId"].as_str().unwrap();
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE undo_journal SET after_json = json_set(after_json, ?2, ?3) WHERE id = ?1",
            [journal_id, path, value],
        )?;
        Ok(())
    })
    .unwrap();
}

fn tag_the_entry(db: &Database, project: &str) {
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO codex_tags (id, project_id, name) VALUES ('tag-1', ?1, 'T')",
            [project],
        )?;
        conn.execute(
            "INSERT INTO codex_entry_tags (entry_id, tag_id) VALUES (?1, 'tag-1')",
            [ENTRY],
        )?;
        Ok(())
    })
    .unwrap();
}

#[test]
fn manual_undo_reattaches_the_agent_row_for_the_agent_undo_and_redo() {
    let (db, project) = setup(Some("元値"));
    let a = agent_update(&db, &project, 1, "A");
    let b = manual_update(&db, &project, 2, "画面の値", Human, None).unwrap();
    manual_update(&db, &project, 3, "画面の値", Undo, Some(&b)).unwrap();
    assert_eq!(root(&db)["summary"], "A");
    assert_eq!(result_of(&db, &a), 4);
    replay(&db, &project, &a, "undo").unwrap();
    assert_eq!(root(&db)["summary"], "元値");
    replay(&db, &project, &a, "redo").unwrap();
    assert_eq!(root(&db)["summary"], "A");
    manual_update(&db, &project, 6, "画面の値", Redo, Some(&b)).unwrap();
    assert_eq!(root(&db)["summary"], "画面の値");
    assert_eq!(root(&db)["version"], 7);
}

#[test]
fn manual_edits_undone_in_turn_keep_the_agent_row_undoable() {
    let (db, project) = setup(Some("元値"));
    let a = agent_update(&db, &project, 1, "A");
    let m1 = manual_update(&db, &project, 2, "M1", Human, None).unwrap();
    let m2 = manual_update(&db, &project, 3, "M2", Human, None).unwrap();
    manual_update(&db, &project, 4, "M2", Undo, Some(&m2)).unwrap();
    assert_eq!(root(&db)["summary"], "M1");
    manual_update(&db, &project, 5, "M1", Undo, Some(&m1)).unwrap();
    assert_eq!(root(&db)["summary"], "A");
    assert_eq!(result_of(&db, &a), 6);
    replay(&db, &project, &a, "undo").unwrap();
    assert_eq!(root(&db)["summary"], "元値");
    assert_eq!(root(&db)["version"], 7);
}

#[test]
fn consecutive_agent_undos_follow_the_manual_undo() {
    let (db, project) = setup(Some("元値"));
    let a1 = agent_update(&db, &project, 1, "A1");
    let a2 = agent_update(&db, &project, 2, "A2");
    let m = manual_update(&db, &project, 3, "M", Human, None).unwrap();
    manual_update(&db, &project, 4, "M", Undo, Some(&m)).unwrap();
    assert_eq!(root(&db)["summary"], "A2");
    assert_eq!(result_of(&db, &a2), 5);
    replay(&db, &project, &a2, "undo").unwrap();
    assert_eq!(root(&db)["summary"], "A1");
    replay(&db, &project, &a1, "undo").unwrap();
    assert_eq!(root(&db)["summary"], "元値");
    assert_eq!(root(&db)["version"], 7);
}

#[test]
fn screen_delete_undo_keeps_the_agent_row_before_it_undoable() {
    let (db, project) = setup(Some("元値"));
    let a = agent_update(&db, &project, 1, "A");
    let deleted = delete(&db, &project, 2, true);
    undo_delete(&db, &project, &deleted, true);
    assert_eq!(root(&db)["summary"], "A");
    replay(&db, &project, &a, "undo").unwrap();
    assert_eq!(root(&db)["summary"], "元値");
}

#[test]
fn two_agent_rows_on_the_landing_version_keep_the_agent_undo_conflicting() {
    const COPY_ID: &str = "copied-agent-journal";
    let (db, project) = setup(Some("元値"));
    let a = agent_update(&db, &project, 1, "A");
    let original = a["undoJournalId"].as_str().unwrap().to_string();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO undo_journal (id, project_id, surface, entity_kind, entity_id, op_kind,
                 before_json, after_json, base_version, result_version, change_event_uid)
             SELECT ?2, project_id, surface, entity_kind, entity_id, op_kind,
                 before_json, after_json, base_version, result_version, change_event_uid
             FROM undo_journal WHERE id = ?1",
            [original.as_str(), COPY_ID],
        )?;
        Ok(())
    })
    .unwrap();
    let b = manual_update(&db, &project, 2, "B", Human, None).unwrap();
    manual_update(&db, &project, 3, "B", Undo, Some(&b)).unwrap();
    assert_eq!(root(&db)["summary"], "A");
    assert_eq!(result_of(&db, &a), 2);
    let copy_result: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT result_version FROM undo_journal WHERE id = ?1",
                [COPY_ID],
                |row| row.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(copy_result, 2);
    assert_conflict(&db, || replay(&db, &project, &a, "undo"));
}

#[test]
fn an_agent_row_of_another_operation_keeps_the_agent_undo_conflicting() {
    let (db, project) = setup(Some("元値"));
    let a = agent_update(&db, &project, 1, "A");
    let original = a["undoJournalId"].as_str().unwrap().to_string();
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE undo_journal SET op_kind = 'delete' WHERE id = ?1",
            [&original],
        )?;
        Ok(())
    })
    .unwrap();
    let b = manual_update(&db, &project, 2, "B", Human, None).unwrap();
    manual_update(&db, &project, 3, "B", Undo, Some(&b)).unwrap();
    assert_eq!(root(&db)["summary"], "A");
    assert_eq!(result_of(&db, &a), 2);
    assert!(replay(&db, &project, &a, "undo").is_err());
    assert_eq!(root(&db)["summary"], "A");
}

#[test]
fn an_mcp_row_between_keeps_the_agent_undo_conflicting() {
    let (db, project) = setup(Some("元値"));
    let a = agent_update(&db, &project, 1, "A");
    let x = mcp_alias_update(&db, &project, 2);
    let m = manual_update(&db, &project, 3, "M", Human, None).unwrap();
    manual_update(&db, &project, 4, "M", Undo, Some(&m)).unwrap();
    assert_eq!(root(&db)["summary"], "A");
    assert_eq!(result_of(&db, &x), 3);
    assert_eq!(result_of(&db, &a), 2);
    assert_conflict(&db, || replay(&db, &project, &a, "undo"));
}

#[test]
fn an_earlier_agent_row_waits_for_the_later_one_to_be_undone() {
    let (db, project) = setup(Some("元値"));
    let a = agent_update(&db, &project, 1, "A");
    let x = agent_update(&db, &project, 2, "X");
    let m = manual_update(&db, &project, 3, "M", Human, None).unwrap();
    manual_update(&db, &project, 4, "M", Undo, Some(&m)).unwrap();
    assert_eq!(root(&db)["summary"], "X");
    assert_eq!(result_of(&db, &x), 5);
    assert_eq!(result_of(&db, &a), 2);
    assert_conflict(&db, || replay(&db, &project, &a, "undo"));
    replay(&db, &project, &x, "undo").unwrap();
    replay(&db, &project, &a, "undo").unwrap();
    assert_eq!(root(&db)["summary"], "元値");
}

#[test]
fn an_undone_agent_row_on_the_same_version_keeps_the_agent_undo_conflicting() {
    let (db, project) = setup(Some("元値"));
    let a1 = agent_update(&db, &project, 1, "A1");
    let a2 = agent_update(&db, &project, 2, "A2");
    replay(&db, &project, &a2, "undo").unwrap();
    assert_eq!(root(&db)["summary"], "A1");
    let m = manual_update(&db, &project, 4, "M", Human, None).unwrap();
    manual_update(&db, &project, 5, "M", Undo, Some(&m)).unwrap();
    assert_eq!(root(&db)["summary"], "A1");
    assert_eq!(result_of(&db, &a1), 4);
    assert_conflict(&db, || replay(&db, &project, &a1, "undo"));
}

#[test]
fn a_span_source_difference_keeps_the_agent_undo_conflicting() {
    let (db, project) = setup(Some("元値"));
    let a = agent_update(&db, &project, 1, "A");
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE authorship_spans SET source = 'human' WHERE codex_entry_id = ?1",
            [ENTRY],
        )?;
        Ok(())
    })
    .unwrap();
    let b = manual_update(&db, &project, 2, "B", Human, None).unwrap();
    manual_update(&db, &project, 3, "B", Undo, Some(&b)).unwrap();
    assert_eq!(root(&db)["summary"], "A");
    assert_eq!(result_of(&db, &a), 2);
    assert_conflict(&db, || replay(&db, &project, &a, "undo"));
}

#[test]
fn a_tag_difference_keeps_the_agent_undo_conflicting() {
    let (db, project) = setup(Some("元値"));
    let a = agent_update(&db, &project, 1, "A");
    tag_the_entry(&db, &project);
    let b = manual_update(&db, &project, 2, "B", Human, None).unwrap();
    manual_update(&db, &project, 3, "B", Undo, Some(&b)).unwrap();
    assert_eq!(root(&db)["summary"], "A");
    assert_eq!(result_of(&db, &a), 2);
    assert_conflict(&db, || replay(&db, &project, &a, "undo"));
}

#[test]
fn a_context_mode_difference_keeps_the_agent_undo_conflicting() {
    let (db, project) = setup(Some("元値"));
    set_mode(&db, "hidden");
    let a = agent_update(&db, &project, 1, "A");
    tamper_record(&db, &a, "$.contextMode", "mentioned");
    let b = manual_update(&db, &project, 2, "B", Human, None).unwrap();
    manual_update(&db, &project, 3, "B", Undo, Some(&b)).unwrap();
    assert_eq!(root(&db)["summary"], "A");
    assert_eq!(result_of(&db, &a), 2);
    assert_conflict(&db, || replay(&db, &project, &a, "undo"));
}

#[test]
fn a_recorded_restore_field_difference_keeps_the_agent_undo_conflicting() {
    for path in ["$.summary", "$.name", "$.notes"] {
        let (db, project) = setup(Some("元値"));
        let a = agent_update(&db, &project, 1, "A");
        tamper_record(&db, &a, path, "改ざん");
        let b = manual_update(&db, &project, 2, "B", Human, None).unwrap();
        manual_update(&db, &project, 3, "B", Undo, Some(&b)).unwrap();
        assert_eq!(root(&db)["summary"], "A");
        assert_eq!(result_of(&db, &a), 2);
        assert_conflict(&db, || replay(&db, &project, &a, "undo"));
    }
}

#[test]
fn a_missing_field_in_the_agent_record_keeps_the_agent_undo_conflicting() {
    let (db, project) = setup(Some("元値"));
    let a = agent_update(&db, &project, 1, "A");
    let journal_id = a["undoJournalId"].as_str().unwrap().to_string();
    db.with_conn(|conn| {
        let present: Option<String> = conn.query_row(
            "SELECT json_type(after_json, '$.icon') FROM undo_journal WHERE id = ?1",
            [&journal_id],
            |row| row.get(0),
        )?;
        anyhow::ensure!(present.is_some(), "the agent record carries icon");
        conn.execute(
            "UPDATE undo_journal SET after_json = json_remove(after_json, '$.icon') WHERE id = ?1",
            [&journal_id],
        )?;
        Ok(())
    })
    .unwrap();
    let b = manual_update(&db, &project, 2, "B", Human, None).unwrap();
    manual_update(&db, &project, 3, "B", Undo, Some(&b)).unwrap();
    assert_eq!(result_of(&db, &a), 2);
    assert_conflict(&db, || replay(&db, &project, &a, "undo"));
}

#[test]
fn manual_undo_redo_and_undo_again_keep_the_agent_row_undoable() {
    let (db, project) = setup(Some("元値"));
    let a = agent_update(&db, &project, 1, "A");
    let b = manual_update(&db, &project, 2, "画面の値", Human, None).unwrap();
    manual_update(&db, &project, 3, "画面の値", Undo, Some(&b)).unwrap();
    assert_eq!(root(&db)["summary"], "A");
    manual_update(&db, &project, 4, "画面の値", Redo, Some(&b)).unwrap();
    assert_eq!(root(&db)["summary"], "画面の値");
    manual_update(&db, &project, 5, "画面の値", Undo, Some(&b)).unwrap();
    assert_eq!(root(&db)["summary"], "A");
    assert_eq!(result_of(&db, &a), 6);
    replay(&db, &project, &a, "undo").unwrap();
    assert_eq!(root(&db)["summary"], "元値");
    assert_eq!(root(&db)["version"], 7);
}

// 記録（after）を、いまの実の行の欄と出典で完全な写しにする。実の行は変えない。
// 写しが揃っていても、版の条件（AI の surface）で付け替えないことを確かめるために使う。
fn complete_record_from_live(db: &Database, project: &str, receipt: &Value) {
    let journal_id = receipt["undoJournalId"].as_str().unwrap().to_string();
    db.with_conn(|conn| {
        let live: String = conn.query_row(
            "SELECT json_object(
                'type', type, 'name', name, 'summary', summary, 'content', content,
                'aliases', aliases, 'excludedAliases', excluded_aliases, 'readings', readings,
                'parentId', parent_id, 'icon', icon, 'contextMode', context_mode,
                'childrenBudget', children_budget, 'notes', notes)
             FROM codex_entries WHERE id = ?1 AND project_id = ?2",
            [ENTRY, project],
            |row| row.get(0),
        )?;
        let mut snap: Value = serde_json::from_str(&live)?;
        snap["tagsCache"] = Value::Null;
        snap["authorshipSpans"] =
            grimodex_core::snapshots::codex_span_items(conn, ENTRY, false, true)?;
        conn.execute(
            "UPDATE undo_journal SET after_json = ?2 WHERE id = ?1",
            [journal_id.as_str(), snap.to_string().as_str()],
        )?;
        Ok(())
    })
    .unwrap();
}

#[test]
fn an_mcp_row_with_a_matching_record_between_keeps_the_agent_undo_conflicting() {
    let (db, project) = setup(Some("元値"));
    let a = agent_update(&db, &project, 1, "A");
    let x = mcp_alias_update(&db, &project, 2);
    complete_record_from_live(&db, &project, &x);
    let m = manual_update(&db, &project, 3, "M", Human, None).unwrap();
    manual_update(&db, &project, 4, "M", Undo, Some(&m)).unwrap();
    assert_eq!(root(&db)["summary"], "A");
    assert_eq!(result_of(&db, &x), 3);
    assert_eq!(result_of(&db, &a), 2);
    assert_conflict(&db, || replay(&db, &project, &a, "undo"));
}

// 概要を変えない AI の更新（別名だけ）の記録は、概要の出典の時刻を持たない。
fn agent_alias_update(db: &Database, project: &str, version: i64) -> Value {
    let update: AgentCodexUpdatePayload = serde_json::from_value(json!({
        "projectId": project, "sessionId": "sess", "entryId": ENTRY,
        "baseVersion": version, "aliases": "[\"別名\"]",
    }))
    .unwrap();
    agent_codex_update_impl(db, update).unwrap()
}

#[test]
fn an_alias_only_agent_row_is_reattached_when_the_summary_source_has_no_time() {
    let (db, project) = setup(Some("元値"));
    agent_update(&db, &project, 1, "A");
    // 旧形式: 概要の出典の時刻を持たない実の行。
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE authorship_spans SET timestamp = NULL WHERE model = ?1",
            [LANE_SUMMARY_MODEL],
        )?;
        Ok(())
    })
    .unwrap();
    let x = agent_alias_update(&db, &project, 2);
    assert_eq!(result_of(&db, &x), 3);
    let m = manual_update(&db, &project, 3, "M", Human, None).unwrap();
    manual_update(&db, &project, 4, "M", Undo, Some(&m)).unwrap();
    assert_eq!(root(&db)["summary"], "A");
    assert_eq!(result_of(&db, &x), 5);
    replay(&db, &project, &x, "undo").unwrap();
    assert!(root(&db)["aliases"].is_null());
}

fn entry_version_now(db: &Database) -> i64 {
    db.with_conn(|conn| -> anyhow::Result<i64> {
        Ok(conn.query_row(
            "SELECT version FROM codex_entries WHERE id = ?1",
            [ENTRY],
            |row| row.get::<_, i64>(0),
        )?)
    })
    .unwrap()
}

// 再生が行の版を書いた時は、応答がその版を返す。同じ依頼の再送は保存された応答をそのまま返す。
#[test]
fn an_agent_undo_names_the_row_version_it_wrote_and_a_resend_returns_the_same_answer() {
    let (db, project) = setup(Some("元値"));
    let x = agent_update(&db, &project, 1, "A");
    assert_eq!(result_of(&db, &x), 2);
    let mut payload = undo_payload(&project, x["undoJournalId"].as_str().unwrap(), "undo");
    payload.request_id = "undo-resend-1".to_string();
    let first = agent_undo_journal_impl(&db, payload.clone()).unwrap();
    assert_eq!(first["resultVersion"].as_i64(), Some(entry_version_now(&db)));
    assert_eq!(first["resultVersion"].as_i64(), Some(3));
    let again = agent_undo_journal_impl(&db, payload).unwrap();
    assert_eq!(again, first);
}

#[test]
fn a_manual_redo_reattaches_the_agent_row_after_it_for_the_agent_redo() {
    let (db, project) = setup(Some("元値"));
    let a1 = agent_update(&db, &project, 1, "A1");
    let m1 = manual_update(&db, &project, 2, "手一", Human, None).unwrap();
    let a2 = agent_update(&db, &project, 3, "A2");
    let m2 = manual_update(&db, &project, 4, "手二", Human, None).unwrap();
    manual_update(&db, &project, 5, "手二", Undo, Some(&m2)).unwrap();
    replay(&db, &project, &a2, "undo").unwrap();
    manual_update(&db, &project, 7, "手一", Undo, Some(&m1)).unwrap();
    replay(&db, &project, &a1, "undo").unwrap();
    assert_eq!(root(&db)["summary"], "元値");
    replay(&db, &project, &a1, "redo").unwrap();
    manual_update(&db, &project, 10, "手一", Redo, Some(&m1)).unwrap();
    assert_eq!(root(&db)["summary"], "手一");
    replay(&db, &project, &a2, "redo").unwrap();
    assert_eq!(root(&db)["summary"], "A2");
    manual_update(&db, &project, 12, "手二", Redo, Some(&m2)).unwrap();
    assert_eq!(root(&db)["summary"], "手二");
}

fn tamper_before_record(db: &Database, receipt: &Value, path: &str, value: &str) {
    let journal_id = receipt["undoJournalId"].as_str().unwrap();
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE undo_journal SET before_json = json_set(before_json, ?2, ?3) WHERE id = ?1",
            [journal_id, path, value],
        )?;
        Ok(())
    })
    .unwrap();
}

fn journal_base(db: &Database, receipt: &Value) -> i64 {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT base_version FROM undo_journal WHERE id = ?1",
            [receipt["undoJournalId"].as_str().unwrap()],
            |row| row.get(0),
        )?)
    })
    .unwrap()
}

// 隣の AI の行の写し（before）が実の行と一致しない時は、手のやり直しで版を付け替えず、
// AI のやり直しは衝突のままになる。
#[test]
fn a_changed_agent_record_keeps_the_agent_redo_conflicting_after_a_manual_redo() {
    let (db, project) = setup(Some("元値"));
    let a1 = agent_update(&db, &project, 1, "A1");
    let m1 = manual_update(&db, &project, 2, "手一", Human, None).unwrap();
    let a2 = agent_update(&db, &project, 3, "A2");
    let m2 = manual_update(&db, &project, 4, "手二", Human, None).unwrap();
    manual_update(&db, &project, 5, "手二", Undo, Some(&m2)).unwrap();
    replay(&db, &project, &a2, "undo").unwrap();
    manual_update(&db, &project, 7, "手一", Undo, Some(&m1)).unwrap();
    replay(&db, &project, &a1, "undo").unwrap();
    replay(&db, &project, &a1, "redo").unwrap();
    tamper_before_record(&db, &a2, "$.summary", "別の値");
    let base = journal_base(&db, &a2);
    manual_update(&db, &project, 10, "手一", Redo, Some(&m1)).unwrap();
    assert_eq!(journal_base(&db, &a2), base);
    assert!(replay(&db, &project, &a2, "redo").is_err());
    assert_eq!(root(&db)["summary"], "手一");
}

// 取り消しを二回した後に作者が一件直すと、手のやり直しもAIのやり直しも断られ、作者の内容が残る。
#[test]
fn an_author_edit_after_two_undos_keeps_the_manual_and_agent_redo_rejected() {
    let (db, project) = setup(Some("元値"));
    agent_update(&db, &project, 1, "A1");
    let m1 = manual_update(&db, &project, 2, "手一", Human, None).unwrap();
    let a2 = agent_update(&db, &project, 3, "A2");
    let m2 = manual_update(&db, &project, 4, "手二", Human, None).unwrap();
    manual_update(&db, &project, 5, "手二", Undo, Some(&m2)).unwrap();
    replay(&db, &project, &a2, "undo").unwrap();
    manual_update(&db, &project, 7, "作者", Human, None).unwrap();
    assert_eq!(root(&db)["summary"], "作者");
    assert!(manual_update(&db, &project, 7, "手一", Redo, Some(&m1)).is_err());
    assert!(replay(&db, &project, &a2, "redo").is_err());
    assert_eq!(root(&db)["summary"], "作者");
}
