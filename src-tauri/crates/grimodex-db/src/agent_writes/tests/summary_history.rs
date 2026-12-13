mod chains;
mod times;

use super::*;
use crate::domain_writes::replace_authorship_lane;
use grimodex_core::undo_journal::load_undo_journal;
use NarrativeChangeOrigin::{Human, Undo};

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
    let root = (table_count(db, "codex_entries") > 0).then(|| codex_root_and_spans(db, ENTRY));
    json!([root, persisted])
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

fn delete(db: &Database, project: &str, version: i64, renderer: bool) -> Value {
    if renderer {
        codex_history_renderer_delete(db, project, ENTRY, version, Human, None).unwrap()
    } else {
        agent_codex_delete_impl(
            db,
            AgentCodexDeletePayload {
                project_id: project.to_string(),
                session_id: "sess".into(),
                surface: None,
                entry_id: ENTRY.into(),
                base_version: version,
            },
        )
        .unwrap()
    }
}

fn undo_delete(db: &Database, project: &str, deleted: &Value, renderer: bool) {
    if renderer {
        codex_history_renderer_create(db, project, ENTRY, Undo, Some(deleted)).unwrap();
    } else {
        replay(db, project, deleted, "undo").unwrap();
    }
}

#[test]
fn renderer_delete_undo_reconnects_the_previous_agent_update() {
    assert_delete_chain(true);
}

#[test]
fn agent_delete_undo_reconnects_the_previous_agent_update() {
    assert_delete_chain(false);
}

fn assert_delete_chain(renderer: bool) {
    let (db, project) = setup(Some("元値"));
    replace(&db, vec![span(Some(OLD))]);
    let edit = agent_codex_update_impl(&db, patch(&project, 1, DOCUMENT)).unwrap();
    let deleted = delete(&db, &project, 2, renderer);
    undo_delete(&db, &project, &deleted, renderer);
    for (direction, version, base, result, raw, time) in [
        (None, 3, 1, 3, DOCUMENT, NEW),
        (Some("undo"), 4, 4, 3, "元値", OLD),
        (Some("redo"), 5, 4, 5, DOCUMENT, NEW),
    ] {
        if let Some(direction) = direction {
            replay(&db, &project, &edit, direction).unwrap();
        }
        let root = codex_root_and_spans(&db, ENTRY);
        assert_eq!(root["summary"], raw);
        assert_eq!(root["version"], version);
        assert_eq!(
            codex_journal_tokens(&db, ENTRY),
            vec![
                ("update".into(), base, result),
                ("delete".into(), result, result)
            ]
        );
        assert_eq!(rows(&db), json!([span(Some(time))]));
    }
}

fn marked_body(text: &str) -> String {
    codex_span_test_doc(text, json!([{"type":"authorship","attrs":{"source":"ai"}}]))
}

fn body_span() -> Value {
    let mut row = span(Some(OLD));
    row["model"] = json!("__lane_content__");
    row
}

fn setup_with_body() -> (Database, String) {
    let (db, project) = setup(Some("元値"));
    db.with_conn(|conn| {
        conn.execute("UPDATE codex_entries SET content = ?1", [marked_body("本文")])?;
        Ok(())
    })
    .unwrap();
    replace(&db, vec![body_span()]);
    (db, project)
}

