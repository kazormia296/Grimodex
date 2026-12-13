mod chains;

use super::*;
use crate::domain_writes::replace_authorship_lane;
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
