#[path = "../test-support/adapter.rs"]
mod test_support;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use grimodex_core::summary_document::{
    normalize_summary_for_storage, summary_doc_from_plain, SummaryOrigin,
};
use grimodex_db::agent_writes::{renderer_codex_update_wire_impl, RendererCodexUpdateWire};
use grimodex_db::domain_writes::{
    apply_codex_rename, undo_codex_rename, CodexRenameApplyPayload, CodexRenameUndoPayload,
    CodexRenameUndoUpdate,
};
use grimodex_db::Database;
use rusqlite::hooks::Action;
use serde::Deserialize;
use serde_json::json;

const SAVED: &str = r#"{ "type": "doc", "content": [
  { "type": "paragraph", "content": [
    { "type": "text", "text": "😀 Al", "marks": [{ "type": "authorship", "attrs": { "source": "ai", "originalLength": 9007199254740993 } }] },
    { "text": "ice / Alice", "type": "text", "marks": [{ "type": "authorship", "attrs": { "source": "human", "originalLength": 1.0 } }] },
    { "type": "hardBreak" },
    { "type": "text", "text": "Alice" }
  ] },
  { "type": "paragraph" },
  { "type": "paragraph", "content": [{ "type": "text", "text": "Alice の友人", "marks": [{ "type": "authorship", "attrs": { "source": "unknown" } }] }] }
] }"#;
const FORWARD: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"😀 ","marks":[{"type":"authorship","attrs":{"source":"ai","originalLength":9007199254740993}}]},{"type":"text","text":"Bobby","marks":[{"type":"authorship","attrs":{"source":"ai","originalLength":9007199254740993}}]},{"text":" / ","type":"text","marks":[{"type":"authorship","attrs":{"source":"human","originalLength":1.0}}]},{"type":"text","text":"Bobby","marks":[{"type":"authorship","attrs":{"source":"human","originalLength":1.0}}]},{"type":"hardBreak"},{"type":"text","text":"Bobby"}]},{"type":"paragraph"},{"type":"paragraph","content":[{"type":"text","text":"Alice の友人","marks":[{"type":"authorship","attrs":{"source":"unknown"}}]}]}]}"#;
const LINK: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Alice / "},{"type":"text","text":"memo","marks":[{"type":"link","attrs":{"href":"https://example.invalid/"}}]}]}]}"#;
const HELD: &str = r#"{"type":"doc","content":[{"type":"x","content":[{"type":"text","text":"x Alice y"}]},{"type":"paragraph","content":[{"type":"text","text":"Al"}]},{"type":"paragraph","content":[{"type":"text","text":"ice"}]}]}"#;
const BODY: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"start. Alice"}]}]}"#;

fn seeded(summary: &str) -> anyhow::Result<Database> {
    let db = test_support::current_schema_memory()?;
    db.with_conn(|conn| {
        conn.execute("INSERT INTO projects (id, title) VALUES ('project-1', 'Project')", [])?;
        conn.execute(
            "INSERT INTO codex_entries (id, project_id, name, summary, content, notes, version) VALUES
             ('entry-a', 'project-1', 'Bobby', ?1, ?2, '', 1),
             ('entry-b', 'project-1', 'Other', 'other', ?2, ?2, 2)",
            [summary, BODY],
        )?;
        conn.execute_batch(
            "INSERT INTO authorship_spans (id, codex_entry_id, from_pos, to_pos, source) VALUES
             ('span-a', 'entry-a', 1, 6, 'ai'), ('span-b', 'entry-b', 1, 4, 'human');",
        )?;
        Ok(())
    })?;
    Ok(db)
}

#[derive(Debug, PartialEq)]
struct Entry {
    summary: String,
    content: String,
    notes: String,
    version: i64,
}

fn entry(db: &Database, id: &str) -> anyhow::Result<Entry> {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT summary, content, notes, version FROM codex_entries WHERE id=?1",
            [id],
            |row| {
                Ok(Entry {
                    summary: row.get(0)?,
                    content: row.get(1)?,
                    notes: row.get(2)?,
                    version: row.get(3)?,
                })
            },
        )?)
    })
}