#[test]
fn body_only_bridge_neither_records_nor_rewrites_the_legacy_summary_time() {
    let (db, project) = setup_with_body();
    let a = agent_codex_update_impl(&db, patch(&project, 1, "旧式")).unwrap();
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE undo_journal SET after_json = json_remove(after_json,
                 '$.authorshipSpans[0].timestamp', '$.authorshipSpans[1].timestamp')",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    let mut body = patch(&project, 2, "");
    body.summary = None;
    body.content = Some(marked_body("変更"));
    body.authorship_spans = Some(serde_json::from_value(json!([body_span()])).unwrap());
    body.authorship_span_lanes = Some(vec![Some("content".into())]);
    let b = agent_codex_update_impl(&db, body).unwrap();
    let mut summary = patch(&project, 3, "新式");
    summary.authorship_spans.as_mut().unwrap()[0].timestamp = Some(OLD.into());
    let c = agent_codex_update_impl(&db, summary).unwrap();
    for edit in [&c, &b, &a] {
        replay(&db, &project, edit, "undo").unwrap();
    }

    let journal = |edit: &Value| {
        db.with_conn(|conn| {
            load_undo_journal(conn, &project, edit["undoJournalId"].as_str().unwrap())
        })
        .unwrap()
    };
    let (first, middle, last) = (journal(&a), journal(&b), journal(&c));
    assert_eq!(first.result_version, middle.base_version);
    assert_eq!(middle.result_version, last.base_version);
    assert_ne!(first.result_version, last.base_version);
    for raw in [first.after_json, middle.before_json, middle.after_json] {
        let snap: Value = serde_json::from_str(&raw.unwrap()).unwrap();
        let spans = snap["authorshipSpans"].as_array().unwrap();
        assert!(spans.iter().any(|s| s["model"] == "__lane_summary__"));
        assert!(spans.iter().all(|s| s.get("timestamp").is_none()));
    }
    let before_c: Value = serde_json::from_str(&last.before_json.unwrap()).unwrap();
    assert_eq!(before_c["content"], marked_body("変更"));
    assert!(before_c["authorshipSpans"].as_array().unwrap().iter().any(|s| {
        s["model"] == "__lane_summary__" && s["timestamp"] == NEW
    }));

    replay(&db, &project, &a, "redo").unwrap();
    let summary_row = || {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT id, timestamp FROM authorship_spans
                 WHERE codex_entry_id = ?1 AND model = '__lane_summary__'",
                [ENTRY],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )?)
        })
        .unwrap()
    };
    let restored = summary_row();
    assert_eq!(codex_root_and_spans(&db, ENTRY)["content"], marked_body("本文"));
    replay(&db, &project, &b, "redo").unwrap();
    assert_eq!(summary_row(), restored);
    let root = codex_root_and_spans(&db, ENTRY);
    assert_eq!(root["content"], before_c["content"]);
    assert_eq!(root["summary"], before_c["summary"]);
    assert_eq!(root["authorshipSpans"].as_array().unwrap().len(), 2);
    assert_eq!(root["version"], journal(&c).base_version);
}

#[test]
fn non_consuming_updates_do_not_persist_times_or_rewrite_summary_rows() {
    for field in ["name", "content", "summary"] {
        let (db, project) = setup(Some("元値"));
        replace(&db, vec![span(Some(OLD))]);
        let mut payload = patch(&project, 1, "新規");
        if field == "content" {
            payload.summary = None;
            payload.content = Some(codex_span_test_doc("本文", json!([])));
            payload.authorship_span_lanes = Some(vec![Some("content".into())]);
        } else {
            payload.authorship_spans = None;
            payload.authorship_span_lanes = None;
            if field == "name" {
                payload.name = payload.summary.take();
            }
        }
        let receipt = agent_codex_update_impl(&db, payload).unwrap();
        let journal = db
            .with_conn(|conn| {
                load_undo_journal(conn, &project, receipt["undoJournalId"].as_str().unwrap())
            })
            .unwrap();
        for raw in [journal.before_json, journal.after_json] {
            let snap: Value = serde_json::from_str(&raw.unwrap()).unwrap();
            let spans = snap["authorshipSpans"].as_array().unwrap();
            assert!(spans.iter().any(|item| item["model"] == "__lane_summary__"));
            assert!(
                spans.iter().all(|item| item.get("timestamp").is_none()),
                "{field}"
            );
        }
        replay(&db, &project, &receipt, "undo").unwrap();
        assert_eq!(rows(&db), json!([span(Some(OLD))]));
    }
}

#[test]
fn appending_a_summary_row_without_a_text_patch_still_records_its_time() {
    let (db, project) = setup(Some("元値"));
    let mut update = patch(&project, 1, "");
    update.summary = None;
    update.authorship_span_lanes = None;
    let receipt = agent_codex_update_impl(&db, update).unwrap();
    replay(&db, &project, &receipt, "undo").unwrap();
    assert_eq!(rows(&db), json!([]));
    replay(&db, &project, &receipt, "redo").unwrap();
    assert_eq!(rows(&db), json!([span(Some(NEW))]));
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

fn set_mode(db: &Database, mode: &str) {
    db.with_conn(|conn| {
        conn.execute("UPDATE codex_entries SET context_mode = ?1", [mode])?;
        Ok(())
    })
    .unwrap();
}

fn forget_mode(db: &Database) {
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE undo_journal SET before_json = json_remove(before_json, '$.contextMode', '$.entry.contextMode'),
                                     after_json = json_remove(after_json, '$.contextMode')",
            [],
        )?;
        Ok(())
    })
    .unwrap();
}

