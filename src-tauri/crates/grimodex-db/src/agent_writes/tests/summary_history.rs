use super::*;
use crate::domain_writes::replace_authorship_lane;
use NarrativeChangeOrigin::{Human, Redo, Undo};

const ENTRY: &str = "summary-history";
const OLD: &str = "2001-02-03T04:05:06.123+09:00";
const NEW: &str = "2002-02-03T04:05:06Z";
const DOCUMENT: &str = r#"{ "type": "doc", "content": [
    {"type":"paragraph","content":[{"type":"text","text":"概要"}]}
] }"#;

fn setup(summary: Option<&str>) -> (Database, String) {
    let db = test_db();
    let project = insert_project(&db);
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO codex_entries (id, project_id, type, name, summary, version)
             VALUES (?1, ?2, 'character', 'A', ?3, 1)",
            rusqlite::params![ENTRY, project, summary],
        )?;
        Ok(())
    })
    .unwrap();
    (db, project)
}

fn span(timestamp: Option<&str>) -> Value {
    json!({"fromPos":0, "toPos":2, "source":"ai", "model":"__lane_summary__",
           "timestamp":timestamp, "chatMsgId":"chat", "traceId":"trace"})
}

fn replace(db: &Database, mut spans: Vec<Value>) {
    for item in &mut spans {
        item["id"] = json!(uuid::Uuid::new_v4().to_string());
    }
    replace_authorship_lane(
        db,
        serde_json::from_value(json!({
            "lane":{"kind":"codex", "codexEntryId":ENTRY}, "spans":spans
        }))
        .unwrap(),
    )
    .unwrap();
}

fn rows(db: &Database) -> Value {
    db.with_conn(|conn| {
        let raw: String = conn.query_row(
            "SELECT json_group_array(json_object('fromPos',from_pos,'toPos',to_pos,
                 'source',source,'model',model,'timestamp',timestamp,'chatMsgId',chat_msg_id,
                 'traceId',trace_id)) FROM authorship_spans WHERE codex_entry_id = ?1",
            [ENTRY],
            |row| row.get(0),
        )?;
        Ok(serde_json::from_str(&raw)?)
    })
    .unwrap()
}

fn state(db: &Database) -> Value {
    let persisted = db
        .with_conn(|conn| {
            let raw: String = conn.query_row(
                "SELECT json_array(
                (SELECT json_group_array(json_array(id, timestamp)) FROM authorship_spans),
                (SELECT json_group_array(json_array(id, base_version, result_version,
                    before_json, after_json)) FROM undo_journal),
                (SELECT count(*) FROM change_events),
                (SELECT count(*) FROM narrative_change_transactions),
                (SELECT count(*) FROM narrative_change_events))",
                [],
                |row| row.get(0),
            )?;
            Ok(raw)
        })
        .unwrap();
    json!([codex_root_and_spans(db, ENTRY), persisted])
}

fn replay(db: &Database, project: &str, receipt: &Value, direction: &str) -> anyhow::Result<Value> {
    let id = receipt["undoJournalId"].as_str().unwrap();
    agent_undo_journal_impl(db, undo_payload(project, id, direction))
}

fn patch(project: &str, version: i64, raw: &str) -> AgentCodexUpdatePayload {
    serde_json::from_value(json!({
        "projectId":project, "sessionId":"sess", "entryId":ENTRY, "baseVersion":version,
        "summary":raw, "authorshipSpans":[span(Some(NEW))], "authorshipSpanLanes":["summary"]
    }))
    .unwrap()
}

#[test]
fn agent_round_trip_restores_timestamp_nullable_raw_and_allows_next_edit() {
    for (raw, timestamp) in [
        (Some(DOCUMENT), Some(OLD)),
        (None, None),
        (Some(""), Some(OLD)),
    ] {
        let (db, project) = setup(raw);
        replace(&db, vec![span(timestamp)]);
        let receipt = agent_codex_update_impl(&db, patch(&project, 1, "新規")).unwrap();
        for direction in ["undo", "redo", "undo"] {
            replay(&db, &project, &receipt, direction).unwrap();
            let (summary, time) = if direction == "undo" {
                (raw, timestamp)
            } else {
                (Some("新規"), Some(NEW))
            };
            assert_eq!(codex_root_and_spans(&db, ENTRY)["summary"], json!(summary));
            assert_eq!(rows(&db), json!([span(time)]));
        }
        agent_codex_update_impl(&db, patch(&project, 5, "次の編集")).unwrap();
    }
}