fn spans(db: &Database) -> anyhow::Result<Vec<Vec<rusqlite::types::Value>>> {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare("SELECT * FROM authorship_spans ORDER BY id")?;
        let columns = stmt.column_count();
        let rows = stmt.query_map([], |row| (0..columns).map(|i| row.get(i)).collect())?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    })
}

fn counts(db: &Database) -> anyhow::Result<(i64, i64)> {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT (SELECT count(*) FROM change_events WHERE project_id='project-1'),
                    (SELECT count(*) FROM undo_journal WHERE project_id='project-1')",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?)
    })
}

fn update(kind: &str, id: &str, base: i64, value: &str) -> CodexRenameUndoUpdate {
    CodexRenameUndoUpdate {
        kind: kind.into(),
        ref_id: id.into(),
        detail_definition_id: None,
        base_version: base,
        value: value.into(),
        char_count: None,
        placed_beat_preview: None,
    }
}

fn forward(kind: &str, value: &str) -> CodexRenameApplyPayload {
    CodexRenameApplyPayload {
        request_id: "apply".into(),
        project_id: "project-1".into(),
        session_id: "rename-session".into(),
        surface: None,
        entry_id: "entry-a".into(),
        updated_at: "2026-01-01T00:00:00Z".into(),
        updates: vec![update(kind, "entry-a", 1, value)],
        event_summary: json!({
            "entryId": "entry-a", "oldName": "Alice", "newName": "Bobby",
            "applied": if value == FORWARD { 3 } else { 1 }
        })
        .to_string(),
        event_uid: "event-apply".into(),
        timestamp: 1_767_225_600_000,
        redo: false,
        original_transaction_id: None,
        undo_journal_id: None,
    }
}

fn round_trip(
    db: &Database,
    summary: &str,
    kind: &str,
    after: &str,
) -> anyhow::Result<CodexRenameUndoPayload> {
    let original_spans = spans(db)?;
    let body_only = kind == "codex-content";
    let check = |version, applied| -> anyhow::Result<()> {
        let row = entry(db, "entry-a")?;
        assert_eq!(row.version, version);
        let expected = if applied && !body_only {
            after
        } else {
            summary
        };
        assert_eq!(row.summary, expected);
        assert_eq!(row.content, if applied && body_only { after } else { BODY });
        assert_eq!(spans(db)?, original_spans);
        Ok(())
    };
    let mut request = forward(kind, after);
    let receipt = apply_codex_rename(db, request.clone())?;
    check(2, true)?;
    let transaction = receipt["maintenanceTransactionId"]
        .as_str()
        .expect("transaction");
    let journal = receipt["undoJournalId"].as_str().expect("journal");
    let before = if body_only { BODY } else { summary };
    let undo = CodexRenameUndoPayload {
        request_id: "undo".into(),
        event_uid: "event-undo".into(),
        original_transaction_id: transaction.into(),
        undo_journal_id: journal.into(),
        project_id: request.project_id.clone(),
        updated_at: request.updated_at.clone(),
        updates: vec![update(kind, "entry-a", 2, before)],
        session_id: Some(request.session_id.clone()),
    };
    undo_codex_rename(db, undo.clone())?;
    check(3, false)?;
    request.redo = true;
    request.original_transaction_id = Some(transaction.into());
    request.undo_journal_id = Some(journal.into());
    request.request_id = "redo".into();
    request.event_uid = "event-redo".into();
    request.updates[0].base_version = 3;
    apply_codex_rename(db, request)?;
    check(4, true)?;
    Ok(undo)
}

#[test]
fn 適用の値をそのまま保存する() -> anyhow::Result<()> {
    round_trip(&seeded(SAVED)?, SAVED, "codex-summary", FORWARD)?;
    round_trip(
        &seeded(LINK)?,
        LINK,
        "codex-summary",
        &LINK.replace("Alice", "Bobby"),
    )?;
    round_trip(
        &seeded(HELD)?,
        HELD,
        "codex-content",
        &BODY.replace("Alice", "Bobby"),
    )?;
    Ok(())
}