#[test]
fn agent_legacy_update_keeps_live_visibility() {
    for mode in ["hidden", "always", "mentioned"] {
        let (db, project) = setup(Some(DOCUMENT));
        set_mode(&db, mode);
        let edit = agent_codex_update_impl(&db, patch(&project, 1, "変更")).unwrap();
        forget_mode(&db);
        for (direction, raw) in [("undo", DOCUMENT), ("redo", "変更")] {
            replay(&db, &project, &edit, direction).unwrap();
            let root = codex_root_and_spans(&db, ENTRY);
            assert_eq!(root["summary"], raw);
            assert_eq!(root["contextMode"], mode);
        }
    }
}

#[test]
fn agent_legacy_create_redo_is_hidden() {
    let db = test_db();
    let project = insert_project(&db);
    let created = tracked_codex_create(&db, &project, ENTRY, "A", 0);
    replay(&db, &project, &created, "undo").unwrap();
    forget_mode(&db);
    replay(&db, &project, &created, "redo").unwrap();
    let root = codex_root_and_spans(&db, ENTRY);
    assert_eq!(root["summary"], "A summary");
    assert_eq!(root["contextMode"], "hidden");
}

#[test]
fn agent_legacy_delete_undo_is_hidden() {
    assert_legacy_delete_undo_is_hidden(false);
}

#[test]
fn renderer_legacy_cascade_delete_undo_is_hidden() {
    assert_legacy_delete_undo_is_hidden(true);
}

fn assert_legacy_delete_undo_is_hidden(renderer: bool) {
    let (db, project) = setup(Some(DOCUMENT));
    set_mode(&db, "hidden");
    let deleted = delete(&db, &project, 1, renderer);
    forget_mode(&db);
    undo_delete(&db, &project, &deleted, renderer);
    let root = codex_root_and_spans(&db, ENTRY);
    assert_eq!(root["summary"], DOCUMENT);
    assert_eq!(root["contextMode"], "hidden");
}

fn body_edit(db: &Database, project: &str) -> Value {
    let mut update = patch(project, 1, "");
    update.summary = None;
    update.content = Some(codex_span_test_doc("本文", json!([])));
    update.authorship_span_lanes = Some(vec![Some("content".into())]);
    agent_codex_update_impl(db, update).unwrap()
}

#[test]
fn legacy_body_only_replay_keeps_zero_summary_rows() {
    let (db, project) = setup(Some("元値"));
    let edit = body_edit(&db, &project);
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE undo_journal SET before_json = json_remove(before_json, '$.authorshipSpans'),
                      after_json = json_remove(after_json, '$.authorshipSpans')",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    for direction in ["undo", "redo"] {
        replay(&db, &project, &edit, direction).unwrap();
        assert!(rows(&db)
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["model"] != "__lane_summary__"));
    }
}

#[test]
fn unscoped_source_with_phase_keeps_unversioned_summary_row() {
    assert_unscoped_source_keeps_summary(|db, project, edit| {
        replay(db, project, edit, "undo").unwrap();
    });
}

fn assert_unscoped_source_keeps_summary(undo: impl FnOnce(&Database, &str, &Value)) {
    let (db, project) = setup(Some("元値"));
    let edit = body_edit(&db, &project);
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO codex_entry_phases (id, entry_id, label) VALUES ('phase', ?1, 'Later')",
            [ENTRY],
        )?;
        assert_eq!(conn.execute(
            "UPDATE undo_journal SET after_json = json_remove(after_json, '$.authorshipSpans[0].scope')
             WHERE json_extract(before_json, '$.authorshipSpans') = '[]'
               AND json_extract(after_json, '$.authorshipSpans[0].model') = '__lane_content__'",
            [],
        )?, 1);
        conn.execute(
            "INSERT INTO authorship_spans (id, codex_entry_id, from_pos, to_pos, source, model, timestamp)
             VALUES ('added', ?1, 0, 2, 'human', '__lane_summary__', ?2)",
            [ENTRY, OLD],
        )?;
        Ok(())
    })
    .unwrap();
    undo(&db, &project, &edit);
    db.with_conn(|conn| {
        let remaining: (String, String) = conn.query_row(
            "SELECT id, timestamp FROM authorship_spans
             WHERE codex_entry_id = ?1 AND model = '__lane_summary__'",
            [ENTRY],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(remaining, ("added".into(), OLD.into()));
        Ok(())
    })
    .unwrap();
}