#[test]
fn redo_refuses_unversioned_changes_but_ignores_order_and_physical_ids() {
    let old = span(Some(OLD));
    let new = span(Some(NEW));
    for (before, changed, same) in [
        (vec![], vec![old.clone()], false),
        (vec![old.clone()], vec![new.clone()], false),
        (vec![old.clone()], vec![old.clone(), old.clone()], false),
        (
            vec![old.clone(), new.clone()],
            vec![new.clone(), old.clone()],
            true,
        ),
    ] {
        let (db, project) = setup(Some("元値"));
        replace(&db, before);
        let receipt = agent_codex_update_impl(&db, patch(&project, 1, "新規")).unwrap();
        replay(&db, &project, &receipt, "undo").unwrap();
        replace(&db, changed);
        let live = state(&db);
        let result = replay(&db, &project, &receipt, "redo");
        if same {
            result.unwrap();
        } else {
            assert!(result.unwrap_err().to_string().contains("version conflict"));
            assert_eq!(state(&db), live);
        }
    }
}

#[test]
fn raw_change_with_identical_display_is_a_conflict() {
    let (db, project) = setup(Some("元値"));
    let receipt = agent_codex_update_impl(&db, patch(&project, 1, DOCUMENT)).unwrap();
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE codex_entries SET summary = '概要' WHERE id = ?1",
            [ENTRY],
        )?;
        Ok(())
    })
    .unwrap();
    let live = state(&db);
    assert!(replay(&db, &project, &receipt, "undo")
        .unwrap_err()
        .to_string()
        .contains("version conflict"));
    assert_eq!(state(&db), live);
}

#[test]
fn body_only_and_summary_only_leave_the_other_rows_intact() {
    for body_only in [true, false] {
        let (db, project) = setup(Some("元値"));
        let mut other = span(Some(OLD));
        if !body_only {
            other["model"] = json!("real-model");
        }
        replace(&db, vec![other.clone()]);
        let row_id = || {
            db.with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT id FROM authorship_spans WHERE codex_entry_id = ?1 AND model = ?2",
                    [ENTRY, other["model"].as_str().unwrap()],
                    |row| row.get::<_, String>(0),
                )?)
            })
            .unwrap()
        };
        let unchanged = row_id();
        let mut update = patch(&project, 1, "変更");
        if body_only {
            update.summary = None;
            update.content = Some(codex_span_test_doc("本文", json!([])));
            update.authorship_span_lanes = Some(vec![Some("content".to_owned())]);
        }
        let receipt = agent_codex_update_impl(&db, update).unwrap();
        replay(&db, &project, &receipt, "undo").unwrap();
        assert_eq!(rows(&db), json!([other]));
        assert_eq!(row_id(), unchanged);
    }
}

