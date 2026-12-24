//! 伏線の画面の取り消し（型付きの更新）が直前の AI の行を付け替える条件。
//! 版つきの記録だけを対象にし、書いた後の実の行が AI の行の after と一致する時だけ付け替える。

use super::*;
use crate::agent_writes::{
    agent_foreshadow_update_impl, agent_foreshadow_update_with_request_impl,
    agent_undo_journal_impl, renderer_agent_foreshadow_update_impl, AgentForeshadowUpdatePayload,
    AgentUndoJournalPayload, RendererCanonicalWriteContext,
};
use crate::change_events::with_renderer_authority_context;

const SEED_TITLE: &str = "Seed";

fn seed(db: &Database, project: &str) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().timestamp_millis();
    db.execute(
        "INSERT INTO foreshadows (id, project_id, title, payoff_confirmed, abandoned, secret, created_at, updated_at)
         VALUES (?, ?, ?, 0, 0, 0, ?, ?)",
        &[
            Value::String(id.clone()),
            Value::String(project.to_string()),
            Value::String(SEED_TITLE.to_string()),
            Value::Number(now.into()),
            Value::Number(now.into()),
        ],
        "run",
    )
    .expect("insert foreshadow");
    id
}

fn update_payload(project: &str, id: &str, base: i64) -> AgentForeshadowUpdatePayload {
    AgentForeshadowUpdatePayload {
        request_id: uuid::Uuid::new_v4().to_string(),
        project_id: project.to_string(),
        session_id: "sess".to_string(),
        foreshadow_id: id.to_string(),
        base_version: base,
        title: None,
        intent: None,
        notes: None,
        load_bearing: None,
        payoff_confirmed: None,
        abandoned: None,
        secret: None,
    }
}

fn agent_update(db: &Database, project: &str, id: &str, base: i64, title: &str) -> Value {
    let mut update = update_payload(project, id, base);
    update.title = Some(title.to_string());
    agent_foreshadow_update_impl(db, update).unwrap()
}

// 題名と別の欄（意図）だけを書く MCP の更新。
fn mcp_intent_update(db: &Database, project: &str, id: &str, base: i64, intent: &str) -> Value {
    let mut update = update_payload(project, id, base);
    update.intent = Some(intent.to_string());
    let request_id = update.request_id.clone();
    agent_foreshadow_update_with_request_impl(db, update, &request_id, "mcp").unwrap()
}

// 画面の書き込みを、画面と同じ文脈で通す。
// forward は取り消し・やり直しの対象の編集の応答（undoJournalId と maintenanceTransactionId を持つ）。
// request は、この書き込み自身の requestId（取り消し・やり直しは書き込みごとに新しく発行する）。
#[allow(clippy::too_many_arguments)]
fn screen_write(
    db: &Database,
    project: &str,
    id: &str,
    origin: &str,
    base: i64,
    title: &str,
    request: &str,
    forward: Option<&Value>,
) -> anyhow::Result<Value> {
    let mut body = json!({
        "requestId": request,
        "sessionId": "sess",
        "eventUid": uuid::Uuid::new_v4().to_string(),
        "origin": origin,
        "projectId": project,
        "baseVersion": base,
        "title": title,
    });
    let (route, caller, controls) = match forward {
        None => (
            "human-direct",
            "human-ui",
            [
                "runtime-policy",
                "actor-context",
                "typed-writer",
                "occ",
                "change-event",
                "change-feed",
            ],
        ),
        Some(_) => (
            "history-replay",
            "undo-redo-command",
            [
                "original-transaction",
                "journal-lineage",
                "typed-writer",
                "occ",
                "change-event",
                "change-feed",
            ],
        ),
    };
    body["authorityRoute"] = json!(route);
    body["caller"] = json!(caller);
    body["controls"] = json!(controls);
    if let Some(forward) = forward {
        body["originalTransactionId"] = forward["maintenanceTransactionId"].clone();
        body["undoJournalId"] = forward["undoJournalId"].clone();
    }
    let context: RendererCanonicalWriteContext = serde_json::from_value(body.clone())?;
    let patch: ForeshadowPatch = serde_json::from_value(body)?;
    with_renderer_authority_context(serde_json::to_value(&context)?, || {
        update_with_renderer_authority(db, id.to_string(), patch, Some(context))
    })
}

fn ai_replay(
    db: &Database,
    project: &str,
    receipt: &Value,
    direction: &str,
) -> anyhow::Result<Value> {
    agent_undo_journal_impl(
        db,
        AgentUndoJournalPayload {
            request_id: uuid::Uuid::new_v4().to_string(),
            project_id: project.to_string(),
            session_id: "sess".to_string(),
            journal_id: receipt["undoJournalId"].as_str().unwrap().to_string(),
            direction: direction.to_string(),
            authority_route: "history-replay".to_string(),
            origin: direction.to_string(),
            caller: "undo-redo-command".to_string(),
            controls: [
                "original-transaction",
                "journal-lineage",
                "typed-writer",
                "occ",
                "change-event",
                "change-feed",
            ]
            .map(String::from)
            .to_vec(),
        },
    )
}

