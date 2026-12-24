mod adjacent;
mod chains;
mod mixed;
mod times;
mod writers;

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

// 版と lineage は実際の取引で作り、旧形式の生値と行を実データと journal に直接置く。
fn legacy_after(db: &Database, receipt: &Value, raw: &str, spans: Vec<Value>) {
    replace(db, spans);
    db.with_conn(|conn| {
        let items = grimodex_core::snapshots::codex_span_items(conn, ENTRY, false, true)?;
        assert_eq!(
            conn.execute(
                "UPDATE codex_entries SET summary=?1 WHERE id=?2",
                [raw, ENTRY]
            )?,
            1
        );
        assert_eq!(
            conn.execute(
                "UPDATE undo_journal SET after_json=json_set(after_json,
              '$.summary', ?1, '$.authorshipSpans', json(?2)) WHERE id=?3",
                [
                    raw,
                    &items.to_string(),
                    receipt["undoJournalId"].as_str().unwrap()
                ],
            )?,
            1
        );
        Ok(())
    })
    .unwrap();
}

fn legacy_update(db: &Database, mut update: AgentCodexUpdatePayload) -> Value {
    let raw = update.summary.take().unwrap();
    update.summary = Some(grimodex_core::summary_document::summary_plain(&raw));
    let mut spans = rows(db).as_array().unwrap().clone();
    spans.retain(|item| item["model"] != LANE_SUMMARY_MODEL);
    spans.extend(
        update
            .authorship_spans
            .iter()
            .flatten()
            .map(|item| json!(item)),
    );
    let receipt = agent_codex_update_impl(db, update).unwrap();
    legacy_after(db, &receipt, &raw, spans);
    receipt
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
    let edit = legacy_update(&db, patch(&project, 1, DOCUMENT));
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
    let a = legacy_update(&db, patch(&project, 1, "旧式"));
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
    let c = legacy_update(&db, summary);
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
            } else {
                payload.summary = Some("元値".into());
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
    assert_eq!(rows(&db), json!([]));
    legacy_after(&db, &receipt, "元値", vec![span(Some(NEW))]);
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
        let receipt = legacy_update(&db, patch(&project, 1, "新規"));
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
    let receipt = legacy_update(&db, patch(&project, 1, DOCUMENT));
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
    let receipt = legacy_update(&db, patch(&project, 1, "新規"));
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
        let edit = legacy_update(&db, patch(&project, 1, "変更"));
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
    legacy_after(
        &db,
        &created,
        "A summary",
        rows(&db).as_array().unwrap().clone(),
    );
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

#[test]
fn renderer_unscoped_source_with_phase_keeps_unversioned_summary_row() {
    assert_unscoped_source_keeps_summary(|db, project, edit| {
        let mut update = patch(project, 2, "");
        update.surface = Some("manual".into());
        update.summary = None;
        update.content = Some("{}".into());
        update.authorship_spans = None;
        update.authorship_span_lanes = None;
        renderer_codex_update_impl(
            db,
            update,
            codex_history_renderer_context(db, Undo, Some(edit)),
        )
        .unwrap();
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

fn ui_update(
    db: &Database,
    project: &str,
    version: i64,
    origin: NarrativeChangeOrigin,
    receipt: Option<&Value>,
    mode: Option<&str>,
) -> anyhow::Result<Value> {
    let mut payload = patch(project, version, "画面の値");
    payload.surface = Some("manual".into());
    payload.context_mode = mode.map(str::to_owned);
    payload.authorship_spans = None;
    payload.authorship_span_lanes = None;
    let previous = rows(db);
    let result = renderer_codex_update_impl(
        db,
        payload,
        codex_history_renderer_context(db, origin, receipt),
    )?;
    if origin == Human {
        legacy_after(
            db,
            &result,
            "画面の値",
            previous.as_array().unwrap().clone(),
        );
    }
    Ok(result)
}

fn assert_conflict(db: &Database, apply: impl FnOnce() -> anyhow::Result<Value>) {
    let before = state(db);
    let error = apply().unwrap_err();
    assert!(error.to_string().contains("version conflict"), "{error:#}");
    assert_eq!(state(db), before);
}

#[test]
fn renderer_update_checks_resulting_visibility_even_with_an_incomplete_patch() {
    let (db, project) = setup(Some("元値"));
    set_mode(&db, "hidden");
    let edit = ui_update(&db, &project, 1, Human, None, Some("mentioned")).unwrap();
    let undo = |mode| ui_update(&db, &project, 2, Undo, Some(&edit), mode);
    assert_conflict(&db, || undo(None));
    assert_conflict(&db, || undo(Some("always")));
    undo(Some("hidden")).unwrap();
    assert_eq!(codex_root_and_spans(&db, ENTRY)["summary"], "元値");
    assert_conflict(&db, || {
        ui_update(&db, &project, 3, Redo, Some(&edit), Some("always"))
    });
    // hidden のままなら mentioned の記録を戻してよい。
    ui_update(&db, &project, 3, Redo, Some(&edit), None).unwrap();
    assert_eq!(codex_root_and_spans(&db, ENTRY)["contextMode"], "hidden");
    forget_mode(&db);
    ui_update(&db, &project, 4, Undo, Some(&edit), Some("always")).unwrap();
    let restored = codex_root_and_spans(&db, ENTRY);
    assert_eq!(restored["summary"], "元値");
    assert_eq!(restored["contextMode"], "hidden");
}

#[test]
fn renderer_create_checks_resulting_visibility_and_hides_legacy_redo() {
    let db = test_db();
    let project = insert_project(&db);
    let create = |origin, receipt, mode: Option<&str>| {
        let mut context = codex_history_renderer_context(&db, origin, receipt);
        context.context_mode = mode.map(str::to_owned);
        let mut payload = tracked_codex_create_payload(&project, ENTRY, "A", 0);
        payload.surface = Some("manual".into());
        payload.request_id = Some(context.request_id.clone());
        payload.authorship_spans.clear();
        renderer_codex_create_impl(&db, payload, context)
    };
    let created = create(Human, None, Some("hidden")).unwrap();
    let undo = || codex_history_renderer_delete(&db, &project, ENTRY, 1, Undo, Some(&created));
    undo().unwrap();
    assert_conflict(&db, || create(Redo, Some(&created), None));
    assert_conflict(&db, || create(Redo, Some(&created), Some("mentioned")));
    create(Redo, Some(&created), Some("hidden")).unwrap();
    assert_eq!(codex_root_and_spans(&db, ENTRY)["contextMode"], "hidden");
    undo().unwrap();
    forget_mode(&db);
    create(Redo, Some(&created), Some("mentioned")).unwrap();
    assert_eq!(codex_root_and_spans(&db, ENTRY)["contextMode"], "hidden");
}

#[test]
fn incomplete_renderer_undo_keeps_the_next_renderer_undo_available() {
    for notes in [true, false] {
        mixed::incomplete_undo(notes, true);
    }
}

#[test]
fn renderer_undo_reattaches_the_adjacent_agent_row() {
    let (db, project) = setup(Some("元値"));
    let a = legacy_update(&db, patch(&project, 1, "A"));
    let b = ui_update(&db, &project, 2, Human, None, None).unwrap();
    ui_update(&db, &project, 3, Undo, Some(&b), None).unwrap();
    assert_eq!(codex_root_and_spans(&db, ENTRY)["summary"], "A");
    // 画面の取り消しは直前の AI の行を版 4 へ付け替えるので、A の取り消しは通る。
    replay(&db, &project, &a, "undo").unwrap();
    assert_eq!(codex_root_and_spans(&db, ENTRY)["summary"], "元値");
    // 画面が覚えた版 4 の B の Redo は、A の取り消しの後の版と合わないので競合する。
    assert_conflict(&db, || ui_update(&db, &project, 4, Redo, Some(&b), None));
    // A の Redo は、A の取り消しの後の版から通る。
    replay(&db, &project, &a, "redo").unwrap();
    assert_eq!(codex_root_and_spans(&db, ENTRY)["summary"], "A");
    assert_eq!(rows(&db), json!([span(Some(NEW))]));
}

#[test]
fn two_updates_chain_within_each_route() {
    for renderer in [true, false] {
        let (db, project) = setup(Some("元値"));
        let edit = |version, origin, receipt| {
            let mut update = patch(&project, version, if version == 1 { "A" } else { "B" });
            if renderer {
                update.surface = Some("manual".into());
                update.authorship_spans = None;
                update.authorship_span_lanes = None;
                renderer_codex_update_impl(
                    &db,
                    update,
                    codex_history_renderer_context(&db, origin, receipt),
                )
            } else if let Some(receipt) = receipt {
                replay(
                    &db,
                    &project,
                    receipt,
                    if origin == Undo { "undo" } else { "redo" },
                )
            } else {
                agent_codex_update_impl(&db, update)
            }
        };
        let a = edit(1, Human, None).unwrap();
        legacy_after(&db, &a, "A", rows(&db).as_array().unwrap().clone());
        let b = edit(2, Human, None).unwrap();
        legacy_after(&db, &b, "B", rows(&db).as_array().unwrap().clone());
        edit(3, Undo, Some(&b)).unwrap();
        assert_eq!(codex_root_and_spans(&db, ENTRY)["summary"], "A");
        edit(4, Undo, Some(&a)).unwrap();
        assert_eq!(codex_root_and_spans(&db, ENTRY)["summary"], "元値");
        edit(5, Redo, Some(&a)).unwrap();
        assert_eq!(codex_root_and_spans(&db, ENTRY)["summary"], "A");
        edit(6, Redo, Some(&b)).unwrap();
        assert_eq!(codex_root_and_spans(&db, ENTRY)["summary"], "B");
        assert_eq!(codex_root_and_spans(&db, ENTRY)["version"], 7);
    }
}

#[test]
fn renderer_update_round_trips_missing_and_explicit_null_as_distinct_states() {
    for missing in [true, false] {
        let (db, project) = setup(None);
        let edit = ui_update(&db, &project, 1, Human, None, None).unwrap();
        if missing {
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE undo_journal SET before_json = json_remove(before_json, '$.summary')",
                    [],
                )?;
                Ok(())
            })
            .unwrap();
        }
        ui_update(&db, &project, 2, Undo, Some(&edit), None).unwrap();
        assert_eq!(
            codex_root_and_spans(&db, ENTRY)["summary"],
            json!(missing.then_some(""))
        );
        ui_update(&db, &project, 3, Redo, Some(&edit), None).unwrap();
        assert_eq!(codex_root_and_spans(&db, ENTRY)["summary"], "画面の値");
    }
}

#[test]
fn renderer_legacy_delete_restores_the_journal_version_and_raw_summary() {
    for missing in [true, false] {
        let (db, project) = setup(None);
        db.with_conn(|conn| {
            conn.execute("UPDATE codex_entries SET version = 8", [])?;
            Ok(())
        })
        .unwrap();
        let deleted = codex_history_renderer_delete(&db, &project, ENTRY, 8, Human, None).unwrap();
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE undo_journal SET before_json = json_extract(before_json, '$.entry')",
                [],
            )?;
            if missing {
                conn.execute(
                    "UPDATE undo_journal SET before_json = json_remove(before_json, '$.summary')",
                    [],
                )?;
            }
            Ok(())
        })
        .unwrap();
        forget_mode(&db);
        let restored =
            codex_history_renderer_create(&db, &project, ENTRY, Undo, Some(&deleted)).unwrap();
        let root = codex_root_and_spans(&db, ENTRY);
        assert_eq!(root["contextMode"], "hidden");
        assert_eq!(root["version"], 9);
        assert_eq!(restored["version"], 9);
        assert_eq!(root["summary"], json!(missing.then_some("")));
        assert_eq!(
            codex_journal_tokens(&db, ENTRY),
            vec![("delete".into(), 9, 9)]
        );
        codex_history_renderer_delete(&db, &project, ENTRY, 9, Redo, Some(&deleted)).unwrap();
    }
}

