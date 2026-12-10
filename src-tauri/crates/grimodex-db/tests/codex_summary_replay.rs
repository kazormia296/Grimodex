#[path = "../test-support/adapter.rs"]
mod test_support;

use grimodex_core::summary_document::{summary_doc_from_plain, summary_plain};
use grimodex_db::agent_writes::{agent_codex_create_impl, renderer_codex_update_wire_impl};
use grimodex_db::Database;
use serde_json::{json, Value};

fn create(summary: &str) -> anyhow::Result<Database> {
    let db = test_support::current_schema_memory()?;
    agent_codex_create_impl(
        &db,
        serde_json::from_value(
            json!({"projectId":"default-project", "entryId":"e", "sessionId":"s", "requestId":"create-e", "typeSlug":"character", "name":"A", "summary":summary, "authorshipSpans":[]}),
        )?,
    )?;
    Ok(db)
}

fn save(
    db: &Database,
    version: i64,
    summary: &str,
    replay: Option<(&str, &Value)>,
) -> anyhow::Result<Value> {
    let (origin, route, caller, controls) = match replay {
        Some((direction, _)) => (
            direction,
            "history-replay",
            "history-controller",
            ["original-transaction", "journal-lineage"],
        ),
        None => (
            "human",
            "human-direct",
            "human-ui",
            ["runtime-policy", "actor-context"],
        ),
    };
    renderer_codex_update_wire_impl(
        db,
        serde_json::from_value(
            json!({"projectId":"default-project", "entryId":"e", "sessionId":"s", "surface":"manual", "baseVersion":version, "summary":summary}),
        )?,
        serde_json::from_value(
            json!({"requestId":format!("save-{version}"), "eventUid":format!("event-{version}"), "origin":origin, "authorityRoute":route, "caller":caller, "controls":[controls[0], controls[1], "typed-writer", "occ", "change-event", "change-feed"], "originalTransactionId":replay.map(|(_,r)| &r["maintenanceTransactionId"]), "undoJournalId":replay.map(|(_,r)| &r["undoJournalId"]), "canonicalPayload":{"fields":["summary"]}}),
        )?,
    )
}

fn raw(db: &Database) -> anyhow::Result<String> {
    db.with_conn(|conn| {
        Ok(
            conn.query_row("SELECT summary FROM codex_entries WHERE id='e'", [], |r| {
                r.get(0)
            })?,
        )
    })
}

#[test]
fn human_resend_preserves_ai_literal_document() -> anyhow::Result<()> {
    let literal = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"A","marks":[{"type":"authorship","attrs":{"source":"human"}}]}]}]}"#;
    let db = create(literal)?;
    let saved = raw(&db)?;
    assert_eq!(summary_plain(&saved), literal);
    assert_eq!(
        serde_json::from_str::<Value>(&saved)?["content"][0]["content"][0]["marks"][0]["attrs"]
            ["source"],
        "ai"
    );
    save(&db, 1, literal, None)?;
    assert_eq!(raw(&db)?, saved);
    Ok(())
}

#[test]
fn body_patch_preserves_unknown_lane_from_legacy_journal() -> anyhow::Result<()> {
    use grimodex_db::agent_writes::{agent_codex_update_impl, agent_undo_journal_impl};
    let db = create("A")?;
    db.with_conn(|conn| {
        conn.execute("UPDATE undo_journal SET after_json = json_set(json_remove(after_json, '$.authorshipSpans'), '$.summary', '𠮷A') WHERE id='create-e'", [])?;
        Ok(())
    })?;
    for direction in ["undo", "redo"] {
        agent_undo_journal_impl(
            &db,
            serde_json::from_value(
                json!({"projectId":"default-project", "requestId":direction, "journalId":"create-e", "sessionId":"s", "direction":direction, "origin":direction, "authorityRoute":"history-replay", "caller":"undo-redo-command", "controls":["original-transaction","journal-lineage","typed-writer","occ","change-event","change-feed"]}),
            )?,
        )?;
    }
    let rows = || {
        db.execute("SELECT id,source,model,from_pos,to_pos FROM authorship_spans WHERE codex_entry_id='e' AND model='__lane_summary__'", &[], "all")
    };
    let before = rows()?;
    assert_eq!(before.len(), 1);
    assert_eq!(before[0]["source"], "unknown");
    assert_eq!(before[0]["from_pos"], 0);
    assert_eq!(before[0]["to_pos"], 3);
    let version: i64 = db.with_conn(|conn| {
        Ok(
            conn.query_row("SELECT version FROM codex_entries WHERE id='e'", [], |r| {
                r.get(0)
            })?,
        )
    })?;
    agent_codex_update_impl(
        &db,
        serde_json::from_value(
            json!({"projectId":"default-project", "entryId":"e", "sessionId":"s", "baseVersion":version, "content":summary_doc_from_plain("B"), "authorshipSpans":[{"fromPos":0,"toPos":1,"source":"ai"}], "authorshipSpanLanes":["content"]}),
        )?,
    )?;
    assert_eq!(raw(&db)?, "𠮷A");
    assert_eq!(rows()?, before);
    Ok(())
}

#[test]
fn renderer_history_restores_legacy_summary_lane() -> anyhow::Result<()> {
    let db = create("A")?;
    db.with_conn(|conn| {
        conn.execute_batch("UPDATE codex_entries SET summary='A' WHERE id='e'; INSERT INTO authorship_spans (id, codex_entry_id, from_pos, to_pos, source, model, timestamp, trace_id) VALUES ('a','e',0,1,'ai','__lane_summary__','t','trace'), ('b','e',0,1,'human','__lane_content__','t',NULL);")?;
        Ok(())
    })?;
    let rows = || {
        db.execute("SELECT model,source,from_pos,to_pos,trace_id FROM authorship_spans WHERE codex_entry_id='e' ORDER BY model", &[], "all")
    };
    let original = rows()?;
    assert_eq!(original.len(), 2);
    let receipt = save(&db, 1, "B", None)?;
    let edited = raw(&db)?;
    assert_eq!(edited, summary_doc_from_plain("B"));
    assert_eq!(rows()?, original[..1]);
    let mismatch = save(&db, 2, "C", Some(("undo", &receipt))).unwrap_err();
    assert!(mismatch
        .to_string()
        .contains("summary replay value mismatch"));
    assert_eq!(raw(&db)?, edited);
    assert_eq!(rows()?, original[..1]);
    save(&db, 2, "A", Some(("undo", &receipt)))?;
    assert_eq!(raw(&db)?, "A");
    assert_eq!(rows()?, original);
    save(&db, 3, "B", Some(("redo", &receipt)))?;
    assert_eq!(raw(&db)?, edited);
    assert_eq!(rows()?, original[..1]);
    Ok(())
}