fn state(db: &Database, id: &str) -> (String, i64) {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT title, version FROM foreshadows WHERE id = ?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?)
    })
    .unwrap()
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

fn assert_ai_undo_conflicts(db: &Database, project: &str, id: &str, receipt: &Value) {
    let before = state(db, id);
    let error = ai_replay(db, project, receipt, "undo").unwrap_err();
    assert!(error.to_string().contains("conflict"), "{error:#}");
    assert_eq!(state(db, id), before);
}

// 記録（after）から欄を外す。実の行は変えない。
fn record_field_out(db: &Database, receipt: &Value, key: &str) {
    let journal_id = receipt["undoJournalId"].as_str().unwrap().to_string();
    let path = format!("$.{key}");
    db.with_conn(|conn| {
        let present: Option<String> = conn.query_row(
            "SELECT json_type(after_json, ?2) FROM undo_journal WHERE id = ?1",
            [&journal_id, &path],
            |row| row.get(0),
        )?;
        anyhow::ensure!(present.is_some(), "the agent record carries {key}");
        conn.execute(
            "UPDATE undo_journal SET after_json = json_remove(after_json, ?2) WHERE id = ?1",
            [&journal_id, &path],
        )?;
        Ok(())
    })
    .unwrap();
}

// 記録（after）の欄の値を書き換える。実の行は変えない。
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

#[test]
fn ai_manual_undo_ai_undo_redo_then_manual_redo() {
    let db = test_db();
    let project = insert_project(&db);
    let id = seed(&db, &project);
    let a = agent_update(&db, &project, &id, 0, "A");
    let m = screen_write(&db, &project, &id, "human", 1, "M", "req-m", None).unwrap();
    screen_write(&db, &project, &id, "undo", 2, "A", "req-u1", Some(&m)).unwrap();
    assert_eq!(state(&db, &id), ("A".to_string(), 3));
    assert_eq!(result_of(&db, &a), 3);
    ai_replay(&db, &project, &a, "undo").unwrap();
    assert_eq!(state(&db, &id), (SEED_TITLE.to_string(), 4));
    ai_replay(&db, &project, &a, "redo").unwrap();
    assert_eq!(state(&db, &id), ("A".to_string(), 5));
    screen_write(&db, &project, &id, "redo", 5, "M", "req-r1", Some(&m)).unwrap();
    assert_eq!(state(&db, &id), ("M".to_string(), 6));
}

#[test]
fn manual_edits_undone_in_turn_keep_the_ai_row_undoable() {
    let db = test_db();
    let project = insert_project(&db);
    let id = seed(&db, &project);
    let a = agent_update(&db, &project, &id, 0, "A");
    let m1 = screen_write(&db, &project, &id, "human", 1, "M1", "req-m1", None).unwrap();
    let m2 = screen_write(&db, &project, &id, "human", 2, "M2", "req-m2", None).unwrap();
    screen_write(&db, &project, &id, "undo", 3, "M1", "req-u1", Some(&m2)).unwrap();
    screen_write(&db, &project, &id, "undo", 4, "A", "req-u2", Some(&m1)).unwrap();
    assert_eq!(result_of(&db, &a), 5);
    ai_replay(&db, &project, &a, "undo").unwrap();
    assert_eq!(state(&db, &id), (SEED_TITLE.to_string(), 6));
}

#[test]
fn consecutive_ai_undos_follow_the_manual_undo() {
    let db = test_db();
    let project = insert_project(&db);
    let id = seed(&db, &project);
    let a1 = agent_update(&db, &project, &id, 0, "A1");
    let a2 = agent_update(&db, &project, &id, 1, "A2");
    let m = screen_write(&db, &project, &id, "human", 2, "M", "req-m", None).unwrap();
    screen_write(&db, &project, &id, "undo", 3, "A2", "req-u1", Some(&m)).unwrap();
    assert_eq!(result_of(&db, &a2), 4);
    ai_replay(&db, &project, &a2, "undo").unwrap();
    assert_eq!(state(&db, &id), ("A1".to_string(), 5));
    ai_replay(&db, &project, &a1, "undo").unwrap();
    assert_eq!(state(&db, &id), (SEED_TITLE.to_string(), 6));
}

