//! 年表の AI 抽出を通って取り込まれた出来事の一覧（AI 使用証拠監査 ZIP 用の作者本人の読み取り）。
//! 絞り込みは SQL の中で終え、呼び出し側へは番号・種類・日時・取り消し済みかだけを返す。

use rusqlite::{Connection, Row};
use uuid::{Uuid, Variant};

const LIST_SQL: &str = include_str!("chronicle_ai_event_list.sql");

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ChronicleAiEventKind {
    Event,
}

/// The renderer reads this as JSON (camelCase keys); the shape is part of the N-API contract.
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChronicleAiEvent {
    pub event_id: String,
    pub kind: ChronicleAiEventKind,
    pub applied_at: String,
    pub undone: bool,
}

/// The event ID comes from the proposal payload, which has no format check. It is returned only
/// in the form Grimodex generates (lowercase hyphenated UUID v4); anything else becomes empty.
fn native_event_id(raw: &str) -> &str {
    let native = Uuid::parse_str(raw).is_ok_and(|id| {
        id.get_version_num() == 4
            && id.get_variant() == Variant::RFC4122
            && id.hyphenated().to_string() == raw
    });
    if native {
        raw
    } else {
        ""
    }
}

// A broken value in one row (not TEXT, or invalid UTF-8) must not fail the whole list.
fn lenient_text<'a>(row: &'a Row<'_>, index: usize) -> rusqlite::Result<&'a str> {
    Ok(row.get_ref(index)?.as_str().unwrap_or_default())
}

/// List every matching application of one project, oldest first. There is no limit: the audit
/// export needs the complete list.
pub fn chronicle_ai_event_list(
    conn: &Connection,
    project_id: &str,
) -> rusqlite::Result<Vec<ChronicleAiEvent>> {
    let mut stmt = conn.prepare(LIST_SQL)?;
    let rows = stmt.query_map([project_id], |row| {
        Ok(ChronicleAiEvent {
            event_id: native_event_id(lenient_text(row, 0)?).to_owned(),
            kind: ChronicleAiEventKind::Event,
            applied_at: lenient_text(row, 1)?.to_owned(),
            undone: row.get(2)?,
        })
    })?;
    rows.collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_keeps_ai_runs_only_and_blanks_foreign_ids() -> anyhow::Result<()> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(
            r#"
            CREATE TABLE narrative_extraction_runs
                (id TEXT, project_id TEXT, surface_path_id TEXT, spec_json TEXT);
            CREATE TABLE narrative_apply_commits
                (id TEXT, project_id TEXT, run_id TEXT, status TEXT);
            CREATE TABLE narrative_proposal_applications
                (id TEXT, commit_id TEXT, applied_entity_kind TEXT, applied_entity_id TEXT,
                 created_at TEXT, application_kind TEXT);
            INSERT INTO narrative_extraction_runs VALUES
                ('ai', 'p', 'chronicle.extract', '{"executionMode":"ai"}'),
                ('fallback', 'p', 'chronicle.extract', '{"executionMode":"deterministic-fallback"}'),
                ('legacy', 'p', 'chronicle.extract', '{"domain":"chronicle"}'),
                ('broken', 'p', 'chronicle.extract', 'not json'),
                ('other', 'p', 'codex.extract', '{"executionMode":"ai"}');
            INSERT INTO narrative_apply_commits
                SELECT id, project_id, id, 'applied' FROM narrative_extraction_runs;
            INSERT INTO narrative_apply_commits VALUES ('undone', 'p', 'ai', 'undone');
            INSERT INTO narrative_proposal_applications
                SELECT 'a-' || id, id, 'event', '6f9619ff-8b86-4d01-b42d-00cf4fc964ff',
                       '2026-01-01', 'normal'
                  FROM narrative_apply_commits;
            INSERT INTO narrative_proposal_applications VALUES
                ('b', 'ai', 'event', 'a title', '2026-01-02', 'normal'),
                ('c', 'ai', 'event', '6F9619FF-8B86-4D01-B42D-00CF4FC964FF', '2026-01-03', 'normal');
            "#,
        )?;

        let events = chronicle_ai_event_list(&conn, "p")?;
        assert_eq!(
            serde_json::to_value(&events)?,
            serde_json::json!([
                {"eventId": "6f9619ff-8b86-4d01-b42d-00cf4fc964ff", "kind": "event",
                 "appliedAt": "2026-01-01", "undone": false},
                {"eventId": "6f9619ff-8b86-4d01-b42d-00cf4fc964ff", "kind": "event",
                 "appliedAt": "2026-01-01", "undone": true},
                {"eventId": "", "kind": "event", "appliedAt": "2026-01-02", "undone": false},
                {"eventId": "", "kind": "event", "appliedAt": "2026-01-03", "undone": false},
            ])
        );
        assert!(chronicle_ai_event_list(&conn, "another")?.is_empty());
        Ok(())
    }
}