#[test]
fn old_missing_timestamp_does_not_disable_other_timestamp_checks() {
    let (db, project) = setup(Some("元値"));
    replace(&db, vec![span(Some(OLD)), span(Some(OLD))]);
    let receipt = agent_codex_update_impl(&db, patch(&project, 1, "新規")).unwrap();
    db.with_conn(|conn| {
        conn.execute("UPDATE undo_journal SET before_json = json_remove(before_json, '$.authorshipSpans[0].timestamp'),
                     after_json = json_remove(after_json, '$.authorshipSpans[0].timestamp')", [])?;
        Ok(())
    }).unwrap();
    replay(&db, &project, &receipt, "undo").unwrap();
    replace(&db, vec![span(Some(NEW)), span(None)]);
    let current = state(&db);
    replay(&db, &project, &receipt, "redo").unwrap_err();
    assert_eq!(state(&db), current);
    replace(&db, vec![span(None), span(Some(OLD))]);
    replay(&db, &project, &receipt, "redo").unwrap();
    replay(&db, &project, &receipt, "undo").unwrap();
}

#[test]
fn legacy_update_preserves_existing_rows_of_the_unchanged_lane() {
    for summary_only in [true, false] {
        let (db, project) = setup(Some("元値"));
        let mut other = span(Some(OLD));
        let mut payload = patch(&project, 1, "変更");
        if summary_only {
            other["model"] = json!("__lane_content__");
        } else {
            payload.summary = None;
            payload.content = Some(codex_span_test_doc("本文", json!([])));
            payload.authorship_span_lanes = Some(vec![Some("content".to_owned())]);
        }
        replace(&db, vec![other.clone()]);
        let receipt = agent_codex_update_impl(&db, payload).unwrap();
        db.with_conn(|conn| {
            conn.execute("UPDATE undo_journal SET before_json = json_remove(before_json, '$.authorshipSpans'),
                          after_json = json_remove(after_json, '$.authorshipSpans')", [])?;
            Ok(())
        }).unwrap();
        replay(&db, &project, &receipt, "undo").unwrap();
        assert!(rows(&db).as_array().unwrap().contains(&other));
    }
}

#[test]
fn legacy_fallback_counts_utf16_but_not_summary_documents() {
    for raw in ["𠮷概", DOCUMENT] {
        let (db, project) = setup(Some(raw));
        let receipt = agent_codex_update_impl(&db, patch(&project, 1, "新規")).unwrap();
        db.with_conn(|conn| {
            conn.execute("UPDATE undo_journal SET before_json = json_remove(before_json, '$.authorshipSpans'),
                          after_json = json_remove(after_json, '$.authorshipSpans')", [])?;
            Ok(())
        }).unwrap();
        replay(&db, &project, &receipt, "undo").unwrap();
        let restored = rows(&db);
        if raw == DOCUMENT {
            assert_eq!(restored, json!([]));
        } else {
            assert_eq!(restored[0]["toPos"], 3);
            assert_eq!(restored[0]["source"], "unknown");
        }
    }
}

#[test]
fn delete_restores_only_summary_and_rejects_later_changes() {
    for renderer in [false, true] {
        let (db, project) = setup(Some(DOCUMENT));
        let mut body = span(Some(NEW));
        body["model"] = json!("__lane_content__");
        replace(&db, vec![body, span(Some(OLD))]);
        let deleted = codex_history_renderer_delete(&db, &project, ENTRY, 1, Human, None).unwrap();
        if renderer {
            codex_history_renderer_create(&db, &project, ENTRY, Undo, Some(&deleted)).unwrap();
        } else {
            replay(&db, &project, &deleted, "undo").unwrap();
        }
        assert_eq!(rows(&db), json!([span(Some(OLD))]));
        assert_eq!(codex_root_and_spans(&db, ENTRY)["summary"], DOCUMENT);
        replace(&db, vec![span(Some(NEW))]);
        let live = state(&db);
        let result = if renderer {
            codex_history_renderer_delete(&db, &project, ENTRY, 2, Redo, Some(&deleted))
        } else {
            replay(&db, &project, &deleted, "redo")
        };
        assert!(result.unwrap_err().to_string().contains("version conflict"));
        assert_eq!(state(&db), live);
    }
}

#[test]
fn renderer_create_replays_native_summary_and_guards_added_rows() {
    let db = test_db();
    let project = insert_project(&db);
    let mut create = tracked_codex_create_payload(&project, ENTRY, "A", 2);
    create.summary = Some(DOCUMENT.to_string());
    create.authorship_spans = serde_json::from_value(json!([span(Some(OLD))])).unwrap();
    let receipt = agent_codex_create_impl(&db, create).unwrap();
    codex_history_renderer_delete(&db, &project, ENTRY, 1, Undo, Some(&receipt)).unwrap();
    codex_history_renderer_create(&db, &project, ENTRY, Redo, Some(&receipt)).unwrap();
    assert_eq!(codex_root_and_spans(&db, ENTRY)["summary"], DOCUMENT);
    assert_eq!(rows(&db), json!([span(Some(OLD))]));
    replace(&db, vec![]);
    let live = state(&db);
    codex_history_renderer_delete(&db, &project, ENTRY, 1, Undo, Some(&receipt)).unwrap_err();
    replay(&db, &project, &receipt, "undo").unwrap_err();
    assert_eq!(state(&db), live);
}

#[test]
fn renderer_update_replays_journal_not_request_and_rejects_drift() {
    for raw in [None, Some(""), Some("元値")] {
        let (db, project) = setup(raw);
        replace(&db, vec![span(Some(OLD))]);
        let receipt = agent_codex_update_impl(&db, patch(&project, 1, DOCUMENT)).unwrap();
        let apply = |origin, version| {
            let mut payload = patch(&project, version, "画面の平文");
            payload.surface = Some("manual".to_owned());
            payload.authorship_spans = None;
            payload.authorship_span_lanes = None;
            renderer_codex_update_impl(
                &db,
                payload,
                codex_history_renderer_context(&db, origin, Some(&receipt)),
            )
        };
        apply(Undo, 2).unwrap();
        assert_eq!(codex_root_and_spans(&db, ENTRY)["summary"], json!(raw));
        assert_eq!(rows(&db), json!([span(Some(OLD))]));
        apply(Redo, 3).unwrap();
        assert_eq!(codex_root_and_spans(&db, ENTRY)["summary"], DOCUMENT);
        assert_eq!(rows(&db), json!([span(Some(NEW))]));
        replace(&db, vec![span(Some(OLD))]);
        let live = state(&db);
        assert!(apply(Undo, 4)
            .unwrap_err()
            .to_string()
            .contains("version conflict"));
        assert_eq!(state(&db), live);
        agent_codex_update_impl(&db, patch(&project, 4, "編集")).unwrap();
    }
}