#[test]
fn an_mcp_row_between_keeps_the_ai_undo_conflicting() {
    let db = test_db();
    let project = insert_project(&db);
    let id = seed(&db, &project);
    let a = agent_update(&db, &project, &id, 0, "A");
    let x = mcp_intent_update(&db, &project, &id, 1, "X");
    let m = screen_write(&db, &project, &id, "human", 2, "M", "req-m", None).unwrap();
    screen_write(&db, &project, &id, "undo", 3, "A", "req-u1", Some(&m)).unwrap();
    assert_eq!(state(&db, &id), ("A".to_string(), 4));
    assert_eq!(result_of(&db, &x), 2);
    assert_eq!(result_of(&db, &a), 1);
    assert_ai_undo_conflicts(&db, &project, &id, &a);
}

#[test]
fn an_undone_ai_row_on_the_same_version_keeps_the_ai_undo_conflicting() {
    let db = test_db();
    let project = insert_project(&db);
    let id = seed(&db, &project);
    let a1 = agent_update(&db, &project, &id, 0, "A1");
    let a2 = agent_update(&db, &project, &id, 1, "A2");
    ai_replay(&db, &project, &a2, "undo").unwrap();
    assert_eq!(state(&db, &id), ("A1".to_string(), 3));
    let m = screen_write(&db, &project, &id, "human", 3, "M", "req-m", None).unwrap();
    screen_write(&db, &project, &id, "undo", 4, "A1", "req-u1", Some(&m)).unwrap();
    assert_eq!(result_of(&db, &a1), 3);
    assert_ai_undo_conflicts(&db, &project, &id, &a1);
}

#[test]
fn an_undo_of_a_row_that_is_not_the_latest_keeps_the_ai_undo_conflicting() {
    let db = test_db();
    let project = insert_project(&db);
    let id = seed(&db, &project);
    let a = agent_update(&db, &project, &id, 0, "A");
    let m1 = screen_write(&db, &project, &id, "human", 1, "M1", "req-m1", None).unwrap();
    screen_write(&db, &project, &id, "human", 2, "M2", "req-m2", None).unwrap();
    screen_write(&db, &project, &id, "undo", 3, "A", "req-u1", Some(&m1)).unwrap();
    assert_eq!(result_of(&db, &a), 1);
    assert_ai_undo_conflicts(&db, &project, &id, &a);
}

#[test]
fn a_record_without_a_version_is_not_reattached() {
    let db = test_db();
    let project = insert_project(&db);
    let id = seed(&db, &project);
    let a = agent_update(&db, &project, &id, 0, "A");
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE undo_journal SET after_json = json_remove(after_json, '$.version') WHERE id = ?1",
            [a["undoJournalId"].as_str().unwrap()],
        )?;
        Ok(())
    })
    .unwrap();
    let m = screen_write(&db, &project, &id, "human", 1, "M", "req-m", None).unwrap();
    screen_write(&db, &project, &id, "undo", 2, "A", "req-u1", Some(&m)).unwrap();
    assert_eq!(state(&db, &id), ("A".to_string(), 3));
    assert_eq!(result_of(&db, &a), 1);
    assert_ai_undo_conflicts(&db, &project, &id, &a);
}

#[test]
fn a_replayed_record_without_a_version_is_not_reattached() {
    let db = test_db();
    let project = insert_project(&db);
    let id = seed(&db, &project);
    let a = agent_update(&db, &project, &id, 0, "A");
    let m = screen_write(&db, &project, &id, "human", 1, "M", "req-m", None).unwrap();
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE undo_journal SET before_json = json_remove(before_json, '$.version') WHERE id = ?1",
            ["req-m"],
        )?;
        Ok(())
    })
    .unwrap();
    screen_write(&db, &project, &id, "undo", 2, "A", "req-u1", Some(&m)).unwrap();
    assert_eq!(state(&db, &id), ("A".to_string(), 3));
    assert_eq!(result_of(&db, &a), 1);
    assert_ai_undo_conflicts(&db, &project, &id, &a);
}

#[test]
fn a_field_missing_from_the_ai_record_keeps_the_ai_undo_conflicting() {
    let db = test_db();
    let project = insert_project(&db);
    let id = seed(&db, &project);
    let a = agent_update(&db, &project, &id, 0, "A");
    record_field_out(&db, &a, "payoffConfirmed");
    let m = screen_write(&db, &project, &id, "human", 1, "M", "req-m", None).unwrap();
    screen_write(&db, &project, &id, "undo", 2, "A", "req-u1", Some(&m)).unwrap();
    assert_eq!(result_of(&db, &a), 1);
    assert_ai_undo_conflicts(&db, &project, &id, &a);
}

#[test]
fn a_recorded_field_difference_keeps_the_ai_undo_conflicting() {
    let db = test_db();
    let project = insert_project(&db);
    let id = seed(&db, &project);
    let a = agent_update(&db, &project, &id, 0, "A");
    tamper_record(&db, &a, "$.notes", "改ざん");
    let m = screen_write(&db, &project, &id, "human", 1, "M", "req-m", None).unwrap();
    screen_write(&db, &project, &id, "undo", 2, "A", "req-u1", Some(&m)).unwrap();
    assert_eq!(result_of(&db, &a), 1);
    assert_ai_undo_conflicts(&db, &project, &id, &a);
}