#[test]
fn renderer_redoes_creation_at_the_relinked_result_version() {
    let db = test_db();
    let project = insert_project(&db);
    let created = codex_history_renderer_create(&db, &project, ENTRY, Human, None).unwrap();
    let edit = ui_update(&db, &project, 1, Human, None, None).unwrap();
    ui_update(&db, &project, 2, Undo, Some(&edit), None).unwrap();
    let undo = || codex_history_renderer_delete(&db, &project, ENTRY, 3, Undo, Some(&created));
    undo().unwrap();
    let redone = codex_history_renderer_create(&db, &project, ENTRY, Redo, Some(&created)).unwrap();
    assert_eq!(redone["version"], 3);
    assert_eq!(codex_root_and_spans(&db, ENTRY)["version"], 3);
    assert_eq!(codex_journal_tokens(&db, ENTRY)[0], ("create".into(), 0, 3));
    undo().unwrap();
}

#[test]
fn renderer_legacy_fallback_only_replaces_the_changed_summary_lane() {
    for raw in ["𠮷概", DOCUMENT] {
        let (db, project) = setup(Some(raw));
        let mut body = span(Some(OLD));
        body["model"] = json!("__lane_content__");
        replace(&db, vec![body.clone(), span(Some(NEW))]);
        let edit = ui_update(&db, &project, 1, Human, None, None).unwrap();
        db.with_conn(|conn| {
            conn.execute("UPDATE undo_journal SET before_json = json_remove(before_json, '$.authorshipSpans'),
                          after_json = json_remove(after_json, '$.authorshipSpans')", [])?;
            Ok(())
        }).unwrap();
        for (version, origin, length) in [
            (2, Undo, (raw != DOCUMENT).then_some(3)),
            (3, Redo, Some(4)),
        ] {
            ui_update(&db, &project, version, origin, Some(&edit), None).unwrap();
            let restored = rows(&db);
            let all = restored.as_array().unwrap();
            assert!(all.contains(&body));
            assert_eq!(all.len(), 1 + usize::from(length.is_some()));
            if let Some(length) = length {
                let summary = all
                    .iter()
                    .find(|item| item["model"] == "__lane_summary__")
                    .unwrap();
                assert_eq!(summary["source"], "unknown");
                assert_eq!(summary["toPos"], length);
            }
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
    create.summary = Some("概要".into());
    create.authorship_spans.clear();
    let receipt = agent_codex_create_impl(&db, create).unwrap();
    legacy_after(&db, &receipt, DOCUMENT, vec![span(Some(OLD))]);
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
        let receipt = legacy_update(&db, patch(&project, 1, DOCUMENT));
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

#[test]
fn renderer_replay_reports_the_summary_missing_from_the_patch() {
    assert_replay_event(true, false);
}

#[test]
fn renderer_replay_discards_unverified_summary_display_diffs() {
    assert_replay_event(true, true);
}

#[test]
fn renderer_replay_does_not_report_an_unchanged_summary() {
    assert_replay_event(false, true);
}

fn assert_replay_event(changed: bool, sent: bool) {
    let (db, project) = setup(Some(DOCUMENT));
    let mut edit = patch(&project, 1, "新規");
    edit.name = Some("B".into());
    edit.summary = changed.then_some("新規".into());
    edit.authorship_spans = None;
    edit.authorship_span_lanes = None;
    edit.surface = Some("manual".into());
    let receipt = renderer_codex_update_impl(
        &db,
        edit.clone(),
        codex_history_renderer_context(&db, Human, None),
    )
    .unwrap();
    if changed {
        legacy_after(&db, &receipt, "新規", vec![]);
    }
    for (version, origin, name) in [(2, Undo, "A"), (3, Redo, "B")] {
        let mut context = codex_history_renderer_context(&db, origin, Some(&receipt));
        let uid = context.event_uid.clone();
        edit.base_version = version;
        edit.name = Some(name.into());
        edit.summary = sent.then_some("別の表示".into());
        context.canonical_payload = Some(if sent {
            json!({"fields":["name", "summary"], "diffs":{"summary":{"segments":[[1,"別の表示"]]}}})
        } else {
            json!({"fields":["name"]})
        });
        renderer_codex_update_impl(&db, edit.clone(), context).unwrap();
        let raw = if changed && origin == Redo {
            "新規"
        } else {
            DOCUMENT
        };
        assert_eq!(codex_root_and_spans(&db, ENTRY)["summary"], raw);
        db.with_conn(|conn| {
            let payload: String = conn.query_row(
                "SELECT payload FROM change_events WHERE event_uid = ?1",
                [&uid],
                |r| r.get(0),
            )?;
            let event: Value = serde_json::from_str(&payload)?;
            assert_eq!(
                event["fields"],
                if changed {
                    json!(["name", "summary"])
                } else {
                    json!(["name"])
                }
            );
            assert_eq!(
                event["authorityEvidence"]["affectedAuthorityPaths"],
                if changed {
                    json!(["/name", "/summary"])
                } else {
                    json!(["/name"])
                }
            );
            assert!(event["diffs"].get("summary").is_none());
            assert!(!payload.contains("別の表示"));
            Ok(())
        })
        .unwrap();
    }
}