#[test]
fn 同じ要求の再送は版も記録も増やさない() -> anyhow::Result<()> {
    let db = seeded(SAVED)?;
    let request = forward("codex-summary", FORWARD);
    let receipt = apply_codex_rename(&db, request.clone())?;
    let applied = entry(&db, "entry-a")?;
    assert_eq!(applied.summary, FORWARD);
    assert_eq!(applied.version, 2);
    assert_eq!(counts(&db)?, (1, 1));
    assert_eq!(apply_codex_rename(&db, request)?, receipt);
    assert_eq!(entry(&db, "entry-a")?, applied);
    assert_eq!(counts(&db)?, (1, 1));
    Ok(())
}

#[test]
fn 版が合わない対象があると先に書いた概要も戻る() -> anyhow::Result<()> {
    let db = seeded(SAVED)?;
    let snapshot =
        || Ok::<_, anyhow::Error>((entry(&db, "entry-a")?, entry(&db, "entry-b")?, counts(&db)?));
    let before = snapshot()?;
    // SQL の更新後に版の不一致が起きたことを、巻き戻しの影響を受けないフックで見る。
    let wrote = Arc::new(AtomicBool::new(false));
    db.with_conn_mut(|conn| {
        let a: i64 = conn.query_row(
            "SELECT rowid FROM codex_entries WHERE id='entry-a'",
            [],
            |r| r.get(0),
        )?;
        let flag = Arc::clone(&wrote);
        conn.update_hook(Some(move |action, _: &str, table: &str, rowid| {
            if action == Action::SQLITE_UPDATE && table == "codex_entries" && rowid == a {
                flag.store(true, Ordering::Relaxed);
            }
        }))?;
        Ok(())
    })?;
    let mut request = forward("codex-summary", FORWARD);
    request.updates.push(update(
        "codex-notes",
        "entry-b",
        1,
        &BODY.replace("Alice", "Bobby"),
    ));
    let error = apply_codex_rename(&db, request).expect_err("stale notes");
    assert!(
        error
            .to_string()
            .contains("CODEX_RENAME_VERSION_MISMATCH: target 'entry-b'"),
        "{error:#}"
    );
    assert!(wrote.load(Ordering::Relaxed));
    assert_eq!(snapshot()?, before);
    Ok(())
}

#[test]
fn 取り消しの後に人の通常の概要の保存ができる() -> anyhow::Result<()> {
    let db = seeded(SAVED)?;
    let mut undo = round_trip(&db, SAVED, "codex-summary", FORWARD)?;
    undo.request_id = "undo-again".into();
    undo.event_uid = "event-undo-again".into();
    undo.updates[0].base_version = 4;
    undo_codex_rename(&db, undo)?;
    let restored = entry(&db, "entry-a")?;
    assert_eq!(restored.summary, SAVED);
    assert_eq!(restored.version, 5);
    let edited = summary_doc_from_plain("人が編集した概要");
    renderer_codex_update_wire_impl(
        &db,
        serde_json::from_value::<RendererCodexUpdateWire>(json!({
            "projectId": "project-1", "entryId": "entry-a", "sessionId": "rename-session",
            "surface": "manual", "baseVersion": restored.version,
            "summary": edited, "summaryForm": "stored"
        }))?,
        serde_json::from_value(json!({
            "requestId": "edit", "eventUid": "event-edit", "origin": "human",
            "authorityRoute": "human-direct", "caller": "human-ui",
            "controls": ["runtime-policy", "actor-context", "typed-writer", "occ", "change-event", "change-feed"]
        }))?,
    )?;
    let saved = entry(&db, "entry-a")?;
    assert_eq!(saved.summary, edited);
    assert_eq!(saved.version, 6);
    Ok(())
}

#[derive(Deserialize)]
struct Fixture {
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    value: String,
    expected: String,
}

#[test]
fn 改名の前後の値は正規化を通しても変わらない() {
    let fixture: Fixture = serde_json::from_str(include_str!(
        "fixtures/codex_summary_rename_cases.json"
    ))
    .expect("fixture JSON is valid");
    for case in fixture.cases {
        assert_eq!(
            normalize_summary_for_storage(&case.value, &SummaryOrigin::Unmarked, None),
            case.value
        );
        assert_eq!(
            normalize_summary_for_storage(&case.expected, &SummaryOrigin::Unmarked, None),
            case.expected
        );
    }
}