#[test]
fn manual_undo_redo_and_undo_again_keep_the_ai_row_undoable() {
    let db = test_db();
    let project = insert_project(&db);
    let id = seed(&db, &project);
    let a = agent_update(&db, &project, &id, 0, "A");
    let m = screen_write(&db, &project, &id, "human", 1, "M", "req-m", None).unwrap();
    screen_write(&db, &project, &id, "undo", 2, "A", "req-u1", Some(&m)).unwrap();
    assert_eq!(state(&db, &id), ("A".to_string(), 3));
    screen_write(&db, &project, &id, "redo", 3, "M", "req-r1", Some(&m)).unwrap();
    assert_eq!(state(&db, &id), ("M".to_string(), 4));
    screen_write(&db, &project, &id, "undo", 4, "A", "req-u2", Some(&m)).unwrap();
    assert_eq!(state(&db, &id), ("A".to_string(), 5));
    ai_replay(&db, &project, &a, "undo").unwrap();
    assert_eq!(state(&db, &id), (SEED_TITLE.to_string(), 6));
}

// 取り消しの後に行の版だけが外から一つ進んでも、手のやり直しは記録の版を付け替えず、
// AI の取り消しは版の衝突のままになる。
#[test]
fn a_manual_redo_after_a_version_only_move_keeps_the_record_versions_and_the_ai_undo_conflicting() {
    let db = test_db();
    let project = insert_project(&db);
    let id = seed(&db, &project);
    let a = agent_update(&db, &project, &id, 0, "A");
    let m = screen_write(&db, &project, &id, "human", 1, "M", "req-m", None).unwrap();
    screen_write(&db, &project, &id, "undo", 2, "A", "req-u1", Some(&m)).unwrap();
    assert_eq!(result_of(&db, &a), 3);
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE foreshadows SET version = version + 1 WHERE id = ?1",
            [&id],
        )?;
        Ok(())
    })
    .unwrap();
    assert_eq!(state(&db, &id), ("A".to_string(), 4));
    screen_write(&db, &project, &id, "redo", 4, "M", "req-r1", Some(&m)).unwrap();
    assert_eq!(state(&db, &id), ("M".to_string(), 5));
    assert_eq!(result_of(&db, &m), 2);
    screen_write(&db, &project, &id, "undo", 5, "A", "req-u2", Some(&m)).unwrap();
    assert_ai_undo_conflicts(&db, &project, &id, &a);
}

// 手の編集の後の AI の伏線の書込み（対話経路）は、手で変えた欄が作者の物になるので拒まれる。
// そのため手の行の後ろに AI の行が並ぶ順は作れず、やり直し側で AI の行を付け替える必要はない。
#[test]
fn an_ai_write_after_a_manual_edit_is_denied_by_field_authority() {
    let db = test_db();
    let project = insert_project(&db);
    let id = seed(&db, &project);
    screen_write(&db, &project, &id, "human", 0, "M", "req-m", None).unwrap();
    assert_eq!(state(&db, &id), ("M".to_string(), 1));
    let request = "req-ai-after-manual";
    let mut update = update_payload(&project, &id, 1);
    update.request_id = request.to_string();
    update.title = Some("A".to_string());
    let error = renderer_agent_foreshadow_update_impl(
        &db,
        update,
        crate::agent_writes::tests::renderer_agent_context(request, "req-ai-after-manual:event"),
    )
    .expect_err("a manual edit makes the foreshadow fields author-owned");
    assert!(
        error.to_string().contains("NEX_FIELD_AUTHORITY_DENIED"),
        "{error:#}"
    );
    assert_eq!(state(&db, &id), ("M".to_string(), 1));
}

#[test]
fn a_replayed_record_without_a_version_after_is_not_reattached() {
    let db = test_db();
    let project = insert_project(&db);
    let id = seed(&db, &project);
    let a = agent_update(&db, &project, &id, 0, "A");
    let m = screen_write(&db, &project, &id, "human", 1, "M", "req-m", None).unwrap();
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE undo_journal SET after_json = json_remove(after_json, '$.version') WHERE id = ?1",
            ["req-m"],
        )?;
        Ok(())
    })
    .unwrap();
    screen_write(&db, &project, &id, "undo", 2, "A", "req-u1", Some(&m)).unwrap();
    assert_eq!(state(&db, &id), ("A".to_string(), 3));
    assert_eq!(result_of(&db, &a), 1);
    assert_ai_undo_conflicts(&db, &project, &id, &a);
}
